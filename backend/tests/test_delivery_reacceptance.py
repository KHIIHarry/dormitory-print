"""Independent acceptance regressions for the settlement/delivery handoff."""
from datetime import timedelta
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import func, select

from app.core import Actor, DomainError
from app.models import (BusinessException, DeliveryAssignment, DeliveryBatch,
                        DeliveryChange, DeliverySlot, Order, Payment, Receipt, utcnow)
from test_delivery_batch_audit import another_order, preview
from test_delivery_closed_loop import (APP_MODULES, admin_client_actor, configured_slot,
                                      make_world, settle, submit)
from test_mail import seed_mail_config, settings_allow_local, smtp_server


def paid_order(db, admin_client):
    world = make_world(db)
    order = submit(db, world)
    actor = admin_client_actor(admin_client.staff)
    settle(db, order, actor)
    return world, order, actor


def assignment_for(db, order):
    return db.scalar(select(DeliveryAssignment).where(
        DeliveryAssignment.order_id == order.id, DeliveryAssignment.active.is_(True)))


def test_rejected_proposal_does_not_erase_previously_applied_eta(db, admin_client):
    from app.delivery_plan import (arrangement_for_order, propose_reschedule,
                                   record_change, reject_reschedule)
    world, order, actor = paid_order(db, admin_client)
    effective = {**order.data['confirmedSlotSnapshot'],
                 'startsAt': (world.slot.starts_at + timedelta(minutes=20)).isoformat()}
    record_change(db, order, kind='ETA_UPDATED', original=order.data['confirmedSlotSnapshot'],
                  proposed=effective, reason='原配送延误', actor_id=actor.id)
    target = configured_slot(db, offset_hours=40)
    propose_reschedule(db, actor, order, target, '建议调整')
    reject_reschedule(db, Actor(principal_id=order.principal_id), order, '不同意')
    db.flush()
    current = arrangement_for_order(db, order)
    assert current['effective']['startsAt'] == effective['startsAt']
    assert current['status'] == 'NEEDS_COORDINATION'


def test_replacing_proposal_does_not_resurrect_older_pending_suggestion(db, admin_client):
    from app.delivery_plan import (arrangement_for_order, propose_reschedule,
                                   reject_reschedule)
    _, order, actor = paid_order(db, admin_client)
    first = configured_slot(db, offset_hours=40)
    second = configured_slot(db, offset_hours=50)
    original = propose_reschedule(db, actor, order, first, '第一个方案')
    propose_reschedule(db, actor, order, second, '替代方案')
    reject_reschedule(db, Actor(principal_id=order.principal_id), order, '不同意')
    db.flush()
    assert original.status == 'SUPERSEDED'
    assert arrangement_for_order(db, order)['pendingProposal'] is None


@pytest.mark.parametrize('stage', ['DELIVERING', 'DELIVERED', 'CANCELLED'])
def test_acceptance_cannot_cancel_a_started_or_terminal_delivery(db, admin_client, stage):
    from app.delivery_plan import confirm_reschedule, propose_reschedule
    world, order, actor = paid_order(db, admin_client)
    target = configured_slot(db, offset_hours=40)
    propose_reschedule(db, actor, order, target, '配送调整')
    original_assignment = assignment_for(db, order)
    original_assignment.status = 'STARTED' if stage == 'DELIVERING' else stage
    order.status = stage
    with pytest.raises(DomainError):
        confirm_reschedule(db, Actor(principal_id=order.principal_id), order, target.id)
    assert original_assignment.active
    assert order.confirmed_slot_id == world.slot.id


def test_target_assignment_inherits_the_already_assigned_courier(db, admin_client, staff_factory):
    from app.delivery_plan import (confirm_reschedule, propose_reschedule,
                                   group_for_slot_campus, regular_batch_for_group)
    world, order, actor = paid_order(db, admin_client)
    target = configured_slot(db, offset_hours=40)
    group = group_for_slot_campus(db, target, world.campus)
    target_batch = regular_batch_for_group(db, group, target, world.campus)
    courier = staff_factory(role='COURIER')
    target_batch.courier_id = courier.id
    propose_reschedule(db, actor, order, target, '配送调整')
    confirm_reschedule(db, Actor(principal_id=order.principal_id), order, target.id)
    assert assignment_for(db, order).courier_id == courier.id


def test_confirmation_is_a_separate_event_and_preserves_original_payment_window(db, admin_client):
    from app.delivery_plan import confirm_reschedule, propose_reschedule
    _, order, actor = paid_order(db, admin_client)
    initial = dict(order.data['confirmedSlotSnapshot'])
    target = configured_slot(db, offset_hours=40)
    proposal = propose_reschedule(db, actor, order, target, '配送调整')
    confirm_reschedule(db, Actor(principal_id=order.principal_id), order, target.id)
    applied = db.scalar(select(DeliveryChange).where(
        DeliveryChange.order_id == order.id,
        DeliveryChange.kind == 'RESCHEDULE_CONFIRMED'))
    assert applied is not None and applied.id != proposal.id
    assert order.data['settlementSlotSnapshot'] == initial


def test_unopened_target_cannot_receive_a_paid_reschedule(db, admin_client):
    from app.delivery_plan import propose_reschedule
    _, order, actor = paid_order(db, admin_client)
    target = configured_slot(db, offset_hours=40, open_offset=1, cutoff_offset=2)
    with pytest.raises(DomainError) as error:
        propose_reschedule(db, actor, order, target, '尚未开放')
    assert error.value.code == 'SLOT_NOT_OPEN'


def test_auto_batch_rejects_an_assignment_to_another_batch(db, admin_client):
    from app.delivery_plan import add_to_auto_batch
    world, order, actor = paid_order(db, admin_client)
    assignment = assignment_for(db, order)
    other = DeliveryBatch(name='其他手工批次', status='PLANNED',
                          starts_at=world.slot.starts_at, ends_at=world.slot.ends_at)
    db.add(other)
    db.flush()
    assignment.batch_id = other.id
    db.flush()
    with pytest.raises(DomainError) as error:
        add_to_auto_batch(db, actor, order, world.slot, world.campus)
    assert error.value.code == 'BATCH_CONFLICT'


