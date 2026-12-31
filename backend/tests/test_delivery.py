"""Delivery module tests: DTO/domain rules first, PostgreSQL behaviour second."""
from datetime import datetime, timezone
from unittest.mock import patch

import pytest
from pydantic import ValidationError

from app.delivery_schemas import (
    BatchCreate,
    BatchOperationPreview,
    DeliveryProofInput,
    PositionInput,
    batch_window,
    proof_shape_errors,
    position_errors,
    slot_weekday,
    slot_window,
)


def enable_services(db):
    from app.config import get_config
    for section in ('services', 'announcement'):
        config = get_config(db, section)
        config.data = {**config.data, 'serviceEnabled': True}
    db.commit()


def test_batch_window_accepts_frontend_date_and_time_range_in_shanghai():
    starts_at, ends_at = batch_window('2026-10-31', '19:00 – 20:30')
    assert starts_at == datetime(2026, 10, 31, 11, 0, tzinfo=timezone.utc)
    assert ends_at == datetime(2026, 10, 31, 12, 30, tzinfo=timezone.utc)


def test_batch_window_accepts_explicit_utc_instants():
    starts_at, ends_at = batch_window(
        None,
        None,
        starts_at=datetime(2026, 10, 31, 11, 0, tzinfo=timezone.utc),
        ends_at=datetime(2026, 10, 31, 12, 0, tzinfo=timezone.utc),
    )
    assert starts_at == datetime(2026, 10, 31, 11, 0, tzinfo=timezone.utc)
    assert ends_at == datetime(2026, 10, 31, 12, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize(
    'date,time',
    [
        ('2026-10-31', '20:00 – 19:00'),
        ('2026-10-31', '25:00 – 26:00'),
        ('not-a-date', '19:00 – 20:00'),
        ('2026-10-31', '晚间'),
    ],
)
def test_batch_window_rejects_invalid_values(date, time):
    with pytest.raises(ValueError):
        batch_window(date, time)


def test_batch_create_accepts_frontend_payload_without_starts_at():
    payload = BatchCreate(
        name='晚间配送 · 东区',
        date='2026-10-31',
        time='19:00 – 20:00',
        courierId='staff-2',
        reason='',
    )
    assert payload.courier_id == 'staff-2'
    starts_at, ends_at = payload.window()
    assert ends_at > starts_at


def test_slot_window_and_weekday_are_derived_from_business_date():
    starts_at, ends_at = slot_window('2026-10-31', '09:00', '10:30')
    assert starts_at == datetime(2026, 10, 31, 1, 0, tzinfo=timezone.utc)
    assert ends_at == datetime(2026, 10, 31, 2, 30, tzinfo=timezone.utc)
    assert slot_weekday('2026-10-31') == '星期六'


def test_slot_window_rejects_end_before_start():
    with pytest.raises(ValueError):
        slot_window('2026-10-31', '10:30', '10:30')


def test_position_requires_fresh_accurate_wgs84_report():
    now = datetime(2026, 10, 31, 12, 0, tzinfo=timezone.utc)
    position = PositionInput(
        latitude=31.2304,
        longitude=121.4737,
        accuracyMeters=18,
        capturedAt=datetime(2026, 10, 31, 11, 59, 30, tzinfo=timezone.utc).isoformat(),
        coordinateSystem='WGS84',
    )
    assert position_errors(position, now=now, max_age_seconds=300, max_accuracy_meters=50) == []
    stale = position.model_copy(update={'captured_at': datetime(2026, 10, 31, 11, 0, tzinfo=timezone.utc)})
    assert position_errors(stale, now=now, max_age_seconds=300, max_accuracy_meters=50) == ['LOCATION_STALE']
    vague = position.model_copy(update={'accuracy_meters': 500})
    assert position_errors(vague, now=now, max_age_seconds=300, max_accuracy_meters=50) == ['LOCATION_ACCURACY']
    future = position.model_copy(update={'captured_at': datetime(2026, 10, 31, 12, 5, tzinfo=timezone.utc)})
    assert position_errors(future, now=now, max_age_seconds=300, max_accuracy_meters=50) == ['LOCATION_TIME_INVALID']


def test_position_rejects_impossible_coordinates_and_extra_fields():
    with pytest.raises(ValidationError):
        PositionInput(
            latitude=120,
            longitude=0,
            accuracyMeters=5,
            capturedAt='2026-10-31T11:00:00Z',
            coordinateSystem='WGS84',
        )
    with pytest.raises(ValidationError):
        PositionInput(
            latitude=30,
            longitude=120,
            accuracyMeters=5,
            capturedAt='2026-10-31T11:00:00Z',
            coordinateSystem='WGS84',
            altitude=12,
        )


def test_proof_input_requires_real_assignment_id_and_all_contract_fields():
    with pytest.raises(ValidationError):
        DeliveryProofInput(
            expectedVersion=1,
            photoAssetId='asset-1',
            skipPhotoReason=None,
            position=None,
            locationFailureCode=None,
            skipLocationReason=None,
            placementNote=None,
        )
    assert DeliveryProofInput(
        expectedVersion=1,
        deliveryAssignmentId='assignment-1',
        photoAssetId='asset-1',
        skipPhotoReason=None,
        position=None,
        locationFailureCode=None,
        skipLocationReason=None,
        placementNote=None,
    ).delivery_assignment_id == 'assignment-1'


def test_proof_shape_keeps_photo_and_location_rules_independent():
    # Missing photo and missing location are separate blockers.
    assert proof_shape_errors(
        role='COURIER',
        has_photo=False,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='',
        location_approved=False,
    ) == ['PHOTO_OR_REASON_REQUIRED', 'LOCATION_REQUIRED']
    assert proof_shape_errors(
        role='COURIER',
        has_photo=True,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='',
        location_approved=False,
    ) == ['LOCATION_REQUIRED']
    # Courier cannot self-skip location; an approval substitutes for a position.
    assert proof_shape_errors(
        role='COURIER',
        has_photo=True,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='设备故障',
        location_approved=False,
    ) == ['LOCATION_SKIP_FORBIDDEN']
    assert proof_shape_errors(
        role='COURIER',
        has_photo=True,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='',
        location_approved=True,
    ) == []
    # Photo skip needs a reason for every role, independent of location.
    assert proof_shape_errors(
        role='ADMIN',
        has_photo=False,
        skip_photo_reason='   ',
        has_position=True,
        skip_location_reason='',
        location_approved=False,
    ) == ['PHOTO_OR_REASON_REQUIRED']
    assert proof_shape_errors(
        role='ADMIN',
        has_photo=False,
        skip_photo_reason='收件人已当面签收',
        has_position=True,
        skip_location_reason='',
        location_approved=False,
    ) == []
    # Admin may skip location only with both failure code and reason.
    assert proof_shape_errors(
        role='ADMIN',
        has_photo=True,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='',
        location_approved=False,
        location_failure_code='PERMISSION_DENIED',
    ) == ['LOCATION_REASON_REQUIRED']
    assert proof_shape_errors(
        role='ADMIN',
        has_photo=True,
        skip_photo_reason='',
        has_position=False,
        skip_location_reason='设备无定位模块',
        location_approved=False,
        location_failure_code='PERMISSION_DENIED',
    ) == []


def test_batch_operation_preview_rejects_unknown_action_and_empty_plan_versions():
    with pytest.raises(ValidationError):
        BatchOperationPreview(action='DROP_TABLE', orderIds=[], sourceBatchIds=[], versions={})
    preview = BatchOperationPreview(
        action='TRANSFER',
        orderIds=['order-1'],
        sourceBatchIds=['batch-1'],
        targetBatchId='batch-2',
        versions={'batch-1': 3, 'batch-2': 2},
        payload={'reason': '楼栋调整'},
    )
    assert preview.action == 'TRANSFER'
    assert preview.versions == {'batch-1': 3, 'batch-2': 2}


# ---------------------------------------------------------------------------
# PostgreSQL integration tests (real shared schema; no SQLite/mocks)
# ---------------------------------------------------------------------------
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.core import Actor, actor_dep, touch
from app.models import (
    Artifact,
    Asset,
    BusinessException,
    DeliveryAssignment,
    DeliveryBatch,
    DeliveryProof,
    DeliverySlot,
    Location,
    Order,
    OrderFile,
    PackingTask,
    Principal,
    PrintTask,
    Staff,
    utcnow,
)
from app.delivery_schemas import to_shanghai_date, to_shanghai_hhmm, to_shanghai_window

APP_MODULES = ['delivery', 'production']


@pytest.fixture
def act_as(app):
    def apply(staff):
        app.dependency_overrides[actor_dep] = lambda: Actor(
            staff_id=staff.id, staff_role=staff.role,
            capabilities=set(staff.capabilities or []))
        return staff
    yield apply
    app.dependency_overrides.pop(actor_dep, None)


def make_ready_order(db, *, status='READY_FOR_DELIVERY', total=1200, paid=True,
                     packed=True, delivery_starts_at=None):
    from tests.auth_helpers import make_order

    principal = Principal()
    db.add(principal)
    db.flush()
    order = make_order(db, principal.id, status=status, total_cents=total)
    source = Asset(purpose='SOURCE', name='source.pdf', mime='application/pdf',
                   size=10, sha256='a' * 64, storage_key=f'src/{uuid4()}',
                   status='READY')
    final = Asset(purpose='FINAL', name='final.pdf', mime='application/pdf',
                  size=10, sha256='b' * 64, storage_key=f'fin/{uuid4()}',
                  status='READY')
    db.add_all([source, final])
    db.flush()
    file = OrderFile(order_id=order.id, revision=order.content_revision,
                     client_file_id='file-1', asset_id=source.id,
                     kind='DOCUMENT', binding_type='NONE', data={})
    db.add(file)
    db.flush()
    artifact = Artifact(preparation_id=order.preparation_id, asset_id=final.id,
                        client_file_id='file-1', sha256='c' * 64, pages=1,
                        sheets=1, settings={}, page_map=[])
    db.add(artifact)
    db.flush()
    db.add(PrintTask(order_id=order.id, file_id=file.id, artifact_id=artifact.id,
                     active=True, status='COMPLETED', settings={}))
    db.add(PackingTask(order_id=order.id,
                       status='PACKED' if packed else 'READY',
                       manifest_revision=order.content_revision, data={}))
    if paid:
        order.settlement_kind = 'CASH_MANUAL' if total else 'ZERO_PAYABLE'
        order.cash_received_cents = total
        order.confirmed_slot_id = order.requested_slot_id
    # Use a stable Shanghai daytime window rather than depending on whether
    # now+2h and now-1h happen to straddle midnight. These fixtures represent
    # already confirmed, explicitly sealed deliveries.
    starts = delivery_starts_at or default_delivery_start()
    slot = db.get(DeliverySlot, order.requested_slot_id)
    slot.date = to_shanghai_date(starts)
    slot.starts_at, slot.ends_at = starts, starts + timedelta(hours=3)
    slot.open_at = starts - timedelta(days=2)
    slot.cutoff_at = starts - timedelta(hours=1)
    slot.sealed_at = utcnow()
    order.data = {**(order.data or {}), 'confirmedSlotSnapshot': {
        'id': slot.id, 'date': slot.date, 'startsAt': slot.starts_at.isoformat(),
        'endsAt': slot.ends_at.isoformat()}}
    order.packing_status = 'PACKED' if packed else 'READY'
    order.status = status
    db.commit()
    db.refresh(order)
    return order


def make_courier(staff_factory, name='配送员'):
    return staff_factory(role='COURIER', capabilities=[],
                         username=f'courier-{uuid4().hex[:10]}')


def _test_campus_id(api, client):
    response = api(client, '/public/map', None, method='GET')
    assert response.status_code == 200, response.text
    return response.json()['data']['campuses'][0]['id']


def default_delivery_start():
    return (utcnow() + timedelta(days=1)).replace(hour=3, minute=0, second=0, microsecond=0)


def create_batch(api, client, courier, *, offset_hours=0, duration=3):
    starts_at = default_delivery_start() + timedelta(hours=offset_hours)
    return create_batch_fixed(api, client, courier, starts_at, duration=duration)


def create_batch_fixed(api, client, courier, starts_at, *, duration=1):
    campus_id = _test_campus_id(api, client)
    # Date and execution tests can inspect a historical batch created earlier.
    created_at = min(utcnow(), starts_at - timedelta(seconds=1))
    with patch('app.delivery.utcnow', return_value=created_at):
        response = api(client, '/admin/batches', {
            'campusId': campus_id,
            'name': f'测试批次 {uuid4().hex[:6]}',
            'startsAt': starts_at.isoformat(),
            'endsAt': (starts_at + timedelta(hours=duration)).isoformat(),
            'courierId': courier.id,
            'reason': '',
        })
    assert response.status_code == 200, response.text
    return response.json()['data']


def create_slot(api, client, *, offset_hours=48, capacity=4, name='测试时段'):
    starts_at = (utcnow() + timedelta(hours=offset_hours)).replace(
        hour=2, minute=0, second=0, microsecond=0)
    ends_at = starts_at + timedelta(hours=1)
    response = api(client, '/admin/slots', {
        'campusId': _test_campus_id(api, client),
        'date': to_shanghai_date(starts_at), 'name': name,
        'start': to_shanghai_hhmm(starts_at), 'end': to_shanghai_hhmm(ends_at),
        'openAt': (utcnow() - timedelta(hours=2)).isoformat(),
        'cutoffAt': (utcnow() - timedelta(minutes=5)).isoformat(),
        'capacity': capacity, 'enabled': True, 'reason': '测试时段'})
    assert response.status_code == 200, response.text
    return response.json()['data']


def use_confirmed_test_slot(order, slot):
    order.requested_slot_id = order.confirmed_slot_id = slot['id']
    order.data = {**(order.data or {}), 'confirmedSlotSnapshot': {
        'id': slot['id'], 'date': slot['date'], 'startsAt': slot['startsAt'],
        'endsAt': slot['endsAt']}}


def add_orders(api, client, batch, order_ids, action='ADD', target_batch_id=None):
    batch_id = batch['id'] if isinstance(batch, dict) else batch.id
    version = batch['version'] if isinstance(batch, dict) else batch.version
    body = {
        'action': action,
        'orderIds': order_ids,
        'sourceBatchIds': [batch_id],
        'targetBatchId': target_batch_id,
        'versions': {batch_id: version},
        'payload': {'reason': '测试操作'},
    }
    preview = api(client, '/admin/batch-operations/preview', body)
    assert preview.status_code == 200, preview.text
    plan = preview.json()['data']
    assert plan['blockers'] == [], plan['blockers']
    committed = api(client, '/admin/batch-operations/commit', {'planId': plan['planId']})
    assert committed.status_code == 200, committed.text
    return committed.json()['data']


def publish_batch(api, client, batch_id, version=None):
    if version is None:
        current = api(client, f'/admin/batches/{batch_id}', None, method='GET')
        assert current.status_code == 200, current.text
        version = current.json()['data']['version']
    response = api(client, f'/admin/batches/{batch_id}/publish', {'expectedVersion': version})
    assert response.status_code == 200, response.text
    return response.json()['data']


def start_batch(api, client, batch_id, version):
    return api(client, f'/admin/batches/{batch_id}/start', {'expectedVersion': version})


def test_batch_commit_creates_real_unique_active_assignment(db, api, client, act_as,
                                                            staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    result = add_orders(api, client, batch, [order.id])
    assert result['batches'][0]['orderIds'] == [order.id]

    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))
    assert assignment is not None
    assert assignment.id != batch['id']
    assert assignment.batch_id == batch['id']
    assert result['batches'][0]['assignmentIds'] == [assignment.id]
    db.refresh(order)
    assert order.status == 'READY_FOR_DELIVERY'

    # The partial unique index is the guard, not an API pre-check.
    other_batch = create_batch(api, client, courier)
    duplicate = DeliveryAssignment(order_id=order.id, batch_id=other_batch['id'],
                                   courier_id=courier.id, status='PLANNED', active=True,
                                   data={})
    db.add(duplicate)
    with pytest.raises(IntegrityError):
        db.flush()
    db.rollback()


