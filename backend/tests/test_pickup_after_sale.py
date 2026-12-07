from sqlalchemy import func, select

from app.models import EmailJob, Order
from test_mail import seed_mail_config, settings_allow_local, smtp_server
from test_production import _commerce_real, _run_real_to_packed, _settle_real


APP_MODULES = [
    'auth', 'commerce', 'delivery', 'growth', 'mail', 'media', 'production',
    'after_sales', 'supplementary', 'payroll', 'benefits',
]


def test_pickup_rework_is_announced_only_after_handoff_block_clears(
    db, admin_client, customer_client, api, tmp_path, smtp_server, settings_allow_local,
):
    owner = customer_client.account
    seed_mail_config(db, smtp_server[1])
    seed = _commerce_real(db, tmp_path, pages=1)
    order = seed.order
    order.fulfillment_method = 'PICKUP'
    order.owner_account_id = owner.id
    order.location_id = None
    order.requested_slot_id = None
    order.data = {**order.data, 'pickupSnapshot': {'address': '东区文印室'}}
    db.commit()

    def pickup_mail_count():
        return db.scalar(select(func.count(EmailJob.id)).where(EmailJob.template_key == 'PICKUP_READY'))

    def write(path, body):
        response = api(admin_client, path, body)
        assert response.status_code == 200, response.text
        db.expire_all()
        return response.json()['data']

    _settle_real(api, admin_client, order)
    packed = _run_real_to_packed(api, admin_client, db, seed, 'pickup-original')
    assert pickup_mail_count() == 1
    confirm_path = f'/courier/pickups/{order.id}/confirm'
    picked = write(confirm_path, {'expectedVersion': packed['version']})
    assert picked['status'] == 'PICKED_UP'
    case = write(f'/admin/orders/{order.id}/after-sales', {
        'expectedVersion': picked['version'], 'responsibility': 'MERCHANT',
        'solution': 'REPRINT', 'reason': '原单缺页，需要重做',
    })
    case_path = f"/admin/after-sales/{case['id']}"
    case = write(f'{case_path}/review', {
        'expectedVersion': case['version'], 'decision': 'APPROVE', 'reason': '已核实缺页',
    })
    attempt = write(f'/admin/print-tasks/{seed.task.id}/reprints', {
        'expectedVersion': order.version, 'mode': 'WHOLE', 'reason': '重做缺页资料',
    })
    write(f"/admin/print-attempts/{attempt['attemptId']}/result", {
        'expectedVersion': order.version, 'outcome': 'COMPLETED',
    })
    packed = write(f'/admin/orders/{order.id}/pack', {
        'expectedVersion': order.version, 'checklistVersion': order.content_revision,
        'checks': [{'fileId': seed.file.id, 'confirmed': True}],
    })
    assert packed['packingStatus'] == 'PACKED'
    assert packed['status'] == 'PENDING_PRINT'
    customer_order = customer_client.get(f'/api/v1/orders/{order.id}')
    assert customer_order.status_code == 200, customer_order.text
    assert customer_order.json()['data']['status'] == 'PENDING_PRINT'
    assert pickup_mail_count() == 1
    queue = api(admin_client, '/courier/pickups?status=READY_FOR_PICKUP', method='GET')
    assert queue.json()['data']['items'] == []
    blocked = api(admin_client, confirm_path, {'expectedVersion': packed['version']})
    assert blocked.status_code == 409, blocked.text

    case = write(f'{case_path}/reprint-ready', {
        'expectedVersion': case['version'], 'reason': '已核对重做内容',
    })
    assert db.get(Order, order.id).status == 'READY_FOR_PICKUP'
    assert pickup_mail_count() == 2
    queue = api(admin_client, '/courier/pickups?status=READY_FOR_PICKUP', method='GET')
    item, = queue.json()['data']['items']
    assert item['id'] == order.id
    assert item['pickedUpAt'] is None
    picked_again = write(confirm_path, {'expectedVersion': item['version']})
    assert picked_again['pickedUpAt'] > picked['pickedUpAt']
    completed = write(f'{case_path}/complete', {
        'expectedVersion': case['version'], 'reason': '已领取重做资料',
    })
    assert completed['status'] == 'COMPLETED'
