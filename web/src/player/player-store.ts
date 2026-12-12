/**
 * App-level player state.
 *
 * The player lives above the router so listening survives navigation (browsing
 * the library should not stop a book). ReaderPage owns the *document*; this
 * store owns the media stream, playback intent and the derived player state.
 *
 * Inputs (job/stream/anchor/seek/playIntent) are written by the reader.
 * Outputs are mirrored from `useMediaSourcePlayer` by `PlayerProvider`.
 */

import { create } from "zustand";

import type { PlayerState } from "../lib/media-source";
import type { Chunk, JobManifest } from "../types/api";
import {
  buildPlaylistManifest,
  chainChapters,
  chapterByJobId,
  type PlaylistChapter,
} from "./playlist";

export interface PlayerJob {
  id: string;
  title: string | null;
  /** Terminal jobs play local audio only; no scheduler activation. */
  isTerminal: boolean;
  audioEpoch: number;
  folderId: string | null;
  nextJobId: string | null;
  previousJobId: string | null;
}

export interface AudioDiagnostics {
  paused: boolean;
  readyState: number;
  networkState: number;
  playbackRate: number;
}

export interface PlayerOutputs {
  currentTimeSeconds: number;
  renderedDurationSeconds: number;
  bufferedUntilSeconds: number;
  isActuallyPlaying: boolean;
  isWaitingForData: boolean;
  isLoadingAudio: boolean;
  /**
   * The media element reached the end of a terminal job. This is the single
   * signal auto-advance keys off, so every way playback can end (browser
   * `ended`, or the hook reconciling a frozen playhead at the end of an MSE
   * stream) is handled by one rule instead of three handlers.
   */
  hasEnded: boolean;
  isStreamPrimed: boolean;
  isReady: boolean;
  isAutoplayBlocked: boolean;
  playerState: PlayerState;
  playbackRate: number;
  lastPlayerError: string | null;
  appendedChunksCount: number;
  diagnostics: AudioDiagnostics;
}

const IDLE_DIAGNOSTICS: AudioDiagnostics = {
  paused: true,
  readyState: 0,
  networkState: 0,
  playbackRate: 1,
};

const IDLE_OUTPUTS: PlayerOutputs = {
  currentTimeSeconds: 0,
  renderedDurationSeconds: 0,
  bufferedUntilSeconds: 0,
  isActuallyPlaying: false,
  isWaitingForData: false,
  isLoadingAudio: false,
  hasEnded: false,
  isStreamPrimed: false,
  isReady: false,
  isAutoplayBlocked: false,
  playerState: "idle",
  playbackRate: 1,
  lastPlayerError: null,
  appendedChunksCount: 0,
  diagnostics: IDLE_DIAGNOSTICS,
};

/** Imperative player commands, registered by the provider that owns the hook. */
export interface PlayerControls {
  seekToSeconds(seconds: number): void;
  seekWithinBuffered(seconds: number): number | null;
  isSecondsLoaded(seconds: number): boolean;
  isSecondsBehindRetainedAudio(seconds: number): boolean;
  setPlaybackRate(rate: number): void;
  pausePlayback(): void;
  requestUserGesturePlay(): Promise<unknown>;
}

let controls: PlayerControls | null = null;
/**
 * SPA navigation for auto-advance. Registered by the app shell so the player
 * does not depend on a router (and can be mounted in component tests without
 * one).
 */
let navigateTo: ((path: string) => void) | null = null;

export function registerPlayerNavigate(
  navigate: ((path: string) => void) | null,
): void {
  navigateTo = navigate;
}

export function playerNavigate(path: string): void {
  navigateTo?.(path);
}

export function registerPlayerControls(next: PlayerControls | null): void {
  controls = next;
}

/**
 * Which job the reader is currently showing.
 *
 * The player itself never needs this — it owns its own job — but auto-advance
 * does: the route follows the audio only when the reader was showing the
 * chapter that just finished. A listener browsing another chapter while a book
 * plays must not be yanked somewhere else when the book advances.
 */
let viewedJobId: string | null = null;

export function setViewedJobId(jobId: string | null): void {
  viewedJobId = jobId;
}

export function getViewedJobId(): string | null {
  return viewedJobId;
}

/**
 * Guards "load this job into the player" against the player it was started
 * for going away. A load can await the job and its manifest for a while, and a
 * logout (or a newer load) in that window must win: without this, a slow
 * response resurrected the previous chapter, and in tests it leaked into the
 * next one.
 */
let loadEpoch = 0;

/** Start a load; anything older than the newest load is stale. */
export function beginPlayerLoad(): number {
  loadEpoch += 1;
  return loadEpoch;
}

export function isPlayerLoadCurrent(epoch: number): boolean {
  return epoch === loadEpoch;
}

/** Invalidate loads that are still in flight (logout, store reset). */
export function cancelPlayerLoads(): void {
  loadEpoch += 1;
}

/**
 * Drop the open document without unregistering the provider's controls.
 *
 * Used on logout and on a 401: the next playback flush would be rejected, and a
 * signed-out tab must not keep a book loaded. Unlike `resetPlayerStore` this
 * keeps the imperative controls registered, because the provider is still
 * mounted.
 */
