import asyncio
from time import monotonic, time

from app.chunking.planner import ChunkPlan
from app.jobs.models import JobStatus, ModelState
from app.synthesis.worker import RenderedChunkResult


async def _ranked(services):
    """Dispatchable chunks in scheduler order, plus the job snapshot."""
    chunks, jobs = await services.scheduler._rank_renderable_chunks()
    return chunks, {job.id: job for job in jobs}


async def test_scheduler_prioritizes_active_listening_jobs_and_writes_media(services):
    active = await services.jobs.create_job(
        source_text="This active job should get rendered first. " * 8,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids["suzy"],
        title="Active",
    )
    passive = await services.jobs.create_job(
        source_text="This passive job can wait a bit. " * 8,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="howard",
        title="Passive",
    )
    await services.jobs.activate_job(active.id)

    await services.scheduler.run_once()

    active_after = await services.jobs.get_job(active.id)
    passive_after = await services.jobs.get_job(passive.id)

    assert active_after.total_chunks_completed >= 1
    assert passive_after.total_chunks_completed == 0
    assert active_after.status in {JobStatus.PLAYING, JobStatus.QUEUED, JobStatus.COMPLETED}
    assert services.media_store.init_segment_path("local", active.id).exists()


async def test_scheduler_batches_one_voice_at_a_time(services):
    first = await services.jobs.create_job(
        source_text="Short first job. " * 12,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids["suzy"],
        title="First",
    )
    second = await services.jobs.create_job(
        source_text="Short second job. " * 12,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id="howard",
        title="Second",
    )
    await services.jobs.activate_job(first.id)
    await services.jobs.activate_job(second.id)

    captured_batches: list[list[str]] = []

    async def fake_render_batch(model_id: str, chunks, *, user_id: str):
        del user_id
        del model_id
        captured_batches.append([chunk.voice_id for chunk in chunks])
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in chunks]

    services.worker.render_batch = fake_render_batch

    await services.scheduler.run_once()

    assert captured_batches
    assert len(captured_batches[0]) == 1
    assert len(set(captured_batches[0])) == 1


# ── Admin queue inspection ─────────────────────────────────────────────


async def _create_job(services, *, title: str, voice_id: str = "suzy"):
    return await services.jobs.create_job(
        source_text="Sentence one. Sentence two. Sentence three. " * 4,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids.get(voice_id, voice_id),
        title=title,
    )


SMALL_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
LARGE_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"


async def _create_model_job(services, *, title: str, model_id: str, voice_id: str = "suzy"):
    return await services.jobs.create_job(
        source_text="Sentence one. Sentence two. Sentence three. " * 4,
        source_kind="text",
        model_id=model_id,
        voice_id=services.voice_ids.get(voice_id, voice_id),
        title=title,
    )


def _mark_model_resident(services, model_id: str, *, batches: int, voice_id: str = "suzy"):
    """Simulate a model having served `batches` batches."""
    voice_id = services.voice_ids.get(voice_id, voice_id)
    services.model_manager._loaded_model_id = model_id
    services.model_manager._state = ModelState.WARM_IDLE
    services.scheduler._resident_model_id = model_id
    services.scheduler._batches_on_model = batches
    services.scheduler._resident_voice_id = voice_id
    services.scheduler._batches_on_voice = batches


async def _add_chunk(services, job, text: str):
    """Append one hand-made chunk (its span is irrelevant to these tests)."""
    return await services.jobs.add_planned_chunk(
        job.id,
        ChunkPlan(text=text, char_start=0, char_end=len(text)),
    )


def _snapshot_chunks(snapshot):
    """Flatten the grouped queue snapshot into a single chunk list."""
    return [chunk for job in snapshot.jobs for chunk in job.chunks]


async def test_priority_band_matrix(services):
    cases = [
        (False, 0.0, True, 99),
        (True, 0.0, False, 0),
        (True, 59.9, False, 0),
        (True, 60.0, False, 1),
        (True, 299.9, False, 1),
        (True, 300.0, False, 2),
        (True, 500.0, False, 2),
        (False, 0.0, False, 2),
    ]
    for active_listening, buffered, paused, expected in cases:
        job = await _create_job(services, title=f"band-{active_listening}-{buffered}-{paused}")
        if active_listening:
            await services.jobs.activate_job(job.id)
        job = await services.jobs.get_job(job.id)
        job.is_active_listening = active_listening
        job.buffered_seconds = buffered
        if paused:
            await services.jobs.pause_job(job.id)
        job = await services.jobs.get_job(job.id)
        assert services.scheduler._priority_band(job) == expected, (
            active_listening,
            buffered,
            paused,
        )


async def test_within_a_job_chunks_stay_in_index_order(services):
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="index order")
    for index in range(3):
        written = await _add_chunk(services, job, f"written {index}")
        written.status = ChunkStatus.WRITTEN
    await _add_chunk(services, job, "next")
    await _add_chunk(services, job, "after")
    await _add_chunk(services, job, "last")

    ranked, _jobs_by_id = await _ranked(services)

    assert [chunk.index for chunk in ranked] == [3, 4, 5]


