"""Read-only reporting over wage entries and their settlement allocations."""
from __future__ import annotations

from calendar import monthrange
from collections import defaultdict
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import case, func, literal, select

from .core import Actor, DomainError, DTO, Envelope, actor_dep, ok, require_admin
from .db import get_db
from .models import Staff, WageEntry, WageSettlement, WageSettlementItem
from .payroll import KIND_NEEDS_CONFIGURATION, SHANGHAI, current_period

router = APIRouter()
PAGE_SIZE = 20
ReportRange = Literal['period', 'all']
DetailMode = Literal['entries', 'payments']


class ReportEmployee(DTO):
    id: str
    name: str


class WageAmounts(DTO):
    due_cents: int = 0
    paid_cents: int = 0
    unpaid_cents: int = 0

    def add(self, due: int, paid: int) -> None:
        self.due_cents += due
        self.paid_cents += paid
        self.unpaid_cents += due - paid


class TrendRow(WageAmounts):
    period: str


class WageTotals(WageAmounts):
    lifetime_paid_cents: int = 0


class ReportStaff(ReportEmployee, WageTotals):
    pass


class DetailItem(DTO):
    id: str
    period: str
    occurred_at: datetime
    kind: str
    amount_cents: int
    settled_at: datetime | None = None


class DetailPage(DTO):
    items: list[DetailItem]
    page: int
    page_size: int = PAGE_SIZE
    total: int = 0


class PayrollReport(DTO):
    year: int
    month: str | None
    range: ReportRange
    employees: list[ReportEmployee]
    rows: list[TrendRow]
    staff: list[ReportStaff]
    totals: WageTotals
    needs_configuration_count: int
    detail: DetailPage


def _scope(year: int, month: str | None, report_range: ReportRange, staff_id: str | None):
    conditions = []
    if month:
        conditions.append(WageEntry.period == month)
        last_day = monthrange(year, int(month[-2:]))[1]
        created_day = func.to_char(func.timezone(SHANGHAI.key, WageEntry.created_at), 'YYYY-MM-DD')
        # Backdated entries stay in their earned month even when written much later.
        bucket = func.greatest(f'{month}-01', func.least(f'{month}-{last_day}', created_day))
    elif report_range == 'all':
        bucket = func.substr(WageEntry.period, 1, 4)
    else:
        conditions.append(WageEntry.period.between(f'{year:04d}-01', f'{year:04d}-12'))
        bucket = WageEntry.period
    if staff_id:
        conditions.append(WageEntry.staff_id == staff_id)
    return conditions, bucket


def _period_amounts(conditions, bucket):
    configured = WageEntry.kind != KIND_NEEDS_CONFIGURATION
    linked = WageSettlementItem.entry_id.is_not(None)
    return (select(
        WageEntry.staff_id, bucket.label('period'),
        func.count().filter(configured).label('configured_count'),
        func.count().filter(~configured).label('configuration_count'),
        func.coalesce(func.sum(WageEntry.amount_cents).filter(configured), 0).label('due_cents'),
        func.coalesce(func.sum(WageEntry.amount_cents).filter(configured, linked), 0).label('paid_cents'),
    ).select_from(WageEntry)
        .outerjoin(WageSettlementItem, WageSettlementItem.entry_id == WageEntry.id)
        .where(*conditions)
        .group_by(WageEntry.staff_id, bucket))


def _entry_details(conditions):
    return (select(
        WageEntry.id, WageEntry.period, WageEntry.created_at.label('occurred_at'), WageEntry.kind,
        case((WageEntry.kind == KIND_NEEDS_CONFIGURATION, 0),
             else_=WageEntry.amount_cents).label('amount_cents'),
        WageSettlement.paid_at.label('settled_at'),
    ).select_from(WageEntry)
        .outerjoin(WageSettlementItem, WageSettlementItem.entry_id == WageEntry.id)
        .outerjoin(WageSettlement, WageSettlement.id == WageSettlementItem.settlement_id)
        .where(*conditions))


def _payment_details(conditions):
    first_period = func.min(WageEntry.period)
    last_period = func.max(WageEntry.period)
    period = case((first_period == last_period, first_period),
                  else_=func.concat(first_period, ' 至 ', last_period))
    # A payout can consume several months and signed deductions. Aggregate its
    # selected allocations before counting or paginating payouts.
    return (select(
        WageSettlement.id, period.label('period'), WageSettlement.paid_at.label('occurred_at'),
        literal('SETTLEMENT').label('kind'), func.sum(WageEntry.amount_cents).label('amount_cents'),
        WageSettlement.paid_at.label('settled_at'),
    ).select_from(WageEntry)
        .join(WageSettlementItem, WageSettlementItem.entry_id == WageEntry.id)
        .join(WageSettlement, WageSettlement.id == WageSettlementItem.settlement_id)
        .where(WageEntry.kind != KIND_NEEDS_CONFIGURATION, *conditions)
        .group_by(WageSettlement.id, WageSettlement.paid_at))


