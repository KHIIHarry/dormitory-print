"""Operating reports built from confirmed money and production facts."""
from datetime import date, datetime, time, timedelta
from decimal import Decimal, ROUND_HALF_UP

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field
from sqlalchemy import BigInteger, String, case, cast, column, extract, func, literal, select, true, union_all
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by

from .core import DTO, DomainError, Envelope, actor_dep, ok, require_admin
from .db import get_db
from .refund_math import remaining_units
from .finance import SHANGHAI, month_bounds
from .models import (AnonymousLedger, Artifact, AuditLog, OperatingExpense, Order, OrderFile,
                     Payment, PrintAttempt, PrintTask, Quote, Refund, SupplementaryMovement,
                     WageSettlement, utcnow)

router = APIRouter()
CASH_FIELDS = {
    'RECEIPT': 'received_cents', 'REFUND': 'refund_cents', 'PAPER': 'paper_cents',
    'INK': 'ink_cents', 'OTHER': 'other_cents', 'WAGES': 'paid_wages_cents',
}
ORDER_STATES = {
    'DELIVERED': 'completed_orders', 'PICKED_UP': 'completed_orders', 'CANCELLED': 'cancelled_orders',
    'PENDING_CONFIRMATION': 'processing_orders', 'PENDING_PRINT': 'processing_orders',
    'READY_FOR_DELIVERY': 'processing_orders', 'READY_FOR_PICKUP': 'processing_orders', 'DELIVERING': 'processing_orders',
    'DELIVERY_EXCEPTION': 'processing_orders',
}


class BusinessRow(DTO):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    period: str = Field(description='Asia/Shanghai month (YYYY-MM) or day (YYYY-MM-DD).')
    received_cents: int = 0
    refund_cents: int = 0
    paper_cents: int = 0
    ink_cents: int = 0
    other_cents: int = 0
    paid_wages_cents: int = 0
    bw_faces: int = 0
    color_faces: int = 0
    sheets: int = 0
    reprint_faces: int = Field(default=0, description='Already included in the black or color face totals.')
    print_revenue_cents: int | None = Field(default=0, description=(
        'Net paid print-line revenue attributed to first successful production. '
        'Null when a required payment, quote or refund allocation cannot be verified.'))
    orders: int = 0
    completed_orders: int = 0
    processing_orders: int = 0
    cancelled_orders: int = 0


class BusinessReport(DTO):
    year: int
    month: str | None
    rows: list[BusinessRow]
    cumulative_balance_cents: int = Field(description='Lifetime cash balance, including undated legacy archives.')
    legacy_archive_count: int = Field(description='Archived orders for which dated cash facts are unavailable.')
    paper_unit_cost_cents: float | None = Field(description='Weighted recorded procurement cost in cents per sheet.')
    heatmap: list[list[int]] = Field(description='Monday to Sunday, each with bins 00–08, 08–12, 12–18, 18–24 Shanghai time.')


def _calendar(year: int, month: str | None, today: date):
    tomorrow = today + timedelta(days=1)
    if month is None:
        start = date(year, 1, 1)
        end = date(year + 1, 1, 1) if year < today.year else tomorrow
        periods = {first.isoformat()[:7]: BusinessRow(period=first.isoformat()[:7])
                   for number in range(1, 13) if (first := date(year, number, 1)) < end}
    else:
        start, end = month_bounds(month)
        if start.year != year:
            raise DomainError('BUSINESS_MONTH_YEAR_MISMATCH', '所选月份须属于所选年份', 422)
        end = min(tomorrow, end)
        days = (start + timedelta(days=offset) for offset in range((end - start).days))
        periods = {day.isoformat(): BusinessRow(period=day.isoformat()) for day in days}
    return start, end, periods


def _local(timestamp):
    return func.timezone(SHANGHAI.key, timestamp)


