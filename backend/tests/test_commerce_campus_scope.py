"""Checkout and money may never cross a delivery slot's explicit campus."""
from datetime import timedelta

import pytest
from sqlalchemy import func, select

from app.core import Actor, DomainError
from app.models import Campus, DeliveryAssignment, DeliverySlot, Location, Order, Receipt, utcnow
from test_delivery_closed_loop import APP_MODULES, make_world, submit


@pytest.fixture
def world(db):
    value = make_world(db)
    value.slot.campus_id = value.campus.id
    db.commit()
    return value


def other_campus(db, world):
    campus = Campus(name='西校区', theme_color='#123456', selection_enabled=True)
    db.add(campus)
    db.flush()
    location = Location(name='西校区楼栋', campus_id=campus.id)
    slot = DeliverySlot(campus_id=campus.id, date=world.slot.date, name='西校区同时间',
                        starts_at=world.slot.starts_at, ends_at=world.slot.ends_at,
                        open_at=world.slot.open_at, cutoff_at=world.slot.cutoff_at,
                        capacity=2, occupied=0)
    db.add_all([location, slot])
    db.commit()
    return campus, location, slot


def test_submit_rejects_other_campus_slot_without_order_or_capacity(db, world):
    _, _, foreign = other_campus(db, world)
    with pytest.raises(DomainError) as error:
        submit(db, world, slot=foreign)
    assert error.value.code == 'SLOT_CAMPUS_MISMATCH'
    assert db.scalar(select(func.count(Order.id))) == 0
    assert foreign.occupied == world.slot.occupied == 0


def test_submit_captures_campus_identity_and_name(db, world):
    order = submit(db, world)
    assert order.data['locationSnapshot']['campusId'] == world.campus.id
    assert order.data['requestedSlotSnapshot']['campusId'] == world.campus.id
    assert order.data['requestedSlotSnapshot']['campusName'] == world.campus.name


def test_order_http_response_exposes_safe_historical_location_snapshot(db, world, app, client):
    from app.core import actor_dep
    order = submit(db, world)
    old_name = world.campus.name
    world.campus.name = '改名后的校区'
    world.campus.selection_enabled = False
    db.commit()
    app.dependency_overrides[actor_dep] = lambda: Actor(principal_id=world.principal.id,
                                                       guest_principal_id=world.principal.id)
    response = client.get(f'/api/v1/orders/{order.id}')
    assert response.status_code == 200, response.text
    snapshot = response.json()['data']['locationSnapshot']
    assert snapshot['campusId'] == world.campus.id and snapshot['campusName'] == old_name
    assert snapshot['name'] == world.location.name
    assert 'data' not in response.json()['data']


def test_customer_cannot_change_location_across_campuses(db, world):
    from app.commerce import LocationInput, change_location
    order = submit(db, world)
    _, foreign, _ = other_campus(db, world)
    actor = Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)
    with pytest.raises(DomainError) as error:
        change_location(order.id, LocationInput(expectedVersion=order.version, locationId=foreign.id),
                        db=db, actor=actor)
    assert error.value.code == 'CAMPUS_CHANGE_REQUIRES_RESCHEDULE'
    assert order.location_id == world.location.id


def test_same_campus_location_change_keeps_campus_snapshot(db, world):
    from app.commerce import LocationInput, change_location
    order = submit(db, world)
    next_location = Location(name='东区新楼栋', campus_id=world.campus.id)
    db.add(next_location)
    db.commit()
    actor = Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)
    change_location(order.id, LocationInput(expectedVersion=order.version, locationId=next_location.id),
                    db=db, actor=actor)
    assert order.location_id == next_location.id
    assert order.data['locationSnapshot']['campusId'] == world.campus.id


def test_admin_delivery_location_save_replays_as_staff(db, world, api, admin_client):
    order = submit(db, world)
    next_location = Location(name='东区新楼栋', campus_id=world.campus.id)
    db.add(next_location)
    db.commit()
    path = f'/admin/orders/{order.id}/location'
    body = {'expectedVersion': order.version, 'locationId': next_location.id}
    saved = api(admin_client, path, body, method='PATCH', key='admin-location-save')
    assert saved.status_code == 200, saved.text
    replay = api(admin_client, path, body, method='PATCH', key='admin-location-save')
    assert replay.status_code == 200, replay.text
    db.refresh(order)
    assert saved.json()['data']['version'] == replay.json()['data']['version'] == order.version
    assert order.location_id == next_location.id


