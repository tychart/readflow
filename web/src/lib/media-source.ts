import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePlaybackBuffer } from "../hooks/usePlaybackBuffer";
import type { JobManifest } from "../types/api";
import {
  chunkWindowAheadSeconds,
  chunkWindowBehindSeconds,
  isSecondsBuffered,
  isSecondsEvicted,
  resolveEvictionRange,
  type SecondsRange,
  STREAM_WINDOW_EMERGENCY_KEEP_BEHIND_SECONDS,
} from "./media-window";

const PLAYABLE_EPSILON_SECONDS = 0.05;
/** How long to wait after a failed append before the window tops up again. */
const APPEND_RETRY_BACKOFF_MS = 3000;
/**
 * Playback speed a session starts at. The user's slider moves this; 1x is the
 * only sane default (an earlier hardcoded 3x was a debugging leftover).
 */
const DEFAULT_PLAYBACK_RATE = 1;
/**
 * How close to the end of the buffered stream a terminal job's playhead must
 * be before we treat it as finished. Mirrors the reader's end-detection.
 */
const TERMINAL_END_EPSILON_SECONDS = 0.5;
/**
 * How close to its own end a **terminal** chapter must be before a playhead
 * that stops advancing is treated as finished, and how long it must stay
 * stopped.
 *
 * Mobile engines differ from desktop here: Chromium on Android can stop an MSE
 * stream with no `ended`, no `pause` and a buffered end that does not line up
 * with the manifest's duration (encoder priming, the last append). Firefox
 * fires `ended` and needs none of this. A terminal job has no future audio, so
 * "playback was wanted, the playhead is within this range of the end, and it
 * has not moved for this long" is finished — the alternative is hanging on a
 * finished chapter, which is exactly what the phone did.
 */
const TERMINAL_STALL_RANGE_SECONDS = 1.5;
const TERMINAL_STALL_MS = 1500;
/**
 * How often the playback state is re-evaluated while playback is wanted.
 *
 * A hidden page gets **no animation frames** and `timeupdate` stops once the
 * element stalls at the end of the stream, so a frame loop alone leaves nothing
 * running exactly when a chapter finishes with the screen off: the terminal-end
 * reconcile never fires, folder auto-advance never runs, and the streaming
 * window stops being topped up. Browsers clamp hidden timers to ~1s, which is
 * plenty for those decisions.
 */
const PLAYBACK_HEARTBEAT_MS = 500;
/**
 * How many times an automatic `play()` is retried before the player tells the
 * listener it is blocked.
 *
 * A background hand-off is a **new** playback session: Android refuses or
 * suspends one that starts while the page is hidden, and usually lets it
 * through a moment later. Treating the first refusal as final is what left the
 * next chapter loaded but silent until the screen came back on. Delays double
 * (1s, 2s, 4s, 8s, 10s ≈ 25s) and the budget resets whenever playback actually
 * starts or the page becomes visible.
 */
const AUTO_PLAY_MAX_RETRIES = 5;
const AUTO_PLAY_RETRY_BASE_MS = 1000;
const AUTO_PLAY_RETRY_MAX_MS = 10000;

export type PlayerState =
  | "idle"
  | "priming"
  | "waiting_for_first_chunk"
  | "ready_paused"
  | "playing"
  | "stalled_waiting_for_next_chunk"
  | "ended"
  | "error";

interface UseMediaSourcePlayerOptions {
  jobId: string;
  manifest: JobManifest | null;
  playbackAnchorIndex: number;
  playIntent: boolean;
  isTerminal: boolean;
  /**
   * Target playback position in stream (normalized) coordinates that the
   * player should seek to once the current stream is primed and buffered
   * past it. `null`/omitted when there is no pending seek. Auto-play is
   * deferred while a pending seek exists.
   */
  pendingSeekSeconds?: number | null;
  /** Called once a pending seek has been applied to the audio element. */
  onSeekApplied?: () => void;
  /**
   * The element stopped playing **on its own** while the listener still wanted
   * audio: a headset/media key, the OS taking the audio session away, or a
   * browser that quietly paused the stream.
   *
   * Not fired for our own pause (`pausePlayback`), for a stream rebuild, for a
   * finished chapter, or when the playhead ran out of rendered audio (that is
   * producer starvation: the newly rendered chunk resumes it, so the intent has
   * to survive). The owner should adopt the pause — clear `playIntent` —
   * because no surface asked the element to stop, and an intent nobody honours
   * is what left the player stuck on “Starting…” with a spinner after a
   * media-key pause. It is a one-shot report per stop, not derived state.
   */
  onExternalPause?: () => void;
  /**
   * Bump to reopen the media stream at the *same* anchor.
   *
   * MSE in `sequence` mode cannot seek back into audio that has been evicted,
   * and a timeline click on the chunk that is already anchored does not change
   * `playbackAnchorIndex` — so the anchor alone cannot express "rebuild the
   * stream here". The reader bumps this after a seek that is outside the
   * retained window.
   */
  streamRestartKey?: number;
}

interface QueuedChunk {
  index: number;
  url: string;
  /** Position in the manifest, so a failed append can rewind the window scan. */
  position: number;
}

interface AudioDiagnostics {
  paused: boolean;
  readyState: number;
  networkState: number;
  playbackRate: number;
}

interface PlaybackSnapshot extends AudioDiagnostics {
  bufferedUntilSeconds: number;
  currentTimeSeconds: number;
}

/**
 * Set the element's playback rate.
 *
 * Both properties are written together, and that pairing is the whole trick:
 * `playbackRate` drives playback, while `defaultPlaybackRate` is the value the
 * browser restores whenever a new source is loaded. Assigning `src`/calling
 * `load()` resets `playbackRate` *to* `defaultPlaybackRate`, so an earlier
 * version that only set `playbackRate` silently dropped back to 1x as soon as
 * the MSE stream was rebuilt (and looked, from the outside, like the browser
 * ignoring the rate). Keep them in sync; only write when a value actually
 * differs because the element fires a `ratechange` event per write.
 */
function applyPlaybackRate(audio: HTMLAudioElement, rate: number): void {
  if (audio.playbackRate !== rate) {
    audio.playbackRate = rate;
  }
  if (audio.defaultPlaybackRate !== rate) {
    audio.defaultPlaybackRate = rate;
  }
}

