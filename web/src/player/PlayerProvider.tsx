import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { ShadowAudio } from "../components/ShadowAudio";
import { api } from "../lib/api";
import { liveClient } from "../lib/live-client";
import { useMediaSourcePlayer } from "../lib/media-source";
import { getReaderSettings } from "../state/reader-settings";
import { isAtJobEnd, resolveAutoAdvance } from "./auto-advance";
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
import { pausePlaybackIntent, resumePlayback } from "./transport";

const PLAYBACK_SYNC_INTERVAL_MS = 3_000;
/** How close to the end of the buffered stream counts as "finished". */
const GAP_BUFFERING_EPSILON_SECONDS = 0.5;
/**
 * How close to its end a stream/playhead must be for "the engine stopped" to
 * count as finishing the chapter. A little looser than the buffering epsilon
 * because an engine's final timestamp can sit behind the summed chunk durations
 * (encoder padding, the last append), and being strict there is exactly how a
 * finished chapter failed to advance on a phone.
 */
const END_DETECTION_SLACK_SECONDS = 1.5;
/** `HTMLMediaElement.HAVE_FUTURE_DATA`; below it the element has no next frame. */
const HAVE_FUTURE_DATA = 3;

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
  const durationSeconds = usePlayerStore((state) => state.durationSeconds);
  const manifest = usePlayerStore((state) => state.manifest);
  const anchorIndex = usePlayerStore((state) => state.anchorIndex);
  const anchorOffsetSeconds = usePlayerStore(
    (state) => state.anchorOffsetSeconds,
  );
  const streamRestartKey = usePlayerStore((state) => state.streamRestartKey);
  const pendingSeekJobSeconds = usePlayerStore(
    (state) => state.pendingSeekJobSeconds,
  );
  const playIntent = usePlayerStore((state) => state.playIntent);

  const player = useMediaSourcePlayer({
    jobId: job?.id ?? "",
    manifest,
    playbackAnchorIndex: anchorIndex,
    playIntent,
    isTerminal: job?.isTerminal ?? false,
    pendingSeekSeconds:
      pendingSeekJobSeconds === null
        ? null
        : Math.max(0, pendingSeekJobSeconds - anchorOffsetSeconds),
    onSeekApplied: () => usePlayerStore.getState().seekApplied(),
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
    isSecondsBehindRetainedAudio,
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
    seekWithinBuffered,
    setPlaybackRate,
  } = player;

  // Commands are imperative and must stay out of the render path: the reader
  // calls them from event handlers, not while rendering.
  useLayoutEffect(() => {
    registerPlayerControls({
      seekToSeconds,
      seekWithinBuffered,
      isSecondsLoaded,
      isSecondsBehindRetainedAudio,
      setPlaybackRate,
      pausePlayback,
      requestUserGesturePlay,
    });
    return () => registerPlayerControls(null);
  }, [
    isSecondsBehindRetainedAudio,
    isSecondsLoaded,
    pausePlayback,
    requestUserGesturePlay,
    seekToSeconds,
    seekWithinBuffered,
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

  // A seek is a deliberate position change, so report it as soon as the player
  // applies it instead of waiting for the next interval.
  const previousPendingSeekRef = useRef(pendingSeekJobSeconds);
  useEffect(() => {
    if (
      previousPendingSeekRef.current !== null &&
      pendingSeekJobSeconds === null
    ) {
      syncPlayback(true);
    }
    previousPendingSeekRef.current = pendingSeekJobSeconds;
  }, [pendingSeekJobSeconds, syncPlayback]);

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

  // Auto-advance is a property of the end of a job, not of the reader page.
  //
  // Two signals mean "this chapter is over", and both resolve to one decision:
  //
  // 1. `hasEnded` — the hook saw `ended`, or reconciled an engine that stopped
  //    by itself.
  // 2. **The stream ran out at the job's end** — a stopped element with nothing
  //    buffered ahead of the playhead, and a playhead at the job's real end.
  //
  // (2) exists because engines disagree about ending an MSE stream and because
  // the *intent* flag is not trustworthy by the time the end is visible: a phone
  // engine pauses the element at the end, the `pause` handler clears the intent
  // (that is how the play button returns to "Play"), and everything that then
  // asks "was playback wanted?" answers no. It needs no event, no poke from the
  // engine and no intent flag — only the state of the stream:
  //
  //   terminal chapter · playhead at the *job's* end · element not playing ·
  //   and either the element has no future data or nothing is buffered ahead.
  //
  // That is engine-independent (which is the whole point: the same build worked
  // on desktop Firefox and not on Chromium/Android), and it cannot fire
  // mid-chapter or at a gap, because the playhead is nowhere near the job's end
  // there. A listener who pauses with audio still buffered ahead does not
  // trigger it either.
  //
  // The advance is tracked per (job, end occurrence), so neither signal can
  // advance the same chapter twice — that was the "it skips two chapters" bug.
  const streamRanOutAtJobEnd =
    !!job?.isTerminal &&
    !isActuallyPlaying &&
    renderedDurationSeconds > END_DETECTION_SLACK_SECONDS &&
    isAtJobEnd(
      anchorOffsetSeconds + currentTimeSeconds,
      durationSeconds,
      END_DETECTION_SLACK_SECONDS,
    ) &&
    // The engine gave up on the last frames (no future data), or the playhead
    // is already sitting on the last of the buffered audio.
    (diagnostics.readyState < HAVE_FUTURE_DATA ||
      bufferedUntilSeconds <=
        currentTimeSeconds + GAP_BUFFERING_EPSILON_SECONDS);

  const advanceRef = useRef<{
    jobId: string | null;
    advancedFor: string | null;
  }>({ jobId: null, advancedFor: null });
  useEffect(() => {
    const state = usePlayerStore.getState();
    const jobId = state.job?.id ?? null;
    const track = advanceRef.current;
    if (track.jobId !== jobId) {
      // First render of a chapter: whatever end state is still around belongs
      // to the chapter we just left.
      track.jobId = jobId;
      track.advancedFor = null;
      return;
    }
    if (!hasEnded && !streamRanOutAtJobEnd) {
      // A replay (or a new chapter) is a new chance to advance.
      track.advancedFor = null;
      return;
    }
    if (track.advancedFor === jobId) return;
    const nextJobId = resolveAutoAdvance({
      job: state.job,
      hasEnded: hasEnded || streamRanOutAtJobEnd,
      streamEndSeconds:
        state.anchorOffsetSeconds + state.renderedDurationSeconds,
      durationSeconds: state.durationSeconds,
      continuousPlay: getReaderSettings().continuousPlay,
    });
    if (!nextJobId) return;
    track.advancedFor = jobId;
    // Swap the stream without touching the route. Mounting the next chapter's
    // document in the background would fetch and render a whole book on a
    // locked phone, and a listener browsing elsewhere must not be moved. The
    // route only follows when it was showing the chapter that just finished.
    const followsTheAudio = getViewedJobId() === jobId;
    void loadJobIntoPlayer(nextJobId, {
      autoplay: true,
      // Sequential listening continues at the start of the next chapter. The
      // saved position is for opening a chapter deliberately: resuming it here
      // made the transition depend on that chapter's read state, which read as
      // "sometimes it starts over, sometimes it lands in the middle".
      positionSeconds: 0,
    }).then((loaded) => {
      if (loaded && followsTheAudio) playerNavigate(`/jobs/${nextJobId}`);
    });
    // `nextJobId`/`isTerminal`/`durationSeconds` are in the deps because folder
    // metadata can arrive *after* the end (a mobile tab can miss the library
    // update), and the decision must be retried then, not on the next play.
  }, [
    bufferedUntilSeconds,
    currentTimeSeconds,
    diagnostics.readyState,
    durationSeconds,
    hasEnded,
    isActuallyPlaying,
    job?.id,
    job?.isTerminal,
    job?.nextJobId,
    renderedDurationSeconds,
    streamRanOutAtJobEnd,
  ]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const handlePlay = () => {
      const state = usePlayerStore.getState();
      if (state.job?.isTerminal) state.setPlayIntent(true);
      syncPlayback(true, true);
    };
    const handlePause = () => {
      const state = usePlayerStore.getState();
      // A pause is NOT the end of a chapter by itself. The engine can pause a
      // stream while the page is hidden (Android suspends background playback,
      // then lets it resume), and clearing the intent there killed the only
      // signal that would have retried it — the listener had to wake the phone.
      // Ending playback deliberately (the transport) sets the intent to false
      // before calling `pause()`, and a terminal chapter that reaches its end
      // has the intent cleared by the end effect below, so neither needs this.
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
