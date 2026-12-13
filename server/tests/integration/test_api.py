import asyncio
import io
import json
import logging
import threading
import wave
from typing import Any, cast

import pytest
from httpx import ASGITransport, AsyncClient

from app.chunking.planner import ChunkPlan
from app.jobs.models import ChunkStatus
from app.synthesis.worker import RenderedChunkResult


class _FakeWebSocket:
    def __init__(self) -> None:
        self.messages: list[dict[str, object]] = []

    async def accept(self) -> None:
        return None

    async def send_text(self, payload: str) -> None:
        self.messages.append(json.loads(payload))


def _build_wav_bytes(duration_frames: int = 2400, sample_rate: int = 24_000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(b"\x00\x00" * duration_frames)
    return buffer.getvalue()


async def _seed_written_chunk(services, job, index: int):
    chunk = await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text=f"Chunk {index}", char_start=index * 10, char_end=index * 10 + 7),
    )
    duration_seconds = services.media_store.package_wav_chunk(
        "local", job.id, chunk.index, _build_wav_bytes()
    )
    await services.jobs.mark_chunk_written(chunk, duration_seconds=duration_seconds)
    return chunk


async def test_create_job_and_fetch_manifest(client, services):
    response = await client.post(
        "/api/jobs",
        data={"text": "Hello world. This should become speech.", "voice_id": "suzy"},
    )
    assert response.status_code == 200
    job = response.json()["job"]

    await services.scheduler.run_once()

    detail_response = await client.get(f"/api/jobs/{job['id']}")
    manifest_response = await client.get(f"/api/jobs/{job['id']}/manifest")

    assert detail_response.status_code == 200
    assert manifest_response.status_code == 200
    manifest = manifest_response.json()
    assert manifest["mime_type"].startswith("audio/mp4")
    assert manifest["init_segment_url"] is not None
    assert manifest["audio_epoch"] == 0
    written = [chunk for chunk in manifest["chunks"] if chunk["status"] == "written"]
    assert written, "expected at least one written chunk"
    chunk = written[0]
    # The take identity is in the URL so a reprocess/re-render cannot be served
    # from the browser's cache.
    assert chunk["peaks_url"] == (
        f"/api/jobs/{job['id']}/chunks/{chunk['index']}/peaks"
        f"?v={chunk['version']}&e={manifest['audio_epoch']}"
    )

    peaks_response = await client.get(chunk["peaks_url"])
    assert peaks_response.status_code == 200
    assert peaks_response.headers["content-type"].startswith("application/json")
    peaks_payload = peaks_response.json()
    assert peaks_payload["bins"] == len(peaks_payload["peaks"]) > 0
    assert all(0.0 <= peak <= 1.0 for peak in peaks_payload["peaks"])

    missing_response = await client.get(f"/api/jobs/{job['id']}/chunks/999/peaks")
    assert missing_response.status_code == 404


async def test_job_creation_broadcasts_websocket_event(client, services):
    websocket = _FakeWebSocket()
    await services.hub.connect(websocket, user_id=services.user_id, is_admin=True)

    try:
        await client.post(
            "/api/jobs",
            data={"text": "A websocket visible job.", "voice_id": "suzy"},
        )
    finally:
        await services.hub.disconnect(websocket)

    update = next(message for message in websocket.messages if message["type"] == "job_created")
    payload = cast(dict[str, Any], update["payload"])
    job = cast(dict[str, Any], payload["job"])
    assert job["title"] == "A websocket visible job."


async def test_admin_reset_provider_endpoint(client, services):
    """The manual escape hatch for a hung/errored provider."""
    services.model_manager.mark_error("Synthesis timed out")

    response = await client.post("/api/admin/model/reset")

    assert response.status_code == 200
    assert response.json()["status"] == "reset"
    assert services.model_manager.last_error is None
    assert services.model_manager.state == "unloaded"


async def test_runtime_status_reports_residency(client, services):
    response = await client.get("/api/status")

    assert response.status_code == 200
    body = response.json()
    assert "resident_model_id" in body
    assert "resident_voice_id" in body
    assert body["model_residency_batches"] == 10
    assert body["voice_residency_batches"] == 3


async def test_settings_default_to_documented_values(client, services):
    """Nothing is remembered until the user picks a model/voice."""
    response = await client.get("/api/settings")

    assert response.status_code == 200
    assert response.json() == {
        "model_id": None,
        "voice_id": None,
        "default_voice_id": services.voice_ids["suzy"],
        "skip_back_seconds": 10,
        "skip_forward_seconds": 10,
        "playback_rate": 1.0,
        "continuous_play": True,
        "motion_mode": "auto",
        "show_conveyor": True,
        "show_chunk_jump_buttons": True,
        "smart_follow": False,
        "conveyor_window_size": "auto",
    }


async def test_model_catalog_exposes_all_supported_packages(client):
    response = await client.get("/api/models")

    assert response.status_code == 200
    models = response.json()
    assert {model["id"] for model in models} == {
        "qwen3_tts_0_6b_base_q8_0",
        "qwen3_tts_0_6b_base_bf16",
        "qwen3_tts_1_7b_base_q8_0",
        "qwen3_tts_1_7b_base_bf16",
    }
    assert sum(model["is_default"] for model in models) == 1


async def test_every_account_starts_with_the_seeded_example_voices(client, services):
    """Suzy and Howard are ordinary, owned voices — not shared built-ins."""
    voices = (await client.get("/api/voices")).json()

    assert {voice["id"] for voice in voices} == set(services.voice_ids.values())
    for voice in voices:
        assert len(voice["compatible_model_ids"]) == 4
        assert voice["reference_text"]
        assert (await client.get(f"/api/voices/{voice['id']}/reference")).status_code == 200