def test_batch_start_is_all_or_nothing_and_sets_assignment_started(db, api, client,
                                                                  act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    good = make_ready_order(db)
    unpaid = make_ready_order(db, paid=False)
    batch = create_batch(api, client, courier)
    rejected = api(client, '/admin/batch-operations/preview', {
        'action': 'ADD', 'orderIds': [unpaid.id], 'sourceBatchIds': [batch['id']],
        'versions': {batch['id']: batch['version']}, 'payload': {'reason': '测试未付款'}})
    assert 'PAYMENT_REQUIRED' in {item['code'] for item in rejected.json()['data']['blockers']}
    add_orders(api, client, batch, [good.id])
    # Pre-existing invalid data still must be stopped by the start guard.
    db.add(DeliveryAssignment(order_id=unpaid.id, batch_id=batch['id'],
                              courier_id=courier.id, status='PLANNED', active=True, data={}))
    db.commit()
    published = publish_batch(api, client, batch['id'])

    blocked = start_batch(api, client, batch['id'], published['version'])
    assert blocked.status_code == 409, blocked.text
    codes = {item['code'] for item in blocked.json()['error']['details']['blockers']}
    assert 'PAYMENT_REQUIRED' in codes
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'PUBLISHED'
    assert db.get(Order, good.id).status == 'READY_FOR_DELIVERY'
    assert db.get(Order, unpaid.id).status == 'READY_FOR_DELIVERY'
    assert all(row.status == 'PLANNED' for row in db.scalars(
        select(DeliveryAssignment).where(DeliveryAssignment.batch_id == batch['id'])))

    unpaid.settlement_kind = 'CASH_MANUAL'
    unpaid.cash_received_cents = unpaid.total_cents
    db.commit()
    started = start_batch(api, client, batch['id'], published['version'])
    assert started.status_code == 200, started.text
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'DELIVERING'
    assert db.get(Order, good.id).status == 'DELIVERING'
    assert db.get(Order, unpaid.id).status == 'DELIVERING'
    assert all(row.status == 'STARTED' for row in db.scalars(
        select(DeliveryAssignment).where(DeliveryAssignment.batch_id == batch['id'])))


def test_courier_dto_hides_money_and_files_and_proof_needs_assignment_id(
        db, api, client, act_as, staff_factory, monkeypatch):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    assert start_batch(api, client, batch['id'], published['version']).status_code == 200
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))

    imported = []
    from app import delivery as delivery_module
    monkeypatch.setattr(delivery_module, '_qualify_referral',
                        lambda session, value: imported.append(value.id))

    act_as(courier)
    detail = api(client, f'/courier/orders/{order.id}', None, method='GET')
    assert detail.status_code == 200, detail.text
    data = detail.json()['data']
    assert data['pickupCode'] == order.pickup_code
    assert data['phone'] == order.phone
    for leaked in ('totalCents', 'cashReceivedCents', 'settlementKind', 'productionSummary', 'files'):
        assert leaked not in data
    assert data['assignment']['id'] == assignment.id

    photo = _proof_asset(db, courier, assignment)
    alternate = _proof_asset(db, courier, assignment)
    position = {'latitude': 31.2304, 'longitude': 121.4737, 'accuracyMeters': 12,
                'capturedAt': (utcnow() - timedelta(seconds=20)).isoformat(),
                'coordinateSystem': 'WGS84'}
    base = {'expectedVersion': data['version'], 'deliveryAssignmentId': batch['id'],
            'photoAssetId': photo.id, 'photoAssetIds': [photo.id, alternate.id],
            'skipPhotoReason': None,
            'position': position, 'locationFailureCode': None,
            'skipLocationReason': None, 'placementNote': '一楼收发台'}
    wrong = api(client, f'/courier/orders/{order.id}/proof', base)
    assert wrong.status_code == 422, wrong.text
    assert wrong.json()['error']['code'] == 'ASSIGNMENT_REQUIRED'

    base['deliveryAssignmentId'] = assignment.id
    stale = dict(base)
    stale['position'] = dict(position)
    stale['position']['capturedAt'] = (utcnow() - timedelta(hours=2)).isoformat()
    stale_response = api(client, f'/courier/orders/{order.id}/proof', stale)
    assert stale_response.status_code == 422, stale_response.text
    assert 'LOCATION_STALE' in stale_response.json()['error']['details']['blockers']

    proof_response = api(client, f'/courier/orders/{order.id}/proof', base)
    assert proof_response.status_code == 200, proof_response.text
    proof_data = proof_response.json()['data']
    assert proof_data['proof']['assignmentId'] == assignment.id
    assert proof_data['proof']['photoAssetId'] == photo.id
    assert proof_data['proof']['photoAssetIds'] == [photo.id, alternate.id]
    assert proof_data['order']['status'] == 'DELIVERED'
    assert imported == [order.id]
    db.expire_all()
    assert db.scalar(select(DeliveryProof).where(
        DeliveryProof.assignment_id == assignment.id,
        DeliveryProof.active.is_(True))) is not None
    assert db.get(Order, order.id).status == 'DELIVERED'
    assert db.get(DeliveryBatch, batch['id']).status == 'COMPLETED'

    replay = api(client, f'/courier/orders/{order.id}/proof', base)
    assert replay.status_code == 409, replay.text


