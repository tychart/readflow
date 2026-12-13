"""Account-owned voice commands (create, edit, delete).

A voice is one database row plus one folder (`VoiceStore`). Every public method
is one transaction: load, validate, write the folder, persist. Validation always
happens before a write, so a rejected update changes nothing.
"""

from __future__ import annotations

import asyncio

from app.core.config import Settings
from app.core.ids import new_id
from app.core.time import utc_now
from app.db.models import Voice
from app.db.protocols import Database
from app.synthesis.catalog import MODEL_BY_ID, capable_model_ids
from app.synthesis.provider import SynthesisBadAudioError, validate_wav_bytes
from app.voices.metadata import voice_meta
from app.voices.store import VoiceStore


class VoiceValidationError(ValueError):
    pass


class VoiceConflictError(RuntimeError):
    pass


MAX_DESCRIPTION_CHARS = 500
MAX_NAME_CHARS = 80
MAX_TRANSCRIPT_CHARS = 4_000
MIN_REFERENCE_SECONDS = 3.0
MAX_REFERENCE_SECONDS = 60.0


def _clean_description(description: str | None) -> str | None:
    cleaned = description.strip() if description else None
    if cleaned and len(cleaned) > MAX_DESCRIPTION_CHARS:
        raise VoiceValidationError(
            f"Voice description must not exceed {MAX_DESCRIPTION_CHARS} characters"
        )
    return cleaned


def _clean_name(display_name: str) -> str:
    name = display_name.strip()
    if not 1 <= len(name) <= MAX_NAME_CHARS:
        raise VoiceValidationError(f"Voice name must be between 1 and {MAX_NAME_CHARS} characters")
    return name


def _clean_transcript(reference_text: str) -> str:
    transcript = reference_text.strip()
    if not 1 <= len(transcript) <= MAX_TRANSCRIPT_CHARS:
        raise VoiceValidationError(
            f"Reference transcript must be between 1 and {MAX_TRANSCRIPT_CHARS} characters"
        )
    return transcript


def _validate_wav(wav_bytes: bytes, max_bytes: int) -> float:
    if not wav_bytes or len(wav_bytes) > max_bytes:
        raise VoiceValidationError(f"Reference WAV must not exceed {max_bytes} bytes")
    try:
        info = validate_wav_bytes(wav_bytes)
    except SynthesisBadAudioError as exc:
        raise VoiceValidationError(str(exc)) from exc
    if not MIN_REFERENCE_SECONDS <= info.duration_seconds <= MAX_REFERENCE_SECONDS:
        raise VoiceValidationError(
            f"Reference WAV must be between {MIN_REFERENCE_SECONDS:.0f} and "
            f"{MAX_REFERENCE_SECONDS:.0f} seconds"
        )
    return info.duration_seconds


def resolve_assigned_models(requested: list[str] | tuple[str, ...] | None) -> tuple[str, ...]:
    """Validate a voice's model assignment, in catalog order."""
    capable = capable_model_ids()
    if requested is None:
        return capable
    wanted = set(requested)
    unknown = wanted - set(MODEL_BY_ID)
    if unknown:
        raise VoiceValidationError(f"Unknown model(s): {', '.join(sorted(unknown))}")
    unsupported = [model_id for model_id in wanted if model_id not in capable]
    if unsupported:
        raise VoiceValidationError(
            "This voice cannot be assigned to: " + ", ".join(sorted(unsupported))
        )
    if not wanted:
        raise VoiceValidationError("Assign the voice to at least one model")
    return tuple(model_id for model_id in capable if model_id in wanted)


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
        model_ids: list[str] | None = None,
    ) -> Voice:
        name = _clean_name(display_name)
        transcript = _clean_transcript(reference_text)
        clean_description = _clean_description(description)
        assigned = resolve_assigned_models(model_ids)
        duration = _validate_wav(wav_bytes, self._settings.max_voice_bytes)

        async with self._database.transaction() as uow:
            voices = await uow.voices.list(self._user_id)
            if len(voices) >= self._settings.max_voices_per_user:
                raise VoiceConflictError("Voice limit reached")
            if any(voice.display_name.casefold() == name.casefold() for voice in voices):
                raise VoiceConflictError("A voice with this name already exists")

        now = utc_now()
        voice = Voice(
            id=new_id(),
            user_id=self._user_id,
            display_name=name,
            description=clean_description,
            reference_text=transcript,
            reference_audio_bytes=len(wav_bytes),
            reference_audio_seconds=duration,
            model_ids=assigned,
            seed_key=None,
            created_at=now,
            updated_at=now,
        )
        await asyncio.to_thread(self._write_folder, voice, wav_bytes)
        try:
            async with self._database.transaction() as uow:
                await uow.voices.add(voice)
        except BaseException:
            await asyncio.to_thread(self._store.remove, self._user_id, voice.id)
            raise
        return voice

    async def update(
        self,
        voice_id: str,
        *,
        display_name: str | None = None,
        description: str | None = None,
        reference_text: str | None = None,
        wav_bytes: bytes | None = None,
        model_ids: list[str] | None = None,
    ) -> Voice:
        """Apply the provided fields. Seeded examples are ordinary voices here.

        The folder is written first and restored on a failed save, so a database
        row never points at audio that disagrees with it.
        """
        async with self._database.transaction() as uow:
            voice = await uow.voices.get(self._user_id, voice_id)
            if voice is None:
                raise KeyError("Voice not found")
            voices = await uow.voices.list(self._user_id)

            previous = Voice(
                id=voice.id,
                user_id=voice.user_id,
                display_name=voice.display_name,
                description=voice.description,
                reference_text=voice.reference_text,
                reference_audio_bytes=voice.reference_audio_bytes,
                reference_audio_seconds=voice.reference_audio_seconds,
                model_ids=voice.model_ids,
                seed_key=voice.seed_key,
                created_at=voice.created_at,
                updated_at=voice.updated_at,
            )
            previous_wav = None

            if display_name is not None:
                name = _clean_name(display_name)
                if any(
                    item.id != voice.id and item.display_name.casefold() == name.casefold()
                    for item in voices
                ):
                    raise VoiceConflictError("A voice with this name already exists")
                voice.display_name = name
            if description is not None:
                voice.description = _clean_description(description)
            if reference_text is not None:
                voice.reference_text = _clean_transcript(reference_text)
            if model_ids is not None:
                voice.model_ids = resolve_assigned_models(model_ids)
            if wav_bytes is not None:
                duration = _validate_wav(wav_bytes, self._settings.max_voice_bytes)
                previous_wav = await asyncio.to_thread(self._read_reference, voice)
                voice.reference_audio_bytes = len(wav_bytes)
                voice.reference_audio_seconds = duration
            voice.updated_at = utc_now()

            await asyncio.to_thread(self._write_folder, voice, wav_bytes)
            try:
                await uow.voices.save(voice)
            except BaseException:
                await asyncio.to_thread(self._write_folder, previous, previous_wav)
                raise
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

    def _write_folder(self, voice: Voice, wav_bytes: bytes | None) -> None:
        """Write the voice's mirror folder, reusing the stored audio if unchanged."""
        audio = wav_bytes if wav_bytes is not None else self._read_reference(voice)
        self._store.write(
            self._user_id,
            voice.id,
            wav_bytes=audio,
            transcript=voice.reference_text,
            meta=voice_meta(voice),
        )

    def _read_reference(self, voice: Voice) -> bytes:
        return self._store.reference_path(self._user_id, voice.id).read_bytes()
