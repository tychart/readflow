"""Startup reconciliation: what a crashed process left behind.

Jobs and chunks are persisted, but the process that was rendering them is not.
On startup the database can therefore describe work that no process is doing:

- chunks still marked `RENDERING` (the batch died with the process),
- chunks marked `WRITTEN` whose audio is no longer on the volume (a container was
  recreated without its media volume, or the media directory was cleaned),
- listener flags that outlived the tab that set them.

The decision is a **pure function** here so it can be tested against a fixture
without a database; `JobManager.recover_after_restart` applies it, one
transaction per job. Applying it twice must change nothing the second time.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from app.jobs.models import ChunkRecord, ChunkStatus, Job

# "Is this written take's audio still playable on disk?" Answered by
# `MediaStore.chunk_files_exist`, which owns the filesystem layout; the plan is
# pure so it can be tested without a media dir.
AudioExists = Callable[[str, ChunkRecord], bool]


@dataclass(frozen=True, slots=True)
class RecoveryPlan:
    """What `recover_after_restart` should do to one job."""

    # Chunks to put back in the queue: interrupted renders and takes whose audio
    # disappeared.
    requeue: tuple[ChunkRecord, ...] = ()
    # The subset of `requeue` whose audio is gone, so their duration and
    # position must be cleared: keeping them would leave a written-looking take
    # that cannot be served.
    missing_audio: tuple[ChunkRecord, ...] = ()
    # A listener flag cannot outlive the process that reported it.
    clear_listener: bool = False

    @property
    def needed(self) -> bool:
        return bool(self.requeue or self.missing_audio or self.clear_listener)


@dataclass(frozen=True, slots=True)
class RecoveryResult:
    """Which jobs the reconciliation changed (empty on a clean shutdown)."""

    examined: int = 0
    recovered: tuple[str, ...] = ()
    # How much work the restart put back in the queue, and how much of it is
    # work whose rendered audio was gone rather than merely interrupted. Both
    # are logged at startup so "it is rendering everything again" is answerable
    # from the log instead of by inspecting the queue.
    requeued_chunks: int = 0
    missing_audio_chunks: int = 0


def plan_startup_recovery(
    job: Job,
    audio_exists: AudioExists | None = None,
) -> RecoveryPlan:
    """Decide what to repair for one job, without mutating it.

    `audio_exists` answers "is this written take's audio still on disk?".
    Passing `None` skips that check, which is what a database-only test wants.
    """
    requeue: list[ChunkRecord] = []
    missing_audio: list[ChunkRecord] = []
    for chunk in job.active_chunks():
        if chunk.status == ChunkStatus.RENDERING:
            # The batch was in flight when the process stopped. Its attempt is
            # not charged: the crash was not the chunk's fault.
            requeue.append(chunk)
            continue
        if (
            chunk.status == ChunkStatus.WRITTEN
            and audio_exists is not None
            and not audio_exists(job.id, chunk)
        ):
            requeue.append(chunk)
            missing_audio.append(chunk)
    clear_listener = job.is_active_listening or job.playback_state.is_playing
    return RecoveryPlan(
        requeue=tuple(requeue),
        missing_audio=tuple(missing_audio),
        clear_listener=clear_listener,
    )
