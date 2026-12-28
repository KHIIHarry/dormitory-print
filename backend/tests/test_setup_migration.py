"""Alembic must distinguish a virgin schema from every upgrade, including empty ones."""
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import quote

import pytest
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session

from app.config import get_config, public_config
from app.models import Installation, Order, Staff, ConfigSection
from app.setup import claimable, issue_code
from auth_helpers import grant_staff, make_account, make_order


@pytest.fixture
def schema():
    root = os.environ.get('DORMPRINT_TEST_DATABASE_URL')
    if not root:
        from app.db import engine
        root = engine.url.difference_update_query(['options']).render_as_string(hide_password=False)
    name = 'upgrade_' + secrets.token_hex(6)
    db = create_engine(root)
    with db.begin() as c:
        c.execute(text(f'CREATE SCHEMA "{name}"'))
    url = root + ('&' if '?' in root else '?') + 'options=' + quote('-csearch_path='+name, safe='')
    isolated = create_engine(url)
    def migrate(revision='head'):
        subprocess.run([sys.executable, '-m', 'alembic', 'upgrade', revision],
                       cwd=Path(__file__).resolve().parents[1],
                       env={**os.environ, 'DORMPRINT_DATABASE_URL':url},
                       capture_output=True, check=True, timeout=60)
    try:
        yield isolated, migrate
    finally:
        isolated.dispose()
        with db.begin() as c:
            c.execute(text(f'DROP SCHEMA "{name}" CASCADE'))
        db.dispose()


def restore(engine):
    sql = Path(__file__).resolve().parents[2]/'deploy/backup/post_restore.sql'
    with engine.connect().execution_options(isolation_level='AUTOCOMMIT') as c:
        c.exec_driver_sql(sql.read_text(), execution_options={'no_parameters':True})


def test_fresh_and_restore(schema):
    engine, migrate = schema
    migrate()
    with Session(engine) as db:
        row = db.get(Installation, 1)
        assert row.fresh and not row.completed and claimable(db, row)
        issue_code(db)
        db.commit()
    migrate()
    restore(engine)
    with Session(engine) as db:
        row = db.get(Installation, 1)
        assert not claimable(db, row) and not row.code_hash and not row.expires_at


@pytest.mark.parametrize('case', ['empty', 'incomplete', 'configured', 'zero', 'paused', 'orders'])
def test_real_upgrade_preserves_existing(schema, case):
    engine, migrate = schema
    migrate('b246b7791ca0')
    def snapshot(db):
        return (list(db.execute(select(ConfigSection.section, ConfigSection.version, ConfigSection.data)
                                .order_by(ConfigSection.section))),
                list(db.execute(select(Staff.id, Staff.enabled, Staff.is_super_admin, Staff.capabilities))),
                list(db.execute(select(Order.id, Order.pickup_code, Order.total_cents, Order.data))))
    with Session(engine) as db:
        if case != 'empty':
            prices = get_config(db, 'prices')
            prices.data = {**prices.data, 'bwSingle': 10}
        if case in ('zero', 'paused', 'orders', 'configured'):
            get_config(db,'workflow').data = {'unpaidTimeoutMinutes': 30}
            get_config(db,'fulfillment').data = dict(acceptingOrders=case != 'paused',
                deliveryEnabled=False, pickupEnabled=True, pickup={'address':'旧自取点'})
            # No contact on this otherwise operational installation.
            if case != 'configured':
                account = make_account(db)
                grant_staff(db, account, is_super_admin=True)
                if case == 'orders':
                    make_order(db, account.principal_id)
            db.flush()
            assert public_config(db)['serviceEnabled'] == (case != 'paused')
        db.commit()
        before = snapshot(db)
    migrate()
    with Session(engine) as db:
        row = db.get(Installation, 1)
        assert row.completed and not row.fresh and not claimable(db, row)
        assert before == snapshot(db)
        if case in ('zero','orders','paused'):
            assert public_config(db)['serviceEnabled'] == (case != 'paused')
    if case == 'orders':
        restore(engine)
        with Session(engine) as db:
            assert not db.scalar(select(Staff)).enabled
            assert not claimable(db, db.get(Installation, 1))
