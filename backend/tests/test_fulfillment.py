from app.config import get_config


APP_MODULES = [
    'auth', 'commerce', 'delivery', 'growth', 'mail', 'media', 'production',
    'after_sales', 'supplementary', 'payroll', 'benefits',
]


def test_fulfillment_defaults_migrate_pause_and_disable_when_both_off(db, admin_client, api):
    old = get_config(db, 'announcement')
    old.data = {**old.data, 'serviceEnabled': True}
    workflow = get_config(db, 'workflow')
    workflow.data = {**workflow.data, 'pauses': {**workflow.data['pauses'], 'newOrders': True}}
    db.commit()

    response = admin_client.get('/api/v1/admin/config/fulfillment')
    assert response.status_code == 200, response.text
    settings = response.json()['data']
    assert settings['deliveryEnabled'] and settings['pickupEnabled']
    assert not settings['pickupAvailable'] and not settings['acceptingOrders']

    response = api(admin_client, '/admin/config/fulfillment', {
        'expectedVersion': settings['version'], 'acceptingOrders': True,
        'deliveryEnabled': False, 'pickupEnabled': False,
        'pickup': {'address': '  东校区一楼自取架  ', 'hours': '09:00–18:00'},
    }, method='PATCH')
    assert response.status_code == 200, response.text
    settings = response.json()['data']
    public = admin_client.get('/api/v1/public/config').json()['data']
    assert settings['acceptingOrders'] and not public['serviceEnabled']
    assert public['fulfillment']['pickup']['address'] == '东校区一楼自取架'

    response = api(admin_client, '/admin/config/fulfillment', {
        'expectedVersion': settings['version'], 'acceptingOrders': True,
        'deliveryEnabled': False, 'pickupEnabled': True,
        'pickup': {'address': '东校区一楼自取架', 'hours': '09:00–18:00'},
    }, method='PATCH')
    assert response.status_code == 200, response.text
    public = admin_client.get('/api/v1/public/config').json()['data']
    assert public['serviceEnabled'] and public['fulfillment']['pickupAvailable']


def test_guest_self_pickup_checkout_settlement_packing_and_staff_registration(
        db, api, client, app, admin_client, staff_factory):
    from sqlalchemy import select
    from app.core import Actor, actor_dep
    from app.models import DeliveryAssignment, DeliveryProof, Order, OrderFile, PrintTask
    from test_delivery_closed_loop import make_world

    world = make_world(db)
    settings = admin_client.get('/api/v1/admin/config/fulfillment').json()['data']
    response = api(admin_client, '/admin/config/fulfillment', {
        'expectedVersion': settings['version'], 'acceptingOrders': True,
        'deliveryEnabled': False, 'pickupEnabled': True,
        'pickup': {'locationId': world.location.id, 'address': '东区一号楼自取架'},
    }, method='PATCH')
    assert response.status_code == 200, response.text
    world.prep.input = {**world.prep.input, 'fulfillmentMethod': 'PICKUP'}
    world.quote.data = {**world.quote.data, 'fulfillmentMethod': 'PICKUP'}
    db.commit()

    def as_guest():
        return Actor(principal_id=world.principal.id, guest_principal_id=world.principal.id)

    def as_staff(staff):
        return Actor(staff_id=staff.id, staff_role=staff.role, capabilities=set(staff.capabilities or []))

    try:
        app.dependency_overrides[actor_dep] = as_guest
        body = {
            'preparationId': world.prep.id, 'quoteId': world.quote.id,
            'previewAcks': [{'artifactId': world.artifact.id, 'sha256': world.artifact.sha256}],
            'contact': {'wechatNickname': '游客客户', 'phone': '13800000000'},
            'fulfillmentMethod': 'PICKUP',
        }
        wrong = api(client, '/orders', {**body, 'fulfillmentMethod': 'DELIVERY'})
        assert wrong.status_code == 409 and wrong.json()['error']['code'] == 'FULFILLMENT_QUOTE_CHANGED'
        submitted = api(client, '/orders', body)
        assert submitted.status_code == 200, submitted.text
        order = submitted.json()['data']['order']
        assert order['fulfillmentMethod'] == 'PICKUP' and order['accessKind'] == 'GUEST_OWNER'
        assert order['pickupSnapshot']['address'] == '东区一号楼自取架'
        assert order['locationId'] is order['requestedSlotId'] is order['arrangement'] is None
        assert 'DELIVERY_PROOF_VIEW' not in order['allowedActions']

        denied = api(client, '/courier/pickups', method='GET')
        assert denied.status_code == 401, denied.text
        app.dependency_overrides[actor_dep] = lambda: as_staff(admin_client.staff)
        settings = admin_client.get('/api/v1/admin/config/fulfillment').json()['data']
        closed = api(admin_client, '/admin/config/fulfillment', {
            'expectedVersion': settings['version'], 'acceptingOrders': True,
            'deliveryEnabled': False, 'pickupEnabled': False,
            'pickup': {'address': '改为另一处自取点'},
        }, method='PATCH')
        assert closed.status_code == 200, closed.text
        filtered = api(admin_client, '/admin/orders?fulfillmentMethod=PICKUP', method='GET')
        assert [item['id'] for item in filtered.json()['data']['items']] == [order['id']]
        settled = api(admin_client, f"/admin/orders/{order['id']}/confirm-payment", {
            'expectedVersion': order['version'], 'contentRevision': order['contentRevision'],
            'quoteId': order['currentQuoteId'], 'receivedCents': order['totalCents'],
            'settlementKind': 'CASH_MANUAL', 'note': '已经核对付款',
        })
        assert settled.status_code == 200, settled.text
        order = settled.json()['data']
        assert order['status'] == 'PENDING_PRINT'
        db.expire_all()
        assert world.slot.occupied == 0
        assert db.scalar(select(DeliveryAssignment.id).where(DeliveryAssignment.order_id == order['id'])) is None

        file = db.scalar(select(OrderFile).where(OrderFile.order_id == order['id']))
        task = db.scalar(select(PrintTask).where(PrintTask.order_id == order['id']))
        task.status = 'COMPLETED'
        db.commit()
        packed = api(admin_client, f"/admin/orders/{order['id']}/pack", {
            'expectedVersion': order['version'], 'checklistVersion': order['contentRevision'],
            'checks': [{'fileId': file.id, 'confirmed': True}],
        })
        assert packed.status_code == 200, packed.text
        assert packed.json()['data']['status'] == 'READY_FOR_PICKUP'
        staff = staff_factory(role='COURIER')
        app.dependency_overrides[actor_dep] = lambda: as_staff(staff)
        queue = api(client, '/courier/pickups?status=READY_FOR_PICKUP', method='GET')
        assert queue.status_code == 200, queue.text
        item = queue.json()['data']['items'][0]
        assert item['id'] == order['id'] and item['fileCount'] == 1
        assert item['pickupSnapshot']['address'] == '东区一号楼自取架'
        assert queue.json()['data']['counts'] == {'ready': 1, 'pickedUp': 0}
        assert 'phone' not in item and 'files' not in item
        confirm_path = f"/courier/pickups/{item['id']}/confirm"
        stale = api(client, confirm_path, {'expectedVersion': item['version'] - 1})
        assert stale.status_code == 409, stale.text
        confirmed = api(client, confirm_path, {'expectedVersion': item['version']})
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()['data']['status'] == 'PICKED_UP'
        db.expire_all()
        assert db.get(Order, item['id']).status == 'PICKED_UP'
        assert db.scalar(select(DeliveryProof.id).where(DeliveryProof.order_id == item['id'])) is None
    finally:
        app.dependency_overrides.pop(actor_dep, None)
