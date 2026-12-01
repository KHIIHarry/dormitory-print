"""Store additional delivery proof photos.

Revision ID: 830a9c1e57c2
Revises: b796f1f53a22
"""
from alembic import op
import sqlalchemy as sa

revision = '830a9c1e57c2'
down_revision = 'b796f1f53a22'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'delivery_proof_photos',
        sa.Column('proof_id', sa.String(length=64), nullable=False),
        sa.Column('position', sa.Integer(), nullable=False),
        sa.Column('asset_id', sa.String(length=64), nullable=False),
        sa.ForeignKeyConstraint(['proof_id'], ['delivery_proofs.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['asset_id'], ['assets.id']),
        sa.PrimaryKeyConstraint('proof_id', 'position'),
        sa.CheckConstraint('position BETWEEN 2 AND 5', name='ck_delivery_proof_photo_position'),
        sa.UniqueConstraint('proof_id', 'asset_id', name='uq_delivery_proof_photo_asset'),
    )
    op.create_index('ix_delivery_proof_photos_asset_id', 'delivery_proof_photos', ['asset_id'])


def downgrade() -> None:
    op.drop_table('delivery_proof_photos')
