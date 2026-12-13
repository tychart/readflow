"""Startup reconciliation repairs what a crashed process left behind.

The plan is a pure function (`plan_startup_recovery`) and the manager applies it
one transaction per job (`recover_after_restart`). These tests cover the states
a restart can actually produce, plus the properties that matter most:

- a written chunk whose audio is on disk is **never** touched, so a restart
  resumes rendering instead of redoing it,
- that question is answered from `(job, index, version)` through `MediaStore`,
  so moving the media root does not look like deleted audio,
- running it twice changes nothing.
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from app.chunking.planner import ChunkPlan
from app.core.config import Settings
from app.db.memory import MemoryDatabase
from app.jobs.manager import JobManager
from app.jobs.models import ChunkRecord, ChunkStatus, Job, JobStatus
from app.jobs.recovery import MediaLoss, plan_startup_recovery
from app.media.store import MediaStore


def _manager() -> JobManager:
    return JobManager(MemoryDatabase())


def _store(media_dir: Path) -> MediaStore:
    return MediaStore(Settings(media_dir=str(media_dir)))


def _write_audio(store: MediaStore, job_id: str, chunk: ChunkRecord) -> None:
    """Put a complete, playable take on disk (segment + the job's init).

    Bypasses ffmpeg on purpose: these tests are about *which* paths are checked,
    and `test_media.py` covers how the files get there.
    """
    store.job_dir("local", job_id)
    store.init_segment_path("local", job_id).write_bytes(b"init")
    store.segment_path("local", job_id, chunk.index, chunk.version).write_bytes(b"segment")


async def _job_with_chunks(manager: JobManager, *, written: int = 2) -> tuple[Job, list]:
    job = await manager.create_job(
        source_text="alpha beta gamma delta epsilon",
        source_kind="text",
        model_id="Qwen/Qwen3-TTS-12Hz-0.6B-Base",
        voice_id="suzy",
    )
    chunks = [
        await manager.add_planned_chunk(
            job.id,
            ChunkPlan(text=f"chunk {index}", char_start=index * 5, char_end=index * 5 + 5),
        )
        for index in range(3)
    ]
    for chunk in chunks[:written]:
        await manager.mark_chunk_written(chunk, duration_seconds=10.0)
    return await manager.get_job(job.id), chunks


async def _job_with_rendered_audio(
    manager: JobManager, store: MediaStore, *, chunks_rendered: int = 3, planned_extra: int = 0
) -> Job:
    """A job whose written takes are all really on disk under `store`."""
    job = await manager.create_job(
        source_text="alpha beta gamma delta epsilon",
        source_kind="text",
        model_id="Qwen/Qwen3-TTS-12Hz-0.6B-Base",
        voice_id="suzy",
    )
    for index in range(chunks_rendered + planned_extra):
        chunk = await manager.add_planned_chunk(
            job.id,
            ChunkPlan(text=f"chunk {index}", char_start=index * 5, char_end=index * 5 + 5),
        )
        if index >= chunks_rendered:
            continue
        await manager.mark_chunk_written(chunk, duration_seconds=10.0)
        stored = (await manager.get_job(job.id)).active_chunk(index)
        assert stored is not None
        _write_audio(store, job.id, stored)
    return await manager.get_job(job.id)


async def test_an_interrupted_render_is_requeued_without_charging_an_attempt() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)
    interrupted = (await manager.get_job(job.id)).active_chunk(2)
    assert interrupted is not None
    interrupted.status = ChunkStatus.RENDERING
    interrupted.attempts = 1

    plan = plan_startup_recovery(await manager.get_job(job.id))

    assert [chunk.index for chunk in plan.requeue] == [2]
    assert plan.missing_audio == ()
    assert plan.needed is True


async def test_a_written_chunk_with_missing_audio_is_requeued_and_cleared() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)

    # Only chunk 0's audio survived the restart.
    plan = plan_startup_recovery(
        await manager.get_job(job.id), lambda user_id, job_id, chunk: chunk.index == 0
    )

    assert [chunk.index for chunk in plan.requeue] == [1]
    assert [chunk.index for chunk in plan.missing_audio] == [1]


async def test_recovery_clears_listener_flags_and_requeues_rendering_chunks() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)
    await manager.activate_job(job.id)
    stored = await manager.get_job(job.id)
    rendering = stored.active_chunk(2)
    assert rendering is not None
    rendering.status = ChunkStatus.RENDERING

    result = await manager.recover_after_restart()

    assert job.id in result.recovered
    assert result.requeued_chunks == 1
    assert result.missing_audio_chunks == 0
    recovered = await manager.get_job(job.id)
    assert recovered.is_active_listening is False
    assert recovered.playback_state.is_playing is False
    requeued = recovered.active_chunk(2)
    assert requeued is not None
    assert requeued.status == ChunkStatus.PLANNED
    # The job is schedulable again rather than stuck in `rendering`.
    assert recovered.status in {JobStatus.QUEUED, JobStatus.PLAYING}


async def test_recovery_restores_a_written_take_that_lost_its_audio() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)

    await manager.recover_after_restart(lambda user_id, job_id, chunk: chunk.index != 1)

    recovered = await manager.get_job(job.id)
    lost = recovered.active_chunk(1)
    assert lost is not None
    assert lost.status == ChunkStatus.PLANNED
    # The duration is kept: nothing reads it for a non-written chunk, and it is
    # the only record of what the (possibly merely invisible) file was worth, so
    # a wrong reconciliation can be undone without re-rendering.
    assert lost.duration_seconds == 10.0
    # The rollups were recomputed: only chunk 0 is still rendered.
    assert recovered.total_chunks_completed == 1
    assert recovered.unwritten_chars == len("chunk 1") + len("chunk 2")


async def test_a_restart_with_intact_audio_re_renders_nothing(tmp_path: Path) -> None:
    """The property the whole design exists for: finished chunks stay finished."""
    manager = _manager()
    store = _store(tmp_path)
    job = await _job_with_rendered_audio(manager, store)
    await manager.activate_job(job.id)

    result = await manager.recover_after_restart(store.chunk_files_exist)

    assert result.requeued_chunks == 0
    assert result.missing_audio_chunks == 0
    # Only the listener flag needed clearing; no chunk was touched.
    assert result.recovered == (job.id,)
    after = await manager.get_job(job.id)
    assert after.total_chunks_completed == 3
    assert after.contiguous_written_seconds == 30.0


async def test_moving_the_media_root_does_not_lose_the_audio(tmp_path: Path) -> None:
    """Paths are derived from the take, not stored, so the root is relocatable.

    Storing absolute paths made a new volume (or a different dev root) contain
    zero of the files the database described, which requeued — and re-rendered —
    every chunk of every job.
    """
    manager = _manager()
    old_root = tmp_path / "old"
    new_root = tmp_path / "new"
    job = await _job_with_rendered_audio(manager, _store(old_root))
    shutil.move(str(old_root), str(new_root))
    relocated = _store(new_root)

    plan = plan_startup_recovery(await manager.get_job(job.id), relocated.chunk_files_exist)

    assert plan.requeue == ()
    assert plan.needed is False


async def test_a_job_that_lost_only_its_init_segment_is_requeued(tmp_path: Path) -> None:
    """Without the init segment the stored media segments cannot be played."""
    manager = _manager()
    store = _store(tmp_path)
    job = await _job_with_rendered_audio(manager, store)

    store.init_segment_path("local", job.id).unlink()

    await manager.recover_after_restart(store.chunk_files_exist)

    recovered = await manager.get_job(job.id)
    assert recovered.total_chunks_completed == 0
    assert [chunk.status for chunk in recovered.active_chunks()] == [ChunkStatus.PLANNED] * 3


async def test_recovery_leaves_a_finished_job_with_intact_audio_alone() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager, written=3)
    await manager.finish_planning(job.id)
    finished = await manager.get_job(job.id)
    assert finished.status == JobStatus.COMPLETED
    updated_before = finished.updated_at

    result = await manager.recover_after_restart(lambda user_id, job_id, chunk: True)

    assert result.recovered == ()
    assert (await manager.get_job(job.id)).updated_at == updated_before
    assert (await manager.get_job(job.id)).status == JobStatus.COMPLETED


async def test_a_completed_job_whose_audio_vanished_is_revived() -> None:
    """Leaving it terminal would hide real work, so it starts rendering again."""
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager, written=3)
    await manager.finish_planning(job.id)
    assert (await manager.get_job(job.id)).status == JobStatus.COMPLETED

    await manager.recover_after_restart(lambda user_id, job_id, chunk: False)

    revived = await manager.get_job(job.id)
    assert revived.status in {JobStatus.QUEUED, JobStatus.PLAYING}
    assert revived.total_chunks_completed == 0


async def test_recovery_is_idempotent(tmp_path: Path) -> None:
    manager = _manager()
    store = _store(tmp_path)
    job = await _job_with_rendered_audio(manager, store, chunks_rendered=2, planned_extra=1)
    stored = await manager.get_job(job.id)
    rendering = stored.active_chunk(2)
    assert rendering is not None
    rendering.status = ChunkStatus.RENDERING
    await manager.activate_job(job.id)

    first = await manager.recover_after_restart(store.chunk_files_exist)
    second = await manager.recover_after_restart(store.chunk_files_exist)

    assert job.id in first.recovered
    assert second.recovered == ()


async def test_recovery_without_an_audio_check_only_repairs_interrupted_renders() -> None:
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)

    plan = plan_startup_recovery(await manager.get_job(job.id), None)

    assert plan.requeue == ()
    assert plan.missing_audio == ()
    assert plan.needed is False


async def test_a_trashed_job_is_repaired_too() -> None:
    """A job trashed mid-render must not come back stuck.

    `planned_chunks()` only dispatches `PLANNED` chunks, so a `RENDERING` one
    left behind by a crash would never be picked up again after a restore.
    """
    manager = _manager()
    job, _chunks = await _job_with_chunks(manager)
    stored = await manager.get_job(job.id)
    rendering = stored.active_chunk(2)
    assert rendering is not None
    rendering.status = ChunkStatus.RENDERING
    stored.deleted_at = 1.0
    stored.trash_entry_id = "entry-1"

    result = await manager.recover_after_restart()

    assert job.id in result.recovered
    trashed = manager._db.transaction()
    async with trashed as uow:
        repaired = await uow.jobs.get_any(job.id, include_deleted=True)
    assert repaired is not None
    chunk = repaired.active_chunk(2)
    assert chunk is not None and chunk.status == ChunkStatus.PLANNED
    # Still in the trash: repair must not resurrect it into the library.
    assert repaired.deleted_at == 1.0


async def test_a_whole_library_of_missing_audio_is_refused_not_requeued() -> None:
    """Pointing the process at the wrong media root must not re-render a library.

    Every written take reporting missing audio is a misconfiguration signal, not
    a coincidence: requeueing it discards the record of hundreds of finished
    chunks and re-renders them, while their files are usually still on the real
    volume.
    """
    manager = _manager()
    store = _store(Path(tempfile.mkdtemp()))
    job = await _job_with_rendered_audio(manager, store, chunks_rendered=30)
    other_root = _store(Path(tempfile.mkdtemp()))

    result = await manager.recover_after_restart(other_root.chunk_files_exist)

    assert result.refused_mass_loss is True
    assert result.requeued_chunks == 0
    assert result.missing_audio_chunks == 0
    assert result.media_loss.missing == 30
    assert result.media_loss.written == 30
    unchanged = await manager.get_job(job.id)
    assert all(chunk.status == ChunkStatus.WRITTEN for chunk in unchanged.active_chunks())
    assert [chunk.duration_seconds for chunk in unchanged.active_chunks()] == [10.0] * 30
    assert unchanged.total_chunks_completed == 30


async def test_the_operator_can_accept_a_real_library_loss() -> None:
    manager = _manager()
    store = _store(Path(tempfile.mkdtemp()))
    job = await _job_with_rendered_audio(manager, store, chunks_rendered=30)
    other_root = _store(Path(tempfile.mkdtemp()))

    result = await manager.recover_after_restart(other_root.chunk_files_exist, allow_mass_loss=True)

    assert result.refused_mass_loss is False
    assert result.requeued_chunks == 30
    assert result.missing_audio_chunks == 30
    requeued = await manager.get_job(job.id)
    assert all(chunk.status == ChunkStatus.PLANNED for chunk in requeued.active_chunks())


async def test_interrupted_renders_are_still_repaired_when_mass_loss_is_refused() -> None:
    """A refused loss must not also abandon the chunks the crash really killed."""
    manager = _manager()
    store = _store(Path(tempfile.mkdtemp()))
    job = await _job_with_rendered_audio(manager, store, chunks_rendered=30, planned_extra=1)
    tail = (await manager.get_job(job.id)).active_chunk(30)
    assert tail is not None
    await manager.mark_chunk_rendering(tail)

    other_root = _store(Path(tempfile.mkdtemp()))
    result = await manager.recover_after_restart(other_root.chunk_files_exist)

    assert result.refused_mass_loss is True
    assert result.requeued_chunks == 1
    repaired = await manager.get_job(job.id)
    interrupted = repaired.active_chunk(30)
    assert interrupted is not None
    assert interrupted.status == ChunkStatus.PLANNED
    first = repaired.active_chunk(0)
    assert first is not None
    assert first.status == ChunkStatus.WRITTEN


def test_media_loss_is_suspicious_only_above_the_threshold() -> None:
    assert MediaLoss(missing=24, written=24).is_suspicious is False
    assert MediaLoss(missing=25, written=25).is_suspicious is True
    # Half the written takes is the share that stops looking like an accident.
    assert MediaLoss(missing=30, written=100).is_suspicious is False
    assert MediaLoss(missing=50, written=100).is_suspicious is True
    assert MediaLoss(missing=0, written=0).is_suspicious is False
