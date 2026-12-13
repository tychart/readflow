from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from app.db.protocols import Database
from app.synthesis.catalog import MODEL_BY_ID, require_model
from app.voices.registry import VoicePrompt, VoiceRegistry
from app.voices.store import VoiceStore


class VoiceNotFoundError(LookupError):
    pass


class VoiceUnavailableError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class VoiceInfo:
    id: str
    display_name: str
    description: str | None
    kind: Literal["builtin", "custom"]
    compatible_model_ids: tuple[str, ...]
    reference_audio_seconds: float | None = None
    created_at: float | None = None


class VoiceCatalog:
    """The single resolver for built-in and account-owned voices."""

    def __init__(
        self,
        registry: VoiceRegistry,
        database: Database,
        store: VoiceStore,
    ) -> None:
        self._registry = registry
        self._database = database
        self._store = store

    async def list_for_user(self, user_id: str) -> list[VoiceInfo]:
        builtins = [
            VoiceInfo(
                id=voice.id,
                display_name=voice.display_name,
                description=voice.description,
                kind="builtin",
                compatible_model_ids=tuple(MODEL_BY_ID),
            )
            for voice in self._registry.list_voices()
        ]
        async with self._database.transaction() as uow:
            custom = await uow.voices.list(user_id)
        return builtins + [
            VoiceInfo(
                id=voice.id,
                display_name=voice.display_name,
                description=voice.description,
                kind="custom",
                compatible_model_ids=tuple(MODEL_BY_ID),
                reference_audio_seconds=voice.reference_audio_seconds,
                created_at=voice.created_at,
            )
            for voice in custom
        ]

    async def require_for_user(self, user_id: str, voice_id: str) -> VoiceInfo:
        try:
            builtin = self._registry.get_voice(voice_id)
        except KeyError:
            builtin = None
        if builtin is not None:
            return VoiceInfo(
                id=builtin.id,
                display_name=builtin.display_name,
                description=builtin.description,
                kind="builtin",
                compatible_model_ids=tuple(MODEL_BY_ID),
            )
        async with self._database.transaction() as uow:
            custom = await uow.voices.get(user_id, voice_id)
        if custom is None:
            raise VoiceNotFoundError("Voice not found")
        return VoiceInfo(
            id=custom.id,
            display_name=custom.display_name,
            description=custom.description,
            kind="custom",
            compatible_model_ids=tuple(MODEL_BY_ID),
            reference_audio_seconds=custom.reference_audio_seconds,
            created_at=custom.created_at,
        )

    async def require_compatible(self, user_id: str, model_id: str, voice_id: str) -> VoiceInfo:
        require_model(model_id)
        voice = await self.require_for_user(user_id, voice_id)
        if model_id not in voice.compatible_model_ids:
            raise ValueError("Voice is not compatible with the selected model")
        return voice

    async def prompt_for(self, voice_id: str) -> VoicePrompt:
        try:
            return self._registry.get_prompt(voice_id)
        except KeyError:
            pass
        async with self._database.transaction() as uow:
            voice = await uow.voices.get_any(voice_id)
        if voice is None:
            raise VoiceUnavailableError(f"Voice {voice_id} no longer exists")
        path = self._store.reference_path(voice.user_id, voice.id)
        if not path.is_file():
            raise VoiceUnavailableError(f"Voice audio is missing for {voice.id}")
        return VoicePrompt(
            voice_id=voice.id,
            reference_text=voice.reference_text,
            reference_audio_path=str(path),
        )
