"""Release legacy fulfillment locks for approved partial refunds only."""
from alembic import op

revision = 'b9332dc1ef91'
down_revision = 'ed2612100001'
branch_labels = depends_on = None


def upgrade():
    # Never record a payment or change production/dispatch facts here. Leave
    # ambiguous orders (another open refund, missing amount) for review.
    op.execute("""
        UPDATE orders AS o
        SET refund_locked = false, version = o.version + 1, updated_at = now()
        WHERE o.refund_locked AND o.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM after_sales AS a
            WHERE a.order_id = o.id AND a.deleted_at IS NULL
              AND a.solution = 'REFUND' AND a.responsibility = 'MERCHANT'
              AND a.status = 'REFUND_APPROVED'
              AND a.approved_cents >= 0
              AND a.approved_cents < o.cash_received_cents - o.refunded_cents
              AND NOT EXISTS (
                SELECT 1 FROM after_sales AS other
                WHERE other.order_id = o.id AND other.id <> a.id
                  AND other.deleted_at IS NULL AND other.solution = 'REFUND'
                  AND other.status IN ('REQUESTED', 'REVIEW_PENDING', 'REFUND_APPROVED')
              )
          )
    """)


def downgrade():
    # Restore the old rule only for approvals that still await recording.
    op.execute("""
        UPDATE orders AS o
        SET refund_locked = true, version = o.version + 1, updated_at = now()
        WHERE NOT o.refund_locked AND o.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM after_sales AS a
            WHERE a.order_id = o.id AND a.deleted_at IS NULL
              AND a.solution = 'REFUND' AND a.status = 'REFUND_APPROVED'
          )
    """)