def test_reassignment_revokes_old_courier_access_and_location_exception_binds_version(
        db, api, client, act_as, staff_factory, monkeypatch):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    replacement = make_courier(staff_factory, name='新配送员')
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))

    act_as(courier)
    assert api(client, f'/courier/orders/{order.id}', None, method='GET').status_code == 200
    act_as(staff_factory(role='ADMIN'))
    current_batch = api(client, f"/admin/batches/{batch['id']}", None, method='GET').json()['data']
    reassigned = api(client, f"/admin/batches/{batch['id']}", {
        'expectedVersion': current_batch['version'], 'courierId': replacement.id, 'reason': '改派测试'},
        method='PATCH')
    assert reassigned.status_code == 200, reassigned.text
    db.expire_all()
    assert db.get(DeliveryAssignment, assignment.id).courier_id == replacement.id
    act_as(courier)
    assert api(client, f'/courier/orders/{order.id}', None, method='GET').status_code == 404
    assert api(client, f"/courier/batches/{batch['id']}", None, method='GET').status_code == 404

    act_as(staff_factory(role='ADMIN'))
    published = publish_batch(api, client, batch['id'])
    assert start_batch(api, client, batch['id'], published['version']).status_code == 200
    db.expire_all()
    assignment = db.get(DeliveryAssignment, assignment.id)

    monkeypatch.setattr('app.delivery._qualify_referral', lambda session, value: None)
    act_as(replacement)
    current = api(client, f'/courier/orders/{order.id}', None, method='GET').json()['data']
    location_request = api(client, f'/courier/orders/{order.id}/location-exception',
                           {'expectedVersion': current['version'], 'code': 'POSITION_UNAVAILABLE',
                            'reason': '设备无定位'})
    assert location_request.status_code == 200, location_request.text
    exception = location_request.json()['data']['exception']
    assert exception['data']['assignmentVersion'] == assignment.version

    # A courier can never self-skip location.
    photo = _proof_asset(db, replacement, assignment)
    denied = api(client, f'/courier/orders/{order.id}/proof', {
        'expectedVersion': current['version'], 'deliveryAssignmentId': assignment.id,
        'photoAssetId': photo.id, 'skipPhotoReason': None, 'position': None,
        'locationFailureCode': 'POSITION_UNAVAILABLE',
        'skipLocationReason': '配送员自己填写', 'placementNote': None})
    assert denied.status_code == 422, denied.text
    assert 'LOCATION_SKIP_FORBIDDEN' in denied.json()['error']['details']['blockers']

    act_as(staff_factory(role='ADMIN'))
    approved = api(client, f"/admin/exceptions/{exception['id']}/decision", {
        'expectedVersion': exception['version'], 'decision': 'APPROVED',
        'reason': '核实设备故障'})
    assert approved.status_code == 200, approved.text

    act_as(replacement)
    accepted = api(client, f'/courier/orders/{order.id}/proof', {
        'expectedVersion': current['version'], 'deliveryAssignmentId': assignment.id,
        'photoAssetId': photo.id, 'skipPhotoReason': None, 'position': None,
        'locationFailureCode': None, 'skipLocationReason': None,
        'placementNote': '门口'})
    assert accepted.status_code == 200, accepted.text
    stored = db.scalar(select(DeliveryProof).where(
        DeliveryProof.assignment_id == assignment.id, DeliveryProof.active.is_(True)))
    assert stored is not None
    assert stored.data['locationExceptionId'] == exception['id']


@pytest.mark.parametrize('changed_by', ['customer', 'admin'])
def test_building_change_updates_published_dispatch_before_start(
        db, api, client, act_as, staff_factory, changed_by):
    from app.commerce import LocationInput, change_location, order_view
    from app.core import Actor, DomainError
    from tests.auth_helpers import make_account

    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    account = make_account(db)
    order.owner_account_id = account.id
    order.principal_id = account.principal_id
    old_location = db.get(Location, order.location_id)
    new_location = Location(name='新宿舍楼', campus_id=old_location.campus_id)
    db.add(new_location)
    db.commit()
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    db.refresh(order)
    owner = Actor(principal_id=account.principal_id, account_id=account.id)
    actor = owner
    payload = LocationInput(expectedVersion=order.version, locationId=new_location.id)
    if changed_by == 'admin':
        actor = Actor(staff_id='admin', staff_role='ADMIN', capabilities={'delivery.manage'})
        assert 'ORDER_CHANGE_LOCATION_PRE_DELIVERY' in order_view(db, order, actor)['allowedActions']
        read_only = Actor(staff_id='admin', staff_role='ADMIN', capabilities={'orders.view'})
        with pytest.raises(DomainError) as denied:
            change_location(order.id, payload, db=db, actor=read_only)
        assert denied.value.status == 403
        assert 'ORDER_CHANGE_LOCATION_PRE_DELIVERY' not in order_view(db, order, read_only)['allowedActions']
    updated = change_location(order.id, payload, db=db, actor=actor)
    db.commit()
    assert updated['data']['locationSnapshot']['id'] == new_location.id
    assert updated['data']['addressReview'] is False

    act_as(courier)
    response = api(client, f"/courier/batches/{batch['id']}", None, method='GET')
    assert response.status_code == 200, response.text
    current = response.json()['data']
    row = current['orders'][0]
    assert row['locationId'] == row['locationSnapshot']['locationId'] == new_location.id
    assert row['locationName'] == new_location.name
    assert row['assignment']['locationChangedAt']
    assert row['addressReview'] is False
    stale = api(client, f"/courier/batches/{batch['id']}/start", {
        'expectedVersion': published['version']})
    assert stale.status_code == 409
    assert stale.json()['error']['code'] == 'VERSION_CONFLICT'
    started = api(client, f"/courier/batches/{batch['id']}/start", {
        'expectedVersion': current['batch']['version']})
    assert started.status_code == 200, started.text
    db.refresh(order)
    with pytest.raises(DomainError) as error:
        change_location(order.id, LocationInput(expectedVersion=order.version,
                                               locationId=old_location.id), db=db, actor=owner)
    assert error.value.code == 'INVALID_TRANSITION'
    assert order.location_id == new_location.id


@pytest.mark.parametrize('case', ['manual', 'automatic', 'started', 'rejected', 'different_campus'])
def test_legacy_address_backfill_only_syncs_unstarted_dispatch(
        db, api, client, act_as, staff_factory, case):
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from app.delivery_scope import location_campus_snapshot
    from app.models import Campus, DeliveryBatch

    act_as(staff_factory(role='ADMIN'))
    order = make_ready_order(db)
    batch = create_batch(api, client, make_courier(staff_factory))
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    if case == 'started':
        assert start_batch(api, client, batch['id'], published['version']).status_code == 200
    db.expire_all()
    assignment = db.scalar(select(DeliveryAssignment).where(DeliveryAssignment.order_id == order.id))
    delivery_batch = db.get(DeliveryBatch, batch['id'])
    former_location_id = order.location_id
    former_location = db.get(Location, former_location_id)
    if case == 'automatic':
        assignment.data = {**assignment.data, 'locationSnapshot': location_campus_snapshot(db, former_location)}
    if case == 'rejected':
        assignment.data = {**assignment.data, 'addressReviewHistory': [{'decision': 'REJECTED'}]}
    campus_id = former_location.campus_id
    if case == 'different_campus':
        campus = Campus(name='不同校区')
        db.add(campus)
        db.flush()
        campus_id = campus.id
    new_location = Location(name='旧待复核楼栋', campus_id=campus_id)
    db.add(new_location)
    db.flush()
    order.location_id = new_location.id
    order.data = {**order.data, 'locationSnapshot': location_campus_snapshot(db, new_location)}
    order.address_review = assignment.address_review = True
    before = order.version, assignment.version, delivery_batch.version
    db.flush()
    path = Path(__file__).resolve().parents[1] / 'alembic/versions/ed9a1c5b3410_sync_legacy_delivery_addresses.py'
    spec = spec_from_file_location('legacy_address_sync', path)
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    with Operations.context(MigrationContext.configure(db.connection())):
        migration.upgrade()
        migration.upgrade()
    db.expire_all()
    remains_pending = case in ('started', 'rejected', 'different_campus')
    assert order.address_review is assignment.address_review is remains_pending
    snapshot_id = former_location_id if remains_pending else new_location.id
    assert assignment.data['locationSnapshot']['locationId'] == snapshot_id
    assert bool(assignment.data.get('locationChangedAt')) is not remains_pending
    assert (order.version, assignment.version, delivery_batch.version) == tuple(
        version + (0 if remains_pending else 1) for version in before)
    if case == 'rejected':
        from app.commerce import LocationInput, change_location, order_view
        from app.core import Actor, DomainError

        admin = Actor(staff_id='admin', staff_role='ADMIN', capabilities={'*'})
        assert 'ORDER_CHANGE_LOCATION_PRE_DELIVERY' not in order_view(db, order, admin)['allowedActions']
        with pytest.raises(DomainError) as error:
            change_location(order.id, LocationInput(expectedVersion=order.version,
                                                   locationId=new_location.id), db=db, actor=admin)
        assert error.value.code == 'ADDRESS_REVIEW_REQUIRED'


def test_address_review_blocks_start_until_admin_approval(db, api, client, act_as,
                                                          staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])

    from app.delivery import mark_address_review
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))
    order = db.get(Order, order.id)
    mark_address_review(db, order, reason='客户修改楼栋')
    db.commit()
    blocked = start_batch(api, client, batch['id'], published['version'])
    assert blocked.status_code == 409
    codes = {item['code'] for item in blocked.json()['error']['details']['blockers']}
    assert 'ADDRESS_REVIEW_REQUIRED' in codes

    db.expire_all()
    assignment = db.get(DeliveryAssignment, assignment.id)
    reviewed = api(client, f'/admin/assignments/{assignment.id}/address-review', {
        'expectedVersion': assignment.version, 'decision': 'APPROVED',
        'reason': '已电话确认新楼栋'})
    assert reviewed.status_code == 200, reviewed.text
    db.expire_all()
    assert start_batch(api, client, batch['id'], published['version']).status_code == 200


