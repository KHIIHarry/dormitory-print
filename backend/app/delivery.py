"""Map, slot, batch scheduling and courier delivery execution.

Owns only delivery facts: active ``DeliveryAssignment`` rows are the execution
identity (never a batch id), capacity is provided by slots but consumed by
commerce settlement, and batch start is an all-or-nothing guarded transition.
"""
from __future__ import annotations

from collections import Counter
from copy import deepcopy
from datetime import date as date_type
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import Literal, get_args
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import StrictInt
from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import object_session

from .config import PickupLocationView, get_config
from .core import (
    Actor,
    DomainError,
    DTO,
    Envelope,
    actor_dep,
    advisory_lock,
    audit,
    authorize_order,
    idempotent_call,
    lock,
    ok,
    require_admin,
    require_staff,
    touch,
)
from .db import get_db
from .work_queue import (FINISHED_BATCH_STATUSES, FINISHED_ORDER_STATUSES, order_priority,
                         order_work_rank_sql, work_rank)
from .campuses import (
    admin_campuses_data,
    admin_map_data,
    create_campus,
    delete_campus,
    ensure_default_campus,
    location_view,
    public_map_data,
    publish_campus,
    update_campus,
)
from .delivery_plan import (
    OPEN as SLOT_OPEN,
    admin_reschedule_batch,
    admin_slot_reschedulable,
    apply_reschedule,
    apply_seal,
    arrangement_for_order,
    batch_effective_sealed,
    batch_has_delivery_tasks,
    batch_slot_transfer_problem,
    booking_slot_batch,
    current_slot_orders,
    delivery_task_conditions,
    empty_auto_batch,
    group_for_slot_campus,
    operational_slot_batches,
    pending_slot_orders,
    persist_seal_facts,
    record_change,
    representative_slot_batch,
    retained_revision_slot,
    seal_preview,
    service_accepting,
    SLOT_ERRORS,
    slot_acceptance,
    slot_batches,
    slot_snapshot as plan_slot_snapshot,
)
from .delivery_schemas import (
    AdminMapView,
    AdminSlotListView,
    AdminSlotView,
    AddressReviewInput,
    BatchCreate,
    BatchDeliveryProofInput,
    BatchDeliveryProofResultView,
    BatchListView,
    BatchOperationCommit,
    BatchOperationPreview,
    BatchOperationResultView,
    BatchPlanView,
    BatchUpdate,
    BatchVersionInput,
    BatchView,
    BatchWithdrawPublication,
    CampusCreateInput,
    CampusListView,
    CampusMapPublishInput,
    CampusUpdateInput,
    CampusView,
    CourierBatchDetailView,
    CourierBatchStatus,
    CourierExceptionInput,
    DeliveryExceptionListView,
    DeliveryExceptionView,
    DeliveryOrderView,
    DeliveryProofInput,
    DeliveryStaffListView,
    ExceptionDecisionInput,
    ExceptionResolveInput,
    LOCATION_FAILURE_CODES,
    LocationExceptionInput,
    LocationView,
    MapHotspotUpdate,
    MapPublishInput,
    PublicMapView,
    SHANGHAI,
    SlotDeleteInput,
    SlotInput,
    SlotImportCommit,
    SlotImportIssue,
    SlotImportPreview,
    SlotImportResult,
    SlotImportRowPreview,
    SlotListView,
    SlotView,
    SlotSealCommit,
    SlotSealPlanView,
    SlotSealPreview,
    SlotSealResultView,
    SlotUpdate,
    batch_window,
    normalize_exception_type,
    position_errors,
    proof_shape_errors,
    slot_weekday,
    slot_window,
    to_shanghai_date,
    to_shanghai_hhmm,
    to_shanghai_window,
)
from .proof_photos import proof_photo_ids
from .delivery_watermark import bind_photos, prepare_photos
from .delivery_slot_import import (
    MAX_UPLOAD_BYTES,
    XLSX_TYPE,
    ImportRow,
    parse_slot_workbook,
    slot_template,
)
from .models import (
    Account,
    Asset,
    BatchPlan,
    BindingTask,
    BusinessException,
    Campus,
    DeliveryAssignment,
    DeliveryBatch,
    DeliveryChange,
    DeliveryGroup,
    DeliveryProof,
    DeliveryProofPhoto,
    DeliverySlot,
    Location,
    Order,
    OrderFile,
    PackingTask,
    Payment,
    PrintTask,
    Staff,
    utcnow,
)

router = APIRouter()

PLAN_TTL = timedelta(minutes=10)
_SLOT_IMPORT_ACTION = 'IMPORT_DELIVERY_SLOTS'
_SLOT_CONFIG_LOCK = 'delivery-slot-configuration'
OPEN_EXCEPTION_STATUSES = ('OPEN', 'IN_PROGRESS')
# Deterministic lock order for delivery scheduling: order rows (sorted by id)
# -> slot rows (sorted by id) -> assignments (sorted by id) -> batch rows.
# Sealing needs slot -> group -> batch. Address review only needs
# order -> assignment; map configuration locks section first, then locations.
# Capacity is supplied by DeliverySlot but is consumed by commerce settlement;
# batch operations never increment DeliverySlot.occupied (Q16).


# ---------------------------------------------------------------------------
# shared helpers
# ---------------------------------------------------------------------------


def _staff_display_name(db, staff: Staff | None) -> str:
    """Public courier name from the linked customer nickname (FINAL N05)."""
    if staff is None:
        return ''
    if staff.account_id:
        account = db.get(Account, staff.account_id)
        if account is not None and account.deleted_at is None:
            nickname = (account.display_name or '').strip()
            if nickname:
                return nickname
    return (staff.name or '').strip()


def _is_admin(actor: Actor) -> bool:
    return actor.staff_role == 'ADMIN' and not actor.restricted


def _require_delivery_actor(actor: Actor) -> None:
    """Courier execution stays courier-only; an ADMIN needs delivery.manage.

    We deliberately do not widen this to a global staff permission: the
    courier object guards (current assignment / current batch courier) remain
    in force for COURIER actors, while ADMIN access requires the explicit
    scheduling capability instead of the old all-ADMIN bypass.
    """
    require_staff(actor)
    if actor.staff_role == 'ADMIN':
        require_admin(actor, 'delivery.manage')


PickupOrderStatus = Literal['READY_FOR_PICKUP', 'PICKED_UP']


class CourierPickupOrderView(DTO):
    id: str
    pickup_code: str
    status: PickupOrderStatus
    version: int
    created_at: datetime
    picked_up_at: datetime | None = None
    pickup_snapshot: PickupLocationView
    file_count: int


class CourierPickupList(DTO):
    items: list[CourierPickupOrderView]
    next_cursor: str | None = None
    counts: dict[str, int]


class CourierPickupConfirm(DTO):
    expected_version: StrictInt


def _pickup_item(order: Order, file_count: int) -> CourierPickupOrderView:
    details = order.data or {}
    return CourierPickupOrderView(
        id=order.id, pickup_code=order.pickup_code, status=order.status, version=order.version,
        created_at=order.created_at, picked_up_at=details.get('pickedUpAt'),
        pickup_snapshot=details['pickupSnapshot'], file_count=file_count,
    )


def _pickup_file_count():
    return select(func.count(OrderFile.id)).where(
        OrderFile.order_id == Order.id, OrderFile.revision == Order.content_revision,
    ).correlate(Order).scalar_subquery()


