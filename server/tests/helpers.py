"""Small builders shared by tests (never imported by application code)."""

from __future__ import annotations

import io
import struct
import wave


def build_wav_bytes(duration_seconds: float = 3.0, sample_rate: int = 24_000) -> bytes:
    """A valid mono 16-bit PCM WAV, long enough to pass voice validation."""
    frames = int(duration_seconds * sample_rate)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(struct.pack(f"<{frames}h", *([8000] * frames)))
    return buffer.getvalue()
