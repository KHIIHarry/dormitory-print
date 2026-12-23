import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
import pytest
from live_browser import run_browser

pytestmark = pytest.mark.skipif(os.environ.get('DORMPRINT_RUN_BROWSER_TESTS') != '1', reason='Requires local Chrome and Node')


@pytest.mark.parametrize('browser_engine', ['chromium', 'webkit'])
def test_live_finance_mobile_and_desktop(db, account_factory, staff_factory, tmp_path, browser_engine):
    from app.models import OperatingExpense, WageEntry, WageSettlement, WageSettlementItem
    account = account_factory(email='finance-browser-admin@example.test')
    staff = staff_factory(account_id=account.id, capabilities=['finance.manage', 'payroll.manage'])
    today = datetime.now(ZoneInfo('Asia/Shanghai')).date()
    previous_month = (today.replace(day=1) - timedelta(days=1)).isoformat()[:7]
    entry = WageEntry(staff_id=staff.id, kind='MANUAL', source_key='reports-browser-pay',
                      amount_cents=12000, period=previous_month)
    settlement = WageSettlement(staff_id=staff.id, period=today.isoformat()[:7],
                                amount_cents=12000, paid_by=staff.id, reason='报表浏览器验收')
    db.add_all([entry, settlement])
    db.flush()
    db.add(WageSettlementItem(settlement_id=settlement.id, entry_id=entry.id))
    for index in range(23):
        db.add(OperatingExpense(category='PAPER', spent_on=today,
            amount_cents=2147483647 if index == 0 else 100, paper_sheets=500, recorded_by=staff.id,
            note=('超长备注用于验证移动端换行与字间距' * 10 + 'long-unbroken-reference-' * 8) if index == 22 else f'采购记录 {index + 1}'))
    db.add(OperatingExpense(category='PAPER', spent_on=today.replace(day=1) - timedelta(days=1),
        amount_cents=999, paper_sheets=10, recorded_by=staff.id, note='上一月测试记录'))
    db.commit()
    run_browser(tmp_path, browser_engine, 'tests/real-finance-driver.mjs', 'REAL_FINANCE_PASS',
                DORMPRINT_FINANCE_TODAY=today.isoformat(), DORMPRINT_FINANCE_PREVIOUS_MONTH=previous_month)