def _json_rows(statement):
    rows = statement.subquery()
    return select(func.jsonb_agg(rows.table_valued())).select_from(rows).scalar_subquery()


def _read_report(db, year, month, report_range, staff_id, page, detail_mode):
    conditions, bucket = _scope(year, month, report_range, staff_id)
    employees = select(Staff.id, Staff.name).order_by(Staff.name, Staff.id)
    lifetime = select(WageSettlement.staff_id, func.sum(WageSettlement.amount_cents).label('paid_cents')).group_by(
        WageSettlement.staff_id)
    detail_count = literal(0)
    detail_items = literal(None)
    if staff_id:
        lifetime = lifetime.where(WageSettlement.staff_id == staff_id)
        detail = _payment_details(conditions) if detail_mode == 'payments' else _entry_details(conditions)
        detail = detail.cte()
        detail_count = select(func.count()).select_from(detail).scalar_subquery()
        detail_items = _json_rows(select(detail).order_by(detail.c.occurred_at.desc(), detail.c.id.desc())
                                  .limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE))

    # Run all reads in one PostgreSQL statement so a concurrent payout cannot
    # change the detail or lifetime paid amount after the period totals are read.
    report = db.execute(select(
        _json_rows(employees).label('employees'), _json_rows(lifetime).label('lifetime'),
        _json_rows(_period_amounts(conditions, bucket)).label('amounts'),
        detail_items.label('items'), detail_count.label('detail_total'),
    )).one()
    return report


@router.get('/admin/reports/payroll', response_model=Envelope[PayrollReport])
def payroll_report(
    year: int | None = Query(default=None, ge=1, le=9999),
    month: str | None = Query(default=None, pattern=r'^[0-9]{4}-(0[1-9]|1[0-2])$'),
    staff_id: str | None = Query(default=None, alias='staffId', min_length=1, max_length=64),
    report_range: ReportRange = Query(default='period', alias='range'),
    page: int = Query(default=1, ge=1, le=2147483647),
    detail: DetailMode = 'entries',
    db=Depends(get_db),
    actor: Actor = Depends(actor_dep),
):
    require_admin(actor, 'payroll.manage')
    if month:
        month_year = int(month[:4])
        if month_year == 0 or (year is not None and month_year != year):
            raise DomainError('PAYROLL_MONTH_INVALID', '工资月份必须属于所选年份', 422)
        year = month_year
    if year is None:
        year = int(current_period()[:4])
    if report_range == 'all':
        month = None

    facts = _read_report(db, year, month, report_range, staff_id, page, detail)
    employees = facts.employees or []
    if staff_id and not any(item['id'] == staff_id for item in employees):
        raise DomainError('NOT_FOUND', '员工不存在', 404)

    paid_by_staff = {row['staff_id']: row['paid_cents'] for row in facts.lifetime or []}
    staff_amounts = defaultdict(WageAmounts)
    period_amounts = defaultdict(WageAmounts)
    totals = WageTotals(lifetime_paid_cents=sum(paid_by_staff.values()))
    needs_configuration_count = 0
    for row in facts.amounts or []:
        due, paid = row['due_cents'], row['paid_cents']
        staff_amounts[row['staff_id']].add(due, paid)
        totals.add(due, paid)
        needs_configuration_count += row['configuration_count']
        if row['configured_count']:
            period_amounts[row['period']].add(due, paid)

    report_staff = [ReportStaff(
        **employee, **staff_amounts[employee['id']].model_dump(),
        lifetime_paid_cents=paid_by_staff.get(employee['id'], 0),
    ) for employee in employees
        if employee['id'] in staff_amounts or employee['id'] in paid_by_staff or employee['id'] == staff_id]
    rows = [TrendRow(period=period, **amounts.model_dump())
            for period, amounts in sorted(period_amounts.items())]

    return ok(PayrollReport(
        year=year, month=month, range=report_range, employees=employees, rows=rows,
        staff=report_staff, totals=totals, needs_configuration_count=needs_configuration_count,
        detail=DetailPage(items=facts.items or [], page=page, total=facts.detail_total),
    ))