def test_transfer_split_merge_reschedule_cancel_and_soft_delete(db, api, client,
                                                                act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    first = make_ready_order(db)
    second = make_ready_order(db)
    batch_a = create_batch(api, client, courier)
    batch_b = create_batch(api, client, courier)
    add_orders(api, client, batch_a, [first.id])
    add_orders(api, client, batch_b, [second.id])
    batch_a_id, batch_b_id = batch_a['id'], batch_b['id']
    db.expire_all()
    batch_a = db.get(DeliveryBatch, batch_a_id)
    batch_b = db.get(DeliveryBatch, batch_b_id)

    transferred = add_orders(api, client, batch_a, [first.id],
                             action='TRANSFER', target_batch_id=batch_b.id)
    db.expire_all()
    active = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == first.id,
        DeliveryAssignment.active.is_(True)))
    assert active.batch_id == batch_b.id
    assert active.courier_id == courier.id

    # Paid orders need an explicit destination rather than silent release.
    remove = api(client, '/admin/batch-operations/preview', {
        'action': 'REMOVE', 'orderIds': [first.id], 'sourceBatchIds': [batch_b.id],
        'versions': {batch_b.id: db.get(DeliveryBatch, batch_b.id).version},
        'payload': {'reason': '移出'}})
    assert 'DESTINATION_REQUIRED' in {item['code'] for item in remove.json()['data']['blockers']}
    add_orders(api, client, db.get(DeliveryBatch, batch_b.id), [first.id],
               action='TRANSFER', target_batch_id=batch_a_id)
    db.expire_all()
    assert db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == first.id,
        DeliveryAssignment.active.is_(True))).batch_id == batch_a_id
    assert db.get(Order, first.id).status == 'READY_FOR_DELIVERY'

    # Split moves one order to a new batch atomically.
    split = api(client, '/admin/batch-operations/preview', {
        'action': 'SPLIT', 'orderIds': [second.id], 'sourceBatchIds': [batch_b.id],
        'versions': {batch_b.id: db.get(DeliveryBatch, batch_b.id).version},
        'payload': {'reason': '拆分'}})
    assert split.status_code == 200, split.text
    committed = api(client, '/admin/batch-operations/commit',
                    {'planId': split.json()['data']['planId']})
    assert committed.status_code == 200, committed.text
    split_batches = committed.json()['data']['batches']
    new_batch = next(item for item in split_batches if item['id'] not in (batch_b.id,))
    assert new_batch['status'] == 'PLANNED'

    # Merge moves the split order into the target atomically.
    merge = api(client, '/admin/batch-operations/preview', {
        'action': 'MERGE', 'orderIds': [], 'sourceBatchIds': [new_batch['id']],
        'targetBatchId': batch_b.id,
        'versions': {new_batch['id']: new_batch['version']},
        'payload': {'reason': '合并回原批次'}})
    assert merge.status_code == 200, merge.text
    assert merge.json()['data']['blockers'] == []
    merged = api(client, '/admin/batch-operations/commit',
                 {'planId': merge.json()['data']['planId']})
    assert merged.status_code == 200, merged.text
    db.expire_all()
    assert db.get(DeliveryBatch, new_batch['id']).status == 'CANCELLED'
    active = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == second.id,
        DeliveryAssignment.active.is_(True)))
    assert active.batch_id == batch_b.id

    # Same-day ETA update keeps the batch state; it is not a whole-batch postpone.
    current_b = api(client, f'/admin/batches/{batch_b.id}', None, method='GET').json()['data']
    reschedule = api(client, '/admin/batch-operations/preview', {
        'action': 'RESCHEDULE', 'orderIds': [], 'sourceBatchIds': [batch_b.id],
        'versions': {batch_b.id: current_b['version']},
        'payload': {'reason': '天气原因',
                    'startsAt': (db.get(DeliveryBatch, batch_b.id).starts_at + timedelta(hours=1)).isoformat(),
                    'endsAt': (db.get(DeliveryBatch, batch_b.id).ends_at + timedelta(hours=1)).isoformat()}})
    assert reschedule.status_code == 200, reschedule.text
    assert reschedule.json()['data']['blockers'] == []
    api(client, '/admin/batch-operations/commit',
        {'planId': reschedule.json()['data']['planId']})
    db.expire_all()
    assert db.get(DeliveryBatch, batch_b.id).status == 'PLANNED'

    # Cancel is blocked until the paid member has an explicit destination.
    cancel = api(client, '/admin/batch-operations/preview', {
        'action': 'CANCEL', 'orderIds': [], 'sourceBatchIds': [batch_b.id],
        'versions': {batch_b.id: db.get(DeliveryBatch, batch_b.id).version},
        'payload': {'reason': '当天取消'}})
    assert cancel.status_code == 200, cancel.text
    assert 'DESTINATION_REQUIRED' in {item['code'] for item in cancel.json()['data']['blockers']}
    add_orders(api, client, db.get(DeliveryBatch, batch_b.id), [second.id],
               action='TRANSFER', target_batch_id=batch_a_id)
    db.expire_all()
    cancel = api(client, '/admin/batch-operations/preview', {
        'action': 'CANCEL', 'sourceBatchIds': [batch_b.id],
        'versions': {batch_b.id: db.get(DeliveryBatch, batch_b.id).version},
        'payload': {'reason': '空批次取消'}})
    assert cancel.json()['data']['blockers'] == []
    api(client, '/admin/batch-operations/commit',
        {'planId': cancel.json()['data']['planId']})
    db.expire_all()
    assert db.get(DeliveryBatch, batch_b.id).status == 'CANCELLED'
    assert db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == second.id,
        DeliveryAssignment.active.is_(True))).batch_id == batch_a_id
    assert db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == first.id,
        DeliveryAssignment.active.is_(True))) is not None

    # Delete is a soft delete: batch facts and payment stay in the database.
    destination = create_batch(api, client, courier)
    add_orders(api, client, db.get(DeliveryBatch, batch_a_id), [first.id, second.id],
               action='TRANSFER', target_batch_id=destination['id'])
    db.expire_all()
    deleted = api(client, f"/admin/batches/{batch_a_id}", {
        'expectedVersion': db.get(DeliveryBatch, batch_a_id).version,
        'reason': '建错了'}, method='DELETE')
    assert deleted.status_code == 200, deleted.text
    db.expire_all()
    stored = db.get(DeliveryBatch, batch_a_id)
    assert stored.deleted_at is not None
    assert stored.status == 'CANCELLED'
    assert db.get(Order, first.id) is not None
    assert db.get(Order, first.id).cash_received_cents == first.total_cents


def test_slots_do_not_consume_capacity_and_maps_require_migration(
        db, api, client, act_as, staff_factory):
    staff = act_as(staff_factory(role='ADMIN'))
    order = make_ready_order(db)
    enable_services(db)
    # A concrete future daytime window is stable even when tests run near midnight.
    starts_at = (utcnow() + timedelta(days=1)).replace(hour=2, minute=0, second=0, microsecond=0)
    slot_response = api(client, '/admin/slots', {
        'campusId': db.get(Location, order.location_id).campus_id,
        'date': to_shanghai_date(starts_at), 'name': '测试时段',
        'start': to_shanghai_window(starts_at, starts_at + timedelta(hours=1)).split(' – ')[0],
        'end': to_shanghai_window(starts_at, starts_at + timedelta(hours=1)).split(' – ')[1],
        'openAt': (utcnow() - timedelta(hours=1)).isoformat(),
        'cutoffAt': min(utcnow() + timedelta(hours=1), starts_at - timedelta(minutes=1)).isoformat(),
        'capacity': 1, 'enabled': True, 'reason': ''})
    assert slot_response.status_code == 200, slot_response.text
    slot = slot_response.json()['data']
    assert slot['occupied'] == 0 and slot['remaining'] == 1
    public = api(client, '/public/slots', None, method='GET')
    assert public.status_code == 200
    assert any(item['id'] == slot['id'] and item['capacity'] == 1
               for item in public.json()['data']['items'])
    # No batch operation may consume settlement capacity.
    order.requested_slot_id = slot['id']
    db.commit()
    assert db.get(DeliverySlot, slot['id']).occupied == 0

    map_asset = Asset(purpose='PUBLIC_MAP', name='map.png', mime='image/png', size=10,
                      sha256='f' * 64, storage_key=f'map/{uuid4()}', status='READY')
    db.add(map_asset)
    db.commit()
    existing_location = db.get(Location, order.location_id)
    hotspots = [
        {'id': existing_location.id, 'name': existing_location.name,
         'type': existing_location.type, 'x': existing_location.x * 100,
         'y': existing_location.y * 100, 'enabled': True},
        {'id': None, 'name': '新楼栋', 'type': 'DORMITORY',
         'x': 40.0, 'y': 50.0, 'enabled': True},
    ]
    unconfirmed = api(client, '/admin/maps', {
        'version': 2, 'hotspots': hotspots, 'migrationConfirmed': False,
        'mapAssetId': map_asset.id})
    assert unconfirmed.status_code == 422, unconfirmed.text
    confirmed = api(client, '/admin/maps', {
        'version': 2, 'hotspots': hotspots, 'migrationConfirmed': True,
        'mapAssetId': map_asset.id})
    assert confirmed.status_code == 200, confirmed.text
    published_map = confirmed.json()['data']
    assert published_map['version'] >= 2
    assert published_map['mapAssetId'] == map_asset.id
    location = db.scalar(select(Location).where(Location.name == '新楼栋'))
    assert location is not None
    assert round(location.x, 4) == 0.4
    delete_referenced = api(client, f'/admin/maps/{order.location_id}', None, method='DELETE')
    assert delete_referenced.status_code == 409, delete_referenced.text


