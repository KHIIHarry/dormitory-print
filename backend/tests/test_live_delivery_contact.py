"""Order link recovery and batch delivery against the real API and PostgreSQL."""
import os
import secrets
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.auth import issue_order_grant
from app.core import token_hash
from app.models import AuthSession, DeliveryProof, utcnow
from live_browser import run_browser
from test_batch_delivery import _batch, _staff_client
from test_delivery import make_courier, make_ready_order
from test_order_void import seed_quote

APP_MODULES = ['auth', 'commerce', 'delivery', 'production', 'growth', 'mail', 'media']


@pytest.mark.skipif(os.environ.get('DORMPRINT_RUN_BROWSER_TESTS') != '1', reason='Requires browsers and Node')
@pytest.mark.parametrize('engine', ['chromium', 'webkit'])
def test_real_batch_delivery_and_guest_copy(db, api, admin_client, client_factory, staff_factory, tmp_path, engine):
    courier = make_courier(staff_factory)
    client = _staff_client(client_factory, db, courier)
    first, second = [seed_quote(db, make_ready_order(db)) for _ in range(2)]
    first.customer_note = '请放在一楼取件架'
    guest = secrets.token_urlsafe(32)
    db.add(AuthSession(kind='GUEST', principal_id=first.principal_id, token_hash=token_hash(guest),
                       expires_at=utcnow() + timedelta(days=1)))
    issue_order_grant(db, first, first.principal_id)
    db.commit()
    batch, assignments = _batch(db, api, admin_client, courier, [first, second])
    run_browser(tmp_path, engine, 'tests/real-delivery-contact.mjs', 'DELIVERY_CONTACT_PASS',
                TEST_GUEST=guest, TEST_ORDER=first.id, TEST_BATCH=batch['id'],
                TEST_COURIER=client.cookies.get('dormprint_account_session'))
    db.expire_all()
    assert first.status == second.status == 'DELIVERED'
    ids = [assignment.id for assignment in assignments]
    assert sorted(db.scalars(select(DeliveryProof.assignment_id).where(
        DeliveryProof.assignment_id.in_(ids)))) == sorted(ids)