@pytest.mark.parametrize(('condition', 'expected'), [
    ('OPEN', None),
    ('FULL', 'SLOT_CAPACITY_REVIEW_REQUIRED'),
    ('SEALED', 'SLOT_SEALED'),
    ('ENDED', 'SLOT_WINDOW_ENDED'),
    ('AFTER_CUTOFF', 'SLOT_CUTOFF'),
])
def test_natural_cutoff_only_blocks_new_slot_admissions(
        db, admin_client, api, monkeypatch, condition, expected):
    import app.commerce as commerce
    import app.delivery as delivery

    world = make_world(db)
    order = submit(db, world)
    now = world.slot.cutoff_at + timedelta(seconds=1)
    order.close_at = now + timedelta(minutes=20)
    if condition == 'FULL':
        world.slot.occupied = world.slot.capacity
    elif condition == 'SEALED':
        world.slot.sealed_at = now
    elif condition == 'ENDED':
        now = world.slot.ends_at + timedelta(seconds=1)
        order.close_at = now + timedelta(minutes=20)
    elif condition == 'AFTER_CUTOFF':
        order.created_at = world.slot.cutoff_at
    db.commit()
    monkeypatch.setattr(commerce, 'utcnow', lambda: now)
    monkeypatch.setattr(delivery, 'utcnow', lambda: now)
    slots = api(admin_client, '/public/slots', method='GET')
    assert slots.status_code == 200, slots.text
    assert world.slot.id not in {item['id'] for item in slots.json()['data']['items']}

    result = api(admin_client, f'/admin/orders/{order.id}/confirm-payment', {
        'expectedVersion': order.version, 'contentRevision': order.content_revision,
        'quoteId': order.quote_id, 'receivedCents': order.total_cents,
        'settlementKind': 'CASH_MANUAL'})
    db.expire_all()
    receipt = db.scalars(select(Receipt).where(Receipt.order_id == order.id)).one()
    if expected is None:
        assert result.status_code == 200, result.text
        assert order.status == 'PENDING_PRINT'
        assert order.confirmed_slot_id == world.slot.id and world.slot.occupied == 1
        assert assignment_for(db, order) is not None
        assert receipt.status == 'ALLOCATED'
    else:
        assert result.status_code == 409, result.text
        assert result.json()['error']['code'] == expected
        assert order.confirmed_slot_id is None and assignment_for(db, order) is None
        assert receipt.status == 'UNMATCHED'


def test_withdrawn_batch_accepts_pre_cutoff_order_using_the_same_receipt(
        db, admin_client, api, monkeypatch, staff_factory):
    import app.commerce as commerce

    world, first, _ = paid_order(db, admin_client)
    order = pending_copy(db, first, 'BEFORE-CUTOFF')
    original = assignment_for(db, first)
    batch = db.get(DeliveryBatch, original.batch_id)
    courier = staff_factory(role='COURIER')
    original.courier_id = batch.courier_id = courier.id
    batch.status = 'PUBLISHED'
    db.commit()
    now = world.slot.cutoff_at + timedelta(seconds=1)
    monkeypatch.setattr(commerce, 'utcnow', lambda: now)
    body = {'expectedVersion': order.version, 'contentRevision': order.content_revision,
            'quoteId': order.quote_id, 'receivedCents': order.total_cents,
            'settlementKind': 'CASH_MANUAL'}
    path = f'/admin/orders/{order.id}/confirm-payment'
    blocked = api(admin_client, path, body)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()['error']['code'] == 'BATCH_NOT_ACCEPTING'
    receipt_id = blocked.json()['error']['details']['receiptId']
    assert db.get(Receipt, receipt_id).status == 'UNMATCHED'
    assert assignment_for(db, order) is None

    withdrawn = api(admin_client, f'/admin/batches/{batch.id}/withdraw-publication', {
        'expectedVersion': batch.version, 'reason': '核对截单前实收'})
    assert withdrawn.status_code == 200, withdrawn.text
    body['receiptId'] = receipt_id
    settled = api(admin_client, path, body, key='settle-after-withdrawal')
    assert settled.status_code == 200, settled.text
    assert api(admin_client, path, body, key='settle-after-withdrawal').status_code == 200
    db.expire_all()
    assert order.status == 'PENDING_PRINT' and order.confirmed_slot_id == world.slot.id
    assert assignment_for(db, order).batch_id == batch.id
    assert world.slot.occupied == 2
    receipt = db.scalars(select(Receipt).where(Receipt.order_id == order.id)).one()
    assert receipt.status == 'ALLOCATED'
    assert not receipt.data.get('reviewRequired') and not receipt.data.get('refundRequired')
    assert db.scalars(select(Payment).where(Payment.order_id == order.id)).one().receipt_id == receipt_id


def test_repeated_failed_confirmation_does_not_record_the_same_cash_twice(db, admin_client, api):
    world = make_world(db)
    order = submit(db, world)
    world.slot.sealed_at = utcnow()
    db.commit()
    body = {'expectedVersion': order.version, 'contentRevision': order.content_revision,
            'quoteId': order.quote_id, 'receivedCents': order.total_cents,
            'settlementKind': 'CASH_MANUAL', 'note': '确已收款'}
    first = api(admin_client, f'/admin/orders/{order.id}/confirm-payment', body)
    assert first.status_code == 409, first.text
    repeated = api(admin_client, f'/admin/orders/{order.id}/confirm-payment', body)
    assert repeated.status_code == 409, repeated.text
    db.expire_all()
    assert db.scalar(select(func.count(Receipt.id)).where(Receipt.order_id == order.id)) == 1
    detail = api(admin_client, f'/admin/orders/{order.id}', method='GET')
    assert len(detail.json()['data']['unmatchedReceipts']) == 1


def test_auto_batch_failure_can_recover_without_permanent_delivery_block(
        db, admin_client, api, monkeypatch):
    import app.delivery_plan as planning
    world = make_world(db)
    order = submit(db, world)
    body = {'expectedVersion': order.version, 'contentRevision': order.content_revision,
            'quoteId': order.quote_id, 'receivedCents': order.total_cents,
            'settlementKind': 'CASH_MANUAL', 'note': '确已收款'}
    actual = planning.add_to_auto_batch
    monkeypatch.setattr(planning, 'add_to_auto_batch', lambda *args: (_ for _ in ()).throw(RuntimeError('fixture')))
    failed = api(admin_client, f'/admin/orders/{order.id}/confirm-payment', body)
    assert failed.status_code == 409, failed.text
    receipt_id = failed.json()['error']['details']['receiptId']
    monkeypatch.setattr(planning, 'add_to_auto_batch', actual)
    result = api(admin_client, f'/admin/orders/{order.id}/confirm-payment',
                 {**body, 'receiptId': receipt_id})
    assert result.status_code == 200, result.text
    db.expire_all()
    assert db.scalar(select(func.count(BusinessException.id)).where(
        BusinessException.order_id == order.id,
        BusinessException.type == 'AUTO_BATCH_FAILED',
        BusinessException.status.in_(('OPEN', 'IN_PROGRESS')))) == 0


def test_unpaid_proposal_must_target_an_accepting_slot_and_support_rejection(db, admin_client, api):
    world = make_world(db)
    order = submit(db, world)
    target = configured_slot(db, offset_hours=40)
    db.commit()
    proposed = api(admin_client, f'/admin/orders/{order.id}/slot-proposals', {
        'expectedVersion': order.version, 'slotId': target.id, 'reason': '协调新时段'})
    assert proposed.status_code == 200, proposed.text
    assert proposed.json()['data']['slotProposal']['proposed']['startsAt']
    from app.commerce import reject_slot, VersionReason
    from app.core import lock
    rejected = reject_slot(order.id, VersionReason(expected_version=proposed.json()['data']['version'],
                          reason='不能接受'), db=db,
                           actor=Actor(principal_id=world.principal.id))
    assert rejected['data']['slotProposal']['rejected'] is True