async function fetchBuffer(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch media segment: ${response.status}`);
  }
  return response.arrayBuffer();
}

function getBufferedEnd(audio: HTMLAudioElement | null) {
  if (!audio || audio.buffered.length === 0) {
    return 0;
  }
  return audio.buffered.end(audio.buffered.length - 1);
}

function getBufferedStart(audio: HTMLAudioElement | null) {
  if (!audio || audio.buffered.length === 0) {
    return 0;
  }
  return audio.buffered.start(0);
}

function getBufferedRanges(audio: HTMLAudioElement | null): SecondsRange[] {
  if (!audio) {
    return [];
  }
  const ranges: SecondsRange[] = [];
  for (let index = 0; index < audio.buffered.length; index += 1) {
    ranges.push({
      start: audio.buffered.start(index),
      end: audio.buffered.end(index),
    });
  }
  return ranges;
}

function hasBufferedAhead(
  audio: HTMLAudioElement | null,
  bufferedUntilSeconds: number,
) {
  if (!audio) {
    return false;
  }
  return (
    bufferedUntilSeconds > (audio.currentTime ?? 0) + PLAYABLE_EPSILON_SECONDS
  );
}

function isStoppedAtRenderedBoundary(
  snapshot: PlaybackSnapshot,
  previousSnapshot: PlaybackSnapshot,
  playIntent: boolean,
  isTerminal: boolean,
  renderedDurationSeconds: number,
) {
  if (
    !playIntent ||
    isTerminal ||
    renderedDurationSeconds <= PLAYABLE_EPSILON_SECONDS
  ) {
    return false;
  }

  const reachedRenderedEnd =
    snapshot.currentTimeSeconds >=
    Math.max(0, renderedDurationSeconds - PLAYABLE_EPSILON_SECONDS);
  const hasFutureBufferedAudio =
    snapshot.bufferedUntilSeconds >
    snapshot.currentTimeSeconds + PLAYABLE_EPSILON_SECONDS;
  const advancedSinceLastSnapshot =
    snapshot.currentTimeSeconds >
    previousSnapshot.currentTimeSeconds + PLAYABLE_EPSILON_SECONDS;

  return (
    reachedRenderedEnd && !hasFutureBufferedAudio && !advancedSinceLastSnapshot
  );
}

function appendBuffer(sourceBuffer: SourceBuffer, payload: ArrayBuffer) {
  return new Promise<void>((resolve, reject) => {
    const handleUpdateEnd = () => {
      sourceBuffer.removeEventListener("error", handleError);
      resolve();
    };
    const handleError = () => {
      sourceBuffer.removeEventListener("updateend", handleUpdateEnd);
      reject(new Error("SourceBuffer append failed"));
    };
    sourceBuffer.addEventListener("updateend", handleUpdateEnd, { once: true });
    sourceBuffer.addEventListener("error", handleError, { once: true });
    sourceBuffer.appendBuffer(payload);
  });
}

/**
 * Evict a range from the front of the buffer.
 *
 * `SourceBuffer.remove` throws when an append is in flight or the media source
 * is not open, so callers serialize it with the append loop. A rejected removal
 * is treated as a no-op: the next maintenance tick retries it.
 */
function removeBufferRange(sourceBuffer: SourceBuffer, range: SecondsRange) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      sourceBuffer.removeEventListener("updateend", finish);
      sourceBuffer.removeEventListener("error", finish);
      resolve();
    };
    sourceBuffer.addEventListener("updateend", finish, { once: true });
    sourceBuffer.addEventListener("error", finish, { once: true });
    try {
      sourceBuffer.remove(range.start, range.end);
    } catch {
      finish();
    }
  });
}

/**
 * Chromium and WebKit both report a full SourceBuffer as a `QuotaExceededError`
 * whose message contains "SourceBuffer is full"; Chromium sometimes only
 * surfaces the message. Either shape means "try to free space and retry".
 */
function isBufferQuotaError(error: unknown) {
  const name = error instanceof DOMException ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    name === "QuotaExceededError" ||
    /quota/i.test(message) ||
    /sourcebuffer is full/i.test(message)
  );
}

function safePause(audio: HTMLAudioElement) {
  try {
    audio.pause();
  } catch {
    // jsdom does not implement full media playback controls.
  }
}

function safeLoad(audio: HTMLAudioElement) {
  try {
    audio.load();
  } catch {
    // jsdom does not implement full media playback controls.
  }
}

function isAutoplayPolicyError(error: unknown) {
  return error instanceof DOMException && error.name === "NotAllowedError";
}

function readablePlaybackError(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

function clampToBuffered(
  audio: HTMLAudioElement | null,
  targetSeconds: number,
) {
  if (!audio || audio.buffered.length === 0) {
    return 0;
  }

  const clampedTarget = Math.max(0, targetSeconds);
  for (let index = 0; index < audio.buffered.length; index += 1) {
    const start = audio.buffered.start(index);
    const end = audio.buffered.end(index);
    if (clampedTarget < start) {
      return start;
    }
    if (clampedTarget <= end) {
      return clampedTarget;
    }
  }
  return audio.buffered.end(audio.buffered.length - 1);
}

export function useMediaSourcePlayer({
  jobId,
  manifest,
  playbackAnchorIndex,
  playIntent,
  isTerminal,
  pendingSeekSeconds,
  onSeekApplied,
  onExternalPause,
  streamRestartKey = 0,
}: UseMediaSourcePlayerOptions) {
  // Normalize an omitted/undefined prop to the same "no pending seek" state.
  const pendingSeekTargetSeconds = pendingSeekSeconds ?? null;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const sourceBufferRef = useRef<SourceBuffer | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const activeStreamKeyRef = useRef<string | null>(null);
  const processingQueueRef = useRef(false);
  const initSegmentAppendedRef = useRef(false);
  const initSegmentPendingRef = useRef(false);
  const appendQueueRef = useRef<QueuedChunk[]>([]);
  const appendedChunkIndexesRef = useRef<Set<number>>(new Set());
  const pendingChunkIndexesRef = useRef<Set<number>>(new Set());
  // Position in `manifest.chunks` where the last window fill stopped. Appends
  // are strictly forward in sequence order, so the scan never needs to restart.
  const windowCursorRef = useRef(0);
  // Set after a failed append so a dead segment cannot be retried every frame.
  const appendRetryAtRef = useRef(0);
  // Chunks that already used their one quota-recovery retry.
  const quotaRetriedIndexesRef = useRef<Set<number>>(new Set());
  // The window pump lives behind a ref because `updatePlaybackState` must stay
  // dependency-free (it runs from the 60fps playback tick).
  const windowMaintenanceRef = useRef<(() => void) | null>(null);
  const lastPlaybackSnapshotRef = useRef<PlaybackSnapshot>({
    paused: true,
    readyState: 0,
    networkState: 0,
    playbackRate: 1,
    bufferedUntilSeconds: 0,
    currentTimeSeconds: 0,
  });
  const playIntentRef = useRef(playIntent);
  const isTerminalRef = useRef(isTerminal);
  const pendingSeekSecondsRef = useRef<number | null>(pendingSeekTargetSeconds);
  const renderedDurationRef = useRef(0);
  // Some mobile engines report `paused` inconsistently around an MSE end. Keep
  // an independent record of whether this stream really entered playback so a
  // pause at the natural end cannot be mistaken for a paused seek.
  const wasPlayingRef = useRef(false);
  /**
   * Set for a pause *we* asked for (`pausePlayback`, a stream rebuild), so it is
   * not reported as an external one. Both paths read a paused snapshot
   * immediately, which consumes the flag, and any `play`/`playing` clears it —
   * so it cannot go stale and swallow a real external pause.
   */
  const pausedByUsRef = useRef(false);
  // The external-pause report is a DOM-event-time observation
  // (`updatePlaybackState` has no dependencies), so read the latest callback
  // through a ref instead of capturing the first render's closure.
  const onExternalPauseRef = useRef(onExternalPause);
  useEffect(() => {
    onExternalPauseRef.current = onExternalPause;
  }, [onExternalPause]);
  /** The listener's chunk-count windows (device-local settings). */
  const playbackBuffer = usePlaybackBuffer();
  const playbackRateRef = useRef(DEFAULT_PLAYBACK_RATE);
  // Latest stream-primed / buffered state, updated *synchronously* wherever
  // the stream lifecycle changes it. State values are stale within the same
  // effect flush (a stream reset for a new anchor and the pending-seek
  // application can run in the same commit), so the pending-seek logic must
  // consult these refs instead of the state values.
  const isStreamPrimedRef = useRef(false);
  const bufferedUntilRef = useRef(0);
  // Guards against re-applying the same pending seek while the parent's
  // onSeekApplied state round-trip is still in flight.
  const lastAppliedPendingSeekRef = useRef<number | null>(null);

  const [bufferedUntilSeconds, setBufferedUntilSeconds] = useState(0);
  const [currentTimeSeconds, setCurrentTimeSeconds] = useState(0);
  const [playbackRate, setPlaybackRateState] = useState(DEFAULT_PLAYBACK_RATE);
  const [isReady, setIsReady] = useState(false);
  const [isStreamPrimed, setIsStreamPrimed] = useState(false);
  const [isActuallyPlaying, setIsActuallyPlaying] = useState(false);
  const [isWaitingForData, setIsWaitingForData] = useState(false);
  const [lastPlayerError, setLastPlayerError] = useState<string | null>(null);
  const [appendedChunksCount, setAppendedChunksCount] = useState(0);
  const [hasEnded, setHasEnded] = useState(false);
  /** When a wanted playhead near a terminal chapter's end stopped moving. */
  const stalledAtEndSinceRef = useRef<number | null>(null);
  /** Consecutive automatic-play refusals, and the pending retry timer. */
  const autoPlayAttemptsRef = useRef(0);
  const autoPlayTimerRef = useRef<number | null>(null);
  /** Bumped to re-run the auto-play effect after a retry delay or on resume. */
  const [autoPlayAttempt, setAutoPlayAttempt] = useState(0);
  const [playerState, setPlayerState] = useState<PlayerState>("idle");
  const [isAutoplayBlocked, setIsAutoplayBlocked] = useState(false);
  const [diagnostics, setDiagnostics] = useState<AudioDiagnostics>({
    paused: true,
    readyState: 0,
    networkState: 0,
    playbackRate: 1,
  });

  // A full re-render overwrites already-buffered segments, and MSE has no way
  // to notice. `audio_epoch` is therefore part of the key so the stream is torn
  // down and rebuilt from the anchor instead of replaying the superseded take.
  // `streamRestartKey` rebuilds at the same anchor when a seek lands outside
  // the retained window (see the option's doc comment).
  const streamKey = manifest
    ? `${jobId}:${manifest.mime_type}:${manifest.audio_epoch}:${playbackAnchorIndex}:${streamRestartKey}`
    : null;
  const mimeType = manifest?.mime_type ?? null;
  const initSegmentUrl = manifest?.init_segment_url ?? null;

  /**
   * A new stream is a new playback session for the job, so it cannot be
   * "ended". This runs in a **layout** effect on purpose: a chapter switch must
   * never pair the incoming job with the outgoing chapter's end state, and the
   * provider mirrors these outputs in its own layout effect, which runs after
   * this one. Without it, a stale `hasEnded` advanced a second time whenever the
   * two chapters happened to be about the same length (the reported “it skips
   * two chapters”).
   */
  const streamSessionRef = useRef(streamKey);
  useLayoutEffect(() => {
    if (streamSessionRef.current === streamKey) return;
    streamSessionRef.current = streamKey;
    wasPlayingRef.current = false;
    stalledAtEndSinceRef.current = null;
    setHasEnded(false);
  }, [streamKey]);

  /**
   * Audio the listener asked for that the client does not have yet: a pending
   * seek whose stream is still being rebuilt/primed, or a stream that has not
   * opened while playback is wanted.
   *
   * Deliberately separate from `isWaitingForData`: that one means "the producer
   * has not rendered far enough", which drives the stall banner. Waiting for a
   * chunk this client must fetch itself is not a producer stall.
   */
  const isLoadingAudio =
    pendingSeekTargetSeconds !== null ||
    (playIntent && !!streamKey && !isStreamPrimed);
  const renderedDurationSeconds = useMemo(
    () =>
      manifest?.chunks.reduce((maxDuration, chunk) => {
        if (chunk.status !== "written") {
          return maxDuration;
        }
        return Math.max(
          maxDuration,
          chunk.start_seconds + chunk.duration_seconds,
        );
      }, 0) ?? 0,
    [manifest],
  );

  useEffect(() => {
    playIntentRef.current = playIntent;
    const audio = audioRef.current;
    if (audio) audio.autoplay = playIntent;
    if (!playIntent) autoPlayAttemptsRef.current = 0;
  }, [playIntent]);

  useEffect(() => {
    isTerminalRef.current = isTerminal;
  }, [isTerminal]);

  useEffect(() => {
    pendingSeekSecondsRef.current = pendingSeekTargetSeconds;
  }, [pendingSeekTargetSeconds]);

  useEffect(() => {
    renderedDurationRef.current = renderedDurationSeconds;
  }, [renderedDurationSeconds]);

  const updatePlaybackState = useCallback((force = false) => {
    const audio = audioRef.current;
    const nextSnapshot = {
      bufferedUntilSeconds: getBufferedEnd(audio),
      currentTimeSeconds: audio?.currentTime ?? 0,
      paused: audio?.paused ?? true,
      readyState: audio?.readyState ?? 0,
      networkState: audio?.networkState ?? 0,
      playbackRate: audio?.playbackRate ?? 1,
    } satisfies PlaybackSnapshot;
    bufferedUntilRef.current = nextSnapshot.bufferedUntilSeconds;
    // Keep the streaming window topped up and drop audio that has fallen behind
    // the keep-behind margin. This runs on every playback tick (cheap early
    // exits) so the buffer tracks the playhead instead of growing forever.
    windowMaintenanceRef.current?.();
    const previousSnapshot = lastPlaybackSnapshotRef.current;

    // A terminal job has no future data: a playhead that stops at the end of
    // the rendered stream is *ended*, not waiting. Reconcile the flags even
    // when nothing else changed (frozen playhead) so the UI never keeps a
    // spinner after playback completes without a browser 'ended' event.
    if (!nextSnapshot.paused) {
      wasPlayingRef.current = true;
    }
    const advancedSinceLastSnapshot =
      nextSnapshot.currentTimeSeconds >
      previousSnapshot.currentTimeSeconds + PLAYABLE_EPSILON_SECONDS;
    const stoppedAfterPlaying =
      nextSnapshot.paused &&
      (!previousSnapshot.paused || wasPlayingRef.current);
    const bufferedStreamEnded =
      nextSnapshot.bufferedUntilSeconds >=
        renderedDurationRef.current - TERMINAL_END_EPSILON_SECONDS &&
      !hasBufferedAhead(audio, nextSnapshot.bufferedUntilSeconds) &&
      nextSnapshot.currentTimeSeconds >=
        Math.max(
          0,
          nextSnapshot.bufferedUntilSeconds - TERMINAL_END_EPSILON_SECONDS,
        );
    const pausedAtRenderedEnd =
      stoppedAfterPlaying &&
      nextSnapshot.currentTimeSeconds >=
        Math.max(
          0,
          renderedDurationRef.current - TERMINAL_END_EPSILON_SECONDS,
        ) &&
      !hasBufferedAhead(audio, nextSnapshot.bufferedUntilSeconds);
    const wantsPlayback = playIntentRef.current;
    const isTerminalStream = isTerminalRef.current;
    const hasDuration = renderedDurationRef.current > PLAYABLE_EPSILON_SECONDS;
    const nearEnd =
      nextSnapshot.currentTimeSeconds >=
      Math.max(0, renderedDurationRef.current - TERMINAL_STALL_RANGE_SECONDS);

    // A terminal chapter whose playhead simply stops near its end is finished,
    // whatever the engine did or did not fire. Tracked by elapsed time, not by
    // tick count, so it behaves the same at 2fps on a phone and 60fps on a
    // desktop; a brief hiccup or a resumed seek clears it.
    if (wantsPlayback && isTerminalStream && nearEnd) {
      if (advancedSinceLastSnapshot) {
        stalledAtEndSinceRef.current = null;
      } else if (stalledAtEndSinceRef.current === null) {
        stalledAtEndSinceRef.current = performance.now();
      }
    } else {
      stalledAtEndSinceRef.current = null;
    }
    const stalledAtEnd =
      stalledAtEndSinceRef.current !== null &&
      performance.now() - stalledAtEndSinceRef.current >= TERMINAL_STALL_MS;

    const terminalEnded =
      pendingSeekSecondsRef.current === null &&
      // A paused element sitting at the end is not "playback finished" when it
      // was already paused: that is what a seek to the end of a completed job
      // looks like. Playing it and then letting it stop is different.
      wantsPlayback &&
      isTerminalStream &&
      hasDuration &&
      // Use the manifest's playable duration for the paused mobile fallback:
      // MSE implementations can under-report the final buffered timestamp by
      // more than the AAC rounding tolerance even though the listener has
      // audibly reached the end of the stream.
      (bufferedStreamEnded || pausedAtRenderedEnd || stalledAtEnd) &&
      (!advancedSinceLastSnapshot || stoppedAfterPlaying);

    if (terminalEnded) {
      if (audio && !audio.paused) {
        safePause(audio);
      }
      lastPlaybackSnapshotRef.current = nextSnapshot;
      setBufferedUntilSeconds(nextSnapshot.bufferedUntilSeconds);
      setCurrentTimeSeconds(nextSnapshot.currentTimeSeconds);
      setDiagnostics({
        paused: nextSnapshot.paused,
        readyState: nextSnapshot.readyState,
        networkState: nextSnapshot.networkState,
        playbackRate: audio?.playbackRate ?? 1,
      });
      setIsActuallyPlaying(false);
      setIsWaitingForData(false);
      setHasEnded(true);
      wasPlayingRef.current = false;
      return;
    }

    const shouldCommit =
      force ||
      Math.abs(
        nextSnapshot.currentTimeSeconds - previousSnapshot.currentTimeSeconds,
      ) >= 0.05 ||
      Math.abs(
        nextSnapshot.bufferedUntilSeconds -
          previousSnapshot.bufferedUntilSeconds,
      ) >= 0.05 ||
      nextSnapshot.paused !== previousSnapshot.paused ||
      nextSnapshot.readyState !== previousSnapshot.readyState ||
      nextSnapshot.networkState !== previousSnapshot.networkState;

    if (!shouldCommit) {
      return;
    }

    lastPlaybackSnapshotRef.current = nextSnapshot;
    setBufferedUntilSeconds(nextSnapshot.bufferedUntilSeconds);
    setCurrentTimeSeconds(nextSnapshot.currentTimeSeconds);
    setDiagnostics({
      paused: nextSnapshot.paused,
      readyState: nextSnapshot.readyState,
      networkState: nextSnapshot.networkState,
      playbackRate: audio?.playbackRate ?? 1,
    });

    const stoppedAtBoundary = isStoppedAtRenderedBoundary(
      nextSnapshot,
      previousSnapshot,
      playIntentRef.current,
      isTerminalRef.current,
      renderedDurationRef.current,
    );

    if (nextSnapshot.paused) {
      // A stop the listener did not ask for. Our own pauses are flagged, and a
      // playhead that ran out of rendered audio is the producer (the next chunk
      // resumes it), so both keep the intent. A finished chapter near its end
      // belongs to the end rules above/below, which need the intent too.
      const stoppedExternally =
        !pausedByUsRef.current &&
        stoppedAfterPlaying &&
        wantsPlayback &&
        pendingSeekSecondsRef.current === null &&
        !stoppedAtBoundary &&
        !(isTerminalStream && nearEnd);
      pausedByUsRef.current = false;
      setIsActuallyPlaying(false);
      setIsWaitingForData(stoppedAtBoundary);
      wasPlayingRef.current = false;
      if (stoppedExternally) onExternalPauseRef.current?.();
      return;
    }

    if (stoppedAtBoundary) {
      setIsActuallyPlaying(false);
      setIsWaitingForData(true);
      return;
    }

    if (
      nextSnapshot.currentTimeSeconds >
      previousSnapshot.currentTimeSeconds + PLAYABLE_EPSILON_SECONDS
    ) {
      setIsActuallyPlaying(true);
      setIsWaitingForData(false);
    }
  }, []);

  useEffect(() => {
    if (!isTerminal) {
      return;
    }
    setIsWaitingForData(false);
    // The job can become terminal *after* playback already stopped at the end
    // of the rendered audio (the last chunk arrived while the listener was
    // waiting). That transition is the only thing that changes here, so run the
    // ended reconciliation explicitly instead of relying on a rAF tick that may
    // already have stopped.
    updatePlaybackState(true);
  }, [isTerminal, updatePlaybackState]);

  /**
   * Ask the element to play.
   *
   * Returns why it did not, because the three reasons are handled differently:
   * `refused` (a policy/background refusal that is often temporary and worth
   * retrying), `failed` (a real media error, surfaced once) and `played`.
   */
  const attemptPlay = useCallback(
    async (
      reason: "auto" | "user",
    ): Promise<"played" | "refused" | "failed"> => {
      const audio = audioRef.current;
      if (!audio || !isReady || !isStreamPrimed) {
        return "failed";
      }
      if (!hasBufferedAhead(audio, bufferedUntilSeconds)) {
        return "failed";
      }

      // Deliberately no `createMediaElementSource` routing here. Firefox bug
      // 1517199 made `playbackRate` inert on media elements that feed the Web
      // Audio API; it was fixed in Firefox 91 and the element path works on its
      // own, so piped audio would only add failure modes (a suspended
      // AudioContext, one-source-per-element limits) for no benefit.
      try {
        await audio.play();
        // Assigning `src`/`load()` resets the rate to `defaultPlaybackRate`, and
        // some engines re-assert it around `play()`; cheap to be explicit here.
        applyPlaybackRate(audio, playbackRateRef.current);
        setIsAutoplayBlocked(false);
        setLastPlayerError(null);
        return "played";
      } catch (error) {
        if (isAutoplayPolicyError(error)) {
          // Only a deliberate user attempt is final. An automatic one is
          // retried by the caller: the refusal is usually the OS moving audio
          // focus during a background hand-off.
          if (reason === "user") {
            setIsAutoplayBlocked(true);
            setLastPlayerError(
              "Playback blocked by browser; press play to resume.",
            );
          }
          return "refused";
        }
        if (isAutoplayPolicyError(error)) {
          setIsAutoplayBlocked(true);
        }
        setLastPlayerError(
          readablePlaybackError(
            error,
            "Unable to resume playback automatically",
          ),
        );
        return "failed";
      }
    },
    [bufferedUntilSeconds, isReady, isStreamPrimed],
  );

  /**
   * Free audio that has fallen behind the keep-behind margin.
   *
   * Serialized with the append loop through `processingQueueRef`: a
   * `SourceBuffer` rejects `remove()` while an append is in flight. Returns
   * whether anything was actually freed.
   */
  const evictPlayedAudio = useCallback(async () => {
    const sourceBuffer = sourceBufferRef.current;
    const audio = audioRef.current;
    if (
      !sourceBuffer ||
      !audio ||
      sourceBuffer.updating ||
      processingQueueRef.current
    ) {
      return false;
    }
    const playhead = audio.currentTime ?? 0;
    // The helper returns the *boundary* to keep back to; the range resolver
    // works in margins, so convert once, here.
    const keepFromSeconds = chunkWindowBehindSeconds(
      manifest?.chunks ?? [],
      playhead,
      playbackBuffer.behindChunks,
    );
    const range = resolveEvictionRange(
      getBufferedStart(audio),
      playhead,
      Math.max(0, playhead - keepFromSeconds),
    );
    if (!range) {
      return false;
    }
    processingQueueRef.current = true;
    try {
      await removeBufferRange(sourceBuffer, range);
      return true;
    } finally {
      processingQueueRef.current = false;
    }
  }, [manifest, playbackBuffer.behindChunks]);

  /**
   * Last-resort recovery from a buffer-quota error: drop everything except the
   * few seconds the listener is about to hear, so one more append fits.
   *
   * Called from inside the append loop (which already holds the queue lock), so
   * this deliberately does not take it. Returns false when nothing can be freed
   * — the signal to show a readable error instead of the raw browser message.
   */
  const recoverFromBufferQuota = useCallback(async (): Promise<boolean> => {
    const sourceBuffer = sourceBufferRef.current;
    const audio = audioRef.current;
    if (!sourceBuffer || !audio || sourceBuffer.updating) {
      return false;
    }
    const range = resolveEvictionRange(
      getBufferedStart(audio),
      audio.currentTime ?? 0,
      STREAM_WINDOW_EMERGENCY_KEEP_BEHIND_SECONDS,
    );
    if (!range) {
      return false;
    }
    await removeBufferRange(sourceBuffer, range);
    return true;
  }, []);

  const processQueue = useCallback(async () => {
    if (
      processingQueueRef.current ||
      !sourceBufferRef.current ||
      !activeStreamKeyRef.current
    ) {
      return;
    }
    processingQueueRef.current = true;
    try {
      while (appendQueueRef.current.length > 0) {
        const nextChunk = appendQueueRef.current[0];
        const currentStreamKey: string | null = activeStreamKeyRef.current;
        if (!currentStreamKey || currentStreamKey !== streamKey) {
          break;
        }

        try {
          const payload = await fetchBuffer(nextChunk.url);
          if (
            activeStreamKeyRef.current !== currentStreamKey ||
            !sourceBufferRef.current
          ) {
            break;
          }
          await appendBuffer(sourceBufferRef.current, payload);
          appendQueueRef.current.shift();
          pendingChunkIndexesRef.current.delete(nextChunk.index);
          appendedChunkIndexesRef.current.add(nextChunk.index);
          appendRetryAtRef.current = 0;
          setAppendedChunksCount(appendedChunkIndexesRef.current.size);
          setLastPlayerError(null);
          setHasEnded(false);
          updatePlaybackState(true);
        } catch (error) {
          pendingChunkIndexesRef.current.delete(nextChunk.index);
          // A full SourceBuffer is recoverable: free the played audio and retry
          // this chunk once before giving up on it.
          if (
            isBufferQuotaError(error) &&
            !quotaRetriedIndexesRef.current.has(nextChunk.index)
          ) {
            quotaRetriedIndexesRef.current.add(nextChunk.index);
            if (await recoverFromBufferQuota()) {
              pendingChunkIndexesRef.current.add(nextChunk.index);
              updatePlaybackState(true);
              continue;
            }
          }
          // Stop here rather than looping: retrying a dead segment every frame
          // would spin the network. Dropping the queue and rewinding the scan
          // cursor lets the window retry this chunk (and everything after it)
          // once the backoff expires.
          for (const dropped of appendQueueRef.current) {
            pendingChunkIndexesRef.current.delete(dropped.index);
          }
          appendQueueRef.current = [];
          windowCursorRef.current = nextChunk.position;
          appendRetryAtRef.current = Date.now() + APPEND_RETRY_BACKOFF_MS;
          setLastPlayerError(
            isBufferQuotaError(error)
              ? "This device ran out of audio buffer space. Reload the reader to continue."
              : readablePlaybackError(error, "Unable to append streamed audio"),
          );
          break;
        }
      }
    } finally {
      processingQueueRef.current = false;
    }
    // Only evict once the queue is drained, so a removal can never interleave
    // with an append from this loop.
    await evictPlayedAudio();
  }, [
    evictPlayedAudio,
    recoverFromBufferQuota,
    streamKey,
    updatePlaybackState,
  ]);

  /**
   * Queue the chunks that belong inside the streaming window.
   *
   * In `sequence` mode a SourceBuffer lays segments out back-to-back in append
   * order, so the window can only ever be a *prefix* of the anchored stream:
   * forward growth is capped here, and the front is trimmed by
   * `evictPlayedAudio`. Appending every rendered chunk instead is what filled
   * the buffer (and threw the quota error) on a phone.
   */
  const fillAppendWindow = useCallback(() => {
    if (!manifest || !streamKey || activeStreamKeyRef.current !== streamKey) {
      return;
    }
    // Media segments are meaningless before the init segment (ftyp/moov) lands;
    // appending one first corrupts sequence-mode placement.
    if (!initSegmentAppendedRef.current) {
      return;
    }
    if (appendQueueRef.current.length > 0) {
      return;
    }
    if (Date.now() < appendRetryAtRef.current) {
      return;
    }
    const audio = audioRef.current;
    const playheadSeconds = audio?.currentTime ?? 0;
    const chunks = manifest.chunks;
    // The window is the listener's chunk count, measured from the playhead.
    // There is no separate "worth topping up?" test: the append cursor is
    // monotonic, so this loop does nothing while the cursor is past the window,
    // and it never appends beyond it.
    const windowEndSeconds = Math.max(
      chunkWindowAheadSeconds(
        chunks,
        playheadSeconds,
        playbackBuffer.aheadChunks,
      ),
      pendingSeekSecondsRef.current === null
        ? 0
        : pendingSeekSecondsRef.current + 0.05,
    );
    let cursor = windowCursorRef.current;
    for (; cursor < chunks.length; cursor += 1) {
      const chunk = chunks[cursor];
      if (chunk.start_seconds >= windowEndSeconds) {
        break;
      }
      if (!chunk.segment_url) {
        continue;
      }
      if (appendedChunkIndexesRef.current.has(chunk.index)) {
        continue;
      }
      if (pendingChunkIndexesRef.current.has(chunk.index)) {
        continue;
      }
      pendingChunkIndexesRef.current.add(chunk.index);
      appendQueueRef.current.push({
        index: chunk.index,
        url: chunk.segment_url,
        position: cursor,
      });
    }
    windowCursorRef.current = cursor;

    if (appendQueueRef.current.length === 0) {
      return;
    }
    appendQueueRef.current.sort((left, right) => left.index - right.index);
    void processQueue();
  }, [manifest, playbackBuffer.aheadChunks, processQueue, streamKey]);

  const runWindowMaintenance = useCallback(() => {
    fillAppendWindow();
    void evictPlayedAudio();
  }, [evictPlayedAudio, fillAppendWindow]);

  useEffect(() => {
    windowMaintenanceRef.current = runWindowMaintenance;
  }, [runWindowMaintenance]);

  useEffect(() => {
    if (!streamKey || !mimeType || !audioRef.current) {
      return;
    }
    if (!("MediaSource" in window)) {
      setLastPlayerError("MediaSource is not available in this browser");
      setPlayerState("error");
      return;
    }

    let cancelled = false;
    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    const audio = audioRef.current;

    activeStreamKeyRef.current = streamKey;
    sourceBufferRef.current = null;
    objectUrlRef.current = objectUrl;
    initSegmentAppendedRef.current = false;
    initSegmentPendingRef.current = false;
    appendQueueRef.current = [];
    appendedChunkIndexesRef.current = new Set();
    pendingChunkIndexesRef.current = new Set();
    windowCursorRef.current = 0;
    appendRetryAtRef.current = 0;
    quotaRetriedIndexesRef.current = new Set();
    processingQueueRef.current = false;
    lastPlaybackSnapshotRef.current = {
      paused: true,
      readyState: 0,
      networkState: 0,
      playbackRate: 1,
      bufferedUntilSeconds: 0,
      currentTimeSeconds: 0,
    };
    setBufferedUntilSeconds(0);
    bufferedUntilRef.current = 0;
    setCurrentTimeSeconds(0);
    setIsReady(false);
    setIsStreamPrimed(false);
    isStreamPrimedRef.current = false;
    setIsActuallyPlaying(false);
    setIsWaitingForData(false);
    setLastPlayerError(null);
    setAppendedChunksCount(0);
    setHasEnded(false);
    setIsAutoplayBlocked(false);
    setDiagnostics({
      paused: true,
      readyState: 0,
      networkState: 0,
      playbackRate: 1,
    });
    // A stream rebuild stops the element on purpose; the pause it reports is
    // not an external one (and the reset snapshot below makes it a no-op too).
    pausedByUsRef.current = true;
    wasPlayingRef.current = false;
    safePause(audio);
    // `autoplay` lets the engine continue on its own when the source is
    // replaced (the chapter hand-off), which a hidden page is far more likely
    // to honour than a scripted `play()`.
    audio.preload = "auto";
    audio.autoplay = playIntentRef.current;
    audio.src = objectUrl;
    // Assigning `src` restores `playbackRate` from `defaultPlaybackRate`, so
    // re-assert the listener's speed on the new stream.
    applyPlaybackRate(audio, playbackRateRef.current);

    const handleSourceOpen = async () => {
      try {
        const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
        // Each chunk is packaged as its own fragmented MP4, so we need sequence mode
        // to make MSE place segments back-to-back in append order instead of trusting
        // each fragment's internal timestamps independently.
        sourceBuffer.mode = "sequence";
        sourceBufferRef.current = sourceBuffer;
        if (!cancelled && activeStreamKeyRef.current === streamKey) {
          setIsReady(true);
          setLastPlayerError(null);
          updatePlaybackState(true);
        }
      } catch (error) {
        if (!cancelled) {
          setLastPlayerError(
            readablePlaybackError(error, "Failed to initialize media stream"),
          );
        }
      }
    };

    mediaSource.addEventListener("sourceopen", () => void handleSourceOpen(), {
      once: true,
    });

    return () => {
      cancelled = true;
      activeStreamKeyRef.current = null;
      sourceBufferRef.current = null;
      appendQueueRef.current = [];
      initSegmentAppendedRef.current = false;
      initSegmentPendingRef.current = false;
      appendedChunkIndexesRef.current.clear();
      pendingChunkIndexesRef.current.clear();
      windowCursorRef.current = 0;
      appendRetryAtRef.current = 0;
      quotaRetriedIndexesRef.current.clear();
      processingQueueRef.current = false;
      setIsReady(false);
      setIsStreamPrimed(false);
      isStreamPrimedRef.current = false;
      bufferedUntilRef.current = 0;
      setHasEnded(false);
      setIsAutoplayBlocked(false);
      // The stream being replaced stops the element on purpose. The reset
      // snapshot makes this a no-op for the external-pause rule, but the flag
      // keeps the intent safe if the engine reports the pause late.
      pausedByUsRef.current = true;
      wasPlayingRef.current = false;
      safePause(audio);
      audio.removeAttribute("src");
      safeLoad(audio);
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [mimeType, streamKey, updatePlaybackState]);

  useEffect(() => {
    if (
      !isReady ||
      !streamKey ||
      !initSegmentUrl ||
      !sourceBufferRef.current ||
      initSegmentAppendedRef.current ||
      initSegmentPendingRef.current
    ) {
      return;
    }

    const currentStreamKey = streamKey;
    initSegmentPendingRef.current = true;

    void (async () => {
      try {
        const initBuffer = await fetchBuffer(initSegmentUrl);
        if (
          activeStreamKeyRef.current !== currentStreamKey ||
          !sourceBufferRef.current
        ) {
          return;
        }
        await appendBuffer(sourceBufferRef.current, initBuffer);
        if (activeStreamKeyRef.current !== currentStreamKey) {
          return;
        }
        initSegmentAppendedRef.current = true;
        isStreamPrimedRef.current = true;
        setIsStreamPrimed(true);
        setLastPlayerError(null);
        updatePlaybackState(true);
        fillAppendWindow();
      } catch (error) {
        setLastPlayerError(
          readablePlaybackError(error, "Failed to initialize media stream"),
        );
      } finally {
        initSegmentPendingRef.current = false;
      }
    })();
  }, [
    fillAppendWindow,
    initSegmentUrl,
    isReady,
    streamKey,
    updatePlaybackState,
  ]);

  /**
   * Top the window up whenever the manifest grows (the backend rendered more) or
   * the stream becomes ready. `fillAppendWindow` owns which chunks qualify: it
   * only queues audio inside the lookahead window, never the whole job.
   */
  useEffect(() => {
    if (!isReady || !isStreamPrimed) {
      return;
    }
    fillAppendWindow();
  }, [fillAppendWindow, isReady, isStreamPrimed]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) {
      return;
    }

    const handlePlay = () => {
      wasPlayingRef.current = true;
      pausedByUsRef.current = false;
      setIsActuallyPlaying(true);
      setIsWaitingForData(false);
      setIsAutoplayBlocked(false);
      setLastPlayerError(null);
      setHasEnded(false);
      updatePlaybackState(true);
    };
    const handlePause = () => {
      setIsActuallyPlaying(false);
      // "Waiting for data" describes a producer the listener is waiting on.
      // After a pause there is nobody waiting, and leaving it set kept the
      // status pill on "Buffering…" (and the button spinning) until the next
      // play press.
      setIsWaitingForData(false);
      // A mobile engine pauses the element at the end of an MSE stream instead
      // of firing `ended` (desktop Firefox fires `ended`, which is why the two
      // could disagree). Decide it *here*, from the values as they are right
      // now: the provider's pause handler clears the intent for a terminal job,
      // so a later reconcile tick can no longer tell "the listener paused" from
      // "the stream ran out". Listener order does not matter either way —
      // `playIntentRef` only changes on the next commit.
      const audio = audioRef.current;
      // "At the end" means either nothing left to play ahead, or the element
      // itself reporting it has no future data (readyState below
      // HAVE_FUTURE_DATA) — an engine that pauses at the end can leave a sliver
      // of buffered audio behind it.
      const atRenderedEnd =
        !!audio &&
        audio.currentTime >=
          Math.max(
            0,
            renderedDurationRef.current - TERMINAL_STALL_RANGE_SECONDS,
          ) &&
        (!hasBufferedAhead(audio, getBufferedEnd(audio)) ||
          audio.readyState < 3);
      if (
        audio &&
        atRenderedEnd &&
        isTerminalRef.current &&
        playIntentRef.current &&
        pendingSeekSecondsRef.current === null &&
        renderedDurationRef.current > PLAYABLE_EPSILON_SECONDS
      ) {
        setHasEnded(true);
        setIsWaitingForData(false);
        wasPlayingRef.current = false;
      }
      updatePlaybackState(true);
    };
    const handleWaiting = () => {
      setIsWaitingForData(true);
      setIsActuallyPlaying(false);
      updatePlaybackState(true);
    };
    const handleProgress = () => {
      updatePlaybackState(true);
    };
    const handleTimeUpdate = () => {
      updatePlaybackState(true);
    };
    const handleSeeking = () => {
      updatePlaybackState(true);
    };
    const handleEnded = () => {
      setHasEnded(isTerminal);
      setIsActuallyPlaying(false);
      updatePlaybackState(true);
    };
    const handlePlaying = () => {
      wasPlayingRef.current = true;
      pausedByUsRef.current = false;
      setHasEnded(false);
      setIsActuallyPlaying(true);
      setIsWaitingForData(false);
      setIsAutoplayBlocked(false);
      setLastPlayerError(null);
      // Some engines re-assert the rate around the first audible frame.
      if (audio && playbackRateRef.current !== 1) {
        applyPlaybackRate(audio, playbackRateRef.current);
      }
      updatePlaybackState(true);
    };
    const handleError = () => {
      setIsActuallyPlaying(false);
      setLastPlayerError("Audio playback failed");
      updatePlaybackState(true);
    };
    const handleRateChange = () => {
      // The browser fired a ratechange event, so sync our diagnostics.
      updatePlaybackState(true);
    };

    audio.addEventListener("play", handlePlay);
    audio.addEventListener("pause", handlePause);
    audio.addEventListener("waiting", handleWaiting);
    audio.addEventListener("progress", handleProgress);
    audio.addEventListener("timeupdate", handleTimeUpdate);
    audio.addEventListener("seeking", handleSeeking);
    audio.addEventListener("seeked", handleProgress);
    audio.addEventListener("ended", handleEnded);
    audio.addEventListener("playing", handlePlaying);
    audio.addEventListener("error", handleError);
    audio.addEventListener("ratechange", handleRateChange);

    return () => {
      audio.removeEventListener("play", handlePlay);
      audio.removeEventListener("pause", handlePause);
      audio.removeEventListener("waiting", handleWaiting);
      audio.removeEventListener("progress", handleProgress);
      audio.removeEventListener("timeupdate", handleTimeUpdate);
      audio.removeEventListener("seeking", handleSeeking);
      audio.removeEventListener("seeked", handleProgress);
      audio.removeEventListener("ended", handleEnded);
      audio.removeEventListener("playing", handlePlaying);
      audio.removeEventListener("error", handleError);
      audio.removeEventListener("ratechange", handleRateChange);
    };
  }, [isTerminal, updatePlaybackState]);

  useEffect(() => {
    if (!playIntent && !isActuallyPlaying && !isWaitingForData) {
      return;
    }

    let frameId = 0;
    const tick = () => {
      updatePlaybackState();
      frameId = window.requestAnimationFrame(tick);
    };

    frameId = window.requestAnimationFrame(tick);
    // The heartbeat is what keeps end detection, the auto-advance decision and
    // the streaming window alive while the page is hidden (see the constant).
    const heartbeatId = window.setInterval(
      () => updatePlaybackState(),
      PLAYBACK_HEARTBEAT_MS,
    );
    return () => {
      window.cancelAnimationFrame(frameId);
      window.clearInterval(heartbeatId);
    };
  }, [isActuallyPlaying, isWaitingForData, playIntent, updatePlaybackState]);

  const scheduleAutoPlayRetry = useCallback(() => {
    if (autoPlayAttemptsRef.current >= AUTO_PLAY_MAX_RETRIES) {
      // Out of budget: this needs the listener now (a real autoplay block, or
      // an OS that will not give the audio back).
      setIsAutoplayBlocked(true);
      setLastPlayerError("Playback blocked by browser; press play to resume.");
      return;
    }
    const delay = Math.min(
      AUTO_PLAY_RETRY_BASE_MS * 2 ** autoPlayAttemptsRef.current,
      AUTO_PLAY_RETRY_MAX_MS,
    );
    autoPlayAttemptsRef.current += 1;
    if (autoPlayTimerRef.current !== null) {
      window.clearTimeout(autoPlayTimerRef.current);
    }
    autoPlayTimerRef.current = window.setTimeout(() => {
      autoPlayTimerRef.current = null;
      setAutoPlayAttempt((attempt) => attempt + 1);
    }, delay);
  }, []);

  useEffect(() => {
    if (!playIntent || isAutoplayBlocked || pendingSeekTargetSeconds !== null) {
      return;
    }
    const audio = audioRef.current;
    if (!audio || !isReady || !isStreamPrimed) {
      return;
    }
    if (!hasBufferedAhead(audio, bufferedUntilSeconds)) {
      return;
    }
    if (!audio.paused && !isWaitingForData) {
      return;
    }
    void attemptPlay("auto").then((outcome) => {
      if (outcome === "played") {
        autoPlayAttemptsRef.current = 0;
        return;
      }
      // `failed` is a media error the listener has to see; only a refusal is
      // worth retrying, and a background hand-off is usually refused at first.
      if (outcome === "refused") scheduleAutoPlayRetry();
    });
  }, [
    attemptPlay,
    autoPlayAttempt,
    bufferedUntilSeconds,
    isAutoplayBlocked,
    isReady,
    isStreamPrimed,
    isWaitingForData,
    playIntent,
    pendingSeekTargetSeconds,
    scheduleAutoPlayRetry,
  ]);

  // Coming back to the foreground is a fresh chance: a refusal that happened
  // while hidden says nothing about now, and a suspended stream can resume.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      autoPlayAttemptsRef.current = 0;
      setIsAutoplayBlocked(false);
      setAutoPlayAttempt((attempt) => attempt + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (autoPlayTimerRef.current !== null) {
        window.clearTimeout(autoPlayTimerRef.current);
        autoPlayTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (lastPlayerError) {
      setPlayerState("error");
      return;
    }
    // `hasEnded` is the authoritative end signal (it also covers an engine that
    // stopped a little short of the manifest duration), so it wins over the
    // "playhead is at the very end" inference below.
    if (hasEnded && isTerminal) {
      setPlayerState("ended");
      return;
    }
    if (
      isTerminal &&
      renderedDurationSeconds > PLAYABLE_EPSILON_SECONDS &&
      currentTimeSeconds >=
        Math.max(0, renderedDurationSeconds - PLAYABLE_EPSILON_SECONDS) &&
      !isActuallyPlaying
    ) {
      setPlayerState("ended");
      return;
    }
    if (playIntent) {
      if (
        !isStreamPrimed ||
        renderedDurationSeconds <= PLAYABLE_EPSILON_SECONDS
      ) {
        setPlayerState("waiting_for_first_chunk");
        return;
      }
      const stalledAtRenderedBoundary = isStoppedAtRenderedBoundary(
        {
          bufferedUntilSeconds,
          currentTimeSeconds,
          paused: diagnostics.paused,
          readyState: diagnostics.readyState,
          networkState: diagnostics.networkState,
          playbackRate: diagnostics.playbackRate,
        },
        lastPlaybackSnapshotRef.current,
        true,
        isTerminal,
        renderedDurationSeconds,
      );
      if (isWaitingForData || stalledAtRenderedBoundary) {
        if (!isWaitingForData && stalledAtRenderedBoundary) {
          setIsWaitingForData(true);
        }
        setPlayerState(
          currentTimeSeconds <= PLAYABLE_EPSILON_SECONDS
            ? "waiting_for_first_chunk"
            : "stalled_waiting_for_next_chunk",
        );
        return;
      }
      if (isActuallyPlaying) {
        setPlayerState("playing");
        return;
      }
      if (
        bufferedUntilSeconds <=
        currentTimeSeconds + PLAYABLE_EPSILON_SECONDS
      ) {
        setPlayerState("ready_paused");
        return;
      }
      setPlayerState("ready_paused");
      return;
    }
    if (streamKey && !isStreamPrimed) {
      setPlayerState("priming");
      return;
    }
    if (isStreamPrimed && renderedDurationSeconds > PLAYABLE_EPSILON_SECONDS) {
      setPlayerState("ready_paused");
      return;
    }
    setPlayerState("idle");
  }, [
    bufferedUntilSeconds,
    currentTimeSeconds,
    diagnostics.networkState,
    diagnostics.paused,
    diagnostics.playbackRate,
    diagnostics.readyState,
    hasEnded,
    isActuallyPlaying,
    isStreamPrimed,
    isTerminal,
    isWaitingForData,
    lastPlayerError,
    playIntent,
    renderedDurationSeconds,
    streamKey,
  ]);

  const requestUserGesturePlay = useCallback(async () => {
    const played = await attemptPlay("user");
    if (!played) {
      updatePlaybackState(true);
    }
    return played;
  }, [attemptPlay, updatePlaybackState]);

  const pausePlayback = useCallback(() => {
    // The flag is consumed by the paused snapshot the very next line reads (or
    // by the pause event, whichever lands first), so it can never go stale and
    // swallow a later external pause.
    pausedByUsRef.current = true;
    audioRef.current?.pause();
    updatePlaybackState(true);
  }, [updatePlaybackState]);

  const setPlaybackRate = useCallback((rate: number) => {
    const clampedRate = Math.max(0.05, rate);
    const audio = audioRef.current;
    if (audio) applyPlaybackRate(audio, clampedRate);
    playbackRateRef.current = clampedRate;
    setPlaybackRateState(clampedRate);
  }, []);

  // Keep the element in sync with the rate state. This exists for ordering, not
  // for enforcement: the element can be created or re-sourced after the rate is
  // chosen (a reader opened with a stored preference), and the layout effect runs
  // before paint so the first audible frame is already at the right speed.
  useLayoutEffect(() => {
    const audio = audioRef.current;
    if (!audio) {
      return;
    }
    applyPlaybackRate(audio, playbackRate);
  }, [playbackRate]);

  const seekToSeconds = useCallback(
    (targetSeconds: number) => {
      const audio = audioRef.current;
      if (!audio) {
        return 0;
      }
      const cappedTarget = Math.min(targetSeconds, renderedDurationSeconds);
      const clampedTarget = clampToBuffered(audio, cappedTarget);
      audio.currentTime = clampedTarget;
      setHasEnded(false);
      updatePlaybackState(true);
      return clampedTarget;
    },
    [renderedDurationSeconds, updatePlaybackState],
  );

  /**
   * Whether the current stream already holds this position.
   *
   * The reader uses it to choose between an in-stream seek and reopening the
   * stream: once played audio has been evicted, MSE in `sequence` mode cannot
   * seek back into it, so the only correct move is a rebuild at that chunk.
   */
  const isSecondsLoaded = useCallback((targetSeconds: number) => {
    return isSecondsBuffered(
      getBufferedRanges(audioRef.current),
      targetSeconds,
    );
  }, []);

  /**
   * True when the position is *behind* the retained audio — played and evicted,
   * i.e. unreachable without reopening the stream. Positions ahead of the
   * buffered end are reachable: the window appends forward to them.
   */
  const isSecondsBehindRetainedAudio = useCallback((targetSeconds: number) => {
    return isSecondsEvicted(getBufferedRanges(audioRef.current), targetSeconds);
  }, []);

  /**
   * Seek inside the retained window. Returns the applied position, or `null`
   * when the target is not buffered — the caller then decides whether to wait
   * for the appending window (target ahead) or rebuild the stream (target
   * behind the retained audio) instead of being silently clamped.
   */
  const seekWithinBuffered = useCallback(
    (targetSeconds: number) => {
      const cappedTarget = Math.min(
        Math.max(0, targetSeconds),
        renderedDurationSeconds,
      );
      if (!isSecondsLoaded(cappedTarget)) {
        return null;
      }
      return seekToSeconds(cappedTarget);
    },
    [isSecondsLoaded, renderedDurationSeconds, seekToSeconds],
  );

  // Applies a pending seek (from a timeline click/drag) once the *current*
  // stream is primed and buffered past the target. This lives inside the hook
  // — not the reader — because it must run after the stream-reset effect
  // within the same commit: that reset updates isStreamPrimedRef and
  // bufferedUntilRef synchronously, so a pending seek is never applied against
  // stale (previous anchor's) stream state. The stale-state race previously
  // consumed the pending seek on the first click of a different chunk and
  // left the playhead at the start of the newly anchored chunk.
  useEffect(() => {
    if (pendingSeekTargetSeconds === null) {
      lastAppliedPendingSeekRef.current = null;
      return;
    }
    if (lastAppliedPendingSeekRef.current === pendingSeekTargetSeconds) {
      return;
    }
    if (!isStreamPrimedRef.current || renderedDurationSeconds <= 0) {
      return;
    }
    if (pendingSeekTargetSeconds > bufferedUntilRef.current) {
      return;
    }
    // The window may have evicted the front, so "buffered up to here" is not
    // enough: the target itself has to be inside a buffered range.
    if (!isSecondsLoaded(pendingSeekTargetSeconds)) {
      return;
    }
    seekToSeconds(Math.min(pendingSeekTargetSeconds, renderedDurationSeconds));
    lastAppliedPendingSeekRef.current = pendingSeekTargetSeconds;
    onSeekApplied?.();
  }, [
    bufferedUntilSeconds,
    isSecondsLoaded,
    isStreamPrimed,
    onSeekApplied,
    pendingSeekTargetSeconds,
    renderedDurationSeconds,
    seekToSeconds,
  ]);

  return {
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
  };
}