def _cash_report(db, start, end, tomorrow, daily, rows):
    def facts(day, kind, amount, units=0):
        return select(day.label('day'), kind.label('kind'), amount.label('amount'), literal(units).label('units'))

    def dated(timestamp):
        return func.to_char(_local(timestamp), 'YYYY-MM-DD')

    totals = AnonymousLedger.totals
    legacy = totals['orderCount'].as_integer().is_not(None)
    has_days = func.jsonb_typeof(totals['cashFlowByDay']).is_not_distinct_from('object')
    archived_days = func.jsonb_each(case((has_days, totals['cashFlowByDay']), else_=literal({}, JSONB))).table_valued(
        column('key', String), column('value', JSONB)).lateral('archive_day')
    archived_orders = AnonymousLedger.__table__.join(archived_days, true())
    archive = [
        facts(archived_days.c.key, literal(kind), cast(archived_days.c.value[key].astext, BigInteger))
        .select_from(archived_orders).where(legacy)
        for kind, key in (('RECEIPT', 'receivedCents'), ('REFUND', 'refundCents'))
    ]

    def legacy_total(*keys):
        return sum(func.coalesce(cast(totals[key].as_string(), BigInteger), 0) for key in keys)

    undated = [facts(cast(None, String), literal(kind), legacy_total(*keys)).select_from(AnonymousLedger)
               .where(legacy, ~has_days) for kind, keys in (
                   ('RECEIPT', ('cashReceivedCents', 'supplementaryCashReceivedCents')),
                   ('REFUND', ('refundCents', 'supplementaryRefundCents')),
                   ('LEGACY_ORDERS', ('orderCount',)),
               )]
    movements = union_all(
        facts(dated(Payment.created_at), literal('RECEIPT'), Payment.amount_cents),
        facts(dated(Refund.created_at), literal('REFUND'), Refund.amount_cents),
        facts(dated(SupplementaryMovement.created_at), SupplementaryMovement.kind, SupplementaryMovement.amount_cents),
        facts(dated(WageSettlement.paid_at), literal('WAGES'), WageSettlement.amount_cents),
        select(func.to_char(OperatingExpense.spent_on, 'YYYY-MM-DD'), OperatingExpense.category,
               OperatingExpense.amount_cents, OperatingExpense.paper_sheets).where(OperatingExpense.status == 'ACTIVE'),
        *archive, *undated,
    ).subquery('cash_movements')
    day = movements.c.day
    period = case(((day >= start.isoformat()) & (day < end.isoformat()),
                   func.substr(day, 1, 10 if daily else 7)))
    statement = select(period, movements.c.kind, func.coalesce(func.sum(movements.c.amount), 0),
                       func.coalesce(func.sum(movements.c.units), 0)).where(
        day.is_(None) | (day < tomorrow.isoformat())).group_by(period, movements.c.kind)

    # Dated rows and lifetime totals share one PostgreSQL statement snapshot so
    # a purge can move money between live and anonymous sources during reads.
    balance = legacy_count = paper = paper_sheets = 0
    for key, kind, amount, units in db.execute(statement):
        amount = int(amount)
        if kind == 'LEGACY_ORDERS':
            legacy_count += amount
        else:
            balance += amount if kind == 'RECEIPT' else -amount
            if key in rows:
                setattr(rows[key], CASH_FIELDS[kind], amount)
            if kind == 'PAPER':
                paper += amount
                paper_sheets += units
    unit_cost = (Decimal(paper) / paper_sheets).quantize(Decimal('0.000001'), rounding=ROUND_HALF_UP) if paper_sheets else None
    return balance, legacy_count, unit_cost


def _order_report(db, lower, upper, daily, rows):
    heatmap = [[0, 0, 0, 0] for _ in range(7)]
    created = _local(Order.created_at)
    period = func.to_char(created, 'YYYY-MM-DD' if daily else 'YYYY-MM')
    weekday = extract('isodow', created)
    hour = extract('hour', created)
    window = case((hour < 8, 0), (hour < 12, 1), (hour < 18, 2), else_=3)
    statement = select(period, weekday, window, Order.status, func.count()).where(
        Order.created_at >= lower, Order.created_at < upper, Order.deleted_at.is_(None),
        Order.status.in_(ORDER_STATES),
    ).group_by(period, weekday, window, Order.status)
    for key, day, part, status, count in db.execute(statement):
        row = rows[key]
        row.orders += count
        field = ORDER_STATES[status]
        setattr(row, field, getattr(row, field) + count)
        heatmap[int(day) - 1][part] += count
    return heatmap


