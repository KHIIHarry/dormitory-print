"""First-run boundaries, using real PostgreSQL transactions and API middleware."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import secrets

import pytest
from sqlalchemy import select, func

from app.models import Account, Staff, AuditLog, utcnow
from app.core import DomainError
from app.config import get_config

APP_MODULES = ['auth', 'setup', 'media', 'commerce', 'delivery', 'mail']


def fresh(db, claimed=False):
    from app.models import Installation
    row = Installation(id=1, fresh=True, claimed=claimed, completed=False)
    db.add(row)
    db.commit()
    return row


def issue(db):
    from app.setup import issue_code
    value = issue_code(db)
    db.commit()
    return value


def claim(api, client, code, **changes):
    password = secrets.token_urlsafe(18)
    payload = dict(code=code, username='operator', email='owner@example.test',
                   password=password, confirmPassword=password)
    return api(client, '/setup/claim', {**payload, **changes})


def test_unknown_instance_is_closed(client, api):
    assert client.get('/api/v1/setup').json()['data'] == {'claimable': False}
    assert claim(api, client, 'guess').status_code == 409
    assert client.get('/api/v1/admin/setup').status_code in (401, 403)


def test_one_time(db, client, api, caplog):
    row = fresh(db)
    assert client.get('/api/v1/setup').json()['data'] == {'claimable': True}
    old = issue(db)
    row.expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    assert claim(api, client, old).status_code == 403
    old = issue(db)
    code = issue(db)
    assert claim(api, client, old).status_code == 403
    assert claim(api, client, code, confirmPassword='mismatch').status_code == 422
    assert not db.scalar(select(Account))
    response = claim(api, client, code)
    assert response.status_code == 200, response.text
    assert response.json()['data'] == {'claimable': False}
    assert claim(api, client, code).status_code == 409
    db.refresh(row)
    assert row.claimed and not row.code_hash and not row.completed
    assert code not in caplog.text + str(list(db.scalars(select(AuditLog.data)))) + response.text
    staff = db.scalar(select(Staff))
    staff.enabled = False
    db.commit()
    assert not client.get('/api/v1/setup').json()['data']['claimable']
    with pytest.raises(DomainError):
        issue(db)


@pytest.mark.parametrize('with_cli', [False, True])
def test_race(db, api, client_factory, with_cli):
    from app.cli import initialize_admin
    fresh(db)
    code = issue(db)
    clients = [client_factory(), client_factory()]

    def compete(i):
        if i and with_cli:
            try:
                initialize_admin('console', secrets.token_urlsafe(16), 'cli@example.test')
                return True
            except DomainError:
                return False
        return claim(api, clients[i], code).status_code == 200

    with ThreadPoolExecutor(2) as pool:
        assert sum(pool.map(compete, range(2))) == 1
    assert db.scalar(select(func.count()).select_from(Account)) == 1
    assert db.scalar(select(func.count()).select_from(Staff)) == 1
    assert not clients[0].get('/api/v1/setup').json()['data']['claimable']


def pickup(version=1, accepting=True):
    return dict(expectedVersion=version, acceptingOrders=accepting, deliveryEnabled=False,
                pickupEnabled=True, pickup={'address': '测试楼一楼服务台'})


def test_guard(db, admin_client, api):
    fresh(db, True)
    c = admin_client
    assert api(c, '/admin/config/fulfillment', pickup(), 'PATCH').status_code == 409
    assert api(c, '/admin/setup/open', {'expectedVersion': 1}).status_code == 409
    assert c.get('/api/v1/public/config').json()['data']['serviceState'] == 'PREPARING'
    assert api(c, '/admin/setup/defer', {'expectedVersion': 1}).is_success
    assert api(c, '/admin/setup/open', {'expectedVersion': 1}).status_code == 409
    assert not c.get('/api/v1/public/config').json()['data']['serviceEnabled']


def test_existing_account_and_attempt_limit(db, client, api, account_factory):
    row = fresh(db)
    for _ in range(8):
        if not _:
            issue(db)
        assert claim(api, client, 'bad').status_code == 403
    assert claim(api, client, 'bad').status_code == 429
    code = issue(db)
    account_factory(email='owner@example.test')
    assert claim(api, client, code).status_code == 409
    assert not db.scalar(select(Staff))
    assert not client.get('/api/v1/setup').json()['data']['claimable']


def test_setup_permissions_and_replay(db, api, admin_client, customer_client):
    fresh(db, True)
    payload = {'expectedVersion': 1}
    key = secrets.token_hex(16)
    assert api(admin_client, '/admin/setup/defer', payload, key=key).is_success
    admin_client.staff.is_super_admin = False
    db.commit()
    for c in (customer_client, admin_client):
        for path in ('/admin/setup', '/admin/setup/progress'):
            assert c.get('/api/v1'+path).status_code in (401, 403)
        for path in ('/admin/setup/open', '/admin/setup/defer'):
            assert api(c, path, payload, key=key).status_code in (401, 403)
        assert api(c, '/admin/setup/step', dict(step='mail', **payload)).status_code in (401, 403)


def configure(db, **modes):
    f = {**pickup(accepting=False), **modes}
    f.pop('expectedVersion')
    for section, fields in [('prices', {'bwSingle': 0}), ('contact', {'wechat': 'qa_contact'}),
                            ('workflow', {'unpaidTimeoutMinutes': 30}), ('fulfillment', f)]:
        row = get_config(db, section)
        row.data = {**row.data, **fields}
    db.commit()


def test_defer_never_grants_first_open_and_live_rules(db, admin_client, client, api):
    c = admin_client
    fresh(db, True)
    configure(db)
    def public():
        return client.get('/api/v1/public/config').json()['data']
    assert public()['wechat'] == ''
    api(client, '/customer/session')
    upload = dict(name='qa.pdf', totalBytes=10, sha256='a'*64)
    assert api(client, '/upload-sessions', upload).status_code == 409
    assert api(c, '/admin/setup/defer', {'expectedVersion': 1}).is_success
    assert api(c, '/admin/config/fulfillment', pickup(2), 'PATCH').status_code == 409
    assert api(c, '/admin/setup/open', {'expectedVersion': 2}).is_success
    assert public()['serviceEnabled'] and public()['prices']['bwSingle'] == 0
    assert api(c, '/admin/setup/open', {'expectedVersion': 2}).status_code == 409
    assert api(c, '/admin/config/fulfillment', pickup(3, False), 'PATCH').is_success
    assert public()['serviceState'] == 'PAUSED'
    assert api(client, '/upload-sessions', upload).status_code == 409
    assert api(c, '/admin/config/fulfillment', pickup(4), 'PATCH').is_success
    assert public()['serviceEnabled']
    assert api(c, '/admin/config/workflow', dict(expectedVersion=1, pauses={'fileProcessing':True}), 'PATCH').is_success
    assert not public()['serviceEnabled']
    assert api(client, '/upload-sessions', upload).status_code == 409
    assert not c.get('/api/v1/admin/setup').json()['data']['ready']
    assert api(c, '/admin/config/workflow', dict(expectedVersion=2, unpaidTimeoutMinutes=4), 'PATCH').status_code == 422


def test_step_atomicity(db, api, admin_client):
    fresh(db, True)
    c = admin_client
    body = dict(step='contact', expectedVersion=1, contact=dict(expectedVersion=1, wechat='test'),
                announcement=dict(expectedVersion=2, announcement='test'))
    assert api(c, '/admin/setup/step', body).status_code == 409
    assert not get_config(db, 'contact').data.get('wechat')
    db.commit()
    body['announcement']['expectedVersion'] = 1
    assert api(c, '/admin/setup/step', body).is_success
    assert api(c, '/admin/setup/step', body).status_code == 409
    body = dict(step='prices', expectedVersion=2, prices=dict(expectedVersion=1, colorDuplex=0),
                services=dict(expectedVersion=1))
    assert api(c, '/admin/setup/step', body).status_code == 422
    body['prices']['colorSingle'] = 0
    assert api(c, '/admin/setup/step', body).is_success
    assert c.get('/api/v1/admin/setup/progress').json()['data']['saved'] == ['contact', 'prices']


def test_delivery_only_and_fallback(db, api, admin_client):
    from app.models import Campus, DeliverySlot, Location
    row = fresh(db, True)
    configure(db, deliveryEnabled=True, pickupEnabled=False)
    c = admin_client
    def check():
        return c.get('/api/v1/admin/setup').json()['data']
    def public():
        return c.get('/api/v1/public/config').json()['data']
    assert not check()['ready']
    campus = Campus(name='甲')
    db.add(campus)
    db.flush()
    db.add(Location(campus_id=campus.id, name='一号楼'))
    now = utcnow()
    slot = DeliverySlot(campus_id=campus.id, date=(now+timedelta(days=1)).date().isoformat(),
                        name='下午', starts_at=now+timedelta(days=1), ends_at=now+timedelta(days=1,hours=1),
                        capacity=1, open_at=now+timedelta(hours=1), cutoff_at=now+timedelta(hours=2))
    db.add(slot)
    db.commit()
    assert any('下次开放' in item['message'] for item in check()['checks'])
    assert not check()['ready']
    slot.open_at = now - timedelta(minutes=5)
    db.commit()
    assert check()['ready']
    assert api(c, '/admin/setup/open', dict(expectedVersion=1)).is_success
    assert public()['serviceEnabled']
    slot.occupied = 1
    db.commit()
    assert public()['serviceState'] == 'NO_SLOTS'
    assert any('已满' in item['message'] for item in check()['checks'])
    slot.cutoff_at = now - timedelta(minutes=1)
    db.commit()
    assert any('已截单' in item['message'] for item in check()['checks'])
    assert api(c, '/admin/config/fulfillment', {**pickup(2), 'deliveryEnabled':True}, 'PATCH').is_success
    result = public()
    assert result['serviceEnabled'] and not result['fulfillment']['deliveryEnabled']
    assert check()['completed']
    assert not c.get('/api/v1/setup').json()['data']['claimable']


def test_claim_requires_origin_csrf_and_is_not_a_login(db, client, api):
    fresh(db)
    code = issue(db)
    password = secrets.token_urlsafe(16)
    payload = dict(code=code, username='operator', email='owner@example.test',
                   password=password, confirmPassword=password)
    for headers in ({'Origin': 'https://foreign.invalid'}, {'Origin': ''}, {'X-CSRF-Token': ''}):
        rejected = api(client, '/setup/claim', payload, headers=headers)
        assert rejected.status_code == 403
        assert code not in rejected.text and password not in rejected.text
    key = secrets.token_urlsafe(16)
    for _ in range(2):
        created = api(client, '/setup/claim', payload, key=key)
        assert created.status_code == 200 and created.json()['data'] == {'claimable': False}
        assert code not in created.text and password not in created.text
    assert client.get('/api/v1/admin/setup').status_code == 401
    assert db.scalar(select(func.count()).select_from(Staff)) == 1


def test_missing_contact_optional_features_and_pauses(db, admin_client, api):
    fresh(db, True)
    configure(db)
    def review():
        return admin_client.get('/api/v1/admin/setup').json()['data']

    def change(section, **values):
        row = get_config(db, section)
        row.data = {**row.data, **values}
        db.commit()
    change('contact', wechat='', phone='-- - -')
    assert not review()['ready']
    change('contact', phone='13800000000')
    assert review()['ready']
    change('prices', side=0)
    assert not review()['ready']
    change('services', bindingLimits={'SIDE': 10}, photoEnabled=True)
    assert not review()['ready']
    change('prices', photo=0)
    assert not review()['ready']
    change('services', photoCalibrated=True)
    assert review()['ready']
    change('workflow', pauses={'production': True, 'delivery': True})
    assert not review()['ready']
    assert api(admin_client, '/admin/setup/open', dict(expectedVersion=1)).status_code == 409
    change('workflow', pauses={'delivery': True})
    assert api(admin_client, '/admin/setup/open', dict(expectedVersion=1)).is_success
    assert review()['sections']['workflow']['pauses']['delivery']


@pytest.mark.parametrize('purpose', ['PUBLIC_WECHAT_QR', 'PUBLIC_PICKUP_PHOTO', 'PUBLIC_MAP'])
def test_preopening_assets_are_for_operators_only(db, admin_client, client, purpose):
    from io import BytesIO
    from PIL import Image
    from test_media import upload, process_asset
    fresh(db, True)
    data = BytesIO()
    Image.new('RGB', (120, 120), 'white').save(data, 'PNG')
    response = upload(admin_client, data.getvalue(), 'setup.png', 'image/png', purpose=purpose)
    assert response.status_code == 200, response.text
    asset_id = response.json()['data']['assetId']
    process_asset(db, asset_id)
    path = f'/api/v1/assets/{asset_id}/content'
    assert admin_client.get(path).status_code == 200
    assert client.get(path).status_code == 404
    assert not client.get('/api/v1/public/map').json()['data']['items']
    assert not client.get('/api/v1/public/slots').json()['data']['items']
