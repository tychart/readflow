"""derive chunk media paths

`chunks.segment_path` / `chunks.wav_path` stored absolute filesystem paths. They
are gone because the media root is a deployment detail, not domain state:

- the paths were never used to serve audio (the segment/peaks routes resolve
  them from `(job, index, version)` through `MediaStore`); their only real jobs
  were the startup "is this take's audio still on disk?" check and the export,
- being absolute, they made moving the media directory (a new volume, a bind
  mount, a different dev root) indistinguishable from deleting every file, so a
  restart re-rendered the whole library,
- `MediaStore` now owns the layout and answers the same question from the take's
  identity, and the export asks it for the WAV paths.

Downgrade restores the columns empty; the values are reconstructible from
`(job_id, index, version)` and `READFLOW_MEDIA_DIR`, and this project's media
history is disposable while it is in development.

Revision ID: f1ae16381a68
Revises: aec8dd268076
Create Date: 2026-12-01 07:42:47.969456+00:00
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "f1ae16381a68"
down_revision = "aec8dd268076"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_column("chunks", "wav_path")
    op.drop_column("chunks", "segment_path")


def downgrade() -> None:
    op.add_column("chunks", sa.Column("segment_path", sa.Text(), nullable=True))
    op.add_column("chunks", sa.Column("wav_path", sa.Text(), nullable=True))
