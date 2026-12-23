"""Real HTTP / PostgreSQL contracts for private delivery receipts."""
from datetime import datetime
from hashlib import sha256
from io import BytesIO

import pytest
from PIL import Image
from sqlalchemy import select

from app.media import _storage_path
from app.models import Asset, DeliveryProof, Location
from tests.test_batch_delivery import _batch, _body, _customer_client, _post, _staff_client
from tests.test_delivery import make_courier, make_ready_order, _proof_body
from tests.test_media import upload

APP_MODULES = ["delivery", "production", "auth", "growth", "mail", "media", "maintenance"]


def _capture(db, client, assignment, size=(720, 1280), **extra):
    raw = BytesIO()
    Image.new('RGB', size, '#f8f6f3').save(raw, format='JPEG', comment=b'private camera data')
    response = upload(client, raw.getvalue(), 'delivery-123.jpg', 'image/jpeg',
                      purpose='DELIVERY_PROOF', deliveryAssignmentId=assignment.id, **extra)
    assert response.status_code == 200, response.text
    return db.get(Asset, response.json()['data']['assetId']), raw.getvalue()


def test_offline_capture_time_is_sealed_and_bound_to_retries(
        db, api, admin_client, client_factory, staff_factory, monkeypatch):
    from app import delivery_watermark
    courier = make_courier(staff_factory)
    client = _staff_client(client_factory, db, courier)
    order = make_ready_order(db)
    _, (assignment,) = _batch(db, api, admin_client, courier, [order])
    capture = '2026-10-30T19:01:02+08:00'
    key = 'e6b22fb2-bccd-455f-b582-139c60a942fd'
    photo, raw = _capture(db, client, assignment, deviceCapturedAt=capture, key=key)
    assert photo.data['deviceCapturedAt'] == '2026-10-30T11:01:02+00:00'
    replay, _ = _capture(db, client, assignment, deviceCapturedAt=capture, key=key)
    assert replay.id == photo.id

    def retry(value, upload_key=None):
        return upload(client, raw, 'delivery-123.jpg', 'image/jpeg', purpose='DELIVERY_PROOF',
                      deliveryAssignmentId=assignment.id, deviceCapturedAt=value, key=upload_key)

    assert retry('2026-10-30T19:01:03+08:00', key).status_code == 409
    assert retry('2026-10-30T19:01:02').status_code == 422
    response = api(client, f'/courier/orders/{order.id}/proof', _proof_body(order, assignment, photo))
    assert response.status_code == 200, response.text
    delivered = datetime.fromisoformat(response.json()['data']['proof']['deliveredAt'])
    lines = []
    original = delivery_watermark.ImageDraw.ImageDraw.text

    def record_line(draw, xy, text, *args, **kwargs):
        lines.append(text)
        return original(draw, xy, text, *args, **kwargs)

    monkeypatch.setattr(delivery_watermark.ImageDraw.ImageDraw, 'text', record_line)
    url = f'/api/v1/assets/{photo.id}/content'
    assert delivery_watermark.verify_export(client.get(url).content)
    local = delivered.astimezone(delivery_watermark.ZoneInfo('Asia/Shanghai'))
    assert lines[1:5] == ['设备拍摄', '2026-10-30 19:01:02', '服务器确认', local.strftime('%Y-%m-%d %H:%M:%S')]
    db.refresh(photo)
    photo.data = {**photo.data, 'deviceCapturedAt': '2026-10-30T10:01:02+00:00'}
    db.commit()
    assert client.get(url).status_code == 409


