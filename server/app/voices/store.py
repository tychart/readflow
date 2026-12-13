from __future__ import annotations

import os
import re
import shutil
import tempfile
from pathlib import Path

from app.core.config import Settings
from app.media.store import MediaDirNotConfiguredError


class VoiceStore:
    """Durable reference-audio storage with derived, account-scoped paths."""

    def __init__(self, settings: Settings) -> None:
        if not settings.media_dir or not settings.media_dir.strip():
            raise MediaDirNotConfiguredError(
                "READFLOW_MEDIA_DIR is required for custom voice references"
            )
        self._root = Path(settings.media_dir).expanduser().resolve() / "voices"
        self._root.mkdir(parents=True, exist_ok=True)

    def reference_path(self, user_id: str, voice_id: str) -> Path:
        if not all(re.fullmatch(r"[A-Za-z0-9_-]+", part) for part in (user_id, voice_id)):
            raise ValueError("Invalid voice path identity")
        return self._root / user_id / voice_id / "ref.wav"

    def write(self, user_id: str, voice_id: str, data: bytes) -> Path:
        destination = self.reference_path(user_id, voice_id)
        destination.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(
            dir=destination.parent, prefix=".ref-", suffix=".tmp"
        )
        temporary = Path(temporary_name)
        try:
            with os.fdopen(descriptor, "wb") as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, destination)
            directory_fd = os.open(destination.parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        return destination

    def remove(self, user_id: str, voice_id: str) -> None:
        directory = self.reference_path(user_id, voice_id).parent
        shutil.rmtree(directory, ignore_errors=True)

    def exists(self, user_id: str, voice_id: str) -> bool:
        return self.reference_path(user_id, voice_id).is_file()