@pytest.mark.parametrize('operation', ['propose', 'agree'])
def test_unpaid_proposals_cannot_use_foreign_campus(db, world, staff_factory, operation):
    from app.commerce import SlotAgreement, SlotProposal, agree_slot, propose_slot
    order = submit(db, world)
    _, _, foreign = other_campus(db, world)
    admin = staff_factory()
    if operation == 'propose':
        actor = Actor(staff_id=admin.id, staff_role='ADMIN', capabilities={'*'})
        body = SlotProposal(expectedVersion=order.version, slotId=foreign.id, reason='调整')
        fn = propose_slot
    else:
        order.data = {**order.data, 'slotProposal': {'slotId': foreign.id, 'confirmed': False}}
        db.commit()
        actor = Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)
        body = SlotAgreement(expectedVersion=order.version, slotId=foreign.id, confirm=True)
        fn = agree_slot
    with pytest.raises(DomainError) as error:
        fn(order.id, body, db=db, actor=actor)
    assert error.value.code == 'SLOT_CAMPUS_MISMATCH'


@pytest.mark.parametrize('zero', [False, True])
def test_settlement_checks_campus_and_keeps_real_cash_unmatched(db, world, staff_factory, zero):
    from app.commerce import ConfirmPayment, settle_order
    order = submit(db, world)
    _, foreign_location, _ = other_campus(db, world)
    # Represents an imported legacy mismatch that escaped the old address API.
    order.location_id = foreign_location.id
    if zero:
        order.total_cents = 0
    db.commit()
    admin = staff_factory()
    actor = Actor(staff_id=admin.id, staff_role='ADMIN', capabilities={'*'})
    body = ConfirmPayment(expectedVersion=order.version, contentRevision=order.content_revision,
                          quoteId=order.quote_id, receivedCents=order.total_cents,
                          settlementKind='ZERO_PAYABLE' if zero else 'CASH_MANUAL')
    with pytest.raises(DomainError) as error:
        settle_order(db, actor, order, body)
    assert error.value.code == 'SLOT_CAMPUS_MISMATCH'
    db.commit() if error.value.commit else db.rollback()
    stored = db.get(Order, order.id)
    assert stored.status == 'PENDING_CONFIRMATION' and stored.confirmed_slot_id is None
    assert db.get(DeliverySlot, world.slot.id).occupied == 0
    assert db.scalar(select(func.count(DeliveryAssignment.id))) == 0
    receipts = list(db.scalars(select(Receipt)))
    assert len(receipts) == (0 if zero else 1)
    if receipts:
        assert receipts[0].status == 'UNMATCHED'
        assert receipts[0].amount_cents == 10


def test_revision_updates_effective_request_and_invalidates_old_proposal(db, world):
    from app.commerce import RevisionSubmit, revise_order
    order = submit(db, world)
    campus, location, slot = other_campus(db, world)
    world.prep.replaces_order_id = order.id
    world.prep.expected_order_version = order.version
    order.data = {**order.data, 'slotProposal': {'slotId': world.slot.id, 'confirmed': True}}
    db.commit()
    original_request = dict(order.data['requestedSlotSnapshot'])
    actor = Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)
    body = RevisionSubmit(expectedVersion=order.version, preparationId=world.prep.id,
                          quoteId=world.quote.id,
                          previewAcks=[{'artifactId': world.artifact.id, 'sha256': world.artifact.sha256}],
                          contact={'wechatNickname': '修订用户', 'phone': '13800000000'},
                          locationId=location.id, slotId=slot.id)
    revise_order(order.id, body, db=db, actor=actor)
    assert order.requested_slot_id == slot.id
    assert order.data['requestedSlotSnapshot']['campusId'] == campus.id
    assert order.data['locationSnapshot']['campusId'] == campus.id
    assert not order.data.get('slotProposal')
    assert order.data['previousRequestedSlots'][-1] == original_request


