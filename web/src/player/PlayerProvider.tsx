import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { ShadowAudio } from "../components/ShadowAudio";
import { useAppBootstrap } from "../hooks/useAppBootstrap";
import { useReaderSettings } from "../hooks/useReaderSettings";
import { api } from "../lib/api";
import { liveClient } from "../lib/live-client";
import { useMediaSourcePlayer } from "../lib/media-source";
import { useAppStore } from "../state/store";
import { collectHeardChunkIndexes } from "./heard";
import { loadJobIntoPlayer } from "./load";
import {
  clearNowPlaying,
  publishNowPlaying,
  registerNowPlayingCommands,
} from "./media-session";
import {
  getViewedJobId,
  playerNavigate,
  registerPlayerControls,
  usePlayerStore,
} from "./player-store";
import { chapterAtStreamSeconds, type PlaylistChapter } from "./playlist";
import {
  ensureStreamAhead,
  refreshChapterChunks,
  refreshLoadedChapters,
} from "./stream";
import { pausePlaybackIntent, resumePlayback } from "./transport";

const PLAYBACK_SYNC_INTERVAL_MS = 3_000;
/** How close to the end of the buffered stream counts as "finished". */
const GAP_BUFFERING_EPSILON_SECONDS = 0.5;
/**
 * Owns the single `<audio>` element and the media stream for the whole app.
 *
 * It lives above the router on purpose: navigating to the library (or to
 * admin) must not stop a book, and auto-advance in M5 swaps jobs without
 * tearing the element down. ReaderPage writes the stream/anchor inputs into the
 * player store; this component feeds them to `useMediaSourcePlayer` and mirrors
 * the hook's state back for every consumer (reader, mini-player).
 */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const job = usePlayerStore((state) => state.job);
  const chapters = usePlayerStore((state) => state.chapters);
  const durationSeconds = usePlayerStore((state) => state.durationSeconds);
  const manifest = usePlayerStore((state) => state.manifest);
  const anchorOffsetSeconds = usePlayerStore(
    (state) => state.anchorOffsetSeconds,
  );
  const streamRestartKey = usePlayerStore((state) => state.streamRestartKey);
  const pendingSeekStreamSeconds = usePlayerStore(
    (state) => state.pendingSeekStreamSeconds,
  );
  const playIntent = usePlayerStore((state) => state.playIntent);
  const readerSettings = useReaderSettings();
  const lastEvent = useAppStore((state) => state.lastEvent);
  const websocketStatus = useAppStore((state) => state.websocketStatus);
  useAppBootstrap(chapters.some((chapter) => !chapter.isTerminal));

  const lastChapter = chapters.at(-1) ?? null;
  /**
   * True when nothing more will ever be appended to the stream: continuous
   * play is off, or this is the last chapter of the folder and it is fully
   * rendered. That is the only "the book ended" state the media hook knows —
   * individual chapters are just a cursor moving across the stream.
   */
  const playlistComplete =
    !readerSettings.continuousPlay ||
    (!!lastChapter && lastChapter.isTerminal && !lastChapter.nextJobId);
  /**
   * What to do when the element pauses without our transport asking: adopt the
   * pause. A media key, the OS taking audio focus or a browser dropping the
   * session never reaches `pausePlaybackIntent`, so the intent has to follow
   * what actually happened — otherwise the playbar sits on “Starting…” with a
   * spinner and nothing is playing. Assigned below, once `syncPlayback` exists;
   * the hook only invokes it from media events.
   */
  const externalPauseRef = useRef<() => void>(() => {});

  const player = useMediaSourcePlayer({
    // The stream's identity is its *origin*, never the chapter under the
    // playhead: changing this at a boundary would rebuild the stream — the
    // exact thing this design exists to avoid.
    jobId: chapters[0]?.jobId ?? "",
    manifest,
    playbackAnchorIndex: 0,
    playIntent,
    // The hook's "terminal" means *the stream has nothing more coming*, which
    // is the playlist's end, not a chapter's.
    isTerminal: playlistComplete,
    pendingSeekSeconds: pendingSeekStreamSeconds,
    onSeekApplied: () => usePlayerStore.getState().seekApplied(),
    onExternalPause: () => externalPauseRef.current(),
    streamRestartKey,
  });

  const {
    audioRef,
    appendedChunksCount,
    bufferedUntilSeconds,
    currentTimeSeconds,
    diagnostics,
    hasEnded,
    isActuallyPlaying,
    isAutoplayBlocked,
    isLoadingAudio,
    isReady,
    isSecondsLoaded,
    isStreamPrimed,
    isWaitingForData,
    lastPlayerError,
    pausePlayback,
    playerState,
    playbackRate,
    renderedDurationSeconds,
    requestUserGesturePlay,
    seekToSeconds,
    setPlaybackRate,
  } = player;

  // Commands are imperative and must stay out of the render path: the reader
  // calls them from event handlers, not while rendering.
  useLayoutEffect(() => {
    registerPlayerControls({
      seekToSeconds,
      isSecondsLoaded,
      setPlaybackRate,
      pausePlayback,
      requestUserGesturePlay,
    });
    return () => registerPlayerControls(null);
  }, [
    isSecondsLoaded,
    pausePlayback,
    requestUserGesturePlay,
    seekToSeconds,
    setPlaybackRate,
  ]);

  // Mirror the hook into the store once per commit. Selectors keep subscribers
  // from re-rendering when their slice did not change.
  useLayoutEffect(() => {
    usePlayerStore.getState().syncOutputs({
      appendedChunksCount,
      bufferedUntilSeconds,
      currentTimeSeconds,
      diagnostics,
      hasEnded,
      isActuallyPlaying,
      isAutoplayBlocked,
      isLoadingAudio,
      isReady,
      isStreamPrimed,
      isWaitingForData,
      lastPlayerError,
      playerState,
      playbackRate,
      renderedDurationSeconds,
    });
  });

  // Event handlers run outside React's render cycle and must not close over a
  // stale tick. Assigning the latest values during render is safe here: the ref
  // is only read from DOM event handlers.
  const latestRef = useRef({
    renderedDurationSeconds,
    isJobTerminal: job?.isTerminal ?? false,
  });
  latestRef.current = {
    renderedDurationSeconds,
    isJobTerminal: job?.isTerminal ?? false,
  };

  const lastSyncAtRef = useRef(0);
  const lastHttpSyncAtRef = useRef(0);
  // Chunk indexes played past 90% since the last report. Additive on the
  // server, so a dropped report can never lose listening history.
  const pendingHeardRef = useRef<Set<number>>(new Set());

  // A chunk becomes heard only through real playback. The mirrored store lags
  // the element by a commit, so this is evaluated from the values that just
  // rendered (each playback tick), and never while a seek is pending.
  useEffect(() => {
    const state = usePlayerStore.getState();
    if (!state.manifest || !state.isActuallyPlaying) return;
    if (state.isWaitingForData || state.pendingSeekJobSeconds !== null) return;
    collectHeardChunkIndexes(
      state.manifest.chunks,
      state.currentTimeSeconds + state.anchorOffsetSeconds,
      pendingHeardRef.current,
    );
  }, [
    anchorOffsetSeconds,
    currentTimeSeconds,
    isActuallyPlaying,
    isWaitingForData,
    manifest,
  ]);

  const syncPlayback = useCallback(
    (force = false, playingOverride?: boolean) => {
      const state = usePlayerStore.getState();
      const current = state.job;
      if (!current) return;
      const now = Date.now();
      const heard = [...pendingHeardRef.current];
      const httpDue =
        force ||
        heard.length > 0 ||
        now - lastHttpSyncAtRef.current >= PLAYBACK_SYNC_INTERVAL_MS;
      if (!force && now - lastSyncAtRef.current < PLAYBACK_SYNC_INTERVAL_MS) {
        return;
      }
      lastSyncAtRef.current = now;
      const position =
        state.pendingSeekJobSeconds ??
        state.currentTimeSeconds + state.anchorOffsetSeconds;
      const isPlaying =
        playingOverride ??
        (state.playIntent &&
          (state.isActuallyPlaying || state.isWaitingForData));
      // The socket ping is a latency hint for the scheduler; it is meaningless
      // for a completed job (local-only). Listening progress still goes over
      // HTTP because it carries the heard chunks.
      if (!current.isTerminal) {
        liveClient.sendPlaybackSync(current.id, position, isPlaying);
      }
      if (!httpDue) return;
      lastHttpSyncAtRef.current = now;
      void api
        .updateProgress(current.id, position, isPlaying, heard)
        .then(() => {
          for (const index of heard) pendingHeardRef.current.delete(index);
          state.setLastSyncError(null);
        })
        .catch((syncError: unknown) => {
          state.setLastSyncError(
            syncError instanceof Error
              ? syncError.message
              : "Unable to sync playback position",
          );
        });
    },
    [],
  );

  externalPauseRef.current = () => {
    const state = usePlayerStore.getState();
    if (!state.playIntent) return;
    state.setPlayIntent(false);
    syncPlayback(true, false);
  };

  // A seek is a deliberate position change, so report it as soon as the player
  // applies it instead of waiting for the next interval.
  const previousPendingSeekRef = useRef(pendingSeekStreamSeconds);
  useEffect(() => {
    if (
      previousPendingSeekRef.current !== null &&
      pendingSeekStreamSeconds === null
    ) {
      syncPlayback(true);
    }
    previousPendingSeekRef.current = pendingSeekStreamSeconds;
  }, [pendingSeekStreamSeconds, syncPlayback]);

  // Persist progress when the tab goes away. Pausing/seek events already
  // flush; this covers a closed tab or a phone switching apps.
  useEffect(() => {
    const flush = () => syncPlayback(true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [syncPlayback]);

  // ── The stream continues; the *chapter cursor* moves ──────────────────────
  //
  // Crossing a chapter boundary used to stop the audio: a new MediaSource, a new
  // `play()`, and on a locked phone the OS accepted that session and then
  // starved it (the clock ran two minutes with nothing audible). The stream now
  // already contains the next chapter (appended ahead of the playhead), so the
  // only thing that happens at a boundary is this cursor move.
  //
  // Order matters: close out the chapter being left (its final position and its
  // heard marks) *before* the store names the next one, or those reports land on
  // the wrong chapter.
  useEffect(() => {
    if (chapters.length === 0) return;
    const chapter = chapterAtStreamSeconds(chapters, currentTimeSeconds);
    if (!chapter || chapter.jobId === job?.id) return;
    const previous: PlaylistChapter | undefined = job
      ? chapters.find((entry) => entry.jobId === job.id)
      : undefined;
    if (previous) syncPlayback(true, usePlayerStore.getState().playIntent);
    usePlayerStore.getState().setCurrentChapter(chapter.jobId);
    // The route follows the audio only when it was showing the chapter we just
    // left; a listener browsing elsewhere is never moved.
    if (previous && getViewedJobId() === previous.jobId) {
      playerNavigate(`/jobs/${chapter.jobId}`);
    }
  }, [chapters, currentTimeSeconds, job, syncPlayback]);

  // Keep the stream fed: append the next chapter (or the rest of a chapter the
  // scheduler is still writing) while the queued audio runs low. This is the
  // whole of "auto-advance" now — no end detection, no new playback session.
  useEffect(() => {
    if (chapters.length === 0) return;
    void ensureStreamAhead();
  }, [chapters, currentTimeSeconds, readerSettings.continuousPlay]);

  // Playback may live for hours without ReaderPage mounted. Keep its chapter
  // manifests current from the same lightweight events the reader receives;
  // media bytes still come from authenticated HTTP segment URLs.
  const processedEventRef = useRef<typeof lastEvent>(null);
  useEffect(() => {
    if (
      !lastEvent ||
      (lastEvent.type !== "chunk_ready" &&
        lastEvent.type !== "job_completed" &&
        lastEvent.type !== "job_updated")
    ) {
      return;
    }
    if (processedEventRef.current === lastEvent) return;
    processedEventRef.current = lastEvent;
    const eventJob = lastEvent.payload.job;
    // ReaderPage applies its richer event delta itself. The provider owns this
    // reconciliation only when playback continues away from that document.
    if (getViewedJobId() === eventJob.id) return;
    const chapter = chapters.find((item) => item.jobId === eventJob.id);
    if (!chapter) return;
    void Promise.resolve().then(() => {
      if (getViewedJobId() === eventJob.id) return;
      const current = usePlayerStore
        .getState()
        .chapters.find((item) => item.jobId === eventJob.id);
      if (current) void refreshChapterChunks(current).then(ensureStreamAhead);
    });
  }, [chapters, lastEvent]);

  const previousSocketStatusRef = useRef(websocketStatus);
  useEffect(() => {
    const previous = previousSocketStatusRef.current;
    previousSocketStatusRef.current = websocketStatus;
    if (previous === "reconnecting" && websocketStatus === "open") {
      void refreshLoadedChapters().then(ensureStreamAhead);
    }
  }, [websocketStatus]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const handlePlay = () => {
      // The element is the authority for whether audio is running. A play we
      // did not start (a media key, the OS resuming the session) is the
      // listener playing, so the intent follows instead of disagreeing with it.
      usePlayerStore.getState().setPlayIntent(true);
      syncPlayback(true, true);
    };
    const handlePause = () => {
      const state = usePlayerStore.getState();
      // The intent itself is reconciled by the hook's `onExternalPause` report
      // (see `externalPauseRef`): adopting a pause we did not request is what
      // stops the playbar sitting on “Starting…” after a media-key pause. This
      // handler only reports the resulting state; a deliberate pause already
      // cleared the intent before calling `pause()`.
      if (!state.playIntent) syncPlayback(true, false);
    };
    const handleWaiting = () =>
      syncPlayback(true, usePlayerStore.getState().playIntent);
    const handleEnded = () => {
      const state = usePlayerStore.getState();
      const rendered = latestRef.current.renderedDurationSeconds;
      // `audio.currentTime` is the authoritative position here: the mirrored
      // store state may still be one tick behind when the browser fires the
      // event. Not being at the end means a gap: keep intent so the player can
      // enter its waiting state instead of stopping the session.
      if (!state.job) return;
      // The stream is not loaded yet, so "ended" says nothing about the job;
      // the hook's own waiting/priming state will cover it.
      if (rendered <= 0) return;
      if (
        !state.job.isTerminal &&
        audio.currentTime >=
          Math.max(0, rendered - GAP_BUFFERING_EPSILON_SECONDS)
      ) {
        syncPlayback(true, true);
        return;
      }
      state.setPlayIntent(false);
      syncPlayback(true, false);
    };
    const handleError = () => syncPlayback(true, false);
    audio.addEventListener("play", handlePlay);
    audio.addEventListener("pause", handlePause);
    audio.addEventListener("waiting", handleWaiting);
    audio.addEventListener("ended", handleEnded);
    audio.addEventListener("error", handleError);
    const interval = window.setInterval(() => {
      const state = usePlayerStore.getState();
      if (state.playIntent || state.isWaitingForData) syncPlayback();
    }, PLAYBACK_SYNC_INTERVAL_MS);
    return () => {
      audio.removeEventListener("play", handlePlay);
      audio.removeEventListener("pause", handlePause);
      audio.removeEventListener("waiting", handleWaiting);
      audio.removeEventListener("ended", handleEnded);
      audio.removeEventListener("error", handleError);
      window.clearInterval(interval);
    };
  }, [audioRef, syncPlayback]);

  // A terminal job whose playhead sits at the end of a fully buffered stream
  // has finished, even when the browser never fires `ended` (MSE often does
  // not). Clearing intent here is what un-sticks the play button and the
  // spinner; this used to live in ReaderPage.
  useEffect(() => {
    if (
      !job?.isTerminal ||
      !playIntent ||
      isActuallyPlaying ||
      renderedDurationSeconds <= 0 ||
      currentTimeSeconds <
        Math.max(0, renderedDurationSeconds - GAP_BUFFERING_EPSILON_SECONDS)
    ) {
      return;
    }
    usePlayerStore.getState().setPlayIntent(false);
  }, [
    currentTimeSeconds,
    isActuallyPlaying,
    job?.isTerminal,
    playIntent,
    renderedDurationSeconds,
  ]);

  // ── OS media integration (lock screen / notification / headset buttons) ───
  // This is the driving-use-case transport: it has to work with the screen off
  // and the phone in a pocket, so it goes through the same intent the on-screen
  // controls use rather than touching the media element directly.
  // The lock screen / headset buttons drive the same transport as every other
  // surface (`player/transport.ts`), so they cannot diverge from the playbar.
  const openNeighbourJob = useCallback((direction: -1 | 1) => {
    const current = usePlayerStore.getState().job;
    const targetId =
      direction > 0 ? current?.nextJobId : current?.previousJobId;
    if (!targetId) return;
    // Same handoff as auto-advance: swap the stream, and take the route along
    // only if it was showing the chapter being left.
    const follows = getViewedJobId() === current?.id;
    void loadJobIntoPlayer(targetId, { autoplay: true }).then((loaded) => {
      if (loaded && follows) playerNavigate(`/jobs/${targetId}`);
    });
  }, []);

  useEffect(() => {
    registerNowPlayingCommands({
      play: resumePlayback,
      pause: pausePlaybackIntent,
      next: () => openNeighbourJob(1),
      previous: () => openNeighbourJob(-1),
    });
    return () => registerNowPlayingCommands(null);
  }, [openNeighbourJob]);

  // Publish the chapter and the playhead. The OS extrapolates the clock itself,
  // so a second of staleness is invisible; metadata is only rewritten when the
  // title changes (a new `MediaMetadata` per tick would churn the notification).
  const lastPublishedRef = useRef({ signature: "", at: 0 });
  useEffect(() => {
    if (!job) {
      clearNowPlaying();
      return;
    }
    const signature = [
      job.id,
      job.title,
      playIntent,
      isActuallyPlaying,
      job.nextJobId,
      job.previousJobId,
    ].join("|");
    const now = Date.now();
    if (
      signature === lastPublishedRef.current.signature &&
      now - lastPublishedRef.current.at < 1_000
    ) {
      return;
    }
    lastPublishedRef.current = { signature, at: now };
    publishNowPlaying({
      title: job.title ?? "ReadFlow",
      durationSeconds,
      positionSeconds: currentTimeSeconds + anchorOffsetSeconds,
      playbackRate,
      isPlaying: playIntent || isActuallyPlaying,
    });
  }, [
    anchorOffsetSeconds,
    currentTimeSeconds,
    durationSeconds,
    isActuallyPlaying,
    job,
    playbackRate,
    playIntent,
  ]);

  useEffect(() => () => clearNowPlaying(), []);

  return (
    <>
      <ShadowAudio audioRef={audioRef} />
      {children}
    </>
  );
}
