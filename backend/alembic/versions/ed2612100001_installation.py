"""Record installation provenance without guessing from seeded business data."""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = 'ed2612100001'
down_revision = 'b246b7791ca0'
branch_labels = depends_on = None


def upgrade():
    table = op.create_table(
        'installation',
        sa.Column('id', sa.Integer, primary_key=True, autoincrement=False),
        sa.Column('fresh', sa.Boolean, nullable=False),
        sa.Column('claimed', sa.Boolean, nullable=False),
        sa.Column('completed', sa.Boolean, nullable=False),
        sa.Column('deferred', sa.Boolean, nullable=False),
        sa.Column('version', sa.Integer, nullable=False),
        sa.Column('saved', JSONB, nullable=False),
        sa.Column('code_hash', sa.String(64)),
        sa.Column('expires_at', sa.DateTime(timezone=True)),
        sa.Column('failures', sa.Integer, nullable=False),
        sa.CheckConstraint('id = 1'),
    )
    fresh = op.get_context().opts.get('empty_at_start', False)
    op.bulk_insert(table, [dict(id=1, fresh=fresh, claimed=not fresh,
                                completed=not fresh, deferred=False, version=1, saved=[], failures=0)])


def downgrade():
    op.drop_table('installation')