async def test_single_request_selection_preserves_fair_job_order(services):
    """Fairness is by amount of work, not absolute chunk index."""
    from app.jobs.models import ChunkStatus

    first = await _create_job(services, title="older")
    second = await _create_job(services, title="newer")
    for index in range(4):
        written = await _add_chunk(services, first, f"a{index}")
        written.status = ChunkStatus.WRITTEN
    for index in range(8):
        await _add_chunk(services, first, f"a{index + 4}")
    for index in range(4):
        written = await _add_chunk(services, second, f"b{index}")
        written.status = ChunkStatus.WRITTEN
    for index in range(8):
        await _add_chunk(services, second, f"b{index + 4}")

    ranked, _jobs_by_id = await _ranked(services)
    group_key, batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert len(batch) == 1
    assert batch[0].index == 4
    # One request is selected at a time; the next tick reranks both jobs.
    assert batch[0].job_id in {first.id, second.id}


async def test_disjoint_groups_are_ordered_group_major(services):
    older = await _create_job(services, title="suzy job", voice_id="suzy")
    newer = await _create_job(services, title="howard job", voice_id="howard")
    for index in range(3):
        await _add_chunk(services, older, f"o{index}")
        await _add_chunk(services, newer, f"n{index}")

    ranked, _jobs_by_id = await _ranked(services)

    # Ranking is group-major; residency then picks which group is dispatched.
    assert [chunk.job_id for chunk in ranked] == [older.id] * 3 + [newer.id] * 3


async def test_priority_info_labels_and_reasons(services):
    job = await _create_job(services, title="labels")
    chunk = await _add_chunk(services, job, "some text")

    current = await services.jobs.get_job(job.id)
    band, label, reason = services.scheduler._priority_info(current, chunk)
    assert (band, label) == (2, "Background")
    assert "no active listener" in reason

    await services.jobs.activate_job(job.id)
    current = await services.jobs.get_job(job.id)
    current.buffered_seconds = 100.0
    band, label, reason = services.scheduler._priority_info(current, chunk)
    assert (band, label) == (1, "Filling")
    assert "target 60s met" in reason
    assert "comfortable" in reason

    current.buffered_seconds = 400.0
    band, label, reason = services.scheduler._priority_info(current, chunk)
    assert (band, label) == (2, "Buffered")
    assert "comfortable buffer 300s met" in reason

    current.buffered_seconds = 3.5
    band, label, reason = services.scheduler._priority_info(current, chunk)
    assert (band, label) == (0, "Urgent")
    assert "3.5s buffered" in reason

    await services.jobs.pause_job(job.id)
    current = await services.jobs.get_job(job.id)
    band, label, reason = services.scheduler._priority_info(current, chunk)
    assert (band, label) == (99, "Paused")
    assert "excluded" in reason


async def test_pending_chunks_for_inspection_filters_unschedulable(services):
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="pending filter")
    planned = await _add_chunk(services, job, "planned")
    queued = await _add_chunk(services, job, "queued")
    rendering = await _add_chunk(services, job, "rendering")
    written = await _add_chunk(services, job, "written")
    stale = await _add_chunk(services, job, "stale")
    failed = await _add_chunk(services, job, "failed")
    deprecated = await _add_chunk(services, job, "deprecated")
    old_plan = await _add_chunk(services, job, "old plan")
    old_plan.plan_version = 0  # left behind by an earlier voice change

    queued.status = ChunkStatus.QUEUED
    rendering.status = ChunkStatus.RENDERING
    written.status = ChunkStatus.WRITTEN
    stale.status = ChunkStatus.STALE
    failed.status = ChunkStatus.FAILED
    deprecated.deprecated = True

    result = services.scheduler._pending_chunks_for_inspection(
        await services.jobs.list_jobs(),
        await services.jobs.summaries_all(),
    )
    assert {id(chunk) for chunk in result} == {id(planned), id(queued), id(rendering)}
    assert id(old_plan) not in {id(chunk) for chunk in result}


async def test_pending_chunks_for_inspection_orders_by_priority(services):
    active = await _create_job(services, title="active")
    queued = await _create_job(services, title="queued", voice_id="howard")
    await services.jobs.activate_job(active.id)
    _stored = await services.jobs.get_job(active.id)
    _stored.buffered_seconds = 0.0

    active_a = await _add_chunk(services, active, "aaa")
    active_b = await _add_chunk(services, active, "bbbb")
    queued_a = await _add_chunk(services, queued, "cccc")

    result = services.scheduler._pending_chunks_for_inspection(
        await services.jobs.list_jobs(),
        await services.jobs.summaries_all(),
    )
    assert result == [active_a, active_b, queued_a]