def test_coupon_failure_preserves_cash_without_partial_auto_assignment(db, admin_client, api, monkeypatch):
    import app.growth as growth
    world = make_world(db)
    order = submit(db, world)
    def frozen(*args):
        raise DomainError('COUPON_FROZEN', '优惠冻结，请先核对', 409)
    monkeypatch.setattr(growth, 'settle_coupon', frozen)
    result = api(admin_client, f'/admin/orders/{order.id}/confirm-payment', {
        'expectedVersion': order.version, 'contentRevision': order.content_revision,
        'quoteId': order.quote_id, 'receivedCents': order.total_cents,
        'settlementKind': 'CASH_MANUAL', 'note': '实际已收款'})
    assert result.status_code == 409, result.text
    db.expire_all()
    assert db.scalar(select(func.count(Receipt.id)).where(Receipt.order_id==order.id)) == 1
    assert assignment_for(db, order) is None
    assert db.get(DeliverySlot, world.slot.id).occupied == 0


def test_natural_cutoff_is_reported_as_sealed_without_a_scheduler(db, admin_client):
    from app.delivery_plan import arrangement_for_order
    world, order, _ = paid_order(db, admin_client)
    world.slot.cutoff_at = utcnow() - timedelta(seconds=1)
    assert arrangement_for_order(db, order)['sealed'] is True


def test_legacy_order_without_snapshots_shows_current_batch_without_inventing_history(db, admin_client):
    from app.delivery_plan import arrangement_for_order
    _, order, _ = paid_order(db, admin_client)
    order.data = {key:value for key,value in order.data.items()
                  if key not in ('requestedSlotSnapshot','confirmedSlotSnapshot','settlementSlotSnapshot')}
    batch=db.get(DeliveryBatch,assignment_for(db,order).batch_id)
    view=arrangement_for_order(db,order)
    assert view['effective']['startsAt']==batch.starts_at.isoformat()
    assert view['effective']['source']=='CURRENT_BATCH'
    assert view['originalRequest'] is None and view['originalConfirmation'] is None


def test_terminal_or_closed_regular_batch_does_not_trap_future_paid_orders(db, admin_client):
    from app.delivery_plan import add_to_auto_batch
    world, order, actor = paid_order(db, admin_client)
    old_assignment = assignment_for(db, order)
    old_batch = db.get(DeliveryBatch, old_assignment.batch_id)
    old_assignment.active=False
    old_assignment.status='CANCELLED'
    old_batch.status='CANCELLED'
    db.flush()
    batch, assignment = add_to_auto_batch(db, actor, order, world.slot, world.campus)
    assert batch.id != old_batch.id and assignment.batch_id == batch.id
    assert not old_batch.is_regular and batch.is_regular


def test_admission_follows_the_actual_public_service_switch(db):
    from app.config import get_config, public_config
    from app.delivery_plan import slot_acceptance
    world=make_world(db)
    announcement=get_config(db,'announcement')
    announcement.data={**announcement.data,'serviceEnabled':False}
    assert public_config(db)['serviceEnabled'] is False
    assert slot_acceptance(db,world.slot)['selectable'] is False


def pending_copy(db, order, suffix):
    second=Order(principal_id=order.principal_id,pickup_code='AUDIT-'+suffix,
        status='PENDING_CONFIRMATION',preparation_id=order.preparation_id,
        quote_id=order.quote_id,total_cents=order.total_cents,
        nickname='并发验收',phone='13800000001',location_id=order.location_id,
        requested_slot_id=order.requested_slot_id,close_at=utcnow()+timedelta(hours=2),data={})
    db.add(second);db.commit()
    return second


def test_later_paid_order_inherits_changed_batch_eta(db, admin_client):
    from app.delivery_plan import arrangement_for_order
    world, first, actor=paid_order(db, admin_client)
    batch=db.get(DeliveryBatch, assignment_for(db, first).batch_id)
    batch.starts_at += timedelta(minutes=20)
    batch.ends_at += timedelta(minutes=20)
    batch.reason='配送时间调整'
    second=pending_copy(db, first, 'ETA')
    settle(db, second, actor)
    assert arrangement_for_order(db, second)['effective']['startsAt'] == batch.starts_at.isoformat()


def run_settlement(session, order_id, staff_id):
    from app.commerce import ConfirmPayment, settle_order
    from app.core import lock
    locked=lock(session,Order,order_id)
    try:
        settle_order(session,Actor(staff_id=staff_id,staff_role='ADMIN',capabilities={'payment.manage'}),
            locked,ConfirmPayment(expected_version=locked.version,content_revision=locked.content_revision,
            quote_id=locked.quote_id,received_cents=locked.total_cents,settlement_kind='CASH_MANUAL'))
        session.commit()
        return 'OK'
    except DomainError as error:
        session.commit() if error.commit else session.rollback()
        return error.code


def test_concurrent_last_capacity_preserves_the_losing_cash(db,admin_client):
    import threading
    from sqlalchemy import text
    from app.db import SessionLocal
    world=make_world(db,capacity=1)
    first=submit(db,world)
    second=pending_copy(db,first,'LAST')
    staff_id=admin_client.staff.id
    barrier=threading.Barrier(2)
    results=[]
    def worker(order_id):
        with SessionLocal() as session:
            session.execute(text("SET LOCAL lock_timeout='4s'"))
            barrier.wait(timeout=5)
            results.append(run_settlement(session,order_id,staff_id))
    threads=[threading.Thread(target=worker,args=(oid,),daemon=True) for oid in (first.id,second.id)]
    for thread in threads:thread.start()
    for thread in threads:thread.join(timeout=10)
    assert all(not thread.is_alive() for thread in threads)
    assert sorted(results)==['OK','SLOT_CAPACITY_REVIEW_REQUIRED']
    db.expire_all()
    assert db.get(DeliverySlot,world.slot.id).occupied==1
    assert db.scalar(select(func.count(Receipt.id)).where(Receipt.order_id.in_((first.id,second.id))))==2
    assert db.scalar(select(func.count(Receipt.id)).where(Receipt.order_id.in_((first.id,second.id)),Receipt.status=='UNMATCHED'))==1


