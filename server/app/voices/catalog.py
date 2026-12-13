"""The runtime resolver for a user's voices.

Every voice is an account-owned row plus a folder (see `VoiceStore`); there is
no separate built-in catalogue any more. Seeded examples are ordinary rows, so
the resolver has exactly one lookup path and one ownership rule.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.config import Settings
from app.db.protocols import Database
from app.synthesis.catalog import capable_model_ids, require_model
from app.voices.prompt import VoicePrompt
from app.voices.store import VoiceStore


class VoiceNotFoundError(LookupError):
    pass


class VoiceUnavailableError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class VoiceInfo:
    """A voice as the API exposes it."""

    id: str
    display_name: str
    description: str | None
    reference_text: str
    compatible_model_ids: tuple[str, ...]
    reference_audio_seconds: float | None = None
    created_at: float | None = None


def _assigned_models(model_ids: tuple[str, ...]) -> tuple[str, ...]:
    """Drop ids that are no longer selectable (a removed or incapable model)."""
    capable = set(capable_model_ids())
    return tuple(model_id for model_id in model_ids if model_id in capable)


class VoiceCatalog:
    """Resolves voices for job creation, dispatch and the API."""

    def __init__(self, database: Database, store: VoiceStore, settings: Settings) -> None:
        self._database = database
        self._store = store
        self._default_seed_key = settings.runtime.default_voice_id

    async def list_for_user(self, user_id: str) -> list[VoiceInfo]:
        async with self._database.transaction() as uow:
            voices = await uow.voices.list(user_id)
        return [self._info(voice) for voice in voices]

    async def require_for_user(self, user_id: str, voice_id: str) -> VoiceInfo:
        """Resolve one of the account's voices by id or by seed key.

        A seed key (`suzy`, `howard`) is a stable alias for that account's copy
        of a bundled example, so the app default and existing callers keep
        working without knowing the copy's generated id. Ids win when both
        could match, but that cannot actually collide: rows use UUIDs.
        """
        async with self._database.transaction() as uow:
            voice = await uow.voices.get(user_id, voice_id)
            if voice is None:
                voice = await uow.voices.get_by_seed_key(user_id, voice_id)
        if voice is None:
            raise VoiceNotFoundError("Voice not found")
        return self._info(voice)

    async def require_compatible(self, user_id: str, model_id: str, voice_id: str) -> VoiceInfo:
        model = require_model(model_id)
        voice = await self.require_for_user(user_id, voice_id)
        if not model.supports_voice_cloning:
            raise ValueError(f"{model.display_name} does not accept reference voices")
        if model_id not in voice.compatible_model_ids:
            raise ValueError("Voice is not assigned to the selected model")
        return voice

    async def default_voice_id(self, user_id: str) -> str:
        """The account's default voice.

        Prefers the row seeded from `runtime.default_voice_id` (usually Suzy),
        then any voice. A user with no voices at all cannot create a job, and
        the caller turns that into a clear error.
        """
        async with self._database.transaction() as uow:
            voices = await uow.voices.list(user_id)
        if not voices:
            raise VoiceUnavailableError(
                "This account has no voices yet. Add one under Settings → Voices."
            )
        for voice in voices:
            if voice.seed_key == self._default_seed_key:
                return voice.id
        return voices[0].id

    async def prompt_for(self, voice_id: str) -> VoicePrompt:
        """Resolve the reference audio for a chunk's voice (system scope).

        Voices are stored per account, so the owner comes from the row itself.
        This is the scheduler's path and never reaches an HTTP handler.
        """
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

    @staticmethod
    def _info(voice) -> VoiceInfo:
        return VoiceInfo(
            id=voice.id,
            display_name=voice.display_name,
            description=voice.description,
            reference_text=voice.reference_text,
            compatible_model_ids=_assigned_models(voice.model_ids),
            reference_audio_seconds=voice.reference_audio_seconds,
            created_at=voice.created_at,
        )
