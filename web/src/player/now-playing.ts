import { useMemo } from "react";
import { useShallow } from "zustand/shallow";

import {
  deriveActiveChunkProgress,
  derivePlaybackModel,
  deriveTimelineSlots,
} from "../features/reader/reader-model";
import type { PlayerState } from "../lib/media-source";
import type { Chunk, JobManifest } from "../types/api";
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
  /** First job-timeline second this chapter contributes. */
  chapterStartSeconds: number;
  /** End of the current chapter in its own timeline. */
  chapterEndSeconds: number;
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
      chapterStartSeconds: s.chapterStartSeconds,
      chapterEndSeconds: s.chapterEndSeconds,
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
   * The chapter's own clock: stream seconds rebased to its first chunk.
   *
   * The slot list is built from that chapter's chunks, which accumulate from
   * zero, so every derivation that walks them must use this — not the raw
   * stream time, which only coincides in the first chapter of a session.
   */
  const chapterSeconds = Math.max(
    0,
    state.currentTimeSeconds +
      state.anchorOffsetSeconds -
      state.chapterStartSeconds,
  );

  const progress = useMemo(
    () =>
      deriveActiveChunkProgress(model.contiguousReadyChunks, chapterSeconds),
    [chapterSeconds, model.contiguousReadyChunks],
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

  return {
    jobId: state.jobId,
    title: state.title,
    isTerminal: state.isTerminal,
    nextJobId: state.nextJobId,
    chunks: state.chunks,
    slots,
    playheadSeconds:
      state.pendingSeekJobSeconds ??
      state.currentTimeSeconds + state.anchorOffsetSeconds,
    // Clamp the timeline's playable range to *this chapter*. The stream can
    // hold several chapters, and a range that spans them all while the strip
    // draws one chapter leaves the playhead in a blank part of the strip.
    renderedSeconds: Math.min(
      state.chapterEndSeconds,
      state.anchorOffsetSeconds + state.renderedDurationSeconds,
    ),
    streamRenderedSeconds: state.renderedDurationSeconds,
    durationSeconds: state.durationSeconds,
    chapterStartSeconds: state.chapterStartSeconds,
    chapterEndSeconds: state.chapterEndSeconds,
    timelineSeconds:
      state.pendingSeekJobSeconds === null
        ? chapterSeconds
        : Math.max(0, state.pendingSeekJobSeconds - state.chapterStartSeconds),
    timelineRenderedSeconds: Math.max(
      0,
      Math.min(
        state.chapterEndSeconds,
        state.anchorOffsetSeconds + state.renderedDurationSeconds,
      ) - state.chapterStartSeconds,
    ),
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

/** The chunks of the open chapter, for a surface that fetches their peaks. */
export function useNowPlayingChunks(): Chunk[] {
  return usePlayerStore((state) => state.chunks);
}

/** The init/manifest of the open chapter (unused slots stay referentially stable). */
export function useNowPlayingManifest(): JobManifest | null {
  return usePlayerStore((state) => state.manifest);
}