async def test_voice_model_assignment_is_enforced(client):
    restricted = await client.post(
        "/api/voices",
        data={
            "display_name": "Small model only",
            "reference_text": "Reference transcript for the small model.",
            "model_ids": "qwen3_tts_0_6b_base_q8_0",
        },
        files={
            "file": (
                "reference.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )
    assert restricted.status_code == 201
    voice = restricted.json()
    assert voice["compatible_model_ids"] == ["qwen3_tts_0_6b_base_q8_0"]

    rejected = await client.post(
        "/api/jobs",
        data={
            "text": "This model is not assigned to the voice.",
            "voice_id": voice["id"],
            "model_id": "qwen3_tts_1_7b_base_q8_0",
        },
    )
    assert rejected.status_code == 400
    assert "not assigned" in rejected.json()["detail"]

    assigned = await client.post(
        "/api/jobs",
        data={
            "text": "This model is assigned to the voice.",
            "voice_id": voice["id"],
            "model_id": "qwen3_tts_0_6b_base_q8_0",
        },
    )
    assert assigned.status_code == 200


async def test_custom_voice_lifecycle_and_job_usage_guard(client):
    created = await client.post(
        "/api/voices",
        data={
            "display_name": "Private narrator",
            "reference_text": "This is the exact reference transcript.",
        },
        files={
            "file": (
                "reference.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )

    assert created.status_code == 201
    voice = created.json()
    assert voice["reference_text"] == "This is the exact reference transcript."
    assert len(voice["compatible_model_ids"]) == 4

    listed = await client.get("/api/voices")
    assert any(item["id"] == voice["id"] for item in listed.json())

    reference = await client.get(f"/api/voices/{voice['id']}/reference")
    assert reference.status_code == 200
    assert reference.headers["content-type"].startswith("audio/wav")

    job = await client.post(
        "/api/jobs",
        data={
            "text": "Hello from a private voice.",
            "voice_id": voice["id"],
            "model_id": "qwen3_tts_0_6b_base_q8_0",
        },
    )
    assert job.status_code == 200

    in_use = await client.delete(f"/api/voices/{voice['id']}")
    assert in_use.status_code == 409


async def test_voice_reference_can_be_replaced(client):
    created = await client.post(
        "/api/voices",
        data={"display_name": "Replaceable", "reference_text": "First transcript."},
        files={
            "file": (
                "reference.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )
    assert created.status_code == 201
    voice_id = created.json()["id"]

    replaced = await client.put(
        f"/api/voices/{voice_id}/reference",
        data={"reference_text": "Second transcript."},
        files={
            "file": (
                "new.wav",
                _build_wav_bytes(duration_frames=96_000),
                "audio/wav",
            )
        },
    )

    assert replaced.status_code == 200
    body = replaced.json()
    assert body["reference_text"] == "Second transcript."
    assert body["reference_audio_seconds"] == 4.0
    reference = await client.get(f"/api/voices/{voice_id}/reference")
    assert reference.status_code == 200
    assert len(reference.content) > 0


async def test_custom_voice_can_be_renamed_and_deleted(client):
    created = await client.post(
        "/api/voices",
        data={"display_name": "Draft name", "reference_text": "Reference transcript."},
        files={
            "file": (
                "reference.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )
    assert created.status_code == 201
    voice_id = created.json()["id"]

    duplicate = await client.post(
        "/api/voices",
        data={"display_name": "Draft name", "reference_text": "Another transcript."},
        files={
            "file": (
                "duplicate.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )
    assert duplicate.status_code == 409

    renamed = await client.patch(f"/api/voices/{voice_id}", json={"display_name": "Finished name"})
    assert renamed.status_code == 200
    assert renamed.json()["display_name"] == "Finished name"

    deleted = await client.delete(f"/api/voices/{voice_id}")
    assert deleted.status_code == 204
    assert (await client.get(f"/api/voices/{voice_id}/reference")).status_code == 404
    assert all(item["id"] != voice_id for item in (await client.get("/api/voices")).json())


async def test_voices_are_isolated_between_accounts(client, app, services):
    created = await client.post(
        "/api/voices",
        data={"display_name": "Owner only", "reference_text": "Private transcript."},
        files={
            "file": (
                "private.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )
    assert created.status_code == 201
    voice_id = created.json()["id"]
    services.scheduler._resident_voice_id = voice_id
    assert (await client.get("/api/status")).json()["resident_voice_id"] == voice_id

    account = await client.post(
        "/api/admin/users",
        json={
            "username": "voice-reader",
            "password": "a private voice password",
            "is_admin": False,
        },
    )
    assert account.status_code == 201

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        login = await other.post(
            "/api/auth/login",
            json={"username": "voice-reader", "password": "a private voice password"},
        )
        assert login.status_code == 200
        assert (await other.get("/api/status")).json()["resident_voice_id"] is None
        assert all(item["id"] != voice_id for item in (await other.get("/api/voices")).json())
        assert (await other.get(f"/api/voices/{voice_id}/reference")).status_code == 404
        assert (
            await other.patch(f"/api/voices/{voice_id}", json={"display_name": "Stolen"})
        ).status_code == 404
        assert (await other.delete(f"/api/voices/{voice_id}")).status_code == 404
        job = await other.post(
            "/api/jobs",
            data={
                "text": "This must not use another account's voice.",
                "voice_id": voice_id,
                "model_id": "qwen3_tts_0_6b_base_q8_0",
            },
        )
        assert job.status_code == 404


async def test_custom_voice_upload_requires_a_bounded_content_length(client):
    async def chunked_body():
        yield b"unbounded multipart body"

    response = await client.post(
        "/api/voices",
        content=chunked_body(),
        headers={"content-type": "multipart/form-data; boundary=missing"},
    )

    assert response.status_code == 411


async def test_custom_voice_rejects_long_description(client):
    response = await client.post(
        "/api/voices",
        data={
            "display_name": "Too descriptive",
            "description": "x" * 501,
            "reference_text": "Reference transcript.",
        },
        files={
            "file": (
                "reference.wav",
                _build_wav_bytes(duration_frames=72_000),
                "audio/wav",
            )
        },
    )

    assert response.status_code == 400
    assert "must not exceed 500" in response.json()["detail"]


async def test_custom_voice_rejects_short_reference(client):
    response = await client.post(
        "/api/voices",
        data={"display_name": "Too short", "reference_text": "Transcript"},
        files={"file": ("short.wav", _build_wav_bytes(), "audio/wav")},
    )

    assert response.status_code == 400
    assert "between 3 and 60 seconds" in response.json()["detail"]


async def test_settings_round_trip(client, services):
    """The account's model/voice, transport and reader preferences persist."""
    voices = (await client.get("/api/voices")).json()
    howard = next(voice for voice in voices if voice["id"] == services.voice_ids["howard"])
    payload = {"model_id": "qwen3_tts_1_7b_base_q8_0", "voice_id": howard["id"]}

    updated = await client.put("/api/settings", json=payload)

    assert updated.status_code == 200
    body = updated.json()
    assert body["model_id"] == payload["model_id"]
    assert body["voice_id"] == howard["id"]

    # A partial update only touches what it names.
    steps = await client.put(
        "/api/settings",
        json={
            "skip_back_seconds": 15,
            "skip_forward_seconds": 30,
            "playback_rate": 1.25,
            "continuous_play": False,
            "motion_mode": "reduced",
            "show_conveyor": False,
            "show_chunk_jump_buttons": False,
            "smart_follow": True,
            "conveyor_window_size": "4",
        },
    )
    assert steps.status_code == 200
    stored = (await client.get("/api/settings")).json()
    assert stored["model_id"] == payload["model_id"]
    assert stored["voice_id"] == howard["id"]
    assert stored["skip_back_seconds"] == 15
    assert stored["skip_forward_seconds"] == 30
    assert stored["playback_rate"] == 1.25
    assert stored["continuous_play"] is False
    assert stored["motion_mode"] == "reduced"
    assert stored["show_conveyor"] is False
    assert stored["show_chunk_jump_buttons"] is False
    assert stored["smart_follow"] is True
    assert stored["conveyor_window_size"] == "4"


async def test_settings_reject_out_of_range_values(client):
    for payload in (
        {"skip_back_seconds": 0},
        {"skip_forward_seconds": 121},
        {"playback_rate": 9},
        {"motion_mode": "bouncy"},
        {"conveyor_window_size": "7"},
    ):
        response = await client.put("/api/settings", json=payload)
        assert response.status_code == 422
    # Nothing was stored.
    stored = (await client.get("/api/settings")).json()
    assert stored["skip_back_seconds"] == 10
    assert stored["playback_rate"] == 1.0


async def test_settings_reject_unknown_model_or_voice(client):
    unknown_model = await client.put(
        "/api/settings",
        json={"model_id": "Qwen/Not-A-Model"},
    )
    unknown_voice = await client.put(
        "/api/settings",
        json={
            "model_id": "qwen3_tts_0_6b_base_q8_0",
            "voice_id": "does-not-exist",
        },
    )

    assert unknown_model.status_code == 400
    assert unknown_voice.status_code == 404
    # A rejected request stores nothing.
    stored = (await client.get("/api/settings")).json()
    assert (stored["model_id"], stored["voice_id"]) == (None, None)


async def test_admin_config_exposes_residency_knobs(client, services):
    updated = await client.post("/api/admin/config", json={"model_residency_batches": 4})

    assert updated.status_code == 200
    assert updated.json()["model_residency_batches"] == 4
    assert services.settings.runtime.model_residency_batches == 4


async def test_admin_config_exposes_render_ahead_policy(client, services):
    initial = await client.get("/api/admin/config")

    assert initial.status_code == 200
    # 0 = render every job to the end (the default); only pause stops rendering.
    assert initial.json()["render_ahead_seconds"] == 0
    assert initial.json()["active_listener_timeout_seconds"] == 60.0

    updated = await client.post(
        "/api/admin/config",
        json={"render_ahead_seconds": 900, "active_listener_timeout_seconds": 30},
    )

    assert updated.status_code == 200
    assert updated.json()["render_ahead_seconds"] == 900
    assert services.settings.runtime.render_ahead_seconds == 900
    assert services.settings.runtime.active_listener_timeout_seconds == 30


@pytest.mark.parametrize(
    ("payload", "field"),
    [
        ({"plan_ahead_chunks": 0}, "plan_ahead_chunks"),
        ({"batch_candidates_small_model": [0]}, "batch_candidates_small_model"),
        ({"batch_candidates_small_model": []}, "batch_candidates_small_model"),
        ({"chunk_max_attempts": 0}, "chunk_max_attempts"),
        ({"device": "banana"}, "device"),
        ({"vram_soft_limit_mb": -1}, "vram_soft_limit_mb"),
        ({"synthesis_timeout_seconds": 0}, "synthesis_timeout_seconds"),
        ({"active_listener_timeout_seconds": 0}, "active_listener_timeout_seconds"),
    ],
)
async def test_admin_config_rejects_invalid_or_inference_owned_fields(
    client, services, payload, field
):
    """Invalid queue policy and audio.cpp-owned settings fail loudly."""
    before = services.settings.runtime.model_dump()

    response = await client.post("/api/admin/config", json=payload)

    assert response.status_code == 422
    assert field in str(response.json()["detail"])
    # Nothing was applied, including the fields that were valid in the payload.
    assert services.settings.runtime.model_dump() == before


async def test_admin_config_rejects_unknown_fields(client, services):
    """A mistyped knob must fail loudly instead of being silently dropped."""
    before = services.settings.runtime.model_dump()

    response = await client.post(
        "/api/admin/config",
        json={"plna_ahead_chunks": 4},  # typo of plan_ahead_chunks
    )

    assert response.status_code == 422
    assert "plna_ahead_chunks" in response.text
    assert services.settings.runtime.model_dump() == before


async def test_admin_config_update_is_atomic(client, services):
    """A rejected update must not half-apply its valid fields."""
    before = services.settings.runtime.model_dump()

    response = await client.post(
        "/api/admin/config",
        json={"max_prebuffer_seconds": 42, "plan_ahead_chunks": 0},
    )

    assert response.status_code == 422
    assert services.settings.runtime.max_prebuffer_seconds == before["max_prebuffer_seconds"]
    assert services.settings.runtime.plan_ahead_chunks == before["plan_ahead_chunks"]


async def test_render_to_end_endpoint_overrides_the_lookahead_cap(client, services):
    created = await client.post(
        "/api/jobs",
        data={"text": "A sentence that is long enough to plan a chunk. " * 40, "voice_id": "suzy"},
    )
    job_id = created.json()["job"]["id"]
    assert created.json()["job"]["render_to_end"] is False

    response = await client.post(f"/api/jobs/{job_id}/render-to-end", json={"enabled": True})

    assert response.status_code == 200
    assert response.json()["render_to_end"] is True
    assert (await services.jobs.get_job(job_id)).render_to_end is True

    missing = await client.post("/api/jobs/does-not-exist/render-to-end", json={"enabled": True})
    assert missing.status_code == 404


async def test_playback_updates_keep_active_listener_status_honest(client, services):
    created = await client.post(
        "/api/jobs", data={"text": "Short text for playback.", "voice_id": "suzy"}
    )
    job_id = created.json()["job"]["id"]

    await client.post(f"/api/jobs/{job_id}/activate")
    stale = await services.jobs.get_job(job_id)
    stale.playback_state.last_event_at = 0.0
    await services.scheduler._expire_stale_listeners(await services.jobs.summaries_all())
    assert (await services.jobs.get_job(job_id)).is_active_listening is False

    # One command owns a playback report: it folds the position into the job
    # and the heard marks into progress in a single transaction.
    synced = await client.post(
        f"/api/jobs/{job_id}/progress",
        json={"position_seconds": 12.5, "is_playing": True},
    )

    assert synced.status_code == 200
    assert synced.json()["position_seconds"] == 12.5
    job = await services.jobs.get_job(job_id)
    assert job.is_active_listening is True
    assert job.completed_seconds == 12.5


async def test_the_old_playback_endpoint_is_gone(client, services):
    created = await client.post(
        "/api/jobs", data={"text": "Short text for playback.", "voice_id": "suzy"}
    )
    job_id = created.json()["job"]["id"]

    response = await client.post(f"/api/jobs/{job_id}/playback", json={"current_time_seconds": 1.0})

    assert response.status_code == 404


async def test_admin_state_reports_scheduler_liveness(client, services):
    response = await client.get("/api/admin/state")

    assert response.status_code == 200
    body = response.json()
    scheduler = body["scheduler"]
    assert "running" in scheduler
    assert "last_tick_at" in scheduler
    assert "last_error" in scheduler
    assert "consecutive_errors" in scheduler
    assert "model_last_error" in body


async def test_progress_reports_broadcast_compact_progress_not_job_payloads(client, services):
    """A position ping must not re-send the job (its chunks or source text)."""
    create_response = await client.post(
        "/api/jobs",
        data={"text": "A playback-tracked job.", "voice_id": "suzy"},
    )
    job_id = create_response.json()["job"]["id"]

    websocket = _FakeWebSocket()
    await services.hub.connect(websocket, user_id=services.user_id, is_admin=True)

    try:
        response = await client.post(
            f"/api/jobs/{job_id}/progress",
            json={"position_seconds": 4.5, "is_playing": True},
        )
    finally:
        await services.hub.disconnect(websocket)

    assert response.status_code == 200
    message_types = {message["type"] for message in websocket.messages}
    assert message_types == {"job_progress"}
    payload = cast(dict[str, Any], websocket.messages[0]["payload"])
    assert payload["job_id"] == job_id
    assert "chunks" not in payload and "source_text" not in payload


async def test_scheduler_emits_chunk_ready_without_duplicate_job_updated(client, services):
    create_response = await client.post(
        "/api/jobs",
        data={"text": "Hello world. This should become speech.", "voice_id": "suzy"},
    )
    job_id = create_response.json()["job"]["id"]

    websocket = _FakeWebSocket()
    await services.hub.connect(websocket, user_id=services.user_id, is_admin=True)

    try:
        await services.scheduler.run_once()
    finally:
        await services.hub.disconnect(websocket)

    job_events = [
        message
        for message in websocket.messages
        if cast(dict[str, Any], message["payload"]).get("job", {}).get("id") == job_id
    ]
    message_types = {cast(str, message["type"]) for message in job_events}

    assert "chunk_ready" in message_types or "job_completed" in message_types
    assert "job_updated" not in message_types

    chunk_event = next(
        message
        for message in job_events
        if cast(str, message["type"]) in {"chunk_ready", "job_completed"}
    )
    payload = cast(dict[str, Any], chunk_event["payload"])
    assert payload["mime_type"].startswith("audio/mp4")
    assert payload["init_segment_url"] == f"/api/jobs/{job_id}/chunks/init"


async def test_packaging_runs_off_the_event_loop(client, services, monkeypatch):
    """ffmpeg packaging must not hold the event loop.

    It costs hundreds of milliseconds per chunk; inline it froze every HTTP
    request and WebSocket tick for the batch's total packaging time (~1.8 s p99
    measured over a 150-chunk render).
    """
    loop_thread = threading.get_ident()
    seen: list[int] = []
    original = services.media_store.package_wav_chunk

    def spy(*args, **kwargs):
        seen.append(threading.get_ident())
        return original(*args, **kwargs)

    monkeypatch.setattr(services.media_store, "package_wav_chunk", spy)

    created = await client.post(
        "/api/jobs",
        data={"text": "Packaging should happen on a worker thread. " * 30, "voice_id": "suzy"},
    )
    job_id = created.json()["job"]["id"]

    for _ in range(20):
        await services.scheduler.run_once()
        job = await services.jobs.get_job(job_id)
        if any(chunk.status == ChunkStatus.WRITTEN for chunk in job.chunks):
            break
        await asyncio.sleep(0)

    assert seen, "the fake provider should have rendered at least one chunk"
    assert all(thread_id != loop_thread for thread_id in seen)


async def test_download_export_runs_off_the_event_loop(client, services, monkeypatch):
    """Building the .m4a re-encodes the whole job; it must not block the loop."""
    loop_thread = threading.get_ident()
    seen: list[int] = []
    original = services.media_store.build_export_file

    def spy(*args, **kwargs):
        seen.append(threading.get_ident())
        return original(*args, **kwargs)

    monkeypatch.setattr(services.media_store, "build_export_file", spy)

    job = await services.jobs.create_job(
        source_text="Export off the loop.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Export thread",
    )
    await _seed_written_chunk(services, job, 0)
    job.planner_cursor.offset = -1

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 200
    assert seen and all(thread_id != loop_thread for thread_id in seen)


async def test_download_job_audio_returns_full_m4a_for_completed_job(client, services):
    job = await services.jobs.create_job(
        source_text="Downloadable job.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Finished download",
    )
    await _seed_written_chunk(services, job, 0)
    job.planner_cursor.offset = -1
    await _seed_written_chunk(services, job, 1)

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("audio/mp4")
    assert 'filename="finished-download.m4a"' in response.headers["content-disposition"]
    assert len(response.content) > 0


# Container signatures, so a test asserts real encoded audio rather than just
# "some bytes came back" (ffmpeg happily writes an empty file on a bad arg).
_DOWNLOAD_MAGIC = {
    "m4a": b"ftyp",
    "mp3": b"ID3",
    "opus": b"OggS",
    "flac": b"fLaC",
    "wav": b"RIFF",
}


@pytest.mark.parametrize(
    ("download_format", "media_type", "extension"),
    [
        ("m4a", "audio/mp4", "m4a"),
        ("mp3", "audio/mpeg", "mp3"),
        ("opus", "audio/ogg", "opus"),
        ("flac", "audio/flac", "flac"),
        ("wav", "audio/wav", "wav"),
    ],
)
async def test_download_job_audio_encodes_every_offered_format(
    client, services, download_format: str, media_type: str, extension: str
):
    job = await services.jobs.create_job(
        source_text="Format download.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title=f"Format {download_format}",
    )
    await _seed_written_chunk(services, job, 0)
    job.planner_cursor.offset = -1

    response = await client.get(f"/api/jobs/{job.id}/download?format={download_format}")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith(media_type)
    disposition = response.headers["content-disposition"]
    assert f'filename="format-{download_format}' in disposition
    assert disposition.endswith(f'.{extension}"')
    assert len(response.content) > 0
    assert _DOWNLOAD_MAGIC[download_format] in response.content[:16]


async def test_download_job_audio_defaults_to_m4a_when_no_format_is_given(client, services):
    job = await services.jobs.create_job(
        source_text="Default format download.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Default format",
    )
    await _seed_written_chunk(services, job, 0)
    await _seed_written_chunk(services, job, 1)
    await services.jobs.finish_planning(job.id)

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("audio/mp4")
    assert 'filename="default-format.m4a"' in response.headers["content-disposition"]


async def test_download_job_audio_rejects_an_unknown_format(client, services):
    job = await services.jobs.create_job(
        source_text="Unknown format download.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Unknown format",
    )
    await _seed_written_chunk(services, job, 0)
    job.planner_cursor.offset = -1

    response = await client.get(f"/api/jobs/{job.id}/download?format=ogg")

    assert response.status_code == 422


async def test_download_job_audio_returns_partial_contiguous_audio_for_in_progress_job(
    client, services
):
    job = await services.jobs.create_job(
        # Longer than the two seeded chunks, so the job is genuinely in progress.
        source_text="Partial download. " * 5,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Partial download",
    )
    await _seed_written_chunk(services, job, 0)
    await _seed_written_chunk(services, job, 1)

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 200
    assert 'filename="partial-download-partial.m4a"' in response.headers["content-disposition"]
    assert len(response.content) > 0


async def test_download_job_audio_ignores_written_chunks_after_the_first_gap(client, services):
    job = await services.jobs.create_job(
        source_text="Gap download.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Gap download",
    )
    await _seed_written_chunk(services, job, 0)
    await _seed_written_chunk(services, job, 1)
    await _seed_written_chunk(services, job, 2)
    gap_chunk = await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text="Gap chunk", char_start=30, char_end=39),
    )
    assert gap_chunk.index == 3
    await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text="Still missing", char_start=40, char_end=53),
    )
    await _seed_written_chunk(services, job, 5)

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 200
    assert 'filename="gap-download-partial.m4a"' in response.headers["content-disposition"]
    assert len(response.content) > 0


async def test_download_job_audio_returns_409_when_no_front_contiguous_audio_is_ready(
    client, services
):
    job = await services.jobs.create_job(
        source_text="Nothing ready yet.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="No audio yet",
    )
    await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text="Chunk 0", char_start=0, char_end=7),
    )

    response = await client.get(f"/api/jobs/{job.id}/download")

    assert response.status_code == 409
    assert response.json()["detail"] == "No contiguous rendered audio is ready"


async def test_update_voice_requeues_pending_chunks_instead_of_discarding_them(client, services):
    job = await services.jobs.create_job(
        source_text="One. Two.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids["suzy"],
    )
    written = await services.jobs.add_planned_chunk(
        job.id, ChunkPlan(text="One.", char_start=0, char_end=4)
    )
    pending = await services.jobs.add_planned_chunk(
        job.id, ChunkPlan(text="Two.", char_start=5, char_end=9)
    )
    await services.jobs.mark_chunk_written(written, duration_seconds=1.0)

    response = await client.post(f"/api/jobs/{job.id}/voice", json={"voice_id": "howard"})

    assert response.status_code == 200
    body = response.json()
    assert body["voice_id"] == services.voice_ids["howard"]
    assert body["audio_epoch"] == 0
    chunks = {chunk["index"]: chunk for chunk in body["chunks"]}
    # Already-rendered audio keeps the voice it was rendered with.
    assert chunks[written.index]["status"] == "written"
    assert chunks[written.index]["voice_id"] == services.voice_ids["suzy"]
    # The pending chunk is rebuilt with the new voice, not dropped.
    assert chunks[pending.index]["status"] == "planned"
    assert chunks[pending.index]["voice_id"] == services.voice_ids["howard"]


async def test_update_voice_can_rerender_written_audio_for_one_consistent_take(client, services):
    job = await services.jobs.create_job(
        source_text="One finished chunk.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
    )
    chunk = await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text="One finished chunk.", char_start=0, char_end=18),
    )
    await services.jobs.mark_chunk_written(chunk, duration_seconds=1.0)

    response = await client.post(
        f"/api/jobs/{job.id}/voice",
        json={"voice_id": "howard", "rerender_written": True},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["voice_id"] == services.voice_ids["howard"]
    assert body["audio_epoch"] == 1
    assert body["total_chunks_completed"] == 0
    assert body["chunks"][0]["status"] == "planned"
    assert body["chunks"][0]["voice_id"] == services.voice_ids["howard"]
    assert body["chunks"][0]["segment_url"] is None


async def test_create_job_with_custom_model_id(client, services):
    response = await client.post(
        "/api/jobs",
        data={
            "text": "Hello world.",
            "voice_id": "howard",
            "model_id": "qwen3_tts_1_7b_base_q8_0",
        },
    )
    assert response.status_code == 200
    job = response.json()["job"]
    assert job["voice_id"] == services.voice_ids["howard"]
    assert job["model_id"] == "qwen3_tts_1_7b_base_q8_0"


async def test_create_job_rejects_invalid_model_id(client, services):
    response = await client.post(
        "/api/jobs",
        data={"text": "Hello world.", "voice_id": "suzy", "model_id": "nonexistent-model"},
    )
    assert response.status_code == 400
    assert "Unsupported model" in response.json()["detail"]


async def test_delete_job_removes_export_source_files(client, services):
    job = await services.jobs.create_job(
        source_text="Delete this job.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Delete me",
    )
    await _seed_written_chunk(services, job, 0)
    wav_path = services.media_store.wav_path("local", job.id, 0)

    assert wav_path.exists()

    response = await client.delete(f"/api/jobs/{job.id}")

    assert response.status_code == 204
    assert not wav_path.parent.exists()


# ─── Admin config events ───────────────────────────────────────────────


async def test_admin_config_excludes_audio_cpp_owned_settings(client, services):
    response = await client.get("/api/admin/config")

    assert response.status_code == 200
    config = response.json()
    for field in (
        "device",
        "idle_unload_seconds",
        "batch_candidates_small_model",
        "vram_soft_limit_mb",
        "model_load_timeout_seconds",
        "dispatch_stall_seconds",
    ):
        assert field not in config


async def test_admin_config_change_broadcasts_event(client, services):
    ws = _FakeWebSocket()
    await services.hub.connect(ws, user_id=services.user_id, is_admin=True)

    try:
        response = await client.post("/api/admin/config", json={"target_buffer_seconds": 75})
    finally:
        await services.hub.disconnect(ws)

    assert response.status_code == 200
    config_events = [m for m in ws.messages if m.get("type") == "admin_config_updated"]
    assert len(config_events) >= 1
    payload = cast(dict[str, Any], config_events[-1].get("payload", {}))
    assert payload.get("target_buffer_seconds") == 75


# ── Long documents ─────────────────────────────────────────
#
# Starlette's MultiPartParser caps each non-file part at 1 MiB. Because the
# browser always posts `FormData` (multipart), pasted text used to be rejected
# well before the configured source limit while an identical .txt upload was
# accepted. These tests pin the behavior that matters for whole books.


def _big_text(min_chars: int) -> str:
    return (
        ("Sentence number one. Sentence number two. " * (min_chars // 39 + 2))
        .strip()[:min_chars]
        .strip()
    )


async def test_create_job_accepts_paste_larger_than_one_mebibyte(client):
    pasted = _big_text(1_200_000)

    response = await client.post(
        "/api/jobs",
        files={"text": (None, pasted), "voice_id": (None, "suzy")},
    )

    assert response.status_code == 200
    assert response.json()["job"]["source_text"] == pasted


async def test_create_job_stores_canonical_pasted_text(client):
    response = await client.post(
        "/api/jobs",
        files={
            "text": (None, "  Line one.\r\n\r\n\r\nLine   two.\t\tEnd.  "),
            "voice_id": (None, "suzy"),
        },
    )

    assert response.status_code == 200
    assert response.json()["job"]["source_text"] == "Line one.\n\nLine two. End."


async def test_create_job_rejects_text_over_configured_limit(client, services):
    services.settings.max_source_bytes = 2_048

    response = await client.post(
        "/api/jobs",
        files={"text": (None, "word " * 2_000), "voice_id": (None, "suzy")},
    )

    assert response.status_code == 413
    assert "Text is too large" in response.json()["detail"]


async def test_create_job_rejects_oversized_txt_upload(client, services):
    services.settings.max_source_bytes = 2_048

    response = await client.post(
        "/api/jobs",
        files={
            "file": ("book.txt", b"word " * 2_000, "text/plain"),
            "voice_id": (None, "suzy"),
        },
    )

    assert response.status_code == 413
    assert "Uploaded text is too large" in response.json()["detail"]


async def test_create_job_rejects_non_utf8_txt_upload(client):
    response = await client.post(
        "/api/jobs",
        files={
            "file": ("book.txt", b"\xff\xfe\x00bad bytes", "text/plain"),
            "voice_id": (None, "suzy"),
        },
    )

    assert response.status_code == 400
    assert "UTF-8" in response.json()["detail"]


async def test_job_created_event_carries_summary_only(client, services):
    websocket = _FakeWebSocket()
    await services.hub.connect(websocket, user_id=services.user_id, is_admin=True)

    try:
        await client.post(
            "/api/jobs",
            data={"text": "A websocket visible job.", "voice_id": "suzy"},
        )
    finally:
        await services.hub.disconnect(websocket)

    update = next(message for message in websocket.messages if message["type"] == "job_created")
    job = cast(dict[str, Any], cast(dict[str, Any], update["payload"])["job"])
    assert job["title"] == "A websocket visible job."
    assert "source_text" not in job
    assert "chunks" not in job


async def test_chunk_events_carry_summary_and_the_single_chunk(client, services):
    create_response = await client.post(
        "/api/jobs",
        data={"text": "Hello world. This should become speech.", "voice_id": "suzy"},
    )
    job_id = create_response.json()["job"]["id"]

    websocket = _FakeWebSocket()
    await services.hub.connect(websocket, user_id=services.user_id, is_admin=True)

    try:
        await services.scheduler.run_once()
    finally:
        await services.hub.disconnect(websocket)

    event = next(
        message
        for message in websocket.messages
        if cast(str, message["type"]) in {"chunk_ready", "job_completed"}
    )
    payload = cast(dict[str, Any], event["payload"])
    job = cast(dict[str, Any], payload["job"])
    chunk = cast(dict[str, Any], payload["chunk"])

    # Job detail (with the whole source text and every chunk) must not be
    # re-broadcast per chunk: that made streaming a book quadratic.
    assert "source_text" not in job
    assert "chunks" not in job
    assert job["id"] == job_id
    assert chunk["index"] == payload["chunk_index"]
    assert chunk["status"] == "written"
    detail = (await client.get(f"/api/jobs/{job_id}")).json()
    assert chunk["segment_url"] == (
        f"/api/jobs/{job_id}/chunks/{chunk['index']}?v={chunk['version']}&e={detail['audio_epoch']}"
    )


async def test_activation_endpoints_return_summaries(client):
    create_response = await client.post(
        "/api/jobs",
        data={"text": "Activation summary job.", "voice_id": "suzy"},
    )
    job_id = create_response.json()["job"]["id"]

    activated = await client.post(f"/api/jobs/{job_id}/activate")
    assert activated.status_code == 200
    assert activated.json()["status"] == "playing"
    assert "source_text" not in activated.json()
    assert "chunks" not in activated.json()

    paused = await client.post(f"/api/jobs/{job_id}/pause")
    assert paused.status_code == 200
    assert paused.json()["status"] == "paused"

    resumed = await client.post(f"/api/jobs/{job_id}/resume")
    assert resumed.status_code == 200
    assert resumed.json()["status"] == "queued"


# ─── Admin queue inspection tests ─────────────────────────────────────


def _queue_chunks(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten the grouped admin queue payload into a single chunk list."""
    return [chunk for job in payload["jobs"] for chunk in job["chunks"]]


async def test_admin_queue_empty(client):
    response = await client.get("/api/admin/queue")

    assert response.status_code == 200
    payload = response.json()
    assert payload["jobs"] == []
    assert payload["active_batch"] is None
    assert payload["next_batch"] is None
    assert payload["queue_depth"] == 0


async def test_admin_queue_reports_pending_chunks_after_dispatch(client, services):
    long_text = "A sentence that is long enough to plan a chunk. " * 120
    created = await client.post(
        "/api/jobs", data={"text": long_text, "voice_id": "suzy", "title": "Queued book"}
    )
    job_id = created.json()["job"]["id"]
    await client.post(f"/api/jobs/{job_id}/activate")

    await services.scheduler.run_once()

    response = await client.get("/api/admin/queue")
    assert response.status_code == 200
    payload = response.json()
    chunks = _queue_chunks(payload)
    assert chunks, "active job should keep chunks planned ahead"
    # The lifecycle includes already-rendered chunks, so rank only applies to
    # the pending ones.
    assert any(chunk["status"] == "written" for chunk in chunks)
    pending = [chunk for chunk in chunks if chunk["is_pending"]]
    assert pending
    first = pending[0]
    assert first["job_id"] == job_id
    assert first["job_title"] == "Queued book"
    assert first["text"]
    assert first["rank"] == 1
    assert first["priority_band"] == 0
    assert first["priority_label"] == "Urgent"
    assert first["char_count"] == len(first["text"])
    assert [item["rank"] for item in pending] == list(range(1, len(pending) + 1))


async def test_admin_queue_marks_paused_job_chunks(client, services):
    created = await client.post(
        "/api/jobs", data={"text": "Paused text. " * 20, "voice_id": "suzy", "title": "Paused"}
    )
    job_id = created.json()["job"]["id"]
    await services.jobs.add_planned_chunk(
        job_id,
        ChunkPlan(text="A planned chunk on a paused job.", char_start=0, char_end=31),
    )
    await client.post(f"/api/jobs/{job_id}/pause")

    response = await client.get("/api/admin/queue")
    payload = response.json()
    pending = [chunk for chunk in _queue_chunks(payload) if chunk["is_pending"]]
    assert pending
    assert all(item["priority_band"] == 99 for item in pending)
    assert all(item["priority_label"] == "Paused" for item in pending)


async def test_admin_queue_reports_active_batch_while_rendering(client, services):
    import asyncio

    created = await client.post(
        "/api/jobs", data={"text": "Render me. " * 60, "voice_id": "suzy", "title": "Rendering"}
    )
    job_id = created.json()["job"]["id"]
    await client.post(f"/api/jobs/{job_id}/activate")

    started = asyncio.Event()
    release = asyncio.Event()

    async def blocking_render(model_id, chunks, *, user_id):
        del model_id, user_id
        started.set()
        await release.wait()
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in chunks]

    services.worker.render_batch = blocking_render
    task = asyncio.create_task(services.scheduler.run_once())
    await asyncio.wait_for(started.wait(), timeout=5)

    response = await client.get("/api/admin/queue")
    payload = response.json()
    assert payload["active_batch"] is not None
    assert payload["active_batch"]["chunk_count"] >= 1
    assert payload["active_batch"]["voice_id"] == services.voice_ids["suzy"]
    assert payload["active_batch"]["started_at"] is not None
    assert any(item["is_rendering"] for item in _queue_chunks(payload))

    release.set()
    await asyncio.wait_for(task, timeout=5)


async def test_scheduler_state_broadcast_carries_active_batch(client, services):
    import asyncio

    created = await client.post(
        "/api/jobs", data={"text": "Broadcast me. " * 60, "voice_id": "suzy", "title": "Cast"}
    )
    job_id = created.json()["job"]["id"]
    await client.post(f"/api/jobs/{job_id}/activate")

    ws = _FakeWebSocket()
    await services.hub.connect(ws, user_id=services.user_id, is_admin=True)

    started = asyncio.Event()
    release = asyncio.Event()

    async def blocking_render(model_id, chunks, *, user_id):
        del model_id, user_id
        started.set()
        await release.wait()
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in chunks]

    services.worker.render_batch = blocking_render
    task = asyncio.create_task(services.scheduler.run_once())
    await asyncio.wait_for(started.wait(), timeout=5)
    release.set()
    await asyncio.wait_for(task, timeout=5)
    await services.hub.disconnect(ws)

    scheduler_states = [m for m in ws.messages if m.get("type") == "scheduler_state"]
    in_flight = [
        m for m in scheduler_states if cast(dict[str, Any], m["payload"]).get("active_batch")
    ]
    assert in_flight, "batch-start broadcast must include the active batch"
    active = cast(dict[str, Any], in_flight[0]["payload"])["active_batch"]
    assert active["chunk_count"] >= 1
    assert active["started_at"] is not None


async def test_admin_queue_reflects_reprocessed_chunk(client, services):
    created = await client.post(
        "/api/jobs", data={"text": "Reprocess me. " * 20, "voice_id": "suzy", "title": "Repro"}
    )
    job_id = created.json()["job"]["id"]
    await services.jobs.add_planned_chunk(
        job_id,
        ChunkPlan(text="Original chunk text.", char_start=0, char_end=21),
    )

    reprocess = await client.post(f"/api/jobs/{job_id}/chunks/0/reprocess", json={})
    assert reprocess.status_code == 200

    response = await client.get("/api/admin/queue")
    payload = response.json()
    items = [item for item in _queue_chunks(payload) if item["index"] == 0]
    assert len(items) == 1
    item = items[0]
    assert item["version"] == 1
    assert [version["version"] for version in item["versions"]] == [0, 1]


async def test_admin_queue_does_not_depend_on_provider_memory_stats(client, services):
    """The queue view must answer even while the provider is mid-synthesis.

    Historically `await memory_stats()` ran on the synthesis worker thread, so awaiting it
    here queued behind the batch and the endpoint never returned, which is why
    the admin Queue tab looked empty. The snapshot must not touch it.
    """

    async def exploding_memory_stats():
        raise AssertionError("admin queue must not read provider memory stats")

    services.model_manager.memory_stats = exploding_memory_stats

    created = await client.post(
        "/api/jobs", data={"text": "Queue must answer. " * 20, "voice_id": "suzy"}
    )
    job_id = created.json()["job"]["id"]
    await services.jobs.add_planned_chunk(
        job_id,
        ChunkPlan(text="A pending chunk while the model is busy.", char_start=0, char_end=40),
    )

    response = await client.get("/api/admin/queue")

    assert response.status_code == 200
    payload = response.json()
    chunks = _queue_chunks(payload)
    assert len(chunks) == 1
    assert chunks[0]["status"] == "planned"


async def test_admin_config_exposes_and_updates_inactive_ahead_window(client, services):
    initial = await client.get("/api/admin/config")
    assert initial.status_code == 200
    assert initial.json()["plan_ahead_chunks"] == 16

    updated = await client.post("/api/admin/config", json={"plan_ahead_chunks": 4})
    assert updated.status_code == 200
    assert updated.json()["plan_ahead_chunks"] == 4
    assert services.settings.runtime.plan_ahead_chunks == 4

    # An inactive job now plans up to the configured window.
    long_text = "A sentence that is long enough to plan a chunk. " * 200
    created = await client.post("/api/jobs", data={"text": long_text, "voice_id": "suzy"})
    job_id = created.json()["job"]["id"]
    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())
    job = await services.jobs.get_job(job_id)
    assert sum(1 for chunk in job.chunks if chunk.status == "planned") == 4


async def test_admin_memory_http_and_live_events_use_the_same_named_measurements(
    client, services, monkeypatch
):
    from app.telemetry.memory import MemoryStats

    stats = MemoryStats(
        device="unloaded",
        vram_total_mb=12288,
        vram_used_mb=10240,
        vram_free_mb=2048,
        ram_total_mb=65536,
        ram_available_mb=31744,
        ram_used_mb=33792,
        ram_process_mb=2048,
        ram_cgroup_used_mb=2048,
        ram_cgroup_limit_mb=4096,
    )

    async def memory_stats():
        return stats

    messages = []

    async def broadcast(message):
        messages.append(message)
        services.scheduler._stop_event.set()

    monkeypatch.setattr(services.model_manager, "memory_stats", memory_stats)
    monkeypatch.setattr(services.hub, "broadcast_to_admins", broadcast)
    monkeypatch.setattr(services.scheduler, "MEMORY_STATS_INTERVAL", 0)

    response = await client.get("/api/admin/state")
    assert response.status_code == 200
    assert response.json()["memory"] == stats.model_dump()

    await services.scheduler._memory_broadcast_loop()
    assert messages == [{"type": "memory_stats", "payload": {"memory": response.json()["memory"]}}]


async def test_memory_probe_timeouts_are_reported_once_and_recover(
    client, services, monkeypatch, caplog
):
    """A GPU-busy probe timeout is expected, so it must not spam the log.

    The CUDA query blocks behind the running batch on a real device; the live
    tick's deadline then expires roughly every interval. The reading still has
    to go null (stale data is worse than none), but one line per failure streak
    is all the operator needs.
    """
    from app.telemetry.memory import MemoryStats

    recovered = MemoryStats(
        device="cuda",
        ram_total_mb=65536,
        ram_available_mb=32768,
        ram_used_mb=32768,
        ram_process_mb=2048,
    )
    calls = {"n": 0}

    async def memory_stats():
        calls["n"] += 1
        if calls["n"] <= 2:
            raise TimeoutError("probe exceeded its deadline")
        return recovered

    messages = []

    async def broadcast(message):
        messages.append(message)
        if len(messages) >= 3:
            services.scheduler._stop_event.set()

    monkeypatch.setattr(services.model_manager, "memory_stats", memory_stats)
    monkeypatch.setattr(services.hub, "broadcast_to_admins", broadcast)
    monkeypatch.setattr(services.scheduler, "MEMORY_STATS_INTERVAL", 0)
    caplog.set_level(logging.INFO, logger="app.scheduler.service")

    await services.scheduler._memory_broadcast_loop()

    assert [m["payload"]["memory"] for m in messages[:2]] == [None, None]
    assert messages[2]["payload"]["memory"] == recovered.model_dump()
    assert calls["n"] == 3

    records = [r for r in caplog.records if r.name == "app.scheduler.service"]
    timeout_records = [r for r in records if "Memory probe exceeded" in r.getMessage()]
    recovery_records = [r for r in records if "Memory statistics recovered" in r.getMessage()]
    assert len(timeout_records) == 1, [r.getMessage() for r in records]
    assert len(recovery_records) == 1, [r.getMessage() for r in records]
    # Expected timeouts must not dump a traceback every interval.
    assert all(r.exc_info is None for r in timeout_records)
    assert services.scheduler._memory_probe_failing is False


async def test_memory_failures_clear_readings_in_http_and_live_events(
    client, services, monkeypatch
):
    async def memory_stats():
        raise RuntimeError("System memory query failed")

    messages = []

    async def broadcast(message):
        messages.append(message)
        services.scheduler._stop_event.set()

    monkeypatch.setattr(services.model_manager, "memory_stats", memory_stats)
    monkeypatch.setattr(services.hub, "broadcast_to_admins", broadcast)
    monkeypatch.setattr(services.scheduler, "MEMORY_STATS_INTERVAL", 0)

    response = await client.get("/api/admin/state")
    assert response.status_code == 200
    assert response.json()["memory"] is None

    await services.scheduler._memory_broadcast_loop()
    assert messages == [{"type": "memory_stats", "payload": {"memory": None}}]


# ── Chunk versioning over HTTP ─────────────────────────────


async def _job_with_one_chunk(services, *, text: str = "Original chunk text.") -> tuple[Any, Any]:
    job = await services.jobs.create_job(
        source_text=f"{text} And more text after it.",
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="suzy",
        title="Versioning",
    )
    chunk = await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text=text, char_start=0, char_end=len(text)),
    )
    await services.jobs.mark_chunk_written(chunk, duration_seconds=1.0)
    return job, chunk


async def test_job_detail_exposes_the_active_chunk_version(client, services):
    """The reader picks its take from this map; it used to live only server-side.

    Without it the reader always fell back to the newest take, so
    `set-active-version` had no observable effect at all.
    """
    job, _chunk = await _job_with_one_chunk(services)

    detail = (await client.get(f"/api/jobs/{job.id}")).json()
    assert detail["active_chunk_version"] == {"0": 0}

    reprocessed = await client.post(f"/api/jobs/{job.id}/chunks/0/reprocess", json={})
    assert reprocessed.status_code == 200
    body = reprocessed.json()
    assert body["active_chunk_version"] == {"0": 1}
    # Exactly one live take per index; the superseded one is flagged.
    assert [chunk["deprecated"] for chunk in body["chunks"]] == [True, False]


async def test_reprocess_reuses_the_live_take_text(client, services):
    """Reprocessing an edited take must start from the edit, not version 0."""
    job, _chunk = await _job_with_one_chunk(services, text="Original chunk text.")

    first = await client.post(
        f"/api/jobs/{job.id}/chunks/0/reprocess", json={"new_text": "Edited take text."}
    )
    assert first.status_code == 200
    second = await client.post(f"/api/jobs/{job.id}/chunks/0/reprocess", json={})
    assert second.status_code == 200

    live = (await services.jobs.get_job(job.id)).active_chunk(0)
    assert live is not None
    assert live.version == 2
    assert live.text == "Edited take text."


async def test_set_active_version_switch_is_visible_to_the_client(client, services):
    job, _chunk = await _job_with_one_chunk(services)
    await client.post(f"/api/jobs/{job.id}/chunks/0/reprocess", json={})

    response = await client.post(
        f"/api/jobs/{job.id}/chunks/0/set-active-version", json={"version": 0}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["active_chunk_version"] == {"0": 0}
    assert [chunk["deprecated"] for chunk in body["chunks"]] == [False, True]
    # The audible take changed, so the reader's buffered stream must be rebuilt.
    assert body["audio_epoch"] == 1


async def test_set_active_version_rejects_a_version_that_does_not_exist(client, services):
    job, _chunk = await _job_with_one_chunk(services)

    response = await client.post(
        f"/api/jobs/{job.id}/chunks/0/set-active-version", json={"version": 9}
    )

    assert response.status_code == 404
    # The rejected request must not have moved the live take.
    assert (await services.jobs.get_job(job.id)).active_chunk_version == {0: 0}


async def test_each_chunk_version_is_served_from_its_own_files(client, services):
    """A take switch must serve the audio that belongs to that take.

    Every version used to be packaged under the versionless filename, so
    `?v=` selected nothing: after a reprocess, switching back to the original
    take still played the re-rendered audio.
    """
    created = await client.post("/api/jobs", data={"text": "One. Two. Three.", "voice_id": "suzy"})
    job_id = created.json()["job"]["id"]
    await services.scheduler.run_once()

    original = (await services.jobs.get_job(job_id)).active_chunk(0)
    assert original is not None and original.version == 0
    original_bytes = (await client.get(f"/api/jobs/{job_id}/chunks/0?v=0")).content
    assert original_bytes

    reprocess = await client.post(
        f"/api/jobs/{job_id}/chunks/0/reprocess",
        json={"new_text": "A noticeably different take, with more words in it."},
    )
    assert reprocess.status_code == 200
    await services.scheduler.run_once()

    job = await services.jobs.get_job(job_id)
    live = job.active_chunk(0)
    assert live is not None and live.version == 1
    new_bytes = (await client.get(f"/api/jobs/{job_id}/chunks/0?v=1")).content
    assert new_bytes and new_bytes != original_bytes

    # Each version keeps its own files: the superseded take is still intact.
    assert (await client.get(f"/api/jobs/{job_id}/chunks/0?v=0")).content == original_bytes
    assert (await client.get(f"/api/jobs/{job_id}/chunks/0/peaks?v=0")).status_code == 200
    assert (await client.get(f"/api/jobs/{job_id}/chunks/0/peaks?v=1")).status_code == 200
    assert (await client.get(f"/api/jobs/{job_id}/chunks/0?v=9")).status_code == 404

    # The manifest points at the live take.
    manifest = (await client.get(f"/api/jobs/{job_id}/manifest")).json()
    active = next(
        item for item in manifest["chunks"] if item["index"] == 0 and not item["deprecated"]
    )
    assert active["segment_url"] is not None
    assert "v=1" in active["segment_url"]
    assert (await client.get(active["segment_url"])).content == new_bytes


async def test_progress_and_the_websocket_ping_produce_the_same_state(client, services):
    """One command owns a playback report, whichever transport delivers it."""
    from app.api.router import handle_socket_message

    first = await client.post(
        "/api/jobs", data={"text": "First text for parity.", "voice_id": "suzy"}
    )
    first_id = first.json()["job"]["id"]
    second = await client.post(
        "/api/jobs", data={"text": "Second text for parity.", "voice_id": "suzy"}
    )
    second_id = second.json()["job"]["id"]

    http_response = await client.post(
        f"/api/jobs/{first_id}/progress",
        json={"position_seconds": 7.5, "is_playing": True, "heard_chunk_indexes": [0]},
    )
    assert http_response.status_code == 200

    await handle_socket_message(
        services,
        json.dumps(
            {
                "type": "playback_sync",
                "payload": {
                    "job_id": second_id,
                    "current_time_seconds": 7.5,
                    "is_playing": True,
                },
            }
        ),
    )

    http_job = await services.jobs.get_job(first_id)
    socket_job = await services.jobs.get_job(second_id)
    assert http_job.playback_state.current_time_seconds == 7.5
    assert socket_job.playback_state.current_time_seconds == 7.5
    assert http_job.is_active_listening is socket_job.is_active_listening is True
    assert (await services.progress.view(http_job)).heard_chunks == (
        (await services.progress.view(socket_job)).heard_chunks
    )


async def test_a_stale_socket_ping_is_ignored(client, services):
    """A tab that outlived its job must not raise out of the socket loop."""
    from app.api.router import handle_socket_message

    reply = await handle_socket_message(
        services,
        json.dumps(
            {"type": "playback_sync", "payload": {"job_id": "gone", "current_time_seconds": 1}}
        ),
    )

    assert reply is None


async def test_reader_detail_returns_the_exact_canonical_source_text(client, services):
    """The reader slices this string, so it must match the plan's offsets exactly."""
    created = await client.post(
        "/api/jobs",
        data={"text": "  First   line. \r\n\r\n\r\n\r\nSecond\tline.  ", "voice_id": "suzy"},
    )
    job_id = created.json()["job"]["id"]

    detail = await client.get(f"/api/jobs/{job_id}")
    assert detail.status_code == 200
    body = detail.json()

    assert body["source_text"] == "First line. \n\nSecond line."
    # The aggregate carries only the length, so the two cannot drift.
    assert (await services.jobs.get_job(job_id)).source_char_count == len(body["source_text"])


async def test_list_endpoints_never_read_the_source_text(client, services, monkeypatch):
    """The whole point of the split: listing must not materialise a book.

    A source read here would mean a list endpoint pays for every job's text,
    which is exactly the regression the read model exists to prevent.
    """
    from app.db import memory

    created = await client.post(
        "/api/jobs", data={"text": "Listing must not read this text.", "voice_id": "suzy"}
    )
    job_id = created.json()["job"]["id"]

    reads: list[str] = []
    original_get = memory.MemoryJobRepository.source_text_any

    def recording_get(self, source_job_id):
        reads.append(source_job_id)
        return original_get(self, source_job_id)

    monkeypatch.setattr(memory.MemoryJobRepository, "source_text_any", recording_get)

    assert (await client.get("/api/library")).status_code == 200
    assert (await client.get("/api/jobs")).status_code == 200
    assert reads == []

    # The reader detail is the one read that legitimately loads it.
    assert (await client.get(f"/api/jobs/{job_id}")).status_code == 200
    assert reads == [job_id]
