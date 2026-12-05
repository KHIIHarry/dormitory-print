"""Payroll reporting through the HTTP API and the PostgreSQL wage ledger."""
from datetime import datetime, timedelta, timezone
from secrets import token_urlsafe
from uuid import uuid4

import pytest

from app.core import Actor, token_hash
from app.models import Account, AuthSession, WageEntry, utcnow
from app.payroll import record_settlement

APP_MODULES = ['payroll_reports']
REPORT = '/api/v1/admin/reports/payroll'


@pytest.fixture
def staff_client(db, client_factory):
    def login(staff):
        account = db.get(Account, staff.account_id)
        token = token_urlsafe(32)
        db.add(AuthSession(
            kind='CUSTOMER', account_id=account.id, principal_id=account.principal_id,
            session_version=account.session_version, token_hash=token_hash(token),
            expires_at=utcnow() + timedelta(days=1),
        ))
        db.commit()
        client = client_factory()
        client.cookies.set('dormprint_account_session', token)
        return client
    return login


def wage(db, staff, period, cents, created, kind='MANUAL'):
    entry = WageEntry(staff_id=staff.id, period=period, amount_cents=cents,
                      source_key=uuid4().hex, kind=kind,
                      created_at=datetime.fromisoformat(created))
    db.add(entry)
    db.flush()
    return entry


def report(client, **params):
    response = client.get(REPORT, params=params)
    assert response.status_code == 200, response.text
    return response.json()['data']


def money(due, paid, unpaid, lifetime=None):
    fields = {'dueCents': due, 'paidCents': paid, 'unpaidCents': unpaid}
    if lifetime is not None:
        fields['lifetimePaidCents'] = lifetime
    return fields


@pytest.fixture
def wages(db, staff_factory, staff_client):
    manager = staff_factory(capabilities=['payroll.manage'])
    employee = staff_factory(role='COURIER')
    inactive = staff_factory(role='COURIER')
    employee.name = '专员'
    employee.phone = '555-private-phone'
    inactive.name = '离职员工'
    inactive.enabled = False
    inactive.status = 'DISABLED'
    actor = Actor(staff_id=manager.id, staff_role='ADMIN', capabilities={'payroll.manage'})

    wage(db, employee, '2025-12', -100, '2025-12-14T08:00:00+00:00', 'REFUND_ADJUSTMENT')
    wage(db, employee, '2026-10', 600, '2026-10-15T08:00:00+00:00')
    wage(db, employee, '2026-11', 300, '2026-10-31T16:00:00+00:00', 'DELIVERY')
    payment = record_settlement(db, actor, employee.id, '2026-11', None, '合并发放')
    payment.paid_at = datetime(2026, 12, 1, 9, tzinfo=timezone.utc)
    pending = wage(db, employee, '2026-11', 200, '2026-12-15T08:00:00+00:00')
    wage(db, employee, '2026-11', -40, '2026-11-07T16:30:00+00:00', 'REFUND_ADJUSTMENT')
    wage(db, employee, '2026-11', 0, '2026-11-10T08:00:00+00:00', 'NEEDS_CONFIGURATION')
    wage(db, inactive, '2025-12', 400, '2025-12-14T09:00:00+00:00')
    record_settlement(db, actor, inactive.id, '2025-12', None, '归档发放')
    wage(db, inactive, '2026-11', 100, '2026-10-31T15:59:59+00:00')
    db.commit()

    return staff_client(manager), employee, inactive, payment, pending


def test_payroll_report_rolls_up_work_year_and_preserves_lifetime_paid(wages):
    client, employee, inactive, *_ = wages
    result = report(client, year=2026)
    assert result['year'] == 2026
    assert result['month'] is None
    assert result['range'] == 'period'
    assert result['rows'] == [
        {'period': '2026-10', **money(600, 600, 0)},
        {'period': '2026-11', **money(560, 300, 260)},
    ]
    assert result['totals'] == money(1160, 900, 260, 1200)
    assert result['needsConfigurationCount'] == 1
    by_id = {item['id']: item for item in result['staff']}
    assert by_id[employee.id] == {'id': employee.id, 'name': employee.name,
                                  **money(1060, 900, 160, 800)}
    assert by_id[inactive.id] == {'id': inactive.id, 'name': inactive.name,
                                  **money(100, 0, 100, 400)}
    assert {'id': inactive.id, 'name': inactive.name} in result['employees']
    assert result['detail']['items'] == []


def test_month_buckets_use_shanghai_and_stay_within_wage_period(wages):
    client, employee, *_ = wages
    result = report(client, year=2026, month='2026-11')
    assert result['rows'] == [
        {'period': '2026-11-01', **money(400, 300, 100)},
        {'period': '2026-11-08', **money(-40, 0, -40)},
        {'period': '2026-11-30', **money(200, 0, 200)},
    ]
    assert result['totals'] == money(560, 300, 260, 1200)

    scoped = report(client, year=2026, month='2026-11', staffId=employee.id)
    assert scoped['totals'] == money(460, 300, 160, 800)
    assert [item['id'] for item in scoped['staff']] == [employee.id]
    assert scoped['employees'] == result['employees']


