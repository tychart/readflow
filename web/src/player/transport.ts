import { chunkStartSeconds } from "../features/reader/reader-model";
import { api } from "../lib/api";
import {
  playerIsSecondsBehindRetainedAudio,
  playerPause,
  playerRequestGesture,
  usePlayerStore,
} from "./player-store";
import {
  chapterAtStreamSeconds,
  chapterByJobId,
  jobSecondsForStreamSeconds,
  streamSecondsForJobSeconds,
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

/**
 * Seek inside the open chapter by job-timeline seconds.
 *
 * The stream is one continuous timeline across chapters, so this maps the
 * chapter position onto stream seconds, moves the chapter cursor if the target
 * lands in another appended chapter, and only reopens the stream when the
 * audio has been evicted (a user action, never a chapter boundary).
 */
export function seekToJobSeconds(jobSeconds: number): void {
  const state = usePlayerStore.getState();
  const current = currentChapter();
  if (!current) return;

  // A chapter's timeline is its own: clamp into the audio this chapter
  // contributes to the stream.
  const target = Math.max(
    current.audioStartSeconds,
    Math.min(jobSeconds, current.audioStartSeconds + current.durationSeconds),
  );
  const streamSeconds = streamSecondsForJobSeconds(current, target);
  const chapter =
    chapterAtStreamSeconds(state.chapters, streamSeconds) ?? current;

  if (chapter.jobId !== state.job?.id) state.setCurrentChapter(chapter.jobId);
  state.requestSeek(
    jobSecondsForStreamSeconds(chapter, streamSeconds),
    streamSeconds,
  );
  // Same stream, audio evicted behind the retained window: reopen it.
  if (playerIsSecondsBehindRetainedAudio(streamSeconds)) {
    state.restartStream();
  }
  activateIfPlaying();
}

/** Seek to a chunk's start inside the open chapter. */
export function seekToChunk(chunkIndex: number): void {
  const { chunks } = usePlayerStore.getState();
  seekToJobSeconds(chunkStartSeconds(chunks, chunkIndex));
}

function currentChapter() {
  const state = usePlayerStore.getState();
  return (
    chapterByJobId(state.chapters, state.job?.id ?? null) ?? state.chapters[0]
  );
}

/**
 * Relative seek for the ±10s buttons, the arrow keys, J/L, the mini-player and
 * the lock screen.
 *
 * Clamped to the chapter the listener is in: jumping into the next chapter is
 * what continuous playback (or the next-chapter control) is for, and a skip
 * that silently crosses a boundary is exactly the kind of surprise this whole
 * stream model exists to remove.
 */
export function skipPlaybackBy(deltaSeconds: number): void {
  const state = usePlayerStore.getState();
  const current = currentChapter();
  if (!current) return;

  const targetStream = Math.max(
    current.streamStartSeconds,
    Math.min(
      state.currentTimeSeconds + deltaSeconds,
      current.streamStartSeconds + current.durationSeconds,
    ),
  );
  // Deliberately stays in *this* chapter, including at its very end, so a skip
  // never moves the chapter cursor (the next chapter starts there, but that is
  // continuous playback's job, not a button's).
  state.requestSeek(
    jobSecondsForStreamSeconds(current, targetStream),
    targetStream,
  );
  if (playerIsSecondsBehindRetainedAudio(targetStream)) state.restartStream();
  activateIfPlaying();
}
