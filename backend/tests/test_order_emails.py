"""Order detail projects redacted outbox rows, without changing mail state."""
from datetime import timedelta

from sqlalchemy import select

from app.models import EmailJob, utcnow
from test_batch_delivery import _staff_client
from test_delivery import make_ready_order
from test_order_void import seed_quote

APP_MODULES = ['auth', 'commerce', 'mail']


def add_job(db, key, template, status, created_at, **metadata):
    job = EmailJob(
        business_key=key, template_key=template, status=status, created_at=created_at,
        expires_at=created_at + timedelta(days=1), attempts=1,
        protected_payload='private message body and customer@example.test',
        data={'recipientMasked': 'c***@example.test', 'privateBody': 'do not expose', **metadata},
    )
    db.add(job)
    return job


def test_detail_lists_scoped_redacted_email_jobs_in_reverse_chronological_order(
        db, api, admin_client, client_factory, staff_factory):
    order = seed_quote(db, make_ready_order(db))
    other = seed_quote(db, make_ready_order(db))
    now = utcnow()
    created = add_job(db, f'admin-order-email:{order.id}:member', 'ADMIN_ORDER_CREATED',
                      'SMTP_ACCEPTED', now - timedelta(minutes=3))
    paid = add_job(db, f'order-email:PAYMENT_SUCCESS:{order.id}:2', 'PAYMENT_SUCCESS',
                   'SMTP_ACCEPTED', now - timedelta(minutes=2), smtpAcceptedAt=now.isoformat())
    delivered = add_job(db, f'order-email:ORDER_DELIVERED:{order.id}:3', 'ORDER_DELIVERED',
                        'FAILED', now, lastErrorClass='MAIL_CONNECTION_FAILED')
    changed = add_job(db, f'order-email:DELIVERY_UPDATED:{order.id}:change:hash', 'DELIVERY_UPDATED',
                      'RETRY_PENDING', now - timedelta(minutes=1),
                      recipientMasked='unmasked@example.test', lastErrorClass='SMTP said unmasked@example.test')
    add_job(db, f'order-email:DELIVERY_UPDATED:{other.id}:{order.id}:hash', 'DELIVERY_UPDATED', 'QUEUED', now)
    add_job(db, f'courier-dispatch:{order.id}:3', 'COURIER_DISPATCH', 'QUEUED', now)
    add_job(db, f'order-email:PAYMENT_SUCCESS:{order.id}extra:2', 'PAYMENT_SUCCESS', 'QUEUED', now)
    db.commit()

    path = f'/admin/orders/{order.id}'
    response = api(admin_client, path, method='GET')
    assert response.status_code == 200, response.text
    emails = response.json()['data']['emails']
    assert [item['id'] for item in emails] == [delivered.id, changed.id, paid.id, created.id]
    assert emails[0]['errorClass'] == 'MAIL_CONNECTION_FAILED'
    assert emails[1]['recipientMasked'] is None and emails[1]['errorClass'] is None
    assert emails[2]['recipientMasked'] == 'c***@example.test'
    assert emails[2]['acceptedAt'] == now.isoformat()
    for email in emails:
        assert set(email) == {'id', 'templateKey', 'status', 'attempts', 'recipientMasked',
                              'errorClass', 'acceptedAt', 'createdAt', 'message'}
    status = api(admin_client, f'/admin/mail/outbox/{paid.id}', method='GET').json()['data']
    assert emails[2]['message'] == status['message']
    assert 'customer@example.test' not in str(emails) and 'unmasked@example.test' not in str(emails)
    assert [job.status for job in db.scalars(
        select(EmailJob).where(EmailJob.id.in_([paid.id, delivered.id])).order_by(EmailJob.created_at)
    )] == ['SMTP_ACCEPTED', 'FAILED']

    limited_staff = staff_factory(capabilities=['orders.view'])
    limited = _staff_client(client_factory, db, limited_staff)
    restricted = api(limited, path, method='GET')
    assert restricted.status_code == 200, restricted.text
    assert restricted.json()['data']['emails'] == []

    listing = api(admin_client, '/admin/orders', method='GET')
    assert listing.status_code == 200, listing.text
    assert any(item['id'] == order.id for item in listing.json()['data']['items'])
    assert all('emails' not in item for item in listing.json()['data']['items'])


def test_customer_order_response_has_no_outbox_fields(db, api, customer_client):
    order = seed_quote(db, make_ready_order(db))
    account = customer_client.account
    order.owner_account_id = order.checkout_account_id = account.id
    order.principal_id = account.principal_id
    add_job(db, f'order-email:PAYMENT_SUCCESS:{order.id}:1', 'PAYMENT_SUCCESS', 'QUEUED', utcnow())
    db.commit()
    response = api(customer_client, f'/orders/{order.id}', method='GET')
    assert response.status_code == 200, response.text
    assert 'emails' not in response.json()['data']


def test_expired_job_with_uncertain_result_still_requires_manual_verification(db, api, admin_client):
    order = seed_quote(db, make_ready_order(db))
    job = add_job(db, f'order-email:PAYMENT_SUCCESS:{order.id}:1', 'PAYMENT_SUCCESS', 'EXPIRED',
                  utcnow(), ambiguousSend=True, lastErrorClass='MAIL_SEND_FAILED')
    db.commit()
    response = api(admin_client, f'/admin/orders/{order.id}', method='GET')
    assert response.status_code == 200, response.text
    row, = response.json()['data']['emails']
    assert row['status'] == 'UNKNOWN'
    status = api(admin_client, f'/admin/mail/outbox/{job.id}', method='GET').json()['data']
    assert status['status'] == 'UNKNOWN' and status['message'] == row['message']
    assert db.get(EmailJob, job.id).status == 'EXPIRED'
