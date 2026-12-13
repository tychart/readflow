from __future__ import annotations

import asyncio

from app.core.config import Settings
from app.core.ids import new_id
from app.core.time import utc_now
from app.db.models import CustomVoice
from app.db.protocols import Database
from app.synthesis.provider import SynthesisBadAudioError, validate_wav_bytes
from app.voices.store import VoiceStore


class VoiceValidationError(ValueError):
    pass


class VoiceConflictError(RuntimeError):
    pass


MAX_DESCRIPTION_CHARS = 500


def _clean_description(description: str | None) -> str | None:
    cleaned = description.strip() if description else None
    if cleaned and len(cleaned) > MAX_DESCRIPTION_CHARS:
        raise VoiceValidationError(
            f"Voice description must not exceed {MAX_DESCRIPTION_CHARS} characters"
        )
    return cleaned


class VoiceService:
    def __init__(
        self,
        database: Database,
        store: VoiceStore,
        settings: Settings,
        user_id: str,
    ) -> None:
        self._database = database
        self._store = store
        self._settings = settings
        self._user_id = user_id

    async def create(
        self,
        *,
        display_name: str,
        description: str | None,
        reference_text: str,
        wav_bytes: bytes,
    ) -> CustomVoice:
        name = display_name.strip()
        transcript = reference_text.strip()
        clean_description = _clean_description(description)
        if not 1 <= len(name) <= 80:
            raise VoiceValidationError("Voice name must be between 1 and 80 characters")
        if not 1 <= len(transcript) <= 4_000:
            raise VoiceValidationError("Reference transcript must be between 1 and 4000 characters")
        if not wav_bytes or len(wav_bytes) > self._settings.max_voice_bytes:
            raise VoiceValidationError(
                f"Reference WAV must not exceed {self._settings.max_voice_bytes} bytes"
            )
        try:
            info = validate_wav_bytes(wav_bytes)
        except SynthesisBadAudioError as exc:
            raise VoiceValidationError(str(exc)) from exc
        if not 3.0 <= info.duration_seconds <= 60.0:
            raise VoiceValidationError("Reference WAV must be between 3 and 60 seconds")

        async with self._database.transaction() as uow:
            voices = await uow.voices.list(self._user_id)
            if len(voices) >= self._settings.max_custom_voices_per_user:
                raise VoiceConflictError("Custom voice limit reached")
            if any(voice.display_name.casefold() == name.casefold() for voice in voices):
                raise VoiceConflictError("A custom voice with this name already exists")

        now = utc_now()
        voice = CustomVoice(
            id=f"custom_{new_id()}",
            user_id=self._user_id,
            display_name=name,
            description=clean_description,
            reference_text=transcript,
            reference_audio_bytes=len(wav_bytes),
            reference_audio_seconds=info.duration_seconds,
            created_at=now,
            updated_at=now,
        )
        await asyncio.to_thread(self._store.write, self._user_id, voice.id, wav_bytes)
        try:
            async with self._database.transaction() as uow:
                await uow.voices.add(voice)
        except ValueError as exc:
            await asyncio.to_thread(self._store.remove, self._user_id, voice.id)
            raise VoiceConflictError("A custom voice with this name already exists") from exc
        except BaseException:
            await asyncio.to_thread(self._store.remove, self._user_id, voice.id)
            raise
        return voice

    async def rename(
        self,
        voice_id: str,
        *,
        display_name: str,
        description: str | None,
    ) -> CustomVoice:
        name = display_name.strip()
        clean_description = _clean_description(description)
        if not 1 <= len(name) <= 80:
            raise VoiceValidationError("Voice name must be between 1 and 80 characters")
        async with self._database.transaction() as uow:
            voice = await uow.voices.get(self._user_id, voice_id)
            if voice is None:
                raise KeyError("Voice not found")
            voices = await uow.voices.list(self._user_id)
            if any(
                item.id != voice.id and item.display_name.casefold() == name.casefold()
                for item in voices
            ):
                raise VoiceConflictError("A custom voice with this name already exists")
            voice.display_name = name
            voice.description = clean_description
            voice.updated_at = utc_now()
            try:
                await uow.voices.save(voice)
            except ValueError as exc:
                raise VoiceConflictError("A custom voice with this name already exists") from exc
            return voice

    async def delete(self, voice_id: str) -> None:
        async with self._database.transaction() as uow:
            voice = await uow.voices.get(self._user_id, voice_id)
            if voice is None:
                raise KeyError("Voice not found")
            usage = await uow.voices.usage_count(self._user_id, voice_id)
            if usage:
                raise VoiceConflictError(f"Voice is used by {usage} job{'s' if usage != 1 else ''}")
            await uow.voices.delete(self._user_id, voice_id)
        await asyncio.to_thread(self._store.remove, self._user_id, voice_id)

    async def reference_path(self, voice_id: str):
        async with self._database.transaction() as uow:
            voice = await uow.voices.get(self._user_id, voice_id)
        if voice is None:
            raise KeyError("Voice not found")
        path = self._store.reference_path(self._user_id, voice_id)
        if not path.is_file():
            raise FileNotFoundError("Voice reference audio is missing")
        return path
