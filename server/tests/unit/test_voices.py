"""Voice templates, per-account storage, seeding and the voice commands."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core.config import Settings
from app.db.memory import MemoryDatabase
from app.jobs.manager import JobManager
from app.voices.catalog import VoiceCatalog, VoiceNotFoundError
from app.voices.service import VoiceConflictError, VoiceService, VoiceValidationError
from app.voices.store import VoiceStore
from app.voices.templates import VoiceTemplates
from tests.helpers import build_wav_bytes

SMALL_MODEL = "qwen3_tts_0_6b_base_q8_0"
LARGE_MODEL = "qwen3_tts_1_7b_base_q8_0"


def _templates(tmp_path: Path) -> VoiceTemplates:
    voices_dir = tmp_path / "templates"
    for seed_key, display_name in (("suzy", "Suzy"), ("howard", "Howard")):
        voice_dir = voices_dir / seed_key
        voice_dir.mkdir(parents=True)
        (voice_dir / "meta.json").write_text(
            json.dumps({"display_name": display_name, "description": f"{display_name} voice"}),
            encoding="utf-8",
        )
        (voice_dir / "ref.txt").write_text("Reference text for tests.", encoding="utf-8")
        (voice_dir / "ref.wav").write_bytes(build_wav_bytes())
    return VoiceTemplates(Settings(voices_dir=str(voices_dir)), tmp_path)


def _settings(tmp_path: Path) -> Settings:
    return Settings(media_dir=str(tmp_path / "media"))


def _service(tmp_path: Path, database: MemoryDatabase) -> VoiceService:
    settings = _settings(tmp_path)
    return VoiceService(database, VoiceStore(settings), settings, user_id="local")


def _create(service: VoiceService, name: str = "Narrator", **overrides):
    return service.create(
        display_name=name,
        description=overrides.get("description"),
        reference_text=overrides.get("reference_text", "The exact reference transcript."),
        wav_bytes=overrides.get("wav_bytes", build_wav_bytes()),
        model_ids=overrides.get("model_ids"),
    )


def test_templates_require_every_file(tmp_path: Path) -> None:
    voice_dir = tmp_path / "templates" / "suzy"
    voice_dir.mkdir(parents=True)
    (voice_dir / "meta.json").write_text(json.dumps({"display_name": "Suzy"}), encoding="utf-8")
    (voice_dir / "ref.txt").write_text("Reference text.", encoding="utf-8")

    with pytest.raises(RuntimeError, match="missing required files"):
        VoiceTemplates(Settings(voices_dir=str(tmp_path / "templates")), tmp_path)


async def test_the_voice_store_writes_a_self_contained_folder(tmp_path: Path) -> None:
    store = VoiceStore(_settings(tmp_path))

    store.write(
        "local",
        "voice-1",
        wav_bytes=build_wav_bytes(),
        transcript="Exact words.",
        meta={"id": "voice-1", "display_name": "Narrator"},
    )

    folder = tmp_path / "media" / "users" / "local" / "voices" / "voice-1"
    assert (folder / "ref.wav").read_bytes() == build_wav_bytes()
    assert (folder / "ref.txt").read_text().strip() == "Exact words."
    assert json.loads((folder / "meta.json").read_text())["display_name"] == "Narrator"
    assert store.exists("local", "voice-1") is True
    store.remove("local", "voice-1")
    assert store.exists("local", "voice-1") is False


async def test_create_writes_the_row_and_the_folder(tmp_path: Path) -> None:
    service = _service(tmp_path, MemoryDatabase())

    voice = await _create(service)

    assert voice.model_ids == (
        "qwen3_tts_0_6b_base_q8_0",
        "qwen3_tts_0_6b_base_bf16",
        "qwen3_tts_1_7b_base_q8_0",
        "qwen3_tts_1_7b_base_bf16",
    )
    folder = tmp_path / "media" / "users" / "local" / "voices" / voice.id
    assert (folder / "ref.wav").is_file()
    assert json.loads((folder / "meta.json").read_text())["id"] == voice.id


async def test_model_assignment_is_validated_and_stored(tmp_path: Path) -> None:
    service = _service(tmp_path, MemoryDatabase())

    voice = await _create(service, model_ids=[SMALL_MODEL])
    assert voice.model_ids == (SMALL_MODEL,)

    with pytest.raises(VoiceValidationError, match="at least one model"):
        await _create(service, name="No models", model_ids=[])
    with pytest.raises(VoiceValidationError, match="Unknown model"):
        await _create(service, name="Unknown", model_ids=["not-a-model"])


async def test_update_replaces_audio_transcript_and_assignment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = _service(tmp_path, MemoryDatabase())
    voice = await _create(service)

    replaced = await service.update(
        voice.id,
        reference_text="A brand new transcript.",
        wav_bytes=build_wav_bytes(duration_seconds=4.0),
        model_ids=[LARGE_MODEL],
        display_name="Renamed",
    )
    assert replaced.display_name == "Renamed"
    assert replaced.reference_text == "A brand new transcript."
    assert replaced.reference_audio_seconds == 4.0
    assert replaced.model_ids == (LARGE_MODEL,)

    folder = tmp_path / "media" / "users" / "local" / "voices" / voice.id
    assert (folder / "ref.txt").read_text().strip() == "A brand new transcript."
    assert json.loads((folder / "meta.json").read_text())["display_name"] == "Renamed"


async def test_names_are_unique_and_used_voices_cannot_be_deleted(tmp_path: Path) -> None:
    database = MemoryDatabase()
    service = _service(tmp_path, database)
    voice = await _create(service)

    with pytest.raises(VoiceConflictError, match="already exists"):
        await _create(service, name="narrator")

    await JobManager(database).create_job(
        source_text="Hello there.",
        source_kind="text",
        model_id=SMALL_MODEL,
        voice_id=voice.id,
    )
    with pytest.raises(VoiceConflictError, match="used by 1 job"):
        await service.delete(voice.id)


async def test_the_catalog_rejects_a_voice_not_assigned_to_the_model(tmp_path: Path) -> None:
    database = MemoryDatabase()
    service = _service(tmp_path, database)
    voice = await _create(service, model_ids=[SMALL_MODEL])
    catalog = VoiceCatalog(database, VoiceStore(_settings(tmp_path)), _settings(tmp_path))

    await catalog.require_compatible("local", SMALL_MODEL, voice.id)
    with pytest.raises(ValueError, match="not assigned"):
        await catalog.require_compatible("local", LARGE_MODEL, voice.id)
    with pytest.raises(VoiceNotFoundError):
        await catalog.require_for_user("someone-else", voice.id)


async def test_seeding_copies_the_templates_once_per_account(tmp_path: Path) -> None:
    """An account gets Suzy and Howard once; a deleted example stays deleted."""
    database = MemoryDatabase()
    settings = _settings(tmp_path)
    templates = _templates(tmp_path)
    store = VoiceStore(settings)
    catalog = VoiceCatalog(database, store, settings)

    from app.voices.seeding import VoiceSeeder

    seeder = VoiceSeeder(database, store, templates)
    assert await seeder.ensure_all_users() == 2

    seeded = await catalog.list_for_user("local")
    assert {voice.display_name for voice in seeded} == {"Howard", "Suzy"}
    for voice in seeded:
        assert store.exists("local", voice.id)
        assert voice.compatible_model_ids

    # The marker means a second start (or a backfill) is a no-op even when the
    # user has since deleted an example.
    service = _service(tmp_path, database)
    await service.delete(next(voice.id for voice in seeded if voice.display_name == "Suzy"))
    assert await seeder.ensure_all_users() == 0
    assert {voice.display_name for voice in await catalog.list_for_user("local")} == {"Howard"}


async def test_the_default_voice_is_the_seeded_example(tmp_path: Path) -> None:
    database = MemoryDatabase()
    settings = _settings(tmp_path)
    store = VoiceStore(settings)
    VoiceCatalog(database, store, settings)  # import-order smoke for the resolver
    from app.voices.seeding import VoiceSeeder

    await VoiceSeeder(database, store, _templates(tmp_path)).ensure_all_users()
    catalog = VoiceCatalog(database, store, settings)

    default_id = await catalog.default_voice_id("local")
    voices = {voice.id: voice for voice in await catalog.list_for_user("local")}
    assert voices[default_id].display_name == "Suzy"