@pytest.mark.parametrize('order_expired', [False, True])
def test_settlement_rechecks_order_deadline_after_waiting_for_slot_lock(
        db, admin_client, monkeypatch, order_expired):
    import threading
    from sqlalchemy import text
    import app.commerce as commerce
    from app.core import lock
    from app.db import SessionLocal
    world=make_world(db)
    order=submit(db,world)
    order_id,slot_id,staff_id=order.id,world.slot.id,admin_client.staff.id
    order.close_at = world.slot.cutoff_at + timedelta(minutes=0 if order_expired else 20)
    db.commit()
    waiting=threading.Event()
    clock={'now':utcnow()}
    actual_lock=commerce.lock
    def observed_lock(session,model,object_id,*args):
        if model is DeliverySlot:waiting.set()
        return actual_lock(session,model,object_id,*args)
    monkeypatch.setattr(commerce,'lock',observed_lock)
    monkeypatch.setattr(commerce,'utcnow',lambda:clock['now'])
    result=[]
    with SessionLocal() as holder:
        lock(holder,DeliverySlot,slot_id)
        def worker():
            with SessionLocal() as session:
                session.execute(text("SET LOCAL lock_timeout='4s'"))
                result.append(run_settlement(session,order_id,staff_id))
        thread=threading.Thread(target=worker,daemon=True)
        thread.start()
        assert waiting.wait(timeout=5)
        clock['now']=world.slot.cutoff_at+timedelta(seconds=1)
        holder.commit()
        thread.join(timeout=10)
    assert not thread.is_alive()
    db.expire_all()
    if order_expired:
        assert result == ['ORDER_CLOSED_CASH_REVIEW']
        receipt = db.scalars(select(Receipt).where(Receipt.order_id == order_id)).one()
        assert receipt.status == 'UNMATCHED' and receipt.data['refundRequired'] is True
        assert db.get(DeliverySlot, slot_id).occupied == 0
    else:
        assert result == ['OK']
        assert db.get(DeliverySlot, slot_id).occupied == 1


def test_sealing_and_settlement_have_one_serial_order(db,admin_client):
    import threading
    from sqlalchemy import text
    from app.core import lock
    from app.db import SessionLocal
    from app.delivery_plan import apply_seal
    world=make_world(db)
    order=submit(db,world)
    order_id,slot_id,staff_id=order.id,world.slot.id,admin_client.staff.id
    barrier=threading.Barrier(2)
    result=[]
    def pay():
        with SessionLocal() as session:
            session.execute(text("SET LOCAL lock_timeout='4s'"))
            barrier.wait(timeout=5)
            result.append(run_settlement(session,order_id,staff_id))
    def seal():
        with SessionLocal() as session:
            session.execute(text("SET LOCAL lock_timeout='4s'"))
            barrier.wait(timeout=5)
            slot=lock(session,DeliverySlot,slot_id)
            apply_seal(session,slot,Actor(staff_id=staff_id,staff_role='ADMIN'), '并发封批验收')
            session.commit()
    threads=[threading.Thread(target=fn,daemon=True) for fn in (pay,seal)]
    for thread in threads:thread.start()
    for thread in threads:thread.join(timeout=10)
    assert all(not thread.is_alive() for thread in threads)
    assert result in (['OK'],['SLOT_SEALED'])
    db.expire_all()
    assert db.get(DeliverySlot,slot_id).sealed_at is not None
    assignment=assignment_for(db,db.get(Order,order_id))
    if assignment:
        assert db.get(DeliveryBatch,assignment.batch_id).sealed_at is not None
    assert db.get(DeliverySlot,slot_id).occupied==int(result==['OK'])



@pytest.mark.parametrize('settled', [False, True])
def test_admin_changes_slot_directly_and_releases_old_slot(db, admin_client, api, settled):
    from app.commerce import settle_order, ConfirmPayment
    from app.delivery import admin_slot_update, admin_slot_delete
    from app.delivery_schemas import SlotUpdate, to_shanghai_date
    from app.delivery_plan import propose_reschedule

    world = make_world(db)
    order = submit(db, world)
    actor = admin_client_actor(admin_client.staff)
    source = world.slot
    target = configured_slot(db, offset_hours=44, campus=world.campus)
    if settled:
        settle(db, order, actor)
        previous_assignment = assignment_for(db, order)
        original = dict(order.data['confirmedSlotSnapshot'])
        legacy = configured_slot(db, offset_hours=48, campus=world.campus)
        pending = propose_reschedule(db, actor, order, legacy, '旧建议')
    total = order.total_cents
    db.commit()
    result = api(admin_client, f'/admin/orders/{order.id}/slot-change', {
        'expectedVersion': order.version, 'slotId': target.id, 'reason': '已在微信协调'})
    assert result.status_code == 200, result.text
    db.expire_all()
    updated = result.json()['data']
    assert updated['arrangement']['effective']['id'] == target.id
    assert updated['arrangement']['pendingProposal'] is None
    assert updated['slotProposal'] is None
    assert order.total_cents == total
    assert source.occupied == 0
    if settled:
        assert target.occupied == 1
        assert updated['arrangement']['originalConfirmation'] == original
        assert not previous_assignment.active
        assert pending.status == 'SUPERSEDED'
        assert db.get(DeliveryBatch, assignment_for(db, order).batch_id).slot_id == target.id
    else:
        assert target.occupied == 0
        assert order.requested_slot_id == target.id
        settle_order(db, actor, order, ConfirmPayment(
            expected_version=order.version, content_revision=order.content_revision,
            quote_id=order.quote_id, received_cents=total, settlement_kind='CASH_MANUAL'))
        assert order.confirmed_slot_id == target.id
    cutoff = source.cutoff_at - timedelta(minutes=1)
    new_date = to_shanghai_date(source.starts_at + timedelta(days=1))
    edited = admin_slot_update(source.id, SlotUpdate(expected_version=source.version,
        date=new_date, start='15:00', end='16:00',
        open_at=source.open_at, cutoff_at=cutoff), db=db, actor=actor)
    assert edited['data']['pendingApplicationCount'] == 0
    assert edited['data']['batchCount'] == 0
    if settled:
        vacated_batch = db.get(DeliveryBatch, previous_assignment.batch_id)
        assert vacated_batch.starts_at == source.starts_at
        assert vacated_batch.name.startswith(new_date)
    assert admin_slot_delete(source.id, db=db, actor=actor)['data']['archived']


def test_direct_change_uses_target_batch_eta_and_cancels_empty_published_source(
        db, admin_client, api):
    from app.delivery_plan import group_for_slot_campus, regular_batch_for_group
    from app.models import EmailJob

    world, order, _ = paid_order(db, admin_client)
    source = db.get(DeliveryBatch, assignment_for(db, order).batch_id)
    source.status = 'PUBLISHED'
    email = EmailJob(template_key='COURIER_DISPATCH', status='QUEUED',
                     business_key=f'courier-dispatch:{source.id}:1',
                     protected_payload='queued', expires_at=utcnow() + timedelta(hours=1))
    target = configured_slot(db, offset_hours=44, campus=world.campus)
    group = group_for_slot_campus(db, target, world.campus)
    batch = regular_batch_for_group(db, group, target, world.campus)
    batch.starts_at += timedelta(minutes=15)
    batch.ends_at += timedelta(minutes=15)
    db.add(email)
    db.commit()
    response = api(admin_client, f'/admin/orders/{order.id}/slot-change', {
        'expectedVersion': order.version, 'slotId': target.id, 'reason': '已协调更改时间'})
    assert response.status_code == 200, response.text
    db.expire_all()
    assert source.status == 'CANCELLED'
    assert email.status == 'CANCELLED'
    assert assignment_for(db, order).batch_id == batch.id
    arrangement = response.json()['data']['arrangement']
    assert arrangement['effective']['startsAt'] == batch.starts_at.isoformat()
    assert arrangement['confirmed']['startsAt'] == target.starts_at.isoformat()


