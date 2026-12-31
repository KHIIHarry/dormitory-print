from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import secrets
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import AwareDatetime, Field, StrictBool, StrictInt, field_validator
from sqlalchemy import and_, func, or_, select

from .config import PickupLocationView, fulfillment_config, get_config
from .core import (Actor, AdminOrderPickup, DTO, DomainError, Envelope, actor_dep, admin_order_pickup, audit, authorize_order,
                   current_guest_grant, grant_scopes, lock, ok, owns_order, owns_principal,
                   require_admin, require_customer, touch, unseal)
from .db import get_db
from .campuses import campus_is_open
from .delivery_scope import ensure_slot_campus, location_campus_snapshot, order_campus_id
from .proof_photos import proof_photo_ids
from .models import (AccessGrant, Account, Artifact, Asset, AuditLog, BindingTask, BusinessException, DeliveryAssignment, DeliveryBatch,
    DeliveryProof, DeliverySlot, Location, Order, OrderFile, OrderRevision, PackingTask, Payment, Preparation,
    Principal, PrintAttempt, PrintTask, Quote, Receipt, ReceiptAdjustment, utcnow)
from .growth_schemas import FulfillmentMethod, QuoteDTO
from .mail_schemas import OrderEmailView
from .supplementary_schemas import SupplementarySummaryDTO
from .work_queue import admin_order_rank, admin_order_rank_sql, order_priority

router=APIRouter()
STATUS=Literal['PENDING_CONFIRMATION','PENDING_PRINT','READY_FOR_DELIVERY','DELIVERING','DELIVERED','CANCELLED',
               'DELIVERY_EXCEPTION','READY_FOR_PICKUP','PICKED_UP']
PAYMENT_TIMEOUT_REASON = '超过待确认期限自动关闭'
LOCATION_CHANGE_ORDER_STATUSES = ('PENDING_CONFIRMATION', 'PENDING_PRINT', 'READY_FOR_DELIVERY')
LOCATION_CHANGE_BATCH_STATUSES = ('PLANNED', 'PUBLISHED', 'POSTPONED')


class Contact(DTO):
    wechat_nickname:str=Field(min_length=1,max_length=120)
    phone:str=Field(min_length=7,max_length=24,pattern=r'^\+?[0-9 -]+$')

    @field_validator('wechat_nickname')
    @classmethod
    def clean_nickname(cls,value):
        value=value.strip()
        if not value:
            raise ValueError('微信昵称不能为空')
        return value


class PreviewAck(DTO):
    artifact_id:str
    sha256:str=Field(pattern='^[a-f0-9]{64}$')


class OrderSubmit(DTO):
    preparation_id:str
    quote_id:str
    preview_acks:list[PreviewAck]
    contact:Contact
    fulfillment_method: FulfillmentMethod = 'DELIVERY'
    location_id:str | None = None
    slot_id:str | None = None
    customer_note:str=Field(default='',max_length=30)

    @field_validator('customer_note',mode='before')
    @classmethod
    def note_length(cls,value):
        if not isinstance(value,str):
            raise ValueError('订单备注必须为文字')
        value=value.strip()
        if len(value)>30:
            raise ValueError('订单备注最多30字')
        return value


class RevisionSubmit(OrderSubmit):
    expected_version:StrictInt


class VersionReason(DTO):
    expected_version:StrictInt
    reason:str=Field(default='',max_length=1000)


class ReopenOrderInput(DTO):
    expected_version:StrictInt
    confirmed:Literal[True]

    @field_validator('confirmed', mode='before')
    @classmethod
    def explicit_confirmation(cls, value):
        if value is not True:
            raise ValueError('请明确确认恢复超时订单')
        return value


class LocationInput(DTO):
    expected_version:StrictInt
    location_id:str


class SlotProposal(DTO):
    expected_version:StrictInt
    slot_id:str
    reason:str=Field(min_length=1,max_length=1000)


class SlotChangeWindow(DTO):
    starts_at: AwareDatetime
    ends_at: AwareDatetime


class SlotChange(DTO):
    expected_version:StrictInt
    slot_id:str
    reason:str=Field(min_length=1,max_length=300)
    expected_window: SlotChangeWindow | None = None


class SlotAgreement(DTO):
    expected_version:StrictInt
    slot_id:str
    confirm:Literal[True]


class ArrangementProposal(DTO):
    expected_version:StrictInt
    slot_id:str
    reason:str=Field(min_length=1,max_length=1000)


class ArrangementAgreement(DTO):
    expected_version:StrictInt
    slot_id:str
    confirm:Literal[True]


class ArrangementRejection(DTO):
    expected_version:StrictInt
    reason:str=Field(default='',max_length=1000)


class ConfirmPayment(DTO):
    expected_version:StrictInt
    content_revision:StrictInt
    quote_id:str
    received_cents:StrictInt=Field(ge=0,le=2147483647)
    settlement_kind:Literal['CASH_MANUAL','ZERO_PAYABLE','WAIVED_MANUAL']
    payment_difference_accepted:StrictBool=False
    note:str=Field(default='',max_length=1000)
    receipt_id:str|None=None


class ReceiptInput(DTO):
    amount_cents:StrictInt=Field(gt=0)
    reason:str=Field(min_length=1,max_length=1000)


class ReceiptRefundInput(VersionReason):
    amount_cents:StrictInt=Field(gt=0)


class ReceiptView(DTO):
    id:str
    order_id:str
    amount_cents:int
    refunded_cents:int
    refundable_cents:int
    status:str
    version:int
    created_at:str


class ReceiptList(DTO):
    items:list[ReceiptView]
    next_cursor:str|None=None


class AdminOrderPatch(DTO):
    expected_version:StrictInt
    note:str|None=Field(default=None,max_length=3000)
    priority:bool|None=None


class HistoryView(DTO):
    title:str
    time:str
    description:str


class Blocker(DTO):
    code:str
    message:str
    related_id:str|None=None


class ArtifactView(DTO):
    id:str
    file_id:str
    segment_id:str
    sha256:str
    url:str
    pages:int
    sheets:int
    blank_backs:int
    range:str
    copies:int
    color:str
    sides:str
    flip:str
    content_revision:int=1
    pdf_pages:int
    expanded_copies:int
    source_page_map_available:bool=True


class SegmentView(DTO):
    id:str
    client_segment_id:str|None=None
    version:int
    range:str
    color_mode:str
    sides:str
    flip:str
    copies:int


class PhotoView(DTO):
    fit:str='CONTAIN'
    rotation_degrees:int=0
    orientation:str='LANDSCAPE'
    copies:int=1
    zoom:float=1
    x:float=0
    y:float=0


class FileView(DTO):
    id:str
    client_file_id:str
    version:int
    asset_id:str
    name:str
    size:int
    pages:int
    kind:str
    status:Literal['READY']='READY'
    segments:list[SegmentView]
    excluded_pages:list[int]
    binding_type:str
    paperclip_count:int|None=None
    binding_status:str
    binding_task_id:str|None=None
    binding_version:int|None=None
    print_status:str
    photo:PhotoView
    final_artifacts:list[ArtifactView]
    task_results:dict[str,str]
    task_versions:dict[str,int]
    attempt_ids:dict[str,str]
    attempt_versions:dict[str,int]
    artifact_id:str|None=None
    sha256:str|None=None
    pdf_url:str|None=None


class SettlementView(DTO):
    settlement_kind:str
    cash_received_cents:int
    discount_cents:int
    confirmed_at:str
    confirmed_by:str
    batch_id:str|None=None
    batch_name:str|None=None
    payable_cents:int|None=None
    payment_difference_cents:int|None=None
    payment_difference_accepted:bool=False
    note:str=''


class PositionView(DTO):
    latitude:float
    longitude:float
    accuracy_meters:float
    captured_at:str
    coordinate_system:Literal['WGS84']='WGS84'


class ProofView(DTO):
    photo_url:str|None=None
    photo_urls:list[str]=Field(default_factory=list)
    skip_photo_reason:str|None=None
    position:PositionView|None=None
    skip_location_reason:str|None=None
    location_failure_code:str|None=None
    placement_note:str=''
    delivered_at:str


class OrderLocationSnapshot(DTO):
    id:str
    name:str
    map_version:int|None=None
    campus_id:str|None=None
    campus_name:str|None=None


class OrderView(DTO):
    id:str
    pickup_code:str
    version:int
    content_revision:int
    status:STATUS
    nickname:str
    phone:str
    fulfillment_method: FulfillmentMethod
    pickup_snapshot: PickupLocationView | None = None
    location_id:str | None
    location_snapshot:OrderLocationSnapshot|None=None
    slot_id:str | None
    requested_slot_id:str | None
    confirmed_slot_id:str|None=None
    slot_status:Literal['REQUESTED','CONFIRMED'] | None
    slot_proposal:dict|None=None
    created_at:str
    close_at:str
    total_cents:int
    refunded_cents:int
    current_quote_id:str
    quote:QuoteDTO
    checkout_account_id:str|None=None
    checkout_auth_kind:str
    owner_account_id:str|None=None
    account_owned:bool=False
    admin_pickup:AdminOrderPickup|None=None
    customer_summary:dict|None=None
    identification_progress:dict|None=None
    owner_principal_id:str|None=None
    access_kind:str
    files:list[FileView]
    packing_status:str
    packing_version:int|None=None
    packing_checklist_version:int
    address_review:bool
    actual_started_at:str|None=None
    refund_locked:bool
    note:str=''
    customer_note:str=''
    priority:bool
    batch_id:str|None=None
    delivery_assignment_id:str|None=None
    settlement:SettlementView|None=None
    proof:ProofView|None=None
    history:list[HistoryView]
    allowed_actions:list[str]
    blockers:list[Blocker]
    arrangement:dict|None=None
    unmatched_receipts:list[ReceiptView]=Field(default_factory=list)
    delivery_notices:list[dict]=Field(default_factory=list)
    supplementary:SupplementarySummaryDTO|None=None


class AdminOrderDetailView(OrderView):
    emails: list[OrderEmailView] = Field(default_factory=list)


class OrderList(DTO):
    items:list[OrderView]
    next_cursor:str|None=None
    total:int|None=None


class OrderResult(DTO):
    order:OrderView
    access_token:str|None=None


def quote_view(quote):
    data=dict(quote.data or {})
    data.update({'id':quote.id,'priceVersion':quote.price_version,'expiresAt':quote.expires_at.isoformat(),
        'subtotalCents':quote.subtotal_cents,'discountCents':quote.discount_cents,'totalCents':quote.total_cents,
        'checkoutAccountId':quote.checkout_account_id})
    data.setdefault('promotionRuleVersion','NONE')
    return data


def add_history(order,title,description):
    data=dict(order.data or {})
    history=list(data.get('history',[]))
    history.insert(0,{'title':title,'time':utcnow().isoformat(),'description':description})
    data['history']=history
    order.data=data


