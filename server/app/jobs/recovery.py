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
AudioExists = Callable[[str, str, ChunkRecord], bool]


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


# A restart that finds *most* of the library's audio missing is far more likely
# to be pointed at the wrong volume than to have lost hundreds of files at once,
# and requeueing it silently re-renders a whole library. Above this share
# recovery refuses and says so instead (`RecoveryResult.refused_mass_loss`).
MASS_LOSS_MINIMUM_CHUNKS = 25
MASS_LOSS_SHARE = 2  # `missing * MASS_LOSS_SHARE >= written`, i.e. at least half


@dataclass(frozen=True, slots=True)
class MediaLoss:
    """How much of the rendered library a restart believes it cannot find."""

    missing: int = 0
    written: int = 0

    @property
    def is_suspicious(self) -> bool:
        """True when "the audio is gone" is more plausibly "the root is wrong"."""
        return (
            self.missing >= MASS_LOSS_MINIMUM_CHUNKS
            and self.missing * MASS_LOSS_SHARE >= self.written
        )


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
    # Rendered takes the restart could not find, counted against every written
    # take, so a call site can report (or refuse) a whole-library loss.
    media_loss: MediaLoss = MediaLoss()
    # True when the loss looked like a misconfigured media root and recovery
    # therefore left the takes alone instead of re-rendering the library.
    refused_mass_loss: bool = False


def interrupted_only(plan: RecoveryPlan) -> RecoveryPlan:
    """The part of a plan that repairs state without discarding rendered work.

    Kept separate so a restart can always recover interrupted renders even when
    it refuses to believe that the audio of hundreds of chunks disappeared.
    """
    missing = {id(chunk) for chunk in plan.missing_audio}
    return RecoveryPlan(
        requeue=tuple(chunk for chunk in plan.requeue if id(chunk) not in missing),
        clear_listener=plan.clear_listener,
    )


def missing_audio_only(plan: RecoveryPlan) -> RecoveryPlan:
    """Just the takes whose audio vanished, for the deferred second pass."""
    return RecoveryPlan(requeue=plan.missing_audio, missing_audio=plan.missing_audio)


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
            and not audio_exists(job.user_id, job.id, chunk)
        ):
            requeue.append(chunk)
            missing_audio.append(chunk)
    clear_listener = job.is_active_listening or job.playback_state.is_playing
    return RecoveryPlan(
        requeue=tuple(requeue),
        missing_audio=tuple(missing_audio),
        clear_listener=clear_listener,
    )
