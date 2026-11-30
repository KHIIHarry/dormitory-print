"""merge notification reads and delivery address sync

Revision ID: b796f1f53a22
Revises: ae84f1d9b203, ed9a1c5b3410
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa


revision: str = 'b796f1f53a22'
down_revision: Union[str, Sequence[str], None] = ('ae84f1d9b203', 'ed9a1c5b3410')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
