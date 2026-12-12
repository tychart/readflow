import { api } from "../lib/api";
import { loadJobIntoPlayer } from "./load";
import {
  playerIsSecondsLoaded,
  playerPause,
  playerRequestGesture,
  usePlayerStore,
} from "./player-store";
import {
  chapterAtStreamSeconds,
  chapterByJobId,
  jobSecondsForStreamSeconds,
  type PlaylistChapter,
} from "./playlist";

/**
 * Transport commands that act on **the chapter the player has open**.
 *
 * The playbar, the phone dock, the mini-player, the keyboard shortcuts and the
 * lock screen all call these, so no surface can disagree about which chapter a
 * position belongs to. Anything that needs a *document* (opening a chapter,
 * marking it read, jumping in its text) belongs to the reader instead.
 */

function activateIfPlaying(): void {
  const { job, playIntent } = usePlayerStore.getState();
  if (!job || job.isTerminal || !playIntent) return;
  // Best effort: this keeps the scheduler's "someone is listening" signal
  // honest. A failure is visible through the reader's stall banner.
  void api.activateJob(job.id).catch(() => undefined);
}

/** Start (or continue) the open chapter. */
export function resumePlayback(): void {
  const state = usePlayerStore.getState();
  if (!state.job) return;
  state.setPlayIntent(true);
  if (!state.job.isTerminal) {
    void api.activateJob(state.job.id).catch(() => undefined);
  }
  void playerRequestGesture();
}

/** Stop the open chapter and tell the scheduler, so the GPU can idle. */
export function pausePlaybackIntent(): void {
  const state = usePlayerStore.getState();
  const { job } = state;
  state.setPlayIntent(false);
  playerPause();
  if (job && !job.isTerminal) {
    void api.pauseJob(job.id).catch(() => undefined);
  }
}

function currentChapter(): PlaylistChapter | null {
  const state = usePlayerStore.getState();
  return (
    chapterByJobId(state.chapters, state.job?.id ?? null) ??
    state.chapters[0] ??
    null
  );
}

/**
 * Reopen the stream at a chapter position.
 *
 * Used whenever the requested audio is not part of the loaded stream — a jump
 * before the resume point, or a skip into a chapter that was never appended.
 * The stream is contiguous, so those can only be reached by starting over; that
 * brief pause is the price of landing on the right chunk, and it only ever
 * happens on an explicit user action.
 */
function reopenAt(
  jobId: string,
  options: { positionSeconds?: number | null; fromEndSeconds?: number },
): void {
  const { playIntent } = usePlayerStore.getState();
  void loadJobIntoPlayer(jobId, {
    autoplay: playIntent,
    positionSeconds: options.positionSeconds,
    positionFromEnd: options.fromEndSeconds,
    // The requested position is outside the loaded stream by definition here.
    restart: true,
  });
}

/**
 * Seek inside the open chapter by job-timeline seconds.
 *
 * The stream is one continuous timeline across chapters, so this maps the
 * chapter position onto stream seconds and moves the cursor if the target lands
 * in another loaded chapter. A target **before the stream's origin** (the
 * listener resumed part-way, so the stream starts at that chunk) reopens instead
 * of clamping: clamping is what made a jump to an earlier chunk land on the
 * start of the loaded audio.
 */
export function seekToJobSeconds(jobSeconds: number): void {
  const state = usePlayerStore.getState();
  const current = currentChapter();
  if (!current) return;

  const target = Math.min(
    Math.max(0, jobSeconds),
    current.audioStartSeconds + current.durationSeconds,
  );
  // Signed: negative means "before the audio this stream holds".
  const streamSeconds =
    current.streamStartSeconds + (target - current.audioStartSeconds);
  if (streamSeconds < 0) {
    reopenAt(current.jobId, { positionSeconds: target });
    return;
  }

  const chapter =
    chapterAtStreamSeconds(state.chapters, streamSeconds) ?? current;
  const chapterJobSeconds = jobSecondsForStreamSeconds(
    chapter,
    streamSeconds,
  );
  if (!playerIsSecondsLoaded(streamSeconds)) {
    // Not in memory: evicted, not appended yet, or beyond what the pump holds.
    // Reopening is the only way to land exactly where the listener asked — a
    // pending seek would leave the UI spinning while the old audio kept playing.
    reopenAt(chapter.jobId, { positionSeconds: chapterJobSeconds });
    return;
  }
  if (chapter.jobId !== state.job?.id) state.setCurrentChapter(chapter.jobId);
  state.requestSeek(chapterJobSeconds, streamSeconds);
  activateIfPlaying();
}

/**
 * Relative seek for the ±10s buttons, the arrow keys, J/L, the mini-player and
 * the lock screen.
 *
 * Crosses chapter boundaries in both directions, like an audiobook player:
 * forward continues into the next chapter, backward reaches into the previous
 * one. A neighbour that is not part of the loaded stream is opened at the right
 * offset, because the stream can only grow forwards.
 */
export function skipPlaybackBy(deltaSeconds: number): void {
  const state = usePlayerStore.getState();
  const current = currentChapter();
  if (!current) return;

  const targetStream = state.currentTimeSeconds + deltaSeconds;
  const first = state.chapters[0];
  const last = state.chapters.at(-1);
  const playlistStart = first?.streamStartSeconds ?? 0;
  const playlistEnd = last
    ? last.streamStartSeconds + last.durationSeconds
    : playlistStart;

  if (targetStream < playlistStart) {
    // Before the audio this stream holds. That is either an earlier part of the
    // origin chapter (the listener resumed part-way) or the tail of the chapter
    // before it.
    const originJobSeconds =
      (first?.audioStartSeconds ?? 0) + (targetStream - playlistStart);
    if (first && originJobSeconds >= 0) {
      reopenAt(first.jobId, { positionSeconds: originJobSeconds });
      return;
    }
    const previousId = first?.previousJobId ?? null;
    if (previousId && first) {
      reopenAt(previousId, {
        fromEndSeconds: Math.max(1, -originJobSeconds),
      });
      return;
    }
    if (first) reopenAt(first.jobId, { positionSeconds: 0 });
    return;
  }

  if (targetStream > playlistEnd) {
    const nextId = current.nextJobId;
    if (nextId) {
      reopenAt(nextId, { positionSeconds: 0 });
      return;
    }
    const endSeconds = Math.max(0, playlistEnd - 0.05);
    const chapter =
      chapterAtStreamSeconds(state.chapters, endSeconds) ?? current;
    if (chapter.jobId !== state.job?.id) state.setCurrentChapter(chapter.jobId);
    state.requestSeek(
      jobSecondsForStreamSeconds(chapter, endSeconds),
      endSeconds,
    );
    return;
  }

  const chapter = chapterAtStreamSeconds(state.chapters, targetStream);
  if (!chapter) return;
  const chapterJobSeconds = jobSecondsForStreamSeconds(chapter, targetStream);
  if (!playerIsSecondsLoaded(targetStream)) {
    reopenAt(chapter.jobId, { positionSeconds: chapterJobSeconds });
    return;
  }
  if (chapter.jobId !== state.job?.id) state.setCurrentChapter(chapter.jobId);
  state.requestSeek(chapterJobSeconds, targetStream);
  activateIfPlaying();
}