def _paid_line_amounts(fact):
    """Reconcile integer-cent quote lines, payment and itemized refunds."""
    paid = fact.payment_cents
    if paid is None or paid != fact.order_cash or fact.payment_quote_id not in (None, fact.quote_id):
        return None
    refunds = fact.refunds or []
    refunded = sum(refund['amountCents'] for refund in refunds)
    if refunded != fact.order_refunded:
        return None
    if refunded == paid:
        return {}
    if refunded > paid or paid != fact.quote_total:
        return None

    payload = fact.quote_data
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get('quote'), dict):
        payload = payload['quote']
    try:
        lines = payload['lines']
        amounts = {line['key']: line['amountCents'] for line in lines}
        quantities = {line['key']: line['quantity'] for line in lines}
        services = {line['key']: line['service'] for line in lines}
        discount_rows = payload.get('discountAllocations', [])
        discounts = {item['lineKey']: item['amountCents'] for item in discount_rows}
        if (len(amounts) != len(lines) or sum(amounts.values()) != fact.quote_subtotal
                or len(discounts) != len(discount_rows) or sum(discounts.values()) != fact.quote_discount
                or not discounts.keys() <= amounts.keys()
                or any(type(quantity) is not int or quantity <= 0 for quantity in quantities.values())
                or any(service not in ('A4', 'PHOTO', 'BINDING') for service in services.values())):
            return None
        for key, amount in amounts.items():
            discount = discounts.get(key, 0)
            if type(amount) is not int or type(discount) is not int or not 0 <= discount <= amount:
                return None
            amounts[key] -= discount

        remaining = dict(amounts)
        quantity_refunded = dict.fromkeys(amounts, 0)
        for refund in refunds:
            if refund['amountCents'] == 0:
                continue
            items = refund['affectedItems']
            if not items:
                return None
            attributed = 0
            keys = set()
            for item in items:
                key, quantity = item['lineKey'], item['quantity']
                quantity_refunded[key] += quantity
                if (key in keys or type(quantity) is not int or quantity <= 0
                        or quantity_refunded[key] > quantities[key]):
                    return None
                keys.add(key)
                prior = quantity_refunded[key] - quantity
                amount = remaining_units(amounts[key], quantities[key], prior).amount(quantity)
                remaining[key] -= amount
                if remaining[key] < 0:
                    return None
                attributed += amount
            if attributed != refund['amountCents']:
                return None
    except (KeyError, TypeError):
        return None
    return {key: (remaining[key], quantities[key], service) for key, service in services.items()}


