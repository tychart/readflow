"""The bundled example voices, used only to seed new accounts.

These folders are *templates*, not runtime voices. At startup (or when an
account is created) each template is copied into the owner's data directory and
becomes an ordinary voice row. After that the user owns it: renaming,
re-recording or deleting a seeded voice is allowed and it is never recreated.

Strictness is deliberate: a missing template is a broken image, not an empty
catalog, so the app refuses to start and says which files are missing.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from app.core.config import Settings
from app.synthesis.provider import SynthesisBadAudioError, validate_wav_bytes


@dataclass(frozen=True, slots=True)
class VoiceTemplate:
    """One seed voice as it exists in the image."""

    seed_key: str
    display_name: str
    description: str | None
    reference_text: str
    wav_bytes: bytes
    duration_seconds: float


class VoiceTemplates:
    """Discovery of the bundled voice folders (fail fast, like a voice registry)."""

    def __init__(self, settings: Settings, base_dir: Path) -> None:
        self._voices_dir = base_dir / settings.voices_dir
        self._templates: dict[str, VoiceTemplate] = {}
        self._load_templates()

    def list_templates(self) -> list[VoiceTemplate]:
        return sorted(self._templates.values(), key=lambda item: item.display_name.lower())

    def get_template(self, seed_key: str) -> VoiceTemplate:
        try:
            return self._templates[seed_key]
        except KeyError as exc:
            raise KeyError(f"Unknown voice template '{seed_key}'") from exc

    def _load_templates(self) -> None:
        if not self._voices_dir.exists():
            raise RuntimeError(
                f"Voice template directory '{self._voices_dir}' does not exist. "
                "Provide the bundled voices under server/voices/<voice_id>/."
            )
        for voice_dir in sorted(self._voices_dir.iterdir()):
            if not voice_dir.is_dir():
                continue
            meta_path = voice_dir / "meta.json"
            ref_audio_path = voice_dir / "ref.wav"
            ref_text_path = voice_dir / "ref.txt"
            missing = [
                str(path.name)
                for path in (meta_path, ref_audio_path, ref_text_path)
                if not path.exists()
            ]
            if missing:
                raise RuntimeError(
                    f"Voice template '{voice_dir.name}' is missing required files: "
                    f"{', '.join(missing)}"
                )
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            reference_text = ref_text_path.read_text(encoding="utf-8").strip()
            if not reference_text:
                raise RuntimeError(f"Voice template '{voice_dir.name}' has an empty ref.txt")
            wav_bytes = ref_audio_path.read_bytes()
            try:
                duration = validate_wav_bytes(wav_bytes).duration_seconds
            except SynthesisBadAudioError as exc:
                raise RuntimeError(
                    f"Voice template '{voice_dir.name}' has an invalid ref.wav: {exc}"
                ) from exc
            if not 3.0 <= duration <= 60.0:
                raise RuntimeError(
                    f"Voice template '{voice_dir.name}' must be between 3 and 60 seconds"
                )
            self._templates[voice_dir.name] = VoiceTemplate(
                seed_key=voice_dir.name,
                display_name=meta.get("display_name", voice_dir.name.replace("_", " ").title()),
                description=meta.get("description"),
                reference_text=reference_text,
                wav_bytes=wav_bytes,
                duration_seconds=duration,
            )
        if not self._templates:
            raise RuntimeError(
                f"No voice templates were discovered in '{self._voices_dir}'. "
                "Add the bundled voice folders before starting the app."
            )
