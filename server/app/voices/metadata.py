"""The `meta.json` mirror written next to a voice's audio.

The database is authoritative; this file is for inspection and portability. It
deliberately does not duplicate the transcript (that is `ref.txt`) or the audio.
"""

from __future__ import annotations

from typing import Any

from app.core.time import to_iso
from app.db.models import Voice


def voice_meta(voice: Voice) -> dict[str, Any]:
    return {
        "id": voice.id,
        "display_name": voice.display_name,
        "description": voice.description,
        "model_ids": list(voice.model_ids),
        "seed_key": voice.seed_key,
        "reference_audio_seconds": voice.reference_audio_seconds,
        "created_at": to_iso(voice.created_at),
        "updated_at": to_iso(voice.updated_at),
    }
