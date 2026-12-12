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
    job: null,
    manifest: null,
    chunks: [],
    anchorIndex: 0,
    anchorOffsetSeconds: 0,
    durationSeconds: 0,
    streamRestartKey: 0,
    pendingSeekJobSeconds: null,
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
    job: null,
    manifest: null,
    chunks: [],
    anchorIndex: 0,
    anchorOffsetSeconds: 0,
    durationSeconds: 0,
    streamRestartKey: 0,
    pendingSeekJobSeconds: null,
    playIntent: false,
    lastSyncError: null,
  });
}

export function getPlayerControls(): PlayerControls | null {
  return controls;
}

interface PlayerStore extends PlayerOutputs {
  job: PlayerJob | null;
  manifest: JobManifest | null;
  /** Active (one take per index) chunks of the open job, for the timeline. */
  chunks: Chunk[];
  anchorIndex: number;
  /** Job-timeline seconds at the start of the anchor chunk. */
  anchorOffsetSeconds: number;
  streamRestartKey: number;
  /** Seek target in job-timeline seconds, cleared when the player applies it. */
  pendingSeekJobSeconds: number | null;
  playIntent: boolean;
  lastSyncError: string | null;

  openJob(job: PlayerJob): void;
  /** Total known duration of the job timeline, for the mini-player's bar. */
  durationSeconds: number;
  /**
   * The chapter's audio and its chunks. Written by the loader that opens the
   * job and by the reader while it is the open document (the scheduler appends
   * chunks, and a job completes, while you listen). The anchor is deliberately
   * *not* part of it: `setAnchorIndex` is the only writer of the anchor and its
   * offset, so they cannot drift apart.
   */
  setStream(stream: {
    manifest: JobManifest | null;
    chunks: Chunk[];
    durationSeconds: number;
  }): void;
  /**
   * Move the stream's start. The offset is the new anchor chunk's job-timeline
   * start and must be written with it: the player maps a pending seek through
   * `jobSeconds - anchorOffsetSeconds`, so an index without its offset seeks to
   * the wrong place and the playbar counts the offset twice.
   */
  setAnchorIndex(index: number, offsetSeconds: number): void;
  restartStream(): void;
  requestSeek(jobSeconds: number | null): void;
  seekApplied(): void;
  setPlayIntent(intent: boolean): void;
  setPlaybackRate(rate: number): void;
  syncOutputs(outputs: Partial<PlayerOutputs>): void;
  setLastSyncError(error: string | null): void;
}

export const usePlayerStore = create<PlayerStore>((set) => ({
  ...IDLE_OUTPUTS,
  job: null,
  manifest: null,
  chunks: [],
  anchorIndex: 0,
  anchorOffsetSeconds: 0,
  durationSeconds: 0,
  streamRestartKey: 0,
  pendingSeekJobSeconds: null,
  playIntent: false,
  lastSyncError: null,

  openJob: (job) =>
    set((state) => {
      if (state.job?.id === job.id) {
        // Same job (a reader remount): keep the stream and the playhead, only
        // refresh metadata like terminal status and folder neighbours.
        return { job };
      }
      // Opening the *first* job keeps any intent the user has already
      // expressed (a click can land before the load effect flushes). Switching
      // from one job to another deliberately starts paused.
      const keepIntent = state.job === null ? state.playIntent : false;
      return {
        job,
        ...IDLE_OUTPUTS,
        manifest: null,
        chunks: [],
        anchorIndex: 0,
        anchorOffsetSeconds: 0,
        durationSeconds: 0,
        streamRestartKey: 0,
        pendingSeekJobSeconds: null,
        playIntent: keepIntent,
        lastSyncError: null,
      };
    }),

  setStream: ({ manifest, chunks, durationSeconds }) =>
    set((state) => {
      if (
        state.manifest === manifest &&
        state.chunks === chunks &&
        state.durationSeconds === durationSeconds
      ) {
        return state;
      }
      return { manifest, chunks, durationSeconds };
    }),

  setAnchorIndex: (anchorIndex, anchorOffsetSeconds) =>
    set((state) =>
      state.anchorIndex === anchorIndex &&
      state.anchorOffsetSeconds === anchorOffsetSeconds
        ? state
        : { anchorIndex, anchorOffsetSeconds },
    ),

  restartStream: () =>
    set((state) => ({ streamRestartKey: state.streamRestartKey + 1 })),

  requestSeek: (jobSeconds) => set({ pendingSeekJobSeconds: jobSeconds }),

  seekApplied: () =>
    set((state) =>
      state.pendingSeekJobSeconds === null
        ? state
        : { pendingSeekJobSeconds: null },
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