def revision_after_cutoff(db, world):
    from app.commerce import RevisionSubmit
    order = submit(db, world)
    world.prep.replaces_order_id = order.id
    world.prep.expected_order_version = order.version
    world.slot.cutoff_at = order.created_at + timedelta(seconds=1)
    db.commit()
    actor = Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)
    body = RevisionSubmit(expectedVersion=order.version, preparationId=world.prep.id,
                          quoteId=world.quote.id,
                          previewAcks=[{'artifactId': world.artifact.id, 'sha256': world.artifact.sha256}],
                          contact={'wechatNickname': '换文件', 'phone': '13800000000'},
                          locationId=world.location.id, slotId=world.slot.id)
    return order, actor, body


def test_revise_keeps_cutoff_request_until_payment_without_reserving_capacity(db, world, monkeypatch, staff_factory):
    from app import commerce, delivery
    from test_delivery_closed_loop import settle

    order, actor, body = revision_after_cutoff(db, world)
    deadline = order.close_at
    now = world.slot.cutoff_at
    monkeypatch.setattr(commerce, 'utcnow', lambda: now)
    monkeypatch.setattr(delivery, 'utcnow', lambda: now)
    assert delivery.public_slots(campus_id=None, db=db)['data']['items'] == []
    commerce.revise_order(order.id, body, db=db, actor=actor)
    db.commit()
    assert order.content_revision == 2 and order.close_at == deadline
    assert order.requested_slot_id == world.slot.id and order.confirmed_slot_id is None
    assert world.slot.occupied == 0
    assert delivery.revision_slot(order.id, db=db, actor=actor)['data']['id'] == world.slot.id
    with pytest.raises(DomainError) as denied:
        delivery.revision_slot(order.id, db=db, actor=Actor())
    assert denied.value.status == 404
    settle(db, order, Actor(staff_id=staff_factory().id, staff_role='ADMIN', capabilities={'*'}))
    assert order.confirmed_slot_id == world.slot.id and world.slot.occupied == 1


@pytest.mark.parametrize('condition,code', [
    ('full', 'SLOT_FULL'), ('sealed', 'SLOT_SEALED'), ('disabled', 'SLOT_DISABLED'),
    ('ended', 'SLOT_WINDOW_ENDED'), ('expired', 'ORDER_EXPIRED'), ('late', 'SLOT_CUTOFF'),
    ('different', 'SLOT_CUTOFF'), ('published', 'SLOT_BATCH_CLOSED'),
])
def test_revise_cutoff_exception_only_for_eligible_original_request(db, world, monkeypatch, condition, code):
    from app import commerce, delivery
    from app.delivery_plan import group_for_slot_campus, regular_batch_for_group
    from test_delivery_closed_loop import configured_slot

    order, actor, body = revision_after_cutoff(db, world)
    now = world.slot.cutoff_at
    if condition == 'full':
        world.slot.occupied = world.slot.capacity
    elif condition == 'sealed':
        world.slot.sealed_at = now
    elif condition == 'disabled':
        world.slot.enabled = False
    elif condition == 'ended':
        world.slot.starts_at = now - timedelta(hours=1)
        world.slot.ends_at = now
    elif condition == 'expired':
        order.close_at = now
    elif condition == 'late':
        order.created_at = now
    elif condition == 'different':
        other = configured_slot(db, campus=world.campus)
        other.cutoff_at = now
        body.slot_id = other.id
    elif condition == 'published':
        group = group_for_slot_campus(db, world.slot, world.campus)
        regular_batch_for_group(db, group, world.slot, world.campus).status = 'PUBLISHED'
    db.commit()
    monkeypatch.setattr(commerce, 'utcnow', lambda: now)
    monkeypatch.setattr(delivery, 'utcnow', lambda: now)
    with pytest.raises(DomainError) as error:
        commerce.revise_order(order.id, body, db=db, actor=actor)
    assert error.value.code == code
    assert order.content_revision == 1
    if condition != 'different':
        assert delivery.revision_slot(order.id, db=db, actor=actor)['data'] is None


def test_last_slot_cutoff_allows_only_authorized_revision_uploads(db, world, admin_client, monkeypatch):
    from app import media, readiness
    from app.config import get_config
    from test_setup import fresh, configure
    order, actor, _ = revision_after_cutoff(db, world)
    row = fresh(db, claimed=True)
    row.completed = True
    configure(db, deliveryEnabled=True, pickupEnabled=False, acceptingOrders=True)
    prices = get_config(db, 'prices')
    prices.data = {**prices.data, 'delivery': 0}
    db.commit()
    monkeypatch.setattr(readiness, 'utcnow', lambda: world.slot.cutoff_at)
    assert readiness.evaluate(db, row).state == 'NO_SLOTS'
    with pytest.raises(DomainError):
        media._require_file_processing_open(db)
    with pytest.raises(DomainError):
        media._require_file_processing_open(db, Actor(), order.id)
    media._require_file_processing_open(db, actor, order.id)
    world.slot.sealed_at = world.slot.cutoff_at
    db.commit()
    with pytest.raises(DomainError):
        media._require_file_processing_open(db, actor, order.id)