async def test_active_batch_is_none_when_idle(services):
    job = await _create_job(services, title="idle")
    await _add_chunk(services, job, "idle chunk")
    assert (
        services.scheduler._active_batch(
            await services.jobs.rendering_chunks(),
            await services.jobs.summaries_all(),
        )
        is None
    )


async def test_active_batch_groups_rendering_chunks(services):
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="rendering")
    chunks = [await _add_chunk(services, job, f"chunk {index}") for index in range(3)]
    job = await services.jobs.get_job(job.id)
    for chunk, updated_at in zip(chunks, (100.0, 102.0, 104.0), strict=True):
        chunk.status = ChunkStatus.RENDERING
        chunk.updated_at = updated_at

    batch = services.scheduler._active_batch(
        await services.jobs.rendering_chunks(),
        await services.jobs.summaries_all(),
    )
    assert batch is not None
    assert batch.chunk_count == 3
    assert batch.model_id == job.model_id
    assert batch.language == "English"
    assert batch.voice_id == services.voice_ids["suzy"]
    # Instants travel as ISO-8601 with an explicit `Z`.
    assert batch.started_at == "1970-01-01T00:01:40Z"


async def test_queue_snapshot_ranks_are_contiguous_and_priority_ordered(services):
    active = await _create_job(services, title="snapshot active")
    queued = await _create_job(services, title="snapshot queued", voice_id="howard")
    await services.jobs.activate_job(active.id)
    _stored = await services.jobs.get_job(active.id)
    _stored.buffered_seconds = 0.0

    await _add_chunk(services, active, "active one")
    await _add_chunk(services, active, "active two")
    await _add_chunk(services, queued, "queued one")

    snapshot = await services.scheduler.queue_snapshot()

    pending = [chunk for chunk in _snapshot_chunks(snapshot) if chunk.is_pending]
    # Groups are per job (newest first), so check rank order explicitly.
    assert sorted(item.rank for item in pending) == [1, 2, 3]
    ordered = sorted(pending, key=lambda item: item.rank)
    assert ordered[0].priority_band == 0
    assert ordered[-1].priority_band == 2
    keys = [(item.priority_band, item.index, item.char_count) for item in ordered]
    assert keys == sorted(keys)


async def test_queue_snapshot_includes_text_and_estimated_duration(services):
    job = await _create_job(services, title="snapshot text")
    chunk = await _add_chunk(services, job, "A chunk of text for estimation.")

    snapshot = await services.scheduler.queue_snapshot()
    item = _snapshot_chunks(snapshot)[0]

    assert item.text == chunk.text
    assert item.char_count == len(chunk.text)
    assert item.char_start == chunk.char_start
    assert item.char_end == chunk.char_end
    expected = max(1.0, len(chunk.text) / services.settings.runtime.estimated_chars_per_second)
    assert item.estimated_duration_seconds == expected
    assert item.status == "planned"
    assert item.is_pending is True
    assert item.is_rendering is False
    assert item.job_title == "snapshot text"


async def test_queue_snapshot_lists_version_history(services):
    job = await _create_job(services, title="snapshot versions")
    await _add_chunk(services, job, "original text")
    await services.jobs.add_versioned_chunk(
        job.id,
        text="revised text",
        char_start=0,
        char_end=12,
        voice_id=services.voice_ids["suzy"],
        parent_index=0,
    )

    snapshot = await services.scheduler.queue_snapshot()
    chunks = _snapshot_chunks(snapshot)
    assert len(chunks) == 1
    item = chunks[0]
    assert item.version == 1
    assert [version.version for version in item.versions] == [0, 1]
    assert item.versions[0].deprecated is True
    assert item.versions[1].deprecated is False


async def test_queue_snapshot_marks_next_batch(services):
    job = await _create_job(services, title="snapshot next batch")
    for index in range(3):
        await _add_chunk(services, job, f"next batch chunk {index}")

    snapshot = await services.scheduler.queue_snapshot()

    assert snapshot.next_batch is not None
    assert snapshot.next_batch.chunk_count == 1
    pending = [chunk for chunk in _snapshot_chunks(snapshot) if chunk.is_pending]
    assert sum(1 for item in pending if item.in_next_batch) == 1
    assert [item.in_next_batch for item in pending] == [True, False, False]


async def test_queue_snapshot_queue_depth_matches_manager(services):
    job = await _create_job(services, title="snapshot depth")
    await _add_chunk(services, job, "one")
    await _add_chunk(services, job, "two")

    snapshot = await services.scheduler.queue_snapshot()
    assert snapshot.queue_depth == await services.jobs.queue_depth() == 2