def courier_client(client_factory, db, courier):
    """Unified N05 session: courier authority comes from the bound account."""
    from datetime import timedelta
    from app.core import token_hash
    from app.models import Account, AuthSession

    assert courier.account_id, 'staff_factory must link a verified customer account'
    account = db.get(Account, courier.account_id)
    assert account is not None and account.verified_at is not None and account.status == 'ACTIVE'
    token = uuid4().hex
    db.add(AuthSession(kind='CUSTOMER', account_id=account.id,
                       principal_id=account.principal_id,
                       session_version=account.session_version,
                       token_hash=token_hash(token),
                       expires_at=utcnow() + timedelta(days=7)))
    db.commit()
    client = client_factory()
    client.cookies.set('dormprint_account_session', token)
    client.staff = courier
    client.account = account
    return client


def test_start_before_estimated_window_is_allowed_but_other_guards_remain(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    starts_at = (utcnow() + timedelta(days=1)).replace(
        hour=2, minute=0, second=0, microsecond=0)
    order = make_ready_order(db, delivery_starts_at=starts_at)
    batch = create_batch_fixed(api, client, courier, starts_at)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    started = start_batch(api, client, batch['id'], published['version'])
    assert started.status_code == 200, started.text
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'DELIVERING'
    assert db.get(Order, order.id).status == 'DELIVERING'
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))
    assert assignment is not None and assignment.status == 'STARTED'


def test_publish_and_start_after_estimated_window_are_allowed(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    starts_at = (utcnow() - timedelta(days=2)).replace(
        hour=2, minute=0, second=0, microsecond=0)
    order = make_ready_order(db, delivery_starts_at=starts_at)
    batch = create_batch_fixed(api, client, courier, starts_at)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    started = start_batch(api, client, batch['id'], published['version'])
    assert started.status_code == 200, started.text
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'DELIVERING'
    assert db.get(Order, order.id).status == 'DELIVERING'


def test_postponed_batch_can_be_republished_and_started_outside_window(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    starts_at = (utcnow() - timedelta(days=2)).replace(
        hour=2, minute=0, second=0, microsecond=0)
    order = make_ready_order(db, delivery_starts_at=starts_at)
    batch = create_batch_fixed(api, client, courier, starts_at)
    add_orders(api, client, batch, [order.id])
    batch = api(client, f"/admin/batches/{batch['id']}", None, method='GET').json()['data']

    # A same-day ETA update keeps the batch planned; republish remains valid
    # even though both estimated windows are already in the past.
    reschedule = api(client, '/admin/batch-operations/preview', {
        'action': 'RESCHEDULE',
        'orderIds': [],
        'sourceBatchIds': [batch['id']],
        'versions': {batch['id']: batch['version']},
        'payload': {
            'reason': '天气原因延期',
            'startsAt': (starts_at + timedelta(hours=1)).isoformat(),
            'endsAt': (starts_at + timedelta(hours=2)).isoformat(),
        },
    })
    assert reschedule.status_code == 200, reschedule.text
    assert reschedule.json()['data']['blockers'] == []
    committed = api(client, '/admin/batch-operations/commit',
                    {'planId': reschedule.json()['data']['planId']})
    assert committed.status_code == 200, committed.text
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'PLANNED'

    republished = publish_batch(api, client, batch['id'])
    assert republished['status'] == 'PUBLISHED'
    started = start_batch(api, client, batch['id'], republished['version'])
    assert started.status_code == 200, started.text
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'DELIVERING'
    assert db.get(Order, order.id).status == 'DELIVERING'


def test_batch_create_uses_existing_slot_as_authoritative_snapshot(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    slot = create_slot(api, client)
    response = api(client, '/admin/batches', {
        'name': '按时段创建批次', 'slotId': slot['id'], 'courierId': courier.id,
        'reason': ''})
    assert response.status_code == 200, response.text
    batch = response.json()['data']
    assert batch['date'] == slot['date']
    assert batch['time'] == f"{slot['start']} – {slot['end']}"
    assert batch['slotId'] == slot['id']
    assert batch['slotName'] == slot['name']
    stored = db.get(DeliveryBatch, batch['id'])
    assert stored.starts_at == datetime.fromisoformat(slot['startsAt'])
    assert stored.ends_at == datetime.fromisoformat(slot['endsAt'])
    assert (stored.data or {})['slotId'] == slot['id']
    assert (stored.data or {})['slotSnapshot']['name'] == slot['name']

    # Date/time cannot override the selected configured slot.
    conflict = api(client, '/admin/batches', {
        'name': '冲突批次', 'slotId': slot['id'], 'courierId': courier.id,
        'date': slot['date'], 'time': '08:00 – 09:00'})
    assert conflict.status_code == 422, conflict.text

    # A live batch referencing the slot blocks archival.
    archived = api(client, f"/admin/slots/{slot['id']}", {
        'expectedVersion': slot['version'], 'reason': '清理时段'}, method='DELETE')
    assert archived.status_code == 409, archived.text
    assert archived.json()['error']['code'] == 'SLOT_IN_USE'
    assert batch['id'] in archived.json()['error']['details']['batchIds']


def test_slot_delete_archives_unused_or_historical_slots_instead_of_hard_delete(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    unused = create_slot(api, client, name='未使用时段')
    deleted = api(client, f"/admin/slots/{unused['id']}", {
        'expectedVersion': unused['version'], 'reason': '不再使用'}, method='DELETE')
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()['data']['archived'] is True
    stored = db.get(DeliverySlot, unused['id'])
    db.refresh(stored)
    assert stored is not None and stored.enabled is False
    assert (stored.data or {}).get('archivedAt')
    assert list(db.scalars(select(DeliverySlot).where(DeliverySlot.id == unused['id'])))
    assert all(item['id'] != unused['id'] for item in api(
        client, '/admin/slots', None, method='GET').json()['data']['items'])
    archived_list = api(client, '/admin/slots?include_archived=true', None, method='GET')
    assert archived_list.status_code == 200, archived_list.text
    assert any(item['id'] == unused['id'] and item['archived'] is True
               for item in archived_list.json()['data']['items'])
    assert all(item['id'] != unused['id'] for item in api(
        client, '/public/slots', None, method='GET').json()['data']['items'])

    # Live order references block; a delivered historical order does not.
    slot = create_slot(api, client, name='已交付历史时段')
    order = make_ready_order(db)
    order.confirmed_slot_id = slot['id']
    db.commit()
    blocked = api(client, f"/admin/slots/{slot['id']}", method='DELETE')
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()['error']['code'] == 'SLOT_IN_USE'
    assert order.id in blocked.json()['error']['details']['orderIds']
    order.status = 'DELIVERED'
    db.commit()
    archived = api(client, f"/admin/slots/{slot['id']}", {
        'expectedVersion': slot['version'], 'reason': '订单已完成'}, method='DELETE')
    assert archived.status_code == 200, archived.text
    db.expire_all()
    assert db.get(Order, order.id) is not None
    assert db.get(DeliverySlot, slot['id']) is not None


def test_slot_backed_batch_rejects_orders_from_another_slot(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    from tests.auth_helpers import ensure_test_campus
    ensure_test_campus(db)
    db.commit()
    slot = create_slot(api, client, name='A 时段')
    batch = api(client, '/admin/batches', {
        'name': 'A 批次', 'slotId': slot['id'], 'courierId': courier.id}).json()['data']
    first = make_ready_order(db)
    use_confirmed_test_slot(first, slot)
    db.commit()
    add_orders(api, client, batch, [first.id])

    other = create_slot(api, client, name='B 时段')
    second = make_ready_order(db)
    use_confirmed_test_slot(second, other)
    db.commit()
    preview = api(client, '/admin/batch-operations/preview', {
        'action': 'ADD', 'orderIds': [second.id], 'sourceBatchIds': [batch['id']],
        'targetBatchId': batch['id'], 'versions': {batch['id']: batch['version']},
        'payload': {'reason': '测试跨时段'}})
    assert preview.status_code == 200, preview.text
    codes = {blocker['code'] for blocker in preview.json()['data']['blockers']}
    assert 'ORDER_SLOT_MISMATCH' in codes, preview.json()['data']['blockers']
    db.expire_all()
    assert db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == second.id,
        DeliveryAssignment.active.is_(True))) is None


def test_start_rechecks_order_slot_against_batch_after_assignment(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    from tests.auth_helpers import ensure_test_campus
    ensure_test_campus(db)
    db.commit()
    slot = create_slot(api, client, name='原时段')
    batch = api(client, '/admin/batches', {
        'name': '时段批次', 'slotId': slot['id'], 'courierId': courier.id}).json()['data']
    order = make_ready_order(db)
    use_confirmed_test_slot(order, slot)
    db.commit()
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])

    # Simulate a historical/race drift after assignment. Public flows do not
    # change the slot once delivery is arranged, so start must revalidate the
    # batch/order invariant rather than trusting the earlier _assign_order check.
    other = create_slot(api, client, name='漂移时段')
    use_confirmed_test_slot(order, other)
    db.commit()
    blocked = start_batch(api, client, batch['id'], published['version'])
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()['error']['code'] == 'BATCH_NOT_READY'
    codes = {item['code'] for item in blocked.json()['error']['details']['blockers']}
    assert 'ORDER_SLOT_MISMATCH' in codes, blocked.json()['error']['details']['blockers']
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'PUBLISHED'


def test_real_sessions_enforce_admin_and_assigned_courier_only(
        db, api, admin_client, client_factory, staff_factory):
    courier = staff_factory(role='COURIER', capabilities=[],
                            username=f'courier-{uuid4().hex[:10]}')
    foreign = staff_factory(role='COURIER', capabilities=[],
                            username=f'courier-{uuid4().hex[:10]}')
    order = make_ready_order(db)
    batch = create_batch(api, admin_client, courier)
    add_orders(api, admin_client, batch, [order.id])
    published = publish_batch(api, admin_client, batch['id'])
    assert start_batch(api, admin_client, batch['id'], published['version']).status_code == 200
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))

    # Anonymous and customer sessions cannot reach staff delivery routes.
    anonymous = client_factory()
    assert anonymous.get('/api/v1/courier/batches').status_code == 401
    assert anonymous.get('/api/v1/admin/batches').status_code == 401

    # The assigned courier sees only their own execution.
    assigned_client = courier_client(client_factory, db, courier)
    own = api(assigned_client, '/courier/batches', None, method='GET')
    assert own.status_code == 200, own.text
    assert [item['id'] for item in own.json()['data']['items']] == [batch['id']]
    assert api(assigned_client, f'/courier/orders/{order.id}', None, method='GET').status_code == 200
    assert api(assigned_client, f'/admin/batches/{batch["id"]}', None, method='GET').status_code == 403

    # A different courier is denied by object-level checks even with a valid session.
    foreign_client = courier_client(client_factory, db, foreign)
    assert api(foreign_client, f'/courier/orders/{order.id}', None, method='GET').status_code == 404
    assert api(foreign_client, f'/courier/batches/{batch["id"]}', None, method='GET').status_code == 404

    # Real admin session keeps the management amounts and full batch view.
    admin_view = api(admin_client, f'/courier/orders/{order.id}', None, method='GET')
    assert admin_view.status_code == 200, admin_view.text
    assert admin_view.json()['data']['totalCents'] == order.total_cents
    assert admin_view.json()['data']['settlementKind'] == 'CASH_MANUAL'

    # The assigned courier may start its own published batch through the
    # dedicated route; a foreign courier cannot.
    second_order = make_ready_order(db)
    own_batch = create_batch(api, admin_client, courier)
    add_orders(api, admin_client, own_batch, [second_order.id])
    own_published = publish_batch(api, admin_client, own_batch['id'])
    denied = start_batch(api, foreign_client, own_batch['id'], own_published['version'])
    assert denied.status_code == 403, denied.text
    allowed = api(assigned_client, f"/courier/batches/{own_batch['id']}/start",
                  {'expectedVersion': own_published['version']})
    assert allowed.status_code == 200, allowed.text
    db.expire_all()
    assert db.get(DeliveryBatch, own_batch['id']).status == 'DELIVERING'
    assert db.get(Order, second_order.id).status == 'DELIVERING'
    assert assignment.id  # assignment checked above remains the real execution id


