import { useMemo } from "react";
import { useShallow } from "zustand/shallow";

import {
  deriveActiveChunkProgress,
  derivePlaybackModel,
  deriveTimelineSlots,
} from "../features/reader/reader-model";
import type { PlayerState } from "../lib/media-source";
import type { Chunk } from "../types/api";
import type { TimelineSlotData } from "../types/timeline";
import { usePlayerStore } from "./player-store";

/**
 * Everything a player surface needs to describe **the chapter that is playing**.
 *
 * This is the single view model behind the playbar, the phone dock and the
 * mini-player. They are player surfaces, not reader surfaces: the chapter they
 * show and control is the open one in `usePlayerStore`, whatever document the
 * route happens to display. Showing the viewed document here instead is what
 * made the bar lie whenever the listener browsed a different chapter.
 */
export interface NowPlaying {
  jobId: string | null;
  title: string | null;
  isTerminal: boolean;
  nextJobId: string | null;
  /** Active (one take per index) chunks of the open chapter. */
  chunks: Chunk[];
  slots: TimelineSlotData[];
  /** Playhead in job-timeline seconds (the pending seek target wins). */
  playheadSeconds: number;
  /** End of the audio that can actually play, in job-timeline seconds. */
  renderedSeconds: number;
  /** The same value in stream coordinates (resets at the anchor). */
  streamRenderedSeconds: number;
  /**
   * The timeline surfaces (overview + conveyor) lay their slots out from the
   * *chapter's* first chunk, so they need chapter-relative times; the clock and
   * the media session keep job-timeline seconds.
   */
  timelineSeconds: number;
  timelineRenderedSeconds: number;
  /** The chapter's full job length (the clock's total). */
  durationSeconds: number;
  /**
   * Job-timeline second where this chapter's loaded audio begins (a resume
   * point). Subtracting it from `timelineSeconds` gives a position inside the
   * contiguous run; the timeline itself is always job-anchored.
   */
  chapterAudioStartSeconds: number;
  isPlaying: boolean;
  playIntent: boolean;
  isWaitingForData: boolean;
  isLoadingAudio: boolean;
  isAutoplayBlocked: boolean;
  isStreamPrimed: boolean;
  hasEnded: boolean;
  playbackRate: number;
  playerState: PlayerState;
  writtenChunks: number;
}

// Chunk *states* only move when the playhead crosses a boundary; the per-chunk
// fill changes every tick. Key the slot derivation on the former so a playback
// tick does not re-derive the whole timeline (see the reader's original note).
function chunkStateSignature(
  activeIndex: number | null,
  played: number,
): string {
  return `${activeIndex ?? "none"}:${played}`;
}

function versionsOf(chunks: Chunk[]): Map<number, number> {
  const versions = new Map<number, number>();
  for (const chunk of chunks) versions.set(chunk.index, chunk.version);
  return versions;
}

export function useNowPlaying(): NowPlaying {
  const state = usePlayerStore(
    useShallow((s) => ({
      jobId: s.job?.id ?? null,
      title: s.job?.title ?? null,
      isTerminal: s.job?.isTerminal ?? false,
      nextJobId: s.job?.nextJobId ?? null,
      chunks: s.chunks,
      manifest: s.manifest,
      anchorIndex: s.anchorIndex,
      anchorOffsetSeconds: s.anchorOffsetSeconds,
      currentTimeSeconds: s.currentTimeSeconds,
      renderedDurationSeconds: s.renderedDurationSeconds,
      pendingSeekJobSeconds: s.pendingSeekJobSeconds,
      durationSeconds: s.durationSeconds,
      chapterAudioStartSeconds: s.chapterAudioStartSeconds,
      isActuallyPlaying: s.isActuallyPlaying,
      playIntent: s.playIntent,
      isWaitingForData: s.isWaitingForData,
      isLoadingAudio: s.isLoadingAudio,
      isAutoplayBlocked: s.isAutoplayBlocked,
      isStreamPrimed: s.isStreamPrimed,
      hasEnded: s.hasEnded,
      playbackRate: s.playbackRate,
      playerState: s.playerState,
    })),
  );

  const model = useMemo(
    () =>
      derivePlaybackModel(
        state.chunks,
        state.chunks,
        versionsOf(state.chunks),
        state.anchorIndex,
      ),
    [state.anchorIndex, state.chunks],
  );

  /**
   * The playhead in job-timeline seconds — the coordinate every surface shows.
   *
   * The stream resets to 0 at the playback anchor, so this adds the anchor's job
   * offset back. The timeline is job-anchored even when only the tail of the
   * chapter is loaded, which is what keeps a jump to the last chunk from reading
   * as 0:00.
   */
  const jobSeconds = state.currentTimeSeconds + state.anchorOffsetSeconds;

  /**
   * Position inside the contiguous run, which begins at the chapter's audio
   * start. `contiguousReadyChunks` accumulates from that chunk, so feeding it
   * job seconds would walk past the end of the run.
   */
  const progressSeconds = Math.max(
    0,
    jobSeconds - state.chapterAudioStartSeconds,
  );

  const progress = useMemo(
    () =>
      deriveActiveChunkProgress(model.contiguousReadyChunks, progressSeconds),
    [progressSeconds, model.contiguousReadyChunks],
  );

  const signature = chunkStateSignature(
    progress.activeChunkIndex,
    progress.playedIndexes.size,
  );

  // The signature captures everything `deriveTimelineSlots` reads from the
  // progress (active index + played count), so a playback tick does not
  // re-derive the timeline.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above.
  const slots = useMemo(
    () => deriveTimelineSlots(state.chunks, model, progress, state.anchorIndex),
    [model, signature, state.anchorIndex, state.chunks],
  );

  const writtenChunks = useMemo(
    () => state.chunks.filter((chunk) => chunk.status === "written").length,
    [state.chunks],
  );

  const playheadSeconds = state.pendingSeekJobSeconds ?? jobSeconds;
  // End of the audio reachable in *job* time: the chapter's stream contribution
  // begins at its audio start, and the element's buffered end is relative to the
  // whole stream.
  const renderedSeconds = Math.max(
    0,
    Math.min(
      state.durationSeconds,
      state.anchorOffsetSeconds + state.renderedDurationSeconds,
    ),
  );

  return {
    jobId: state.jobId,
    title: state.title,
    isTerminal: state.isTerminal,
    nextJobId: state.nextJobId,
    chunks: state.chunks,
    slots,
    playheadSeconds,
    renderedSeconds,
    streamRenderedSeconds: state.renderedDurationSeconds,
    durationSeconds: state.durationSeconds,
    chapterAudioStartSeconds: state.chapterAudioStartSeconds,
    // The bars lay their slots out in job coordinates, so the playhead is the
    // job position — including a pending seek's target.
    timelineSeconds: playheadSeconds,
    timelineRenderedSeconds: renderedSeconds,
    isPlaying: state.isActuallyPlaying,
    playIntent: state.playIntent,
    isWaitingForData: state.isWaitingForData,
    isLoadingAudio: state.isLoadingAudio,
    isAutoplayBlocked: state.isAutoplayBlocked,
    isStreamPrimed: state.isStreamPrimed,
    hasEnded: state.hasEnded,
    playbackRate: state.playbackRate,
    playerState: state.playerState,
    writtenChunks,
  };
}
