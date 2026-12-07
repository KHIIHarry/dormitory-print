from email import message_from_string
from email.policy import default
from io import BytesIO

import pytest
from PIL import Image
from sqlalchemy import select

from app.models import Asset, ConfigSection, DeliveryNotice, EmailJob, Preparation, Quote, utcnow
from test_mail import seed_mail_config, settings_allow_local, smtp_server
from test_media import (
    PRICES, guest, make_pdf, make_pending_order, preparation_payload,
    process_asset, process_preparation, seed_config, upload,
)


APP_MODULES = ['auth', 'media', 'growth', 'mail', 'maintenance']


def test_first_pickup_quote_works_without_delivery_price(db, client, api):
    seed_config(db, prices={**PRICES, 'delivery': None})
    guest(client)
    uploaded = upload(client, make_pdf(2)).json()['data']
    process_asset(db, uploaded['assetId'])
    response = api(client, '/preparations', {
        **preparation_payload(uploaded['assetId'], 2), 'fulfillmentMethod': 'PICKUP',
    })
    assert response.status_code == 200, response.text
    preparation_id = response.json()['data']['id']
    process_preparation(db, preparation_id)
    result = client.get(f'/api/v1/preparations/{preparation_id}').json()['data']
    assert result['status'] == 'READY', result
    quote = result['quote']
    assert quote['fulfillmentMethod'] == 'PICKUP'
    assert quote['deliveryFeeCents'] == 0
    assert quote['totalCents'] == quote['subtotalCents'] - quote['discountCents']
    assert db.get(Preparation, preparation_id).input['fulfillmentMethod'] == 'PICKUP'
    assert db.get(Quote, quote['id']).data['fulfillmentMethod'] == 'PICKUP'

    requote_url = f'/preparations/{preparation_id}/requote'
    rejected = api(client, requote_url, {'fulfillmentMethod': 'DELIVERY'})
    assert rejected.status_code == 422, rejected.text
    omitted = api(client, requote_url, {})
    assert omitted.status_code == 200, omitted.text
    assert omitted.json()['data']['fulfillmentMethod'] == 'PICKUP'
    prices = db.scalar(select(ConfigSection).where(ConfigSection.section == 'prices'))
    prices.data = {**prices.data, 'delivery': 17}
    db.commit()
    delivery = api(client, requote_url, {'fulfillmentMethod': 'DELIVERY'})
    assert delivery.status_code == 200, delivery.text
    assert delivery.json()['data']['deliveryFeeCents'] == 17
    assert delivery.json()['data']['fulfillmentMethod'] == 'DELIVERY'
    db.expire_all()
    assert db.get(Preparation, preparation_id).input['fulfillmentMethod'] == 'DELIVERY'


def test_explicit_fulfillment_config_keeps_file_processing_independent(db, client):
    seed_config(db, services={'serviceEnabled': False, 'maxMb': 20, 'formats': ['pdf']})
    guest(client)
    legacy = upload(client, make_pdf())
    assert legacy.status_code == 503, legacy.text
    fulfillment = ConfigSection(section='fulfillment', data={'acceptingOrders': False})
    db.add(fulfillment)
    db.commit()
    enabled = upload(client, make_pdf())
    assert enabled.status_code == 200, enabled.text
    workflow = db.scalar(select(ConfigSection).where(ConfigSection.section == 'workflow'))
    workflow.data = {**workflow.data, 'pauses': {'fileProcessing': True}}
    db.commit()
    paused = upload(client, make_pdf())
    assert paused.status_code == 503, paused.text


def test_pickup_photo_is_public_only_when_published(db, admin_client, client_factory, api):
    seed_config(db)
    png = BytesIO()
    Image.new('RGB', (40, 30), 'tan').save(png, 'PNG')
    args = (png.getvalue(), 'pickup.png', 'image/png', 'PUBLIC_PICKUP_PHOTO')
    visitor = client_factory()
    guest(visitor)
    rejected = upload(visitor, *args)
    assert rejected.status_code == 401, rejected.text
    response = upload(admin_client, *args)
    assert response.status_code == 200, response.text
    asset = response.json()['data']
    assert asset['status'] == 'READY'
    assert admin_client.get(asset['url']).status_code == 200
    assert visitor.get(asset['url']).status_code == 404
    invalid = upload(admin_client, make_pdf(1), purpose='PUBLIC_PICKUP_PHOTO')
    assert invalid.status_code == 415, invalid.text

    config = db.scalar(select(ConfigSection).where(ConfigSection.section == 'fulfillment'))
    if config is None:
        config = ConfigSection(section='fulfillment', data={})
        db.add(config)
    config.data = {**(config.data or {}), 'pickup': {'photoAssetId': asset['assetId']}}
    db.commit()
    published = visitor.get(asset['url'])
    assert published.status_code == 200, published.text
    assert published.content == png.getvalue()
    published_asset = db.get(Asset, asset['assetId'])
    trashed = api(admin_client, '/admin/trash', {
        'targetType': 'ASSET', 'targetId': published_asset.id,
        'expectedVersion': published_asset.version, 'reason': '尝试清理使用中的照片',
    })
    assert trashed.status_code == 409 and trashed.json()['error']['code'] == 'TRASH_BLOCKED'
    config.data = {**config.data, 'pickup': {'photoAssetId': None}}
    db.commit()
    assert visitor.get(asset['url']).status_code == 404