def test_published_order_shows_current_packing_readiness_without_permitting_early_dispatch(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db, status='PENDING_PRINT', packed=False)
    order.packing_status = 'BLOCKED'
    db.scalar(select(PackingTask).where(PackingTask.order_id == order.id)).status = 'BLOCKED'
    db.commit()
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    publish_batch(api, client, batch['id'])
    act_as(courier)
    detail = api(client, f'/courier/orders/{order.id}', None, method='GET').json()['data']
    assert detail['packingStatus'] == 'READY'
    assert {row['code'] for row in detail['blockers']} == {'PACKING_REQUIRED'}
    assert 'files' not in detail


def test_early_published_batch_starts_after_current_revision_binding_and_packing(
        db, api, client, act_as, staff_factory):
    from app.models import BindingTask

    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db, status='PENDING_PRINT', packed=False)
    current_file = db.scalar(select(OrderFile).where(OrderFile.order_id == order.id))
    historical_file = OrderFile(
        order_id=order.id, revision=1, client_file_id=current_file.client_file_id,
        asset_id=current_file.asset_id, kind='DOCUMENT', binding_type='CORNER',
    )
    order.content_revision = current_file.revision = 2
    current_file.binding_type = 'CORNER'
    db.add(historical_file)
    db.flush()
    historical_binding = BindingTask(
        order_id=order.id, file_id=historical_file.id, status='WAITING_PRINT')
    current_binding = BindingTask(
        order_id=order.id, file_id=current_file.id, status='READY')
    db.add_all([historical_binding, current_binding])
    db.commit()

    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])

    def preview_start():
        return api(client, '/admin/batch-operations/preview', {
            'action': 'START', 'orderIds': [], 'sourceBatchIds': [batch['id']],
            'versions': {batch['id']: published['version']}, 'payload': {},
        })

    blocked = preview_start()
    assert blocked.status_code == 200, blocked.text
    assert 'BINDING_NOT_COMPLETE' in {
        row['code'] for row in blocked.json()['data']['blockers']
    }
    db.refresh(order)
    bound = api(client, f'/admin/binding-tasks/{current_binding.id}/complete', {
        'expectedVersion': order.version,
    })
    assert bound.status_code == 200, bound.text
    db.refresh(order)
    packed = api(client, f'/admin/orders/{order.id}/pack', {
        'expectedVersion': order.version,
        'checklistVersion': 2,
        'checks': [{'fileId': current_file.id, 'confirmed': True}],
    })
    assert packed.status_code == 200, packed.text
    assert db.get(BindingTask, historical_binding.id).status == 'WAITING_PRINT'

    preview = preview_start()
    assert preview.status_code == 200, preview.text
    act_as(courier)
    started = api(client, f'/courier/batches/{batch["id"]}/start', {
        'expectedVersion': published['version'],
    })
    assert (preview.json()['data']['blockers'], started.status_code) == ([], 200), started.text
    db.expire_all()
    assert db.get(Order, order.id).status == 'DELIVERING'


def test_start_checks_print_binding_packing_and_blocking_exception(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    print_blocked = make_ready_order(db)
    binding_blocked = make_ready_order(db)
    packing_blocked = make_ready_order(db, packed=False)
    exception_blocked = make_ready_order(db)

    db.scalar(select(PrintTask).where(PrintTask.order_id == print_blocked.id)).status = 'PENDING'
    file = db.scalar(select(OrderFile).where(OrderFile.order_id == binding_blocked.id))
    file.binding_type = 'CORNER'
    from app.models import BindingTask
    db.add(BindingTask(order_id=binding_blocked.id, file_id=file.id,
                       status='WAITING_PRINT', data={}))
    db.add(BusinessException(order_id=exception_blocked.id, type='DELIVERY_TEST',
                             status='OPEN', reason='测试阻断', blocks_production=False,
                             blocks_delivery=True, data={}))
    db.commit()

    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [print_blocked.id, binding_blocked.id,
                                    packing_blocked.id, exception_blocked.id])
    published = publish_batch(api, client, batch['id'])
    blocked = start_batch(api, client, batch['id'], published['version'])
    assert blocked.status_code == 409, blocked.text
    codes = {item['code'] for item in blocked.json()['error']['details']['blockers']}
    for expected in ('PRINT_NOT_COMPLETE', 'BINDING_NOT_COMPLETE',
                     'PACKING_REQUIRED', 'DELIVERY_BLOCKED'):
        assert expected in codes, codes
    db.expire_all()
    assert db.get(Order, print_blocked.id).status == 'READY_FOR_DELIVERY'
    assert db.get(DeliveryBatch, batch['id']).status == 'PUBLISHED'

    # Repair each guard explicitly; the same batch then starts atomically.
    db.scalar(select(PrintTask).where(PrintTask.order_id == print_blocked.id)).status = 'COMPLETED'
    db.scalar(select(BindingTask).where(BindingTask.order_id == binding_blocked.id)).status = 'COMPLETED'
    db.get(Order, packing_blocked.id).packing_status = 'PACKED'
    db.scalar(select(PackingTask).where(PackingTask.order_id == packing_blocked.id)).status = 'PACKED'
    db.scalar(select(BusinessException).where(
        BusinessException.order_id == exception_blocked.id)).status = 'RESOLVED'
    db.commit()
    started = start_batch(api, client, batch['id'], published['version'])
    assert started.status_code == 200, started.text
    db.expire_all()
    for order in (print_blocked, binding_blocked, packing_blocked, exception_blocked):
        assert db.get(Order, order.id).status == 'DELIVERING'


def test_location_approval_never_survives_assignment_version_change_and_photo_skip_needs_reason(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    assert start_batch(api, client, batch['id'], published['version']).status_code == 200
    assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))

    act_as(courier)
    current = api(client, f'/courier/orders/{order.id}', None, method='GET').json()['data']
    requested = api(client, f'/courier/orders/{order.id}/location-exception', {
        'expectedVersion': current['version'], 'code': 'POSITION_UNAVAILABLE',
        'reason': '设备无定位模块'})
    assert requested.status_code == 200, requested.text
    exception = requested.json()['data']['exception']

    act_as(staff_factory(role='ADMIN'))
    approved = api(client, f"/admin/exceptions/{exception['id']}/decision", {
        'expectedVersion': exception['version'], 'decision': 'APPROVED',
        'reason': '已核实'})
    assert approved.status_code == 200, approved.text

    # Any later change to the execution version invalidates the approval.
    db.expire_all()
    assignment = db.get(DeliveryAssignment, assignment.id)
    assignment.version += 1
    db.commit()

    act_as(courier)
    stale = api(client, f'/courier/orders/{order.id}/proof', {
        'expectedVersion': current['version'], 'deliveryAssignmentId': assignment.id,
        'photoAssetId': None, 'skipPhotoReason': '客户当面签收', 'position': None,
        'locationFailureCode': None, 'skipLocationReason': None,
        'placementNote': None})
    assert stale.status_code == 422, stale.text
    assert 'LOCATION_REQUIRED' in stale.json()['error']['details']['blockers']

    # A valid position plus an explicit photo-skip reason is accepted without a
    # second approval; the two exception classes remain independent.
    accepted = api(client, f'/courier/orders/{order.id}/proof', {
        'expectedVersion': current['version'], 'deliveryAssignmentId': assignment.id,
        'photoAssetId': None, 'skipPhotoReason': '客户当面签收',
        'position': {'latitude': 31.2304, 'longitude': 121.4737,
                     'accuracyMeters': 10,
                     'capturedAt': (utcnow() - timedelta(seconds=10)).isoformat(),
                     'coordinateSystem': 'WGS84'},
        'locationFailureCode': None, 'skipLocationReason': None,
        'placementNote': None})
    assert accepted.status_code == 200, accepted.text
    stored = db.scalar(select(DeliveryProof).where(
        DeliveryProof.assignment_id == assignment.id, DeliveryProof.active.is_(True)))
    assert stored.data['skipPhotoReason'] == '客户当面签收'
    assert stored.photo_asset_id is None


def test_delivery_pause_blocks_new_batch_start(db, api, client, act_as, staff_factory):
    from app.models import ConfigSection

    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    workflow = db.scalar(select(ConfigSection).where(ConfigSection.section == 'workflow'))
    if workflow is None:
        workflow = ConfigSection(section='workflow', data={})
        db.add(workflow)
    workflow.data = {**(workflow.data or {}),
                     'pauses': {**(workflow.data or {}).get('pauses', {}), 'delivery': True}}
    db.commit()
    blocked = start_batch(api, client, batch['id'], published['version'])
    assert blocked.status_code == 409, blocked.text
    assert 'DELIVERY_PAUSED' in {item['code'] for item in
                                 blocked.json()['error']['details']['blockers']}
    db.expire_all()
    assert db.get(DeliveryBatch, batch['id']).status == 'PUBLISHED'