@pytest.mark.parametrize('target_state', [
    'SEALED', 'CUTOFF', 'PAST_TIME', 'DELIVERING', 'FULL',
])
def test_admin_late_reschedule_requires_an_unstarted_batch_with_room(
        db, admin_client, api, staff_factory, smtp_server, settings_allow_local, target_state):
    from app.core import unseal
    from app.delivery_plan import group_for_slot_campus, regular_batch_for_group
    from app.mail import process_email_job
    from app.models import EmailJob

    world, order, _ = paid_order(db, admin_client)
    courier = staff_factory(role='COURIER', email='late-add@example.invalid', email_verified=True)
    smtp, port = smtp_server
    seed_mail_config(db, port)
    target = configured_slot(db, offset_hours=-0.25 if target_state == 'PAST_TIME' else 12,
                             campus=world.campus,
                             cutoff_offset=1 if target_state == 'SEALED' else -0.5)
    if target_state == 'SEALED':
        target.sealed_at = utcnow()
    group = group_for_slot_campus(db, target, world.campus)
    batch = regular_batch_for_group(db, group, target, world.campus)
    batch.status = 'DELIVERING' if target_state == 'DELIVERING' else 'PUBLISHED'
    batch.courier_id = courier.id
    member = another_order(db, world, confirmed_slot_id=target.id,
                           status='READY_FOR_DELIVERY', settlement_kind='CASH_MANUAL')
    db.add(DeliveryAssignment(order_id=member.id, batch_id=batch.id, courier_id=courier.id,
                              status='STARTED' if target_state == 'DELIVERING' else 'PLANNED'))
    target.occupied = 1
    if target_state == 'FULL':
        target.capacity = 1
    previous_version = batch.version
    source_assignment = assignment_for(db, order)
    db.commit()

    slots = admin_client.get('/api/v1/admin/slots').json()['data']['items']
    slot_view = next(slot for slot in slots if slot['id'] == target.id)
    assert slot_view['selectable'] is False
    public_slots = admin_client.get('/api/v1/public/slots').json()['data']['items']
    assert target.id not in {slot['id'] for slot in public_slots}
    change = {'expectedVersion': order.version, 'slotId': target.id, 'reason': '微信确认提前配送'}
    path = f'/admin/orders/{order.id}/slot-change'
    response = api(admin_client, path, change, key='late-reschedule')
    db.expire_all()

    if target_state in ('SEALED', 'CUTOFF'):
        assert response.status_code == 200, response.text
        assert api(admin_client, path, change, key='late-reschedule').status_code == 200
        assert slot_view['lateRescheduleSelectable'] is True
        assert order.confirmed_slot_id == target.id
        assert not source_assignment.active
        assert assignment_for(db, order).batch_id == batch.id
        assert assignment_for(db, order).courier_id == courier.id
        assert batch.status == 'PUBLISHED' and batch.version == previous_version + 1
        assert target.occupied == 2 and world.slot.occupied == 0
        jobs = list(db.scalars(select(EmailJob).where(EmailJob.template_key == 'COURIER_DISPATCH')))
        job, = jobs
        payload = unseal(job.protected_payload)
        assert payload['to'] == courier.email and '共 2 单' in payload['textBody']
        assert f'/courier/batches/{batch.id}' in payload['textBody']
        process_email_job(db, job.id)
        assert job.status == 'SMTP_ACCEPTED'
        assert smtp.messages[0]['to'] == [courier.email]
        stale_start = api(admin_client, f'/admin/batches/{batch.id}/start', {
            'expectedVersion': previous_version})
        assert stale_start.json()['error']['code'] == 'VERSION_CONFLICT'
        fresh_start = api(admin_client, f'/admin/batches/{batch.id}/start', {
            'expectedVersion': batch.version})
        assert fresh_start.status_code == 409
        blockers = fresh_start.json()['error']['details']['blockers']
        assert any(item['code'] == 'PACKING_REQUIRED' and item['relatedId'] == order.id
                   for item in blockers)
    else:
        assert response.status_code == 409, response.text
        assert response.json()['error']['code'] == {
            'DELIVERING': 'BATCH_NOT_ACCEPTING', 'FULL': 'SLOT_FULL',
            'PAST_TIME': 'SLOT_DEPARTED',
        }[target_state]
        assert slot_view['lateRescheduleSelectable'] is False
        assert order.confirmed_slot_id == world.slot.id and source_assignment.active
        assert db.scalar(select(func.count()).select_from(EmailJob)) == 0


def test_add_to_published_batch_notifies_the_assigned_courier(
        db, admin_client, api, staff_factory, smtp_server, settings_allow_local):
    from app.core import unseal
    from app.models import EmailJob

    world, member, _ = paid_order(db, admin_client)
    courier = staff_factory(role='COURIER', email='batch-add@example.invalid', email_verified=True)
    seed_mail_config(db, smtp_server[1])
    batch = db.get(DeliveryBatch, assignment_for(db, member).batch_id)
    batch.status = 'PUBLISHED'
    batch.courier_id = courier.id
    assignment_for(db, member).courier_id = courier.id
    order = another_order(db, world, confirmed_slot_id=world.slot.id,
                          status='READY_FOR_DELIVERY', settlement_kind='CASH_MANUAL',
                          cash_received_cents=10)
    world.slot.occupied = 2
    world.slot.cutoff_at = utcnow() - timedelta(minutes=1)
    db.commit()

    result = preview(api, admin_client, batch, 'ADD', orderIds=[order.id])
    plan = result.json()['data']
    assert not plan['blockers']
    committed = api(admin_client, '/admin/batch-operations/commit', {'planId': plan['planId']})
    assert committed.status_code == 200, committed.text
    assert assignment_for(db, order).batch_id == batch.id
    job = db.scalars(select(EmailJob).where(EmailJob.template_key == 'COURIER_BATCH_UPDATED')).one()
    payload = unseal(job.protected_payload)
    assert payload['to'] == courier.email and '共 2 单' in payload['textBody']
    assert '已加入新订单' in payload['textBody']



