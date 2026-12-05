"""Operating reports over real PostgreSQL financial and production facts."""
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import delete, event, insert, select

from app.models import (AnonymousLedger, Artifact, Asset, OperatingExpense, Payment,
                        PrintAttempt, PrintTask, Refund, Staff)
from test_delivery_closed_loop import make_world, submit
from test_finance import cash_world

APP_MODULES = ['auth', 'business_reports']
PATH = '/admin/reports/business'
NOW = datetime(2026, 12, 4, 16, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def report_time(monkeypatch):
    monkeypatch.setattr('app.business_reports.utcnow', lambda: NOW)


def report(api, client, query='year=2026'):
    response = api(client, f'{PATH}?{query}', method='GET')
    assert response.status_code == 200, response.text
    data = response.json()['data']
    return data, {row['period']: row for row in data['rows']}


def at(month, day, hour=0):
    return datetime(2026, month, day, hour, tzinfo=ZoneInfo('Asia/Shanghai'))


def test_empty_calendar_and_query_validation(api, admin_client):
    data, rows = report(api, admin_client, 'year=2024&month=2024-02')
    assert len(rows) == 29 and next(iter(rows)) == '2024-02-01'
    assert list(rows)[-1] == '2024-02-29'
    assert rows['2024-02-01']['receivedCents'] == 0
    assert rows['2024-02-01']['printRevenueCents'] == 0
    assert data['heatmap'] == [[0, 0, 0, 0] for _ in range(7)]
    assert data['paperUnitCostCents'] is None
    row_schema = admin_client.get('/api/v1/openapi.json').json()['components']['schemas']['BusinessRow']
    assert set(row_schema['required']) == set(rows['2024-02-01'])

    today = date(2026, 12, 5)
    data, rows = report(api, admin_client, f'year={today.year}')
    assert data['month'] is None
    assert list(rows) == [f'{today.year}-{month:02d}' for month in range(1, today.month + 1)]
    _, days = report(api, admin_client, f'year={today.year}&month={today:%Y-%m}')
    assert len(days) == today.day and list(days)[-1] == today.isoformat()
    _, future = report(api, admin_client, f'year={today.year + 1}')
    assert future == {}
    for query in ('year=0', 'year=10000', 'year=2026&month=2026-13', 'year=2026&month=2025-11'):
        assert api(admin_client, f'{PATH}?{query}', method='GET').status_code == 422


def test_report_requires_finance_permission(db, api, admin_client, customer_client):
    assert api(customer_client, f'{PATH}?year=2026', method='GET').status_code == 401
    staff = db.get(Staff, admin_client.staff.id)
    staff.capabilities = ['orders.manage', 'payment.manage', 'payroll.manage']
    staff.is_super_admin = False
    db.commit()
    assert api(admin_client, f'{PATH}?year=2026', method='GET').status_code == 403
    staff.capabilities = ['finance.manage']
    db.commit()
    report(api, admin_client)


def test_cash_combines_dated_movements_and_undated_legacy_archives(db, api, admin_client):
    order = cash_world(db, admin_client)
    order.created_at = at(10, 31, 23)
    actor = admin_client.staff.id
    db.add_all([
        AnonymousLedger(bucket='dated', totals={'orderCount': 1, 'cashReceivedCents': 500,
            'refundCents': 35, 'cashFlowByDay': {
                '2026-11-01': {'receivedCents': 500, 'refundCents': 35}}}),
        AnonymousLedger(bucket='legacy', totals={'orderCount': 2, 'cashReceivedCents': 300,
            'refundCents': 30, 'supplementaryCashReceivedCents': 85, 'supplementaryRefundCents': 5}),
        AnonymousLedger(bucket='record-only', totals={'deletedRefundCents': 900}),
        OperatingExpense(category='PAPER', spent_on=date(2026, 10, 15), amount_cents=403,
            paper_sheets=200, recorded_by=actor),
        OperatingExpense(category='PAPER', spent_on=date(2026, 11, 1), amount_cents=802,
            paper_sheets=400, recorded_by=actor),
        OperatingExpense(category='INK', spent_on=date(2026, 11, 1), amount_cents=100,
            recorded_by=actor),
        OperatingExpense(category='INK', spent_on=date(2026, 11, 1), amount_cents=999,
            recorded_by=actor, status='VOIDED', voided_by=actor, voided_at=at(11, 2), void_reason='重复'),
        OperatingExpense(category='OTHER', spent_on=date(2026, 11, 2), amount_cents=50,
            recorded_by=actor),
    ])
    db.commit()

    data, rows = report(api, admin_client, 'year=2026&month=2026-11')
    assert data['year'] == 2026 and data['month'] == '2026-11'
    first = rows['2026-11-01']
    assert first['receivedCents'] == 700 and first['refundCents'] == 135
    assert first['paperCents'] == 802 and first['inkCents'] == 100 and first['paidWagesCents'] == 100
    assert rows['2026-11-02']['otherCents'] == 50
    assert first['orders'] == 0 and not any(map(sum, data['heatmap']))
    assert data['legacyArchiveCount'] == 2
    assert data['paperUnitCostCents'] == 2.008333
    assert data['cumulativeBalanceCents'] == 440

    yearly, months = report(api, admin_client)
    assert months['2026-10']['receivedCents'] == 980 and months['2026-10']['orders'] == 0
    assert months['2026-11']['receivedCents'] == 700
    assert yearly['cumulativeBalanceCents'] == data['cumulativeBalanceCents']


def test_cash_rows_and_balance_use_the_same_snapshot(db, database_schema, api, admin_client):
    order = submit(db, make_world(db))
    payment = Payment(order_id=order.id, amount_cents=980, kind='CASH_MANUAL',
                      staff_id=admin_client.staff.id, created_at=at(11, 1))
    db.add(payment)
    db.commit()
    payment_id = payment.id
    moved = False

    def archive_after_read(connection, cursor, statement, parameters, context, executemany):
        nonlocal moved
        if moved or 'payment_records' not in statement or 'anonymous_ledger' not in statement:
            return
        moved = True
        with database_schema.begin() as other:
            other.execute(insert(AnonymousLedger).values(bucket='concurrent-purge', totals={
                'orderCount': 1, 'cashReceivedCents': 980, 'cashFlowByDay': {
                    '2026-11-01': {'receivedCents': 980, 'refundCents': 0}}}))
            other.execute(delete(Payment).where(Payment.id == payment_id))

    event.listen(database_schema, 'after_cursor_execute', archive_after_read)
    try:
        data, rows = report(api, admin_client, 'year=2026&month=2026-11')
    finally:
        event.remove(database_schema, 'after_cursor_execute', archive_after_read)
    assert moved
    assert rows['2026-11-01']['receivedCents'] == data['cumulativeBalanceCents'] == 980


def production_order(db, admin):
    world = make_world(db)
    order = submit(db, world)
    order.created_at = datetime(2026, 11, 1, 16, 0, tzinfo=timezone.utc)
    order.status = 'DELIVERED'
    order.total_cents = order.cash_received_cents = 85
    quote = world.quote
    quote.subtotal_cents, quote.discount_cents, quote.delivery_fee_cents, quote.total_cents = 90, 10, 5, 85
    quote.data = {**quote.data, 'lines': [
        {'key': 'file-loop:segment-loop', 'service': 'A4', 'amountCents': 60, 'quantity': 4},
        {'key': 'file-loop:binding', 'service': 'BINDING', 'amountCents': 30, 'quantity': 2},
    ], 'discountAllocations': [{'lineKey': 'file-loop:segment-loop', 'amountCents': 10}]}
    db.add(Payment(order_id=order.id, amount_cents=85, kind='CASH_MANUAL', staff_id=admin.staff.id,
                   created_at=at(11, 2), data={'quoteId': quote.id}))
    artifact = world.artifact
    artifact.pages, artifact.sheets = 8, 4
    artifact.settings = {'range': '1-3', 'colorMode': 'BW', 'sides': 'DUPLEX', 'copies': 2, 'blankBacks': 2}
    task = db.scalar(select(PrintTask).where(PrintTask.order_id == order.id, PrintTask.file_id.is_not(None)))
    return order, task, artifact


def test_completed_prints_count_copies_blank_backs_and_reprints(db, api, admin_client):
    order, task, artifact = production_order(db, admin_client)
    actor = admin_client.staff.id
    subset_asset = Asset(principal_id=order.principal_id, purpose='PRINT_REPRINT', name='subset.pdf',
        mime='application/pdf', size=100, sha256='c' * 64, storage_key='fixtures/subset.pdf', status='READY', pages=2)
    db.add(subset_asset)
    db.flush()
    subset = Artifact(preparation_id=artifact.preparation_id, asset_id=subset_asset.id,
        client_file_id=artifact.client_file_id, client_segment_id=artifact.client_segment_id, sha256='c' * 64,
        pages=2, sheets=1, settings={**artifact.settings, 'isReprint': True, 'blankBacks': 1})
    db.add(subset)
    db.flush()
    db.add_all([
        PrintAttempt(task_id=task.id, artifact_id=artifact.id, staff_id=actor, outcome='COMPLETED', completed_at=at(11, 2, 8)),
        PrintAttempt(task_id=task.id, artifact_id=artifact.id, staff_id=actor, outcome='COMPLETED', completed_at=at(11, 3, 18)),
        PrintAttempt(task_id=task.id, artifact_id=subset.id, staff_id=actor, outcome='COMPLETED', completed_at=at(11, 3, 19)),
        PrintAttempt(task_id=task.id, artifact_id=artifact.id, staff_id=actor, outcome='FAILED', completed_at=at(11, 2, 9)),
        PrintAttempt(task_id=task.id, artifact_id=artifact.id, staff_id=actor),
    ])
    identification = PrintTask(order_id=order.id, artifact_id=artifact.id, file_id=None)
    db.add(identification)
    db.flush()
    db.add(PrintAttempt(task_id=identification.id, artifact_id=artifact.id, staff_id=actor,
                        outcome='COMPLETED', completed_at=at(11, 2, 8)))
    db.commit()

    data, rows = report(api, admin_client, 'year=2026&month=2026-11')
    original = rows['2026-11-02']
    assert (original['bwFaces'], original['colorFaces'], original['sheets'], original['reprintFaces']) == (6, 0, 4, 0)
    assert (original['printRevenueCents'], original['orders'], original['completedOrders']) == (50, 1, 1)
    assert data['heatmap'][0] == [1, 0, 0, 0]
    reprints = rows['2026-11-03']
    assert (reprints['bwFaces'], reprints['sheets'], reprints['reprintFaces'], reprints['printRevenueCents']) == (7, 5, 7, 0)


def test_print_revenue_is_unavailable_for_unattributed_partial_refunds(db, api, admin_client):
    order, task, artifact = production_order(db, admin_client)
    actor = admin_client.staff.id
    db.add(PrintAttempt(task_id=task.id, artifact_id=artifact.id, staff_id=actor,
                        outcome='COMPLETED', completed_at=at(11, 2, 8)))
    order.refunded_cents = 10
    refund = Refund(order_id=order.id, amount_cents=10, staff_id=actor, reason='部分退款', created_at=at(11, 3))
    db.add(refund)
    db.commit()
    _, rows = report(api, admin_client, 'year=2026&month=2026-11')
    assert rows['2026-11-02']['printRevenueCents'] is None
    assert rows['2026-11-03']['refundCents'] == 10

    order.refunded_cents = refund.amount_cents = 13
    refund.data = {'affectedItems': [{'lineKey': 'file-loop:segment-loop', 'quantity': 1}], 'suggestedCents': 13}
    db.commit()
    _, rows = report(api, admin_client, 'year=2026&month=2026-11')
    assert rows['2026-11-02']['printRevenueCents'] == 37

    db.delete(refund)
    db.commit()
    _, rows = report(api, admin_client, 'year=2026&month=2026-11')
    assert rows['2026-11-02']['printRevenueCents'] is None