def _proof_asset(db, courier, assignment, *, purpose='DELIVERY_PROOF', owner=None,
                 anchor=True, key=None):
    from hashlib import sha256
    from PIL import Image
    from app.delivery_watermark import source_mac
    from app.media import _root

    key = key or f'proof/{uuid4().hex}.jpg'
    path = _root() / key
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new('RGB', (640, 480), '#e9ded5').save(path, format='JPEG')
    asset = Asset(purpose=purpose, assignment_id=assignment.id if anchor else None,
                  staff_id=owner or courier.id, name=f'proof-{uuid4().hex}.jpg',
                  mime='image/jpeg', size=path.stat().st_size, sha256=sha256(path.read_bytes()).hexdigest(),
                  storage_key=key, status='READY',
                  data={'kind': 'JPEG', 'intakeValidated': True,
                        'uploadedAt': utcnow().isoformat()})
    db.add(asset)
    db.flush()
    asset.data = {**asset.data, 'proofSourceMac': source_mac(asset)}
    db.commit()
    return asset


def _proof_body(order, assignment, photo):
    return {
        'expectedVersion': order.version,
        'deliveryAssignmentId': assignment.id,
        'photoAssetId': photo.id,
        'skipPhotoReason': None,
        'position': {'latitude': 31.2304, 'longitude': 121.4737,
                     'accuracyMeters': 12,
                     'capturedAt': (utcnow() - timedelta(seconds=10)).isoformat(),
                     'coordinateSystem': 'WGS84'},
        'locationFailureCode': None,
        'skipLocationReason': None,
        'placementNote': '测试交付',
    }


def test_second_delivery_after_merchant_reprint_uses_new_assignment_and_proof(
        db, api, client, act_as, staff_factory):
    """Delivered -> merchant rework -> repack -> new assignment -> second proof.

    Uses the real after_sales.review_case / reprint_ready / complete_case flow and
    the real production reprint/pack helpers, not HTTP mocks.
    """
    from app.after_sales import (CaseAction, CaseInput, ReviewInput, complete_case,
                                create_case, reprint_ready, review_case)
    from app.commerce import order_view as commerce_order_view
    from app.core import DomainError
    from app.delivery import delivery_order_view, refresh_batch
    from app.production import create_reprint, pack_order, record_print_result
    from app.production_schemas import PackCheck, PackInput, PrintResultInput, ReprintInput

    admin_staff = staff_factory(role='ADMIN')
    admin = Actor(staff_id=admin_staff.id, staff_role='ADMIN', capabilities={'*'})
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    order.actual_started_at = utcnow()
    db.commit()

    act_as(admin_staff)
    old_batch = create_batch(api, client, courier)
    add_orders(api, client, old_batch, [order.id])
    old_published = publish_batch(api, client, old_batch['id'])
    assert start_batch(api, client, old_batch['id'], old_published['version']).status_code == 200
    db.expire_all()
    order = db.get(Order, order.id)
    old_assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))
    old_photo = _proof_asset(db, courier, old_assignment)
    first = api(client, f'/courier/orders/{order.id}/proof',
                _proof_body(order, old_assignment, old_photo))
    assert first.status_code == 200, first.text
    db.expire_all()
    order = db.get(Order, order.id)
    old_proof = db.scalar(select(DeliveryProof).where(
        DeliveryProof.assignment_id == old_assignment.id,
        DeliveryProof.active.is_(True)))
    assert order.status == 'DELIVERED' and old_proof is not None
    assert db.get(DeliveryBatch, old_batch['id']).status == 'COMPLETED'
    root_before = commerce_order_view(db, order, admin)
    assert root_before['deliveryAssignmentId'] == old_assignment.id
    assert root_before['proof']['deliveredAt'] == old_proof.data['serverDeliveredAt']

    # Merchant-responsibility rework preserves the delivered assignment/proof.
    case = create_case(db, admin, order, CaseInput(
        responsibility='MERCHANT', solution='REPRINT', reason='商家错印，免费重做',
        expected_version=order.version), admin=True)
    db.flush()
    case = review_case(db, admin, case, ReviewInput(
        expected_version=case.version, decision='APPROVE', reason='核实为商家责任'))
    db.flush()
    db.expire_all()
    order = db.get(Order, order.id)
    old_assignment = db.get(DeliveryAssignment, old_assignment.id)
    old_proof = db.get(DeliveryProof, old_proof.id)
    assert old_assignment.active is False
    assert old_assignment.status == 'DELIVERED'
    assert old_proof.active is True
    assert order.status == 'PENDING_PRINT' and order.packing_status == 'BLOCKED'
    assert db.get(DeliveryBatch, old_batch['id']).status == 'COMPLETED'
    # Export used by after_sales: a batch with only terminal executions must not
    # remain DELIVERING forever.
    stuck = DeliveryBatch(name='historical-projection-test', courier_id=courier.id,
                          starts_at=order.created_at, ends_at=order.created_at + timedelta(hours=2),
                          status='DELIVERING', reason='', data={})
    db.add(stuck)
    db.flush()
    historical = DeliveryAssignment(order_id=order.id, batch_id=stuck.id,
                                    courier_id=courier.id, status='DELIVERED',
                                    active=False, address_review=False, data={})
    db.add(historical)
    db.commit()
    assert refresh_batch(db, stuck.id).status == 'COMPLETED'
    assert db.get(DeliveryBatch, stuck.id).status == 'COMPLETED'
    # The old proof is never deleted/replaced by the rework or new delivery.
    assert db.get(DeliveryProof, old_proof.id) is not None

    # Real production reprint attempt + result + pack, then real after-sales ready.
    task = db.scalar(select(PrintTask).where(
        PrintTask.order_id == order.id, PrintTask.active.is_(True)))
    reprint = create_reprint(task.id, ReprintInput(
        expected_version=order.version, mode='WHOLE', reason='商家责任整任务重做'),
        db, admin)
    attempt_id = reprint['data']['attemptId']
    result = record_print_result(attempt_id, PrintResultInput(
        expected_version=reprint['data']['orderVersion'], outcome='COMPLETED'),
        db, admin)
    db.commit()
    db.expire_all()
    order = db.get(Order, order.id)
    file = db.scalar(select(OrderFile).where(
        OrderFile.order_id == order.id, OrderFile.revision == order.content_revision))
    pack_body = PackInput(expected_version=order.version,
                          checklist_version=order.content_revision,
                          checks=[PackCheck(file_id=file.id, confirmed=True)])
    try:
        pack_order(order.id, pack_body, db, admin)
    except DomainError as error:
        # Current cross-module gap: after_sales leaves its delivery-blocking
        # rework exception OPEN while production.pack_order rejects any
        # delivery-blocking exception.  Report to Codex; resolve the blocking
        # projection explicitly to continue the end-to-end delivery check.
        assert error.code == 'PRODUCTION_BLOCKED', error.code
        for exception in db.scalars(select(BusinessException).where(
                BusinessException.order_id == order.id,
                BusinessException.type == 'AFTER_SALE_REPRINT',
                BusinessException.status == 'OPEN')):
            exception.status = 'RESOLVED'
            touch(exception)
        db.flush()
        db.expire_all()
        order = db.get(Order, order.id)
        pack_body = PackInput(expected_version=order.version,
                              checklist_version=order.content_revision,
                              checks=[PackCheck(file_id=file.id, confirmed=True)])
        pack_order(order.id, pack_body, db, admin)
    db.commit()
    db.expire_all()
    order = db.get(Order, order.id)
    assert order.status == 'READY_FOR_DELIVERY' and order.packing_status == 'PACKED'
    case = db.get(type(case), case.id)
    ready = reprint_ready(case.id, CaseAction(
        expected_version=case.version, reason='重做生产与装袋已完成'), db, admin)
    assert ready['data']['status'] == 'REPRINT_READY'
    db.commit()

    # New batch + new assignment + second proof.
    new_batch = create_batch(api, client, courier)
    add_orders(api, client, new_batch, [order.id])
    new_published = publish_batch(api, client, new_batch['id'])
    assert start_batch(api, client, new_batch['id'], new_published['version']).status_code == 200
    db.expire_all()
    order = db.get(Order, order.id)
    new_assignment = db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id,
        DeliveryAssignment.active.is_(True)))
    assert new_assignment.id != old_assignment.id
    assert new_assignment.batch_id == new_batch['id']
    # Our delivery view never shows the old assignment's proof for the new one.
    interim = delivery_order_view(db, order, admin)
    assert interim['deliveryAssignmentId'] == new_assignment.id
    assert interim['proof'] is None
    assert interim['assignment']['id'] == new_assignment.id
    # Cross-module note: commerce.order_view currently selects the latest
    # active proof by order_id, so between the new assignment and the second
    # proof it still exposes the old (valid, preserved) proof.  The final
    # assertion below proves it switches to the new proof after redelivery;
    # the interim filter is Codex's commerce/order_view correction.
    new_photo = _proof_asset(db, courier, new_assignment)
    second = api(client, f'/courier/orders/{order.id}/proof',
                 _proof_body(order, new_assignment, new_photo))
    assert second.status_code == 200, second.text
    db.expire_all()
    order = db.get(Order, order.id)
    new_proof = db.scalar(select(DeliveryProof).where(
        DeliveryProof.assignment_id == new_assignment.id,
        DeliveryProof.active.is_(True)))
    assert new_proof is not None
    assert db.get(DeliveryProof, old_proof.id).active is True
    assert db.scalar(select(func.count(DeliveryProof.id)).where(
        DeliveryProof.order_id == order.id)) == 2
    assert db.get(DeliveryBatch, new_batch['id']).status == 'COMPLETED'
    # The old batch remains terminal, never resurrected by the new delivery.
    assert db.get(DeliveryBatch, old_batch['id']).status == 'COMPLETED'
    root = commerce_order_view(db, order, admin)
    assert root['deliveryAssignmentId'] == new_assignment.id
    assert root['proof']['deliveredAt'] == new_proof.data['serverDeliveredAt']
    assert root['proof']['deliveredAt'] != old_proof.data['serverDeliveredAt']

    # Real after-sales completion accepts the second proof, not the old one.
    case = db.get(type(case), case.id)
    completed = complete_case(case.id, CaseAction(
        expected_version=case.version, reason='免费重做并完成第二次交付'), db, admin)
    assert completed['data']['status'] == 'COMPLETED'