def test_all_time_buckets_count_signed_allocations_once(wages):
    client, employee, *_ = wages
    result = report(client, year=2026, range='all', staffId=employee.id)
    assert result['range'] == 'all'
    assert result['rows'] == [
        {'period': '2025', **money(-100, -100, 0)},
        {'period': '2026', **money(1060, 900, 160)},
    ]
    assert result['totals'] == money(960, 800, 160, 800)


def test_payment_details_reconcile_once_per_payment_for_each_scope(wages):
    client, employee, _, payment, _ = wages
    paid_at = payment.paid_at
    for options, amount, period in [
        ({'year': 2025, 'month': '2025-12'}, -100, '2025-12'),
        ({'year': 2026, 'month': '2026-11'}, 300, '2026-11'),
        ({'year': 2026}, 900, '2026-10 至 2026-11'),
        ({'year': 2026, 'range': 'all'}, 800, '2025-12 至 2026-11'),
    ]:
        result = report(client, staffId=employee.id, detail='payments', **options)
        assert result['detail']['total'] == 1
        assert result['totals']['paidCents'] == amount
        item, = result['detail']['items']
        assert item['id'] == payment.id
        assert item['period'] == period
        assert item['kind'] == 'SETTLEMENT'
        assert item['amountCents'] == amount
        assert datetime.fromisoformat(item['occurredAt']) == paid_at
        assert datetime.fromisoformat(item['settledAt']) == paid_at


def test_entry_details_keep_actual_dates_and_configuration_markers(wages):
    client, employee, _, payment, pending = wages
    monthly = report(client, year=2026, month='2026-11', staffId=employee.id, detail='entries')
    assert monthly['detail']['total'] == 4
    items = monthly['detail']['items']
    assert [row['amountCents'] for row in items] == [200, 0, -40, 300]
    assert items[0]['id'] == pending.id
    assert items[0]['period'] == '2026-11'
    assert datetime.fromisoformat(items[0]['occurredAt']) == pending.created_at
    assert items[0]['settledAt'] is None
    assert items[1]['kind'] == 'NEEDS_CONFIGURATION'
    assert datetime.fromisoformat(items[-1]['settledAt']) == payment.paid_at


def test_entry_details_are_paginated_without_changing_totals(db, staff_factory, staff_client):
    employee = staff_factory(role='COURIER')
    manager = staff_factory(capabilities=['payroll.manage'])
    ids = sorted((wage(db, employee, '2026-11', 100, '2026-11-18T00:00:00+00:00').id
                  for _ in range(22)), reverse=True)
    db.commit()
    client = staff_client(manager)
    first = report(client, year=2026, staffId=employee.id, page=1)
    second = report(client, year=2026, staffId=employee.id, page=2)
    outside = report(client, year=2026, staffId=employee.id, page=3)
    assert first['detail']['pageSize'] == 20
    assert first['detail']['total'] == second['detail']['total'] == 22
    assert first['detail']['page'] == 1
    assert second['detail']['page'] == 2
    assert [item['id'] for result in [first, second] for item in result['detail']['items']] == ids
    assert outside['detail']['items'] == []
    assert first['totals'] == second['totals'] == money(2200, 0, 2200, 0)


def test_report_requires_payroll_manage_and_does_not_expose_contact_fields(
    client, staff_factory, staff_client, wages,
):
    manager_client, employee, *_ = wages
    finance_admin = staff_factory(capabilities=['finance.manage'])
    courier = staff_factory(role='COURIER', capabilities=['payroll.manage'])
    for unauthorized, status in [(client, 401), (staff_client(finance_admin), 403),
                                 (staff_client(courier), 403)]:
        response = unauthorized.get(REPORT, params={'year': 2026, 'staffId': employee.id})
        assert response.status_code == status, response.text
        assert 'data' not in response.json()
        assert employee.name not in response.text

    response = manager_client.get(REPORT, params={'year': 2026, 'staffId': employee.id})
    assert response.status_code == 200
    assert employee.phone not in response.text
    assert set(response.json()['data']['employees'][0]) == {'id', 'name'}


@pytest.mark.parametrize('params', [
    {'year': 2026, 'month': '2025-11'},
    {'year': 2026, 'month': '2026-13'},
    {'year': 2026, 'page': 0},
    {'year': 2026, 'range': 'different'},
    {'year': 2026, 'detail': 'bogus'},
])
def test_report_rejects_invalid_filters(admin_client, params):
    response = admin_client.get(REPORT, params=params)
    assert response.status_code == 422, response.text