def order_history(db, order):
    """Project real delivery facts into the timeline, including legacy orders.

    This is read-only: delivery timestamps come from assignments/proofs, never
    from the current status or the time somebody opens the order page.
    """
    rows = list((order.data or {}).get('history') or [])

    def instant(value):
        try:
            stamp = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
            return stamp.replace(tzinfo=stamp.tzinfo or timezone.utc)
        except (TypeError, ValueError):
            return datetime.min.replace(tzinfo=timezone.utc)

    seen = {(row['title'], instant(row['time'])) for row in rows}

    def append(title, stamp, description):
        if not stamp or (title, instant(stamp)) in seen:
            return
        rows.append({'title': title, 'time': stamp, 'description': description})
        seen.add((title, instant(stamp)))

    for assignment in db.scalars(select(DeliveryAssignment).where(
            DeliveryAssignment.order_id == order.id)):
        append('配送已开始', (assignment.data or {}).get('startedAt'),
               '配送员已开始配送，请留意交付凭证。')
    for proof in db.scalars(select(DeliveryProof).where(
            DeliveryProof.order_id == order.id, DeliveryProof.active.is_(True))):
        data = proof.data or {}
        append('资料已送达', data.get('serverDeliveredAt') or data.get('deliveredAt')
               or proof.created_at.isoformat(),
               '已提交交付凭证，请及时领取资料。')
    return sorted(rows, key=lambda row: instant(row['time']), reverse=True)


def _artifact_view(artifact,file_id,segment_id):
    values=artifact.settings or {}
    return {'id':artifact.id,'fileId':file_id,'segmentId':segment_id,'sha256':artifact.sha256,
        'url':f'/api/v1/assets/{artifact.asset_id}/content','pages':artifact.pages,'sheets':artifact.sheets,
        'blankBacks':values.get('blankBacks',0),'range':str(values.get('range','照片')),
        'copies':values.get('copies',1),'color':values.get('colorMode',values.get('color','COLOR')),
        'sides':values.get('sides','SINGLE'),'flip':values.get('flip','NONE'),
        'contentRevision':values.get('contentRevision',1),'pdfPages':artifact.pages,
        'expandedCopies':values.get('copies',1),'sourcePageMapAvailable':bool(artifact.page_map)}


def _is_timed_out_order(db, order):
    if (order.status != 'CANCELLED' or order.deleted_at or order.settlement_kind
            or order.cash_received_cents or order.refunded_cents or order.refund_locked
            or order.actual_started_at or order.confirmed_slot_id):
        return False
    data = order.data or {}
    if data.get('voidedAt'):
        return False
    if 'closeReasonCode' in data:
        return data['closeReasonCode'] == 'PAYMENT_TIMEOUT'
    # Legacy auto-closures have an audit record. The displayed reason alone
    # is insufficient because a customer's cancellation also accepts text.
    return data.get('closeReason') == PAYMENT_TIMEOUT_REASON and bool(db.scalar(
        select(AuditLog.id).where(
            AuditLog.target_type == 'ORDER', AuditLog.target_id == order.id,
            AuditLog.actor_id == 'system', AuditLog.action == 'ORDER_AUTO_CLOSED',
        ).limit(1)))


def _active_delivery_assignment(db, order, *, for_update=False):
    query = select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id, DeliveryAssignment.active.is_(True))
    if for_update:
        query = query.with_for_update().execution_options(populate_existing=True)
    return db.scalar(query)


def _require_delivery_order(order):
    if order.fulfillment_method == 'PICKUP':
        raise DomainError('PICKUP_ORDER', '自取订单没有配送地点或时段', 409)


def _location_change_allowed(order, assignment, batch):
    return order.fulfillment_method != 'PICKUP' and order.status in LOCATION_CHANGE_ORDER_STATUSES and (
        assignment is None or (
            assignment.status == 'PLANNED' and not (assignment.data or {}).get('startedAt')
            and batch is not None and batch.deleted_at is None
            and batch.status in LOCATION_CHANGE_BATCH_STATUSES))


def _scope_actions(db,order,actor,assignment):
    owner=owns_order(db,actor,order)
    scopes=grant_scopes(db,actor,order.id)
    if owner or actor.staff_role=='ADMIN':
        scopes.update(('ORDER_VIEW','FINAL_PDF_PREVIEW','DELIVERY_PROOF_VIEW','ORDER_REVISE_PENDING',
            'ORDER_CANCEL_PENDING','ORDER_AFTER_SALES','ORDER_AGREE_SLOT'))
    if owner or (actor.staff_role == 'ADMIN' and not actor.restricted
                 and {'*', 'delivery.manage'} & actor.capabilities):
        scopes.add('ORDER_CHANGE_LOCATION_PRE_DELIVERY')
    allowed={'ORDER_VIEW'}
    allowed.update(scopes & {'FINAL_PDF_PREVIEW','DELIVERY_PROOF_VIEW','ORDER_AFTER_SALES','ORDER_AGREE_SLOT'})
    if order.status=='PENDING_CONFIRMATION':
        allowed.update(scopes & {'ORDER_REVISE_PENDING','ORDER_CANCEL_PENDING'})
    batch = db.get(DeliveryBatch, assignment.batch_id) if assignment else None
    if (_location_change_allowed(order, assignment, batch)
            and not (order.address_review or (assignment and assignment.address_review))):
        allowed.update(scopes & {'ORDER_CHANGE_LOCATION_PRE_DELIVERY'})
    if not order.settlement_kind:
        allowed.discard('ORDER_AFTER_SALES')
    if order.fulfillment_method == 'PICKUP':
        allowed.difference_update(('DELIVERY_PROOF_VIEW', 'ORDER_AGREE_SLOT'))
    if (not (order.data or {}).get('slotProposal')
            or order.status in ('CANCELLED', 'DELIVERED')):
        allowed.discard('ORDER_AGREE_SLOT')
    if (actor.staff_role == 'ADMIN' and not actor.restricted
            and {'*', 'payment.manage'} & actor.capabilities and _is_timed_out_order(db, order)):
        allowed.add('ADMIN_REOPEN_TIMED_OUT_ORDER')
    return sorted(allowed)


def _can_view_order_emails(actor):
    return actor.staff_role == 'ADMIN' and bool({'*', 'delivery.manage', 'mail.manage'} & actor.capabilities)