def test_historical_pickup_photo_requires_order_access(db, admin_client, customer_client, client_factory, api):
    seed_config(db)
    png = BytesIO()
    Image.new('RGB', (40, 30), 'tan').save(png, 'PNG')
    reply = upload(admin_client, png.getvalue(), 'pickup.png', 'image/png', 'PUBLIC_PICKUP_PHOTO')
    asset = reply.json()['data']
    order = _pickup_order(db, customer_client.account)
    order.data = {
        **order.data, 'pickupSnapshot': {**order.data['pickupSnapshot'], 'photoAssetId': asset['assetId']},
    }
    db.commit()
    assert customer_client.get(asset['url']).content == png.getvalue()
    unrelated_client = guest(client_factory())
    assert unrelated_client.get(asset['url']).status_code == 404
    historical_asset = db.get(Asset, asset['assetId'])
    trashed = api(admin_client, '/admin/trash', {
        'targetType': 'ASSET', 'targetId': historical_asset.id,
        'expectedVersion': historical_asset.version, 'reason': '尝试清理订单使用中的照片',
    })
    assert trashed.status_code == 409 and trashed.json()['error']['code'] == 'TRASH_BLOCKED'


def _pickup_order(db, account):
    from app.models import Principal

    order = make_pending_order(db, db.get(Principal, account.principal_id),
                               checkout_account=account).order
    order.fulfillment_method = 'PICKUP'
    order.location_id = None
    order.requested_slot_id = None
    order.status = 'READY_FOR_PICKUP'
    order.packing_status = 'PACKED'
    order.data = {
        **order.data, 'pickupReadyAt': utcnow().isoformat(), 'pickupSnapshot': {
            'locationId': 'test-point', 'address': '文印室东门', 'hours': '每日 09:00–22:00',
        },
    }
    db.commit()
    return order


def test_replacement_preparation_inherits_and_keeps_pickup_method(db, customer_client, api):
    seed_config(db)
    order = _pickup_order(db, customer_client.account)
    order.status = 'PENDING_CONFIRMATION'
    db.commit()
    uploaded = upload(customer_client, make_pdf(2)).json()['data']
    process_asset(db, uploaded['assetId'])
    payload = {
        **preparation_payload(uploaded['assetId'], 2),
        'replacesOrderId': order.id,
        'expectedOrderVersion': order.version,
    }
    rejected = api(customer_client, '/preparations', {**payload, 'fulfillmentMethod': 'DELIVERY'})
    assert rejected.status_code == 409, rejected.text
    created = api(customer_client, '/preparations', payload)
    assert created.status_code == 200, created.text
    preparation_id = created.json()['data']['id']
    process_preparation(db, preparation_id)
    assert db.get(Preparation, preparation_id).input['fulfillmentMethod'] == 'PICKUP'
    rejected = api(customer_client, f'/preparations/{preparation_id}/requote',
                   {'fulfillmentMethod': 'DELIVERY'})
    assert rejected.status_code == 409, rejected.text