@pytest.mark.parametrize(('action', 'expected_source', 'expected_target', 'hide_order'), [
    pytest.param('REMOVE', '已移出订单', None, True, id='remove'),
    pytest.param('TRANSFER', '订单已转出', '有订单转入', False, id='transfer'),
    pytest.param('SPLIT', '订单已拆分', None, False, id='split'),
    pytest.param('MERGE', '已合并至其他批次', '有其他批次订单并入', False, id='merge'),
    pytest.param('RESCHEDULE', '配送时间已调整', None, False, id='reschedule'),
    pytest.param('RESCHEDULE', '配送时间已调整', None, True, id='reschedule-with-hidden-order'),
    pytest.param('CANCEL', '本次配送已取消', None, True, id='cancel'),
    pytest.param('DELETE', '批次已删除', None, True, id='delete'),
])
def test_published_batch_changes_notify_only_the_affected_couriers(
        db, admin_client, api, staff_factory, smtp_server, settings_allow_local,
        action, expected_source, expected_target, hide_order):
    from app.core import unseal
    from app.growth import notify_courier_dispatch
    from app.mail import process_email_job
    from app.models import EmailJob

    world, order, _ = paid_order(db, admin_client)
    smtp, port = smtp_server
    seed_mail_config(db, port)
    source_courier = staff_factory(role='COURIER', email='source@example.invalid', email_verified=True)
    target_courier = staff_factory(role='COURIER', email='target@example.invalid', email_verified=True)
    staff_factory(role='COURIER', email='unrelated@example.invalid', email_verified=True)
    assignment = assignment_for(db, order)
    source = db.get(DeliveryBatch, assignment.batch_id)
    source.status = 'PUBLISHED'
    source.courier_id = assignment.courier_id = source_courier.id
    target = None
    if expected_target:
        target_slot = (configured_slot(db, campus=world.campus, offset_hours=54)
                       if action == 'TRANSFER' else world.slot)
        target = DeliveryBatch(name='目标批次', campus_id=world.campus.id,
                               slot_id=target_slot.id, courier_id=target_courier.id,
                               starts_at=target_slot.starts_at, ends_at=target_slot.ends_at,
                               status='PUBLISHED', data={})
        db.add(target)
    original = notify_courier_dispatch(db, source)
    original_id = original.id
    if hide_order:
        order.status = 'CANCELLED'
    db.commit()

    payload = {'reason': '管理员调整配送'}
    if action == 'TRANSFER':
        payload['customerConfirmed'] = True
    if action == 'RESCHEDULE':
        local_start = source.starts_at.astimezone(ZoneInfo('Asia/Shanghai'))
        shift = timedelta(minutes=-5 if local_start.hour == 23 else 5)
        payload.update(startsAt=(source.starts_at + shift).isoformat(),
                       endsAt=(source.ends_at + shift).isoformat())
    result = preview(api, admin_client, source, action, orderIds=[order.id],
                     targetBatchId=target.id if target else None, payload=payload)
    assert result.status_code == 200, result.text
    assert not result.json()['data']['blockers'], result.text
    updates = select(EmailJob).where(EmailJob.template_key == 'COURIER_BATCH_UPDATED')
    assert db.scalars(updates).all() == []
    assert original.status == 'QUEUED'

    commit = api(admin_client, '/admin/batch-operations/commit',
                 {'planId': result.json()['data']['planId']}, key=f'courier-update-{action}')
    assert commit.status_code == 200, commit.text
    retry = api(admin_client, '/admin/batch-operations/commit',
                {'planId': result.json()['data']['planId']}, key=f'courier-update-{action}')
    assert retry.status_code == 200, retry.text
    db.expire_all()
    expected = {source_courier.email: expected_source}
    if target is not None:
        expected[target_courier.email] = expected_target
    jobs = list(db.scalars(updates))
    assert len(jobs) == len(expected)
    assert db.get(EmailJob, original_id).status == 'CANCELLED'
    for job in jobs:
        message = unseal(job.protected_payload)
        recipient = message['to']
        description = expected[recipient]
        assert description in message['textBody']
        assert description in message['htmlBody']
        if recipient == source_courier.email and (hide_order or action != 'RESCHEDULE'):
            assert '/courier/batches/' not in message['textBody']
            assert '共 0 单' in message['textBody']
        else:
            batch = source if recipient == source_courier.email else target
            assert f'/courier/batches/{batch.id}' in message['textBody']
            assert '共 1 单' in message['textBody']
        if action == 'RESCHEDULE':
            for time in (source.starts_at, source.ends_at):
                assert time.astimezone(ZoneInfo('Asia/Shanghai')).strftime('%H:%M') in message['textBody']
        process_email_job(db, job.id)
        assert job.status == 'SMTP_ACCEPTED'
    assert sorted(message['to'] for message in smtp.messages) == [[email] for email in sorted(expected)]


def test_batch_update_does_not_wait_on_a_dispatch_job_locked_by_smtp(
        db, admin_client, api, staff_factory, smtp_server, settings_allow_local):
    from sqlalchemy import text

    from app.growth import notify_courier_dispatch
    from app.mail import process_email_job
    from app.models import EmailJob

    _, order, _ = paid_order(db, admin_client)
    smtp, port = smtp_server
    seed_mail_config(db, port)
    courier = staff_factory(role='COURIER', email='locked-smtp@example.invalid', email_verified=True)
    assignment = assignment_for(db, order)
    batch = db.get(DeliveryBatch, assignment.batch_id)
    batch.status = 'PUBLISHED'
    batch.courier_id = assignment.courier_id = courier.id
    original_id = notify_courier_dispatch(db, batch).id
    order.status = 'CANCELLED'
    db.commit()

    result = preview(api, admin_client, batch, 'REMOVE', orderIds=[order.id])
    assert result.status_code == 200 and not result.json()['data']['blockers'], result.text
    with db.bind.begin() as sending:
        sending.execute(text("SET LOCAL idle_in_transaction_session_timeout = '8s'"))
        sending.execute(select(EmailJob.id).where(EmailJob.id == original_id).with_for_update())
        commit = api(admin_client, '/admin/batch-operations/commit',
                     {'planId': result.json()['data']['planId']})
        assert commit.status_code == 200, commit.text
    db.expire_all()
    original = db.get(EmailJob, original_id)
    assert original.status == 'QUEUED'
    process_email_job(db, original_id)
    assert original.status == 'CANCELLED'
    assert smtp.messages == []

def test_direct_change_rejects_open_delivery_exception_without_moving_facts(db, admin_client, api):
    world, order, _ = paid_order(db, admin_client)
    target = configured_slot(db, offset_hours=44, campus=world.campus)
    assignment = assignment_for(db, order)
    assignment.status = 'EXCEPTION'
    order.status = 'DELIVERY_EXCEPTION'
    db.commit()
    response = api(admin_client, f'/admin/orders/{order.id}/slot-change', {
        'expectedVersion': order.version, 'slotId': target.id, 'reason': '已协调更改时间'})
    assert response.status_code == 409, response.text
    assert response.json()['error']['code'] == 'DELIVERY_EXCEPTION_OPEN'
    db.expire_all()
    assert assignment.active and assignment.status == 'EXCEPTION'
    assert order.confirmed_slot_id == world.slot.id
    assert world.slot.occupied == 1 and target.occupied == 0


