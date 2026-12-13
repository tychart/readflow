"""Per-user account preferences: remembered model/voice and skip steps."""

from __future__ import annotations

from app.db.memory import MemoryDatabase
from app.db.models import User
from app.users.preferences import UserPreferences, UserPreferencesService


def _service(database: MemoryDatabase, user_id: str = "local") -> UserPreferencesService:
    return UserPreferencesService(database, user_id=user_id)


async def test_no_preference_until_the_user_chooses() -> None:
    """The create form falls back to the resident choice on a fresh install."""
    service = _service(MemoryDatabase())

    assert await service.get() == UserPreferences(
        model_id=None, voice_id=None, skip_back_seconds=10, skip_forward_seconds=10
    )


async def test_remember_persists_the_selection() -> None:
    database = MemoryDatabase()
    service = _service(database)

    remembered = await service.update(model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", voice_id="howard")

    assert remembered == UserPreferences(
        model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        voice_id="howard",
        skip_back_seconds=10,
        skip_forward_seconds=10,
    )
    # A fresh service over the same database reads it back: it is stored on the
    # user row, not held in this instance.
    assert (await _service(database).get()) == remembered


async def test_remember_overwrites_the_previous_choice() -> None:
    service = _service(MemoryDatabase())
    await service.update(model_id="Qwen/Qwen3-TTS-12Hz-0.6B-Base", voice_id="suzy")

    await service.update(model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", voice_id="howard")

    assert await service.get() == UserPreferences(
        model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        voice_id="howard",
        skip_back_seconds=10,
        skip_forward_seconds=10,
    )


async def test_preferences_are_per_user() -> None:
    database = MemoryDatabase()
    async with database.transaction() as uow:
        await uow.users.add(User(id="someone-else", username="other", display_name="Someone else"))

    await _service(database).update(model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", voice_id="howard")

    assert (await _service(database, user_id="someone-else").get()) == UserPreferences(
        model_id=None, voice_id=None, skip_back_seconds=10, skip_forward_seconds=10
    )


async def test_skip_steps_are_stored_per_user_and_clamped() -> None:
    database = MemoryDatabase()
    service = _service(database)

    updated = await service.update(skip_back_seconds=15, skip_forward_seconds=30)

    assert (updated.skip_back_seconds, updated.skip_forward_seconds) == (15, 30)
    assert (await _service(database).get()).skip_back_seconds == 15
    # Another account keeps its own transport.
    async with database.transaction() as uow:
        await uow.users.add(User(id="other", username="other-2", display_name="Other"))
    assert (await _service(database, user_id="other").get()).skip_back_seconds == 10

    # Out-of-range values are clamped, never stored raw.
    clamped = await service.update(skip_back_seconds=0, skip_forward_seconds=999)
    assert (clamped.skip_back_seconds, clamped.skip_forward_seconds) == (1, 120)


async def test_a_partial_update_leaves_the_other_fields_alone() -> None:
    service = _service(MemoryDatabase())
    await service.update(model_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", voice_id="howard")

    await service.update(skip_forward_seconds=25)

    preferences = await service.get()
    assert preferences.model_id == "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
    assert preferences.voice_id == "howard"
    assert preferences.skip_forward_seconds == 25
    assert preferences.skip_back_seconds == 10