def order_view(db,order,actor):
    authorize_order(db,actor,order)
    assignment=_active_delivery_assignment(db,order)
    actions=_scope_actions(db,order,actor,assignment)
    owner=owns_order(db,actor,order)
    access_kind='OWNER' if owner and order.owner_account_id else 'GUEST_OWNER' if owner else 'ORDER_GRANT'
    files=[]
    for file in db.scalars(select(OrderFile).where(OrderFile.order_id==order.id,OrderFile.revision==order.content_revision).order_by(OrderFile.created_at,OrderFile.id)):
        source=db.get(Asset,file.asset_id)
        tasks=list(db.scalars(select(PrintTask).where(PrintTask.file_id==file.id,PrintTask.active.is_(True)).order_by(PrintTask.created_at,PrintTask.id)))
        segments=[];artifacts=[];results={};attempt_ids={};attempt_versions={};task_versions={}
        for task in tasks:
            artifact=db.get(Artifact,task.artifact_id)
            settings={**(artifact.settings or {}),**(task.settings or {})}
            key='photo' if file.kind=='PHOTO' else task.id
            if file.kind=='DOCUMENT':
                segments.append({'id':task.id,'clientSegmentId':artifact.client_segment_id,'version':task.version,
                    'range':str(settings.get('range','1')),'colorMode':settings.get('colorMode','BW'),
                    'sides':settings.get('sides','SINGLE'),'flip':settings.get('flip','NONE'),'copies':settings.get('copies',1)})
            results[key]=task.status;task_versions[key]=task.version
            attempt=db.scalar(select(PrintAttempt).where(PrintAttempt.task_id==task.id).order_by(PrintAttempt.created_at.desc(),PrintAttempt.id.desc()).limit(1))
            if attempt and not attempt.outcome:
                attempt_ids[key]=attempt.id;attempt_versions[key]=attempt.version
            if 'FINAL_PDF_PREVIEW' in actions or actor.staff_role=='ADMIN':
                artifacts.append(_artifact_view(artifact,file.id,key))
        binding=db.scalar(select(BindingTask).where(BindingTask.file_id==file.id))
        statuses=list(results.values())
        aggregate='COMPLETED' if statuses and all(v=='COMPLETED' for v in statuses) else 'ATTEMPTED' if 'ATTEMPTED' in statuses else 'EXCEPTION' if 'EXCEPTION' in statuses else 'PENDING'
        snap=file.data or {}
        photo=snap.get('photo') or {key:snap.get(key,value) for key,value in {'fit':'CONTAIN','rotationDegrees':0,'orientation':'LANDSCAPE','copies':1}.items()}
        photo={key:photo[key] for key in ('fit','rotationDegrees','orientation','copies','zoom','x','y') if key in photo}
        result={'id':file.id,'clientFileId':file.client_file_id,'version':file.version,'assetId':file.asset_id,
            'name':source.name if source else snap.get('name','内容已清理'),'size':source.size if source else 0,'pages':(source.pages or 1) if source else 0,
            'kind':file.kind,'status':'READY','segments':segments,'excludedPages':snap.get('excludedPages',[]),
            'bindingType':file.binding_type,'bindingStatus':binding.status if binding else 'NOT_REQUIRED',
            'paperclipCount':snap.get('paperclipCount'),
            'bindingTaskId':binding.id if binding else None,'bindingVersion':binding.version if binding else None,
            'printStatus':aggregate,'photo':photo,'finalArtifacts':artifacts,'taskResults':results,'taskVersions':task_versions,
            'attemptIds':attempt_ids,'attemptVersions':attempt_versions,'artifactId':artifacts[0]['id'] if artifacts else None,
            'sha256':artifacts[0]['sha256'] if artifacts else None,'pdfUrl':artifacts[0]['url'] if artifacts else None}
        files.append(result)
    quote=db.get(Quote,order.quote_id)
    proof=db.scalar(select(DeliveryProof).where(DeliveryProof.order_id==order.id,DeliveryProof.active.is_(True)).order_by(DeliveryProof.created_at.desc()).limit(1))
    proof_view=None
    if proof and ('DELIVERY_PROOF_VIEW' in actions or actor.staff_role=='ADMIN'):
        p=proof.data or {}
        photo_urls=[f'/api/v1/assets/{asset_id}/content' for asset_id in proof_photo_ids(db, proof)]
        proof_view={'photoUrl':photo_urls[0] if photo_urls else None,'photoUrls':photo_urls,
            'skipPhotoReason':p.get('skipPhotoReason'),'position':p.get('position'),'skipLocationReason':p.get('skipLocationReason'),
            'locationFailureCode':p.get('locationFailureCode'),'placementNote':p.get('placementNote') or '',
            'deliveredAt':p.get('serverDeliveredAt') or p.get('deliveredAt') or proof.created_at.isoformat()}
    blockers=[{'code':e.type,'message':e.reason,'relatedId':e.id} for e in db.scalars(select(BusinessException).where(BusinessException.order_id==order.id,BusinessException.status.in_(['OPEN','IN_PROGRESS'])))]
    if order.refund_locked:
        blockers.append({'code':'REFUND_REVIEW_PENDING','message':'退款审核中，已暂停新生产'})
    packing=db.scalar(select(PackingTask).where(PackingTask.order_id==order.id))
    data=order.data or {}
    customer_summary = None
    if actor.staff_role == 'ADMIN' and {'*', 'customer.manage'} & actor.capabilities and order.owner_account_id:
        account = db.get(Account, order.owner_account_id)
        if account:
            customer_summary = {'accountId': account.id, 'email': account.email,
                                'displayName': account.display_name, 'createdAt': account.created_at.isoformat(),
                                'verified': bool(account.verified_at)}
    from .supplementary import supplementary_summary
    extra_summary=supplementary_summary(db,order)
    from .delivery_plan import arrangement_for_order
    arrangement=arrangement_for_order(db,order) if order.fulfillment_method != 'PICKUP' else None
    unmatched=[]
    if actor.staff_role=='ADMIN' and ({'*','payment.manage'} & actor.capabilities):
        for receipt in db.scalars(select(Receipt).where(
                Receipt.order_id==order.id, Receipt.status=='UNMATCHED')
                .order_by(Receipt.created_at,Receipt.id)):
            refunded=db.scalar(select(func.coalesce(func.sum(ReceiptAdjustment.amount_cents),0))
                               .where(ReceiptAdjustment.receipt_id==receipt.id))
            unmatched.append({'id':receipt.id,'orderId':order.id,'amountCents':receipt.amount_cents,
                'refundedCents':refunded,'refundableCents':receipt.amount_cents-refunded,
                'status':receipt.status,'version':receipt.version,'createdAt':receipt.created_at.isoformat()})
    notices=[]
    if _can_view_order_emails(actor):
        from .growth import delivery_notice_summary
        notices=delivery_notice_summary(db,order.id)
    proposal=data.get('slotProposal')
    if proposal:
        proposal=dict(proposal)
        proposed_slot=db.get(DeliverySlot,proposal.get('slotId')) if proposal.get('slotId') else None
        if proposed_slot:
            from .delivery_plan import booking_slot_snapshot
            proposal['proposed']=booking_slot_snapshot(db, proposed_slot)
    location_snapshot=data.get('locationSnapshot') or {}
    # Expose only the public delivery destination, not arbitrary order data.
    # Delivery assignment snapshots use locationId; checkout snapshots use id.
    safe_location_snapshot={
        'id':location_snapshot.get('id') or location_snapshot.get('locationId') or order.location_id,
        'name':location_snapshot.get('name') or '',
        'mapVersion':location_snapshot.get('mapVersion'),
        'campusId':location_snapshot.get('campusId'),
        'campusName':location_snapshot.get('campusName'),
    } if location_snapshot else None
    settlement=dict(data['settlement']) if data.get('settlement') else None
    if settlement and actor.staff_role!='ADMIN':
        settlement.pop('note',None)
    from .order_identification import identification_progress
    from .production import packed_omissions, packing_status_for_order_view
    omitted = packed_omissions(order)
    for item in files:
        if item['id'] in omitted or (item['taskResults'] and set(item['taskResults'].values()) == {'CANCELLED'}):
            item.update(printStatus='CANCELLED', bindingStatus='NOT_REQUIRED')
        elif item['printStatus'] != 'COMPLETED' and item['bindingType'] != 'NONE':
            item['bindingStatus'] = 'WAITING_PRINT'
    return {'id':order.id,'pickupCode':order.pickup_code,'version':order.version,'contentRevision':order.content_revision,
        'identificationProgress':identification_progress(db, order),
        'status':order.status,'nickname':order.nickname,'phone':order.phone,'locationId':order.location_id,
        'fulfillmentMethod':order.fulfillment_method,'pickupSnapshot':data.get('pickupSnapshot'),
        'locationSnapshot':safe_location_snapshot,
        'slotId':order.confirmed_slot_id or order.requested_slot_id,'requestedSlotId':order.requested_slot_id,
        'confirmedSlotId':order.confirmed_slot_id,'slotStatus':(
            None if order.fulfillment_method == 'PICKUP' else 'CONFIRMED' if order.confirmed_slot_id else 'REQUESTED'),
        'slotProposal':proposal,'arrangement':arrangement,
        'unmatchedReceipts':unmatched,'deliveryNotices':notices,
        'createdAt':order.created_at.isoformat(),'closeAt':order.close_at.isoformat(),
        'totalCents':order.total_cents,'refundedCents':order.refunded_cents,'currentQuoteId':order.quote_id,'quote':quote_view(quote),
        'checkoutAccountId':order.checkout_account_id,'checkoutAuthKind':data.get('checkoutAuthKind','REGISTERED' if order.checkout_account_id else 'ANONYMOUS'),
        'ownerAccountId':order.owner_account_id if owner else None,'ownerPrincipalId':order.principal_id if owner else None,
        'accountOwned':bool(order.owner_account_id), 'customerSummary':customer_summary,
        'adminPickup':admin_order_pickup(order, actor) if actor.staff_role == 'ADMIN' else None,
        'accessKind':access_kind,'files':files,'packingStatus':packing_status_for_order_view(db,order,files),
        'packingVersion':packing.version if packing else None,
        'packingChecklistVersion':order.content_revision,
        'addressReview':bool(order.address_review or (assignment and assignment.address_review)),
        'actualStartedAt':order.actual_started_at.isoformat() if order.actual_started_at else None,'refundLocked':order.refund_locked,
        'note':order.note if actor.staff_role=='ADMIN' else '', 'customerNote':order.customer_note,
        'priority':order_priority(order),'batchId':assignment.batch_id if assignment else None,
        'deliveryAssignmentId':assignment.id if assignment else None,'settlement':settlement,'proof':proof_view,
        'history':order_history(db,order),'allowedActions':actions,'blockers':blockers,'supplementary':extra_summary}


def _current_ready(db,actor,payload,order=None):
    prep=lock(db,Preparation,payload.preparation_id)
    if not owns_principal(db,actor,prep.principal_id):
        if not order or prep.replaces_order_id!=order.id:
            raise DomainError('NOT_FOUND','准备单不存在或不可访问',404)
        authorize_order(db,actor,order,'ORDER_REVISE_PENDING')
    if prep.replaces_order_id and not order:
        raise DomainError('INVALID_PREPARATION','修订单不能用于创建另一订单',422)
    if prep.cancel_requested or prep.status!='READY' or prep.expires_at<=utcnow():
        raise DomainError('FILE_NOT_READY','最终文件尚未就绪或准备单已失效',409)
    if order and (prep.replaces_order_id!=order.id or prep.expected_order_version!=order.version):
        raise DomainError('VERSION_CONFLICT','准备单对应的订单版本已变化',409)
    if prep.source_grant_id:
        source_scopes=grant_scopes(db,Actor(grant_ids=[prep.source_grant_id]),order.id if order else '')
        if not order or 'ORDER_REVISE_PENDING' not in source_scopes:
            raise DomainError('SOURCE_GRANT_REVOKED','旧订单编辑授权已失效，请由订单所有者重新准备',403)
    from .media import IDENTIFICATION_PURPOSE
    artifacts=list(db.scalars(select(Artifact).join(Asset, Artifact.asset_id == Asset.id).where(
        Artifact.preparation_id == prep.id, Asset.purpose != IDENTIFICATION_PURPOSE)))
    expected={(a.id,a.sha256) for a in artifacts}
    actual=[(ack.artifact_id,ack.sha256) for ack in payload.preview_acks]
    if not expected or len(actual)!=len(expected) or len(set(actual))!=len(actual) or set(actual)!=expected:
        raise DomainError('PREVIEW_REQUIRED','请逐项确认当前全部最终PDF',422)
    if any(not (asset:=db.get(Asset,a.asset_id)) or asset.status!='READY' or asset.deleted_at for a in artifacts):
        raise DomainError('FILE_NOT_READY','最终文件不可用，请重新准备',409)
    quote=lock(db,Quote,payload.quote_id)
    if quote.preparation_id!=prep.id or prep.quote_id!=quote.id or quote.expires_at<=utcnow():
        raise DomainError('QUOTE_EXPIRED','报价已过期，请重新报价确认',409)
    if quote.price_version!=get_config(db,'prices').version:
        raise DomainError('QUOTE_EXPIRED','价格已变化，请重新确认报价',409)
    from .benefits import validate_quote_entitlement
    validate_quote_entitlement(db,prep,quote)
    if quote.checkout_account_id!=prep.checkout_account_id:
        raise DomainError('CHECKOUT_AUTH_CHANGED','结算身份已变化，请重新确认',409)
    if not order and quote.checkout_account_id and quote.checkout_account_id!=actor.account_id:
        raise DomainError('CHECKOUT_AUTH_CHANGED','请重新登录本次结算账号后提交',409)
    if order and quote.checkout_account_id!=order.checkout_account_id:
        raise DomainError('CHECKOUT_AUTH_CHANGED','修订既有订单须保持原结算身份',409)
    if order and quote.checkout_account_id and quote.checkout_account_id!=actor.account_id:
        raise DomainError('CHECKOUT_AUTH_CHANGED','请重新登录原结算账号后修改订单',409)
    method = payload.fulfillment_method
    if order and order.fulfillment_method != method:
        raise DomainError('FULFILLMENT_METHOD_LOCKED', '修订订单须保留原领取方式', 409)
    if ((quote.data or {}).get('fulfillmentMethod', 'DELIVERY') != method
            or (prep.input or {}).get('fulfillmentMethod', 'DELIVERY') != method):
        raise DomainError('FULFILLMENT_QUOTE_CHANGED', '领取方式已变更，请重新确认报价', 409)
    settings = fulfillment_config(db, row=get_config(db, 'fulfillment', read_lock=True))
    if not order:
        from .readiness import intake, validate_selection
        intake(db, method)
        validate_selection(db, (prep.data or {}).get('files', []))
    if not settings['acceptingOrders'] or not (settings['deliveryEnabled'] or settings['pickupAvailable']):
        raise DomainError('SERVICE_DISABLED', '当前暂停接单', 409)
    workflow = get_config(db, 'workflow').data
    if not workflow.get('unpaidTimeoutMinutes'):
        raise DomainError('WORKFLOW_NOT_CONFIGURED', '管理员尚未配置待确认订单期限', 409)
    if method == 'PICKUP':
        if order and order.close_at <= utcnow():
            raise DomainError('ORDER_EXPIRED', '订单已超过待付款期限，请返回订单查看', 409)
        if payload.location_id is not None or payload.slot_id is not None:
            raise DomainError('PICKUP_HAS_DELIVERY_FIELDS', '自取订单无需选择配送地点和时段', 422)
        snapshot = (order.data or {}).get('pickupSnapshot') if order else settings['pickup']
        if not snapshot or not snapshot.get('address') or (not order and not settings['pickupAvailable']):
            raise DomainError('PICKUP_UNAVAILABLE', '目前无法自取，请重新选择领取方式', 409)
        return prep, quote, artifacts, None, None, utcnow(), snapshot
    if not settings['deliveryEnabled'] and order is None:
        raise DomainError('DELIVERY_UNAVAILABLE', '目前无法配送，请重新选择领取方式', 409)
    if not payload.location_id or not payload.slot_id:
        raise DomainError('DELIVERY_FIELDS_REQUIRED', '请选择配送楼栋和时段', 422)
    location=db.get(Location,payload.location_id)
    # Lock the slot before the order insert/update. Without this, an admin
    # archive can scan (and miss) the not-yet-inserted order between this read
    # and the FK write, then commit archivedAt on a slot the new order uses.
    # The lock order is order (when revising) -> slot; submit has no order yet.
    try:
        slot=lock(db,DeliverySlot,payload.slot_id)
    except DomainError as error:
        if error.code=='NOT_FOUND':
            raise DomainError('SLOT_UNAVAILABLE','所选申请时段已关闭，请重新选择',409) from error
        raise
    if not location or not location.enabled:
        raise DomainError('LOCATION_UNAVAILABLE','所选楼栋当前不可用',409)
    if not campus_is_open(db, location):
        raise DomainError('CAMPUS_UNAVAILABLE','所选校区暂未开放选点',409)
    ensure_slot_campus(db, slot, location.campus_id)
    from .delivery_plan import ensure_slot_accepting
    admitted_at = utcnow()
    if order and order.close_at <= admitted_at:
        raise DomainError('ORDER_EXPIRED', '订单已超过待付款期限，请返回订单查看', 409)
    ensure_slot_accepting(db, slot, admitted_at, revision=order)
    return prep,quote,artifacts,location,slot,admitted_at,None