def test_admin_can_keep_current_request_and_discard_legacy_proposal(db, admin_client, api):
    world = make_world(db)
    order = submit(db, world)
    target = configured_slot(db, offset_hours=44, campus=world.campus)
    order.data = {**order.data, 'slotProposal': {'slotId': target.id, 'confirmed': False}}
    db.commit()
    result = api(admin_client, f'/admin/orders/{order.id}/slot-change', {
        'expectedVersion': order.version, 'slotId': world.slot.id, 'reason': '微信确认保留原时段'})
    assert result.status_code == 200, result.text
    assert result.json()['data']['slotProposal'] is None
    db.refresh(order)
    settle(db, order, admin_client_actor(admin_client.staff))
    assert order.confirmed_slot_id == world.slot.id
    assert world.slot.occupied == 1 and target.occupied == 0


def test_order_reschedule_can_use_manual_batch_after_cutoff(db, admin_client, api, staff_factory):
    world, order, _ = paid_order(db, admin_client)
    target = configured_slot(db, campus=world.campus, offset_hours=12, open_offset=-2, cutoff_offset=-1)
    courier = staff_factory(role='COURIER')
    batch = DeliveryBatch(name='临时加开的配送', status='PLANNED', campus_id=world.campus.id,
                          courier_id=courier.id, starts_at=target.starts_at + timedelta(minutes=5),
                          ends_at=target.ends_at, slot_id=target.id, source='MANUAL', is_regular=False)
    db.add(batch)
    db.commit()

    slots = api(admin_client, '/admin/slots', method='GET').json()['data']['items']
    available = next(slot for slot in slots if slot['id'] == target.id)
    assert available['lateRescheduleSelectable'] is True
    assert available['rescheduleWindow']['batchId'] == batch.id

    request = {'expectedVersion': order.version, 'slotId': target.id, 'reason': '已与客户确认加急配送'}
    shown = available['rescheduleWindow']
    request['expectedWindow'] = {'startsAt': shown['startsAt'], 'endsAt': shown['endsAt']}
    batch.starts_at += timedelta(minutes=5)
    db.commit()
    changed = api(admin_client, f'/admin/orders/{order.id}/slot-change', request)
    assert changed.status_code == 409, changed.text
    assert changed.json()['error']['code'] == 'DELIVERY_WINDOW_CHANGED'
    db.expire_all()
    assert order.confirmed_slot_id == world.slot.id
    assert (world.slot.occupied, target.occupied) == (1, 0)

    request['expectedWindow']['startsAt'] = batch.starts_at.isoformat()
    result = api(admin_client, f'/admin/orders/{order.id}/slot-change', request)
    assert result.status_code == 200, result.text
    db.expire_all()
    assert order.confirmed_slot_id == target.id
    assert assignment_for(db, order).batch_id == batch.id
    assert (world.slot.occupied, target.occupied) == (0, 1)


@pytest.mark.parametrize('cross_day', [False, True])
def test_batch_transfer_updates_registered_slot_and_exact_target(
        db, admin_client, api, staff_factory, cross_day):
    from app.delivery_plan import arrangement_for_order, group_for_slot_campus, regular_batch_for_group

    world, order, _ = paid_order(db, admin_client)
    courier = staff_factory(role='COURIER')
    source = db.get(DeliveryBatch, assignment_for(db, order).batch_id)
    target_slot = configured_slot(db, campus=world.campus, open_offset=-2, cutoff_offset=-1)
    shift = timedelta(days=int(cross_day))
    target_slot.starts_at, target_slot.ends_at = source.starts_at + shift, source.ends_at + shift
    local_start = target_slot.starts_at.astimezone(ZoneInfo('Asia/Shanghai'))
    target_slot.date = local_start.date().isoformat()
    window_shift = timedelta(minutes=-10 if local_start.hour == 23 else 10)
    group = group_for_slot_campus(db, target_slot, world.campus)
    regular_batch_for_group(db, group, target_slot, world.campus)
    target = DeliveryBatch(name='指定的人工批次', status='PLANNED', campus_id=world.campus.id,
                           group_id=group.id, courier_id=courier.id if cross_day else None, slot_id=target_slot.id,
                           starts_at=target_slot.starts_at + window_shift,
                           ends_at=target_slot.ends_at, source='MANUAL', is_regular=False)
    db.add(target)
    db.commit()
    payment_id = db.scalars(select(Payment.id).where(Payment.order_id == order.id)).one()
    arguments = {'orderIds': [order.id], 'targetBatchId': target.id}
    if cross_day:
        unconfirmed = preview(api, admin_client, source, 'TRANSFER', **arguments,
                              payload={'reason': '客户加急'})
        codes = {blocker['code'] for blocker in unconfirmed.json()['data']['blockers']}
        assert 'CUSTOMER_CONFIRMATION_REQUIRED' in codes
    planned = preview(api, admin_client, source, 'TRANSFER', **arguments,
                      payload={'reason': '客户加急', 'customerConfirmed': cross_day})
    assert planned.status_code == 200, planned.text
    assert not planned.json()['data']['blockers'], planned.text
    committed = api(admin_client, '/admin/batch-operations/commit',
                    {'planId': planned.json()['data']['planId']})
    assert committed.status_code == 200, committed.text
    db.expire_all()
    assert order.confirmed_slot_id == target_slot.id
    assert assignment_for(db, order).batch_id == target.id
    assert arrangement_for_order(db, order)['effective']['startsAt'] == target.starts_at.isoformat()
    assert (world.slot.occupied, target_slot.occupied) == (0, 1)
    assert db.scalars(select(Payment.id).where(Payment.order_id == order.id)).one() == payment_id
    assert db.scalar(select(DeliveryChange.id).where(
        DeliveryChange.order_id == order.id, DeliveryChange.kind == 'RESCHEDULE_APPLIED'))


def test_batch_transfer_rechecks_available_capacity_at_commit(db, admin_client, api, staff_factory):
    world, order, _ = paid_order(db, admin_client)
    assignment = assignment_for(db, order)
    source = db.get(DeliveryBatch, assignment.batch_id)
    target_slot = configured_slot(db, campus=world.campus, offset_hours=30, capacity=1)
    courier = staff_factory(role='COURIER')
    target = DeliveryBatch(
        name='剩余一个名额', status='PLANNED', campus_id=world.campus.id,
        courier_id=courier.id, slot_id=target_slot.id, starts_at=target_slot.starts_at,
        ends_at=target_slot.ends_at, source='MANUAL', is_regular=False)
    db.add(target)
    db.commit()

    planned = preview(api, admin_client, source, 'TRANSFER', orderIds=[order.id],
                      targetBatchId=target.id, payload={'reason': '经与客户沟通调整配送'})
    assert not planned.json()['data']['blockers'], planned.text
    target_slot.occupied = 1
    db.commit()

    response = api(admin_client, '/admin/batch-operations/commit',
                   {'planId': planned.json()['data']['planId']})
    assert response.status_code == 409, response.text
    assert 'SLOT_FULL' in {
        blocker['code'] for blocker in response.json()['error']['details']['blockers']}
    db.expire_all()
    assert assignment.active and assignment.batch_id == source.id
    assert order.confirmed_slot_id == world.slot.id
    assert (world.slot.occupied, target_slot.occupied) == (1, 1)