def _production_report(db, lower, upper, now, daily, rows):
    completed = PrintAttempt.outcome == 'COMPLETED'
    selected_tasks = select(PrintAttempt.task_id).where(
        completed, PrintAttempt.completed_at >= lower, PrintAttempt.completed_at < upper,
    ).distinct().cte('period_tasks')
    previous_attempts = select(
        PrintAttempt.id.label('attempt_id'),
        func.row_number().over(partition_by=PrintAttempt.task_id, order_by=(PrintAttempt.completed_at, PrintAttempt.id)).label('sequence'),
    ).where(completed, PrintAttempt.completed_at < upper, PrintAttempt.task_id.in_(select(selected_tasks.c.task_id))).subquery()
    order_ids = select(PrintTask.order_id).where(PrintTask.id.in_(select(selected_tasks.c.task_id)))
    refund_data = select(Refund.order_id, func.jsonb_agg(aggregate_order_by(func.jsonb_build_object(
        'amountCents', Refund.amount_cents, 'affectedItems', Refund.data['affectedItems'],
    ), Refund.created_at, Refund.id)).label('refunds')).where(Refund.order_id.in_(order_ids), Refund.created_at < now).group_by(Refund.order_id).subquery()
    audited_reprint = select(AuditLog.id).where(AuditLog.action == 'production.reprint',
        AuditLog.target_id == PrintTask.id, AuditLog.data['attemptId'].as_string() == PrintAttempt.id).exists()
    statement = select(
        PrintAttempt.id, PrintAttempt.completed_at, previous_attempts.c.sequence, audited_reprint.label('audited_reprint'),
        PrintTask.settings.label('task_settings'), PrintTask.artifact_id.label('base_artifact_id'),
        Artifact.id.label('artifact_id'), Artifact.client_file_id, Artifact.client_segment_id,
        Artifact.pages, Artifact.sheets, Artifact.settings, OrderFile.kind,
        Order.id.label('order_id'), Order.content_revision, OrderFile.revision,
        Order.cash_received_cents.label('order_cash'), Order.refunded_cents.label('order_refunded'),
        Quote.id.label('quote_id'), Quote.data.label('quote_data'), Quote.total_cents.label('quote_total'),
        Quote.subtotal_cents.label('quote_subtotal'), Quote.discount_cents.label('quote_discount'),
        Payment.amount_cents.label('payment_cents'), Payment.data['quoteId'].as_string().label('payment_quote_id'),
        refund_data.c.refunds,
    ).select_from(PrintAttempt).join(previous_attempts, previous_attempts.c.attempt_id == PrintAttempt.id).join(
        PrintTask, PrintTask.id == PrintAttempt.task_id).join(OrderFile, OrderFile.id == PrintTask.file_id).join(
        Artifact, Artifact.id == PrintAttempt.artifact_id).join(Order, Order.id == PrintTask.order_id).join(
        Quote, Quote.id == Order.quote_id).outerjoin(Payment, Payment.order_id == Order.id).outerjoin(
        refund_data, refund_data.c.order_id == Order.id).where(PrintAttempt.completed_at >= lower, PrintAttempt.completed_at < upper)

    paid_by_order = {}
    for fact in db.execute(statement):
        key = fact.completed_at.astimezone(SHANGHAI).date().isoformat()
        row = rows[key if daily else key[:7]]
        settings = fact.settings or {}
        task_settings = fact.task_settings or {}
        blank_backs = settings.get('blankBacks', 0)
        faces = max(0, fact.pages - blank_backs) if type(blank_backs) is int and blank_backs >= 0 else fact.pages
        color = settings.get('colorMode') or task_settings.get('colorMode')
        if color == 'COLOR' or fact.kind == 'PHOTO':
            row.color_faces += faces
        else:
            row.bw_faces += faces
        row.sheets += fact.sheets
        recorded_reprint = any(entry.get('attemptId') == fact.id for entry in task_settings.get('reprints', []))
        partial = fact.artifact_id != fact.base_artifact_id or settings.get('isReprint') is True
        if fact.sequence > 1 or partial or recorded_reprint or fact.audited_reprint:
            row.reprint_faces += faces
        if fact.sequence > 1 or row.print_revenue_cents is None:
            continue
        if fact.order_id not in paid_by_order:
            paid_by_order[fact.order_id] = _paid_line_amounts(fact)
        lines = paid_by_order[fact.order_id]
        line_key = f'{fact.client_file_id}:{fact.client_segment_id}'
        service = 'PHOTO' if fact.kind == 'PHOTO' else 'A4'
        line = lines.get(line_key) if lines else None
        if lines == {}:
            continue
        if partial or fact.revision != fact.content_revision or not line or line[1:] != (fact.sheets, service):
            row.print_revenue_cents = None
        else:
            row.print_revenue_cents += line[0]


@router.get('/admin/reports/business', response_model=Envelope[BusinessReport])
def business_report(year: int = Query(ge=1, le=9999), month: str | None = None,
                    db=Depends(get_db), actor=Depends(actor_dep)):
    require_admin(actor, 'finance.manage')
    now = utcnow()
    today = now.astimezone(SHANGHAI).date()
    start, end, rows = _calendar(year, month, today)
    daily = month is not None
    balance, legacy, paper_cost = _cash_report(db, start, end, today + timedelta(days=1), daily, rows)
    heatmap = [[0, 0, 0, 0] for _ in range(7)]
    if rows:
        lower = datetime.combine(start, time.min, SHANGHAI)
        upper = min(now, datetime.combine(end, time.min, SHANGHAI))
        heatmap = _order_report(db, lower, upper, daily, rows)
        _production_report(db, lower, upper, now, daily, rows)
    return ok(BusinessReport(year=year, month=month, rows=list(rows.values()), cumulative_balance_cents=balance,
        legacy_archive_count=legacy, paper_unit_cost_cents=paper_cost, heatmap=heatmap))