export function closePlayer(): void {
  cancelPlayerLoads();
  controls?.pausePlayback();
  usePlayerStore.setState({
    ...IDLE_OUTPUTS,
    ...EMPTY_PLAYLIST,
    streamRestartKey: 0,
    playIntent: false,
    lastSyncError: null,
  });
}

/** Test/reset hook: put the store back to its idle state. */
export function resetPlayerStore(): void {
  cancelPlayerLoads();
  controls = null;
  usePlayerStore.setState({
    ...IDLE_OUTPUTS,
    ...EMPTY_PLAYLIST,
    streamRestartKey: 0,
    playIntent: false,
    lastSyncError: null,
  });
}

export function getPlayerControls(): PlayerControls | null {
  return controls;
}

export interface StreamSource {
  /** The stream's init segment: every chapter in a folder shares one codec. */
  initSegmentUrl: string | null;
  mimeType: string;
  /** Part of the media hook's stream key, together with the origin chapter. */
  audioEpoch: number;
}

interface PlayerStore extends PlayerOutputs {
  /**
   * The media stream: chapters appended back to back, in play order. A chapter
   * boundary is a cursor moving across it, never a new playback session — see
   * `playlist.ts`.
   */
  chapters: PlaylistChapter[];
  streamSource: StreamSource | null;
  /** The chapter the playhead is inside: what every surface calls "now playing". */
  job: PlayerJob | null;
  /** The flat stream manifest handed to the media hook. */
  manifest: JobManifest | null;
  /** The current chapter's chunks (timeline, waveforms). */
  chunks: Chunk[];
  /** Total length of the current chapter's *job* (a resume starts mid-chapter). */
  durationSeconds: number;
  /** First job-timeline second this chapter contributes (the resume point). */
  chapterStartSeconds: number;
  /**
   * End of the current chapter in its own timeline (`audioStart + duration`).
   * The stream may hold several chapters, so the timeline surfaces must clamp
   * their playable range to this — otherwise the strip covers the whole playlist
   * while only one chapter is drawn.
   */
  chapterEndSeconds: number;
  /** `streamSeconds + anchorOffsetSeconds` is the current chapter's job time. */
  anchorOffsetSeconds: number;
  /** The current chapter's first chunk index (the reader's playback model). */
  anchorIndex: number;
  streamRestartKey: number;
  /** Seek target: stream seconds for the player, chapter seconds for the UI. */
  pendingSeekStreamSeconds: number | null;
  pendingSeekJobSeconds: number | null;
  playIntent: boolean;
  lastSyncError: string | null;

  /** Replace the whole stream (open a chapter, or rebuild after a seek). */
  setPlaylist(input: {
    chapters: PlaylistChapter[];
    source: StreamSource;
    currentJobId?: string;
    playIntent?: boolean;
  }): void;
  /** Continue the stream with the next chapter (no gap, no new session). */
  appendChapter(chapter: PlaylistChapter): void;
  /** Refresh one chapter's metadata/chunks (a job completes while you listen). */
  syncChapter(chapter: PlaylistChapter): void;
  /** The playhead crossed into another chapter. */
  setCurrentChapter(jobId: string): void;
  restartStream(): void;
  requestSeek(jobSeconds: number, streamSeconds: number): void;
  seekApplied(): void;
  setPlayIntent(intent: boolean): void;
  setPlaybackRate(rate: number): void;
  syncOutputs(outputs: Partial<PlayerOutputs>): void;
  setLastSyncError(error: string | null): void;
}

/** The derived "current chapter" view, from the playlist and the cursor. */
function describeChapter(
  chapters: PlaylistChapter[],
  currentJobId: string | null,
) {
  const chapter =
    chapterByJobId(chapters, currentJobId) ??
    chapters.find((entry) => entry.chunks.length > 0) ??
    null;
  return {
    job: chapter
      ? {
          id: chapter.jobId,
          title: chapter.title,
          isTerminal: chapter.isTerminal,
          audioEpoch: chapter.audioEpoch,
          folderId: chapter.folderId,
          nextJobId: chapter.nextJobId,
          previousJobId: chapter.previousJobId,
        }
      : null,
    chunks: chapter?.chunks ?? [],
    durationSeconds: chapter?.jobDurationSeconds ?? 0,
    chapterStartSeconds: chapter?.audioStartSeconds ?? 0,
    chapterEndSeconds: chapter
      ? chapter.audioStartSeconds + chapter.durationSeconds
      : 0,
    // Stream seconds are element time; job seconds are the chapter's timeline.
    anchorOffsetSeconds: chapter
      ? chapter.audioStartSeconds - chapter.streamStartSeconds
      : 0,
    anchorIndex: chapter?.chunks[0]?.index ?? 0,
  };
}

function buildStreamManifest(
  chapters: PlaylistChapter[],
  source: StreamSource | null,
) {
  return buildPlaylistManifest(
    chapters,
    source?.initSegmentUrl ?? null,
    source?.audioEpoch ?? 0,
  );
}