async def test_scheduler_broadcasts_active_batch_at_batch_start(services):
    job = await _create_job(services, title="broadcast")
    await services.jobs.activate_job(job.id)
    _stored = await services.jobs.get_job(job.id)
    _stored.buffered_seconds = 0.0

    captured: list[dict] = []

    async def capture(envelope: dict) -> None:
        captured.append(envelope)

    async def noop_render(model_id, chunks, *, user_id):
        del model_id, user_id
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in chunks]

    services.hub.broadcast_to_admins = capture
    services.worker.render_batch = noop_render

    await services.scheduler.run_once()

    scheduler_states = [event for event in captured if event["type"] == "scheduler_state"]
    assert scheduler_states
    # At least one tick observed the batch in flight with a start time.
    in_flight = [
        event for event in scheduler_states if event["payload"].get("active_batch") is not None
    ]
    assert in_flight
    assert in_flight[0]["payload"]["active_batch"]["chunk_count"] >= 1
    assert in_flight[0]["payload"]["active_batch"]["started_at"] is not None
    # And the final tick reports the queue drained.
    assert scheduler_states[-1]["payload"]["active_batch"] is None


async def test_scheduler_requeues_chunks_dropped_by_partial_batch(services):
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="partial batch")
    # Isolate the requeue behavior from the (now larger) plan-ahead window by
    # planning exactly the chunks this test adds.
    services.settings.runtime.plan_ahead_chunks = 3
    for index in range(3):
        await _add_chunk(services, job, f"chunk number {index}")

    async def partial_render(model_id, batch, *, user_id):
        del model_id, user_id
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in batch[:-1]]

    services.worker.render_batch = partial_render
    await services.scheduler.run_once()

    statuses = [chunk.status for chunk in (await services.jobs.get_job(job.id)).chunks]
    assert statuses == [ChunkStatus.PLANNED, ChunkStatus.PLANNED, ChunkStatus.PLANNED]


async def test_queue_snapshot_never_calls_provider_memory_stats(services):
    """Regression: awaiting provider memory stats queued behind an in-flight
    synthesis (blocking for the whole batch) and yielded the event loop
    mid-snapshot, so responses mixed pre- and post-batch state."""

    async def exploding_memory_stats():
        raise AssertionError("queue_snapshot must not read provider memory stats")

    services.model_manager.memory_stats = exploding_memory_stats
    job = await _create_job(services, title="no memory stats")
    await _add_chunk(services, job, "a pending chunk")

    snapshot = await services.scheduler.queue_snapshot()

    assert len(_snapshot_chunks(snapshot)) == 1
    assert snapshot.jobs[0].pending_chunks == 1


async def test_queue_snapshot_only_returns_schedulable_statuses(services):
    """A chunk that became `written` during a snapshot must never leak in."""

    job = await _create_job(services, title="schedulable statuses")
    await _add_chunk(services, job, "planned")
    rendering = await _add_chunk(services, job, "rendering")
    written = await _add_chunk(services, job, "written")
    # Go through the manager rather than poking `status` directly: the stored
    # rollups are the queue depth, and only the manager writes them.
    await services.jobs.mark_chunk_rendering(rendering)
    await services.jobs.mark_chunk_written(
        written,
        duration_seconds=1.0,
    )

    snapshot = await services.scheduler.queue_snapshot()

    pending = [chunk for chunk in _snapshot_chunks(snapshot) if chunk.is_pending]
    assert all(item.status in {"planned", "queued", "rendering"} for item in pending)
    assert snapshot.queue_depth == len(pending) == 2
    assert sum(1 for item in pending if item.is_rendering) == 1
    # The written chunk is still present in the lifecycle, just not pending.
    assert any(item.status == "written" and not item.is_pending for item in snapshot.jobs[0].chunks)


async def test_queue_snapshot_reports_the_rendering_batch_while_in_flight(services):
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="in flight")
    for index in range(3):
        chunk = await _add_chunk(services, job, f"rendering {index}")
        chunk.status = ChunkStatus.RENDERING

    snapshot = await services.scheduler.queue_snapshot()

    chunks = _snapshot_chunks(snapshot)
    assert len(chunks) == 3
    assert snapshot.active_batch is not None
    assert snapshot.active_batch.chunk_count == 3
    assert all(item.is_rendering for item in chunks)


async def test_queue_snapshot_groups_full_lifecycle_per_job(services):
    from app.jobs.models import ChunkStatus

    first = await _create_job(services, title="first job")
    second = await _create_job(services, title="second job", voice_id="howard")
    written = await _add_chunk(services, first, "already rendered")
    written.status = ChunkStatus.WRITTEN
    written.duration_seconds = 4.2
    await _add_chunk(services, first, "still to render")
    await _add_chunk(services, second, "other job pending")

    snapshot = await services.scheduler.queue_snapshot()

    by_title = {group.job_title: group for group in snapshot.jobs}
    first_group = by_title["first job"]
    assert first_group.total_chunks == 2
    assert first_group.written_chunks == 1
    assert first_group.pending_chunks == 1
    assert [chunk.status for chunk in first_group.chunks] == ["written", "planned"]
    assert first_group.chunks[0].duration_seconds == 4.2
    assert len(by_title["second job"].chunks) == 1