@pytest.mark.parametrize('slot_backed', [False, True])
def test_new_delivery_batch_rejects_windows_that_already_started(db, admin_client, api, slot_backed):
    world = make_world(db)
    starts_at = utcnow() - timedelta(minutes=5)
    ends_at = starts_at + timedelta(hours=1)
    payload = {'name': '已经开始的时间', 'campusId': world.campus.id}
    if slot_backed:
        world.slot.starts_at, world.slot.ends_at = starts_at, ends_at
        db.commit()
        payload['slotId'] = world.slot.id
    else:
        payload.update(startsAt=starts_at.isoformat(), endsAt=ends_at.isoformat())
    response = api(admin_client, '/admin/batches', payload)
    assert response.status_code == 409, response.text
    assert response.json()['error']['code'] == 'BATCH_WINDOW_STARTED'
    assert db.scalars(select(DeliveryBatch)).all() == []


@pytest.mark.parametrize('batch_transfer', [False, True])
@pytest.mark.parametrize('slot_state', ['NOT_OPEN', 'CUTOFF', 'CUTOFF_CANCELLED'])
def test_admin_can_move_paid_order_to_future_slot_without_a_batch(
        db, admin_client, api, batch_transfer, slot_state):
    from app.delivery_plan import group_for_slot_campus, regular_batch_for_group
    from app.models import AuditLog

    not_open = slot_state == 'NOT_OPEN'
    world, order, _ = paid_order(db, admin_client)
    source = db.get(DeliveryBatch, assignment_for(db, order).batch_id)
    open_offset, cutoff_offset = (8, 36) if not_open else (-2, -1)
    target = configured_slot(db, campus=world.campus, offset_hours=54,
                             open_offset=open_offset, cutoff_offset=cutoff_offset)
    if slot_state == 'CUTOFF_CANCELLED':
        group = group_for_slot_campus(db, target, world.campus)
        old_batch = regular_batch_for_group(db, group, target, world.campus)
        old_batch.status = 'CANCELLED'
    db.commit()
    admin_slots = admin_client.get('/api/v1/admin/slots').json()['data']['items']
    target_view = next(row for row in admin_slots if row['id'] == target.id)
    assert target_view['acceptanceStatus'] == ('NOT_OPEN' if not_open else 'CUTOFF')
    assert target_view['adminRescheduleSelectable'] is True
    assert target_view['rescheduleWindow'] is None
    public_slots = admin_client.get('/api/v1/public/slots').json()['data']['items']
    assert target.id not in {row['id'] for row in public_slots}
    expected_window = {'startsAt': target.starts_at.isoformat(), 'endsAt': target.ends_at.isoformat()}
    if batch_transfer:
        options = {'targetSlotId': target.id, 'reason': '客户同意改至未来时段', 'expectedWindow': expected_window}
        no_consent = preview(api, admin_client, source, 'TRANSFER', orderIds=[order.id], payload=options)
        assert 'CUSTOMER_CONFIRMATION_REQUIRED' in {
            item['code'] for item in no_consent.json()['data']['blockers']}
        planned = preview(api, admin_client, source, 'TRANSFER', orderIds=[order.id],
                          payload={**options, 'customerConfirmed': True})
        assert not planned.json()['data']['blockers'], planned.text
        assert db.scalar(select(DeliveryBatch).where(
            DeliveryBatch.slot_id == target.id, DeliveryBatch.status != 'CANCELLED')) is None
        response = api(admin_client, '/admin/batch-operations/commit',
                       {'planId': planned.json()['data']['planId']})
    else:
        response = api(admin_client, f'/admin/orders/{order.id}/slot-change', {
            'expectedVersion': order.version, 'slotId': target.id, 'reason': '客户已确认',
            'expectedWindow': expected_window})
    assert response.status_code == 200, response.text
    db.expire_all()
    batch = db.scalars(select(DeliveryBatch).where(
        DeliveryBatch.slot_id == target.id, DeliveryBatch.status != 'CANCELLED')).one()
    if slot_state == 'CUTOFF_CANCELLED':
        assert old_batch.status == 'CANCELLED' and not old_batch.is_regular
    assert batch.is_regular and batch.source == 'AUTO' and batch.status == 'PLANNED'
    assert order.confirmed_slot_id == target.id and assignment_for(db, order).batch_id == batch.id
    assert (world.slot.occupied, target.occupied) == (0, 1)
    if batch_transfer:
        result = response.json()['data']
        assert batch.id in {item['id'] for item in result['batches']}
        audit_record = db.scalars(select(AuditLog).where(AuditLog.action == 'BATCH_OPERATION_COMMITTED',
                                                        AuditLog.target_id == result['planId'])).one()
        assert set(audit_record.data['batchIds']) == {source.id, batch.id}


def test_expired_empty_batch_cleanup_keeps_pending_delivery_and_history(db, admin_client, api):
    from app.delivery import archive_expired_empty_batches

    world, order, _ = paid_order(db, admin_client)
    active = db.get(DeliveryBatch, assignment_for(db, order).batch_id)
    now = utcnow()
    old_end = now - timedelta(hours=25)
    active.starts_at, active.ends_at = old_end - timedelta(hours=1), old_end
    idle, recent = [
        DeliveryBatch(name=name, campus_id=world.campus.id, status='PLANNED',
                      starts_at=end - timedelta(hours=1), ends_at=end, data={})
        for name, end in [('历史空批次', old_end), ('当天空批次', now - timedelta(hours=2))]
    ]
    db.add_all([idle, recent])
    db.flush()
    historical = DeliveryAssignment(order_id=order.id, batch_id=idle.id, status='CANCELLED', active=False)
    db.add(historical)
    db.flush()

    assert archive_expired_empty_batches(db, now) == 1
    db.flush()
    assert idle.status == 'CANCELLED' and idle.data['autoArchivedAt'] == now.isoformat()
    assert active.status == recent.status == 'PLANNED'
    assert db.get(DeliveryAssignment, historical.id).status == 'CANCELLED'
    assert archive_expired_empty_batches(db, now) == 0
    db.commit()
    rows = api(admin_client, '/admin/batches', method='GET').json()['data']['items']
    assert idle.id not in {row['id'] for row in rows}
    assert active.id in {row['id'] for row in rows}
    detail = api(admin_client, f'/admin/batches/{idle.id}', method='GET')
    assert detail.status_code == 200 and detail.json()['data']['status'] == 'CANCELLED'
