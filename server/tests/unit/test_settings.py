"""Per-user account settings: create-job memory, transport and reading prefs."""

from __future__ import annotations

import pytest

from app.db.memory import MemoryDatabase
from app.db.models import User
from app.users.settings import (
    DEFAULT_CONVEYOR_WINDOW_SIZE,
    DEFAULT_MOTION_MODE,
    DEFAULT_PLAYBACK_RATE,
    SettingsValidationError,
    UserSettings,
    UserSettingsService,
)

MODEL = "qwen3_tts_0_6b_base_q8_0"


def _service(database: MemoryDatabase, user_id: str = "local") -> UserSettingsService:
    return UserSettingsService(database, user_id=user_id)


def _defaults(**overrides) -> UserSettings:
    values = {
        "model_id": None,
        "voice_id": None,
        "skip_back_seconds": 10,
        "skip_forward_seconds": 10,
        "playback_rate": DEFAULT_PLAYBACK_RATE,
        "continuous_play": True,
        "motion_mode": DEFAULT_MOTION_MODE,
        "show_conveyor": True,
        "show_chunk_jump_buttons": True,
        "smart_follow": False,
        "conveyor_window_size": DEFAULT_CONVEYOR_WINDOW_SIZE,
    }
    values.update(overrides)
    return UserSettings(**values)


async def test_a_fresh_account_has_documented_defaults() -> None:
    """The create form falls back to the resident choice; everything else is on."""
    assert await _service(MemoryDatabase()).get() == _defaults()


async def test_remembered_choices_persist_on_the_user_row() -> None:
    database = MemoryDatabase()
    remembered = await _service(database).update(model_id=MODEL, voice_id="voice-howard")

    assert remembered == _defaults(model_id=MODEL, voice_id="voice-howard")
    # A fresh service over the same database reads it back.
    assert (await _service(database).get()) == remembered


async def test_settings_are_per_user() -> None:
    database = MemoryDatabase()
    async with database.transaction() as uow:
        await uow.users.add(User(id="someone-else", username="other", display_name="Someone else"))

    await _service(database).update(model_id=MODEL, playback_rate=1.5)

    assert (await _service(database, user_id="someone-else").get()) == _defaults()


async def test_partial_update_leaves_every_other_field_alone() -> None:
    service = _service(MemoryDatabase())
    await service.update(model_id=MODEL, smart_follow=True, playback_rate=1.75)

    await service.update(skip_forward_seconds=25)

    stored = await service.get()
    assert stored.model_id == MODEL
    assert stored.smart_follow is True
    assert stored.playback_rate == 1.75
    assert stored.skip_forward_seconds == 25
    assert stored.skip_back_seconds == 10


async def test_numeric_bounds_are_clamped_and_enums_rejected() -> None:
    service = _service(MemoryDatabase())

    clamped = await service.update(
        skip_back_seconds=0,
        skip_forward_seconds=999,
        playback_rate=99.0,
    )
    assert (clamped.skip_back_seconds, clamped.skip_forward_seconds) == (1, 120)
    assert clamped.playback_rate == 4.0

    with pytest.raises(SettingsValidationError):
        await service.update(motion_mode="bouncy")
    with pytest.raises(SettingsValidationError):
        await service.update(conveyor_window_size="7")
    # A rejected update changes nothing.
    assert (await service.get()).motion_mode == DEFAULT_MOTION_MODE


async def test_reader_preferences_round_trip() -> None:
    service = _service(MemoryDatabase())

    updated = await service.update(
        playback_rate=1.25,
        continuous_play=False,
        motion_mode="reduced",
        show_conveyor=False,
        show_chunk_jump_buttons=False,
        smart_follow=True,
        conveyor_window_size="4",
    )

    assert updated.playback_rate == 1.25
    assert updated.continuous_play is False
    assert updated.motion_mode == "reduced"
    assert updated.show_conveyor is False
    assert updated.show_chunk_jump_buttons is False
    assert updated.smart_follow is True
    assert updated.conveyor_window_size == "4"
