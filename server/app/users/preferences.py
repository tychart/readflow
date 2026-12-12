"""Per-user account preferences.

Remembered create-job model/voice and the skip steps live on the user row
(`app.db.models.User`) because that is where profile data belongs; nothing here
is scheduling state. Skip steps are per account, not per device, so the same
listener gets the same transport on every browser.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.identity import DEFAULT_USER_ID
from app.db.protocols import Database

# Clamp the skip steps the same way the player does (see web/src/state).
SKIP_SECONDS_MIN = 1
SKIP_SECONDS_MAX = 120
DEFAULT_SKIP_SECONDS = 10


@dataclass(frozen=True, slots=True)
class UserPreferences:
    """Profile preferences. `None` model/voice means "never chosen"."""

    model_id: str | None = None
    voice_id: str | None = None
    skip_back_seconds: int = DEFAULT_SKIP_SECONDS
    skip_forward_seconds: int = DEFAULT_SKIP_SECONDS


def _clamp_skip(seconds: int) -> int:
    return max(SKIP_SECONDS_MIN, min(SKIP_SECONDS_MAX, int(seconds)))


class UserPreferencesService:
    """Reads and writes one user's remembered preferences."""

    def __init__(self, database: Database, *, user_id: str = DEFAULT_USER_ID) -> None:
        self._db = database
        self._user_id = user_id

    async def get(self) -> UserPreferences:
        async with self._db.transaction() as uow:
            user = await uow.users.get(self._user_id)
            if user is None:  # pragma: no cover - the adapters always have it
                raise KeyError(f"Unknown user '{self._user_id}'")
            return UserPreferences(
                model_id=user.preferred_model_id,
                voice_id=user.preferred_voice_id,
                skip_back_seconds=user.skip_back_seconds,
                skip_forward_seconds=user.skip_forward_seconds,
            )

    async def update(
        self,
        *,
        model_id: str | None = None,
        voice_id: str | None = None,
        skip_back_seconds: int | None = None,
        skip_forward_seconds: int | None = None,
    ) -> UserPreferences:
        """Apply the fields that were provided, atomically.

        Callers validate ids (supported model, known voice) before calling: this
        service stores profile data, it does not own the catalogues. Skip steps
        are clamped here as a last line of defence.
        """
        async with self._db.transaction() as uow:
            user = await uow.users.get(self._user_id)
            if user is None:  # pragma: no cover - the adapters always have it
                raise KeyError(f"Unknown user '{self._user_id}'")
            if model_id is not None:
                user.preferred_model_id = model_id
            if voice_id is not None:
                user.preferred_voice_id = voice_id
            if skip_back_seconds is not None:
                user.skip_back_seconds = _clamp_skip(skip_back_seconds)
            if skip_forward_seconds is not None:
                user.skip_forward_seconds = _clamp_skip(skip_forward_seconds)
            await uow.users.save(user)
            return UserPreferences(
                model_id=user.preferred_model_id,
                voice_id=user.preferred_voice_id,
                skip_back_seconds=user.skip_back_seconds,
                skip_forward_seconds=user.skip_forward_seconds,
            )