async def test_queue_snapshot_reports_unplanned_remaining_chars(services):
    job = await _create_job(services, title="unplanned")
    # Do not plan at all: the whole source text is still unplanned.
    snapshot = await services.scheduler.queue_snapshot()
    group = snapshot.jobs[0]
    assert group.chunks == []
    assert group.unplanned_chars == job.source_char_count

    # Planning one chunk consumes part of the source text.
    planned = await _add_chunk(services, job, "planned prefix")
    job.planner_cursor.offset = planned.char_end
    snapshot = await services.scheduler.queue_snapshot()
    assert snapshot.jobs[0].unplanned_chars == job.source_char_count - planned.char_end

    # An exhausted cursor means nothing is left.
    job.planner_cursor.offset = -1
    snapshot = await services.scheduler.queue_snapshot()
    assert snapshot.jobs[0].unplanned_chars == 0


async def test_queue_snapshot_truncates_large_jobs_but_keeps_pending(services, monkeypatch):
    from app.jobs.models import ChunkStatus
    from app.scheduler import service as scheduler_service

    monkeypatch.setattr(scheduler_service, "QUEUE_SNAPSHOT_CHUNK_LIMIT", 5)
    job = await _create_job(services, title="truncated")
    for index in range(10):
        chunk = await _add_chunk(services, job, f"chunk {index}")
        if index < 8:
            chunk.status = ChunkStatus.WRITTEN

    snapshot = await services.scheduler.queue_snapshot()
    group = snapshot.jobs[0]

    assert group.total_chunks == 10
    assert group.chunks_truncated is True
    returned_indices = [chunk.index for chunk in group.chunks]
    # The two pending chunks are always kept, plus the most recent history.
    assert 8 in returned_indices and 9 in returned_indices
    assert len(group.chunks) == 5
    assert returned_indices == sorted(returned_indices)


async def test_queue_snapshot_keeps_every_rendering_chunk_beyond_the_row_cap(services, monkeypatch):
    """The admin batch strip is built from these rows, so the cap cannot hide them.

    "Rendering now" lists the chunks in flight. It reads them from the job's
    chunk rows rather than a second payload, which only works while the
    per-job row cap always keeps `RENDERING` chunks. Low indices are exactly
    what the "most recent history" slots would drop, so this pins the invariant
    the UI depends on.
    """
    from app.jobs.models import ChunkStatus
    from app.scheduler import service as scheduler_service

    monkeypatch.setattr(scheduler_service, "QUEUE_SNAPSHOT_CHUNK_LIMIT", 4)
    job = await _create_job(services, title="in flight beyond the cap")
    chunks = [await _add_chunk(services, job, f"chunk {index}") for index in range(10)]
    for index in (0, 5):
        chunks[index].status = ChunkStatus.RENDERING
    for index in (1, 2, 3, 6, 7, 8, 9):
        chunks[index].status = ChunkStatus.WRITTEN

    snapshot = await services.scheduler.queue_snapshot()
    group = snapshot.jobs[0]

    assert group.chunks_truncated is True
    assert len(group.chunks) == 4
    rendering = [chunk for chunk in group.chunks if chunk.is_rendering]
    assert [chunk.index for chunk in rendering] == [0, 5]
    # The strip orders its rows by the scheduler's own rank, so it needs one.
    assert all(chunk.rank >= 1 for chunk in rendering)


async def test_plan_ahead_window_controls_planning(services):
    from app.jobs.models import ChunkStatus

    job = await services.jobs.create_job(
        source_text="A sufficiently long sentence for planning. " * 200,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids["suzy"],
        title="ahead window",
    )
    services.settings.runtime.plan_ahead_chunks = 3

    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())

    planned = [chunk for chunk in job.chunks if chunk.status == ChunkStatus.PLANNED]
    assert len(planned) == 3


async def _long_planning_job(services, *, title: str):
    return await services.jobs.create_job(
        source_text="A sufficiently long sentence for planning. " * 200,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids["suzy"],
        title=title,
    )


async def _planned_count(services, job_id: str) -> int:
    from app.jobs.models import ChunkStatus

    job = await services.jobs.get_job(job_id)
    return sum(1 for chunk in job.chunks if chunk.status == ChunkStatus.PLANNED)


async def test_comfortable_buffer_does_not_stop_planning(services):
    """Being far ahead of the listener must not stop the book from rendering.

    `max_prebuffer_seconds` is a priority threshold only. Previously an active
    listener above it stopped the planner, so the queue drained and the GPU sat
    idle until the listener caught up (or, for a closed tab, forever).
    """
    job = await _long_planning_job(services, title="render past the buffer")
    await services.jobs.activate_job(job.id)
    services.settings.runtime.plan_ahead_chunks = 3
    _stored = await services.jobs.get_job(job.id)
    _stored.buffered_seconds = 10_000.0

    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())

    assert await _planned_count(services, job.id) == 3