const EMPTY_PLAYLIST = {
  chapters: [] as PlaylistChapter[],
  streamSource: null,
  job: null,
  manifest: null,
  chunks: [] as Chunk[],
  durationSeconds: 0,
  chapterStartSeconds: 0,
  chapterEndSeconds: 0,
  anchorOffsetSeconds: 0,
  anchorIndex: 0,
  pendingSeekStreamSeconds: null,
  pendingSeekJobSeconds: null,
};

export const usePlayerStore = create<PlayerStore>((set) => ({
  ...IDLE_OUTPUTS,
  ...EMPTY_PLAYLIST,
  streamRestartKey: 0,
  playIntent: false,
  lastSyncError: null,

  setPlaylist: ({ chapters, source, currentJobId, playIntent }) =>
    set((state) => {
      const chained = chainChapters(chapters);
      // Opening the *first* chapter keeps intent the listener already
      // expressed (a click can land before the load effect flushes); replacing
      // a playing stream starts paused unless the caller asks otherwise.
      const keepIntent = state.job === null ? state.playIntent : false;
      return {
        ...IDLE_OUTPUTS,
        ...describeChapter(chained, currentJobId ?? chained[0]?.jobId ?? null),
        manifest: buildStreamManifest(chained, source),
        chapters: chained,
        streamSource: source,
        // Every replacement is a new stream origin, even when the playlist
        // happens to be identical (reopening a chapter at an earlier position),
        // so the media hook must rebuild rather than keep the old buffer.
        streamRestartKey: state.streamRestartKey + 1,
        pendingSeekStreamSeconds: null,
        pendingSeekJobSeconds: null,
        playIntent: playIntent ?? keepIntent,
        lastSyncError: null,
      };
    }),

  appendChapter: (chapter) =>
    set((state) => {
      const next = chainChapters([...state.chapters, chapter]);
      // The playhead keeps its chapter: appending must not disturb the stream.
      return {
        chapters: next,
        manifest: buildStreamManifest(next, state.streamSource),
      };
    }),

  syncChapter: (chapter) =>
    set((state) => {
      const index = state.chapters.findIndex(
        (entry) => entry.jobId === chapter.jobId,
      );
      if (index === -1) return state;
      const chapters = [...state.chapters];
      chapters[index] = chapter;
      const chained = chainChapters(chapters);
      return {
        chapters: chained,
        ...describeChapter(chained, state.job?.id ?? null),
        manifest: buildStreamManifest(chained, state.streamSource),
      };
    }),

  setCurrentChapter: (jobId) =>
    set((state) => {
      if (state.job?.id === jobId) return state;
      // The stream is untouched: only the view moves.
      return describeChapter(state.chapters, jobId);
    }),

  restartStream: () =>
    set((state) => ({ streamRestartKey: state.streamRestartKey + 1 })),

  requestSeek: (jobSeconds, streamSeconds) =>
    set({
      pendingSeekJobSeconds: jobSeconds,
      pendingSeekStreamSeconds: streamSeconds,
    }),

  seekApplied: () =>
    set((state) =>
      state.pendingSeekStreamSeconds === null &&
      state.pendingSeekJobSeconds === null
        ? state
        : { pendingSeekStreamSeconds: null, pendingSeekJobSeconds: null },
    ),

  setPlayIntent: (playIntent) =>
    set((state) => (state.playIntent === playIntent ? state : { playIntent })),

  setPlaybackRate: (rate) => {
    controls?.setPlaybackRate(rate);
    set({ playbackRate: rate });
  },

  syncOutputs: (outputs) =>
    set((state) => {
      const next: Partial<PlayerOutputs> = {};
      let changed = false;
      for (const key of Object.keys(outputs) as (keyof PlayerOutputs)[]) {
        const value = outputs[key];
        if (value !== undefined && state[key] !== value) {
          (next as Record<string, unknown>)[key] = value;
          changed = true;
        }
      }
      return changed ? next : state;
    }),

  setLastSyncError: (lastSyncError) =>
    set((state) =>
      state.lastSyncError === lastSyncError ? state : { lastSyncError },
    ),
}));

/* ── Imperative helpers ────────────────────────────────────
 * Reader/mini-player event handlers call these instead of holding a reference
 * to the hook's functions. They no-op until the provider has registered its
 * controls (e.g. in a component test that mounts only a consumer).
 */

export function playerSeekToSeconds(seconds: number): void {
  getPlayerControls()?.seekToSeconds(seconds);
}

export function playerSeekWithinBuffered(seconds: number): number | null {
  return getPlayerControls()?.seekWithinBuffered(seconds) ?? null;
}

export function playerIsSecondsLoaded(seconds: number): boolean {
  return getPlayerControls()?.isSecondsLoaded(seconds) ?? false;
}

export function playerIsSecondsBehindRetainedAudio(seconds: number): boolean {
  return getPlayerControls()?.isSecondsBehindRetainedAudio(seconds) ?? false;
}

export function playerPause(): void {
  getPlayerControls()?.pausePlayback();
}

export async function playerRequestGesture(): Promise<void> {
  await getPlayerControls()?.requestUserGesturePlay();
}
