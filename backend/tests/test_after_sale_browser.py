import os
import pytest
from live_browser import run_browser
from test_after_sales import settled_case_order, ready_preparation


@pytest.mark.skipif(os.environ.get('DORMPRINT_RUN_BROWSER_TESTS') != '1', reason='Requires Chrome, WebKit and Node')
@pytest.mark.parametrize('engine', ['chromium', 'webkit'])
def test_live_admin_case(db, account_factory, staff_factory, tmp_path, settled_case_order, engine):
    account = account_factory(email='case-admin@example.test')
    staff_factory(account_id=account.id, capabilities=['payment.manage', 'data.manage'])
    db.commit()
    run_browser(tmp_path, engine, 'tests/real-after-sale-driver.mjs', 'REAL_CASE_PASS')
    db.refresh(settled_case_order)
    assert settled_case_order.refunded_cents == 67
    assert not settled_case_order.refund_locked
