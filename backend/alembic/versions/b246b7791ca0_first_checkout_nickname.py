"""Fill missing profile nicknames from the earliest registered checkout."""

from alembic import op

revision = 'b246b7791ca0'
down_revision = 'd89a064e18cf'
branch_labels = None
depends_on = None


def upgrade():
    # A claimed guest order has an owner but no checkout account.
    op.execute("""
        WITH first_checkout AS (
            SELECT DISTINCT ON (checkout_account_id)
                checkout_account_id, left(btrim(nickname), 40) AS nickname
            FROM orders
            WHERE checkout_account_id IS NOT NULL AND deleted_at IS NULL
              AND btrim(nickname) <> ''
            ORDER BY checkout_account_id, created_at, id
        )
        UPDATE customer_accounts AS a
        SET display_name = f.nickname, version = a.version + 1, updated_at = CURRENT_TIMESTAMP
        FROM first_checkout AS f
        WHERE a.id = f.checkout_account_id AND a.deleted_at IS NULL
          AND btrim(a.display_name) = ''
    """)


def downgrade():
    # A user may have chosen the same nickname. Never clear a profile on rollback.
    pass