@router.get('/courier/pickups', response_model=Envelope[CourierPickupList])
def courier_pickups(status: PickupOrderStatus | None = None, q: str = Query(default='', max_length=40),
                    cursor: str | None = None, limit: int = Query(default=100, ge=1, le=100),
                    db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    query = select(Order, _pickup_file_count()).where(
        Order.fulfillment_method == 'PICKUP', Order.deleted_at.is_(None),
        Order.status.in_(('READY_FOR_PICKUP', 'PICKED_UP')),
    )
    if status:
        query = query.where(Order.status == status)
    if q.strip():
        query = query.where(Order.pickup_code.contains(q.strip().upper(), autoescape=True))
    if cursor:
        anchor = db.get(Order, cursor)
        if anchor is None or anchor.fulfillment_method != 'PICKUP':
            raise DomainError('INVALID_CURSOR', '领取列表已变化，请刷新后重试', 422)
        query = query.where(or_(
            Order.created_at < anchor.created_at,
            (Order.created_at == anchor.created_at) & (Order.id < anchor.id),
        ))
    rows = db.execute(query.order_by(Order.created_at.desc(), Order.id.desc()).limit(limit + 1)).all()
    counts = dict(db.execute(select(Order.status, func.count()).where(
        Order.fulfillment_method == 'PICKUP', Order.deleted_at.is_(None),
        Order.status.in_(('READY_FOR_PICKUP', 'PICKED_UP')),
    ).group_by(Order.status)).all())
    return ok(CourierPickupList(
        items=[_pickup_item(order, count) for order, count in rows[:limit]],
        counts={'ready': counts.get('READY_FOR_PICKUP', 0), 'pickedUp': counts.get('PICKED_UP', 0)},
        next_cursor=rows[limit - 1][0].id if len(rows) > limit else None,
    ))


@router.post('/courier/pickups/{order_id}/confirm', response_model=Envelope[CourierPickupOrderView])
def confirm_courier_pickup(order_id: str, body: CourierPickupConfirm,
                           db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    order = lock(db, Order, order_id)
    if order.fulfillment_method != 'PICKUP' or order.deleted_at:
        raise DomainError('NOT_FOUND', '自取订单不存在', 404)
    if order.version != body.expected_version:
        raise DomainError('VERSION_CONFLICT', '订单状态已变化，请刷新后重试', 409,
                          {'currentVersion': order.version})
    if order.status != 'READY_FOR_PICKUP' or not _payment_confirmed(order) or order.refund_locked:
        raise DomainError('PICKUP_NOT_READY', '订单当前不能登记领取', 409)
    packing = db.scalar(select(PackingTask).where(PackingTask.order_id == order.id).with_for_update())
    if (order.packing_status != 'PACKED' or packing is None or packing.status != 'PACKED'
            or packing.manifest_revision != order.content_revision):
        raise DomainError('PACKING_REQUIRED', '订单尚未完成装袋', 409)
    blocker = db.scalar(select(BusinessException.id).where(
        BusinessException.order_id == order.id,
        BusinessException.status.in_(('OPEN', 'IN_PROGRESS')),
        or_(BusinessException.blocks_delivery.is_(True), BusinessException.blocks_production.is_(True)),
    ).limit(1))
    if blocker:
        raise DomainError('PICKUP_BLOCKED', '订单有待处理的异常，请联系管理员', 409)
    order.status = 'PICKED_UP'
    order.data = {**(order.data or {}), 'pickedUpAt': utcnow().isoformat()}
    from .commerce import add_history
    from .growth import qualify_referral
    add_history(order, '已领取', '配送端已登记自取完成。')
    touch(order)
    qualify_referral(db, order)
    audit(db, actor, 'ORDER_PICKED_UP', 'ORDER', order.id)
    count = db.scalar(select(_pickup_file_count()).select_from(Order).where(Order.id == order.id)) or 0
    return ok(_pickup_item(order, count))


def _blocker(code: str, message: str, related_id: str | None = None) -> dict:
    return {'code': code, 'message': message, 'relatedId': related_id}


def _location_snapshot(db, order: Order) -> dict:
    location = db.get(Location, order.location_id)
    if location is None:
        return {'locationId': order.location_id, 'name': '', 'type': 'DORMITORY',
                'x': 0.0, 'y': 0.0, 'mapVersion': 1}
    campus = db.get(Campus, location.campus_id) if location.campus_id else None
    return {'locationId': location.id, 'name': location.name, 'type': location.type,
            'x': location.x, 'y': location.y, 'mapVersion': location.map_version,
            'campusId': location.campus_id, 'campusName': campus.name if campus else None}


def _slot_brief(db, slot_id: str | None) -> dict | None:
    if not slot_id:
        return None
    slot = db.get(DeliverySlot, slot_id)
    if slot is None:
        return None
    campus = db.get(Campus, slot.campus_id) if slot.campus_id else None
    return {'id': slot.id, 'campusId': slot.campus_id, 'campusName': campus.name if campus else None,
            'date': slot.date, 'weekday': slot_weekday(slot.date),
            'name': slot.name, 'start': to_shanghai_hhmm(slot.starts_at),
            'end': to_shanghai_hhmm(slot.ends_at), 'startsAt': slot.starts_at,
            'endsAt': slot.ends_at,
            'openAt': slot.open_at, 'cutoffAt': slot.cutoff_at,
            'sealedAt': slot.sealed_at}


def _workflow_limits(db) -> tuple[int, float]:
    data = get_config(db, 'workflow').data
    max_age = int(data.get('locationMaxAgeSeconds') or 300)
    max_accuracy = float(data.get('locationMaxAccuracyMeters') or 100)
    return max_age, max_accuracy


def _location_view(location: Location, map_version: int) -> dict:
    return location_view(location, map_version)


def _slot_archived(slot: DeliverySlot) -> bool:
    return bool((slot.data or {}).get('archivedAt'))


def _slot_snapshot(slot: DeliverySlot) -> dict:
    return {
        'id': slot.id, 'campusId': slot.campus_id,
        'campusName': (object_session(slot).get(Campus, slot.campus_id).name
                       if object_session(slot) and slot.campus_id and object_session(slot).get(Campus, slot.campus_id) else None),
        'date': slot.date, 'weekday': slot_weekday(slot.date),
        'name': slot.name, 'start': to_shanghai_hhmm(slot.starts_at),
        'end': to_shanghai_hhmm(slot.ends_at),
        'startsAt': slot.starts_at.isoformat(), 'endsAt': slot.ends_at.isoformat(),
        'openAt': slot.open_at.isoformat() if slot.open_at else None,
        'cutoffAt': slot.cutoff_at.isoformat() if slot.cutoff_at else None,
        'sealedAt': slot.sealed_at.isoformat() if slot.sealed_at else None,
        'sealReason': slot.seal_reason,
        'capacity': slot.capacity, 'version': slot.version,
    }


def _batch_slot_id(batch: DeliveryBatch) -> str | None:
    if batch.slot_id:
        return batch.slot_id
    data = batch.data or {}
    return data.get('slotId') or data.get('slot_id') or (data.get('slotSnapshot') or {}).get('id')


def _order_effective_slot_id(order: Order) -> str | None:
    return order.confirmed_slot_id or order.requested_slot_id


def _slot_campus_referenced(db, slot_id: str) -> bool:
    """Historical references keep the campus immutable, including trashed records."""
    batch_slot = func.coalesce(
        func.nullif(DeliveryBatch.slot_id, ''),
        func.nullif(DeliveryBatch.data['slotId'].as_string(), ''),
        func.nullif(DeliveryBatch.data['slot_id'].as_string(), ''),
        DeliveryBatch.data['slotSnapshot']['id'].as_string())
    return bool(db.scalar(select(or_(
        select(Order.id).where(
            (Order.requested_slot_id == slot_id) | (Order.confirmed_slot_id == slot_id)
            # Legacy slot proposals and snapshots also live in order JSON.
            | cast(Order.data, String).contains(slot_id, autoescape=True)).exists(),
        select(DeliveryGroup.id).where(DeliveryGroup.slot_id == slot_id).exists(),
        select(DeliveryChange.id).where(
            (DeliveryChange.slot_id == slot_id)
            | (DeliveryChange.original['slotId'].as_string() == slot_id)
            | (DeliveryChange.original['id'].as_string() == slot_id)
            | (DeliveryChange.proposed['slotId'].as_string() == slot_id)
            | (DeliveryChange.proposed['id'].as_string() == slot_id)).exists(),
        select(DeliveryBatch.id).where(batch_slot == slot_id).exists(),
    ))))


def _slot_order_count(db, slot_id: str) -> int:
    return db.scalar(select(func.count()).select_from(current_slot_orders(slot_id).subquery())) or 0


def _slot_batch_count(db, slot_id: str) -> int:
    return db.scalar(select(func.count()).select_from(operational_slot_batches(slot_id).subquery())) or 0


def _batch_window_view(batch: DeliveryBatch | None) -> dict | None:
    if batch is None:
        return None
    date = to_shanghai_date(batch.starts_at)
    return {
        'batchId': batch.id, 'date': date, 'weekday': slot_weekday(date),
        'start': to_shanghai_hhmm(batch.starts_at), 'end': to_shanghai_hhmm(batch.ends_at),
    }


def _slot_time_lock(slot: DeliverySlot, order_count: int, batch_count: int) -> str | None:
    if slot.sealed_at is not None:
        return 'SEALED'
    if batch_count:
        return 'BATCH'
    if order_count:
        return 'ORDER'
    if slot.occupied:
        return 'OCCUPIED'
    return None


def _slot_view(db, slot: DeliverySlot, now: datetime, *, public: bool = False,
               admin: bool = False, admitted_at: datetime | None = None) -> dict:
    remaining = max(0, slot.capacity - slot.occupied)
    archived = _slot_archived(slot)
    state = slot_acceptance(db, slot, now, service_open=True if admin else None, admitted_at=admitted_at)
    booking_batch = booking_slot_batch(db, slot) if public and state['selectable'] else None
    starts_at = booking_batch.starts_at if booking_batch else slot.starts_at
    ends_at = booking_batch.ends_at if booking_batch else slot.ends_at
    date = to_shanghai_date(starts_at) if booking_batch else slot.date
    pending = 0
    batches = 0
    admin_fields = {}
    reschedule_batch = None
    if admin:
        pending = db.scalar(select(func.count()).select_from(pending_slot_orders(slot.id).subquery())) or 0
        batches = _slot_batch_count(db, slot.id)
        active_orders = (pending or _slot_order_count(db, slot.id)) if not batches and not slot.sealed_at else 0
        admin_fields['batchWindow'] = _batch_window_view(representative_slot_batch(db, slot)) if batches else None
        reschedule_batch = admin_reschedule_batch(db, slot, now, state['status'])
        admin_fields['rescheduleWindow'] = ({
            **_batch_window_view(reschedule_batch),
            'startsAt': reschedule_batch.starts_at, 'endsAt': reschedule_batch.ends_at,
        } if reschedule_batch else None)
        admin_fields['adminRescheduleSelectable'] = admin_slot_reschedulable(db, slot, now, state['status'], reschedule_batch)
        admin_fields['editConstraints'] = {
            'campusLocked': bool(pending or active_orders or batches) or _slot_campus_referenced(db, slot.id),
            'timeLock': _slot_time_lock(slot, active_orders, batches),
        }
    return {
        'id': slot.id,
        'campusId': slot.campus_id,
        'campusName': (db.get(Campus, slot.campus_id).name if slot.campus_id and db.get(Campus, slot.campus_id) else None),
        'date': date,
        'weekday': slot_weekday(date),
        'name': slot.name,
        'start': to_shanghai_hhmm(starts_at),
        'end': to_shanghai_hhmm(ends_at),
        'startsAt': starts_at,
        'endsAt': ends_at,
        'openAt': slot.open_at,
        'cutoffAt': slot.cutoff_at,
        'capacity': slot.capacity,
        'occupied': slot.occupied,
        'remaining': remaining,
        'enabled': slot.enabled,
        'autoPublish': admin and (slot.data or {}).get('autoPublish') is True,
        'selectable': state['selectable'],
        'lateRescheduleSelectable': reschedule_batch is not None and not state['selectable'],
        'acceptanceStatus': state['status'],
        'blockers': state['blockers'],
        'pendingApplicationCount': pending,
        'batchCount': batches,
        'sealedAt': slot.sealed_at,
        'sealedByName': (_staff_display_name(db, db.get(Staff, slot.sealed_by))
                         if slot.sealed_by else None),
        'sealReason': slot.seal_reason or '',
        'archived': archived,
        'version': slot.version,
        **admin_fields,
    }


def _can_assign_first_courier(batch: DeliveryBatch, assignments: list[DeliveryAssignment]) -> bool:
    if batch.status != 'PLANNED' or batch.courier_id or batch.deleted_at:
        return False
    data = batch.data or {}
    # Older edits record the preceding courier in the batch history, including
    # edits that cleared the assignment before the durable flag existed.
    return not (data.get('hasAssignedCourier') or data.get('publishedAt')
                or any((entry.get('before') or {}).get('courierId')
                       for entry in (data.get('history') or []))
                or any(assignment.courier_id for assignment in assignments))


def _batch_has_delivered(db, batch: DeliveryBatch) -> bool:
    if (batch.data or {}).get('firstDeliveredAt'):
        return True
    # Include inactive executions and superseded proofs so a rework cannot
    # make a previously fulfilled batch eligible for withdrawal.
    return db.scalar(select(DeliveryAssignment.id)
                     .outerjoin(DeliveryProof, DeliveryProof.assignment_id == DeliveryAssignment.id)
                     .where(DeliveryAssignment.batch_id == batch.id,
                            (DeliveryAssignment.status == 'DELIVERED') | DeliveryProof.id.is_not(None))
                     .limit(1)) is not None


def _delivery_work_rank(assignment: DeliveryAssignment, order: Order) -> int:
    finished = assignment.status in ('DELIVERED', 'CANCELLED') or order.status in FINISHED_ORDER_STATUSES
    return work_rank(finished, order_priority(order))


def _finish_time(value: str | None, fallback: datetime) -> datetime:
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            if parsed.tzinfo is not None:
                return parsed
        except ValueError:
            pass
    return fallback


def _delivery_work_key(assignment: DeliveryAssignment, order: Order) -> tuple[int, float]:
    rank = _delivery_work_rank(assignment, order)
    if rank != 2:
        return rank, 0
    delivered_at = (assignment.data or {}).get('deliveredAt') or (order.data or {}).get('deliveredAt')
    return rank, -_finish_time(delivered_at, assignment.updated_at).timestamp()


def _batch_work_key(batch: dict) -> tuple[int, float]:
    finished = batch['status'] in FINISHED_BATCH_STATUSES
    rank = work_rank(finished, batch['hasPriorityOrders'])
    return rank, -datetime.fromisoformat(batch['completedAt']).timestamp() if finished else 0


def _batch_view(db, batch: DeliveryBatch, *, courier_tasks: list[tuple[DeliveryAssignment, Order]] | None = None) -> dict:
    tasks = courier_tasks if courier_tasks is not None else [
        (assignment, db.get(Order, assignment.order_id))
        for assignment in _active_batch_assignments(db, batch.id)]
    assignments = [assignment for assignment, _order in tasks]
    courier = db.get(Staff, batch.courier_id) if batch.courier_id else None
    data = batch.data or {}
    published_at = data.get('publishedAt')
    slot_id = _batch_slot_id(batch)
    slot_snapshot = (batch.data or {}).get('slotSnapshot') or {}
    slot = db.get(DeliverySlot, slot_id) if slot_id else None
    slot_name = slot_snapshot.get('name') or (slot.name if slot else None)
    campus = db.get(Campus, batch.campus_id) if batch.campus_id else None
    prepared = 0
    delivered = 0
    has_priority_orders = False
    for assignment, order in tasks:
        if order is not None:
            if not _order_blockers(db, order):
                prepared += 1
            delivered += int(order.status == 'DELIVERED')
            if not order.deleted_at and _delivery_work_rank(assignment, order) == 0:
                has_priority_orders = True
    paid = len(assignments)
    slot = slot or (db.get(DeliverySlot, batch.slot_id) if batch.slot_id else None)
    unassigned = 0
    if courier_tasks is None and batch.group_id:
        group = db.get(DeliveryGroup, batch.group_id)
        if group is not None:
            campus_locations = select(Location.id).where(Location.campus_id == group.campus_id)
            unassigned = db.scalar(select(func.count(Order.id)).where(
                Order.confirmed_slot_id == group.slot_id,
                Order.location_id.in_(campus_locations),
                Order.status.in_(('PENDING_PRINT', 'READY_FOR_DELIVERY', 'DELIVERY_EXCEPTION')),
                Order.deleted_at.is_(None),
                ~Order.id.in_(select(DeliveryAssignment.order_id).where(
                    DeliveryAssignment.active.is_(True))))) or 0
    sealed = batch.sealed_at is not None or (slot is not None and batch_effective_sealed(slot))
    actions = []
    if courier_tasks is not None:
        if batch.status == 'PUBLISHED':
            actions.append('START')
    elif batch.deleted_at is None and batch.status in ('PLANNED', 'POSTPONED'):
        actions.extend(['ADD', 'REMOVE', 'TRANSFER', 'SPLIT', 'MERGE', 'RESCHEDULE', 'CANCEL', 'DELETE'])
        if _can_assign_first_courier(batch, assignments):
            actions.append('ASSIGN_COURIER')
        if sealed and batch.courier_id and assignments:
            actions.append('PUBLISH')
        if batch.status == 'POSTPONED':
            actions.append('RESUME')
    elif batch.status == 'PUBLISHED':
        actions.extend(['START', 'RESCHEDULE'])
    elif batch.status == 'DELIVERING':
        actions.append('RESCHEDULE')
    if (courier_tasks is None and batch.deleted_at is None
            and batch.status in ('PUBLISHED', 'DELIVERING') and not _batch_has_delivered(db, batch)):
        actions.append('WITHDRAW_PUBLICATION')
    return {
        'id': batch.id,
        'name': batch.name,
        'date': to_shanghai_date(batch.starts_at),
        'time': to_shanghai_window(batch.starts_at, batch.ends_at),
        'startsAt': batch.starts_at.isoformat(),
        'endsAt': batch.ends_at.isoformat(),
        # Exception resolution and rework can close a batch without a final proof.
        'completedAt': (_finish_time(data.get('completedAt') or data.get('endedAt'), batch.updated_at).isoformat()
                        if batch.status in FINISHED_BATCH_STATUSES else None),
        'slotId': slot_id,
        'slotName': slot_name,
        'campusId': batch.campus_id,
        'campusName': campus.name if campus else None,
        'groupId': batch.group_id,
        'source': batch.source,
        'isRegular': batch.is_regular,
        'sealedAt': batch.sealed_at.isoformat() if batch.sealed_at else None,
        'sealedByName': _staff_display_name(db, db.get(Staff, batch.sealed_by)) if batch.sealed_by else None,
        'sealReason': batch.seal_reason or '',
        'paidCount': paid,
        'deliveredCount': delivered,
        'hasPriorityOrders': has_priority_orders and batch.status not in FINISHED_BATCH_STATUSES,
        'preparedCount': prepared,
        'unpreparedCount': max(0, paid - prepared),
        'unassignedCount': unassigned,
        'allowedActions': actions,
        'courierId': batch.courier_id,
        'courierName': _staff_display_name(db, courier) if courier else None,
        'status': batch.status,
        'orderIds': [assignment.order_id for assignment in assignments],
        'assignmentIds': [assignment.id for assignment in assignments],
        'reason': batch.reason,
        'version': batch.version,
        'publishedAt': published_at if isinstance(published_at, str) else None,
        'publishedAutomatically': data.get('publishedAutomatically') is True,
        'publicationWithdrawnAt': data.get('publicationWithdrawnAt'),
        'autoPublishBlockedReason': data.get('autoPublishBlockedReason'),
        'createdAt': batch.created_at.isoformat(),
        'updatedAt': batch.updated_at.isoformat(),
    }


def _active_batch_assignments(db, batch_id: str) -> list[DeliveryAssignment]:
    return list(db.scalars(select(DeliveryAssignment)
                           .where(DeliveryAssignment.batch_id == batch_id,
                                  DeliveryAssignment.active.is_(True))
                           .order_by(DeliveryAssignment.order_id, DeliveryAssignment.id)))


def refresh_batch(db, batch_id: str) -> DeliveryBatch | None:
    """Recompute a started batch's terminal projection from assignment facts.

    Exported for after-sales: merchant-responsibility rework deactivates the old
    executed assignment while preserving its DELIVERED status and proof.  Once no
    active execution remains, the old batch must not stay DELIVERING forever.
    This helper never deletes proofs/payments and never touches terminal batches.
    """
    batch = db.get(DeliveryBatch, batch_id)
    if batch is None or batch.status != 'DELIVERING':
        return batch
    unfinished = db.scalar(select(func.count(DeliveryAssignment.id))
                           .where(DeliveryAssignment.batch_id == batch.id,
                                  DeliveryAssignment.active.is_(True),
                                  DeliveryAssignment.status.in_(('PLANNED', 'STARTED', 'EXCEPTION'))))
    if unfinished:
        return batch
    delivered = db.scalar(select(func.count(DeliveryAssignment.id))
                          .where(DeliveryAssignment.batch_id == batch.id,
                                 DeliveryAssignment.status == 'DELIVERED'))
    batch.status = 'COMPLETED' if delivered else 'CANCELLED'
    batch.data = {**(batch.data or {}), 'endedAt': utcnow().isoformat(),
                  'endedReason': 'all delivery executions are terminal'}
    touch(batch)
    return batch


def _assignment_view(db, assignment: DeliveryAssignment) -> dict:
    batch = db.get(DeliveryBatch, assignment.batch_id)
    courier = db.get(Staff, assignment.courier_id) if assignment.courier_id else None
    data = assignment.data or {}
    return {
        'id': assignment.id,
        'orderId': assignment.order_id,
        'batchId': assignment.batch_id,
        'batchName': batch.name if batch else None,
        'courierId': assignment.courier_id,
        'courierName': _staff_display_name(db, courier) if courier else None,
        'status': assignment.status,
        'version': assignment.version,
        'addressReview': assignment.address_review,
        'locationSnapshot': data.get('locationSnapshot'),
        'locationChangedAt': data.get('locationChangedAt'),
        'startedAt': data.get('startedAt'),
        'deliveredAt': data.get('deliveredAt'),
    }


def _proof_view(db, proof: DeliveryProof) -> dict:
    data = proof.data or {}
    return {
        'id': proof.id,
        'orderId': proof.order_id,
        'assignmentId': proof.assignment_id,
        'photoAssetId': proof.photo_asset_id,
        'photoAssetIds': proof_photo_ids(db, proof),
        'skipPhotoReason': data.get('skipPhotoReason'),
        'position': data.get('position'),
        'skipLocationReason': data.get('skipLocationReason'),
        'locationExceptionId': data.get('locationExceptionId'),
        'placementNote': data.get('placementNote'),
        'deliveredAt': data.get('serverDeliveredAt') or proof.created_at,
        'operatorId': data.get('operatorId') or '',
    }


def _active_assignment(db, order_id: str) -> DeliveryAssignment | None:
    return db.scalar(select(DeliveryAssignment)
                     .where(DeliveryAssignment.order_id == order_id,
                            DeliveryAssignment.active.is_(True)))


def _proof_for_assignment(db, assignment_id: str) -> DeliveryProof | None:
    return db.scalar(select(DeliveryProof)
                     .where(DeliveryProof.assignment_id == assignment_id,
                            DeliveryProof.active.is_(True))
                     .order_by(DeliveryProof.created_at.desc()))


def _payment_confirmed(order: Order) -> bool:
    if order.settlement_kind == 'ZERO_PAYABLE':
        return order.total_cents == 0 and order.cash_received_cents == 0
    if order.total_cents <= 0:
        return False
    if order.settlement_kind == 'CASH_MANUAL':
        if order.cash_received_cents <= 0:
            return False
        if order.cash_received_cents == order.total_cents:
            return True
    elif order.settlement_kind != 'WAIVED_MANUAL' or order.cash_received_cents != 0:
        return False
    settlement = (order.data or {}).get('settlement') or {}
    return (settlement.get('paymentDifferenceAccepted') is True
            and settlement.get('settlementKind') == order.settlement_kind
            and settlement.get('payableCents') == order.total_cents
            and settlement.get('cashReceivedCents') == order.cash_received_cents
            and settlement.get('paymentDifferenceCents') == order.cash_received_cents - order.total_cents)


def _order_blockers(db, order: Order, assignment: DeliveryAssignment | None = None) -> list[dict]:
    blockers: list[dict] = []
    if assignment is not None:
        batch = db.get(DeliveryBatch, assignment.batch_id)
        mismatch = _campus_mismatch_blocker(db, batch, order, existing=True) if batch else _blocker('ASSIGNMENT_INVALID', '配送批次不存在', order.id)
        if mismatch:
            blockers.append(mismatch)
    if order.deleted_at:
        blockers.append(_blocker('ORDER_DELETED', '订单已删除', order.id))
        return blockers
    if order.status == 'CANCELLED':
        blockers.append(_blocker('ORDER_CANCELLED', '订单已撤销', order.id))
    if not _payment_confirmed(order):
        blockers.append(_blocker('PAYMENT_REQUIRED', '尚未完成人工收款或零元结算', order.id))
    if order.refund_locked:
        blockers.append(_blocker('REFUND_LOCKED', '退款审核期间不能开始配送', order.id))
    payment = db.scalar(select(Payment).where(Payment.order_id == order.id))
    if payment is not None and (payment.amount_cents != order.cash_received_cents
                                or payment.kind != order.settlement_kind):
        blockers.append(_blocker('SETTLEMENT_MISMATCH', '结算记录与订单实收不一致，请核对', order.id))
    packing = db.scalar(select(PackingTask).where(PackingTask.order_id == order.id))
    if (order.packing_status != 'PACKED' or packing is None
            or packing.status != 'PACKED'
            or packing.manifest_revision != order.content_revision):
        blockers.append(_blocker('PACKING_REQUIRED', '尚未完成人工装袋或装袋清单已失效', order.id))
    if order.address_review or (assignment is not None and assignment.address_review):
        blockers.append(_blocker('ADDRESS_REVIEW_REQUIRED', '地址修改后尚待管理员复核', order.id))
    active_tasks = list(db.scalars(select(PrintTask).where(PrintTask.order_id == order.id,
                                                           PrintTask.active.is_(True),
                                                           PrintTask.file_id.is_not(None))))
    excluded = set()
    from .production import cancelled_files, recorded_cancellations
    recorded = recorded_cancellations(packing) if packing else None
    if recorded and packing.status == 'PACKED' and packing.manifest_revision == order.content_revision:
        # Recheck both whole-file decisions and legacy attempts confirmed by the packer.
        current = cancelled_files(db, active_tasks)
        excluded = {key for key, ids in recorded.items() if ids and current.get(key) == ids}
        if len(excluded) != len(recorded):
            blockers.append(_blocker('PACKING_REQUIRED', '取消打印记录已变化，请重新核对装袋', order.id))
        active_tasks = [task for task in active_tasks if task.file_id not in excluded]
    if not active_tasks:
        blockers.append(_blocker('PRINT_NOT_COMPLETE', '没有当前有效的打印任务', order.id))
    elif any(task.status != 'COMPLETED' for task in active_tasks):
        blockers.append(_blocker('PRINT_NOT_COMPLETE', '仍有打印任务未完成', order.id))
    # Superseded binding tasks remain as history. Packing and the binding
    # queue only require completion for files in the current order revision.
    incomplete_binding = db.scalar(
        select(OrderFile.id)
        .outerjoin(BindingTask, (BindingTask.file_id == OrderFile.id)
                   & (BindingTask.order_id == OrderFile.order_id))
        .where(OrderFile.order_id == order.id,
               OrderFile.revision == order.content_revision,
               OrderFile.binding_type != 'NONE',
               OrderFile.id.notin_(excluded),
               BindingTask.status.is_distinct_from('COMPLETED'))
        .limit(1)
    )
    if incomplete_binding is not None:
        blockers.append(_blocker('BINDING_NOT_COMPLETE', '仍有装订任务未完成', order.id))
    blocking = db.scalar(select(func.count(BusinessException.id))
                         .where(BusinessException.order_id == order.id,
                                BusinessException.status.in_(OPEN_EXCEPTION_STATUSES),
                                BusinessException.blocks_delivery.is_(True)))
    if blocking:
        blockers.append(_blocker('DELIVERY_BLOCKED', '存在未解决的阻断异常', order.id))
    return blockers


def _start_blockers(db, batch: DeliveryBatch, assignments: list[DeliveryAssignment],
                    orders_by_id: dict[str, Order]) -> list[dict]:
    blockers: list[dict] = []
    pauses = (get_config(db, 'workflow').data or {}).get('pauses') or {}
    if pauses.get('delivery'):
        blockers.append(_blocker('DELIVERY_PAUSED', '配送已暂停，不能开始新批次', batch.id))
    scope = _batch_scope_blocker(db, batch, existing=bool(assignments))
    if scope:
        blockers.append(scope)
    if batch.deleted_at:
        blockers.append(_blocker('BATCH_DELETED', '批次已删除', batch.id))
    if batch.status != 'PUBLISHED':
        blockers.append(_blocker('BATCH_NOT_PUBLISHED', '批次尚未发布，不能开始配送', batch.id))
    slot_ids = {_batch_slot_id(batch)} | {
        _order_effective_slot_id(order) for order in orders_by_id.values()}
    for slot_id in sorted(slot_ids - {None}):
        slot = db.get(DeliverySlot, slot_id)
        if (slot is not None and slot.cutoff_at is not None
                and not batch_effective_sealed(slot, utcnow())):
            blockers.append(_blocker('BATCH_NOT_SEALED',
                                     '名单尚未封批，请联系管理员结束接单后再出发', batch.id))
    if _valid_courier(db, batch.courier_id) is None:
        blockers.append(_blocker('COURIER_REQUIRED', '批次未分配有效配送员', batch.id))
    if not assignments:
        blockers.append(_blocker('BATCH_EMPTY', '批次没有可配送订单', batch.id))
    batch_campuses = {
        campus_id
        for order in orders_by_id.values()
        if (campus_id := _order_campus_id(db, order))
    }
    if len(batch_campuses) > 1:
        blockers.append(_blocker('CAMPUS_MIXED',
                                 '批次包含多个校区的订单，请先拆分后再配送', batch.id))
    for assignment in assignments:
        if assignment.batch_id != batch.id or not assignment.active:
            blockers.append(_blocker('ASSIGNMENT_INVALID', '配送执行关联无效', assignment.id))
            continue
        if assignment.courier_id != batch.courier_id:
            blockers.append(_blocker('ASSIGNMENT_COURIER_MISMATCH', '配送执行与批次配送员不一致', assignment.id))
        if assignment.status != 'PLANNED':
            blockers.append(_blocker('ASSIGNMENT_NOT_PLANNED', '配送执行状态不允许开始', assignment.id))
        order = orders_by_id.get(assignment.order_id)
        if order is None:
            blockers.append(_blocker('ORDER_NOT_FOUND', '订单不存在', assignment.order_id))
            continue
        campus_mismatch = _campus_mismatch_blocker(db, batch, order, existing=True)
        if campus_mismatch:
            blockers.append(campus_mismatch)
        if order.status != 'READY_FOR_DELIVERY':
            blockers.append(_blocker('ORDER_NOT_READY', '订单当前不在待配送状态', order.id))
        mismatch = _slot_mismatch_blocker(batch, order)
        if mismatch is not None:
            blockers.append(mismatch)
        blockers.extend(_order_blockers(db, order, assignment))
    return blockers


def _refresh_production(db, order: Order) -> None:
    """Refresh shared production projections inside the caller's transaction."""
    from .production import refresh_production

    refresh_production(db, order)


def _refresh_production_safely(db, order: Order) -> None:
    try:
        _refresh_production(db, order)
        db.refresh(order)
    except ImportError:
        # Production module is being integrated by Codex; its absence must be a
        # hard deployment error, but module-level delivery tests patch this hook.
        raise DomainError('PRODUCTION_UNAVAILABLE', '生产模块尚未就绪，不能开始配送', 503)


def _qualify_referral(db, order: Order) -> None:
    from .growth import qualify_referral

    qualify_referral(db, order)


def _audit_batch(db, actor: Actor, batch: DeliveryBatch, action: str, reason: str, data=None) -> None:
    audit(db, actor, action, 'DELIVERY_BATCH', batch.id, reason=reason, data=data or {})


def _active_exception(db, order_id: str, exception_type: str, statuses) -> BusinessException | None:
    return db.scalar(select(BusinessException)
                     .where(BusinessException.order_id == order_id,
                            BusinessException.type == exception_type,
                            BusinessException.status.in_(tuple(statuses)))
                     .order_by(BusinessException.created_at.desc()))


def _approved_location_exception(db, assignment: DeliveryAssignment) -> BusinessException | None:
    rows = db.scalars(select(BusinessException)
                      .where(BusinessException.order_id == assignment.order_id,
                             BusinessException.type == 'LOCATION_EXCEPTION',
                             BusinessException.status == 'APPROVED'))
    for exception in rows:
        data = exception.data or {}
        if data.get('assignmentId') == assignment.id and data.get('assignmentVersion') == assignment.version:
            return exception
    return None


def _location_exception_approval_view(exception: BusinessException) -> dict:
    data = exception.data or {}
    return {
        'id': exception.id,
        'status': 'APPROVED',
        'assignmentId': data.get('assignmentId'),
        'assignmentVersion': int(data.get('assignmentVersion') or 0),
        'reason': exception.reason,
        'failureCode': data.get('code'),
        'approvedAt': data.get('decidedAt') or exception.created_at,
    }


DELIVERY_CAPABILITIES = {'*', 'delivery.manage', 'courier.execute'}


def _valid_courier(db, courier_id: str | None) -> Staff | None:
    """Return an assignable courier.

    Active couriers, dual-role staff and delivery managers can deliver.
    Other ADMINs (for example mail.manage-only) remain ineligible.
    """
    if not courier_id:
        return None
    courier = db.get(Staff, courier_id)
    if courier is None or not courier.enabled or courier.status != 'ACTIVE':
        return None
    if courier.must_change_password:
        return None
    if courier.role == 'COURIER':
        return courier
    if courier.role == 'ADMIN' and DELIVERY_CAPABILITIES.intersection(courier.capabilities or []):
        return courier
    return None


# ---------------------------------------------------------------------------
# public map and slots
# ---------------------------------------------------------------------------


@router.get('/public/map', response_model=Envelope[PublicMapView])
def public_map(db=Depends(get_db)):
    from .models import Installation
    installation = db.get(Installation, 1)
    if installation and installation.fresh and not installation.completed:
        return ok({'version': 1, 'items': [], 'campuses': []})
    ensure_default_campus(db)
    return ok(public_map_data(db))


@router.get('/orders/{order_id}/revision-slot', response_model=Envelope[SlotView | None])
def revision_slot(order_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    order = db.get(Order, order_id)
    authorize_order(db, actor, order, 'ORDER_REVISE_PENDING')
    now = utcnow()
    slot = retained_revision_slot(db, order, now)
    return ok(_slot_view(db, slot, now, public=True, admitted_at=order.created_at) if slot else None)


@router.get('/public/slots', response_model=Envelope[SlotListView])
def public_slots(date: str | None = None, campus_id: str | None = Query(default=None, alias='campusId'), db=Depends(get_db)):
    from .models import Installation
    from .readiness import evaluate
    installation = db.get(Installation, 1)
    if installation and installation.fresh:
        result = evaluate(db, installation)
        if result.state != 'OPEN' or not result.delivery:
            return ok({'items': []})
    now = utcnow()
    today = to_shanghai_date(now)
    query = select(DeliverySlot).where(
        DeliverySlot.enabled.is_(True), DeliverySlot.open_at <= now, DeliverySlot.cutoff_at > now)
    if campus_id:
        query = query.where(DeliverySlot.campus_id == campus_id)
    items = []
    for slot in db.scalars(query):
        if _slot_archived(slot):
            continue
        view = _slot_view(db, slot, now, public=True)
        if view['acceptanceStatus'] == SLOT_OPEN and (view['date'] == date if date else view['date'] >= today):
            items.append(view)
    items.sort(key=lambda view: (view['startsAt'], view['id']))
    return ok({'items': items})


# ---------------------------------------------------------------------------
# admin map configuration
# ---------------------------------------------------------------------------


@router.get('/admin/maps', response_model=Envelope[AdminMapView])
def admin_map(db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    ensure_default_campus(db)
    return ok(admin_map_data(db))


def _check_public_map_asset(db, asset_id: str) -> Asset:
    asset = db.get(Asset, asset_id)
    if (asset is None or asset.deleted_at is not None or asset.status != 'READY'
            or asset.purpose != 'PUBLIC_MAP'):
        raise DomainError('INVALID_PUBLIC_ASSET', '请选择已上传并就绪的公开地图资产', 422)
    return asset


@router.post('/admin/maps', response_model=Envelope[AdminMapView])
def admin_map_publish(payload: MapPublishInput, db=Depends(get_db),
                      actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    campus = ensure_default_campus(db)
    row = get_config(db, 'map')
    lock(db, type(row), row.id, payload.expected_version)
    data = deepcopy(row.data or {})
    current_version = campus.map_version
    current_asset = campus.map_asset_id
    if payload.map_asset_id and payload.map_asset_id != current_asset:
        if not payload.migration_confirmed:
            raise DomainError('MAP_MIGRATION_REQUIRED', '更换底图前必须确认热点已迁移', 422)
        asset = _check_public_map_asset(db, payload.map_asset_id)
        data['assetId'] = asset.id
        data['mapUrl'] = f'/api/v1/assets/{asset.id}/content'
    elif payload.map_asset_id:
        data['assetId'] = payload.map_asset_id
    if payload.version < current_version:
        raise DomainError('MAP_VERSION_CONFLICT', '地图版本不能倒退', 409, {'currentVersion': current_version})

    existing = {location.id: location for location in db.scalars(
        select(Location).where(Location.campus_id == campus.id))}
    seen: set[str] = set()
    changed = payload.map_asset_id not in (None, current_asset)
    for hotspot in payload.hotspots:
        if hotspot.id and hotspot.id in seen:
            raise DomainError('MAP_HOTSPOT_DUPLICATE', '楼栋热点重复', 422, {'id': hotspot.id})
        location = existing.get(hotspot.id) if hotspot.id else None
        if location is None:
            location = Location(id=hotspot.id or None, campus_id=campus.id,
                                name=hotspot.name, type=hotspot.type,
                                x=hotspot.x / 100, y=hotspot.y / 100,
                                enabled=hotspot.enabled, map_version=payload.version)
            db.add(location)
            db.flush()
        else:
            if (location.name, location.type, round(location.x * 100, 4),
                    round(location.y * 100, 4), location.enabled) != (
                    hotspot.name, hotspot.type, round(hotspot.x, 4),
                    round(hotspot.y, 4), hotspot.enabled):
                changed = True
            location.name = hotspot.name
            location.type = hotspot.type
            location.x = hotspot.x / 100
            location.y = hotspot.y / 100
            location.enabled = hotspot.enabled
            location.map_version = payload.version
            touch(location)
        seen.add(location.id)
    removed = [location for location_id, location in existing.items() if location_id not in seen]
    for location in removed:
        referenced = db.scalar(select(func.count(Order.id)).where(Order.location_id == location.id))
        if referenced:
            raise DomainError('RESOURCE_REFERENCED', '楼栋仍被订单引用，请改为停止配送而不是删除',
                              409, {'locationId': location.id})
        db.delete(location)
    new_version = max(payload.version, current_version + 1 if changed and payload.version <= current_version
                      else payload.version)
    if new_version != payload.version:
        for location in db.scalars(select(Location).where(Location.campus_id == campus.id)):
            if location.id in seen:
                location.map_version = new_version
                touch(location)
    campus.map_version = new_version
    campus.map_asset_id = data.get('assetId')
    campus.map_url = data.get('mapUrl') or ''
    campus.published_at = utcnow()
    touch(campus)
    data.update({'mapVersion': new_version, 'publishedAt': utcnow().isoformat(),
                 'migrationConfirmed': payload.migration_confirmed,
                 'hotspotCount': len(seen), 'publishedBy': actor.id})
    row.data = data
    touch(row)
    audit(db, actor, 'MAP_PUBLISHED', 'CONFIG', row.id,
          data={'version': new_version, 'hotspots': len(seen)})
    db.flush()
    return admin_map(db=db, actor=actor)


@router.patch('/admin/maps/{location_id}', response_model=Envelope[LocationView])
def admin_map_update(location_id: str, payload: MapHotspotUpdate, db=Depends(get_db),
                     actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    map_row = get_config(db, 'map')
    location = lock(db, Location, location_id, payload.expected_version)
    if payload.name is not None:
        location.name = payload.name
    if payload.type is not None:
        location.type = payload.type
    geometry_changed = payload.x is not None or payload.y is not None
    if payload.x is not None:
        location.x = payload.x / 100
    if payload.y is not None:
        location.y = payload.y / 100
    if payload.enabled is not None:
        location.enabled = payload.enabled
    map_version = int((map_row.data or {}).get('mapVersion') or location.map_version)
    if geometry_changed:
        map_version += 1
        map_data = deepcopy(map_row.data or {})
        map_data['mapVersion'] = map_version
        map_data['publishedAt'] = utcnow().isoformat()
        map_row.data = map_data
        touch(map_row)
        for other in db.scalars(select(Location)):
            if other.map_version != map_version:
                other.map_version = map_version
                touch(other)
    location.map_version = map_version
    touch(location)
    audit(db, actor, 'MAP_HOTSPOT_UPDATED', 'DELIVERY_LOCATION', location.id,
          reason=payload.reason,
          data={'fields': sorted(payload.model_fields_set - {'expected_version', 'reason'})})
    return ok(_location_view(location, map_version))


@router.delete('/admin/maps/{location_id}', response_model=Envelope[dict])
def admin_map_delete(location_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    location = lock(db, Location, location_id)
    referenced = db.scalar(select(func.count(Order.id)).where(Order.location_id == location.id))
    if referenced:
        raise DomainError('RESOURCE_REFERENCED', '楼栋仍被订单引用，请先停止配送', 409)
    db.delete(location)
    audit(db, actor, 'MAP_HOTSPOT_DELETED', 'DELIVERY_LOCATION', location_id)
    return ok({'id': location_id, 'deleted': True})


@router.get('/admin/campuses', response_model=Envelope[CampusListView])
def admin_campuses(db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return ok(admin_campuses_data(db))


@router.post('/admin/campuses', response_model=Envelope[CampusView])
def admin_campus_create(payload: CampusCreateInput, db=Depends(get_db),
                        actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return ok(create_campus(db, payload, actor))


@router.patch('/admin/campuses/{campus_id}', response_model=Envelope[CampusView])
def admin_campus_update(campus_id: str, payload: CampusUpdateInput, db=Depends(get_db),
                        actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return ok(update_campus(db, campus_id, payload, actor))


@router.delete('/admin/campuses/{campus_id}', response_model=Envelope[dict])
def admin_campus_delete(campus_id: str, db=Depends(get_db),
                        actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return ok(delete_campus(db, campus_id, actor))


@router.post('/admin/campuses/{campus_id}/map', response_model=Envelope[CampusView])
def admin_campus_publish(campus_id: str, payload: CampusMapPublishInput,
                         db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return ok(publish_campus(db, campus_id, payload, actor))


# ---------------------------------------------------------------------------
# admin slots
# ---------------------------------------------------------------------------


@router.get('/admin/delivery-staff', response_model=Envelope[DeliveryStaffListView])
@router.get('/admin/couriers', response_model=Envelope[DeliveryStaffListView])
def admin_delivery_staff(db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    """Minimal eligible-courier catalog for dispatchers without staff.manage.

    Deliberately excludes the private staff directory (username, contact data,
    password/session metadata and unrelated capability grants).  Only role,
    active state and the delivery-relevant capability are exposed.
    """
    require_admin(actor, 'delivery.manage')
    rows = db.scalars(select(Staff)
                      .where(Staff.enabled.is_(True), Staff.status == 'ACTIVE')
                      .order_by(Staff.name, Staff.id))
    items = []
    for row in rows:
        if _valid_courier(db, row.id) is None:
            continue
        capabilities = [cap for cap in (row.capabilities or [])
                        if cap in DELIVERY_CAPABILITIES]
        items.append({'id': row.id, 'name': _staff_display_name(db, row), 'role': row.role,
                      'enabled': row.enabled, 'status': row.status,
                      'capabilities': capabilities})
    return ok({'items': items})


@router.get('/admin/slots', response_model=Envelope[AdminSlotListView])
def admin_slots(date: str | None = None, include_archived: bool = False,
                campus_id: str | None = Query(default=None, alias='campusId'),
                db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    query = select(DeliverySlot)
    if campus_id:
        query = query.where(DeliverySlot.campus_id == campus_id)
    if date:
        query = query.where(DeliverySlot.date == date)
    now = utcnow()
    slots = list(db.scalars(query.order_by(DeliverySlot.starts_at, DeliverySlot.id)))
    items = [_slot_view(db, slot, now, admin=True) for slot in slots
             if include_archived or not _slot_archived(slot)]
    return ok({'items': items})


def _validate_slot_capacity(slot: DeliverySlot, capacity: int) -> None:
    if capacity < slot.occupied:
        raise DomainError('SLOT_CAPACITY_BELOW_OCCUPIED', '容量不能低于已占用数量', 409,
                          {'occupied': slot.occupied})


def _require_future_auto_publish_cutoff(cutoff: datetime | None) -> None:
    if cutoff is None or cutoff <= utcnow():
        message = '请在截单前开启自动发布，已截单的批次可手动发布'
        raise DomainError('AUTO_PUBLISH_CUTOFF_PASSED', message, 422,
                          field_errors={'autoPublish': [message]})


def _slot_creation_window(payload: SlotInput) -> tuple[datetime, datetime, datetime, datetime]:
    acceptance = payload.acceptance()
    if acceptance is None:
        raise DomainError('SLOT_CONFIG_REQUIRED', '请填写开放下单时间与截单时间', 422,
                          field_errors={'openAt': ['请填写开放下单时间'],
                                        'cutoffAt': ['请填写截单时间']})
    open_at, cutoff_at = acceptance
    if payload.auto_publish:
        _require_future_auto_publish_cutoff(cutoff_at)
    starts_at, ends_at = payload.window()
    return starts_at, ends_at, open_at, cutoff_at


def _create_slot(db, actor: Actor, payload: SlotInput) -> DeliverySlot:
    starts_at, ends_at, open_at, cutoff_at = _slot_creation_window(payload)
    slot = DeliverySlot(campus_id=payload.campus_id, date=payload.date, name=payload.name,
                        starts_at=starts_at, ends_at=ends_at, open_at=open_at, cutoff_at=cutoff_at,
                        capacity=payload.capacity, occupied=0, enabled=payload.enabled,
                        data={'createdBy': actor.id, 'autoPublish': payload.auto_publish, 'history': []})
    db.add(slot)
    db.flush()
    audit(db, actor, 'DELIVERY_SLOT_CREATED', 'DELIVERY_SLOT', slot.id,
          reason=payload.reason or '', data={'date': slot.date, 'capacity': slot.capacity,
                                             'campusId': slot.campus_id, 'autoPublish': payload.auto_publish})
    return slot


@router.post('/admin/slots', response_model=Envelope[AdminSlotView])
def admin_slot_create(payload: SlotInput, db=Depends(get_db),
                      actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    advisory_lock(db, _SLOT_CONFIG_LOCK)
    if db.get(Campus, payload.campus_id) is None:
        raise DomainError('CAMPUS_CONFIG_MISSING', '校区不存在', 409)
    slot = _create_slot(db, actor, payload)
    return ok(_slot_view(db, slot, utcnow(), admin=True))


@router.get('/admin/slots/import/template', response_class=Response, responses={
    200: {'description': '配送时段 Excel 模板', 'content': {XLSX_TYPE: {
        'schema': {'type': 'string', 'format': 'binary'},
    }}},
})
def admin_slot_import_template(db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    campuses = list(db.scalars(select(Campus.name).where(Campus.selection_enabled.is_(True))
                              .order_by(Campus.sort_order, Campus.name)))
    today = date_type.fromisoformat(to_shanghai_date(utcnow()))
    filename = quote('配送时段导入模板.xlsx')
    return Response(slot_template(campuses, today), media_type=XLSX_TYPE, headers={
        'Content-Disposition': f"attachment; filename=delivery-slots.xlsx; filename*=UTF-8''{filename}",
        'Cache-Control': 'no-store',
    })


def _check_slot_import(
    db, rows: list[ImportRow], campuses: dict[str, Campus],
) -> tuple[list[SlotImportRowPreview], list[SlotImportIssue]]:
    campus_ids = {row.slot.campus_id for row in rows}
    starts = {row.slot.window()[0] for row in rows}
    stored = db.scalars(select(DeliverySlot).where(DeliverySlot.campus_id.in_(campus_ids),
                                                  DeliverySlot.starts_at.in_(starts))) if rows else []
    existing = {(slot.campus_id, slot.name.strip(), slot.starts_at, slot.ends_at)
                for slot in stored if not _slot_archived(slot)}
    checked: list[SlotImportRowPreview] = []
    issues: list[SlotImportIssue] = []
    seen = set()
    for row in rows:
        payload = row.slot
        campus = campuses.get(payload.campus_id)
        if campus is None or campus.name != row.campus_name or not campus.selection_enabled:
            issues.append(SlotImportIssue(row=row.number, message='配送校区已变更或关闭，请重新下载模板核对。'))
            continue
        try:
            starts_at, ends_at, open_at, cutoff_at = _slot_creation_window(payload)
        except DomainError as error:
            issues.append(SlotImportIssue(row=row.number, message=error.message))
            continue
        key = (campus.id, payload.name, starts_at, ends_at)
        if key in existing or key in seen:
            message = '系统中已有相同校区、名称和时间的配送时段。' if key in existing else '表格内存在重复时段。'
            issues.append(SlotImportIssue(row=row.number, message=message))
            continue
        seen.add(key)
        checked.append(SlotImportRowPreview(
            row=row.number, campus_name=campus.name, name=payload.name, date=payload.date,
            start=payload.start, end=payload.end, open_at=open_at, cutoff_at=cutoff_at,
            capacity=payload.capacity, enabled=payload.enabled, auto_publish=payload.auto_publish,
        ))
    return checked, issues


def _preview_slot_import(db, actor: Actor, content: bytes):
    campuses = list(db.scalars(select(Campus)))
    rows, parse_issues = parse_slot_workbook(content, {campus.name: campus for campus in campuses})
    checked, validation_issues = _check_slot_import(db, rows, {campus.id: campus for campus in campuses})
    issues = sorted([*parse_issues, *validation_issues], key=lambda issue: issue.row)
    plan_id = None
    if not issues:
        plan = BatchPlan(staff_id=actor.staff_id, expires_at=utcnow() + PLAN_TTL, data={
            'action': _SLOT_IMPORT_ACTION,
            'rows': [{'row': row.number, 'campusName': row.campus_name,
                      'slot': row.slot.model_dump(mode='json', by_alias=True)} for row in rows],
        })
        db.add(plan)
        db.flush()
        plan_id = plan.id
    return ok(SlotImportPreview(plan_id=plan_id, rows=checked, errors=issues))


@router.post('/admin/slots/import/preview', response_model=Envelope[SlotImportPreview])
def admin_slot_import_preview(request: Request, file: UploadFile = File(...), db=Depends(get_db),
                              actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    if not (file.filename or '').lower().endswith('.xlsx'):
        raise DomainError('SLOT_IMPORT_INVALID_FILE', '请选择 .xlsx 文件', 422)
    content = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) > MAX_UPLOAD_BYTES:
        raise DomainError('SLOT_IMPORT_FILE_TOO_LARGE', 'Excel 文件不能超过 2 MB', 422)
    return idempotent_call(db, actor, request, request.headers.get('idempotency-key'),
                           {'sha256': sha256(content).hexdigest()},
                           lambda: _preview_slot_import(db, actor, content))


@router.post('/admin/slots/import/commit', response_model=Envelope[SlotImportResult])
def admin_slot_import_commit(payload: SlotImportCommit, db=Depends(get_db),
                             actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    plan = lock(db, BatchPlan, payload.plan_id)
    data = plan.data or {}
    if plan.staff_id != actor.staff_id or data.get('action') != _SLOT_IMPORT_ACTION:
        raise DomainError('NOT_FOUND', '导入预览不存在或不可访问', 404)
    if plan.committed_at is not None:
        return ok(SlotImportResult(created_count=data['createdCount']))
    if plan.expires_at <= utcnow():
        raise DomainError('PLAN_EXPIRED', '导入预览已过期，请重新分析 Excel', 409)
    rows = [ImportRow(row['row'], row['campusName'], SlotInput.model_validate(row['slot']))
            for row in data['rows']]
    advisory_lock(db, _SLOT_CONFIG_LOCK)
    campuses = db.scalars(select(Campus).where(Campus.id.in_({row.slot.campus_id for row in rows}))
                          .order_by(Campus.id).with_for_update())
    _, issues = _check_slot_import(db, rows, {campus.id: campus for campus in campuses})
    if issues:
        raise DomainError('SLOT_IMPORT_CHANGED', '配送时段配置已变化，请重新分析 Excel', 409,
                          {'rows': [issue.model_dump(by_alias=True) for issue in issues]})
    for row in rows:
        _create_slot(db, actor, row.slot)
    plan.data = {'action': _SLOT_IMPORT_ACTION, 'createdCount': len(rows)}
    plan.committed_at = utcnow()
    touch(plan)
    audit(db, actor, 'DELIVERY_SLOTS_IMPORTED', 'BATCH_PLAN', plan.id,
          data={'createdCount': len(rows)})
    return ok(SlotImportResult(created_count=len(rows)))


@router.patch('/admin/slots/{slot_id}', response_model=Envelope[AdminSlotView])
def admin_slot_update(slot_id: str, payload: SlotUpdate, db=Depends(get_db),
                      actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    advisory_lock(db, _SLOT_CONFIG_LOCK)
    slot = lock(db, DeliverySlot, slot_id, payload.expected_version)
    if _slot_archived(slot):
        raise DomainError('SLOT_ARCHIVED', '时段已归档，不能继续编辑', 409,
                          {'slotId': slot.id})
    previous_campus_id = slot.campus_id
    if payload.campus_id is not None and payload.campus_id != slot.campus_id:
        if db.get(Campus, payload.campus_id) is None:
            raise DomainError('CAMPUS_CONFIG_MISSING', '校区不存在', 409)
        if _slot_campus_referenced(db, slot.id):
            raise DomainError('SLOT_CAMPUS_LOCKED', '时段已被业务引用，不能更换校区', 409)
        slot.campus_id = payload.campus_id
    data = deepcopy(slot.data or {})
    history = list(data.get('history') or [])
    previous_auto_publish = data.get('autoPublish') is True
    auto_publish = previous_auto_publish if payload.auto_publish is None else payload.auto_publish
    before = {'campusId': previous_campus_id, 'date': slot.date, 'name': slot.name, 'start': to_shanghai_hhmm(slot.starts_at),
              'end': to_shanghai_hhmm(slot.ends_at),
              'openAt': slot.open_at.isoformat() if slot.open_at else None,
              'cutoffAt': slot.cutoff_at.isoformat() if slot.cutoff_at else None,
              'capacity': slot.capacity,
              'enabled': slot.enabled, 'autoPublish': previous_auto_publish, 'version': slot.version}
    window_supplied = (payload.date is not None or payload.start is not None
                       or payload.end is not None)
    acceptance_supplied = payload.open_at is not None or payload.cutoff_at is not None
    if window_supplied:
        if payload.date is None or payload.start is None or payload.end is None:
            raise DomainError('SLOT_WINDOW_INCOMPLETE', '调整时段必须同时提供日期、开始与结束时间', 422)
    if acceptance_supplied and (payload.open_at is None or payload.cutoff_at is None):
        raise DomainError('SLOT_CONFIG_INCOMPLETE', '调整接单规则必须同时提供开放下单时间与截单时间', 422)
    window_changed = window_supplied and (
        payload.date != slot.date or payload.start != to_shanghai_hhmm(slot.starts_at)
        or payload.end != to_shanghai_hhmm(slot.ends_at))
    acceptance_changed = acceptance_supplied and (
        payload.open_at != slot.open_at or payload.cutoff_at != slot.cutoff_at)
    # Ordinary edit forms repost existing window fields. Only a real time
    # change invokes the arrangement guard; preserve the original instants.
    if window_changed or acceptance_changed:
        if slot.sealed_at is not None:
            raise DomainError('SLOT_SEALED', '时段已封批，不能再调整配送或接单时间', 409,
                              {'slotId': slot.id})
        live_orders = _slot_order_count(db, slot.id)
        live_batches = _slot_batch_count(db, slot.id)
        filling_rules = (not window_changed and acceptance_changed
                         and (slot.open_at is None or slot.cutoff_at is None)
                         and (slot.open_at is None or payload.open_at == slot.open_at)
                         and (slot.cutoff_at is None or payload.cutoff_at == slot.cutoff_at))
        if _slot_time_lock(slot, live_orders, live_batches) and not filling_rules:
            message = ('该时段仍有有效预约，请通过订单调整配送时段' if live_orders else
                       '该时段已有配送批次或履约记录，不能修改原时间')
            raise DomainError('SLOT_TIME_LOCKED', message, 409,
                              {'slotId': slot.id, 'orderCount': live_orders,
                               'batchCount': live_batches})
        starts_at, ends_at = payload.window() if window_changed else (
            slot.starts_at, slot.ends_at)
        new_date = payload.date or slot.date
        opens = payload.open_at if payload.open_at is not None else slot.open_at
        cutoff = payload.cutoff_at if payload.cutoff_at is not None else slot.cutoff_at
        if opens is None or cutoff is None:
            raise DomainError('SLOT_CONFIG_REQUIRED', '请填写开放下单时间与截单时间', 422,
                              field_errors={'openAt': ['请填写开放下单时间'],
                                            'cutoffAt': ['请填写截单时间']})
        from .delivery_schemas import slot_acceptance_window
        opens, cutoff, resolved_start, resolved_end = slot_acceptance_window(
            new_date, to_shanghai_hhmm(starts_at), to_shanghai_hhmm(ends_at), opens, cutoff)
        slot.date = new_date
        if window_changed:
            slot.starts_at = resolved_start
            slot.ends_at = resolved_end
            # A vacated regular batch may be reused by the next settlement.
            campus = db.get(Campus, slot.campus_id) if slot.campus_id else None
            for batch in db.scalars(slot_batches(slot.id).where(empty_auto_batch())
                                    .order_by(DeliveryBatch.id).with_for_update()):
                batch.starts_at = resolved_start
                batch.ends_at = resolved_end
                if campus and batch.name == f"{before['date']} {before['name']} · {campus.name}":
                    batch.name = f'{new_date} {payload.name or slot.name} · {campus.name}'
                touch(batch)
        slot.open_at = opens
        slot.cutoff_at = cutoff
    if payload.name is not None:
        slot.name = payload.name
    if payload.capacity is not None:
        _validate_slot_capacity(slot, payload.capacity)
        slot.capacity = payload.capacity
    if payload.enabled is not None:
        slot.enabled = payload.enabled
    if auto_publish and (not previous_auto_publish or acceptance_changed):
        _require_future_auto_publish_cutoff(slot.cutoff_at)
    changed = before != {'campusId': slot.campus_id, 'date': slot.date, 'name': slot.name,
                         'start': to_shanghai_hhmm(slot.starts_at),
                         'end': to_shanghai_hhmm(slot.ends_at),
                         'openAt': slot.open_at.isoformat() if slot.open_at else None,
                         'cutoffAt': slot.cutoff_at.isoformat() if slot.cutoff_at else None,
                         'capacity': slot.capacity, 'enabled': slot.enabled,
                         'autoPublish': auto_publish, 'version': slot.version}
    if changed:
        history.append({'before': before, 'at': utcnow().isoformat(), 'by': actor.id,
                        'reason': payload.reason or ''})
    data['autoPublish'] = auto_publish
    data['history'] = history[-50:]
    slot.data = data
    touch(slot)
    audit(db, actor, 'DELIVERY_SLOT_UPDATED', 'DELIVERY_SLOT', slot.id,
          reason=payload.reason or '', data={'changed': changed, 'campusId': slot.campus_id,
                                             'previousCampusId': previous_campus_id,
                                             'autoPublish': auto_publish, 'previousAutoPublish': previous_auto_publish})
    return ok(_slot_view(db, slot, utcnow(), admin=True))


def _schedule_snapshot(db, batch_ids, order_ids=()) -> dict:
    """Persist the reviewed identities as well as versions, including members.

    Automatic collection can add an assignment without editing batch metadata,
    so checking only the batch version cannot validate an impact preview.
    """
    batches = list(db.execute(select(
        DeliveryBatch.id, DeliveryBatch.version, DeliveryBatch.status,
        DeliveryBatch.slot_id, DeliveryBatch.group_id, DeliveryBatch.campus_id,
        DeliveryBatch.courier_id, DeliveryBatch.starts_at, DeliveryBatch.ends_at,
        DeliveryBatch.deleted_at).where(DeliveryBatch.id.in_(sorted(set(batch_ids))))
        .order_by(DeliveryBatch.id)))
    assignments = list(db.execute(select(
        DeliveryAssignment.id, DeliveryAssignment.version, DeliveryAssignment.order_id,
        DeliveryAssignment.batch_id, DeliveryAssignment.status,
        DeliveryAssignment.courier_id, DeliveryAssignment.address_review).where(
        DeliveryAssignment.batch_id.in_(sorted(set(batch_ids))),
        DeliveryAssignment.active.is_(True)).order_by(DeliveryAssignment.id)))
    ids = sorted(set(order_ids) | {row.order_id for row in assignments})
    orders = list(db.execute(select(
        Order.id, Order.version, Order.status, Order.confirmed_slot_id,
        Order.deleted_at).where(Order.id.in_(ids)).order_by(Order.id)))
    def values(rows):
        return [[value.isoformat() if isinstance(value, datetime) else value
                 for value in row] for row in rows]
    return {'batches': values(batches), 'assignments': values(assignments),
            'orders': values(orders)}


def _seal_snapshot(db, slot: DeliverySlot) -> dict:
    batch_ids = list(db.scalars(operational_slot_batches(slot.id).with_only_columns(DeliveryBatch.id)))
    order_ids = list(db.scalars(current_slot_orders(slot.id).with_only_columns(Order.id)))
    return {'campusId': slot.campus_id, 'schedule': _schedule_snapshot(db, batch_ids, order_ids)}


@router.post('/admin/slots/{slot_id}/seal/preview', response_model=Envelope[SlotSealPlanView])
def admin_slot_seal_preview(slot_id: str, payload: SlotSealPreview, db=Depends(get_db),
                            actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    slot = db.get(DeliverySlot, slot_id)
    if slot is None:
        raise DomainError('NOT_FOUND', '配送时段不存在', 404)
    if payload.expected_version is not None and payload.expected_version != slot.version:
        raise DomainError('VERSION_CONFLICT', '时段已被修改，请刷新后重试', 409,
                          {'expectedVersion': payload.expected_version,
                           'currentVersion': slot.version})
    snapshot = _seal_snapshot(db, slot)
    preview = seal_preview(db, slot, actor)
    plan = BatchPlan(
        staff_id=actor.staff_id, expires_at=utcnow() + PLAN_TTL,
        data={'action': 'SEAL_SLOT', 'slotId': slot.id,
              'expectedVersion': slot.version, 'campusId': slot.campus_id,
              'blockers': preview['blockers'], 'impact': preview['impact'],
              'snapshot': snapshot})
    db.add(plan)
    db.flush()
    return ok({'planId': plan.id, 'action': 'SEAL_SLOT',
               'slot': _slot_view(db, slot, utcnow(), admin=True),
               'blockers': preview['blockers'], 'impact': preview['impact'],
               'expiresAt': plan.expires_at})


@router.post('/admin/slots/{slot_id}/seal', response_model=Envelope[SlotSealResultView])
def admin_slot_seal(slot_id: str, payload: SlotSealCommit, db=Depends(get_db),
                    actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    slot = lock(db, DeliverySlot, slot_id, payload.expected_version)
    if _slot_archived(slot):
        raise DomainError('SLOT_ARCHIVED', '已归档时段不能封批', 409, {'slotId': slot.id})
    if slot.sealed_at is not None:
        raise DomainError('SLOT_ALREADY_SEALED', '该时段已封批，不能重复操作', 409,
                          {'slotId': slot.id, 'sealedAt': slot.sealed_at.isoformat()})
    plan = None
    if payload.plan_id:
        plan = lock(db, BatchPlan, payload.plan_id)
        if (plan.committed_at is not None or plan.expires_at <= utcnow()
                or plan.staff_id != actor.staff_id
                or (plan.data or {}).get('action') != 'SEAL_SLOT'
                or (plan.data or {}).get('slotId') != slot.id
                or (plan.data or {}).get('campusId') != slot.campus_id):
            raise DomainError('PLAN_STALE', '封批预览已失效，请重新预览', 409,
                              {'planId': payload.plan_id})
        if (plan.data or {}).get('expectedVersion') != slot.version:
            raise DomainError('PLAN_STALE', '时段已变化，请重新预览封批影响', 409,
                              {'planId': payload.plan_id})
    preview = seal_preview(db, slot, actor)
    if (plan.data or {}).get('snapshot') != _seal_snapshot(db, slot):
        raise DomainError('PLAN_STALE', '封批影响名单已变化，请重新预览', 409,
                          {'planId': payload.plan_id})
    if preview['blockers']:
        raise DomainError('SEAL_BLOCKED', '当前存在阻断，不能封批', 409,
                          {'slotId': slot.id, 'blockers': preview['blockers']})
    apply_seal(db, slot, actor, payload.reason, payload.plan_id)
    batches = preview['impact']['batchCount']
    if plan is not None:
        plan.committed_at = utcnow()
        plan.data = {**(plan.data or {}), 'committed': True,
                     'committedBy': actor.staff_id,
                     'committedAt': utcnow().isoformat()}
        touch(plan)
    audit(db, actor, 'DELIVERY_SLOT_SEALED', 'DELIVERY_SLOT', slot.id,
          reason=payload.reason, data={'planId': payload.plan_id, 'batchCount': batches})
    return ok({'slot': _slot_view(db, slot, utcnow(), admin=True),
               'planId': payload.plan_id, 'sealedAt': slot.sealed_at,
               'sealedByName': _staff_display_name(db, db.get(Staff, slot.sealed_by)),
               'sealReason': payload.reason, 'batchCount': batches})


@router.delete('/admin/slots/{slot_id}', response_model=Envelope[dict])
def admin_slot_delete(slot_id: str, payload: SlotDeleteInput | None = None,
                      db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    slot = lock(db, DeliverySlot, slot_id,
                payload.expected_version if payload else None)
    if _slot_archived(slot):
        return ok({'id': slot_id, 'deleted': True, 'archived': True})
    live_orders = list(db.scalars(current_slot_orders(slot.id)))
    live_batches = list(db.scalars(operational_slot_batches(slot.id).where(
        DeliveryBatch.status != 'COMPLETED')))
    if live_orders or live_batches:
        raise DomainError('SLOT_IN_USE', '时段仍被进行中订单或批次引用，不能删除',
                          409, {'slotId': slot.id,
                                'orderIds': sorted(order.id for order in live_orders),
                                'batchIds': sorted(batch.id for batch in live_batches)})
    reason = (payload.reason if payload else None) or '管理员移除配送时段'
    data = deepcopy(slot.data or {})
    history = list(data.get('history') or [])
    history.append({'action': 'ARCHIVE', 'before': _slot_snapshot(slot),
                    'at': utcnow().isoformat(), 'by': actor.id, 'reason': reason})
    data.update({'archivedAt': utcnow().isoformat(), 'archivedBy': actor.id,
                 'archiveReason': reason, 'history': history[-50:]})
    slot.data = data
    slot.enabled = False
    touch(slot)
    audit(db, actor, 'DELIVERY_SLOT_ARCHIVED', 'DELIVERY_SLOT', slot.id,
          reason=reason, data={'orderIds': [], 'batchIds': []})
    return ok({'id': slot_id, 'deleted': True, 'archived': True})


# ---------------------------------------------------------------------------
# batch CRUD and lifecycle
# ---------------------------------------------------------------------------


@router.get('/admin/delivery-repair/preview', response_model=Envelope[dict])
def admin_delivery_repair_preview(db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    from .delivery_repair import delivery_repair_preview
    return ok(delivery_repair_preview(db))


@router.get('/admin/batches', response_model=Envelope[BatchListView])
def admin_batches(status: str | None = None, courier_id: str | None = None,
                  date: str | None = None, db=Depends(get_db),
                  actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    query = select(DeliveryBatch).where(DeliveryBatch.deleted_at.is_(None), ~empty_auto_batch())
    if status:
        query = query.where(DeliveryBatch.status == status)
    else:
        query = query.where(DeliveryBatch.data['autoArchivedAt'].as_string().is_(None))
    if courier_id:
        query = query.where(DeliveryBatch.courier_id == courier_id)
    batches = list(db.scalars(query.order_by(DeliveryBatch.starts_at, DeliveryBatch.id)))
    if date:
        batches = [batch for batch in batches if to_shanghai_date(batch.starts_at) == date]
    views = [_batch_view(db, batch) for batch in batches]
    return ok({'items': sorted(views, key=_batch_work_key)})


@router.get('/admin/batches/{batch_id}', response_model=Envelope[BatchView])
def admin_batch(batch_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    batch = db.get(DeliveryBatch, batch_id)
    if batch is None or batch.deleted_at is not None:
        raise DomainError('NOT_FOUND', '批次不存在或不可访问', 404)
    return ok(_batch_view(db, batch))


@router.post('/admin/batches', response_model=Envelope[BatchView])
def admin_batch_create(payload: BatchCreate, db=Depends(get_db),
                       actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    slot = None
    if payload.slot_id:
        slot = db.get(DeliverySlot, payload.slot_id, with_for_update=True)
        if slot is None:
            raise DomainError('SLOT_NOT_FOUND', '配送时段不存在', 404,
                              {'slotId': payload.slot_id})
        if _slot_archived(slot):
            raise DomainError('SLOT_UNAVAILABLE', '配送时段已移除，不能创建批次', 409,
                              {'slotId': slot.id})
        if not slot.enabled:
            raise DomainError('SLOT_UNAVAILABLE', '配送时段已关闭，不能创建批次', 409,
                              {'slotId': slot.id})
        from .delivery_scope import ensure_slot_campus
        campus = ensure_slot_campus(db, slot, payload.campus_id or slot.campus_id)
        starts_at, ends_at = slot.starts_at, slot.ends_at
    else:
        campus = db.get(Campus, payload.campus_id) if payload.campus_id else None
        if campus is None:
            raise DomainError('CAMPUS_CONFIG_MISSING', '自定义批次须指定有效校区', 409)
        try:
            starts_at, ends_at = payload.window()
        except ValueError as error:
            raise DomainError('INVALID_WINDOW', str(error), 422) from error
    if starts_at <= utcnow():
        raise DomainError('BATCH_WINDOW_STARTED', '配送开始时间已到，请选择未来的时段', 409)
    group = group_for_slot_campus(db, slot, campus) if slot is not None else None
    courier_id = payload.courier_id or None
    if courier_id and _valid_courier(db, courier_id) is None:
        raise DomainError('COURIER_INVALID', '配送员不可用', 422)
    data = {'createdBy': actor.id, 'history': []}
    if slot is not None:
        data.update({'slotId': slot.id, 'slotSnapshot': _slot_snapshot(slot)})
    batch = DeliveryBatch(name=payload.name, courier_id=courier_id, starts_at=starts_at,
                          ends_at=ends_at, status='PLANNED', reason=payload.reason,
                          slot_id=slot.id if slot is not None else None,
                          campus_id=campus.id, group_id=group.id if group else None,
                          source='MANUAL', is_regular=False, data=data)
    db.add(batch)
    db.flush()
    _audit_batch(db, actor, batch, 'BATCH_CREATED', payload.reason,
                 {'startsAt': starts_at.isoformat(), 'endsAt': ends_at.isoformat(),
                  'slotId': slot.id if slot is not None else None})
    return ok(_batch_view(db, batch))


def _payload_window(payload: dict) -> tuple[datetime, datetime]:
    starts_at = payload.get('startsAt') or payload.get('starts_at')
    ends_at = payload.get('endsAt') or payload.get('ends_at')
    if starts_at or ends_at:
        try:
            return batch_window(None, None, datetime.fromisoformat(starts_at),
                                datetime.fromisoformat(ends_at))
        except (TypeError, ValueError) as error:
            raise DomainError('INVALID_WINDOW', str(error), 422) from error
    try:
        return batch_window(payload.get('date'), payload.get('time'))
    except ValueError as error:
        raise DomainError('INVALID_WINDOW', str(error), 422) from error


@router.patch('/admin/batches/{batch_id}', response_model=Envelope[BatchView])
def admin_batch_update(batch_id: str, payload: BatchUpdate, db=Depends(get_db),
                       actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    batch, _orders, assignments = _lock_batch_context(
        db, batch_id, payload.expected_version, active_only=True)
    if batch.status in ('DELIVERING', 'COMPLETED', 'CANCELLED'):
        raise DomainError('INVALID_TRANSITION', '当前批次状态不能编辑', 409, {'status': batch.status})
    name_changed = payload.name is not None and payload.name != batch.name
    window_changed = False
    window_fields = {'date', 'time', 'starts_at', 'ends_at'} & payload.model_fields_set
    if window_fields:
        if {'starts_at', 'ends_at'} & window_fields:
            starts_at, ends_at = batch_window(None, None, payload.starts_at, payload.ends_at)
            window_changed = (starts_at, ends_at) != (batch.starts_at, batch.ends_at)
        else:
            starts_at, ends_at = batch_window(payload.date, payload.time)
            window_changed = (to_shanghai_date(starts_at) != to_shanghai_date(batch.starts_at)
                              or to_shanghai_window(starts_at, ends_at)
                              != to_shanghai_window(batch.starts_at, batch.ends_at))
        if window_changed and (batch.slot_id or (batch.data or {}).get('slotId') or assignments):
            raise DomainError(
                'CHANGE_PREVIEW_REQUIRED',
                '该批次已有配送安排或订单，请通过“调整配送安排”预览并提交', 409,
                {'batchId': batch.id})
    next_courier = (payload.courier_id or None) if 'courier_id' in payload.model_fields_set else batch.courier_id
    courier_changed = next_courier != batch.courier_id
    first_assignment = bool(next_courier and courier_changed and _can_assign_first_courier(batch, assignments))
    assignment_only = first_assignment and not (name_changed or window_changed)
    reason = (payload.reason or '').strip()
    if not reason and not assignment_only:
        raise DomainError('BATCH_EDIT_REASON_REQUIRED', '请填写修改原因', 422,
                          field_errors={'reason': ['请填写修改原因']})
    before = _batch_view(db, batch)
    if name_changed:
        batch.name = payload.name
    if window_changed:
        batch.starts_at, batch.ends_at = starts_at, ends_at
    if courier_changed:
        if next_courier and _valid_courier(db, next_courier) is None:
            raise DomainError('COURIER_INVALID', '配送员不可用', 422)
        batch.courier_id = next_courier
        now = utcnow().isoformat()
        for assignment in assignments:
            if assignment.status == 'DELIVERED':
                continue
            assignment.courier_id = batch.courier_id
            change = ({'assignedAt': now, 'assignedBy': actor.id} if first_assignment else
                      {'reassignedAt': now, 'reassignedBy': actor.id, 'reassignmentReason': reason})
            assignment.data = {**(assignment.data or {}), **change}
            touch(assignment)
    if reason:
        batch.reason = reason
    data = deepcopy(batch.data or {})
    if courier_changed:
        data['hasAssignedCourier'] = True
    history = list(data.get('history') or [])
    history.append({'action': 'ASSIGN_COURIER' if assignment_only else 'EDIT', 'before': before,
                    'at': utcnow().isoformat(), 'by': actor.id, 'reason': reason})
    data['history'] = history[-50:]
    batch.data = data
    touch(batch)
    audit_data = {'fields': sorted(payload.model_fields_set - {'expected_version', 'reason'})}
    if courier_changed:
        audit_data.update(previousCourierId=before['courierId'], courierId=batch.courier_id)
    _audit_batch(db, actor, batch, 'BATCH_COURIER_ASSIGNED' if assignment_only else 'BATCH_UPDATED',
                 reason, audit_data)
    return ok(_batch_view(db, batch))


def _release_assignments(db, batch: DeliveryBatch, actor: Actor, reason: str,
                         status: str = 'CANCELLED') -> None:
    for assignment in _active_batch_assignments(db, batch.id):
        if assignment.status == 'DELIVERED':
            continue
        assignment.active = False
        assignment.status = status
        assignment.data = {**(assignment.data or {}),
                           'releasedAt': utcnow().isoformat(),
                           'releasedBy': actor.id, 'releaseReason': reason}
        touch(assignment)
        order = db.get(Order, assignment.order_id)
        if order is not None and order.status in ('READY_FOR_DELIVERY', 'DELIVERY_EXCEPTION'):
            order.status = 'READY_FOR_DELIVERY'
            order.data = {**(order.data or {}),
                          'deliveryReleasedAt': utcnow().isoformat(),
                          'deliveryReleaseReason': reason,
                          'lastBatchId': batch.id}
            touch(order)
    db.flush()


def _destination_blockers(db, assignments) -> list[dict]:
    return [_blocker('DESTINATION_REQUIRED',
                     '已付款订单仍需配送，请先用「转移订单」为其安排新的配送时段', order.id)
            for assignment in assignments
            if assignment.status != 'DELIVERED'
            and (order := db.get(Order, assignment.order_id)) is not None
            and order.status not in ('CANCELLED', 'DELIVERED') and _payment_confirmed(order)]


def _batch_delete_or_cancel(db, actor: Actor, batch: DeliveryBatch, reason: str,
                            *, delete: bool) -> None:
    if batch.status in ('DELIVERING', 'COMPLETED'):
        raise DomainError('INVALID_TRANSITION', '配送中或已完成批次不能取消或删除', 409,
                          {'status': batch.status})
    assignments = _active_batch_assignments(db, batch.id)
    destination_blockers = _destination_blockers(db, assignments)
    if destination_blockers:
        raise DomainError('DESTINATION_REQUIRED', '请先安排待配送订单的目标批次', 409,
                          {'blockers': destination_blockers})
    if any(assignment.status in ('STARTED', 'DELIVERED') for assignment in assignments):
        raise DomainError('BATCH_HAS_STARTED_EXECUTIONS',
                          '请先处理已开始的配送执行和已送达凭证', 409)
    snapshot = _batch_view(db, batch)
    _release_assignments(db, batch, actor, reason)
    history = list((batch.data or {}).get('history') or [])
    history.append({'action': 'DELETE' if delete else 'CANCEL', 'before': snapshot,
                    'at': utcnow().isoformat(), 'by': actor.id, 'reason': reason})
    batch.status = 'CANCELLED'
    batch.reason = reason
    batch.data = {**(batch.data or {}), 'history': history[-50:],
                  'snapshot': snapshot, 'deletedBy': actor.id}
    if delete:
        batch.deleted_at = utcnow()
    touch(batch)
    db.flush()
    _audit_batch(db, actor, batch, 'BATCH_DELETED' if delete else 'BATCH_CANCELLED', reason,
                 {'snapshotId': batch.id})


def _batch_to_trash(db, actor: Actor, batch: DeliveryBatch, reason: str):
    """Delete a batch through the recoverable trash instead of hiding it silently."""
    if batch.deleted_at is not None:
        raise DomainError('INVALID_TRANSITION', '批次已删除', 409, {'status': batch.status})
    if batch.status == 'DELIVERING':
        raise DomainError('INVALID_TRANSITION', '配送中批次不能删除，请先处理实际配送执行', 409,
                          {'status': batch.status})
    assignments = _active_batch_assignments(db, batch.id)
    destination_blockers = _destination_blockers(db, assignments)
    if destination_blockers:
        raise DomainError('DESTINATION_REQUIRED', '请先安排待配送订单的目标批次', 409,
                          {'blockers': destination_blockers})
    if any(assignment.status == 'STARTED' for assignment in assignments):
        raise DomainError('BATCH_HAS_STARTED_EXECUTIONS',
                          '请先处理已开始的配送执行和已送达凭证', 409)
    from .maintenance import move_to_trash
    snapshot = _batch_view(db, batch)
    entry = move_to_trash(db, actor, 'BATCH', batch, reason,
                          {'statusBefore': batch.status})
    history = list((batch.data or {}).get('history') or [])
    history.append({'action': 'DELETE', 'before': snapshot,
                    'at': utcnow().isoformat(), 'by': actor.id, 'reason': reason})
    batch.status = 'CANCELLED'
    batch.reason = reason
    batch.data = {**(batch.data or {}), 'history': history[-50:], 'snapshot': snapshot,
                  'deletedBy': actor.id, 'trashId': entry.id}
    db.flush()
    _audit_batch(db, actor, batch, 'BATCH_DELETED', reason, {'snapshotId': batch.id})
    return entry


@router.delete('/admin/batches/{batch_id}', response_model=Envelope[BatchView])
def admin_batch_delete(batch_id: str, payload: BatchVersionInput | None = None,
                       db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    batch, _orders, _assignments = _lock_batch_context(
        db, batch_id, payload.expected_version if payload else None, active_only=True)
    reason = (payload.reason if payload else None) or '管理员删除配送批次'
    _batch_to_trash(db, actor, batch, reason)
    return ok(_batch_view(db, batch))


@router.post('/admin/batches/{batch_id}/publish', response_model=Envelope[BatchView])
def admin_batch_publish(batch_id: str, payload: BatchVersionInput, db=Depends(get_db),
                        actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    batch, orders, assignments = _lock_batch_context(db, batch_id, payload.expected_version)
    _publish_batch(db, actor, batch, orders, assignments, (payload.reason or '').strip())
    return ok(_batch_view(db, batch))


def _publish_batch(db, actor: Actor, batch: DeliveryBatch, orders: dict[str, Order],
                   assignments: list[DeliveryAssignment],
                   reason: str = '', *, automatic: bool = False) -> None:
    if batch.deleted_at or batch.status not in ('PLANNED', 'POSTPONED'):
        raise DomainError('INVALID_TRANSITION', '只有规划中或已延期的批次可以发布', 409,
                          {'status': batch.status})
    scope = _batch_scope_blocker(db, batch, existing=bool(orders))
    if scope:
        raise DomainError(scope['code'], scope['message'], 409)
    if not assignments:
        raise DomainError('BATCH_EMPTY', '批次没有配送订单，不能发布', 409)
    if _valid_courier(db, batch.courier_id) is None:
        raise DomainError('COURIER_REQUIRED', '发布前必须分配有效配送员', 422)
    if any(assignment.courier_id != batch.courier_id or assignment.status != 'PLANNED'
           or orders[assignment.order_id].deleted_at
           or orders[assignment.order_id].status in ('PENDING_CONFIRMATION', 'CANCELLED')
           for assignment in assignments):
        raise DomainError('BATCH_INVALID_MEMBERS', '批次包含失效订单或分配，请核对名单后发布', 409)
    batch_slot_id = _batch_slot_id(batch)
    slot_ids = {batch_slot_id} | {_order_effective_slot_id(order) for order in orders.values()}
    for slot_id in sorted(slot_ids - {None}):
        slot = db.get(DeliverySlot, slot_id)
        if slot is None or _slot_archived(slot):
            raise DomainError('SLOT_UNAVAILABLE', '批次关联的配送时段不可用', 409,
                              {'slotId': slot_id})
        if (slot_id == batch_slot_id or slot.cutoff_at is not None) and not batch_effective_sealed(slot, utcnow()):
            raise DomainError('BATCH_NOT_SEALED', '接单截止或提前封批后才能发布批次', 409,
                              {'batchId': batch.id, 'slotId': slot.id,
                               'cutoffAt': slot.cutoff_at.isoformat() if slot.cutoff_at else None})
    for order in orders.values():
        mismatch = _campus_mismatch_blocker(db, batch, order, existing=True)
        if mismatch:
            raise DomainError(mismatch['code'], mismatch['message'], 409)
    batch.status = 'PUBLISHED'
    data = deepcopy(batch.data or {})
    data['publishedAt'] = utcnow().isoformat()
    data['publishedBy'] = actor.id
    data['publishedAutomatically'] = automatic
    data.pop('autoPublishBlockedReason', None)
    if reason:
        data['publishReason'] = reason
    batch.data = data
    batch.reason = reason or batch.reason
    touch(batch)
    _audit_batch(db, actor, batch, 'BATCH_PUBLISHED', reason, {'automatic': automatic})
    from .growth import notify_courier_dispatch
    notify_courier_dispatch(db, batch)


def archive_expired_empty_batches(db, now: datetime, *, limit: int = 50) -> int:
    """Retire expired drafts without changing assignments or delivery history."""
    has_active_assignment = select(DeliveryAssignment.id).where(
        DeliveryAssignment.batch_id == DeliveryBatch.id,
        DeliveryAssignment.active.is_(True)).exists()
    candidates = db.scalars(select(DeliveryBatch).where(
        DeliveryBatch.deleted_at.is_(None),
        DeliveryBatch.status == 'PLANNED',
        DeliveryBatch.ends_at <= now - timedelta(hours=24),
        ~has_active_assignment,
    ).order_by(DeliveryBatch.ends_at, DeliveryBatch.id).limit(limit)
      .with_for_update(skip_locked=True).execution_options(populate_existing=True))
    count = 0
    archive_reason = '配送时段结束超过 24 小时，空批次自动归档'
    for batch in candidates:
        if _active_batch_assignments(db, batch.id):
            continue
        batch.status = 'CANCELLED'
        batch.reason = batch.reason or archive_reason
        batch.data = {**(batch.data or {}), 'autoArchivedAt': now.isoformat()}
        touch(batch)
        audit(db, 'system', 'BATCH_AUTO_ARCHIVED', 'DELIVERY_BATCH', batch.id, reason=archive_reason)
        count += 1
    return count


def due_auto_publish_batch_ids(db, *, limit: int = 30) -> list[str]:
    now = utcnow()
    slot_reference = func.coalesce(
        DeliveryBatch.slot_id,
        func.nullif(DeliveryBatch.data['slotId'].as_string(), ''),
        func.nullif(DeliveryBatch.data['slot_id'].as_string(), ''),
        func.nullif(DeliveryBatch.data['slotSnapshot']['id'].as_string(), ''))
    window_ended = (DeliverySlot.ends_at <= now) | (DeliveryBatch.ends_at <= now)
    return list(db.scalars(select(DeliveryBatch.id)
                           .join(DeliverySlot, DeliverySlot.id == slot_reference)
                           .where(DeliverySlot.data['autoPublish'].as_boolean().is_(True),
                                  DeliverySlot.data['archivedAt'].as_string().is_(None),
                                  DeliverySlot.cutoff_at <= now,
                                  DeliveryBatch.status == 'PLANNED', DeliveryBatch.deleted_at.is_(None),
                                  batch_has_delivery_tasks(),
                                  DeliveryBatch.data['publishedAt'].as_string().is_(None),
                                  DeliveryBatch.data['publicationWithdrawnAt'].as_string().is_(None),
                                  DeliveryBatch.data['autoPublishBlockedReason'].as_string().is_(None))
                           .order_by(window_ended, DeliverySlot.cutoff_at, DeliveryBatch.id).limit(limit)))


def auto_publish_batch(db, batch_id: str) -> str:
    batch, orders, assignments = _lock_batch_context(db, batch_id)
    slot_id = _batch_slot_id(batch)
    slot = db.get(DeliverySlot, slot_id) if slot_id else None
    data = batch.data or {}
    now = utcnow()
    if (not assignments or batch.deleted_at or batch.status != 'PLANNED' or data.get('publishedAt')
            or data.get('publicationWithdrawnAt') or data.get('autoPublishBlockedReason')
            or slot is None or _slot_archived(slot) or (slot.data or {}).get('autoPublish') is not True
            or slot.cutoff_at is None or slot.cutoff_at > now):
        return 'skipped'

    actor = Actor(staff_id='system:delivery-auto-publish')
    try:
        if now >= min(slot.ends_at, batch.ends_at):
            raise DomainError('AUTO_PUBLISH_WINDOW_ENDED', '配送窗口已结束，请核对后手动安排', 409)
        if ((get_config(db, 'workflow').data or {}).get('pauses') or {}).get('delivery'):
            raise DomainError('DELIVERY_PAUSED', '配送已暂停，请恢复后手动发布', 409)
        with db.begin_nested():
            _publish_batch(db, actor, batch, orders, assignments, automatic=True)
    except DomainError as error:
        batch.data = {**data, 'autoPublishBlockedReason': error.message}
        touch(batch)
        _audit_batch(db, actor, batch, 'BATCH_AUTO_PUBLISH_BLOCKED', error.message, {'code': error.code})
        return 'blocked'
    return 'published'


@router.post('/admin/batches/{batch_id}/withdraw-publication', response_model=Envelope[BatchView])
def admin_batch_withdraw_publication(batch_id: str, payload: BatchWithdrawPublication,
                                     db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    batch, orders, assignments = _lock_batch_context(db, batch_id, payload.expected_version)
    if _batch_has_delivered(db, batch):
        raise DomainError('BATCH_HAS_DELIVERED', '已有订单确认送达，不能撤回发布', 409)
    if batch.status not in ('PUBLISHED', 'DELIVERING'):
        raise DomainError('INVALID_TRANSITION', '只有已发布或配送中的批次可以撤回发布', 409)
    started = batch.status == 'DELIVERING'
    if started and not payload.confirm_no_handover:
        raise DomainError('HANDOVER_CONFIRMATION_REQUIRED', '请确认所有资料尚未交给客户', 422,
                          field_errors={'confirmNoHandover': ['请确认所有资料尚未交给客户']})

    now = utcnow().isoformat()
    reason = (payload.reason or '').strip()
    data = dict(batch.data or {})
    previous = {key: data.pop(key, None) for key in (
        'publishedAt', 'publishedBy', 'publishedAutomatically', 'publishReason', 'startedAt', 'startedBy')}
    batch.data = {**data, 'publicationWithdrawnAt': now}
    batch.status = 'PLANNED'
    touch(batch)
    for assignment in assignments:
        if assignment.status != 'STARTED':
            continue
        assignment_data = dict(assignment.data or {})
        assignment_data.pop('startedAt', None)
        assignment_data.pop('startedBy', None)
        assignment.data = {**(assignment.data or {}), 'publicationWithdrawnAt': now}
        _deactivate_assignment(db, assignment, actor, reason)
        # Keep membership and courier while retiring the old execution scope.
        db.add(DeliveryAssignment(
            order_id=assignment.order_id, batch_id=batch.id, courier_id=assignment.courier_id,
            status='PLANNED', active=True, address_review=assignment.address_review,
            data={**assignment_data, 'replacesAssignmentId': assignment.id}))
        order = orders[assignment.order_id]
        if order.status == 'DELIVERING':
            order.status = 'READY_FOR_DELIVERY'
            order_data = dict(order.data or {})
            order_data.pop('delivery', None)
            order.data = order_data
            touch(order)
            audit(db, actor, 'DELIVERY_START_WITHDRAWN', 'ORDER', order.id,
                  reason=reason, data={'batchId': batch.id, 'assignmentId': assignment.id})
    _audit_batch(db, actor, batch, 'BATCH_PUBLICATION_WITHDRAWN', reason,
                 {'before': previous, 'confirmNoHandover': payload.confirm_no_handover})
    from .mail import cancel_queued_courier_dispatch
    cancel_queued_courier_dispatch(db, batch.id)
    db.flush()
    return ok(_batch_view(db, batch))


def _lock_batches(db, ids) -> dict[str, DeliveryBatch]:
    result = {}
    for batch_id in sorted(set(ids)):
        result[batch_id] = lock(db, DeliveryBatch, batch_id)
    return result


def _lock_orders(db, ids) -> dict[str, Order]:
    result = {}
    for order_id in sorted(set(ids)):
        result[order_id] = lock(db, Order, order_id)
    return result


def _lock_assignments(db, order_ids) -> list[DeliveryAssignment]:
    if not order_ids:
        return []
    return list(db.scalars(select(DeliveryAssignment)
                           .where(DeliveryAssignment.order_id.in_(sorted(set(order_ids))))
                           .order_by(DeliveryAssignment.id)
                           .with_for_update().execution_options(populate_existing=True)))


def _lock_schedule_slots(db, batches, orders=(), target_slot_id=None) -> None:
    ids = {_batch_slot_id(batch) for batch in batches} | {
        _order_effective_slot_id(order) for order in orders} | {target_slot_id}
    for slot_id in sorted(ids - {None}):
        lock(db, DeliverySlot, slot_id)


def _lock_batch_context(db, batch_id: str, expected_version: int | None = None,
                        *, active_only: bool = True):
    """Lock a batch's work in order: orders, slots, assignments, then batch.

    Batch metadata is read unlocked first only to discover the order ids.  A
    concurrent membership change is detected after the batch lock and aborted,
    so callers never write a stale projection.  The batch row must be last:
    after_sales holds the order/assignment locks before refreshing its batch,
    and taking the batch first here would deadlock against that path.
    """
    batch = db.get(DeliveryBatch, batch_id)
    if batch is None or batch.deleted_at:
        raise DomainError('NOT_FOUND', '批次不存在或不可访问', 404)
    statement = select(DeliveryAssignment).where(
        DeliveryAssignment.batch_id == batch_id)
    if active_only:
        statement = statement.where(DeliveryAssignment.active.is_(True))
    statement = statement.order_by(DeliveryAssignment.id)
    initial = list(db.scalars(statement))
    order_ids = sorted({assignment.order_id for assignment in initial})
    orders = _lock_orders(db, order_ids)
    _lock_schedule_slots(db, [batch], orders.values())
    _lock_assignments(db, order_ids)
    locked_batch = lock(db, DeliveryBatch, batch_id, expected_version)
    current = list(db.scalars(statement))
    if [assignment.id for assignment in current] != [assignment.id for assignment in initial]:
        raise DomainError('BATCH_CHANGED', '批次内容已变化，请刷新后重试', 409)
    return locked_batch, orders, current


@router.post('/admin/batches/{batch_id}/start', response_model=Envelope[BatchOperationResultView])
@router.post('/courier/batches/{batch_id}/start', response_model=Envelope[BatchOperationResultView])
def batch_start(batch_id: str, payload: BatchVersionInput, db=Depends(get_db),
                actor: Actor = Depends(actor_dep)):
    require_staff(actor)
    if _is_admin(actor):
        # The shared admin/courier start endpoint used to let any ADMIN start
        # any batch through the _is_admin bypass.  Scheduling/starting is a
        # delivery.manage action; assigned COURIERs keep their own path below.
        require_admin(actor, 'delivery.manage')
    batch, orders, assignments = _lock_batch_context(
        db, batch_id, payload.expected_version, active_only=True)
    if not _is_admin(actor) and (
            batch.courier_id != actor.staff_id
            or _valid_courier(db, actor.staff_id) is None):
        raise DomainError('FORBIDDEN', '只能开始分配给自己的配送批次', 403)
    for order in orders.values():
        _refresh_production_safely(db, order)
    blockers = _start_blockers(db, batch, assignments, orders)
    if blockers:
        raise DomainError('BATCH_NOT_READY', '批次仍有未满足条件的订单，整批未开始配送',
                          409, {'blockers': blockers})
    now = utcnow()
    for assignment in assignments:
        assignment.status = 'STARTED'
        assignment.data = {**(assignment.data or {}),
                           'startedAt': now.isoformat(), 'startedBy': actor.id}
        touch(assignment)
    for order in orders.values():
        order.status = 'DELIVERING'
        order.data = {**(order.data or {}), 'delivery': {
            'batchId': batch.id, 'assignmentId': next(
                assignment.id for assignment in assignments if assignment.order_id == order.id),
            'courierId': batch.courier_id, 'startedAt': now.isoformat(),
            'window': {'startsAt': batch.starts_at.isoformat(), 'endsAt': batch.ends_at.isoformat()},
        }}
        touch(order)
        audit(db, actor, 'DELIVERY_STARTED', 'ORDER', order.id,
              data={'batchId': batch.id, 'courierId': batch.courier_id})
    batch.status = 'DELIVERING'
    batch.data = {**(batch.data or {}), 'startedAt': now.isoformat(), 'startedBy': actor.id}
    touch(batch)
    _audit_batch(db, actor, batch, 'BATCH_STARTED', payload.reason or '',
                 {'assignmentIds': [assignment.id for assignment in assignments]})
    db.flush()
    # One status notification per order for this batch transition.  The
    # versioned business key deduplicates an idempotent replay.
    from .growth import notify_order_event
    for order in orders.values():
        notify_order_event(db, order, 'STATUS_UPDATED')
    return ok({'action': 'START', 'batches': [_batch_view(db, batch)],
               'orders': [_delivery_order_view(db, order, actor) for order in orders.values()]})


# ---------------------------------------------------------------------------
# batch operations: preview -> commit
# ---------------------------------------------------------------------------


def _operation_order_ids(db, payload: BatchOperationPreview) -> list[str]:
    whole_batch = payload.action in ('MERGE', 'RESCHEDULE', 'CANCEL', 'DELETE', 'PUBLISH', 'START')
    ids = set() if whole_batch else set(payload.order_ids)
    if payload.action in ('REMOVE', 'TRANSFER', 'SPLIT', 'RESCHEDULE', 'CANCEL', 'DELETE',
                          'MERGE', 'PUBLISH', 'START') and not ids:
        for batch_id in payload.source_batch_ids:
            ids.update(assignment.order_id for assignment in _active_batch_assignments(db, batch_id))
    return sorted(ids)


def _source_assignments(db, source_ids) -> list[DeliveryAssignment]:
    if not source_ids:
        return []
    return list(db.scalars(select(DeliveryAssignment)
                           .where(DeliveryAssignment.batch_id.in_(sorted(set(source_ids))),
                                  DeliveryAssignment.active.is_(True))
                           .order_by(DeliveryAssignment.id)))


def _slot_mismatch_blocker(target: DeliveryBatch, order: Order) -> dict | None:
    if order.fulfillment_method == 'PICKUP':
        return _blocker('FULFILLMENT_METHOD_MISMATCH', '自取订单无法加入配送批次', order.id)
    slot_id = _batch_slot_id(target)
    order_slot_id = _order_effective_slot_id(order)
    if slot_id and order_slot_id and slot_id != order_slot_id:
        return _blocker('ORDER_SLOT_MISMATCH',
                        '订单所选时段与批次不一致，请先在订单中调整配送时段', order.id)
    return None


def _order_campus_id(db, order: Order) -> str | None:
    if not order.location_id:
        return None
    location = db.get(Location, order.location_id)
    return location.campus_id if location is not None else None


def _batch_campus_ids(db, batch: DeliveryBatch) -> set[str]:
    ids: set[str] = set()
    for assignment in _active_batch_assignments(db, batch.id):
        order = db.get(Order, assignment.order_id)
        campus_id = _order_campus_id(db, order) if order is not None else None
        if campus_id:
            ids.add(campus_id)
    return ids


def _batch_execution_campus(db, batch: DeliveryBatch, *, existing: bool) -> str | None:
    if batch.campus_id:
        return batch.campus_id if db.get(Campus, batch.campus_id) else None
    if not existing:
        return None
    assignments = _active_batch_assignments(db, batch.id)
    if not assignments:
        return None
    campus_ids = []
    for assignment in assignments:
        member = db.get(Order, assignment.order_id)
        campus_id = _order_campus_id(db, member) if member else None
        if not campus_id or db.get(Campus, campus_id) is None:
            return None
        campus_ids.append(campus_id)
    return campus_ids[0] if len(set(campus_ids)) == 1 else None


def _batch_scope_blocker(db, batch: DeliveryBatch, *, existing: bool = False) -> dict | None:
    campus_id = _batch_execution_campus(db, batch, existing=existing)
    if not campus_id:
        return _blocker('CAMPUS_CONFIG_MISSING', '批次缺少有效校区', batch.id)
    slot_id = _batch_slot_id(batch)
    if batch.group_id:
        group = db.get(DeliveryGroup, batch.group_id)
        if group is None or group.campus_id != campus_id or group.slot_id != slot_id:
            return _blocker('SLOT_CAMPUS_MISMATCH', '批次与配送组归属不一致', batch.id)
    if slot_id:
        slot = db.get(DeliverySlot, slot_id)
        if slot is None or (slot.campus_id != campus_id and not (existing and slot.campus_id is None)):
            return _blocker('SLOT_CAMPUS_MISMATCH', '批次与时段校区不一致', batch.id)
    return None


def _campus_mismatch_blocker(db, target: DeliveryBatch, order: Order, *, existing: bool = False) -> dict | None:
    if existing and not any(a.order_id == order.id for a in _active_batch_assignments(db, target.id)):
        existing = False
    order_campus = _order_campus_id(db, order)
    batch_campus = _batch_execution_campus(db, target, existing=existing)
    if order_campus is None or batch_campus is None:
        return _blocker('CAMPUS_CONFIG_MISSING', '订单或批次缺少校区', order.id)
    if batch_campus != order_campus:
        return _blocker('CAMPUS_MISMATCH', '订单属于其他校区，不能加入该批次', order.id)
    scope = _batch_scope_blocker(db, target, existing=existing)
    if scope:
        return scope
    assignments = _active_batch_assignments(db, target.id)
    for assignment in assignments:
        member = db.get(Order, assignment.order_id)
        member_campus = _order_campus_id(db, member) if member else None
        if not member_campus:
            return _blocker('CAMPUS_CONFIG_MISSING', '批次成员缺少校区', assignment.order_id)
        if member_campus != batch_campus:
            return _blocker('CAMPUS_MIXED', '批次包含多个校区的订单，请先拆分后配送', assignment.order_id)
    return None


def _effective_order_window(db, order: Order) -> tuple[datetime, datetime] | None:
    current = arrangement_for_order(db, order).get('effective') or {}
    if current.get('startsAt') and current.get('endsAt'):
        return (datetime.fromisoformat(current['startsAt'].replace('Z', '+00:00')),
                datetime.fromisoformat(current['endsAt'].replace('Z', '+00:00')))
    slot = db.get(DeliverySlot, _order_effective_slot_id(order))
    return (slot.starts_at, slot.ends_at) if slot is not None else None


def _window_change_blocker(db, target: DeliveryBatch | DeliverySlot, order: Order, reason: str, *,
                           customer_confirmed: bool | None = None,
                           original_window: tuple[datetime, datetime] | None = None) -> dict | None:
    original = original_window or _effective_order_window(db, order)
    if original is None or original == (target.starts_at, target.ends_at):
        return None
    # Only a different delivery *date* is a cross-day move. A window that
    # merely runs past midnight stays on the same date and only needs a reason.
    if to_shanghai_date(original[0]) != to_shanghai_date(target.starts_at) and not customer_confirmed:
        message = ('跨日配送请先在订单中调整配送时段' if customer_confirmed is None
                   else '跨日转移前，请先与客户确认新的配送时间')
        return _blocker('CUSTOMER_CONFIRMATION_REQUIRED', message, order.id)
    if not reason.strip():
        return _blocker('REASON_REQUIRED', '配送窗口变化必须填写公开原因并通知客户', order.id)
    return None


def _transfer_target_slot(payload: BatchOperationPreview) -> str | None:
    if payload.action != 'TRANSFER':
        return None
    slot_id = payload.payload.get('targetSlotId')
    return slot_id if isinstance(slot_id, str) and slot_id else None


def _resolve_transfer_batch(db, payload: BatchOperationPreview) -> DeliveryBatch | None:
    slot_id = _transfer_target_slot(payload)
    slot = db.get(DeliverySlot, slot_id) if slot_id else None
    if slot is None:
        return None
    now = utcnow()
    state = slot_acceptance(db, slot, now, service_open=True)
    return admin_reschedule_batch(db, slot, now, state['status'])


def _preview_operation(db, actor: Actor, payload: BatchOperationPreview) -> dict:
    blockers: list[dict] = []
    impacts: list[dict] = []
    source_batches = []
    for batch_id in sorted(set(payload.source_batch_ids)):
        batch = db.get(DeliveryBatch, batch_id)
        if batch is None or batch.deleted_at:
            raise DomainError('NOT_FOUND', '来源批次不存在或不可访问', 404, {'batchId': batch_id})
        if batch_id not in payload.versions:
            blockers.append(_blocker('VERSION_REQUIRED', '缺少来源批次版本', batch_id))
        elif payload.versions[batch_id] != batch.version:
            blockers.append(_blocker('VERSION_CONFLICT', '批次数据已变化，请刷新后重试', batch_id))
        source_batches.append(batch)
    target_batch = None
    if payload.target_batch_id:
        target_batch = db.get(DeliveryBatch, payload.target_batch_id)
        if target_batch is None or target_batch.deleted_at:
            raise DomainError('NOT_FOUND', '目标批次不存在或不可访问', 404)
        if (payload.target_batch_id in payload.versions
                and payload.versions[payload.target_batch_id] != target_batch.version):
            blockers.append(_blocker('VERSION_CONFLICT', '目标批次数据已变化', target_batch.id))
    order_ids = _operation_order_ids(db, payload)
    orders = {}
    action = payload.action
    for order_id in order_ids:
        order = db.get(Order, order_id)
        if order is None or order.deleted_at:
            # Deleting or cancelling a batch only releases its assignments; a
            # member order that was already removed must not strand the batch.
            if action not in ('DELETE', 'CANCEL'):
                blockers.append(_blocker('ORDER_NOT_FOUND', '订单不存在或已删除', order_id))
        else:
            orders[order_id] = order

    if action == 'MERGE' and target_batch:
        for source in source_batches:
            if not source.campus_id or source.campus_id != target_batch.campus_id:
                blockers.append(_blocker('CAMPUS_MISMATCH', '来源与目标批次校区不一致', source.id))
    selected_campuses = {
        campus_id
        for order in orders.values()
        if (campus_id := _order_campus_id(db, order))
    }
    if action in ('ADD', 'TRANSFER', 'MERGE') and len(selected_campuses) > 1:
        blockers.append(_blocker('CAMPUS_MIXED',
                                 '所选订单包含多个校区，不能放入同一批次'))
    if action in ('ADD',):
        if not target_batch and len(source_batches) == 1:
            target_batch = source_batches[0]
        if target_batch is None:
            blockers.append(_blocker('TARGET_BATCH_REQUIRED', '请选择目标批次'))
        elif target_batch.status in ('DELIVERING', 'COMPLETED', 'CANCELLED'):
            blockers.append(_blocker('BATCH_NOT_EDITABLE', '目标批次不能增加订单', target_batch.id))
        else:
            for order in orders.values():
                if not _payment_confirmed(order):
                    blockers.append(_blocker('PAYMENT_REQUIRED', '人工结算成功后才能安排配送执行', order.id))
                if order.status in ('CANCELLED', 'DELIVERED', 'DELIVERING'):
                    blockers.append(_blocker('ORDER_NOT_AVAILABLE', '订单状态不允许加入批次', order.id))
                existing = _active_assignment(db, order.id)
                if existing is not None:
                    blockers.append(_blocker('ORDER_ALREADY_ASSIGNED',
                                             '订单已有有效配送执行', order.id))
                else:
                    mismatch = _slot_mismatch_blocker(target_batch, order)
                    if mismatch is not None:
                        blockers.append(mismatch)
                    campus_mismatch = _campus_mismatch_blocker(db, target_batch, order)
                    if campus_mismatch is not None:
                        blockers.append(campus_mismatch)
                    window_blocker = _window_change_blocker(
                        db, target_batch, order, str(payload.payload.get('reason') or ''))
                    if window_blocker is not None:
                        blockers.append(window_blocker)
                    impacts.append({'batchId': target_batch.id, 'orderId': order.id,
                                    'pickupCode': order.pickup_code, 'message': '将加入批次'})
    elif action in ('REMOVE', 'TRANSFER', 'SPLIT', 'MERGE'):
        source_assignments = _source_assignments(db, payload.source_batch_ids)
        source_by_id = {batch.id: batch for batch in source_batches}
        assignment_by_order = {assignment.order_id: assignment for assignment in source_assignments}
        if not payload.source_batch_ids:
            blockers.append(_blocker('SOURCE_BATCH_REQUIRED', '请选择来源批次'))
        selected = order_ids if action != 'MERGE' else list(assignment_by_order)
        if not selected:
            blockers.append(_blocker('ORDER_REQUIRED', '请选择订单'))
        transfer = action == 'TRANSFER'
        reason = str(payload.payload.get('reason') or '')
        customer_confirmed = payload.payload.get('customerConfirmed') is True if transfer else None
        requested_slot_id = _transfer_target_slot(payload)
        requested_slot = db.get(DeliverySlot, requested_slot_id) if requested_slot_id else None
        target_slot_id = requested_slot_id or (_batch_slot_id(target_batch) if transfer and target_batch else None)
        destination = target_batch or requested_slot
        expected_window = payload.payload.get('expectedWindow') if transfer else None
        if destination is not None and expected_window is not None:
            try:
                window = _payload_window(expected_window) if isinstance(expected_window, dict) else None
            except DomainError:
                window = None
            if window != (destination.starts_at, destination.ends_at):
                blockers.append(_blocker('DELIVERY_WINDOW_CHANGED', '目标配送时间已变化，请刷新后重新选择'))
        slot_moves = 0
        if action in ('TRANSFER', 'MERGE'):
            if destination is None:
                blockers.append(_blocker('NO_TARGET_BATCH', '请选择可接收订单的配送时段或目标批次'
                                         if transfer else '请选择同校区、同配送时段的有效批次'))
            if target_batch is not None:
                if (target_batch.status in ('DELIVERING', 'COMPLETED', 'CANCELLED')
                        or target_batch.starts_at <= utcnow()):
                    blockers.append(_blocker('BATCH_NOT_EDITABLE', '目标批次已开始或已结束，请选择未来的批次',
                                             target_batch.id))
                elif ((not transfer or target_batch.status == 'PUBLISHED')
                      and _valid_courier(db, target_batch.courier_id) is None):
                    blockers.append(_blocker('COURIER_REQUIRED', '目标批次需要有效配送员，请重新指派或改选批次',
                                             target_batch.id))
                if requested_slot_id and _batch_slot_id(target_batch) != requested_slot_id:
                    blockers.append(_blocker('INVALID_TARGET', '目标批次与所选配送时段不一致，请重新选择',
                                             target_batch.id))
            if target_batch and target_batch.id in payload.source_batch_ids:
                blockers.append(_blocker('INVALID_TARGET', '目标批次不能与来源批次相同', target_batch.id))
        for order_id in selected:
            assignment = assignment_by_order.get(order_id)
            if assignment is None:
                blockers.append(_blocker('ORDER_NOT_IN_SOURCE', '订单不在来源批次', order_id))
                continue
            if assignment.status in ('STARTED', 'DELIVERED'):
                blockers.append(_blocker('ASSIGNMENT_STARTED', '已经开始配送的执行不能转移', assignment.id))
            order = orders.get(order_id)
            if action == 'REMOVE':
                blockers.extend(_destination_blockers(db, [assignment]))
            if order is not None:
                changes_slot = bool(target_slot_id and target_slot_id != _order_effective_slot_id(order))
                if destination is not None and action in ('TRANSFER', 'MERGE'):
                    if transfer and not _payment_confirmed(order):
                        blockers.append(_blocker('PAYMENT_REQUIRED', '人工结算成功后才能安排配送执行', order.id))
                    if changes_slot:
                        slot_moves += 1
                        problem = batch_slot_transfer_problem(db, order, target_batch, target_slot_id)
                        if problem is not None:
                            blockers.append(_blocker(*problem, order.id))
                    elif target_batch is not None:
                        mismatch = _slot_mismatch_blocker(target_batch, order)
                        if mismatch is not None:
                            blockers.append(mismatch)
                    elif requested_slot is not None:
                        blockers.append(_blocker('SLOT_UNCHANGED', '该订单已在所选时段，请选择其他时段', order.id))
                    if target_batch is not None:
                        campus_mismatch = _campus_mismatch_blocker(db, target_batch, order)
                        if campus_mismatch is not None:
                            blockers.append(campus_mismatch)
                    source = source_by_id[assignment.batch_id]
                    window_blocker = _window_change_blocker(
                        db, destination, order, reason, customer_confirmed=customer_confirmed,
                        original_window=(source.starts_at, source.ends_at) if transfer else None)
                    if window_blocker is not None:
                        blockers.append(window_blocker)
                    elif changes_slot and not reason.strip():
                        blockers.append(_blocker('REASON_REQUIRED', '转移到其他配送时段必须填写公开原因', order.id))
                message = {'REMOVE': '将移出批次', 'TRANSFER': '将转移到目标批次',
                           'SPLIT': '将拆分为新批次', 'MERGE': '将合并到目标批次'}[action]
                if changes_slot and destination is not None:
                    message = (f'配送时段将改为 {to_shanghai_date(destination.starts_at)} '
                               f'{to_shanghai_window(destination.starts_at, destination.ends_at)}')
                impacts.append({'batchId': target_batch.id if target_batch else None,
                                'orderId': order.id, 'pickupCode': order.pickup_code, 'message': message})
        if slot_moves > 1:
            target_slot = db.get(DeliverySlot, target_slot_id)
            if target_slot is not None and slot_moves > target_slot.capacity - target_slot.occupied:
                blockers.append(_blocker('SLOT_FULL', '目标时段剩余名额不足以接收所选订单', target_slot.id))
    elif action == 'RESCHEDULE':
        if not str(payload.payload.get('reason') or '').strip():
            blockers.append(_blocker('REASON_REQUIRED', '调整配送时间必须填写公开原因'))
        try:
            starts_at, ends_at = _payload_window(payload.payload)
        except DomainError as error:
            blockers.append(_blocker('INVALID_WINDOW', error.message))
        else:
            for batch in source_batches:
                if batch.status in ('COMPLETED', 'CANCELLED'):
                    blockers.append(_blocker('BATCH_NOT_EDITABLE', '当前批次不能改期', batch.id))
                else:
                    if to_shanghai_date(batch.starts_at) != to_shanghai_date(starts_at):
                        blockers.append(_blocker('CUSTOMER_CONFIRMATION_REQUIRED',
                                                 '跨日改订请先在订单中调整配送时段', batch.id))
                    impacts.append({'batchId': batch.id,
                                    'message': f'将改期为 {to_shanghai_date(starts_at)} '
                                               f'{to_shanghai_window(starts_at, ends_at)}'})
                    for assignment in _active_batch_assignments(db, batch.id):
                        if assignment.status != 'DELIVERED' and assignment.order_id in orders:
                            order = orders[assignment.order_id]
                            impacts.append({'batchId': batch.id, 'orderId': order.id,
                                            'pickupCode': order.pickup_code,
                                            'message': '预计窗口将调整，提交后通知客户'})
    elif action in ('CANCEL', 'DELETE'):
        if not payload.payload.get('reason'):
            blockers.append(_blocker('REASON_REQUIRED', '取消或删除批次必须填写原因'))
        for batch in source_batches:
            blockers.extend(_destination_blockers(db, _source_assignments(db, [batch.id])))
            if batch.status == 'DELIVERING':
                blockers.append(_blocker('BATCH_NOT_EDITABLE', '配送中批次不能取消或删除',
                                         batch.id))
            elif action == 'CANCEL' and batch.status == 'COMPLETED':
                blockers.append(_blocker('BATCH_NOT_EDITABLE', '已完成批次不能取消，只能删除',
                                         batch.id))
            for assignment in _source_assignments(db, [batch.id]):
                if assignment.status == 'STARTED':
                    blockers.append(_blocker('BATCH_HAS_STARTED_EXECUTIONS',
                                             '存在已开始的配送执行', assignment.id))
                elif action == 'CANCEL' and assignment.status == 'DELIVERED':
                    blockers.append(_blocker('BATCH_HAS_DELIVERED',
                                             '已完成配送的批次不能取消，只能删除',
                                             assignment.id))
            impacts.append({'batchId': batch.id,
                            'message': '将删除批次并移入回收站，24 小时内可恢复'
                                       if action == 'DELETE'
                                       else '将取消批次并释放未送达订单'})
    elif action == 'PUBLISH':
        for batch in source_batches:
            if batch.status not in ('PLANNED', 'POSTPONED'):
                blockers.append(_blocker('INVALID_TRANSITION', '只有规划中或已延期批次可以发布', batch.id))
            if _valid_courier(db, batch.courier_id) is None:
                blockers.append(_blocker('COURIER_REQUIRED', '发布前必须分配有效配送员', batch.id))
            impacts.append({'batchId': batch.id, 'message': '将发布配送计划，不标记订单配送中'})
    elif action == 'START':
        if not source_batches:
            blockers.append(_blocker('SOURCE_BATCH_REQUIRED', '请选择批次'))
        for batch in source_batches:
            assignments = _active_batch_assignments(db, batch.id)
            batch_orders = {assignment.order_id: orders.get(assignment.order_id)
                            for assignment in assignments}
            blockers.extend(_start_blockers(db, batch, assignments,
                                            {key: value for key, value in batch_orders.items()
                                             if value is not None}))
            impacts.append({'batchId': batch.id, 'message': '将整批开始配送'})
    else:
        blockers.append(_blocker('UNKNOWN_ACTION', '不支持的批量操作'))
    for batch in source_batches:
        if batch.status == 'DELIVERING' and action in ('ADD', 'REMOVE', 'TRANSFER', 'SPLIT', 'MERGE'):
            blockers.append(_blocker('BATCH_DELIVERING', '配送中批次不能调整订单', batch.id))
    return {'blockers': blockers, 'impacts': impacts}


def _store_plan(db, actor: Actor, payload: BatchOperationPreview, preview: dict,
                snapshot: dict) -> BatchPlan:
    plan = BatchPlan(staff_id=actor.staff_id, expires_at=utcnow() + PLAN_TTL, data={
        'action': payload.action,
        'orderIds': payload.order_ids,
        'sourceBatchIds': payload.source_batch_ids,
        'targetBatchId': payload.target_batch_id,
        'versions': payload.versions,
        'payload': payload.payload,
        'blockers': preview['blockers'],
        'impacts': preview['impacts'],
        'snapshot': snapshot,
    })
    db.add(plan)
    db.flush()
    return plan


@router.post('/admin/batch-operations/preview', response_model=Envelope[BatchPlanView])
def batch_operation_preview(payload: BatchOperationPreview, db=Depends(get_db),
                            actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    target_slot_id = _transfer_target_slot(payload)
    if target_slot_id and not payload.target_batch_id:
        target_batch = _resolve_transfer_batch(db, payload)
        if target_batch is not None:
            payload = payload.model_copy(update={'target_batch_id': target_batch.id})
    batch_ids = payload.source_batch_ids + ([payload.target_batch_id] if payload.target_batch_id else [])
    snapshot = _schedule_snapshot(db, batch_ids, _operation_order_ids(db, payload))
    if target_slot_id:
        slot = db.get(DeliverySlot, target_slot_id)
        snapshot['targetSlotVersion'] = slot.version if slot is not None else None
    preview = _preview_operation(db, actor, payload)
    plan = _store_plan(db, actor, payload, preview, snapshot)
    return ok({'planId': plan.id, 'action': payload.action,
               'blockers': preview['blockers'], 'impacts': preview['impacts'],
               'expiresAt': plan.expires_at})


def _assign_order(db, batch: DeliveryBatch, order: Order, actor: Actor,
                  reason: str, *, customer_confirmed: bool | None = None,
                  original_window: tuple[datetime, datetime] | None = None) -> DeliveryAssignment:
    if not _payment_confirmed(order):
        raise DomainError('PAYMENT_REQUIRED', '人工结算成功后才能安排配送执行', 409,
                          {'orderId': order.id})
    original_window = original_window or _effective_order_window(db, order)
    window_blocker = _window_change_blocker(db, batch, order, reason,
                                           customer_confirmed=customer_confirmed,
                                           original_window=original_window)
    if window_blocker is not None:
        raise DomainError(window_blocker['code'], window_blocker['message'], 409,
                          {'orderId': order.id})
    existing = db.scalar(select(DeliveryAssignment)
                         .where(DeliveryAssignment.order_id == order.id,
                                DeliveryAssignment.active.is_(True))
                         .with_for_update())
    if existing is not None:
        if existing.batch_id == batch.id:
            return existing
        raise DomainError('BATCH_CONFLICT', '订单已有其他有效配送批次', 409,
                          {'orderId': order.id, 'batchId': existing.batch_id})
    mismatch = _slot_mismatch_blocker(batch, order)
    if mismatch is not None:
        raise DomainError(mismatch['code'], mismatch['message'], 409,
                          {'orderId': order.id, 'slotId': _batch_slot_id(batch)})
    campus_mismatch = _campus_mismatch_blocker(db, batch, order)
    if campus_mismatch is not None:
        raise DomainError(campus_mismatch['code'], campus_mismatch['message'], 409,
                          {'orderId': order.id, 'campusId': _order_campus_id(db, order)})
    assignment = DeliveryAssignment(
        order_id=order.id, batch_id=batch.id, courier_id=batch.courier_id,
        status='PLANNED', active=True, address_review=bool(order.address_review),
        data={'assignedAt': utcnow().isoformat(), 'assignedBy': actor.id,
              'reason': reason, 'locationSnapshot': _location_snapshot(db, order)})
    db.add(assignment)
    try:
        db.flush()
    except IntegrityError as error:
        raise DomainError('BATCH_CONFLICT', '订单已有其他有效配送批次', 409,
                          {'orderId': order.id}) from error
    if original_window is not None and original_window != (batch.starts_at, batch.ends_at):
        change = record_change(
            db, order, kind='ETA_UPDATED',
            original={'startsAt': original_window[0].isoformat(),
                      'endsAt': original_window[1].isoformat()},
            proposed={'startsAt': batch.starts_at.isoformat(), 'endsAt': batch.ends_at.isoformat()},
            reason=reason, actor_id=actor.id, batch_id=batch.id, slot_id=_batch_slot_id(batch))
        from .growth import notify_delivery_change
        notify_delivery_change(db, order, change)
    # A merchant-rework order may still point at an old DELIVERING batch whose
    # only executed assignment was deactivated by after_sales.  Creating the new
    # assignment is the point where that old projection can be closed, so the
    # historical batch never remains DELIVERING forever.
    previous_batch_ids = sorted(set(db.scalars(
        select(DeliveryAssignment.batch_id).where(DeliveryAssignment.order_id == order.id))))
    for previous_batch_id in previous_batch_ids:
        if previous_batch_id != batch.id:
            refresh_batch(db, previous_batch_id)
    return assignment


def _deactivate_assignment(db, assignment: DeliveryAssignment, actor: Actor, reason: str,
                           status='CANCELLED') -> None:
    assignment.active = False
    assignment.status = status
    assignment.data = {**(assignment.data or {}), 'releasedAt': utcnow().isoformat(),
                       'releasedBy': actor.id, 'releaseReason': reason}
    touch(assignment)
    db.flush()


def _execute_operation(db, actor: Actor, action: str, payload: BatchOperationPreview,
                       source_batches: dict[str, DeliveryBatch],
                       target_batch: DeliveryBatch | None,
                       orders: dict[str, Order], reason: str) -> list[DeliveryBatch]:
    affected: list[DeliveryBatch] = []
    if action == 'ADD':
        batch = target_batch or next(iter(source_batches.values()))
        for order in orders.values():
            _assign_order(db, batch, order, actor, reason)
        touch(batch)
        affected.append(batch)
    elif action in ('REMOVE', 'TRANSFER', 'SPLIT'):
        targets = [target_batch] if target_batch else []
        source_assignments = _source_assignments(db, list(source_batches))
        by_order = {assignment.order_id: assignment for assignment in source_assignments}
        if action == 'SPLIT':
            source = next(iter(source_batches.values()))
            source_data = source.data or {}
            split_data = {'splitFrom': source.id, 'createdBy': actor.id}
            if source_data.get('slotId'):
                split_data.update({'slotId': source_data['slotId'],
                                   'slotSnapshot': source_data.get('slotSnapshot')})
            split = DeliveryBatch(
                name=f'{source.name} · 拆分', courier_id=source.courier_id,
                starts_at=source.starts_at, ends_at=source.ends_at,
                status='PLANNED', reason=reason, data=split_data,
                slot_id=source.slot_id or source_data.get('slotId'),
                campus_id=source.campus_id, group_id=source.group_id,
                source='SPLIT', is_regular=False,
                sealed_at=source.sealed_at, sealed_by=source.sealed_by,
                seal_reason=source.seal_reason)
            db.add(split)
            db.flush()
            target_batch = split
            targets = [split]
            affected.append(split)
        transfer_slot = (_transfer_target_slot(payload) or (_batch_slot_id(target_batch) if target_batch else None)
                         if action == 'TRANSFER' else None)
        customer_confirmed = payload.payload.get('customerConfirmed') is True if action == 'TRANSFER' else None
        for order_id in sorted(orders):
            assignment = by_order.get(order_id)
            if assignment is None:
                continue
            order = orders[order_id]
            if transfer_slot and transfer_slot != _order_effective_slot_id(order):
                target_batch = apply_reschedule(db, actor, order, transfer_slot, reason,
                                                target_batch=target_batch, batch_transfer=True)
                targets = [target_batch]
            else:
                _deactivate_assignment(db, assignment, actor, reason)
                if action != 'REMOVE':
                    source = source_batches[assignment.batch_id]
                    _assign_order(db, target_batch, order, actor, reason, customer_confirmed=customer_confirmed,
                                  original_window=(source.starts_at, source.ends_at) if action == 'TRANSFER' else None)
        for changed_batch in [*source_batches.values(), *targets]:
            touch(changed_batch)
        affected.extend(source_batches.values())
        if action == 'TRANSFER':
            affected.extend(targets)
    elif action == 'MERGE':
        if target_batch is None:
            raise DomainError('TARGET_BATCH_REQUIRED', '请选择目标批次', 422)
        for assignment in _source_assignments(db, list(source_batches)):
            if assignment.status in ('DELIVERED', 'STARTED'):
                continue
            order = db.get(Order, assignment.order_id)
            _deactivate_assignment(db, assignment, actor, reason)
            if order is not None:
                _assign_order(db, target_batch, order, actor, reason)
        for source in source_batches.values():
            if source.id == target_batch.id:
                continue
            source.status = 'CANCELLED'
            source.reason = reason
            source.data = {**(source.data or {}), 'mergedInto': target_batch.id,
                           'mergedAt': utcnow().isoformat(), 'mergedBy': actor.id}
            touch(source)
        affected.append(target_batch)
        touch(target_batch)
        affected.extend(batch for batch in source_batches.values() if batch.id != target_batch.id)
    elif action == 'RESCHEDULE':
        starts_at, ends_at = _payload_window(payload.payload)
        for batch in source_batches.values():
            before = _batch_view(db, batch)
            original = {'startsAt': batch.starts_at.isoformat(),
                        'endsAt': batch.ends_at.isoformat()}
            batch.starts_at, batch.ends_at = starts_at, ends_at
            batch.reason = reason
            for assignment in _active_batch_assignments(db, batch.id):
                if assignment.status == 'DELIVERED':
                    continue
                order = db.get(Order, assignment.order_id)
                if order is not None:
                    change = record_change(
                        db, order, kind='ETA_UPDATED', original=original,
                        proposed={'startsAt': starts_at.isoformat(),
                                  'endsAt': ends_at.isoformat()},
                        reason=reason, actor_id=actor.id, batch_id=batch.id,
                        slot_id=batch.slot_id)
                    from .growth import notify_delivery_change
                    notify_delivery_change(db, order, change)
            data = deepcopy(batch.data or {})
            history = list(data.get('history') or [])
            history.append({'action': 'RESCHEDULE', 'before': before,
                            'at': utcnow().isoformat(), 'by': actor.id, 'reason': reason})
            data['history'] = history[-50:]
            batch.data = data
            touch(batch)
            affected.append(batch)
    elif action in ('CANCEL', 'DELETE'):
        for batch in source_batches.values():
            if action == 'DELETE':
                _batch_to_trash(db, actor, batch, reason)
            else:
                _batch_delete_or_cancel(db, actor, batch, reason, delete=False)
            affected.append(batch)
    return affected


def _courier_batch_states(db, batches):
    counts = Counter(assignment.batch_id for assignment in _source_assignments(db, batches))
    return {batch.id: (batch.status, batch.starts_at, batch.ends_at, counts[batch.id])
            for batch in batches.values()}


def _notify_batch_operation_couriers(db, action, batches, previous):
    from .growth import notify_courier_dispatch
    from .mail import cancel_queued_courier_dispatch

    current = _courier_batch_states(db, batches)
    for batch_id, state in current.items():
        if state == previous[batch_id]:
            continue
        order_count = state[3]
        received_orders = order_count > previous[batch_id][3]
        change = {
            'ADD': '已加入新订单',
            'REMOVE': '已移出订单',
            'TRANSFER': '有订单转入' if received_orders else '订单已转出',
            'SPLIT': '订单已拆分至新批次',
            'MERGE': '有其他批次订单并入' if received_orders else '已合并至其他批次',
            'RESCHEDULE': '配送时间已调整',
            'CANCEL': '本次配送已取消',
            'DELETE': '批次已删除',
        }[action]
        batch = batches[batch_id]
        batch.data = {**(batch.data or {}), 'courierDispatchVersion': batch.version}
        cancel_queued_courier_dispatch(db, batch_id, superseded=True)
        notify_courier_dispatch(db, batch, change=change)


@router.post('/admin/batch-operations/commit', response_model=Envelope[BatchOperationResultView])
def batch_operation_commit(payload: BatchOperationCommit, db=Depends(get_db),
                           actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    plan = lock(db, BatchPlan, payload.plan_id)
    if plan.committed_at is not None:
        raise DomainError('PLAN_ALREADY_COMMITTED', '该操作计划已执行', 409)
    if plan.expires_at <= utcnow():
        raise DomainError('PLAN_EXPIRED', '操作计划已过期，请重新预览', 409)
    if plan.staff_id != actor.staff_id:
        raise DomainError('NOT_FOUND', '操作计划不存在或不可访问', 404)
    data = plan.data or {}
    if data.get('action') == _SLOT_IMPORT_ACTION:
        raise DomainError('NOT_FOUND', '配送批次操作计划不存在', 404)
    operation = BatchOperationPreview(**{
        'action': data.get('action'), 'orderIds': data.get('orderIds') or [],
        'sourceBatchIds': data.get('sourceBatchIds') or [],
        'targetBatchId': data.get('targetBatchId'),
        'versions': data.get('versions') or {}, 'payload': data.get('payload') or {},
    })
    if operation.action in ('PUBLISH', 'START'):
        raise DomainError('USE_DEDICATED_ENDPOINT', '发布和开始配送使用专用接口', 422)
    if not operation.source_batch_ids:
        raise DomainError('SOURCE_BATCH_REQUIRED', '来源批次缺失', 422)
    source_ids = list(operation.source_batch_ids)
    target_id = operation.target_batch_id
    all_batch_ids = source_ids + ([target_id] if target_id else [])
    snapshot = data.get('snapshot')
    if snapshot is None:
        raise DomainError('PLAN_STALE', '请重新预览批次操作', 409)
    order_ids = sorted({row[0] for row in snapshot.get('orders', [])})
    locked_orders = _lock_orders(db, order_ids)
    # Slot locks precede assignment/batch locks, matching settlement/sealing.
    initial_batches = [db.get(DeliveryBatch, batch_id) for batch_id in sorted(set(all_batch_ids))]
    target_slot_id = _transfer_target_slot(operation)
    _lock_schedule_slots(db, [batch for batch in initial_batches if batch is not None],
                         locked_orders.values(), target_slot_id)
    _lock_assignments(db, order_ids)
    batches = _lock_batches(db, all_batch_ids)
    current = _schedule_snapshot(db, all_batch_ids, _operation_order_ids(db, operation))
    if target_slot_id:
        slot = db.get(DeliverySlot, target_slot_id)
        current['targetSlotVersion'] = slot.version
        if not target_id and _resolve_transfer_batch(db, operation) is not None:
            raise DomainError('PLAN_STALE', '所选时段已生成批次，请重新预览', 409)
    if snapshot != current:
        raise DomainError('PLAN_STALE', '批次影响名单或版本已变化，请重新预览', 409)
    preview = _preview_operation(db, actor, operation)
    if preview['blockers']:
        raise DomainError('BATCH_OPERATION_BLOCKED', '批次操作存在阻断项，未执行',
                          409, {'blockers': preview['blockers']})
    source_batches = {batch_id: batches[batch_id] for batch_id in source_ids}
    target_batch = batches.get(target_id) if target_id else None
    reason = (operation.payload or {}).get('reason') or operation.action
    selected_orders = {order_id: locked_orders[order_id]
                       for order_id in _operation_order_ids(db, operation)
                       if order_id in locked_orders}
    courier_batches = {batch_id: batch for batch_id, batch in batches.items()
                       if batch.status in ('PUBLISHED', 'DELIVERING')}
    previous = _courier_batch_states(db, courier_batches)
    affected = _execute_operation(db, actor, operation.action, operation, source_batches,
                                  target_batch, selected_orders, reason)
    _notify_batch_operation_couriers(db, operation.action, courier_batches, previous)
    plan.committed_at = utcnow()
    plan.data = {**data, 'committedBy': actor.id,
                 'committedAt': plan.committed_at.isoformat()}
    touch(plan)
    audit(db, actor, 'BATCH_OPERATION_COMMITTED', 'BATCH_PLAN', plan.id,
          reason=reason, data={'action': operation.action,
                               'batchIds': sorted(set(batches) | {batch.id for batch in affected})})
    unique: list[DeliveryBatch] = []
    seen = set()
    for batch in affected:
        if batch.id not in seen:
            seen.add(batch.id)
            unique.append(batch)
    result_orders = [_delivery_order_view(db, order, actor)
                     for order in sorted(selected_orders.values(), key=lambda item: item.id)]
    return ok({'action': operation.action, 'planId': plan.id,
               'batches': [_batch_view(db, batch) for batch in unique],
               'orders': result_orders})


# ---------------------------------------------------------------------------
# address review (commerce location change marks the current assignment)
# ---------------------------------------------------------------------------


def mark_address_review(db, order: Order, *, reason: str = '') -> DeliveryAssignment | None:
    """Mark the current assignment/order for manual address review.

    Called by commerce inside its own locked location-change transaction.  This
    function never commits and preserves the immutable location snapshot.
    """
    if order.status in ('DELIVERING', 'DELIVERED', 'CANCELLED') or order.deleted_at:
        raise DomainError('INVALID_TRANSITION', '配送开始后不能修改楼栋', 409,
                          {'status': order.status})
    assignment = db.scalar(select(DeliveryAssignment)
                           .where(DeliveryAssignment.order_id == order.id,
                                  DeliveryAssignment.active.is_(True))
                           .with_for_update())
    snapshot = _location_snapshot(db, order)
    if assignment is not None:
        assignment.address_review = True
        assignment.data = {**(assignment.data or {}),
                           'addressReviewRequiredAt': utcnow().isoformat(),
                           'addressReviewReason': reason,
                           'locationSnapshot': snapshot}
        touch(assignment)
    order.address_review = True
    order.data = {**(order.data or {}), 'locationSnapshot': snapshot}
    touch(order)
    return assignment


@router.post('/admin/assignments/{assignment_id}/address-review',
             response_model=Envelope[DeliveryOrderView], response_model_exclude_none=True)
def admin_address_review(assignment_id: str, payload: AddressReviewInput,
                         db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    assignment = db.get(DeliveryAssignment, assignment_id)
    if assignment is None:
        raise DomainError('NOT_FOUND', '配送执行不存在或不可访问', 404)
    order = lock(db, Order, assignment.order_id)
    assignment = lock(db, DeliveryAssignment, assignment_id, payload.expected_version)
    if not assignment.active:
        raise DomainError('ASSIGNMENT_INACTIVE', '配送执行已失效', 409)
    batch = lock(db, DeliveryBatch, assignment.batch_id)
    if (order.status in ('DELIVERING', 'DELIVERED', 'DELIVERY_EXCEPTION')
            or assignment.status != 'PLANNED' or (assignment.data or {}).get('startedAt')
            or batch.deleted_at or batch.status not in ('PLANNED', 'PUBLISHED', 'POSTPONED')):
        raise DomainError('INVALID_TRANSITION', '当前配送状态无法复核地址', 409)
    mismatch = _campus_mismatch_blocker(db, batch, order, existing=True)
    if mismatch:
        raise DomainError(mismatch['code'], mismatch['message'], 409)
    if assignment.address_review is False and order.address_review is False:
        raise DomainError('NO_ADDRESS_REVIEW', '当前没有待复核的地址修改', 409)
    now = utcnow().isoformat()
    history = list((assignment.data or {}).get('addressReviewHistory') or [])
    history.append({'decision': payload.decision, 'at': now, 'by': actor.id,
                    'reason': payload.reason})
    if payload.decision == 'APPROVED':
        assignment.address_review = False
        order.address_review = False
        snapshot = _location_snapshot(db, order)
        previous = (assignment.data or {}).get('locationSnapshot')
        previous_id = (previous.get('locationId') or previous.get('id')) if isinstance(previous, dict) else None
        assignment.data = {**(assignment.data or {}), 'locationSnapshot': snapshot}
        if previous_id != snapshot['locationId']:
            if batch.status == 'PUBLISHED':
                assignment.data['locationChangedAt'] = now
            touch(batch)
        order.data = {**(order.data or {}), 'locationSnapshot': snapshot,
                      'locationReviewedAt': now, 'locationReviewedBy': actor.id}
        touch(order)
    assignment.data = {**(assignment.data or {}), 'addressReviewHistory': history[-30:]}
    touch(assignment)
    audit(db, actor, 'ADDRESS_REVIEWED', 'DELIVERY_ASSIGNMENT', assignment.id,
          reason=payload.reason, data={'decision': payload.decision, 'orderId': order.id})
    return ok(_delivery_order_view(db, order, actor))


# ---------------------------------------------------------------------------
# courier list / detail / proof / exceptions
# ---------------------------------------------------------------------------


def _courier_tasks(actor: Actor):
    # A batch belongs on the workbench only through a current, visible order.
    # Keep the same membership for the list, both detail routes and their counts.
    query = (select(DeliveryBatch, DeliveryAssignment, Order)
             .join(DeliveryAssignment, DeliveryAssignment.batch_id == DeliveryBatch.id)
             .join(Order, Order.id == DeliveryAssignment.order_id)
             .where(DeliveryBatch.deleted_at.is_(None),
                    DeliveryBatch.status.in_(get_args(CourierBatchStatus)),
                    DeliveryAssignment.courier_id == DeliveryBatch.courier_id,
                    *delivery_task_conditions()))
    if not _is_admin(actor):
        query = query.where(DeliveryBatch.courier_id == actor.staff_id)
    return query


@router.get('/courier/batches', response_model=Envelope[BatchListView])
def courier_batches(date: date_type | None = None, status: CourierBatchStatus | None = None,
                    db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    query = _courier_tasks(actor)
    if date is not None:
        query = query.where(func.date(func.timezone(SHANGHAI.key, DeliveryBatch.starts_at)) == date)
    if status is not None:
        query = query.where(DeliveryBatch.status == status)
    batches: dict[str, tuple[DeliveryBatch, list[tuple[DeliveryAssignment, Order]]]] = {}
    for batch, assignment, order in db.execute(query.order_by(DeliveryBatch.starts_at, DeliveryBatch.id, Order.id)):
        batches.setdefault(batch.id, (batch, []))[1].append((assignment, order))
    views = [_batch_view(db, batch, courier_tasks=tasks) for batch, tasks in batches.values()]
    return ok({'items': sorted(views, key=_batch_work_key)})


@router.get('/courier/batches/{batch_id}', response_model=Envelope[CourierBatchDetailView],
             response_model_exclude_none=True)
def courier_batch(batch_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    rows = list(db.execute(_courier_tasks(actor).where(DeliveryBatch.id == batch_id).order_by(Order.id)))
    if not rows:
        raise DomainError('NOT_FOUND', '批次不存在或不可访问', 404)
    batch = rows[0][0]
    tasks = [(assignment, order) for _, assignment, order in rows]
    tasks.sort(key=lambda item: _delivery_work_key(*item))
    return ok({'batch': _batch_view(db, batch, courier_tasks=tasks),
               'orders': [delivery_order_view(db, order, actor, assignment=assignment)
                          for assignment, order in tasks]})


@router.get('/courier/orders/{order_id}', response_model=Envelope[DeliveryOrderView],
             response_model_exclude_none=True)
def courier_order(order_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    row = db.execute(_courier_tasks(actor).where(Order.id == order_id)).first()
    if row is None:
        raise DomainError('NOT_FOUND', '订单不存在或不可访问', 404)
    _, assignment, order = row
    return ok(delivery_order_view(db, order, actor, assignment=assignment))


def _lock_order_delivery(db, order_id: str, expected_version: int | None = None) -> tuple[Order, DeliveryAssignment, DeliveryBatch]:
    order = db.get(Order, order_id)
    if order is None or order.deleted_at:
        raise DomainError('NOT_FOUND', '订单不存在或不可访问', 404)
    assignment = _active_assignment(db, order.id)
    if assignment is None:
        raise DomainError('ASSIGNMENT_REQUIRED', '订单没有有效配送执行', 409)
    order = lock(db, Order, order_id, expected_version)
    assignment = lock(db, DeliveryAssignment, assignment.id)
    if not assignment.active:
        raise DomainError('ASSIGNMENT_INACTIVE', '配送执行已失效', 409)
    batch = lock(db, DeliveryBatch, assignment.batch_id)
    if batch.deleted_at:
        raise DomainError('BATCH_DELETED', '批次已删除', 409)
    return order, assignment, batch


def _require_current_courier(actor: Actor, assignment: DeliveryAssignment,
                             batch: DeliveryBatch | None = None) -> None:
    if _is_admin(actor):
        # Never an implicit all-ADMIN assignment bypass: administrative access
        # to another courier's assignment needs the delivery capability.
        require_admin(actor, 'delivery.manage')
        return
    if actor.staff_role != 'COURIER' or assignment.courier_id != actor.staff_id:
        raise DomainError('FORBIDDEN', '配送任务已改派或不属于当前账号', 403)
    if batch is not None and batch.courier_id != actor.staff_id:
        raise DomainError('FORBIDDEN', '批次已改派，不能继续旧任务', 403)


def _delivery_in_progress(order: Order, assignment: DeliveryAssignment, batch: DeliveryBatch | None) -> bool:
    return bool(batch and not batch.deleted_at and batch.status == 'DELIVERING'
                and assignment.courier_id and assignment.courier_id == batch.courier_id
                and assignment.active and assignment.status == 'STARTED' and order.status == 'DELIVERING')


def _record_delivery_wage(db, order: Order, assignment: DeliveryAssignment,
                          proof: DeliveryProof) -> None:
    """Single hook shared by normal and batch proof commits.

    Payroll owns policy and idempotency.  Keeping the import local avoids a module
    cycle while preserving the one-transaction delivery+wage guarantee.
    """
    from . import payroll

    payroll.on_delivery(db, order, assignment, proof)


def _proof_place(db, order: Order, assignment: DeliveryAssignment) -> str:
    snapshot = (assignment.data or {}).get('locationSnapshot') or {}
    current = {} if snapshot.get('name') and snapshot.get('campusName') else _location_snapshot(db, order)
    campus = snapshot.get('campusName') or current.get('campusName')
    building = snapshot.get('name') or current.get('name')
    return ' · '.join(' '.join(name.split()) for name in (campus, building) if name) or '配送地点未记录'


def _record_delivery_proof(
    db,
    *,
    order: Order,
    assignment: DeliveryAssignment,
    batch: DeliveryBatch,
    actor: Actor,
    photo_ids: list[str],
    signatures: dict[str, str],
    now: datetime,
    photo_reason: str,
    placement_note: str,
    position,
    location_reason: str,
    location_failure_code: str | None,
    approved: BusinessException | None,
) -> tuple[DeliveryProof, datetime]:
    """Write the proof, delivery projections, wage and referral facts atomically.

    Callers must have completed every validation and hold the order/assignment/batch
    locks.  No HTTP or partial-fact work happens here, so batch commits can reuse it
    without nested requests.
    """
    position_data = (position.model_dump(by_alias=True, mode='json')
                     if position is not None else None)
    photo_asset_id = photo_ids[0] if photo_ids else None
    proof = DeliveryProof(
        order_id=order.id, assignment_id=assignment.id,
        photo_asset_id=photo_asset_id, active=True,
        data={
            'photoAssetId': photo_asset_id,
            'skipPhotoReason': photo_reason or None,
            'position': position_data,
            'locationFailureCode': (location_failure_code or None),
            'skipLocationReason': location_reason or None,
            'locationExceptionId': approved.id if approved else None,
            'placementNote': placement_note or None,
            'operatorId': actor.id,
            # The wage owner is the assignment's courier, not whoever pressed
            # submit on their behalf.  An ADMIN assigned to itself is both.
            'courierId': assignment.courier_id,
            'serverDeliveredAt': now.isoformat(),
            'coordinateSystem': 'WGS84',
        })
    db.add(proof)
    db.flush()
    bind_photos(proof, signatures)
    db.add_all(
        DeliveryProofPhoto(proof_id=proof.id, position=position, asset_id=asset_id)
        for position, asset_id in enumerate(photo_ids[1:], start=2)
    )

    if not (batch.data or {}).get('firstDeliveredAt'):
        batch.data = {**(batch.data or {}), 'firstDeliveredAt': now.isoformat()}
        touch(batch)
    assignment.status = 'DELIVERED'
    assignment.data = {**(assignment.data or {}), 'deliveredAt': now.isoformat(),
                       'proofId': proof.id, 'deliveredBy': actor.id}
    touch(assignment)
    previous_delivery = (order.data or {}).get('delivery')
    if not isinstance(previous_delivery, dict):
        previous_delivery = {}
    order.status = 'DELIVERED'
    order.data = {**(order.data or {}), 'deliveryProofId': proof.id,
                  'deliveredAt': now.isoformat(),
                  'delivery': {**previous_delivery,
                               'assignmentId': assignment.id, 'batchId': batch.id,
                               'courierId': assignment.courier_id,
                               'deliveredAt': now.isoformat()}}
    touch(order)
    _record_delivery_wage(db, order, assignment, proof)
    # Qualification must be atomic with the delivery fact and never re-issue on
    # a retried/idempotent proof request.
    _qualify_referral(db, order)
    db.flush()
    # Optional outbox write: a failed notification must never roll back the
    # delivery fact.  The helper's nested savepoint contains mail failures.
    from .growth import notify_order_delivered
    notify_order_delivered(db, order, delivered_at=now)
    return proof, now


@router.post('/courier/orders/{order_id}/proof', response_model=Envelope[dict])
def courier_proof(order_id: str, payload: DeliveryProofInput, db=Depends(get_db),
                  actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    target = db.get(DeliveryAssignment, payload.delivery_assignment_id)
    if target is None:
        if db.get(DeliveryBatch, payload.delivery_assignment_id) is not None:
            raise DomainError('ASSIGNMENT_REQUIRED',
                              '必须使用真实配送执行ID，不能使用批次ID', 422)
        raise DomainError('ASSIGNMENT_NOT_FOUND', '配送执行不存在', 404)
    if target.order_id != order_id:
        raise DomainError('ASSIGNMENT_MISMATCH', '配送执行与订单不匹配', 404)
    order, assignment, batch = _lock_order_delivery(db, order_id, payload.expected_version)
    if assignment.id != payload.delivery_assignment_id:
        raise DomainError('ASSIGNMENT_CHANGED', '配送执行已变更，请刷新后重试', 409)
    _require_current_courier(actor, assignment, batch)
    if not _delivery_in_progress(order, assignment, batch):
        raise DomainError('INVALID_TRANSITION', '只有配送中的当前执行可以提交交付', 409,
                          {'orderStatus': order.status, 'assignmentStatus': assignment.status,
                           'batchStatus': batch.status})
    guard_blockers = _order_blockers(db, order, assignment)
    if guard_blockers:
        raise DomainError('DELIVERY_GUARD_FAILED', '付款、打印、装订、装袋或异常条件已失效',
                          409, {'blockers': guard_blockers})
    existing = _proof_for_assignment(db, assignment.id)
    if existing is not None:
        raise DomainError('PROOF_ALREADY_SUBMITTED', '该配送执行已有有效交付凭证', 409,
                          {'proofId': existing.id})

    photo_ids = payload.photo_ids
    photo_reason = (payload.skip_photo_reason or '').strip()
    location_reason = (payload.skip_location_reason or '').strip()
    approved = _approved_location_exception(db, assignment)
    shape_errors = proof_shape_errors(
        role='ADMIN' if _is_admin(actor) else 'COURIER',
        has_photo=bool(photo_ids),
        skip_photo_reason=photo_reason,
        has_position=payload.position is not None,
        skip_location_reason=location_reason,
        location_approved=approved is not None,
        location_failure_code=payload.location_failure_code,
    )
    if shape_errors:
        raise DomainError('PROOF_INVALID', '交付凭证不符合要求', 422,
                          {'blockers': shape_errors})
    photos = []
    for asset_id in sorted(photo_ids):
        asset = db.scalar(select(Asset).where(Asset.id == asset_id).with_for_update())
        if (asset is None or asset.deleted_at is not None or asset.status != 'READY'
                or not (asset.mime or '').startswith('image/')):
            raise DomainError('PHOTO_INVALID', '交付照片尚未就绪或不是图片', 422)
        if asset.purpose != 'DELIVERY_PROOF':
            raise DomainError('PHOTO_INVALID', '资产用途不是交付照片', 422)
        if asset.assignment_id:
            if asset.assignment_id != assignment.id:
                raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片不属于当前配送执行', 403)
        elif (batch.data or {}).get('publicationWithdrawnAt') or asset.staff_id != actor.staff_id:
            raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片不属于本次配送执行', 403)
        if asset.expires_at is not None and asset.expires_at <= utcnow():
            raise DomainError('PHOTO_INVALID', '交付照片已过期', 422)
        photos.append(asset)
    if payload.position is not None:
        max_age, max_accuracy = _workflow_limits(db)
        errors = position_errors(payload.position, now=utcnow(), max_age_seconds=max_age,
                                 max_accuracy_meters=max_accuracy)
        if errors:
            raise DomainError('LOCATION_INVALID', '设备定位不符合新鲜度或精度要求', 422,
                              {'blockers': errors})
    now = utcnow()
    signatures = prepare_photos(photos, _proof_place(db, order, assignment), now) if photos else {}
    proof, now = _record_delivery_proof(
        db, now=now, signatures=signatures, order=order, assignment=assignment, batch=batch, actor=actor,
        photo_ids=photo_ids, photo_reason=photo_reason,
        placement_note=(payload.placement_note or '').strip(),
        position=payload.position, location_reason=location_reason,
        location_failure_code=payload.location_failure_code, approved=approved)

    related_batches = sorted(set(db.scalars(
        select(DeliveryAssignment.batch_id).where(DeliveryAssignment.order_id == order.id))))
    for related_batch_id in related_batches:
        refreshed = refresh_batch(db, related_batch_id)
        if (refreshed is not None and refreshed.id == batch.id
                and refreshed.status == 'COMPLETED'):
            refreshed.data = {**(refreshed.data or {}), 'completedAt': now.isoformat()}
            touch(refreshed)
    audit(db, actor, 'DELIVERY_PROOF_SUBMITTED', 'ORDER', order.id,
          data={'assignmentId': assignment.id, 'proofId': proof.id,
                'hasPhoto': bool(photo_ids),
                'hasPosition': payload.position is not None,
                'locationExceptionId': approved.id if approved else None})
    return ok({'order': _delivery_order_view(db, order, actor),
               'proof': _proof_view(db, proof)})


def _batch_building_key(assignment: DeliveryAssignment) -> str:
    snapshot = (assignment.data or {}).get('locationSnapshot')
    if isinstance(snapshot, dict):
        return str(snapshot.get('name') or snapshot.get('locationId') or snapshot.get('id')
                   or assignment.order_id)
    return assignment.order_id


def _validate_batch_photo(db, actor: Actor, batch: DeliveryBatch, photo_asset_id: str | None,
                          assignments: list[DeliveryAssignment]) -> Asset | None:
    """Authorize one shared photo against the selected assignment group.

    A courier may only share a photo they own and that is scoped to this batch or
    to one of the selected assignments.  Group hints in ``Asset.data`` are additive:
    neither an arbitrary asset nor another courier's photo can be borrowed.
    """
    if not photo_asset_id:
        return None
    asset = db.scalar(select(Asset).where(Asset.id == photo_asset_id).with_for_update())
    now = utcnow()
    if (asset is None or asset.deleted_at is not None or asset.status != 'READY'
            or not (asset.mime or '').startswith('image/')
            or asset.purpose != 'DELIVERY_PROOF'):
        raise DomainError('PHOTO_INVALID', '交付照片尚未就绪、已过期或用途不符', 422)
    if asset.expires_at is not None and asset.expires_at <= now:
        raise DomainError('PHOTO_INVALID', '交付照片已过期', 422)

    selected = {assignment.id for assignment in assignments}
    data = asset.data or {}
    assignment_ids = data.get('assignmentIds')
    markers: set[str] = set()
    if asset.assignment_id:
        markers.add(asset.assignment_id)
    if isinstance(assignment_ids, list):
        markers.update(str(value) for value in assignment_ids if value)
    scoped_batch = data.get('batchId') or data.get('deliveryBatchId')
    if scoped_batch and scoped_batch != batch.id:
        raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片属于其他配送批次', 403)
    if markers and not markers.issubset(selected):
        raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片包含本次选择之外的配送执行', 403)
    if not markers and (not scoped_batch or (batch.data or {}).get('publicationWithdrawnAt')):
        raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片未绑定本次配送范围', 403)

    selected_couriers = {assignment.courier_id for assignment in assignments}
    admin_own = _is_admin(actor) and asset.staff_id == actor.staff_id
    if asset.staff_id not in selected_couriers and not admin_own:
        raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片不属于当前配送员', 403)
    if asset.assignment_id:
        anchor = next((assignment for assignment in assignments
                       if assignment.id == asset.assignment_id), None)
        if anchor is not None and asset.staff_id != anchor.courier_id and not admin_own:
            raise DomainError('PHOTO_NOT_IN_SCOPE', '交付照片不属于该配送执行', 403)
    return asset


@router.post('/courier/batches/{batch_id}/delivery-proofs/batch',
             response_model=Envelope[BatchDeliveryProofResultView])
def courier_batch_proofs(batch_id: str, payload: BatchDeliveryProofInput,
                         db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    """Submit shared photos for many assignments in one all-or-nothing commit.

    The lock order matches every other delivery write path: orders sorted by
    id, assignments sorted by id, then the batch row.  Every input is validated
    before the first proof fact is emitted; one stale version, guard, photo or
    location therefore rolls the whole selection back.
    """
    _require_delivery_actor(actor)
    batch_stub = db.get(DeliveryBatch, batch_id)
    if batch_stub is None or batch_stub.deleted_at:
        raise DomainError('NOT_FOUND', '批次不存在或不可访问', 404)

    order_ids = sorted({item.order_id for item in payload.items})
    assignment_ids = sorted({item.delivery_assignment_id for item in payload.items})
    orders = {order.id: order for order in db.scalars(
        select(Order).where(Order.id.in_(order_ids)).order_by(Order.id).with_for_update())}
    if len(orders) != len(order_ids):
        raise DomainError('ORDER_NOT_FOUND', '选择的订单不存在', 404)
    assignments = list(db.scalars(
        select(DeliveryAssignment).where(DeliveryAssignment.id.in_(assignment_ids))
        .order_by(DeliveryAssignment.id).with_for_update()))
    if len(assignments) != len(assignment_ids):
        raise DomainError('ASSIGNMENT_NOT_FOUND', '选择的配送执行不存在', 404)
    by_assignment = {assignment.id: assignment for assignment in assignments}
    batch = lock(db, DeliveryBatch, batch_id)
    if batch.deleted_at:
        raise DomainError('NOT_FOUND', '批次不存在或不可访问', 404)
    if batch.status != 'DELIVERING':
        raise DomainError('INVALID_TRANSITION', '只有配送中的批次可以批量提交交付凭证', 409,
                          {'batchStatus': batch.status})

    selected: list[tuple[Order, DeliveryAssignment]] = []
    building_keys = set()
    for item in payload.items:
        order = orders[item.order_id]
        assignment = by_assignment[item.delivery_assignment_id]
        if assignment.batch_id != batch.id:
            raise DomainError('BATCH_MISMATCH', '配送执行不属于当前批次', 409,
                              {'orderId': order.id, 'assignmentId': assignment.id})
        if assignment.order_id != order.id:
            raise DomainError('ASSIGNMENT_MISMATCH', '配送执行与订单不匹配', 409,
                              {'orderId': order.id, 'assignmentId': assignment.id})
        if not assignment.active:
            raise DomainError('ASSIGNMENT_INACTIVE', '配送执行已失效', 409,
                              {'orderId': order.id, 'assignmentId': assignment.id})
        _require_current_courier(actor, assignment, batch)
        if order.deleted_at:
            raise DomainError('ORDER_NOT_FOUND', '订单不存在或不可访问', 404,
                              {'orderId': order.id})
        if order.version != item.expected_version:
            raise DomainError('VERSION_CONFLICT', '订单已被更新，请刷新后重试', 409,
                              {'orderId': order.id, 'expectedVersion': item.expected_version,
                               'currentVersion': order.version})
        if assignment.version != item.expected_assignment_version:
            raise DomainError('VERSION_CONFLICT', '配送执行已被更新，请刷新后重试', 409,
                              {'assignmentId': assignment.id,
                               'expectedVersion': item.expected_assignment_version,
                               'currentVersion': assignment.version})
        if not _delivery_in_progress(order, assignment, batch):
            raise DomainError('INVALID_TRANSITION', '只有配送中的当前执行可以提交交付', 409,
                              {'orderId': order.id, 'orderStatus': order.status,
                               'assignmentStatus': assignment.status})
        guard_blockers = _order_blockers(db, order, assignment)
        if guard_blockers:
            raise DomainError('DELIVERY_GUARD_FAILED', '付款、打印、装订、装袋或异常条件已失效',
                              409, {'orderId': order.id, 'blockers': guard_blockers})
        existing = _proof_for_assignment(db, assignment.id)
        if existing is not None:
            raise DomainError('PROOF_ALREADY_SUBMITTED', '该配送执行已有有效交付凭证', 409,
                              {'orderId': order.id, 'proofId': existing.id})
        selected.append((order, assignment))
        building_keys.add(_batch_building_key(assignment))
    if len(building_keys) != 1:
        raise DomainError('BUILDING_MISMATCH', '一次批量交付只能选择同一楼栋的订单', 409,
                          {'buildings': sorted(building_keys)})

    photo_ids = payload.photo_ids
    photo_reason = (payload.skip_photo_reason or '').strip()
    placement_note = (payload.placement_note or '').strip()
    max_age, max_accuracy = _workflow_limits(db)
    now = utcnow()
    approved_by_order: dict[str, BusinessException | None] = {}
    for item, (order, assignment) in zip(payload.items, selected):
        approved = _approved_location_exception(db, assignment)
        approved_by_order[order.id] = approved
        shape_errors = proof_shape_errors(
            role='ADMIN' if _is_admin(actor) else 'COURIER',
            has_photo=bool(photo_ids),
            skip_photo_reason=photo_reason,
            has_position=item.position is not None,
            skip_location_reason=(item.skip_location_reason or '').strip(),
            location_approved=approved is not None,
            location_failure_code=item.location_failure_code,
        )
        if shape_errors:
            raise DomainError('PROOF_INVALID', '交付凭证不符合要求', 422,
                              {'orderId': order.id, 'blockers': shape_errors})
        if item.position is not None:
            errors = position_errors(item.position, now=now, max_age_seconds=max_age,
                                     max_accuracy_meters=max_accuracy)
            if errors:
                raise DomainError('LOCATION_INVALID', '设备定位不符合新鲜度或精度要求', 422,
                                  {'orderId': order.id, 'blockers': errors})

    selected_assignments = [assignment for _, assignment in selected]
    photos = [_validate_batch_photo(db, actor, batch, asset_id, selected_assignments)
              for asset_id in sorted(photo_ids)]
    now = utcnow()
    signatures = {}
    if photos:
        places = {_proof_place(db, order, assignment) for order, assignment in selected}
        if len(places) != 1:
            raise DomainError('BUILDING_MISMATCH', '共享交付照片的配送地点必须一致', 409)
        signatures = prepare_photos(photos, places.pop(), now)

    proofs: list[DeliveryProof] = []
    delivered_at = now
    for item, (order, assignment) in zip(payload.items, selected):
        proof, delivered_at = _record_delivery_proof(
            db, now=now, signatures=signatures, order=order, assignment=assignment, batch=batch, actor=actor,
            photo_ids=photo_ids, photo_reason=photo_reason,
            placement_note=placement_note, position=item.position,
            location_reason=(item.skip_location_reason or '').strip(),
            location_failure_code=item.location_failure_code,
            approved=approved_by_order[order.id])
        proofs.append(proof)

    refreshed = refresh_batch(db, batch.id)
    if refreshed is not None and refreshed.status == 'COMPLETED':
        refreshed.data = {**(refreshed.data or {}), 'completedAt': delivered_at.isoformat()}
        touch(refreshed)
    for order, assignment, proof in zip([target[0] for target in selected],
                                        [target[1] for target in selected], proofs):
        audit(db, actor, 'DELIVERY_PROOF_SUBMITTED', 'ORDER', order.id,
              data={'assignmentId': assignment.id, 'proofId': proof.id,
                    'batchId': batch.id, 'batchProof': True,
                    'hasPhoto': bool(photo_ids),
                    'hasPosition': any(item.position is not None
                                       for item in payload.items
                                       if item.order_id == order.id),
                    'locationExceptionId': approved_by_order[order.id].id
                    if approved_by_order[order.id] else None})
    return ok({
        'batchId': batch.id,
        'proofs': [_proof_view(db, proof) for proof in proofs],
        'orders': [_delivery_order_view(db, order, actor)
                   for order, _ in selected],
    })


@router.post('/courier/orders/{order_id}/exception', response_model=Envelope[dict])
def courier_exception(order_id: str, payload: CourierExceptionInput, db=Depends(get_db),
                      actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    try:
        exception_type = normalize_exception_type(payload.type)
    except ValueError as error:
        raise DomainError('EXCEPTION_TYPE_INVALID', str(error), 422) from error
    order, assignment, batch = _lock_order_delivery(db, order_id, payload.expected_version)
    _require_current_courier(actor, assignment, batch)
    if not _delivery_in_progress(order, assignment, batch):
        raise DomainError('INVALID_TRANSITION', '只有配送中的当前执行可以登记异常', 409)
    damaged = exception_type == 'DAMAGED_OR_MISSING'
    exception = BusinessException(
        order_id=order.id, type='DELIVERY_EXCEPTION', status='OPEN',
        reason=payload.reason, blocks_production=damaged, blocks_delivery=True,
        data={'code': exception_type, 'label': payload.type,
              'assignmentId': assignment.id, 'assignmentVersion': assignment.version,
              'reportedBy': actor.id, 'reportedAt': utcnow().isoformat(),
              'batchId': batch.id})
    db.add(exception)
    db.flush()
    assignment.status = 'EXCEPTION'
    assignment.data = {**(assignment.data or {}), 'exceptionId': exception.id}
    touch(assignment)
    order.status = 'DELIVERY_EXCEPTION'
    order.data = {**(order.data or {}), 'deliveryException': {
        'id': exception.id, 'type': exception_type, 'reason': payload.reason,
        'assignmentId': assignment.id, 'reportedAt': utcnow().isoformat()}}
    touch(order)
    audit(db, actor, 'DELIVERY_EXCEPTION_REPORTED', 'ORDER', order.id,
          reason=payload.reason, data={'exceptionId': exception.id, 'type': exception_type})
    return ok({'exception': _exception_view(exception),
               'order': _delivery_order_view(db, order, actor)})


@router.post('/courier/orders/{order_id}/location-exception', response_model=Envelope[dict])
def courier_location_exception(order_id: str, payload: LocationExceptionInput,
                               db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    _require_delivery_actor(actor)
    if _is_admin(actor) or actor.staff_role != 'COURIER':
        raise DomainError('COURIER_REQUIRED', '定位例外由配送员申请、管理员审批', 403)
    if payload.code not in LOCATION_FAILURE_CODES:
        raise DomainError('LOCATION_FAILURE_CODE_INVALID', '定位失败原因代码无效', 422)
    order, assignment, batch = _lock_order_delivery(db, order_id, payload.expected_version)
    _require_current_courier(actor, assignment, batch)
    if not _delivery_in_progress(order, assignment, batch):
        raise DomainError('INVALID_TRANSITION', '只有配送中的当前执行可以申请定位例外', 409)
    existing = _active_exception(db, order.id, 'LOCATION_EXCEPTION',
                                 ('OPEN', 'APPROVED'))
    if existing is not None:
        data = existing.data or {}
        if data.get('assignmentId') == assignment.id and data.get('assignmentVersion') == assignment.version:
            raise DomainError('LOCATION_EXCEPTION_EXISTS', '当前执行已有待审批或已批准的定位例外', 409)
    exception = BusinessException(
        order_id=order.id, type='LOCATION_EXCEPTION', status='OPEN',
        reason=payload.reason, blocks_production=False, blocks_delivery=False,
        data={'code': payload.code, 'assignmentId': assignment.id,
              'assignmentVersion': assignment.version, 'requestedBy': actor.id,
              'requestedAt': utcnow().isoformat(), 'batchId': batch.id})
    db.add(exception)
    db.flush()
    audit(db, actor, 'LOCATION_EXCEPTION_REQUESTED', 'DELIVERY_ASSIGNMENT', assignment.id,
          reason=payload.reason, data={'exceptionId': exception.id, 'code': payload.code})
    return ok({'exception': _exception_view(exception),
               'order': _delivery_order_view(db, order, actor)})


# ---------------------------------------------------------------------------
# admin exception handling
# ---------------------------------------------------------------------------


def _exception_view(exception: BusinessException) -> dict:
    return {'id': exception.id, 'orderId': exception.order_id, 'type': exception.type,
            'status': exception.status, 'reason': exception.reason,
            'blocksProduction': exception.blocks_production,
            'blocksDelivery': exception.blocks_delivery, 'version': exception.version,
            'createdAt': exception.created_at, 'data': exception.data or {}}


def visible_admin_exception():
    withdrawn_execution = select(DeliveryAssignment.id).where(
        DeliveryAssignment.id == BusinessException.data['assignmentId'].as_string(),
        DeliveryAssignment.active.is_(False),
        DeliveryAssignment.data['publicationWithdrawnAt'].as_string().is_not(None)).exists()
    return ~((BusinessException.type == 'LOCATION_EXCEPTION') & (BusinessException.status == 'OPEN')
             & withdrawn_execution)


@router.get('/admin/exceptions', response_model=Envelope[DeliveryExceptionListView])
def admin_exceptions(status: str | None = None, order_id: str | None = None,
                     type: str | None = None, db=Depends(get_db),
                     actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    query = select(BusinessException).outerjoin(Order, BusinessException.order_id == Order.id).where(
        visible_admin_exception())
    if status:
        query = query.where(BusinessException.status == status)
    if order_id:
        query = query.where(BusinessException.order_id == order_id)
    if type:
        query = query.where(BusinessException.type == type)
    rank = order_work_rank_sql(BusinessException.status.notin_(('OPEN', 'IN_PROGRESS')))
    rows = list(db.scalars(query.order_by(rank, BusinessException.created_at.desc(), BusinessException.id)))
    return ok({'items': [_exception_view(row) for row in rows]})


@router.post('/admin/exceptions/{exception_id}/decision', response_model=Envelope[DeliveryExceptionView])
def admin_location_exception_decision(exception_id: str, payload: ExceptionDecisionInput,
                                      db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    exception = lock(db, BusinessException, exception_id, payload.expected_version)
    if exception.type != 'LOCATION_EXCEPTION':
        raise DomainError('EXCEPTION_TYPE_MISMATCH', '该异常不是定位例外申请', 422)
    if exception.status != 'OPEN':
        raise DomainError('INVALID_TRANSITION', '该定位例外已处理', 409,
                          {'status': exception.status})
    assignment_id = (exception.data or {}).get('assignmentId')
    assignment = db.get(DeliveryAssignment, assignment_id) if assignment_id else None
    if assignment is None:
        raise DomainError('ASSIGNMENT_NOT_FOUND', '配送执行不存在', 409)
    order = lock(db, Order, assignment.order_id)
    assignment = lock(db, DeliveryAssignment, assignment.id)
    if (not assignment.active or assignment.id != assignment_id
            or (exception.data or {}).get('assignmentVersion') != assignment.version):
        raise DomainError('LOCATION_APPROVAL_STALE',
                          '审批绑定当前订单与配送执行版本，该申请已失效', 409)
    batch = lock(db, DeliveryBatch, assignment.batch_id)
    if not _delivery_in_progress(order, assignment, batch):
        raise DomainError('INVALID_TRANSITION', '当前执行已不在配送中', 409)
    exception.status = payload.decision
    exception.data = {**(exception.data or {}), 'decision': payload.decision,
                      'decidedBy': actor.id, 'decidedAt': utcnow().isoformat(),
                      'decisionReason': payload.reason}
    touch(exception)
    audit(db, actor, 'LOCATION_EXCEPTION_DECIDED', 'DELIVERY_ASSIGNMENT', assignment.id,
          reason=payload.reason, data={'exceptionId': exception.id,
                                       'decision': payload.decision})
    return ok(_exception_view(exception))


@router.post('/admin/exceptions/{exception_id}/resolve', response_model=Envelope[DeliveryExceptionView])
def admin_delivery_exception_resolve(exception_id: str, payload: ExceptionResolveInput,
                                     db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    exception = lock(db, BusinessException, exception_id, payload.expected_version)
    if exception.type != 'DELIVERY_EXCEPTION':
        raise DomainError('EXCEPTION_TYPE_MISMATCH', '该异常不是配送异常', 422)
    if exception.status not in OPEN_EXCEPTION_STATUSES:
        raise DomainError('INVALID_TRANSITION', '该配送异常已处理', 409)
    if exception.blocks_production:
        raise DomainError('PRODUCTION_CORRECTION_REQUIRED',
                          '资料损坏或缺失必须先完成生产纠错，不能仅重新安排配送', 409)
    assignment_id = (exception.data or {}).get('assignmentId')
    assignment = db.get(DeliveryAssignment, assignment_id) if assignment_id else None
    if assignment is None:
        raise DomainError('ASSIGNMENT_NOT_FOUND', '配送执行不存在', 409)
    order = lock(db, Order, assignment.order_id)
    assignment = lock(db, DeliveryAssignment, assignment.id)
    batch = lock(db, DeliveryBatch, assignment.batch_id)
    current = _active_assignment(db, order.id)
    if current is None or current.id != assignment.id:
        raise DomainError('ASSIGNMENT_CHANGED', '配送任务已重新安排，请刷新后重试', 409)
    if not _payment_confirmed(order) or order.packing_status != 'PACKED':
        raise DomainError('DELIVERY_GUARD_FAILED', '付款或装袋条件已失效，不能重新安排配送', 409)
    remaining = db.scalar(select(func.count(BusinessException.id))
                          .where(BusinessException.order_id == order.id,
                                 BusinessException.id != exception.id,
                                 BusinessException.status.in_(OPEN_EXCEPTION_STATUSES),
                                 BusinessException.blocks_delivery.is_(True)))
    if remaining:
        raise DomainError('DELIVERY_BLOCKED', '仍有其他阻断异常未解决', 409)
    if order.refund_locked:
        raise DomainError('REFUND_LOCKED', '退款审核期间不能重新安排配送', 409)
    assignment.active = False
    assignment.status = 'CANCELLED'
    assignment.data = {**(assignment.data or {}), 'releasedAt': utcnow().isoformat(),
                       'releasedBy': actor.id, 'releaseReason': payload.reason}
    touch(assignment)
    order.status = 'READY_FOR_DELIVERY'
    order.data = {**(order.data or {}), 'deliveryResolvedAt': utcnow().isoformat(),
                  'deliveryResolvedBy': actor.id, 'deliveryResolution': payload.reason}
    touch(order)
    exception.status = 'RESOLVED'
    exception.data = {**(exception.data or {}), 'resolution': payload.resolution,
                      'resolvedBy': actor.id, 'resolvedAt': utcnow().isoformat(),
                      'resolutionReason': payload.reason}
    touch(exception)
    db.flush()
    unfinished = db.scalar(select(func.count(DeliveryAssignment.id))
                           .where(DeliveryAssignment.batch_id == batch.id,
                                  DeliveryAssignment.active.is_(True),
                                  DeliveryAssignment.status.in_(('PLANNED', 'STARTED', 'EXCEPTION'))))
    if not unfinished and batch.status == 'DELIVERING':
        delivered = db.scalar(select(func.count(DeliveryAssignment.id))
                              .where(DeliveryAssignment.batch_id == batch.id,
                                     DeliveryAssignment.status == 'DELIVERED'))
        batch.status = 'COMPLETED' if delivered else 'CANCELLED'
        batch.data = {**(batch.data or {}),
                      'endedAt': utcnow().isoformat(), 'endedBy': actor.id}
        touch(batch)
    audit(db, actor, 'DELIVERY_EXCEPTION_RESOLVED', 'ORDER', order.id,
          reason=payload.reason, data={'exceptionId': exception.id})
    # The order re-entered READY_FOR_DELIVERY; notify after all state changes.
    from .growth import notify_order_event
    notify_order_event(db, order, 'STATUS_UPDATED')
    return ok(_exception_view(exception))


# ---------------------------------------------------------------------------
# order view (shared with commerce)
# ---------------------------------------------------------------------------


def delivery_order_view(db, order: Order, actor: Actor, *, assignment: DeliveryAssignment | None = None) -> dict:
    """Role-cropped delivery view; never exposes printable assets or management money."""
    from .production import packing_status_for_order_view

    packing_status = packing_status_for_order_view(db, order)
    admin = _is_admin(actor)
    assignment = assignment or _active_assignment(db, order.id)
    proof = _proof_for_assignment(db, assignment.id) if assignment else None
    approval = _approved_location_exception(db, assignment) if assignment else None
    blockers = _order_blockers(db, order, assignment)
    data = order.data or {}
    delivery = data.get('delivery') if isinstance(data.get('delivery'), dict) else {}
    packing = db.scalar(select(PackingTask).where(PackingTask.order_id == order.id))
    assignment_id = assignment.id if assignment else None
    batch_id = assignment.batch_id if assignment else None
    location = ((assignment.data or {}).get('locationSnapshot') if assignment else None)
    if not isinstance(location, dict):
        location = _location_snapshot(db, order)
    allowed: list[str] = []
    if assignment is not None:
        if admin:
            allowed.append('REVIEW_ADDRESS')
            if assignment.address_review or order.address_review:
                allowed.append('APPROVE_ADDRESS')
        if _delivery_in_progress(order, assignment, db.get(DeliveryBatch, batch_id)):
            allowed.extend(['SUBMIT_PROOF', 'REPORT_EXCEPTION'])
            if not admin:
                allowed.append('REQUEST_LOCATION_EXCEPTION')
        if order.status == 'DELIVERED':
            allowed.append('VIEW_PROOF')
    view = {
        'accountOwned': bool(order.owner_account_id),
        'id': order.id,
        'version': order.version,
        'pickupCode': order.pickup_code,
        'status': order.status,
        'priority': order_priority(order),
        'nickname': order.nickname,
        'phone': order.phone,
        'customerNote': order.customer_note or None,
        'locationId': location.get('locationId') or location.get('id') or order.location_id,
        'locationName': location.get('name'),
        'locationSnapshot': location,
        'packingStatus': packing_status,
        'packingVersion': packing.version if packing else None,
        'packingChecklistVersion': order.content_revision,
        'addressReview': bool(order.address_review or (assignment and assignment.address_review)),
        'deliveryAssignmentId': assignment_id,
        'batchId': batch_id,
        'requestedSlot': _slot_brief(db, order.requested_slot_id),
        'confirmedSlot': _slot_brief(db, order.confirmed_slot_id),
        'assignment': _assignment_view(db, assignment) if assignment else None,
        'proof': _proof_view(db, proof) if proof else None,
        'locationExceptionApproval': (
            _location_exception_approval_view(approval) if approval else None),
        'deliveryStatus': assignment.status if assignment else None,
        'arrangement': arrangement_for_order(db, order, assignment=assignment),
        'allowedActions': allowed,
        'blockers': blockers,
    }
    if admin:
        view.update({
            'contentRevision': order.content_revision,
            'currentQuoteId': order.quote_id,
            'actualStartedAt': order.actual_started_at,
            'settlement': data.get('settlement'),
            'totalCents': order.total_cents,
            'cashReceivedCents': order.cash_received_cents,
            'settlementKind': order.settlement_kind,
            'productionSummary': {
                'packingStatus': packing_status,
                'addressReview': bool(order.address_review),
                'refundLocked': order.refund_locked,
                'deliveryStartedAt': delivery.get('startedAt'),
            },
        })
    return view


def _delivery_order_view(db, order: Order, actor: Actor) -> dict:
    return delivery_order_view(db, order, actor)