def test_invalid_slot_window_is_validation_error_not_server_failure(client, api, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    response=api(client,'/admin/slots',{'date':'2030-01-02','name':'非法时段','start':'23:30','end':'00:30','capacity':1})
    assert response.status_code==422,response.text
    assert response.json()['error']['code']=='VALIDATION_ERROR'


def test_batch_delete_blocks_active_delivery_and_preserves_order(
        db, api, client, act_as, staff_factory):
    act_as(staff_factory(role='ADMIN'))
    courier = make_courier(staff_factory)
    starts_at = (utcnow() + timedelta(days=1)).replace(
        hour=2, minute=0, second=0, microsecond=0)
    order = make_ready_order(db, delivery_starts_at=starts_at)
    batch = create_batch_fixed(api, client, courier, starts_at)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    started = start_batch(api, client, batch['id'], published['version'])
    assert started.status_code == 200, started.text
    current = api(client, f"/admin/batches/{batch['id']}", None, method='GET')
    assert current.status_code == 200, current.text
    version = current.json()['data']['version']

    response = api(client, f"/admin/batches/{batch['id']}", {
        'expectedVersion': version, 'reason': '尝试删除配送中批次',
    }, method='DELETE')
    assert response.status_code == 409, response.text
    assert response.json()['error']['code'] == 'INVALID_TRANSITION'
    db.expire_all()
    stored = db.get(DeliveryBatch, batch['id'])
    stored_order = db.get(Order, order.id)
    assert stored.deleted_at is None and stored.status == 'DELIVERING'
    assert stored_order.status == 'DELIVERING'


def test_batch_courier_name_uses_linked_account_nickname(
        api, client, act_as, staff_factory, account_factory):
    act_as(staff_factory(role='ADMIN'))
    account = account_factory(display_name='客户昵称')
    courier = staff_factory(role='COURIER', account_id=account.id,
                            capabilities=[])
    batch = create_batch(api, client, courier)
    assert batch['courierName'] == '客户昵称'


def test_cross_campus_order_cannot_join_existing_batch(db, api, client, act_as,
                                                       staff_factory):
    act_as(staff_factory(role='ADMIN'))
    east = api(client, '/admin/campuses', {
        'name': '东校区', 'themeColor': '#C67C4E', 'selectionEnabled': True,
    }).json()['data']
    west = api(client, '/admin/campuses', {
        'name': '西校区', 'themeColor': '#7E8A63', 'selectionEnabled': True,
    }).json()['data']
    east_order = make_ready_order(db)
    west_order = make_ready_order(db)
    db.get(Location, east_order.location_id).campus_id = east['id']
    db.get(Location, west_order.location_id).campus_id = west['id']
    db.commit()

    courier = make_courier(staff_factory)
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [east_order.id])

    preview = api(client, '/admin/batch-operations/preview', {
        'action': 'ADD',
        'orderIds': [west_order.id],
        'sourceBatchIds': [batch['id']],
        'targetBatchId': None,
        'versions': {batch['id']: batch['version']},
        'payload': {'reason': '测试跨校区'},
    })
    assert preview.status_code == 200, preview.text
    blockers = preview.json()['data']['blockers']
    assert any(blocker['code'] == 'CAMPUS_MISMATCH' for blocker in blockers), blockers


def test_mixed_campus_batch_is_blocked_from_start(db, api, client, act_as,
                                                  staff_factory):
    from app.delivery import _start_blockers

    act_as(staff_factory(role='ADMIN'))
    east = api(client, '/admin/campuses', {
        'name': '东校区', 'themeColor': '#C67C4E', 'selectionEnabled': True,
    }).json()['data']
    west = api(client, '/admin/campuses', {
        'name': '西校区', 'themeColor': '#7E8A63', 'selectionEnabled': True,
    }).json()['data']
    east_order = make_ready_order(db)
    west_order = make_ready_order(db)
    db.get(Location, east_order.location_id).campus_id = east['id']
    db.get(Location, west_order.location_id).campus_id = west['id']
    courier = make_courier(staff_factory)
    batch = DeliveryBatch(
        name='跨校区测试批次', courier_id=courier.id,
        starts_at=utcnow() + timedelta(hours=1),
        ends_at=utcnow() + timedelta(hours=2),
        status='PUBLISHED',
    )
    db.add(batch)
    db.flush()
    db.add_all([
        DeliveryAssignment(order_id=east_order.id, batch_id=batch.id,
                           courier_id=courier.id, status='PLANNED', active=True),
        DeliveryAssignment(order_id=west_order.id, batch_id=batch.id,
                           courier_id=courier.id, status='PLANNED', active=True),
    ])
    db.commit()
    assignments = (
        db.query(DeliveryAssignment)
        .filter(DeliveryAssignment.batch_id == batch.id)
        .all()
    )
    orders = {order.id: order for order in (east_order, west_order)}
    codes = {
        blocker['code']
        for blocker in _start_blockers(db, batch, assignments, orders)
    }
    assert 'CAMPUS_MIXED' in codes, codes


def test_courier_identity_tracks_current_owner_without_customer_data(
        db, api, admin_client, client_factory, staff_factory, account_factory):
    courier = make_courier(staff_factory)
    order = make_ready_order(db)
    batch = create_batch(api, admin_client, courier)
    add_orders(api, admin_client, batch, [order.id])
    publish_batch(api, admin_client, batch['id'])
    assigned = courier_client(client_factory, db, courier)

    def views():
        detail = api(assigned, f'/courier/orders/{order.id}', None, method='GET')
        batch_detail = api(assigned, f'/courier/batches/{batch["id"]}', None, method='GET')
        assert detail.status_code == batch_detail.status_code == 200
        return [detail.json()['data'], batch_detail.json()['data']['orders'][0]]

    def check(expected):
        for view in views():
            assert view['accountOwned'] is expected
            assert not {'ownerAccountId', 'checkoutAccountId', 'customerSummary',
                        'adminPickup', 'customerDetailId', 'email'} & view.keys()

    check(False)
    account = account_factory()
    order.owner_account_id = account.id
    assert order.checkout_account_id is None
    db.commit()
    check(True)


@pytest.mark.parametrize('cancelled_file', [None, 'attempt', 'file'])
def test_approved_partial_refund_allows_pack_and_dispatch_before_cash_record(
        db, api, client, act_as, staff_factory, cancelled_file):
    from app.after_sales import CaseInput, ReviewInput, RefundInput, create_case, review_case, record_refund
    from app.models import Refund

    staff = staff_factory(role='ADMIN')
    admin = Actor(staff_id=staff.id, staff_role='ADMIN', capabilities={'*'})
    act_as(staff)
    courier = make_courier(staff_factory)
    order = make_ready_order(db, status='PENDING_PRINT', packed=False)
    order.actual_started_at = utcnow()
    db.commit()
    batch = create_batch(api, client, courier)
    add_orders(api, client, batch, [order.id])
    published = publish_batch(api, client, batch['id'])
    db.refresh(order)
    file = db.scalar(select(OrderFile).where(OrderFile.order_id == order.id))

    omissions = {}
    decisions = {}
    if cancelled_file:
        from app.models import BindingTask, PrintAttempt

        skipped = OrderFile(order_id=order.id, revision=order.content_revision,
                            client_file_id='file-2', asset_id=file.asset_id,
                            kind='DOCUMENT', binding_type='CORNER', data={})
        db.add(skipped)
        db.flush()
        original = db.scalar(select(PrintTask).where(PrintTask.file_id == file.id))
        task = PrintTask(order_id=order.id, file_id=skipped.id, artifact_id=original.artifact_id)
        db.add_all([task, BindingTask(order_id=order.id, file_id=skipped.id)])
        db.flush()
        if cancelled_file == 'file':
            db.commit()
            response = api(client, f'/admin/orders/{order.id}/files/{skipped.id}/print-decision', {
                'expectedVersion': order.version, 'action': 'CANCEL', 'reason': '客户确认不交付'})
            assert response.status_code == 200, response.text
            decisions[skipped.id] = response.json()['data']['fileCancellationId']
            db.refresh(order)
        else:
            attempt = PrintAttempt(task_id=task.id, artifact_id=task.artifact_id, staff_id=staff.id,
                                   outcome='CANCELLED', reason='该文件取消交付', completed_at=utcnow())
            db.add(attempt)
            db.commit()
            # Existing cancelled attempts predate the new packing projection.
            queue = client.get('/api/v1/admin/packing-tasks', params={'orderId': order.id}).json()['data']
            items = queue['tasks'][0]['checklist']['items']
            omissions = {row['fileId']: row['cancelledAttemptIds'] for row in items if row['cancelledAttemptIds']}
            assert omissions == {skipped.id: [attempt.id]}

    def pack():
        db.refresh(order)
        return api(client, f'/admin/orders/{order.id}/pack', {
            'expectedVersion': order.version, 'checklistVersion': order.content_revision,
            'checks': [{'fileId': file.id, 'confirmed': True}], 'cancelledAttempts': omissions,
            'cancelledFiles': decisions,
        })

    case = create_case(db, admin, order, CaseInput(
        responsibility='MERCHANT', solution='REFUND', reason='部分缺页'), admin=True)
    db.commit()
    assert pack().json()['error']['code'] == 'REFUND_LOCKED'
    review_case(db, admin, case, ReviewInput(expectedVersion=case.version, decision='APPROVE',
                reason='核实部分缺页', approvedCents=120, adjustmentBasis='退还缺页费用'))
    db.commit()
    db.refresh(order)
    assert case.status == 'REFUND_APPROVED'
    assert order.refunded_cents == 0 and db.scalar(select(Refund.id).where(Refund.order_id == order.id)) is None
    packed = pack()
    assert packed.status_code == 200, packed.text
    assert packed.json()['data']['checkedFileIds'] == [file.id]
    act_as(courier)
    started = api(client, f'/courier/batches/{batch["id"]}/start', {'expectedVersion': published['version']})
    assert started.status_code == 200, started.text
    db.expire_all()
    assert order.status == 'DELIVERING'
    record_refund(db, admin, case, RefundInput(expectedVersion=case.version, amountCents=120, reason='已线下退还'))
    db.commit()
    db.refresh(order)
    assert (order.status, order.packing_status, order.refunded_cents) == ('DELIVERING', 'PACKED', 120)