def _activate(db,order,prep,quote,artifacts):
    for old in db.scalars(select(PrintTask).where(PrintTask.order_id==order.id,PrintTask.active.is_(True))):
        old.active=False;old.status='VOIDED';touch(old)
    db.add(OrderRevision(order_id=order.id,number=order.content_revision,preparation_id=prep.id,quote_id=quote.id,
        snapshot={'input':prep.input,'artifacts':[{'id':a.id,'sha256':a.sha256} for a in artifacts],
                  'quote':quote_view(quote),'customerNote':order.customer_note}))
    for file_input in prep.input.get('files',[]):
        file=OrderFile(order_id=order.id,revision=order.content_revision,client_file_id=file_input['clientFileId'],
            asset_id=file_input['assetId'],kind=file_input['kind'],binding_type=file_input.get('bindingType','NONE'),data=dict(file_input))
        db.add(file);db.flush()
        own=[a for a in artifacts if a.client_file_id==file.client_file_id]
        if not own:
            raise DomainError('FILE_NOT_READY','最终任务与文件清单不一致',409)
        for artifact in own:
            db.add(PrintTask(order_id=order.id,file_id=file.id,artifact_id=artifact.id,settings=dict(artifact.settings)))
        if file.binding_type!='NONE':
            db.add(BindingTask(order_id=order.id,file_id=file.id,status='WAITING_PRINT',data={'method':file.binding_type}))
    packing=db.scalar(select(PackingTask).where(PackingTask.order_id==order.id))
    if packing:
        packing.status='BLOCKED';packing.manifest_revision=order.content_revision;packing.data={};touch(packing)
    else:
        db.add(PackingTask(order_id=order.id,manifest_revision=order.content_revision))
    db.flush()


def require_order_account(db, actor):
    """Serialize an internal order submission with account deletion.

    The HTTP dependency already revalidates the account session, but
    ``submit_order`` is also called directly by internal workflows and tests.
    Lock the Account row and re-read its current lifecycle state so a deletion
    that commits first cannot be bypassed by an already-built Actor.
    """
    if not actor.account_id:
        return None
    from .auth import _account_active
    # ``populate_existing`` is required: this Session may already hold an
    # ACTIVE Account from before a concurrent deletion committed.  Without it
    # SQLAlchemy returns the stale identity-map row and the guard could accept
    # an order for a DELETION_PENDING account.  This call only reads state
    # before any submission mutations, so refreshing is safe.
    account = db.scalar(
        select(Account).where(Account.id == actor.account_id).with_for_update()
        .execution_options(populate_existing=True))
    if account is None or not _account_active(account):
        raise DomainError('AUTH_REQUIRED', '账号状态已变更，请重新登录', 401)
    return account


def submit_order(db,actor,payload):
    require_customer(actor)
    account = require_order_account(db, actor)
    prep,quote,artifacts,location,slot,admitted_at,pickup=_current_ready(db,actor,payload)
    from .delivery_plan import booking_slot_snapshot
    if db.scalar(select(Order.id).where(Order.preparation_id==prep.id)):
        raise DomainError('PREPARATION_ALREADY_SUBMITTED','该准备单已经提交，请核实已有订单',409)
    workflow=get_config(db,'workflow').data
    alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    code=''.join(secrets.choice(alphabet) for _ in range(workflow['shortCodeLength']))
    while db.scalar(select(Order.id).where(Order.pickup_code==code)):
        code=''.join(secrets.choice(alphabet) for _ in range(workflow['shortCodeLength']))
    fulfillment = ({'pickupSnapshot': pickup} if pickup else {
        'locationSnapshot': location_campus_snapshot(db,location),
        'requestedSlotSnapshot': booking_slot_snapshot(db,slot),
    })
    order=Order(created_at=admitted_at,principal_id=prep.principal_id,checkout_account_id=quote.checkout_account_id,
        owner_account_id=quote.checkout_account_id,pickup_code=code,
        preparation_id=prep.id,quote_id=quote.id,total_cents=quote.total_cents,nickname=payload.contact.wechat_nickname.strip(),
        phone=payload.contact.phone,customer_note=payload.customer_note,fulfillment_method=payload.fulfillment_method,
        location_id=location.id if location else None,requested_slot_id=slot.id if slot else None,
        close_at=utcnow()+timedelta(minutes=workflow['unpaidTimeoutMinutes']),data={'quote':quote_view(quote),
        'checkoutAuthKind':'REGISTERED' if quote.checkout_account_id else 'ANONYMOUS',
        **fulfillment,'history':[]})
    db.add(order);db.flush()
    from .growth import reserve_coupon
    reserve_coupon(db,order,quote)
    _activate(db,order,prep,quote,artifacts)
    # The account lock above serializes concurrent first checkouts. A guest
    # quote can still be submitted after sign-in and must not set the profile.
    if account and order.checkout_account_id == account.id and not account.display_name.strip():
        account.display_name = order.nickname[:40].rstrip()
        touch(account)
    if not order.owner_account_id:
        from .auth import issue_order_grant
        issue_order_grant(db, order, actor)
    add_history(order,'订单已提交','等待管理员人工结算，装袋完成后可自取' if pickup
                else '等待管理员人工结算，所选为申请时段，确认前不保证名额')
    audit(db,actor,'ORDER_CREATED','ORDER',order.id)
    from .growth import notify_order_event
    notify_order_event(db,order,'CREATED')
    return order


def _list_query(db,actor,admin=False):
    query=select(Order).where(Order.deleted_at.is_(None))
    if admin:
        return query
    guest_principals = {actor.principal_id, actor.guest_principal_id} - {None}
    active_grants = select(AccessGrant.order_id).where(
        AccessGrant.token_hash.is_not(None), AccessGrant.source_grant_id.is_(None),
        AccessGrant.revoked_at.is_(None), AccessGrant.expires_at > utcnow())
    return query.where(or_(
        Order.owner_account_id == actor.account_id if actor.account_id else False,
        and_(Order.owner_account_id.is_(None), Order.id.in_(active_grants),
             Order.principal_id.in_(guest_principals))))


def _order_list(db,actor,admin=False,cursor=None,limit=50,page=None,**filters):
    query=_list_query(db,actor,admin)
    # The numbered list filters by the slot shown on the order. Keep legacy cursor queries unchanged.
    slot_column = func.coalesce(Order.confirmed_slot_id, Order.requested_slot_id) if page is not None else Order.requested_slot_id
    for name,column in (('status',Order.status),('building',Order.location_id),('slot',slot_column),
                        ('fulfillment_method',Order.fulfillment_method)):
        if filters.get(name):query=query.where(column==filters[name])
    if q:=filters.get('q'):
        pattern = '%' + q + '%'
        filename_matches = (
            select(OrderFile.id).join(Asset, Asset.id == OrderFile.asset_id)
            .where(OrderFile.order_id == Order.id,
                   OrderFile.revision == Order.content_revision, Asset.name.ilike(pattern))
            .exists()
        )
        query = query.where(or_(Order.pickup_code.ilike(pattern), Order.phone.ilike(pattern),
                                Order.nickname.ilike(pattern), filename_matches))
    if filters.get('batch'):
        query=query.where(Order.id.in_(select(DeliveryAssignment.order_id).where(DeliveryAssignment.batch_id==filters['batch'],DeliveryAssignment.active.is_(True))))
    if campus := filters.get('campus'):
        query = query.where(Order.location_id.in_(select(Location.id).where(Location.campus_id == campus)))
    if day := filters.get('created_on'):
        start = datetime.combine(day, datetime.min.time(), tzinfo=ZoneInfo('Asia/Shanghai'))
        query = query.where(Order.created_at >= start, Order.created_at < start + timedelta(days=1))
    total = None
    if page is not None:
        if cursor:
            raise DomainError('VALIDATION_ERROR', '页码与游标不能同时使用', 422)
        total = db.scalar(query.with_only_columns(func.count(Order.id)))
        query = query.offset((page - 1) * limit)
    rank = admin_order_rank_sql() if admin else None
    if cursor:
        anchor_id = cursor
        saved_rank = None
        if admin:
            rank_text, separator, order_id = cursor.partition(':')
            if separator and rank_text in ('0', '1', '2'):
                # Older cursors used rank 2 for completed orders.
                saved_rank, anchor_id = min(int(rank_text), 1), order_id
        anchor = db.get(Order, anchor_id)
        if anchor:
            older = or_(Order.created_at < anchor.created_at,
                        and_(Order.created_at == anchor.created_at, Order.id < anchor.id))
            if rank is not None:
                # The anchor may be delivered or reprioritized after the page was read.
                anchor_rank = saved_rank if saved_rank is not None else admin_order_rank(anchor)
                older = and_(Order.id != anchor.id,
                             or_(rank > anchor_rank, and_(rank == anchor_rank, older)))
            query = query.where(older)
    sort = [Order.created_at.desc(), Order.id.desc()]
    if rank is not None:
        sort.insert(0, rank)
    rows = list(db.scalars(query.order_by(*sort).limit(limit + 1)))
    items=[]
    for row in rows[:limit]:
        try:items.append(order_view(db,row,actor))
        except DomainError as error:
            if error.status!=404:raise
    next_cursor = None
    if len(rows) > limit:
        anchor = rows[limit - 1]
        next_cursor = f'{admin_order_rank(anchor)}:{anchor.id}' if admin else anchor.id
    return {'items': items, 'nextCursor': next_cursor, 'total': total}


def require_order_admin(actor):
    require_admin(actor)
    allowed={'orders.view','orders.manage','production.manage','delivery.manage','payment.manage','customer.manage'}
    if '*' not in actor.capabilities and not actor.capabilities.intersection(allowed):
        raise DomainError('FORBIDDEN','无权查看管理订单',403)