async def test_render_ahead_cap_is_opt_in_and_render_to_end_overrides_it(services):
    job = await _long_planning_job(services, title="lookahead cap")
    await services.jobs.activate_job(job.id)
    services.settings.runtime.plan_ahead_chunks = 3
    services.settings.runtime.render_ahead_seconds = 300
    _stored = await services.jobs.get_job(job.id)
    _stored.buffered_seconds = 400.0

    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())
    assert await _planned_count(services, job.id) == 0

    await services.jobs.set_render_to_end(job.id)
    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())
    assert await _planned_count(services, job.id) == 3


async def test_pause_still_stops_planning_even_when_render_to_end_is_set(services):
    job = await _long_planning_job(services, title="paused wins")
    await services.jobs.set_render_to_end(job.id)
    await services.jobs.pause_job(job.id)

    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())

    assert await _planned_count(services, job.id) == 0


async def test_paused_job_does_not_dispatch_its_planned_chunks(services):
    """Pause is the one intentional stop, including the plan-ahead window."""
    from app.jobs.models import ChunkStatus

    job = await _long_planning_job(services, title="pause holds")
    await services.jobs.activate_job(job.id)
    await services.scheduler.run_once()

    await services.jobs.pause_job(job.id)
    written_before = sum(
        1
        for chunk in (await services.jobs.get_job(job.id)).chunks
        if chunk.status == ChunkStatus.WRITTEN
    )

    for _ in range(3):
        await services.scheduler.run_once()

    current = await services.jobs.get_job(job.id)
    written_after = sum(1 for chunk in current.chunks if chunk.status == ChunkStatus.WRITTEN)
    assert written_after == written_before
    assert current.status == JobStatus.PAUSED


async def test_stale_listener_expires_back_to_background_priority(services):
    """A closed tab used to keep its job in the urgent band forever."""
    job = await _long_planning_job(services, title="closed tab")
    await services.jobs.activate_job(job.id)
    current = await services.jobs.get_job(job.id)
    current.playback_state.last_event_at = time() - 120.0

    await services.scheduler.run_once()

    current = await services.jobs.get_job(job.id)
    assert current.is_active_listening is False
    assert current.status == JobStatus.QUEUED
    assert services.scheduler._priority_band(current) == 2


async def test_playback_report_reactivates_an_expired_listener(services):
    job = await _long_planning_job(services, title="came back")
    await services.jobs.activate_job(job.id)
    _stored = await services.jobs.get_job(job.id)
    _stored.playback_state.last_event_at = time() - 120.0
    await services.scheduler.run_once()
    assert (await services.jobs.get_job(job.id)).is_active_listening is False

    await services.progress.record(job.id, position_seconds=5.0, is_playing=True)

    current = await services.jobs.get_job(job.id)
    assert current.is_active_listening is True
    assert current.status == JobStatus.PLAYING
    assert services.scheduler._priority_band(current) == 0


async def test_buffer_seconds_use_job_timeline_coordinates(services):
    """A stream-normalized position made the buffer look permanently full."""

    job = await _create_job(services, title="coordinates")
    for index in range(3):
        chunk = await _add_chunk(services, job, f"chunk {index}")
        await services.jobs.mark_chunk_written(
            chunk,
            duration_seconds=10.0,
        )

    await services.progress.record(job.id, position_seconds=25.0, is_playing=True)

    current = await services.jobs.get_job(job.id)
    assert current.buffered_seconds == 5.0
    assert current.completed_seconds == 25.0


# ── Reliability: the loop must survive anything a single tick throws ──


async def test_run_forever_survives_a_failing_tick(services):
    """A broken tick used to kill the scheduler task permanently."""
    calls = {"count": 0}

    async def flaky_run_once() -> None:
        calls["count"] += 1
        if calls["count"] == 1:
            raise RuntimeError("boom")
        services.scheduler._stop_event.set()

    services.scheduler.run_once = flaky_run_once  # type: ignore[method-assign]
    await services.scheduler.run_forever()

    assert calls["count"] == 2
    assert services.scheduler._last_error == "RuntimeError: boom"
    assert services.scheduler._running is False


async def test_batch_failure_retries_within_budget_then_skips_chunk(services):
    """One failing batch must not stop the loop or fail the whole job."""
    from app.jobs.models import ChunkStatus

    job = await _create_job(services, title="retry budget")
    await services.jobs.activate_job(job.id)

    async def always_fails(model_id, batch, *, user_id):
        del model_id, user_id
        raise RuntimeError("ffmpeg exploded")

    services.worker.render_batch = always_fails  # type: ignore[method-assign]

    await services.scheduler.run_once()
    chunk = (await services.jobs.get_job(job.id)).chunks[0]
    assert chunk.status == ChunkStatus.PLANNED
    assert chunk.attempts == 1

    await services.scheduler.run_once()
    assert chunk.status == ChunkStatus.PLANNED
    assert chunk.attempts == 2

    # Third failure exhausts the budget: only the chunk is abandoned.
    await services.scheduler.run_once()
    assert chunk.status == ChunkStatus.FAILED
    assert (await services.jobs.get_job(job.id)).status != "failed"