def test_delivery_only_revision_through_upload_preparation_and_submission(
        db, admin_client, client, client_factory, api):
    import hashlib
    from app.models import Principal
    from test_media import (_headers, guest, make_pdf, make_pending_order, preparation_payload,
                            process_asset, process_preparation, seed_config, upload)
    from test_setup import configure, fresh

    seed_config(db, prices={'bwSingle': 10, 'bwDuplex': 8, 'delivery': 0, 'photo': 100})
    guest(client)
    principal = db.scalar(select(Principal).where(Principal.account_id.is_(None)))
    graph = make_pending_order(db, principal)
    order, slot = graph.order, graph.slot
    campus = Campus(name='东区', selection_enabled=True)
    db.add(campus)
    db.flush()
    slot.campus_id = graph.location.campus_id = campus.id
    order.created_at = utcnow() - timedelta(minutes=5)
    slot.open_at, slot.cutoff_at = order.created_at - timedelta(hours=1), utcnow() - timedelta(minutes=1)
    slot.starts_at = utcnow() + timedelta(minutes=15)
    slot.date = slot.starts_at.date().isoformat()
    db.commit()
    row = fresh(db, claimed=True)
    row.completed = True
    configure(db, deliveryEnabled=True, pickupEnabled=False, acceptingOrders=True)
    from app.readiness import evaluate
    assert [c.label for c in evaluate(db, row).checks if c.status == 'BLOCK'] == ['配送']
    assert client.get('/api/v1/public/config').json()['data']['serviceState'] == 'NO_SLOTS'
    path = f'/orders/{order.id}/revision-slot'
    assert api(client, path, method='GET').json()['data']['id'] == slot.id
    assert api(guest(client_factory()), path, method='GET').status_code == 404

    pdf = make_pdf()
    assert upload(client, pdf).status_code == 409
    direct = upload(client, pdf, revisionOrderId=order.id)
    assert direct.status_code == 200, direct.text
    pdf = make_pdf(3)
    sha = hashlib.sha256(pdf).hexdigest()
    opened = api(client, '/upload-sessions', {'name': 'changed.pdf', 'totalBytes': len(pdf),
                                               'sha256': sha, 'revisionOrderId': order.id})
    assert opened.status_code == 200, opened.text
    base = '/upload-sessions/' + opened.json()['data']['id']
    chunk = client.put('/api/v1' + base + '/chunks?offset=0', content=pdf,
                       headers={**_headers(client), 'Content-Type': 'application/octet-stream'})
    assert chunk.status_code == 200, chunk.text
    completed = api(client, base + '/complete', {'sha256': sha})
    assert completed.status_code == 200, completed.text
    asset_id = completed.json()['data']['assetId']
    process_asset(db, asset_id)
    payload = preparation_payload(asset_id, 3)
    payload.update(replacesOrderId=order.id, expectedOrderVersion=order.version)
    prepared = api(client, '/preparations', payload)
    assert prepared.status_code == 200, prepared.text
    prep_id = prepared.json()['data']['id']
    process_preparation(db, prep_id)
    view = api(client, f'/preparations/{prep_id}', method='GET').json()['data']
    assert view['status'] == 'READY', view
    response = api(client, f'/orders/{order.id}/revisions', {
        'expectedVersion': order.version, 'preparationId': prep_id, 'quoteId': view['quote']['id'],
        'previewAcks': [{'artifactId': a['id'], 'sha256': a['sha256']} for a in view['artifacts']],
        'contact': {'wechatNickname': '修改文件', 'phone': '13800000000'},
        'locationId': graph.location.id, 'slotId': slot.id})
    assert response.status_code == 200, response.text
    revised = response.json()['data']['order']
    assert revised['slotId'] == slot.id and revised['totalCents'] == view['quote']['totalCents']
    assert revised['contentRevision'] == 2 and revised['status'] == 'PENDING_CONFIRMATION'
