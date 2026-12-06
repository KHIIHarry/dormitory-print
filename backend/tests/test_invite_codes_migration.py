"""The invite-code data migration on isolated legacy PostgreSQL tables."""
from __future__ import annotations

import importlib.util
import re
import secrets
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import text


@pytest.fixture
def invite_connection(database_schema):
    with database_schema.connect() as connection:
        transaction = connection.begin()
        schema = 'invite_migration_' + secrets.token_hex(6)
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
        connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        connection.execute(
            text(
                'CREATE TABLE customer_accounts ('
                'id varchar(64) PRIMARY KEY, '
                'invite_code varchar(32) UNIQUE)'
            )
        )
        connection.execute(
            text(
                "INSERT INTO customer_accounts VALUES "
                "('a', '-LEGACY-1'), ('b', '_LEGACY-2'), "
                "('c', 'FRIEND-1'), ('d', '9ALNUM')"
            )
        )
        yield connection
        transaction.rollback()


def migration():
    path = Path(__file__).resolve().parents[1] / (
        'alembic/versions/d4f6b8c0e213_invite_codes_alphanumeric.py'
    )
    spec = importlib.util.spec_from_file_location('invite_codes_migration', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_upgrade(connection):
    with Operations.context(MigrationContext.configure(connection)):
        migration().upgrade()


def codes(connection):
    return dict(
        connection.execute(
            text('SELECT id, invite_code FROM customer_accounts')
        ).all()
    )


def test_migration_rewrites_only_codes_with_a_leading_symbol(invite_connection):
    connection = invite_connection
    run_upgrade(connection)
    values = codes(connection)

    for account_id in ('a', 'b'):
        assert re.fullmatch(r'[A-Za-z0-9]{16}', values[account_id]), values
    assert values['c'] == 'FRIEND-1'
    assert values['d'] == '9ALNUM'
    assert len(set(values.values())) == len(values)


def test_migration_is_idempotent(invite_connection):
    connection = invite_connection
    run_upgrade(connection)
    first = codes(connection)
    run_upgrade(connection)
    assert codes(connection) == first