async def test_synthesis_timeout_flags_model_error_and_pauses_dispatch(services):
    """A hung call trips the circuit breaker instead of piling up work."""
    from app.jobs.models import ChunkStatus, ModelState

    job = await _create_job(services, title="timeout")
    await services.jobs.activate_job(job.id)
    services.settings.runtime.synthesis_timeout_seconds = 0.01
    calls = {"count": 0}

    async def hangs(model_id, chunks, prompts):
        calls["count"] += 1
        await asyncio.sleep(5)
        return []

    services.provider.synthesize_batch = hangs  # type: ignore[method-assign]

    await services.scheduler.run_once()

    assert services.model_manager.state == ModelState.ERROR
    assert services.model_manager.last_error is not None
    chunk = (await services.jobs.get_job(job.id)).chunks[0]
    assert chunk.status == ChunkStatus.PLANNED
    assert chunk.attempts == 0

    # The errored provider must not be called again until it is reset.
    dispatched_before = calls["count"]
    await services.scheduler.run_once()
    assert calls["count"] == dispatched_before

    await services.model_manager.reset_provider()
    assert services.model_manager.state == ModelState.UNLOADED


# ── Throughput: plan-ahead, round-robin, VRAM budgets, idle unload ──


async def _long_job(services, *, title: str, voice_id: str = "suzy"):
    return await services.jobs.create_job(
        source_text="A sufficiently long sentence for planning. " * 200,
        source_kind="text",
        model_id=services.settings.runtime.default_model_id,
        voice_id=services.voice_ids.get(voice_id, voice_id),
        title=title,
    )


async def test_plan_ahead_keeps_work_ready_for_serial_requests(services):
    """Planning stays ahead even though audio.cpp receives one chunk at a time."""
    job = await _long_job(services, title="serial requests")
    services.settings.runtime.plan_ahead_chunks = 16

    rendered: dict[str, int] = {}

    async def capture(model_id, chunks, *, user_id):
        del model_id, user_id
        rendered["count"] = len(chunks)
        return [RenderedChunkResult(duration_seconds=1.0) for chunk in chunks]

    services.worker.render_batch = capture  # type: ignore[method-assign]
    await services.scheduler.run_once()

    assert rendered["count"] == 1
    assert (await services.jobs.get_job(job.id)).pending_chunks >= 1


async def test_same_priority_jobs_get_equal_turns(services):
    """Equal-priority jobs advance together, one chunk each per round."""
    await _long_job(services, title="job A")
    await _long_job(services, title="job B")
    services.settings.runtime.plan_ahead_chunks = 3

    await services.scheduler._ensure_planned_chunks(await services.jobs.summaries_all())
    ranked, _jobs_by_id = await _ranked(services)

    indices = [chunk.index for chunk in ranked]
    assert indices == [0, 0, 1, 1, 2, 2]
    # Dispatch takes the first fair turn as one audio.cpp request.
    group_key, batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)
    assert group_key is not None
    assert [chunk.index for chunk in batch] == [0]
    assert len({chunk.job_id for chunk in batch}) == 1


async def test_filling_listener_outranks_background_work(services):
    """A listener inside the 60s..300s window is band 1; background is band 2."""
    listener = await _create_job(services, title="filling listener")
    background = await _create_job(services, title="background", voice_id="howard")
    await services.jobs.activate_job(listener.id)

    listener = await services.jobs.get_job(listener.id)
    listener.buffered_seconds = 100.0

    assert services.scheduler._priority_band(listener) == 1
    assert services.scheduler._priority_band(await services.jobs.get_job(background.id)) == 2


async def test_fully_buffered_listener_shares_band_with_background(services):
    """At/above the comfortable buffer the listener drops into the background band."""
    listener = await _create_job(services, title="fully buffered listener")
    background = await _create_job(services, title="background two", voice_id="howard")
    await services.jobs.activate_job(listener.id)

    listener = await services.jobs.get_job(listener.id)
    listener.buffered_seconds = 1000.0

    assert services.scheduler._priority_band(listener) == 2
    assert services.scheduler._priority_band(await services.jobs.get_job(background.id)) == 2


# ── Model / voice residency ─────────────────────────────────────────


async def test_resident_model_is_held_within_its_window(services):
    small = await _create_model_job(services, title="small", model_id=SMALL_MODEL)
    large = await _create_model_job(services, title="large", model_id=LARGE_MODEL)
    await _add_chunk(services, small, "a")
    await _add_chunk(services, large, "b")
    _mark_model_resident(services, SMALL_MODEL, batches=1)

    ranked, _jobs_by_id = await _ranked(services)
    group_key, batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert group_key[0] == SMALL_MODEL
    assert batch


