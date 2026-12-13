"""The reference prompt one synthesis request is conditioned on."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(slots=True)
class VoicePrompt:
    """A reference-conditioned request: audio plus its exact transcript."""

    voice_id: str
    reference_text: str
    reference_audio_path: str
