"""Replace legacy invite codes that start with a symbol.

Revision ID: d4f6b8c0e213
Revises: 830a9c1e57c2
"""
from __future__ import annotations

import re
import secrets
import string

import sqlalchemy as sa
from alembic import op

revision = 'd4f6b8c0e213'
down_revision = '830a9c1e57c2'
branch_labels = None
depends_on = None

_ALPHABET = string.ascii_letters + string.digits
_LENGTH = 16
_ALPHANUMERIC_START = re.compile(r'^[A-Za-z0-9]')


def _new_code() -> str:
    return ''.join(secrets.choice(_ALPHABET) for _ in range(_LENGTH))


def upgrade() -> None:
    bind = op.get_bind()
    # Serialise against registrations while the affected rows are rewritten.
    op.execute('LOCK TABLE customer_accounts IN SHARE ROW EXCLUSIVE MODE')
    rows = bind.execute(
        sa.text('SELECT id, invite_code FROM customer_accounts')
    ).all()
    taken = {code for _, code in rows if code}
    for account_id, code in rows:
        if code and _ALPHANUMERIC_START.match(code):
            continue
        replacement = _new_code()
        while replacement in taken:
            replacement = _new_code()
        bind.execute(
            sa.text(
                'UPDATE customer_accounts SET invite_code = :code WHERE id = :id'
            ),
            {'code': replacement, 'id': account_id},
        )
        taken.add(replacement)


def downgrade() -> None:
    # The previous values were random tokens; there is nothing meaningful to restore.
    pass