@pytest.mark.parametrize('size', [(720, 1280), (1280, 720)])
def test_private_watermark_and_file_authentication(
        db, api, admin_client, client_factory, staff_factory, account_factory, size):
    courier = make_courier(staff_factory)
    client = _staff_client(client_factory, db, courier)
    owner = account_factory()
    order = make_ready_order(db)
    order.principal_id, order.owner_account_id = owner.principal_id, owner.id
    _, (assignment,) = _batch(db, api, admin_client, courier, [order], building_name='图书馆南门')
    photo, raw = _capture(db, client, assignment, size=size)
    url = f'/api/v1/assets/{photo.id}/content'
    assert client.get(url).content == raw
    body = _proof_body(order, assignment, photo)
    response = api(client, f'/courier/orders/{order.id}/proof', body)
    assert response.status_code == 200, response.text
    proof = response.json()['data']['proof']
    result = client.get(url)
    assert result.status_code == 200, result.text
    assert result.content != raw
    assert result.headers['content-type'] == 'image/jpeg'
    assert 'no-store' in result.headers['cache-control']
    assert result.headers['etag'] == f'"{sha256(result.content).hexdigest()}"'
    assert 'private camera data' not in str(result.content)
    image = Image.open(BytesIO(result.content))
    assert image.size == size
    assert min(image.getpixel((100, 100))) > 220
    assert max(image.getpixel((10, image.height - 4))) < 160
    from app.delivery_watermark import verify_export
    receipt = verify_export(result.content)
    assert receipt and receipt in result.headers['x-delivery-receipt']
    assert not verify_export(raw)
    assert not verify_export(result.content + b'edit')
    edited = bytearray(result.content)
    edited[-200] ^= 1
    assert not verify_export(bytes(edited))
    assert not verify_export(result.content.replace(receipt.encode(), b'F' * len(receipt)))
    db.expire_all()
    stamp = db.get(Asset, photo.id).data['deliveryStamp']
    assert '图书馆南门' in stamp['place']
    assert stamp['deliveredAt'] == db.get(DeliveryProof, proof['id']).data['serverDeliveredAt']
    assert datetime.fromisoformat(stamp['deliveredAt']) == datetime.fromisoformat(proof['deliveredAt'])
    db.get(Location, order.location_id).name = '改名后的地点'
    db.commit()
    for reader in (admin_client, _customer_client(client_factory, db, owner)):
        assert reader.get(url).content == result.content
        assert int(reader.head(url).headers['content-length']) == len(result.content)
        partial = reader.get(url, headers={'Range': 'bytes=80-145'})
        assert partial.status_code == 206 and partial.content == result.content[80:146]
    assert _customer_client(client_factory, db, account_factory()).get(url).status_code == 404


def test_missing_upload_seal_cannot_issue_a_receipt(
        db, api, admin_client, client_factory, staff_factory):
    courier = make_courier(staff_factory)
    client = _staff_client(client_factory, db, courier)
    order = make_ready_order(db)
    _, (assignment,) = _batch(db, api, admin_client, courier, [order])
    photo, _ = _capture(db, client, assignment)
    assert photo.data['proofSourceMac']
    photo.data = {key: value for key, value in photo.data.items() if key != 'proofSourceMac'}
    db.commit()
    response = api(client, f'/courier/orders/{order.id}/proof', _proof_body(order, assignment, photo))
    assert response.status_code == 409, response.text
    assert response.json()['error']['code'] == 'PROOF_INTEGRITY_FAILED'
    assert db.scalar(select(DeliveryProof)) is None


def test_shared_images_one_timestamp_distinct_receipts_and_tamper_detection(
        db, api, admin_client, client_factory, staff_factory):
    courier = make_courier(staff_factory)
    client = _staff_client(client_factory, db, courier)
    orders = [make_ready_order(db), make_ready_order(db)]
    batch, assignments = _batch(db, api, admin_client, courier, orders)
    first, raw = _capture(db, client, assignments[0])
    second, _ = _capture(db, client, assignments[0])
    body = _body(orders, assignments, first)
    body['photoAssetIds'] = [first.id, second.id]
    path = _storage_path(second.storage_key)
    path.write_bytes(raw + b'bad')
    denied = _post(api, client, batch, body)
    assert denied.status_code == 409, denied.text
    assert db.scalar(select(DeliveryProof)) is None
    path.write_bytes(raw)
    response = _post(api, client, batch, body)
    assert response.status_code == 200, response.text
    proofs = response.json()['data']['proofs']
    assert len({p['deliveredAt'] for p in proofs}) == 1
    urls = [f'/api/v1/assets/{asset.id}/content' for asset in (first, second)]
    results = [client.get(url) for url in urls]
    assert all(r.status_code == 200 for r in results)
    assert len({r.headers['x-delivery-receipt'] for r in results}) == 2
    path.write_bytes(raw + b'bad')
    assert client.get(urls[1], headers={'Range': 'bytes=0-8'}).status_code == 409
    path.write_bytes(raw)
    db.expire_all()
    record = db.get(DeliveryProof, proofs[1]['id'])
    original = record.data
    record.data = {**original, 'serverDeliveredAt': '2030-01-01T00:00:00Z'}
    db.commit()
    assert client.get(urls[0]).status_code == 409
    record.data = original
    db.commit()
    original = first.data
    for stamp in ({**original['deliveryStamp'], 'place': '另一栋楼'}, None):
        first.data = {**original, 'deliveryStamp': stamp}
        db.commit()
        error = client.get(urls[0])
        assert error.status_code == 409
        assert error.json()['error']['code'] == 'PROOF_INTEGRITY_FAILED'
