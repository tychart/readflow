"""add account-owned custom voices

Revision ID: c84c9a2d51f0
Revises: b7c41d90e2a1
Create Date: 2026-12-13
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "c84c9a2d51f0"
down_revision: str | Sequence[str] | None = "b7c41d90e2a1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "custom_voices",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("user_id", sa.Text(), nullable=False),
        sa.Column("display_name", sa.Text(), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("reference_text", sa.Text(), nullable=False),
        sa.Column("reference_audio_bytes", sa.Integer(), nullable=False),
        sa.Column("reference_audio_seconds", sa.Float(precision=53), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "custom_voices_user_name_idx",
        "custom_voices",
        ["user_id", sa.text("lower(display_name)")],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("custom_voices_user_name_idx", table_name="custom_voices")
    op.drop_table("custom_voices")