@router.post('/orders',response_model=Envelope[OrderResult])
def create_order(body:OrderSubmit,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=submit_order(db,actor,body)
    token = None
    if not order.owner_account_id:
        grant = current_guest_grant(db, order.id)
        token = unseal(grant.encrypted_token)
    return ok({'order':order_view(db,order,actor),'accessToken':token})


@router.get('/customer/orders',response_model=Envelope[OrderList])
def customer_orders(cursor:str|None=None,limit:int=Query(default=50,ge=1,le=100),db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    return ok(_order_list(db,actor,cursor=cursor,limit=limit))


@router.get('/orders/{order_id}',response_model=Envelope[OrderView])
def customer_order(order_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    return ok(order_view(db,db.get(Order,order_id),actor))


@router.get('/admin/orders',response_model=Envelope[OrderList])
def admin_orders(q:str|None=None,status:str|None=None,building:str|None=None,slot:str|None=None,batch:str|None=None,
    campus:str|None=None, created_on:date|None=Query(default=None,alias='date'),
    page:int|None=Query(default=None,ge=1,le=2147483647),
    fulfillment_method:FulfillmentMethod|None=Query(default=None,alias='fulfillmentMethod'),cursor:str|None=None,limit:int=Query(default=50,ge=1,le=100),db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_order_admin(actor)
    return ok(_order_list(db,actor,True,cursor,limit,page=page,campus=campus,created_on=created_on,
                          q=q,status=status,building=building,slot=slot,batch=batch,
                          fulfillment_method=fulfillment_method))


@router.get('/admin/orders/{order_id}', response_model=Envelope[AdminOrderDetailView])
def admin_order(order_id: str, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    require_order_admin(actor)
    result = order_view(db, db.get(Order, order_id), actor)
    if _can_view_order_emails(actor):
        from .mail import order_email_jobs
        result['emails'] = order_email_jobs(db, order_id)
    return ok(result)


VOID_TERMINAL_STATUSES=('DELIVERED','PICKED_UP','COMPLETED','CLOSED','CANCELLED','CANCELED','REFUNDED')


class VoidOrderInput(DTO):
    expected_version:StrictInt
    reason:str=Field(default='',max_length=1000)


def _void_blockers(db,order):
    """Reasons an unpaid order can no longer be voided by an admin."""
    if (order.cash_received_cents or 0)>0 or (order.refunded_cents or 0)>0 or db.scalar(
            select(Receipt.id).where(Receipt.order_id==order.id).limit(1)):
        return ['CASH_RECEIVED']
    blockers=[]
    # Finished print work is not an obligation: the order may still be voided
    # before the courier leaves. Only an in-flight print job blocks the void.
    started_print=db.scalar(select(PrintTask.id).where(PrintTask.order_id==order.id,
        PrintTask.active.is_(True), PrintTask.file_id.is_not(None),
        PrintTask.status.in_(('PRINTING','ATTEMPTED','EXCEPTION'))).limit(1))
    if started_print:
        blockers.append('PRINT_STARTED')
    delivery_started=db.scalar(select(DeliveryAssignment.id).where(
        DeliveryAssignment.order_id==order.id,
        DeliveryAssignment.status.in_(('STARTED','DELIVERED'))).limit(1))
    if delivery_started:
        blockers.append('DELIVERY_STARTED')
    if order.refund_locked:
        blockers.append('REFUND_REVIEW_PENDING')
    if db.scalar(select(BusinessException.id).where(BusinessException.order_id==order.id,
            BusinessException.status.in_(('OPEN','IN_PROGRESS'))).limit(1)):
        blockers.append('OPEN_BUSINESS_EXCEPTION')
    return blockers


@router.post('/admin/orders/{order_id}/void',response_model=Envelope[OrderView])
def admin_void_order(order_id:str,body:VoidOrderInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    """作废订单：未收款、未开始的订单由管理员关闭并释放占用，之后可进入回收站。"""
    require_order_admin(actor)
    reason=(body.reason or '').strip()
    if not reason:
        raise DomainError('REASON_REQUIRED','必须填写作废原因',422)
    order=lock(db,Order,order_id,body.expected_version)
    if order.deleted_at is not None:
        raise DomainError('NOT_FOUND','订单不存在',404)
    if order.status in VOID_TERMINAL_STATUSES:
        raise DomainError('INVALID_TRANSITION','该订单当前状态不能作废',409,{'status':order.status})
    blockers=_void_blockers(db,order)
    if blockers:
        raise DomainError('ORDER_VOID_BLOCKED','订单已进入收款或履约环节，不能作废，请按退款/售后处理',409,
                          {'blockers':blockers})
    from .growth import release_coupon,notify_order_event
    release_coupon(db,order)
    for assignment in db.scalars(select(DeliveryAssignment).where(DeliveryAssignment.order_id==order.id,
            DeliveryAssignment.active.is_(True)).with_for_update()):
        assignment.active=False;assignment.status='CANCELLED';touch(assignment)
    order.status='CANCELLED'
    data=dict(order.data or {})
    data['voidReason']=reason;data['voidedAt']=utcnow().isoformat();data['voidedBy']=actor.id
    order.data=data
    add_history(order,'订单已作废',reason);touch(order)
    audit(db,actor,'ORDER_VOIDED','ORDER',order.id,reason)
    notify_order_event(db,order,'STATUS_UPDATED')
    return ok(order_view(db,order,actor))


@router.post('/orders/{order_id}/revisions',response_model=Envelope[OrderResult])
def revise_order(order_id:str,body:RevisionSubmit,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    from .delivery_plan import booking_slot_snapshot

    order=lock(db,Order,order_id,body.expected_version)
    authorize_order(db,actor,order,'ORDER_REVISE_PENDING')
    if order.status!='PENDING_CONFIRMATION' or order.settlement_kind:
        raise DomainError('INVALID_TRANSITION','付款后不修改原单内容，请通过售后或新订单处理',409)
    prep,quote,artifacts,location,slot,_admitted_at,pickup=_current_ready(db,actor,body,order)
    from .growth import release_coupon,reserve_coupon
    old_quote=db.get(Quote,order.quote_id)
    if old_quote.selected_coupon_id!=quote.selected_coupon_id:
        release_coupon(db,order)
    order.quote_id=quote.id
    reserve_coupon(db,order,quote)
    order.content_revision+=1;order.preparation_id=prep.id;order.quote_id=quote.id;order.total_cents=quote.total_cents
    order.nickname=body.contact.wechat_nickname.strip();order.phone=body.contact.phone;order.customer_note=body.customer_note
    revised_data={**order.data,'quote':quote_view(quote)}
    if not pickup:
        order.location_id=location.id;order.requested_slot_id=slot.id
        revised_data.update(locationSnapshot=location_campus_snapshot(db,location),
                            requestedSlotSnapshot=booking_slot_snapshot(db,slot))
        original_request=(order.data or {}).get('requestedSlotSnapshot')
        if original_request and original_request!=revised_data['requestedSlotSnapshot']:
            revised_data['previousRequestedSlots']=[*(order.data or {}).get('previousRequestedSlots',[]),original_request]
    # A customer's previous agreement concerns the previous destination and
    # request. It must not override the newly confirmed revision at settlement.
    revised_data.pop('slotProposal',None)
    order.data=revised_data
    _activate(db,order,prep,quote,artifacts)
    add_history(order,'订单内容已修订','新内容、最终PDF及金额已确认');touch(order)
    audit(db,actor,'ORDER_REVISED','ORDER',order.id)
    return ok({'order':order_view(db,order,actor)})


def cancel_pending(db,order,reason,actor=None,*,close_reason_code='CUSTOMER_CANCELLED'):
    if order.status!='PENDING_CONFIRMATION' or order.settlement_kind:
        raise DomainError('INVALID_TRANSITION','该订单当前不能直接撤销',409)
    from .growth import release_coupon
    release_coupon(db,order)
    for assignment in db.scalars(select(DeliveryAssignment).where(DeliveryAssignment.order_id==order.id,DeliveryAssignment.active.is_(True)).with_for_update()):
        assignment.active=False;assignment.status='CANCELLED';touch(assignment)
    order.status='CANCELLED'
    order.data={**order.data,'closeReason':reason,'closeReasonCode':close_reason_code}
    add_history(order,'订单已关闭',reason);touch(order)
    if actor:audit(db,actor,'ORDER_CANCELLED','ORDER',order.id,reason)
    from .growth import notify_order_event
    notify_order_event(db,order,'STATUS_UPDATED')


@router.post('/orders/{order_id}/cancel',response_model=Envelope[OrderView])
def cancel_order(order_id:str,body:VersionReason,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_CANCEL_PENDING')
    cancel_pending(db,order,body.reason or '客户撤销',actor)
    return ok(order_view(db,order,actor))


@router.post('/admin/orders/{order_id}/reopen', response_model=Envelope[OrderView])
def reopen_order(order_id: str, body: ReopenOrderInput, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    require_admin(actor, 'payment.manage')
    candidate = db.get(Order, order_id)
    authorize_order(db, actor, candidate)
    owner_account_id = candidate.owner_account_id
    account_ids = {owner_account_id, candidate.checkout_account_id} - {None}
    if account_ids:
        # Account deletion locks the account before checking for active orders.
        accounts = list(db.scalars(select(Account).where(Account.id.in_(account_ids)).order_by(Account.id)
            .with_for_update().execution_options(populate_existing=True)))
        if len(accounts) != len(account_ids) or any(
                account.deleted_at or account.status in ('DELETION_PENDING', 'DELETED') for account in accounts):
            raise DomainError('ORDER_REOPEN_UNAVAILABLE', '客户账号正在注销或已注销，无法恢复订单', 409)
    order = lock(db, Order, order_id, body.expected_version)
    authorize_order(db, actor, order)
    if order.owner_account_id != owner_account_id:
        # Ownership changes use a separate access version. Do not acquire a new
        # account lock after the order lock; retry with the current lock order.
        raise DomainError('ORDER_REOPEN_UNAVAILABLE', '订单归属已变化，请刷新后重新核对恢复条件', 409)
    if not _is_timed_out_order(db, order):
        raise DomainError('ORDER_REOPEN_UNAVAILABLE', '仅可恢复未结算且因超时自动关闭的订单', 409)
    if db.scalar(select(Payment.id).where(Payment.order_id == order.id).limit(1)) or db.scalar(
            select(DeliveryAssignment.id).where(DeliveryAssignment.order_id == order.id,
                or_(DeliveryAssignment.active.is_(True), DeliveryAssignment.status.in_(('STARTED', 'DELIVERED')))).limit(1)):
        raise DomainError('ORDER_REOPEN_UNAVAILABLE', '订单已有结算或配送记录，请人工核对', 409)

    assets = list(db.scalars(select(Asset).join(Artifact, Artifact.asset_id == Asset.id)
        .join(PrintTask, PrintTask.artifact_id == Artifact.id)
        .where(PrintTask.order_id == order.id, PrintTask.active.is_(True))))
    if not assets or any(asset.deleted_at or asset.status != 'READY' or not asset.storage_key for asset in assets):
        raise DomainError('FILE_NOT_READY', '原订单的最终打印文件已不可用，请重新下单', 409)

    minutes = get_config(db, 'workflow').data.get('unpaidTimeoutMinutes')
    if not minutes:
        raise DomainError('WORKFLOW_NOT_CONFIGURED', '请先配置待确认订单期限', 409)
    from .growth import reserve_coupon
    reserve_coupon(db, order, db.get(Quote, order.quote_id))

    previous_close_at = order.close_at
    order.close_at = utcnow() + timedelta(minutes=minutes)
    order.status = 'PENDING_CONFIRMATION'
    order.data = {key: value for key, value in order.data.items()
                  if key not in ('closeReason', 'closeReasonCode')}
    add_history(order, '超时订单已恢复', '管理员恢复为待确认，等待核对收款。')
    touch(order)
    audit(db, actor, 'ORDER_REOPENED', 'ORDER', order.id, PAYMENT_TIMEOUT_REASON,
          {'previousCloseAt': previous_close_at.isoformat(), 'closeAt': order.close_at.isoformat()})
    return ok(order_view(db, order, actor))


@router.patch('/orders/{order_id}/location',response_model=Envelope[OrderView])
def change_location(order_id:str,body:LocationInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    return _change_location(db, actor, order_id, body)


@router.patch('/admin/orders/{order_id}/location', response_model=Envelope[OrderView])
def change_admin_location(order_id: str, body: LocationInput, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    require_admin(actor, 'delivery.manage')
    return _change_location(db, actor, order_id, body, admin_change=True)


def _change_location(db, actor, order_id, body, *, admin_change=False):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_CHANGE_LOCATION_PRE_DELIVERY')
    _require_delivery_order(order)
    if not admin_change and actor.staff_role == 'ADMIN' and not owns_order(db, actor, order):
        require_admin(actor, 'delivery.manage')
        admin_change = True
    if order.status not in LOCATION_CHANGE_ORDER_STATUSES:
        raise DomainError('INVALID_TRANSITION','当前无法自行修改楼栋，请联系管理员协调',409)
    location=db.get(Location,body.location_id)
    if not location or not location.enabled:raise DomainError('LOCATION_UNAVAILABLE','楼栋不可用',409)
    if not campus_is_open(db,location):raise DomainError('CAMPUS_UNAVAILABLE','所选校区暂未开放选点',409)
    source_campus=order_campus_id(db,order)
    if not source_campus or location.campus_id!=source_campus:
        raise DomainError('CAMPUS_CHANGE_REQUIRES_RESCHEDULE',
                          '跨校区须同时调整楼栋与配送时段；待确认订单请修订，已结算订单请联系管理员协调',409)
    from .delivery_plan import pending_slot_id
    effective_slot_id=order.confirmed_slot_id or pending_slot_id(order)
    effective_slot=lock(db,DeliverySlot,effective_slot_id)
    # An existing legacy execution can keep changing buildings within its
    # campus without reopening its unresolved slot to new reservations.
    ensure_slot_campus(db,effective_slot,location.campus_id,allow_legacy=True)
    # Match batch start's order -> slot -> assignment -> batch lock order.
    assignment = _active_delivery_assignment(db, order, for_update=True)
    batch = lock(db, DeliveryBatch, assignment.batch_id) if assignment else None
    if not _location_change_allowed(order, assignment, batch):
        raise DomainError('INVALID_TRANSITION','当前无法自行修改楼栋，请联系管理员协调',409)
    if order.address_review or (assignment and assignment.address_review):
        raise DomainError('ADDRESS_REVIEW_REQUIRED', '当前地址仍需管理员核对，请联系管理员协调', 409)
    if batch:
        from .delivery import _campus_mismatch_blocker, _slot_mismatch_blocker
        mismatch = (_campus_mismatch_blocker(db, batch, order, existing=True)
                    or _slot_mismatch_blocker(batch, order))
        if mismatch:
            raise DomainError(mismatch['code'], mismatch['message'], 409)
    if order.location_id == location.id:
        return ok(order_view(db, order, actor))

    order.location_id=location.id
    order.data={**order.data,'locationSnapshot':location_campus_snapshot(db,location)}
    proposal=(order.data or {}).get('slotProposal')
    if proposal:
        proposed_slot=db.get(DeliverySlot,proposal.get('slotId'))
        if not proposed_slot or proposed_slot.campus_id!=location.campus_id:
            data=dict(order.data)
            data.pop('slotProposal',None)
            order.data=data
    if assignment is not None:
        from .delivery import _location_snapshot
        assignment.data = {**(assignment.data or {}), 'locationSnapshot': _location_snapshot(db, order)}
        if batch.status == 'PUBLISHED':
            assignment.data['locationChangedAt'] = utcnow().isoformat()
        touch(assignment)
        # A start request from a courier who saw the old route must refresh.
        touch(batch)
    add_history(order, '配送楼栋已修改', '已同步最新配送地址。')
    touch(order)
    if admin_change:
        audit(db, actor, 'ORDER_DELIVERY_LOCATION_UPDATED', 'ORDER', order.id)
    from .growth import notify_delivery_updated
    notify_delivery_updated(db,order)
    return ok(order_view(db,order,actor))


@router.patch('/admin/orders/{order_id}',response_model=Envelope[OrderView])
def update_admin_order(order_id:str,body:AdminOrderPatch,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'orders.manage');order=lock(db,Order,order_id,body.expected_version)
    if body.note is not None:order.note=body.note
    if body.priority is not None:order.data={**order.data,'priority':body.priority}
    touch(order);audit(db,actor,'ORDER_INTERNAL_UPDATED','ORDER',order.id)
    return ok(order_view(db,order,actor))


@router.post('/admin/orders/{order_id}/slot-proposals',response_model=Envelope[OrderView],deprecated=True)
def propose_slot(order_id:str,body:SlotProposal,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');order=lock(db,Order,order_id,body.expected_version)
    _require_delivery_order(order)
    if order.status!='PENDING_CONFIRMATION':raise DomainError('INVALID_TRANSITION','仅待结算订单可确认申请时段',409)
    if ((order.data or {}).get('slotProposal') or {}).get('confirmed'):
        raise DomainError('SLOT_CHANGE_REQUIRED', '请直接调整已接受的旧时段', 409)
    slot=lock(db,DeliverySlot,body.slot_id)
    ensure_slot_campus(db,slot,order_campus_id(db,order))
    from .delivery_plan import ensure_slot_accepting
    ensure_slot_accepting(db,slot)
    order.data={**order.data,'slotProposal':{'slotId':slot.id,'reason':body.reason,'confirmed':False}}
    touch(order);audit(db,actor,'SLOT_PROPOSED','ORDER',order.id,body.reason)
    return ok(order_view(db,order,actor))


@router.post('/orders/{order_id}/slot-agreement',response_model=Envelope[OrderView],deprecated=True)
def agree_slot(order_id:str,body:SlotAgreement,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_AGREE_SLOT')
    _require_delivery_order(order)
    proposal=(order.data or {}).get('slotProposal')
    if order.status!='PENDING_CONFIRMATION' or not proposal or proposal['slotId']!=body.slot_id:
        raise DomainError('INVALID_TRANSITION','待确认时段已变化',409)
    from .delivery_plan import ensure_slot_accepting
    slot=lock(db,DeliverySlot,body.slot_id)
    ensure_slot_campus(db,slot,order_campus_id(db,order))
    ensure_slot_accepting(db,slot)
    order.data={**order.data,'slotProposal':{**proposal,'confirmed':True,'rejected':False,'confirmedAt':utcnow().isoformat()}}
    touch(order)
    return ok(order_view(db,order,actor))


@router.post('/orders/{order_id}/slot-rejection',response_model=Envelope[OrderView],deprecated=True)
def reject_slot(order_id:str,body:VersionReason,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_AGREE_SLOT')
    _require_delivery_order(order)
    proposal=(order.data or {}).get('slotProposal')
    if order.status!='PENDING_CONFIRMATION' or not proposal or proposal.get('rejected') or proposal.get('confirmed'):
        raise DomainError('INVALID_TRANSITION','当前没有可拒绝的待确认时段',409)
    order.data={**order.data,'slotProposal':{**proposal,'confirmed':False,'rejected':True,
        'rejectionReason':body.reason,'rejectedAt':utcnow().isoformat()}}
    add_history(order,'配送时段建议已拒绝','请联系管理员重新协调可用时段')
    touch(order)
    return ok(order_view(db,order,actor))


def _receipt(db,order,actor,amount,note):
    receipt=Receipt(order_id=order.id,amount_cents=amount,staff_id=actor.staff_id,data={'reason':note})
    db.add(receipt);db.flush()
    audit(db,actor,'CASH_RECEIPT_RECORDED','RECEIPT',receipt.id)
    return receipt


def _ensure_order_settlement_open(db, order, receipt, now):
    if (order.status == 'PENDING_CONFIRMATION' and order.close_at > now
            and not order.settlement_kind):
        return
    if receipt and not order.settlement_kind:
        message = ('订单已超时，款项已登记。可在订单自动关闭后恢复订单并复用该款项，或线下退款'
                   if order.status == 'PENDING_CONFIRMATION' or _is_timed_out_order(db, order)
                   else '订单已关闭，已登记待核对实收，请线下退回后重新下单')
        raise DomainError('ORDER_CLOSED_CASH_REVIEW', message, 409, {'refundRequired': True})
    raise DomainError('INVALID_TRANSITION', '订单当前不能重复结算', 409)


def settle_order(db,actor,order,body):
    require_admin(actor,'payment.manage')
    if order.content_revision!=body.content_revision or order.quote_id!=body.quote_id:
        raise DomainError('VERSION_CONFLICT','内容或报价已变化，请重新核对',409)
    waived=body.settlement_kind=='WAIVED_MANUAL'
    if waived and (order.total_cents<=0 or body.received_cents!=0 or body.receipt_id is not None):
        raise DomainError('PAYMENT_AMOUNT_MISMATCH','人工免单仅适用于应收大于0且未收到款项的订单',409)
    if (order.total_cents>0 and (body.received_cents>0 or waived)
            and body.received_cents!=order.total_cents and not body.payment_difference_accepted):
        raise DomainError('PAYMENT_DIFFERENCE_CONFIRMATION_REQUIRED',
                          '实收与应收不同，请明确接受本次收款差额后完成结算',409)
    receipt=None
    if body.receipt_id:
        receipt=lock(db,Receipt,body.receipt_id)
        if receipt.order_id!=order.id or receipt.status!='UNMATCHED':raise DomainError('RECEIPT_UNAVAILABLE','该收款记录不可分配',409)
        refunded=db.scalar(select(func.coalesce(func.sum(ReceiptAdjustment.amount_cents),0)).where(ReceiptAdjustment.receipt_id==receipt.id))
        if receipt.amount_cents-refunded!=body.received_cents:raise DomainError('RECEIPT_AMOUNT_MISMATCH','待核对收款净额与本次分配金额不一致',409)
    elif body.received_cents>0 or waived:
        existing_receipts=list(db.scalars(select(Receipt.id).where(
            Receipt.order_id==order.id,Receipt.status=='UNMATCHED')))
        if existing_receipts:
            raise DomainError('RECEIPT_REVIEW_REQUIRED','已有待核对实收，请选择原收款记录完成核对，勿重复记款',409,
                              {'receiptIds':existing_receipts})
        if body.received_cents>0:
            receipt=_receipt(db,order,actor,body.received_cents,body.note)
    # Storing the receipt outside the savepoint preserves the actual payment
    # if the capacity, production, and assignment transaction fails.
    try:
        _ensure_order_settlement_open(db, order, receipt, utcnow())
        valid_cash = order.total_cents > 0 and body.received_cents > 0 and body.settlement_kind == 'CASH_MANUAL'
        valid_zero = order.total_cents == 0 and body.received_cents == 0 and body.settlement_kind == 'ZERO_PAYABLE'
        if not (valid_cash or valid_zero or waived):
            if receipt:
                db.add(BusinessException(order_id=order.id, type='PAYMENT_MISMATCH',
                                         reason='实收与订单应付不一致，待人工核对', blocks_production=True))
            raise DomainError('PAYMENT_AMOUNT_MISMATCH',
                              '正数应收须登记正数实收；零元结算仅适用于应收与实收均为0的订单', 409)
        with db.begin_nested():
            return _complete_settlement(db,actor,order,body,receipt)
    except DomainError as error:
        if receipt and not order.settlement_kind:
            error.commit = True
            error.details = {**(error.details or {}), 'receiptId': receipt.id}
            receipt.data = {**(receipt.data or {}), 'reviewRequired': True, 'reasonCode': error.code}
            if error.code == 'ORDER_CLOSED_CASH_REVIEW':
                receipt.data.update(refundRequired=True, reasonCode='CLOSED_ORDER')
            touch(receipt)
            if error.code=='AUTO_BATCH_FAILED':
                existing=db.scalar(select(BusinessException.id).where(
                    BusinessException.order_id==order.id,BusinessException.type=='AUTO_BATCH_FAILED',
                    BusinessException.status.in_(('OPEN','IN_PROGRESS'))).limit(1))
                if not existing:
                    db.add(BusinessException(order_id=order.id,type='AUTO_BATCH_FAILED',
                        reason='已登记实收但自动归集失败，待核对后重试',blocks_delivery=True))
        raise
    except Exception as error:
        raise DomainError('SETTLEMENT_FAILED','结算未完成，请核对原收款记录后重试',409,
            {'receiptId':receipt.id if receipt else None},commit=bool(receipt)) from error


def _complete_settlement(db,actor,order,body,receipt):
    from .delivery_plan import slot_snapshot as plan_slot_snapshot

    proposal=(order.data or {}).get('slotProposal')
    slot = auto_batch = None
    if order.refund_locked:
        raise DomainError('REFUND_REVIEW_PENDING', '退款审核中，不能结算', 409)
    if order.fulfillment_method == 'PICKUP':
        _ensure_order_settlement_open(db, order, receipt, utcnow())
    else:
        if proposal and not proposal.get('confirmed'):
            raise DomainError('SLOT_AGREEMENT_REQUIRED','旧时段建议尚未处理，请先核对并保存配送时段',409,
                              {'receiptId':receipt.id if receipt else None},commit=bool(receipt))
        from .delivery_plan import pending_slot_id
        slot_id=pending_slot_id(order)
        slot=lock(db,DeliverySlot,slot_id)
        ensure_slot_campus(db,slot,order_campus_id(db,order))
        now = utcnow()
        _ensure_order_settlement_open(db, order, receipt, now)
        from .delivery_plan import SLOT_ERRORS, add_to_auto_batch, campus_for_order, slot_acceptance
        slot_details = {'slotId': slot.id}
        if slot.open_at is None or slot.cutoff_at is None:
            raise DomainError('SLOT_CONFIG_MISSING', '原时段缺少接单规则，请先补齐配置或协调新时段',
                              409, slot_details)
        state = slot_acceptance(db, slot, now, service_open=True, admitted_at=order.created_at)
        if state['status'] == 'FULL':
            raise DomainError('SLOT_CAPACITY_REVIEW_REQUIRED', '申请时段已满，请协调并调整配送时段',
                              409, slot_details)
        if state['status'] != 'OPEN':
            code, message = SLOT_ERRORS[state['status']]
            raise DomainError(code, message, 409, slot_details)
        if slot.ends_at <= now:
            raise DomainError('SLOT_WINDOW_ENDED', '原配送时段已结束，请协调并调整配送时段', 409, slot_details)
        campus = campus_for_order(db, order)
        if campus is None:
            raise DomainError('CAMPUS_CONFIG_MISSING', '订单缺少校区信息，不能自动归集配送批次',
                              409, slot_details)
        try:
            with db.begin_nested():
                auto_batch, _ = add_to_auto_batch(db, actor, order, slot, campus)
                if auto_batch.ends_at <= now:
                    raise DomainError('SLOT_WINDOW_ENDED', '原配送批次的时段已结束，请协调并调整配送时段',
                                      409, slot_details)
        except Exception as exc:
            if isinstance(exc, DomainError) and exc.code in ('BATCH_NOT_ACCEPTING', 'SLOT_WINDOW_ENDED'):
                raise
            raise DomainError('AUTO_BATCH_FAILED', '已登记实收，但自动归集配送批次失败，待人工处理',
                              409, slot_details) from exc
    from .growth import settle_coupon
    settle_coupon(db,order)
    if slot is not None:
        slot.occupied+=1;touch(slot)
    if receipt:
        receipt.status = 'ALLOCATED'
        receipt_data = receipt.data or {}
        if receipt_data.get('reviewRequired') or receipt_data.get('refundRequired'):
            receipt.data = {**receipt_data, 'reviewRequired': False, 'refundRequired': False}
        touch(receipt)
    order.confirmed_slot_id=slot.id if slot else None
    order.cash_received_cents=body.received_cents;order.settlement_kind=body.settlement_kind
    order.status='PENDING_PRINT'
    quote=db.get(Quote,order.quote_id)
    difference=body.received_cents-order.total_cents
    cash_facts={'payableCents':order.total_cents,'cashReceivedCents':body.received_cents,
                'paymentDifferenceCents':difference,'paymentDifferenceAccepted':bool(difference and body.payment_difference_accepted)}
    summary={'settlementKind':body.settlement_kind,**cash_facts,'discountCents':quote.discount_cents,'note':body.note,
             'confirmedAt':utcnow().isoformat(),'confirmedBy':actor.staff_id,
             'batchId':auto_batch.id if auto_batch else None,
             'batchName':auto_batch.name if auto_batch else None}
    order.data={**order.data,'settlement':summary}
    if slot:
        confirmed_snapshot = plan_slot_snapshot(slot, public=False, batch=auto_batch)
        order.data.update(confirmedSlotSnapshot=confirmed_snapshot, settlementSlotSnapshot=confirmed_snapshot)
    if proposal:
        data = dict(order.data)
        data.pop('slotProposal', None)
        order.data = data
    if slot:
        order.arrangement_version=max(1,int(order.arrangement_version or 0))
        order.arrangement_updated_at=utcnow()
    db.add(Payment(order_id=order.id,receipt_id=receipt.id if receipt else None,amount_cents=body.received_cents,kind=body.settlement_kind,staff_id=actor.staff_id,data={'quoteId':quote.id,'discountCents':quote.discount_cents,**cash_facts,'note':body.note}))
    # Matching the cash does not bypass an unrelated blocker.
    for mismatch in db.scalars(select(BusinessException).where(BusinessException.order_id==order.id,BusinessException.type=='PAYMENT_MISMATCH',BusinessException.status.in_(('OPEN','IN_PROGRESS')))):
        mismatch.status='RESOLVED';touch(mismatch)
    for failure in db.scalars(select(BusinessException).where(
            BusinessException.order_id==order.id,BusinessException.type=='AUTO_BATCH_FAILED',
            BusinessException.status.in_(('OPEN','IN_PROGRESS')))):
        failure.status='RESOLVED';touch(failure)
    batch_note = ('开始安排生产，资料装袋后可自取' if not slot else
                  f'已归入配送批次「{auto_batch.name}」' if auto_batch else '开始安排生产，配送时段已确认')
    settlement_title={
        'CASH_MANUAL':'线下收款已人工确认',
        'ZERO_PAYABLE':'零元结算已人工确认',
        'WAIVED_MANUAL':'免单已确认',
    }
    add_history(order,settlement_title[body.settlement_kind],batch_note)
    touch(order)
    from .production import refresh_production
    db.flush();refresh_production(db,order)
    from .order_identification import queue_identification
    queue_identification(db, order)
    if slot:
        original = order.data.get('requestedSlotSnapshot') or {}
        if original.get('id') != slot.id:
            original = plan_slot_snapshot(slot)
        try:
            original_window = tuple(datetime.fromisoformat(original[key]) for key in ('startsAt', 'endsAt'))
        except (KeyError, TypeError, ValueError):
            original, original_window = plan_slot_snapshot(slot), (slot.starts_at, slot.ends_at)
        if auto_batch and original_window != (auto_batch.starts_at, auto_batch.ends_at):
            from .delivery_plan import record_change
            from .growth import notify_delivery_change
            change=record_change(db,order,kind='ETA_UPDATED',original=original,proposed=confirmed_snapshot,
                reason=(auto_batch.reason or '配送时间调整')[:300],actor_id=actor.id,
                batch_id=auto_batch.id,slot_id=slot.id)
            notify_delivery_change(db,order,change)
    audit(db,actor,'PAYMENT_CONFIRMED','ORDER',order.id,body.note,cash_facts)
    from .growth import notify_payment_success
    notify_payment_success(db,order)
    return order


@router.post('/admin/orders/{order_id}/slot-change', response_model=Envelope[OrderView])
def change_order_slot(order_id: str, body: SlotChange, db=Depends(get_db),
                      actor: Actor=Depends(actor_dep)):
    from .delivery_plan import apply_reschedule, booking_slot_snapshot, ensure_slot_accepting, pending_slot_id

    require_admin(actor)
    order = lock(db, Order, order_id, body.expected_version)
    _require_delivery_order(order)
    require_admin(actor, 'delivery.manage' if order.settlement_kind else 'payment.manage')
    reason = body.reason.strip()
    if not reason:
        raise DomainError('INVALID_CHANGE_REASON', '请填写时段变更原因', 422,
                          field_errors={'reason': ['请填写时段变更原因']})
    previous = order.confirmed_slot_id or pending_slot_id(order)
    if order.settlement_kind:
        window = body.expected_window
        apply_reschedule(db, actor, order, body.slot_id, reason,
                         expected_window=(window.starts_at, window.ends_at) if window else None)
    else:
        if (order.status != 'PENDING_CONFIRMATION' or order.deleted_at
                or order.refund_locked or order.close_at <= utcnow()):
            raise DomainError('INVALID_TRANSITION', '当前订单不能调整申请时段', 409)
        slot = lock(db, DeliverySlot, body.slot_id)
        ensure_slot_campus(db, slot, order_campus_id(db, order))
        data = dict(order.data or {})
        proposal = data.pop('slotProposal', None)
        if previous == slot.id:
            if not proposal:
                raise DomainError('SLOT_UNCHANGED', '目标时段与当前申请相同', 409)
        else:
            ensure_slot_accepting(db, slot)
        snapshot = booking_slot_snapshot(db, slot)
        original = data.get('requestedSlotSnapshot')
        if original and order.requested_slot_id != slot.id:
            data['previousRequestedSlots'] = [*data.get('previousRequestedSlots', []), original]
        data['requestedSlotSnapshot'] = snapshot
        order.requested_slot_id = slot.id
        order.data = data
        order.arrangement_version = (order.arrangement_version or 0) + 1
        order.arrangement_updated_at = utcnow()
        touch(order)
    audit(db, actor, 'ORDER_SLOT_CHANGED', 'ORDER', order.id, reason,
          {'fromSlotId': previous, 'toSlotId': body.slot_id})
    db.flush()
    return ok(order_view(db, order, actor))


@router.post('/admin/orders/{order_id}/arrangement-proposals',response_model=Envelope[OrderView],deprecated=True)
def propose_arrangement(order_id:str,body:ArrangementProposal,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'delivery.manage');order=lock(db,Order,order_id,body.expected_version)
    _require_delivery_order(order)
    slot=db.get(DeliverySlot,body.slot_id)
    if slot is None:raise DomainError('SLOT_NOT_FOUND','配送时段不存在',404,{'slotId':body.slot_id})
    from .delivery_plan import propose_reschedule
    propose_reschedule(db,actor,order,slot,body.reason)
    db.flush()
    return ok(order_view(db,order,actor))


@router.post('/orders/{order_id}/arrangement-agreement',response_model=Envelope[OrderView],deprecated=True)
def agree_arrangement(order_id:str,body:ArrangementAgreement,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_AGREE_SLOT')
    _require_delivery_order(order)
    from .delivery_plan import confirm_reschedule
    confirm_reschedule(db,actor,order,body.slot_id)
    db.flush()
    return ok(order_view(db,order,actor))


@router.post('/orders/{order_id}/arrangement-rejection',response_model=Envelope[OrderView],deprecated=True)
def reject_arrangement(order_id:str,body:ArrangementRejection,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version);authorize_order(db,actor,order,'ORDER_AGREE_SLOT')
    _require_delivery_order(order)
    from .delivery_plan import reject_reschedule
    reject_reschedule(db,actor,order,body.reason)
    db.flush()
    return ok(order_view(db,order,actor))


@router.post('/admin/orders/{order_id}/confirm-payment',response_model=Envelope[OrderView])
def confirm_payment(order_id:str,body:ConfirmPayment,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');order=lock(db,Order,order_id,body.expected_version)
    settle_order(db,actor,order,body)
    return ok(order_view(db,order,actor))


@router.post('/admin/orders/{order_id}/receipts')
def record_receipt(order_id:str,body:ReceiptInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');order=lock(db,Order,order_id)
    receipt=_receipt(db,order,actor,body.amount_cents,body.reason)
    return ok({'id':receipt.id,'version':receipt.version,'status':receipt.status,'amountCents':receipt.amount_cents})


@router.get('/admin/receipts',response_model=Envelope[ReceiptList])
def receipts(status:str|None=None,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage')
    query=select(Receipt)
    if status:query=query.where(Receipt.status==status)
    rows=list(db.scalars(query.order_by(Receipt.created_at.desc()).limit(100)))
    refunds=dict(db.execute(select(ReceiptAdjustment.receipt_id,func.sum(ReceiptAdjustment.amount_cents))
        .where(ReceiptAdjustment.receipt_id.in_([r.id for r in rows])).group_by(ReceiptAdjustment.receipt_id)).all()) if rows else {}
    return ok({'items':[{'id':r.id,'orderId':r.order_id,'amountCents':r.amount_cents,
        'refundedCents':refunds.get(r.id,0),'refundableCents':r.amount_cents-refunds.get(r.id,0) if r.status=='UNMATCHED' else 0,
        'status':r.status,'version':r.version,'createdAt':r.created_at.isoformat()} for r in rows],'nextCursor':None})


@router.post('/admin/receipts/{receipt_id}/refund')
def refund_receipt(receipt_id:str,body:ReceiptRefundInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');receipt=lock(db,Receipt,receipt_id,body.expected_version)
    if receipt.status!='UNMATCHED':raise DomainError('INVALID_TRANSITION','已分配收款须走订单售后退款',409)
    refunded=db.scalar(select(func.coalesce(func.sum(ReceiptAdjustment.amount_cents),0)).where(ReceiptAdjustment.receipt_id==receipt.id))
    if refunded+body.amount_cents>receipt.amount_cents:raise DomainError('REFUND_EXCEEDS_CASH','累计退款不得超过该笔实收',422)
    adjustment=ReceiptAdjustment(receipt_id=receipt.id,amount_cents=body.amount_cents,staff_id=actor.staff_id,reason=body.reason)
    db.add(adjustment)
    if refunded+body.amount_cents==receipt.amount_cents:receipt.status='REFUNDED'
    touch(receipt);audit(db,actor,'UNMATCHED_CASH_REFUND_RECORDED','RECEIPT',receipt.id,body.reason)
    return ok({'id':receipt.id,'version':receipt.version,'status':receipt.status,'refundedCents':refunded+body.amount_cents})


@router.get('/orders/{order_id}/history',response_model=Envelope[list[HistoryView]])
def history(order_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=db.get(Order,order_id);authorize_order(db,actor,order)
    return ok(order_history(db,order))


@router.get('/orders/{order_id}/proof',response_model=Envelope[ProofView|None])
def proof(order_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=db.get(Order,order_id);authorize_order(db,actor,order,'DELIVERY_PROOF_VIEW')
    return ok(order_view(db,order,actor)['proof'])


class DashboardView(DTO):
    order_count:int
    active_order_count:int
    pending_payment_count:int
    delivered_count:int
    pending_print_task_count:int
    pending_binding_count:int
    pending_packing_count:int
    ready_for_delivery_count:int
    delivery_exception_count:int
    subtotal_cents:int
    coupon_discount_cents:int
    volume_discount_cents:int
    payable_cents:int
    cash_received_cents:int
    zero_payable_count:int
    refund_cents:int
    manual_adjustment_cents:int
    staff_discount_cents:int=0
    supplementary_fees_cents:int=0
    supplementary_cash_received_cents:int=0
    supplementary_refund_cents:int=0
    supplementary_outstanding_cents:int=0
    unmatched_receipt_cents:int=0
    unmatched_receipt_refund_cents:int=0


@router.get('/admin/dashboard',response_model=Envelope[DashboardView])
def dashboard(db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_order_admin(actor)
    result={'orderCount':0,'activeOrderCount':0,'pendingPaymentCount':0,'deliveredCount':0,'pendingPrintTaskCount':0,
        'pendingBindingCount':0,'pendingPackingCount':0,'readyForDeliveryCount':0,'deliveryExceptionCount':0,
        'subtotalCents':0,'couponDiscountCents':0,'volumeDiscountCents':0,'payableCents':0,'cashReceivedCents':0,
        'zeroPayableCount':0,'refundCents':0,'manualAdjustmentCents':0,'staffDiscountCents':0,
        'supplementaryFeesCents':0,'supplementaryCashReceivedCents':0,'supplementaryRefundCents':0,'supplementaryOutstandingCents':0,
        'unmatchedReceiptCents':0,'unmatchedReceiptRefundCents':0}
    for order in db.scalars(select(Order).where(Order.deleted_at.is_(None))):
        result['orderCount']+=1
        if not order.deleted_at:
            result['activeOrderCount']+=1
            for state,key in [('PENDING_CONFIRMATION','pendingPaymentCount'),('DELIVERED','deliveredCount'),('PENDING_PRINT','pendingPackingCount'),('READY_FOR_DELIVERY','readyForDeliveryCount'),('DELIVERY_EXCEPTION','deliveryExceptionCount')]:
                if order.status==state:result[key]+=1
        if order.status!='CANCELLED' or order.settlement_kind:
            quote=db.get(Quote,order.quote_id)
            result['subtotalCents']+=quote.subtotal_cents
            result['payableCents']+=order.total_cents
            kind=(quote.data or {}).get('selectedPromotionType')
            if kind=='COUPON':result['couponDiscountCents']+=quote.discount_cents
            if kind=='VOLUME_TIER':result['volumeDiscountCents']+=quote.discount_cents
            if kind=='STAFF_GRADE':result['staffDiscountCents']+=quote.discount_cents
            result['cashReceivedCents']+=order.cash_received_cents
            result['refundCents']+=order.refunded_cents
            if order.settlement_kind=='ZERO_PAYABLE':result['zeroPayableCount']+=1
    def pending_production_tasks(task):
        return (
            select(func.count()).select_from(task)
            .join(Order, Order.id == task.order_id)
            .join(OrderFile, and_(OrderFile.id == task.file_id, OrderFile.order_id == Order.id,
                                 OrderFile.revision == Order.content_revision))
            .where(Order.deleted_at.is_(None), Order.status == 'PENDING_PRINT')
        )

    result['pendingPrintTaskCount'] = db.scalar(pending_production_tasks(PrintTask).where(
        PrintTask.active.is_(True), PrintTask.status.in_(('PENDING', 'ATTEMPTED', 'EXCEPTION'))))
    result['pendingBindingCount'] = db.scalar(pending_production_tasks(BindingTask).where(
        OrderFile.binding_type != 'NONE', BindingTask.status.in_(('WAITING_PRINT', 'READY'))))
    from .models import AfterSale,Refund
    result['manualAdjustmentCents']=sum((r.amount_cents-int((r.data or {}).get('suggestedCents',r.amount_cents))) for r in db.scalars(select(Refund)))
    from .models import SupplementaryCharge
    for charge in db.scalars(select(SupplementaryCharge)):
        result['supplementaryCashReceivedCents']+=charge.cash_received_cents
        result['supplementaryRefundCents']+=charge.refunded_cents
        if charge.status=='ACTIVE':
            result['supplementaryFeesCents']+=charge.amount_cents
            result['supplementaryOutstandingCents']+=max(0,charge.amount_cents-charge.cash_received_cents)
    # Unallocated cash remains a separate liability from confirmed order cash.
    # Preserve both gross receipt and refund facts even after it is fully repaid.
    unallocated=select(Receipt).where(Receipt.status.in_(('UNMATCHED','REFUNDED')),
        ~select(Payment.id).where(Payment.receipt_id==Receipt.id).exists())
    for receipt in db.scalars(unallocated):
        result['unmatchedReceiptCents']+=receipt.amount_cents
        result['unmatchedReceiptRefundCents']+=db.scalar(select(func.coalesce(func.sum(ReceiptAdjustment.amount_cents),0))
            .where(ReceiptAdjustment.receipt_id==receipt.id))
    return ok(result)