async def test_resident_model_rotates_after_its_window(services):
    small = await _create_model_job(services, title="small", model_id=SMALL_MODEL)
    large = await _create_model_job(services, title="large", model_id=LARGE_MODEL)
    await _add_chunk(services, small, "a")
    await _add_chunk(services, large, "b")
    _mark_model_resident(
        services, SMALL_MODEL, batches=services.settings.runtime.model_residency_batches
    )

    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert group_key[0] == LARGE_MODEL


async def test_urgent_listener_on_another_model_preempts_at_boundary(services):
    small = await _create_model_job(services, title="small", model_id=SMALL_MODEL)
    large = await _create_model_job(services, title="large", model_id=LARGE_MODEL)
    await _add_chunk(services, small, "a")
    await _add_chunk(services, large, "b")
    await services.jobs.activate_job(large.id)
    _stored = await services.jobs.get_job(large.id)
    _stored.buffered_seconds = 0.0
    _mark_model_resident(
        services, SMALL_MODEL, batches=services.settings.runtime.model_residency_batches
    )

    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert group_key[0] == LARGE_MODEL


async def test_urgent_listener_waits_until_the_rotation_window(services):
    """A listener cannot bypass the residency window and force a swap."""
    small = await _create_model_job(services, title="small", model_id=SMALL_MODEL)
    large = await _create_model_job(services, title="large", model_id=LARGE_MODEL)
    await _add_chunk(services, small, "a")
    await _add_chunk(services, large, "b")
    await services.jobs.activate_job(large.id)
    _stored = await services.jobs.get_job(large.id)
    _stored.buffered_seconds = 0.0
    _mark_model_resident(services, SMALL_MODEL, batches=1)

    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert group_key[0] == SMALL_MODEL


async def test_resident_urgent_listener_keeps_the_gpu(services):
    small = await _create_model_job(services, title="small", model_id=SMALL_MODEL)
    large = await _create_model_job(services, title="large", model_id=LARGE_MODEL)
    await _add_chunk(services, small, "a")
    await _add_chunk(services, large, "b")
    await services.jobs.activate_job(small.id)
    _stored = await services.jobs.get_job(small.id)
    _stored.buffered_seconds = 0.0
    _mark_model_resident(services, SMALL_MODEL, batches=1)

    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)

    assert group_key is not None
    assert group_key[0] == SMALL_MODEL


async def test_voice_bias_then_rotation(services):
    suzy = await _create_model_job(services, title="suzy", model_id=SMALL_MODEL, voice_id="suzy")
    howard = await _create_model_job(
        services, title="howard", model_id=SMALL_MODEL, voice_id="howard"
    )
    await _add_chunk(services, suzy, "a")
    await _add_chunk(services, howard, "b")
    _mark_model_resident(services, SMALL_MODEL, batches=1, voice_id="suzy")
    services.scheduler._batches_on_voice = 1

    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)
    assert group_key is not None
    assert group_key[2] == services.voice_ids["suzy"]

    services.scheduler._batches_on_voice = services.settings.runtime.voice_residency_batches
    ranked, _jobs_by_id = await _ranked(services)
    group_key, _batch = services.scheduler._select_next_batch(ranked, _jobs_by_id)
    assert group_key is not None
    assert group_key[2] == services.voice_ids["howard"]


def test_residency_snapshot_clears_when_model_is_unloaded(services):
    _mark_model_resident(services, SMALL_MODEL, batches=3)
    assert services.scheduler.residency_snapshot()["resident_model_id"] == SMALL_MODEL

    # Simulate an evict/unload: the manager no longer holds a model.
    services.model_manager._loaded_model_id = None

    snapshot = services.scheduler.residency_snapshot()
    assert snapshot["resident_model_id"] is None
    assert snapshot["resident_voice_id"] is None


async def test_errored_provider_is_reset_automatically(services):
    """A timed-out call must not need a human click to recover."""
    job = await _create_job(services, title="errored provider")
    await services.jobs.activate_job(job.id)
    services.settings.runtime.dispatch_stall_seconds = 50.0
    services.model_manager.mark_error("Synthesis timed out after 300s")

    await services.scheduler.run_once()
    assert services.model_manager.state == ModelState.ERROR

    services.scheduler._blocked_since = monotonic() - 50.0
    await services.scheduler.run_once()

    assert services.model_manager.state != ModelState.ERROR
    events = [
        event
        for event in services.telemetry.snapshot()["recent_events"]
        if event["type"] == "scheduler_recovery"
    ]
    assert events and events[-1]["payload"]["action"] == "reset_provider"


async def test_errored_provider_with_nothing_queued_is_left_alone(services):
    services.settings.runtime.dispatch_stall_seconds = 50.0
    services.model_manager.mark_error("Synthesis timed out after 300s")

    await services.scheduler.run_once()
    services.scheduler._blocked_since = monotonic() - 50.0
    await services.scheduler.run_once()

    assert services.model_manager.state == ModelState.ERROR
