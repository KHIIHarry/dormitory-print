"""Allow pickup orders without delivery bookings.

Revision ID: d89a064e18cf
Revises: d4f6b8c0e213
"""
from alembic import op
import sqlalchemy as sa

revision = 'd89a064e18cf'
down_revision = 'd4f6b8c0e213'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('orders', sa.Column(
        'fulfillment_method', sa.String(8), server_default='DELIVERY', nullable=False,
    ))
    op.alter_column('orders', 'location_id', nullable=True)
    op.alter_column('orders', 'requested_slot_id', nullable=True)
    op.create_check_constraint(
        'ck_orders_fulfillment_fields', 'orders',
        "(fulfillment_method = 'DELIVERY' AND location_id IS NOT NULL AND requested_slot_id IS NOT NULL) OR "
        "(fulfillment_method = 'PICKUP' AND location_id IS NULL AND requested_slot_id IS NULL AND confirmed_slot_id IS NULL)",
    )
    op.create_index('ix_orders_fulfillment_status', 'orders', ['fulfillment_method', 'status'])


def downgrade():
    op.drop_index('ix_orders_fulfillment_status', table_name='orders')
    op.drop_constraint('ck_orders_fulfillment_fields', 'orders', type_='check')
    # A database with pickup orders must keep this schema. PostgreSQL rejects
    # this alteration if any of those orders exist and rolls the migration back.
    op.alter_column('orders', 'requested_slot_id', nullable=False)
    op.alter_column('orders', 'location_id', nullable=False)
    op.drop_column('orders', 'fulfillment_method')
