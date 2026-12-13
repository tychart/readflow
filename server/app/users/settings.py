"""Per-account user settings.

These are profile data, not scheduling state, so they live on the user row:
remembered create-job model/voice, skip steps, and the reader/playback
preferences the settings page and the reader dialog both edit.

One setting deliberately does **not** live here: the streaming buffer window is
device-local (`web/src/state/playback-buffer.ts`) because the right size depends
on that device's memory, not on the account.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.identity import DEFAULT_USER_ID
from app.db.protocols import Database

SKIP_SECONDS_MIN = 1
SKIP_SECONDS_MAX = 120
DEFAULT_SKIP_SECONDS = 10

PLAYBACK_RATE_MIN = 0.1
PLAYBACK_RATE_MAX = 4.0
DEFAULT_PLAYBACK_RATE = 1.0

MOTION_MODES: tuple[str, ...] = ("auto", "reduced", "always")
DEFAULT_MOTION_MODE = "auto"

# The conveyor's window size is a choice between "fit the viewport" and a fixed
# number of chunk slots. Stored as text so the wire and the database agree.
CONVEYOR_WINDOW_SIZES: tuple[str, ...] = ("auto", "3", "4", "5")
DEFAULT_CONVEYOR_WINDOW_SIZE = "auto"


class SettingsValidationError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class UserSettings:
    """One account's settings. `None` model/voice means "never chosen"."""

    model_id: str | None = None
    voice_id: str | None = None
    skip_back_seconds: int = DEFAULT_SKIP_SECONDS
    skip_forward_seconds: int = DEFAULT_SKIP_SECONDS
    playback_rate: float = DEFAULT_PLAYBACK_RATE
    continuous_play: bool = True
    motion_mode: str = DEFAULT_MOTION_MODE
    show_conveyor: bool = True
    show_chunk_jump_buttons: bool = True
    smart_follow: bool = False
    conveyor_window_size: str = DEFAULT_CONVEYOR_WINDOW_SIZE


def _clamp_skip(seconds: int) -> int:
    return max(SKIP_SECONDS_MIN, min(SKIP_SECONDS_MAX, int(seconds)))


def _clamp_rate(rate: float) -> float:
    return max(PLAYBACK_RATE_MIN, min(PLAYBACK_RATE_MAX, float(rate)))


def _require_choice(value: str, choices: tuple[str, ...], label: str) -> str:
    if value not in choices:
        raise SettingsValidationError(f"Invalid {label}: {value!r}")
    return value


def _settings_from_user(user) -> UserSettings:
    return UserSettings(
        model_id=user.preferred_model_id,
        voice_id=user.preferred_voice_id,
        skip_back_seconds=user.skip_back_seconds,
        skip_forward_seconds=user.skip_forward_seconds,
        playback_rate=user.playback_rate,
        continuous_play=user.continuous_play,
        motion_mode=user.motion_mode,
        show_conveyor=user.show_conveyor,
        show_chunk_jump_buttons=user.show_chunk_jump_buttons,
        smart_follow=user.smart_follow,
        conveyor_window_size=user.conveyor_window_size,
    )


class UserSettingsService:
    """Reads and writes one user's account settings."""

    def __init__(self, database: Database, *, user_id: str = DEFAULT_USER_ID) -> None:
        self._db = database
        self._user_id = user_id

    async def get(self) -> UserSettings:
        async with self._db.transaction() as uow:
            user = await uow.users.get(self._user_id)
            if user is None:  # pragma: no cover - the adapters always have it
                raise KeyError(f"Unknown user '{self._user_id}'")
            return _settings_from_user(user)

    async def update(
        self,
        *,
        model_id: str | None = None,
        voice_id: str | None = None,
        skip_back_seconds: int | None = None,
        skip_forward_seconds: int | None = None,
        playback_rate: float | None = None,
        continuous_play: bool | None = None,
        motion_mode: str | None = None,
        show_conveyor: bool | None = None,
        show_chunk_jump_buttons: bool | None = None,
        smart_follow: bool | None = None,
        conveyor_window_size: str | None = None,
    ) -> UserSettings:
        """Apply the fields that were provided, atomically.

        Callers validate ids (supported model, owned voice) before calling: this
        service stores profile data, it does not own the catalogues. Numeric
        bounds and enum choices are checked here as the last line of defence.
        """
        if motion_mode is not None:
            _require_choice(motion_mode, MOTION_MODES, "motion mode")
        if conveyor_window_size is not None:
            _require_choice(conveyor_window_size, CONVEYOR_WINDOW_SIZES, "conveyor window size")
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
            if playback_rate is not None:
                user.playback_rate = _clamp_rate(playback_rate)
            if continuous_play is not None:
                user.continuous_play = continuous_play
            if motion_mode is not None:
                user.motion_mode = motion_mode
            if show_conveyor is not None:
                user.show_conveyor = show_conveyor
            if show_chunk_jump_buttons is not None:
                user.show_chunk_jump_buttons = show_chunk_jump_buttons
            if smart_follow is not None:
                user.smart_follow = smart_follow
            if conveyor_window_size is not None:
                user.conveyor_window_size = conveyor_window_size
            await uow.users.save(user)
            return _settings_from_user(user)
