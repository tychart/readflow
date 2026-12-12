import {
  chunkIndexAtSeconds,
  chunkStartSeconds,
  skipTargetSeconds,
} from "../features/reader/reader-model";
import { api } from "../lib/api";
import {
  playerIsSecondsBehindRetainedAudio,
  playerIsSecondsLoaded,
  playerPause,
  playerRequestGesture,
  playerSeekToSeconds,
  playerSeekWithinBuffered,
  usePlayerStore,
} from "./player-store";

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

/**
 * Seek inside the open chapter by job-timeline seconds.
 *
 * The stream begins at the playback anchor, so a target in an earlier chunk (or
 * behind the retained window, or before the stream is primed) cannot be reached
 * in-stream: the anchor moves and the stream reopens there. The anchor and its
 * offset are always written together.
 */
export function seekToJobSeconds(jobSeconds: number): void {
  const state = usePlayerStore.getState();
  const { chunks } = state;
  if (chunks.length === 0) return;

  const target = Math.max(0, jobSeconds);
  const nextAnchor = chunkIndexAtSeconds(chunks, target);
  const nextOffset = chunkStartSeconds(chunks, nextAnchor);
  const streamTarget = Math.max(0, target - nextOffset);

  const sameAnchor = nextAnchor === state.anchorIndex;
  state.setAnchorIndex(nextAnchor, nextOffset);
  state.requestSeek(target);
  // Same anchor with audio that is not loaded: reopening is the only way there
  // (MSE in sequence mode cannot seek back into evicted audio).
  if (sameAnchor && !playerIsSecondsLoaded(streamTarget)) {
    state.restartStream();
  }
  activateIfPlaying();
}

/** Seek to a chunk's start inside the open chapter. */
export function seekToChunk(chunkIndex: number): void {
  const { chunks } = usePlayerStore.getState();
  seekToJobSeconds(chunkStartSeconds(chunks, chunkIndex));
}

/**
 * Relative seek for the ±10s buttons, the arrow keys, J/L, the mini-player and
 * the lock screen.
 *
 * `skipTargetSeconds` clamps the forward side to the rendered audio (landing on
 * the last playable position lets the player show its waiting state instead of
 * seeking into silence) and reports a **negative** stream target when the
 * position is before the anchor, which means "audio in an earlier chunk".
 */
export function skipPlaybackBy(deltaSeconds: number): void {
  const state = usePlayerStore.getState();
  if (state.renderedDurationSeconds <= 0) return;
  const targetStreamSeconds = skipTargetSeconds(
    state.currentTimeSeconds,
    deltaSeconds,
    state.renderedDurationSeconds,
  );

  const reachableInStream =
    targetStreamSeconds >= 0 &&
    state.isStreamPrimed &&
    !playerIsSecondsBehindRetainedAudio(targetStreamSeconds);
  if (!reachableInStream) {
    seekToJobSeconds(
      Math.max(0, targetStreamSeconds + state.anchorOffsetSeconds),
    );
    return;
  }
  if (playerSeekWithinBuffered(targetStreamSeconds) !== null) {
    activateIfPlaying();
    return;
  }
  // Ahead of the buffered end: clamp into what is loaded and let the appending
  // window catch up.
  playerSeekToSeconds(targetStreamSeconds);
  activateIfPlaying();
}