def test_pickup_mail_persists_and_retries_once_to_current_verified_owner(
    db, account_factory, smtp_server, settings_allow_local,
):
    from app.growth import delivery_notice_summary, notify_pickup_ready, recover_delivery_notices
    from app.mail import order_email_jobs, process_email_job

    owner = account_factory(email='pickup-owner@example.test')
    order = _pickup_order(db, owner)
    notice = notify_pickup_ready(db, order)
    assert notice.status == 'PENDING'
    assert notice.last_error == 'EMAIL_SERVICE_UNAVAILABLE'
    assert notice.email_job_id is None
    assert delivery_notice_summary(db, order.id)[0]['status'] == 'PENDING'
    db.commit()

    smtp_state, port = smtp_server
    seed_mail_config(db, port)
    assert recover_delivery_notices(db) == 1
    assert notify_pickup_ready(db, order).id == notice.id
    assert recover_delivery_notices(db) == 0
    assert len(list(db.scalars(select(EmailJob)))) == 1
    process_email_job(db, notice.email_job_id)
    process_email_job(db, notice.email_job_id)
    db.commit()
    assert notice.status == 'ACCEPTED'
    assert order_email_jobs(db, order.id)[0].status == 'SMTP_ACCEPTED'
    assert len(smtp_state.messages) == 1
    assert smtp_state.messages[0]['to'] == [owner.email]
    message = message_from_string(smtp_state.messages[0]['data'], policy=default)
    for preference in ('plain', 'html'):
        content = message.get_body(preferencelist=(preference,)).get_content()
        assert order.pickup_code in content
        assert '文印室东门' in content
        assert '每日 09:00–22:00' in content
        assert '自行核对资料袋上的提取码，确认无误后取走' in content


def test_pickup_mail_retries_to_current_owner_after_email_is_verified(
    db, account_factory, smtp_server, settings_allow_local,
):
    from app.growth import delivery_notice_summary, notify_pickup_ready, retry_delivery_notice
    from app.mail import process_email_job

    checkout_account = account_factory()
    current_owner = account_factory(verified=False)
    order = _pickup_order(db, checkout_account)
    order.owner_account_id = current_owner.id
    db.flush()
    assert notify_pickup_ready(db, order).status == 'NO_EMAIL'
    notice = db.scalar(select(DeliveryNotice).where(DeliveryNotice.order_id == order.id))
    assert not notice.recipient
    assert notice.last_error == 'NO_VERIFIED_EMAIL'
    rows = delivery_notice_summary(db, order.id)
    assert [(row['kind'], row['status']) for row in rows] == [('PICKUP_READY', 'NO_EMAIL')]
    assert db.scalar(select(EmailJob)) is None

    smtp_state, port = smtp_server
    seed_mail_config(db, port)
    current_owner.status = 'ACTIVE'
    current_owner.verified_at = utcnow()
    db.commit()

    retry_delivery_notice(db, notice)
    assert notice.recipient == current_owner.email
    assert notice.recipient != checkout_account.email
    process_email_job(db, notice.email_job_id)
    assert notice.status == 'ACCEPTED'
    assert [delivery['to'] for delivery in smtp_state.messages] == [[current_owner.email]]


def test_pickup_payment_and_staff_mail_identify_collection_method(
    db, account_factory, staff_factory, smtp_server, settings_allow_local,
):
    from app.core import unseal
    from app.growth import notify_admin_order_created, notify_payment_success

    seed_mail_config(db, smtp_server[1])
    owner = account_factory()
    staff_factory(email='orders@example.test', email_verified=True, capabilities=['orders.manage'])
    order = _pickup_order(db, owner)
    payment = notify_payment_success(db, order)
    staff, = notify_admin_order_created(db, order)
    for job in (payment, staff):
        payload = unseal(job.protected_payload)
        for part in ('textBody', 'htmlBody'):
            assert '自取 · 文印室东门' in payload[part]
            assert '配送' not in payload[part]


@pytest.mark.parametrize('change', ['unpacked', 'repacked', 'collected', 'owner', 'email'])
def test_pickup_mail_cancels_stale_job(
    db, account_factory, smtp_server, settings_allow_local, change,
):
    from app.growth import notify_pickup_ready
    from app.mail import process_email_job

    owner = account_factory()
    order = _pickup_order(db, owner)
    smtp_state, port = smtp_server
    seed_mail_config(db, port)
    notice = notify_pickup_ready(db, order)
    db.commit()
    if change == 'unpacked':
        order.status = 'PENDING_PRINT'
        order.packing_status = 'READY'
    elif change == 'repacked':
        order.data = {**order.data, 'pickupReadyAt': utcnow().isoformat()}
    elif change == 'collected':
        order.status = 'PICKED_UP'
    elif change == 'owner':
        order.owner_account_id = account_factory().id
    else:
        owner.email = 'new-email@example.test'
    db.commit()
    process_email_job(db, notice.email_job_id)
    assert notice.status == 'CANCELLED'
    assert db.get(EmailJob, notice.email_job_id).protected_payload is None
    assert smtp_state.messages == []
