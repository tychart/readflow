"""per-user skip steps

The ±10s controls were hardcoded. The step belongs to the *account*, not the
device: the same listener expects the same transport in every browser, and a
phone and a desktop should not disagree about how far a skip goes.

Both columns carry a server default of 10 so existing rows migrate without a
backfill and the app's default stays the source of truth for new accounts.

Revision ID: b7c41d90e2a1
Revises: f1ae16381a68
Create Date: 2026-12-12 09:10:00.000000+00:00
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "b7c41d90e2a1"
down_revision = "f1ae16381a68"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column(
            "skip_back_seconds",
            sa.Integer,
            nullable=False,
            server_default=sa.text("10"),
        ),
    )
    op.add_column(
        "users",
        sa.Column(
            "skip_forward_seconds",
            sa.Integer,
            nullable=False,
            server_default=sa.text("10"),
        ),
    )


def downgrade() -> None:
    op.drop_column("users", "skip_forward_seconds")
    op.drop_column("users", "skip_back_seconds")
