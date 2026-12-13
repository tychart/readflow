"""Durable reference-voice storage.

Every voice — user-created or seeded from the bundled examples — is a folder
under its owner's data directory:

    <root>/users/<user-id>/voices/<voice-id>/ref.wav
    <root>/users/<user-id>/voices/<voice-id>/ref.txt
    <root>/users/<user-id>/voices/<voice-id>/meta.json

The database is authoritative for everything the API exposes; the folder is a
self-contained mirror so a voice can be inspected, copied or re-imported
without a database client. `ref.wav` is the audio the model is conditioned on,
`ref.txt` is its exact transcript (that pairing is the whole contract), and
`meta.json` carries the descriptive metadata and model assignment.

Paths stay derived (`(user_id, voice_id)`), never stored: that is what lets the
data root move without the database disagreeing about where a voice lives.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from app.core.config import Settings
from app.media.data_root import DataRoot, require_segment
from app.media.durable import write_bytes_durable, write_text_durable


class VoiceStore:
    """Owns one account's voice folders and every byte written into them."""

    def __init__(self, settings: Settings, *, data_root: DataRoot | None = None) -> None:
        self._data = data_root or DataRoot(settings)

    def voice_dir(self, user_id: str, voice_id: str) -> Path:
        return self._data.voice_dir(user_id) / require_segment(voice_id, label="voice id")

    def reference_path(self, user_id: str, voice_id: str) -> Path:
        return self.voice_dir(user_id, voice_id) / "ref.wav"

    def transcript_path(self, user_id: str, voice_id: str) -> Path:
        return self.voice_dir(user_id, voice_id) / "ref.txt"

    def meta_path(self, user_id: str, voice_id: str) -> Path:
        return self.voice_dir(user_id, voice_id) / "meta.json"

    def write(
        self,
        user_id: str,
        voice_id: str,
        *,
        wav_bytes: bytes,
        transcript: str,
        meta: dict[str, Any],
    ) -> None:
        """Write the whole voice folder durably.

        Each file is written atomically, so a crash cannot leave a half-written
        WAV or transcript. The order is audio/transcript first, metadata last:
        `meta.json` is what a reader treats as "this folder is a voice", so it
        should be the last thing that appears.
        """
        directory = self.voice_dir(user_id, voice_id)
        write_bytes_durable(directory / "ref.wav", wav_bytes)
        write_text_durable(directory / "ref.txt", transcript.strip() + "\n")
        write_text_durable(
            directory / "meta.json",
            json.dumps(meta, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        )

    def remove(self, user_id: str, voice_id: str) -> None:
        shutil.rmtree(self.voice_dir(user_id, voice_id), ignore_errors=True)

    def exists(self, user_id: str, voice_id: str) -> bool:
        directory = self.voice_dir(user_id, voice_id)
        return (directory / "ref.wav").is_file() and (directory / "ref.txt").is_file()
