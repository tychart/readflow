import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Navigate,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { useShallow } from "zustand/shallow";

import { ChunkConveyor } from "../../components/ChunkConveyor";
import { Playbar } from "../../components/Playbar";
import { ReaderDock } from "../../components/ReaderDock";
import { ReaderSettingsMenu } from "../../components/ReaderSettingsMenu";
import { useAppBootstrap } from "../../hooks/useAppBootstrap";
import { useChunkWaveforms } from "../../hooks/useChunkWaveforms";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePlaybackShortcuts } from "../../hooks/usePlaybackShortcuts";
import {
  useReaderMotion,
  useReaderSettings,
} from "../../hooks/useReaderSettings";
import { useRuntimeStatus } from "../../hooks/useRuntimeStatus";
import { useScrollProgressVar } from "../../hooks/useScrollProgress";
import { ApiError, api } from "../../lib/api";
import { modelLabel } from "../../lib/models";
import { isAtJobEnd } from "../../player/auto-advance";
import { loadJobIntoPlayer } from "../../player/load";
import {
  playerIsSecondsBehindRetainedAudio,
  playerIsSecondsLoaded,
  playerPause,
  playerRequestGesture,
  playerSeekToSeconds,
  playerSeekWithinBuffered,
  setViewedJobId,
  usePlayerStore,
} from "../../player/player-store";
import {
  resetReaderSettings,
  setReaderSettings,
} from "../../state/reader-settings";
import { setReaderTitle } from "../../state/reader-title";
import { useAppStore } from "../../state/store";
import type {
  Chunk,
  DownloadFormatName,
  JobDetail,
  JobManifest,
  JobProgress,
} from "../../types/api";
import type { TimelineSlotData } from "../../types/timeline";
import { getChunkText, isTerminalStatus } from "./chunk-utils";
import { JobStepper } from "./JobStepper";
import { ReaderEndCard } from "./ReaderEndCard";
import { ReaderFollowButton } from "./ReaderFollowButton";
import { ReaderReadMenu } from "./ReaderReadMenu";
import { ReaderSidebar } from "./ReaderSidebar";
import { ReaderContent, ReaderTextBody } from "./ReaderText";
import { RenderingStallBanner } from "./RenderingStallBanner";
import { RenderToEndButton } from "./RenderToEndButton";
import {
  buildManifestFromPatch,
  buildStreamManifest,
  chunkIndexAtSeconds,
  chunkStartSeconds,
  deriveActiveChunkProgress,
  deriveActiveChunks,
  deriveActiveVersionMap,
  derivePlaybackModel,
  deriveTimelineSlots,
  mergeJobPatch,
  mergeKnownChunks,
  type StreamEventMeta,
  type StreamEventPayload,
  skipTargetSeconds,
} from "./reader-model";
import { buildReaderTextSegments } from "./reader-text";
import { isRenderingStalled } from "./transport";
import { UpNextChip } from "./UpNextChip";
import { useReaderFollow } from "./useReaderFollow";

/* ── Constants ────────────────────────────────────────────── */

const READER_POLL_INTERVAL_MS = 2_000;
/** How many times the reader retries a failed initial load before surfacing the
 *  error. A WebSocket reconnect resets the budget (see the reconnect effect). */
const INITIAL_LOAD_MAX_RETRIES = 5;
/** How often the reader re-checks whether rendering has stalled. */
const RENDER_STALL_POLL_MS = 5_000;

/* ── Store state type ─────────────────────────────────────── */

interface ReaderPageStoreState {
  lastEvent: ReturnType<typeof useAppStore.getState>["lastEvent"];
  websocketStatus: ReturnType<typeof useAppStore.getState>["websocketStatus"];
  isSocketStale: ReturnType<typeof useAppStore.getState>["isSocketStale"];
  voices: ReturnType<typeof useAppStore.getState>["voices"];
}

interface QueuedReaderRefresh {
  jobId: string;
  reason: string;
  showLoading: boolean;
}

/* ── Component ────────────────────────────────────────────── */

export function ReaderPage() {
  const { jobId = "" } = useParams();
  const { lastEvent, websocketStatus, isSocketStale, voices } = useAppStore(
    useShallow(
      (state): ReaderPageStoreState => ({
        lastEvent: state.lastEvent,
        websocketStatus: state.websocketStatus,
        isSocketStale: state.isSocketStale,
        voices: state.voices,
      }),
    ),
  );

  const [job, setJob] = useState<JobDetail | null>(null);
  const [manifest, setManifest] = useState<JobManifest | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The id of a job the backend confirmed is gone (404). Stored as the id — not
  // a boolean — so navigating to a different job id clears it during render
  // instead of needing an effect.
  const [missingJobId, setMissingJobId] = useState<string | null>(null);
  const isMissingJob = missingJobId === jobId;
  // Counts fallback retries of a failed initial load; bounded so a genuinely
  // dead backend surfaces an error instead of being polled forever.
  const [loadRetryAttempt, setLoadRetryAttempt] = useState(0);
  // The player keeps its own job; this page only shows a document. Any chapter
  // can be read while a different one plays, so nothing on this page may touch
  // the player unless this document *is* the loaded one.
  const playerJobId = usePlayerStore((state) => state.job?.id ?? null);
  const isPlaybackJob = playerJobId === jobId;
  const playbackState = usePlayerStore(
    useShallow((state) => ({
      anchorIndex: state.anchorIndex,
      hasEnded: state.hasEnded,
      lastSyncError: state.lastSyncError,
      pendingSeekJobSeconds: state.pendingSeekJobSeconds,
      playIntent: state.playIntent,
    })),
  );
  const playIntent = isPlaybackJob && playbackState.playIntent;
  const hasEnded = isPlaybackJob && playbackState.hasEnded;
  const playbackAnchorIndex = isPlaybackJob ? playbackState.anchorIndex : 0;
  const seekOverride = isPlaybackJob
    ? playbackState.pendingSeekJobSeconds
    : null;
  const lastPlaybackSyncError = isPlaybackJob
    ? playbackState.lastSyncError
    : null;

  const setPlayIntent = usePlayerStore((state) => state.setPlayIntent);
  const setPlaybackAnchorIndex = usePlayerStore(
    (state) => state.setAnchorIndex,
  );
  // Bumped when a seek targets audio the player no longer holds (evicted behind
  // the retained window, or not fetched yet) *without* changing the anchor, so
  // the player reopens the SourceBuffer instead of clamping to loaded audio.
  const restartStream = usePlayerStore((state) => state.restartStream);
  const [lastRefreshAt, setLastRefreshAt] = useState<number | null>(null);
  const [lastRefreshReason, setLastRefreshReason] = useState("initial");

  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isRenderingToEnd, setIsRenderingToEnd] = useState(false);
  const [editingChunkIndex, setEditingChunkIndex] = useState<number | null>(
    null,
  );
  const [editText, setEditText] = useState("");
  const [reprocessingChunkIndex, setReprocessingChunkIndex] = useState<
    number | null
  >(null);
  const [reprocessError, setReprocessError] = useState<string | null>(null);
  const setSeekOverride = usePlayerStore((state) => state.requestSeek);

  // ── Responsive chrome ───────────────────────────────────
  // The first render derives from `window.innerWidth` because jsdom reports
  // every media query as non-matching; the live query takes over after mount.
  const hasWindow = typeof window !== "undefined";
  const isLargeScreen = useMediaQuery(
    "(min-width: 1024px)",
    hasWindow ? window.innerWidth >= 1024 : true,
  );
  const isPhoneViewport = useMediaQuery(
    "(max-width: 767px)",
    hasWindow ? window.innerWidth < 768 : false,
  );

  const [sidebarOpen, setSidebarOpen] = useState(isLargeScreen);

  // The sidebar is inline on large screens and an overlay below them. Only an
  // actual breakpoint change moves it, so a manual toggle survives re-renders.
  const previousIsLargeScreenRef = useRef(isLargeScreen);
  useEffect(() => {
    if (previousIsLargeScreenRef.current === isLargeScreen) return;
    previousIsLargeScreenRef.current = isLargeScreen;
    setSidebarOpen(isLargeScreen);
  }, [isLargeScreen]);

  const toggleSidebar = useCallback(() => setSidebarOpen((prev) => !prev), []);
  const openSidebar = useCallback(() => setSidebarOpen(true), []);

  const refreshRequestIdRef = useRef(0);
  const lastAppliedRequestIdRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const queuedRefreshRef = useRef<QueuedReaderRefresh | null>(null);
  const currentJobIdRef = useRef(jobId);
  currentJobIdRef.current = jobId;
  const eventRefreshTimerRef = useRef<number | null>(null);
  const previousSocketStatusRef = useRef(websocketStatus);

  const isJobTerminal = isTerminalStatus(job?.status);
  const jobFolderId = job?.folder_id;
  const jobNextId = job?.next_job_id;
  useAppBootstrap(!loading && !!job && !isJobTerminal);

  // ── Header title ────────────────────────────────────────
  // The app header lives in the shell, a sibling of this page, so the job title
  // travels through a tiny external store rather than a prop. It is published
  // here (the only place that loaded the job) and cleared on unmount; keeping
  // the clear in its own effect avoids the null flash a cleanup+set pair would
  // produce every time the title itself changes.
  useEffect(() => {
    setReaderTitle(job && job.id === jobId ? job.title : null);
  }, [job, jobId]);

  useEffect(() => () => setReaderTitle(null), []);

  // Published for auto-advance: the route follows the audio only when it was
  // showing the chapter that just finished.
  useEffect(() => {
    setViewedJobId(jobId);
    return () => setViewedJobId(null);
  }, [jobId]);

  // Device-local reader preferences (jump controls, conveyor, motion).
  const settings = useReaderSettings();
  const motion = useReaderMotion();

  // ── Derived data ────────────────────────────────────────
  const knownChunks = useMemo(
    () => mergeKnownChunks(job, manifest),
    [job, manifest],
  );
  const activeVersions = useMemo(
    () => deriveActiveVersionMap(knownChunks, job?.active_chunk_version),
    [job?.active_chunk_version, knownChunks],
  );

  useEffect(() => {
    // The anchor belongs to the player's document, not to this page.
    if (!isPlaybackJob) return;
    if (knownChunks.length === 0) {
      if (playbackAnchorIndex !== 0) setPlaybackAnchorIndex(0, 0);
      return;
    }
    if (!knownChunks.some((c) => c.index === playbackAnchorIndex)) {
      const index = knownChunks[0]?.index ?? 0;
      setPlaybackAnchorIndex(index, chunkStartSeconds(knownChunks, index));
    }
  }, [isPlaybackJob, knownChunks, playbackAnchorIndex, setPlaybackAnchorIndex]);

  const activeChunks = useMemo(
    () => deriveActiveChunks(knownChunks, activeVersions),
    [knownChunks, activeVersions],
  );

  const playbackModel = useMemo(
    () =>
      derivePlaybackModel(
        knownChunks,
        activeChunks,
        activeVersions,
        playbackAnchorIndex,
      ),
    [knownChunks, activeChunks, activeVersions, playbackAnchorIndex],
  );

  const {
    contiguousReadyChunks,
    expectedNextChunkIndex,
    downloadableChunks,
    knownDurationSeconds,
    anchorOffsetSeconds: anchorOffset,
  } = playbackModel;

  // A job whose model isn't the resident one is waiting behind another model's
  // queue (a model swap is a full GPU reload). Show that proactively instead
  // of only when playback finally runs dry.
  const runtimeStatus = useRuntimeStatus();
  const residentModelId = runtimeStatus?.resident_model_id ?? null;
  const residentVoiceId = runtimeStatus?.resident_voice_id ?? null;
  const waitingOnModel =
    !isJobTerminal &&
    !!job &&
    !!residentModelId &&
    job.model_id !== residentModelId &&
    expectedNextChunkIndex !== null;
  const residentVoiceLabel =
    voices.find((voice) => voice.id === residentVoiceId)?.display_name ??
    residentVoiceId ??
    "";

  // Hand the document to the app-level player.
  //
  // Nothing here writes to the player unconditionally: loading a chapter is
  // what makes it the listening document, and the reader must be able to browse
  // a chapter while another one keeps playing. The one exception is an **idle**
  // player: opening a chapter when nothing is loaded (a fresh page, a deep
  // link, a library row) adopts it, so the play button already points at the
  // saved position. Once something is loaded, this route is only a document.
  const adoptedJobRef = useRef<string | null>(null);
  useEffect(() => {
    if (!job || job.id !== jobId || !manifest) return;
    if (adoptedJobRef.current === job.id) return;
    if (usePlayerStore.getState().job !== null) return;
    adoptedJobRef.current = job.id;
    void loadJobIntoPlayer(job.id, {
      autoplay: false,
      preloaded: { detail: job, manifest },
    });
  }, [job, jobId, manifest]);

  // Keep the loaded job's *metadata* fresh while it plays. The player's
  // end-of-job and auto-advance rules read `isTerminal` and `nextJobId` from
  // it, and a job becomes terminal while it is loaded. `openJob` for the same
  // id keeps the stream untouched and only refreshes these fields.
  useEffect(() => {
    if (!job || job.id !== jobId || !isPlaybackJob) return;
    usePlayerStore.getState().openJob({
      id: job.id,
      title: job.title,
      isTerminal: isJobTerminal,
      audioEpoch: job.audio_epoch,
      folderId: job.folder_id ?? null,
      nextJobId: job.next_job_id ?? null,
      previousJobId: job.previous_job_id ?? null,
    });
  }, [isJobTerminal, isPlaybackJob, job, jobId]);

  // Keep the open stream in step with the document while the scheduler writes
  // more chunks. Gated on `isPlaybackJob`: this is the only writer of the
  // stream's manifest, so it must never push another chapter's audio into it.
  useEffect(() => {
    if (!isPlaybackJob) return;
    usePlayerStore.getState().setSource({
      manifest: buildStreamManifest(manifest, contiguousReadyChunks),
      anchorIndex: playbackAnchorIndex,
      anchorOffsetSeconds: anchorOffset,
      durationSeconds: knownDurationSeconds,
    });
  }, [
    anchorOffset,
    contiguousReadyChunks,
    isPlaybackJob,
    knownDurationSeconds,
    manifest,
    playbackAnchorIndex,
  ]);

  // A different job starts at the top of the page. Without this the browser
  // keeps the previous scroll offset, so opening the reader from a scrolled
  // library — or auto-advancing from the end of the previous book — lands the
  // listener in the middle of a document they have not read yet.
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [jobId]);

  // Restore the saved position once per *load* (see `loadJobIntoPlayer`). It
  // is not a render-time concern any more: opening a chapter without playing
  // it must not move the listener's audio.

  // Listening state is server-derived; the reader only mirrors what came back.
  const heardList = job?.progress?.heard_chunks;
  const heardIndexes = useMemo(() => new Set(heardList ?? []), [heardList]);

  const applyProgress = useCallback((progress: JobProgress) => {
    setJob((previous) => (previous ? { ...previous, progress } : previous));
  }, []);

  const handleMarkAll = useCallback(
    async (read: boolean) => {
      if (!job) return;
      try {
        const response = await api.markJobRead(job.id, read);
        applyProgress(response.progress);
        setError(null);
      } catch (markError) {
        setError(
          markError instanceof Error
            ? markError.message
            : "Unable to update listening state",
        );
      }
    },
    [applyProgress, job],
  );

  const handleMarkChunk = useCallback(
    async (chunkIndex: number, heard: boolean) => {
      if (!job) return;
      try {
        const response = await api.setChunkHeard(job.id, chunkIndex, heard);
        applyProgress(response.progress);
        setError(null);
      } catch (markError) {
        setError(
          markError instanceof Error
            ? markError.message
            : "Unable to update chunk listening state",
        );
      }
    },
    [applyProgress, job],
  );

  const handleMarkFrom = useCallback(
    async (chunkIndex: number, read: boolean) => {
      if (!job) return;
      try {
        const response = await api.markJobRead(job.id, read, chunkIndex);
        applyProgress(response.progress);
        setError(null);
      } catch (markError) {
        setError(
          markError instanceof Error
            ? markError.message
            : "Unable to update listening state",
        );
      }
    },
    [applyProgress, job],
  );

  const canDownloadRenderedAudio = downloadableChunks.length > 0;
  const isDownloadComplete =
    !!job &&
    isJobTerminal &&
    downloadableChunks.length > 0 &&
    downloadableChunks.length === knownChunks.length;

  // Player outputs are owned by the app-level provider; the reader is a
  // consumer. Select them shallowly so a playback tick only re-renders this
  // page, not unrelated routes.
  const player = usePlayerStore(
    useShallow((state) => ({
      appendedChunksCount: state.appendedChunksCount,
      bufferedUntilSeconds: state.bufferedUntilSeconds,
      currentTimeSeconds: state.currentTimeSeconds,
      diagnostics: state.diagnostics,
      isActuallyPlaying: state.isActuallyPlaying,
      isAutoplayBlocked: state.isAutoplayBlocked,
      isLoadingAudio: state.isLoadingAudio,
      isStreamPrimed: state.isStreamPrimed,
      isWaitingForData: state.isWaitingForData,
      lastPlayerError: state.lastPlayerError,
      playbackRate: state.playbackRate,
      playerState: state.playerState,
      renderedDurationSeconds: state.renderedDurationSeconds,
    })),
  );
  // Gated on `isPlaybackJob`: every value below describes the audio of *this*
  // document, so when another chapter is playing they must read as empty rather
  // than as the other chapter's transport.
  const appendedChunksCount = isPlaybackJob ? player.appendedChunksCount : 0;
  const bufferedUntilSeconds = isPlaybackJob ? player.bufferedUntilSeconds : 0;
  const currentTimeSeconds = isPlaybackJob ? player.currentTimeSeconds : 0;
  const diagnostics = player.diagnostics;
  const isActuallyPlaying = isPlaybackJob && player.isActuallyPlaying;
  const isAutoplayBlocked = isPlaybackJob && player.isAutoplayBlocked;
  const isLoadingAudio = isPlaybackJob && player.isLoadingAudio;
  const isStreamPrimed = isPlaybackJob && player.isStreamPrimed;
  const isWaitingForData = isPlaybackJob && player.isWaitingForData;
  const lastPlayerError = isPlaybackJob ? player.lastPlayerError : null;
  const playerState = isPlaybackJob ? player.playerState : "idle";
  const playbackRate = player.playbackRate;
  const renderedDurationSeconds = isPlaybackJob
    ? player.renderedDurationSeconds
    : 0;
  const setPlaybackRate = usePlayerStore((state) => state.setPlaybackRate);

  // ── Render-stall detection ──────────────────────────────
  // The player can sit in "waiting for data" forever if the backend stops
  // producing; tracking when the last chunk arrived lets the UI tell "slow"
  // apart from "stopped" and offer a retry instead of spinning silently.
  const writtenChunkCount = activeChunks.reduce(
    (count, chunk) => (chunk.status === "written" ? count + 1 : count),
    0,
  );
  const lastChunkAtRef = useRef(Date.now());
  useEffect(() => {
    lastChunkAtRef.current = Date.now();
  }, [writtenChunkCount, jobId]);
  const [, forceStallTick] = useState(0);
  useEffect(() => {
    if (!playIntent || isJobTerminal) return;
    const id = window.setInterval(
      () => forceStallTick((tick) => tick + 1),
      RENDER_STALL_POLL_MS,
    );
    return () => window.clearInterval(id);
  }, [playIntent, isJobTerminal]);
  const secondsSinceChunk = (Date.now() - lastChunkAtRef.current) / 1000;
  const renderingStalled = isRenderingStalled(
    { isJobTerminal, playIntent, isWaitingForData },
    secondsSinceChunk,
  );
  const [stallDismissed, setStallDismissed] = useState(false);
  useEffect(() => {
    // A recovered producer clears the dismissal so a later stall is shown again.
    if (!renderingStalled) setStallDismissed(false);
  }, [renderingStalled]);
  const [isRetryingStall, setIsRetryingStall] = useState(false);

  const activeProgress = useMemo(
    () =>
      isPlaybackJob
        ? deriveActiveChunkProgress(contiguousReadyChunks, currentTimeSeconds)
        : // Another chapter is playing, so this document has no spoken point.
          {
            activeChunkIndex: null,
            fillByIndex: new Map<number, number>(),
            playedIndexes: new Set<number>(),
          },
    [contiguousReadyChunks, currentTimeSeconds, isPlaybackJob],
  );

  /**
   * Chunk *states* only change when the playhead crosses a chunk boundary; the
   * per-chunk fill inside `activeProgress` changes on every playback tick.
   *
   * Everything downstream that only needs states — the timeline slots and the
   * reader text — is keyed on this signature instead of the progress object, so
   * the 20Hz playback tick does not reconcile every chunk block and every
   * timeline slot in the document. That reconciliation was measured at ~22ms per
   * tick on a 300-chunk document (reader drops to ~26fps), and it is the same
   * kind of work even for a small document whose chunks are long.
   */
  const chunkStateSignature = `${activeProgress.activeChunkIndex ?? "none"}:${activeProgress.playedIndexes.size}`;
  // Identity follows chunkStateSignature: the set is the run's prefix, so
  // (active index, size) determines it exactly.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see comment above.
  const playedIndexes = useMemo(
    () => activeProgress.playedIndexes,
    [chunkStateSignature],
  );

  // Static waveform peaks for the playbar, fetched from the backend per chunk.
  // Updates automatically as chunks arrive or are reprocessed.
  const waveforms = useChunkWaveforms(activeChunks);

  // ── Timeline slots (for WaveformTimeline) ───────────────
  // States only, keyed on the signature rather than the per-tick progress.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see chunkStateSignature.
  const timelineSlots = useMemo<TimelineSlotData[]>(
    () =>
      deriveTimelineSlots(
        activeChunks,
        playbackModel,
        activeProgress,
        playbackAnchorIndex,
      ),
    [activeChunks, playbackModel, playbackAnchorIndex, chunkStateSignature],
  );

  const detailSlot = useMemo(() => {
    const targetIndex = activeProgress.activeChunkIndex;
    if (targetIndex === null) return null;
    return activeChunks.find((c) => c.index === targetIndex) ?? null;
  }, [activeProgress.activeChunkIndex, activeChunks]);
  const activeChunkProgress =
    activeProgress.activeChunkIndex === null
      ? 0
      : (activeProgress.fillByIndex.get(activeProgress.activeChunkIndex) ?? 0) /
        100;

  const shouldUsePollingFallback =
    !!job &&
    !isTerminalStatus(job.status) &&
    // WebSockets are the low-latency path, not the source of truth. While the
    // listener is starved, reconcile even if a mobile browser still reports an
    // OPEN socket: a backgrounded tab can miss frames without receiving close.
    (websocketStatus !== "open" ||
      isSocketStale ||
      (playIntent && isWaitingForData));

  // ── Effects ─────────────────────────────────────────────
  const refreshReaderState = useCallback(
    async (
      reason: string,
      showLoading = false,
      targetJobId = currentJobIdRef.current,
    ) => {
      if (!targetJobId) return;
      if (refreshInFlightRef.current) {
        // The component stays mounted while routes change. Remember the latest
        // request *and its owner* so a refresh queued for job A cannot fetch
        // and apply over job B after navigation.
        queuedRefreshRef.current = { reason, showLoading, jobId: targetJobId };
        return refreshInFlightRef.current;
      }
      if (showLoading) setLoading(true);
      const requestId = ++refreshRequestIdRef.current;
      let task: Promise<void>;
      task = Promise.all([
        api.getJob(targetJobId),
        api.getManifest(targetJobId),
      ])
        .then(([nextJob, nextManifest]) => {
          if (
            targetJobId !== currentJobIdRef.current ||
            requestId < lastAppliedRequestIdRef.current
          ) {
            return;
          }
          lastAppliedRequestIdRef.current = requestId;
          setJob(nextJob);
          setManifest(nextManifest);
          setError(null);
          setLastRefreshAt(Date.now());
          setLastRefreshReason(reason);
        })
        .catch((loadError) => {
          if (targetJobId !== currentJobIdRef.current) return;
          if (loadError instanceof ApiError && loadError.status === 404) {
            setMissingJobId(targetJobId);
            return;
          }
          setError(
            loadError instanceof Error
              ? loadError.message
              : "Unable to refresh reader state",
          );
        })
        .finally(async () => {
          // A newer route request may have taken ownership while this network
          // request was settling. It alone may drain the queued refresh.
          if (refreshInFlightRef.current !== task) return;
          refreshInFlightRef.current = null;
          if (showLoading) setLoading(false);
          const queuedRefresh = queuedRefreshRef.current;
          queuedRefreshRef.current = null;
          if (queuedRefresh) {
            await refreshReaderState(
              queuedRefresh.reason,
              queuedRefresh.showLoading,
              queuedRefresh.jobId,
            );
          }
        });
      refreshInFlightRef.current = task;
      return task;
    },
    [],
  );

  /**
   * Apply a job patch from a WebSocket event or a mutation response, keeping the
   * loaded detail intact. Per-chunk events carry one chunk (`payload.chunk`);
   * `job_updated` and the voice/reprocess endpoints still carry full detail.
   *
   * A patch is only applied to the detail it describes. Navigating between jobs
   * keeps the previous detail mounted until the next fetch lands, so without
   * this guard a patch for the *incoming* job could be merged into the outgoing
   * one (hybrid detail, wrong chunks) for a render or two.
   */
  const applyJobPatch = useCallback(
    (
      patch: StreamEventPayload["job"],
      chunk?: Chunk,
      meta: StreamEventMeta = {},
    ) => {
      if (!patch || patch.id !== jobId) return;
      setJob((prev) =>
        prev && prev.id === patch.id ? mergeJobPatch(prev, patch, chunk) : prev,
      );
      setManifest((prev) => buildManifestFromPatch(prev, patch, chunk, meta));
    },
    [jobId],
  );

  useEffect(() => {
    void refreshReaderState("initial", true, jobId);
  }, [jobId, refreshReaderState]);

  // A phone can miss the final WebSocket/library update while it is backgrounded
  // or waking. If playback has ended but the terminal job still has no known
  // successor, reconcile once so a newly available folder neighbour can still
  // trigger auto-advance. The job id keeps this from polling repeatedly after
  // the reconciliation returns the same folder shape.
  useEffect(() => {
    if (!hasEnded || !jobId || !isJobTerminal || !jobFolderId || jobNextId) {
      return;
    }
    void refreshReaderState("playback-ended");
  }, [
    hasEnded,
    isJobTerminal,
    jobFolderId,
    jobId,
    jobNextId,
    refreshReaderState,
  ]);

  // Browsers are allowed to suspend a backgrounded tab and its WebSocket. When
  // it becomes visible again, fetch the authoritative detail + manifest instead
  // of waiting for a socket close event that mobile networking may never emit.
  useEffect(() => {
    const refreshAfterResume = () => {
      if (document.visibilityState === "visible") {
        void refreshReaderState("visibility-resume");
      }
    };
    document.addEventListener("visibilitychange", refreshAfterResume);
    return () =>
      document.removeEventListener("visibilitychange", refreshAfterResume);
  }, [refreshReaderState]);

  // The live link only returns through "reconnecting" after a real drop, so a
  // first connect ("connecting" → "open") is ignored — the initial load already
  // fetched. A genuine reconnect means the server restarted, and because jobs
  // are in-memory the one we are holding may be gone. Revalidate it: this is
  // what catches a job that vanished while the tab stayed open (a completed job
  // has polling off and will never receive another event).
  useEffect(() => {
    const previous = previousSocketStatusRef.current;
    previousSocketStatusRef.current = websocketStatus;
    if (
      websocketStatus !== "open" ||
      previous === "open" ||
      previous === "connecting"
    ) {
      return;
    }
    setLoadRetryAttempt(0);
    void refreshReaderState("reconnect");
  }, [refreshReaderState, websocketStatus]);

  // Fallback for a failed initial load: retry a bounded number of times. This
  // exists because the API and the page can restart together, so the first
  // request fails with a network error (no status) before the reconnect effect
  // above ever gets a socket. Bounded so a dead backend is not polled forever.
  useEffect(() => {
    if (job || isMissingJob) return;
    if (loadRetryAttempt >= INITIAL_LOAD_MAX_RETRIES) return;
    const timer = window.setTimeout(() => {
      setLoadRetryAttempt((attempt) => attempt + 1);
      void refreshReaderState("retry");
    }, READER_POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [isMissingJob, job, loadRetryAttempt, refreshReaderState]);

  useEffect(() => {
    const payload = lastEvent?.payload as StreamEventPayload | undefined;
    const eventJob = payload?.job;
    if (!lastEvent || !eventJob || eventJob.id !== jobId) return;
    if (
      lastEvent.type !== "job_updated" &&
      lastEvent.type !== "job_completed" &&
      lastEvent.type !== "chunk_ready"
    ) {
      return;
    }
    applyJobPatch(eventJob, payload?.chunk, payload);
    setError(null);
    setLastRefreshAt(Date.now());
    setLastRefreshReason(`ws:${lastEvent.type}`);
    if (
      lastEvent.type === "chunk_ready" ||
      lastEvent.type === "job_completed"
    ) {
      // The store deliberately keeps only its latest event. React may batch a
      // burst of several chunk frames (especially after a phone wakes), which
      // would otherwise skip intermediate deltas. Apply this delta immediately
      // for low latency, then coalesce one authoritative HTTP reconciliation.
      if (eventRefreshTimerRef.current === null) {
        eventRefreshTimerRef.current = window.setTimeout(() => {
          eventRefreshTimerRef.current = null;
          void refreshReaderState(`ws:${lastEvent.type}:reconcile`);
        }, 250);
      }
    }
  }, [applyJobPatch, jobId, lastEvent, refreshReaderState]);

  useEffect(
    () => () => {
      if (eventRefreshTimerRef.current !== null) {
        window.clearTimeout(eventRefreshTimerRef.current);
        eventRefreshTimerRef.current = null;
      }
    },
    [jobId],
  );

  useEffect(() => {
    if (!shouldUsePollingFallback) return;
    const timer = window.setInterval(() => {
      void refreshReaderState("poll");
    }, READER_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refreshReaderState, shouldUsePollingFallback]);

  // Folder context (index/count, neighbours, neighbour titles) is derived from
  // the whole library, so it can change without this job changing at all — a
  // job created, moved, reordered or deleted elsewhere. Re-fetch the detail on
  // those signals instead of keeping a stale "Job 1 of 1" / "last job in the
  // folder" (and a stale auto-advance target) for as long as the reader is open.
  useEffect(() => {
    if (!lastEvent) return;
    if (
      lastEvent.type !== "job_created" &&
      lastEvent.type !== "library_changed"
    ) {
      return;
    }
    void refreshReaderState(`ws:${lastEvent.type}`);
  }, [lastEvent, refreshReaderState]);

  // Time display values in original (non-normalized) coordinates.
  // While a seek is pending the stream is rebuilding/priming, so
  // currentTimeSeconds is stale (reset to 0 at the new anchor). Showing the seek
  // target instead keeps the playhead at the released position rather than
  // briefly snapping back to the start of the anchored chunk.
  //
  // When this document is not the one loaded in the player there is no live
  // playhead at all: the bar shows the rendered audio that exists for this
  // chapter and the position playback would resume from, which is also what
  // "Play chapter" will use.
  const renderedDocumentSeconds = useMemo(
    () =>
      downloadableChunks.reduce(
        (total, chunk) => total + chunk.duration_seconds,
        0,
      ),
    [downloadableChunks],
  );
  const savedPositionSeconds = job?.progress?.position_seconds ?? 0;
  const displayTimeSeconds = isPlaybackJob
    ? (seekOverride ?? currentTimeSeconds + anchorOffset)
    : Math.min(savedPositionSeconds, renderedDocumentSeconds);
  const displayDurationSeconds = knownDurationSeconds;
  // End of the playable range in original timeline coordinates. The player's
  // renderedDurationSeconds is stream-normalized (resets at the playback
  // anchor), so it must be shifted back by the anchor offset before the
  // timeline — which renders in original coordinates — can use it as the
  // playhead maximum.
  const displayRenderedDurationSeconds = isPlaybackJob
    ? anchorOffset + renderedDurationSeconds
    : renderedDocumentSeconds;

  const navigate = useNavigate();
  const openJobById = useCallback(
    (nextJobId: string) => {
      const shouldPlay = playIntent || isActuallyPlaying;
      navigate(`/jobs/${nextJobId}${shouldPlay ? "?play=1" : ""}`);
    },
    [isActuallyPlaying, navigate, playIntent],
  );
  // An explicit "next" (the end card's button) always starts playback; the
  // stepper/keys keep the current play state instead.
  const openJobAndPlay = useCallback(
    (nextJobId: string) => navigate(`/jobs/${nextJobId}?play=1`),
    [navigate],
  );

  const jobStepperSlot = job ? (
    <JobStepper
      count={job.folder_count ?? null}
      index={job.folder_index ?? null}
      nextId={job.next_job_id ?? null}
      nextTitle={job.next_job_title ?? null}
      onOpenJob={openJobById}
      previousId={job.previous_job_id ?? null}
      previousTitle={job.previous_job_title ?? null}
    />
  ) : null;

  const upNextSlot = job?.next_job_id ? (
    <UpNextChip
      continuousPlay={settings.continuousPlay}
      nextTitle={job.next_job_title ?? null}
    />
  ) : null;

  const atEnd =
    isJobTerminal &&
    !isActuallyPlaying &&
    isAtJobEnd(displayTimeSeconds, displayDurationSeconds);

  const handleReplay = useCallback(() => {
    const first = activeChunks[0];
    if (!first) return;
    setPlaybackAnchorIndex(first.index, first.start_seconds);
    setSeekOverride(first.start_seconds);
    setPlayIntent(true);
    void playerRequestGesture();
  }, [activeChunks, setPlaybackAnchorIndex, setPlayIntent, setSeekOverride]);

  // ── Handlers ─────────────────────────────────────────────

  /**
   * Make this document the player's document, starting at `positionSeconds`
   * (default: where playback would resume). This is what "Play chapter" and
   * any transport action on a chapter that is not playing does.
   */
  const startThisChapter = useCallback(
    async (options: { autoplay: boolean; positionSeconds?: number | null }) => {
      if (!job) return false;
      const loaded = await loadJobIntoPlayer(job.id, {
        ...options,
        preloaded: { detail: job, manifest },
      });
      if (!loaded) setError("Unable to start this chapter");
      return loaded;
    },
    [job, manifest],
  );

  const handlePlay = useCallback(async () => {
    if (!job) return;
    setError(null);
    // Reading one chapter while another plays is normal now, so play always
    // means "this chapter" — even when that interrupts the other one.
    if (!isPlaybackJob) {
      await startThisChapter({ autoplay: true });
      return;
    }
    if (isJobTerminal) {
      setPlayIntent(true);
      await playerRequestGesture();
      return;
    }
    setPlayIntent(true);
    try {
      const nextJob = await api.activateJob(job.id);
      applyJobPatch(nextJob);
      await playerRequestGesture();
    } catch (playError) {
      setPlayIntent(false);
      setError(
        playError instanceof Error
          ? playError.message
          : "Unable to activate playback",
      );
    }
  }, [
    applyJobPatch,
    isJobTerminal,
    isPlaybackJob,
    job,
    setPlayIntent,
    startThisChapter,
  ]);

  // "Play folder", a job row's play button and folder auto-advance all arrive
  // as `?play=1`. Start once the route's own job is loaded, then drop the
  // parameter so a remount does not re-fire.
  const [searchParams, setSearchParams] = useSearchParams();
  const autoplayForJobRef = useRef<string | null>(null);
  useEffect(() => {
    // The previous job's detail is still mounted for a render after navigating,
    // so acting on `job` alone consumed the flag against the job we just left.
    if (!job || job.id !== jobId) return;
    if (searchParams.get("play") !== "1") return;
    if (autoplayForJobRef.current === job.id) return;
    autoplayForJobRef.current = job.id;
    const next = new URLSearchParams(searchParams);
    next.delete("play");
    setSearchParams(next, { replace: true });
    void startThisChapter({ autoplay: true });
  }, [job, jobId, searchParams, setSearchParams, startThisChapter]);

  const handlePause = async () => {
    // Nothing of this document's is playing, so there is nothing to pause — and
    // pausing here must never reach the chapter that *is* playing.
    if (!job || !isPlaybackJob) return;
    setPlayIntent(false);
    playerPause();
    if (isJobTerminal) return;
    try {
      const nextJob = await api.pauseJob(job.id);
      applyJobPatch(nextJob);
    } catch (pauseError) {
      setError(
        pauseError instanceof Error
          ? pauseError.message
          : "Unable to pause playback",
      );
    }
  };

  const handleTogglePlay = () => {
    if (isActuallyPlaying || playIntent) void handlePause();
    else void handlePlay();
  };

  const handleSeekToChunk = useCallback(
    async (chunkIndex: number, seekSeconds: number) => {
      if (!job) return;
      // Seeking in a chapter that is not loaded in the player means "play this
      // chapter from here"; touching the anchor without loading it would move
      // the *other* chapter's playhead.
      if (!isPlaybackJob) {
        await startThisChapter({
          autoplay: true,
          positionSeconds: seekSeconds,
        });
        return;
      }
      // Seeking preserves the current play state: a playing player stays playing
      // (resuming once the new stream is ready), a paused player stays paused at
      // the new position. Only an actively-playing player needs the job
      // re-activated for backend scheduling.
      const resumeAfterSeek = playIntent;
      const isSameAnchor = chunkIndex === playbackAnchorIndex;
      const streamTargetSeconds = Math.max(0, seekSeconds - anchorOffset);
      // The offset travels with the index: the player maps pending seeks
      // through it, and the playbar adds it back to the stream clock.
      setPlaybackAnchorIndex(
        chunkIndex,
        chunkStartSeconds(knownChunks, chunkIndex),
      );
      setSeekOverride(seekSeconds);
      setError(null);
      // Moving the anchor reopens the stream by itself. Staying on the anchor
      // and aiming at audio that has been evicted (or not fetched yet) does not,
      // so ask the player for a rebuild explicitly — otherwise MSE in sequence
      // mode would silently clamp the seek to the retained audio.
      if (isSameAnchor && !playerIsSecondsLoaded(streamTargetSeconds)) {
        restartStream();
      }
      if (isJobTerminal) {
        if (resumeAfterSeek) await playerRequestGesture();
        return;
      }
      if (!resumeAfterSeek) return;
      try {
        const nextJob = await api.activateJob(job.id);
        applyJobPatch(nextJob);
        await playerRequestGesture();
      } catch (activationError) {
        setPlayIntent(false);
        setSeekOverride(null);
        setError(
          activationError instanceof Error
            ? activationError.message
            : "Unable to activate playback",
        );
      }
    },
    [
      anchorOffset,
      applyJobPatch,
      isJobTerminal,
      isPlaybackJob,
      job,
      knownChunks,
      playIntent,
      playbackAnchorIndex,
      restartStream,
      setPlaybackAnchorIndex,
      setPlayIntent,
      setSeekOverride,
      startThisChapter,
    ],
  );

  // Track the last user-initiated chunk change so the scroll-into-view effect
  // can distinguish explicit seeks from automatic playback progression.
  const userScrolledChunkRef = useRef<number | null>(null);

  const handleSeekToChunkWithScroll = useCallback(
    async (chunkIndex: number, seekSeconds: number) => {
      userScrolledChunkRef.current = chunkIndex;
      await handleSeekToChunk(chunkIndex, seekSeconds);
    },
    [handleSeekToChunk],
  );

  /**
   * Relative seek for the −10s / +10s buttons, the arrow keys and J/L.
   *
   * While the target is buffered this is an instant in-stream seek. The player
   * only retains a bounded window of audio (MSE cannot hold a whole book), so a
   * target behind the retained audio — or in a stream that has not primed yet —
   * has to go through the anchor path, which reopens the stream at the chunk
   * containing the target.
   */
  const handleSkip = (deltaSeconds: number) => {
    if (!isPlaybackJob) {
      // No playhead here, so a skip moves the position playback would resume
      // from — and, like any other transport action on this document, loads it
      // (paused) at that position.
      const base = Math.min(savedPositionSeconds, renderedDocumentSeconds);
      const target = Math.max(0, base + deltaSeconds);
      void handleSeekToChunk(chunkIndexAtSeconds(activeChunks, target), target);
      return;
    }
    if (renderedDurationSeconds <= 0) return;
    const targetStreamSeconds = skipTargetSeconds(
      currentTimeSeconds,
      deltaSeconds,
      renderedDurationSeconds,
    );
    // The stream is anchored at `anchorOffset`, so a negative stream target is
    // real audio in an earlier chunk. Clamping it to the anchor's start is what
    // made back-skipping stop dead after one chunk.
    const timelineTarget = Math.max(0, targetStreamSeconds + anchorOffset);

    const isReachableInStream =
      targetStreamSeconds >= 0 &&
      isStreamPrimed &&
      !playerIsSecondsBehindRetainedAudio(targetStreamSeconds);
    if (!isReachableInStream) {
      // Position math runs over the whole timeline (including any gap chunks),
      // so the resolved anchor matches what the timeline itself would seek to.
      void handleSeekToChunk(
        chunkIndexAtSeconds(activeChunks, timelineTarget),
        timelineTarget,
      );
      return;
    }

    if (playerSeekWithinBuffered(targetStreamSeconds) !== null) return;
    // Ahead of the buffered end: clamp into what is loaded and let the
    // appending window catch up (the player enters its waiting state).
    playerSeekToSeconds(targetStreamSeconds);
  };

  // Page-wide playback keys: the reader should not require clicking the
  // controls first. Handlers are read from a ref inside the hook, so this does
  // not resubscribe on every playback tick.
  const previousJobId = job?.previous_job_id ?? null;
  const nextJobId = job?.next_job_id ?? null;
  usePlaybackShortcuts({
    togglePlay: handleTogglePlay,
    skipBy: handleSkip,
    previousJob: previousJobId ? () => openJobById(previousJobId) : undefined,
    nextJob: nextJobId ? () => openJobById(nextJobId) : undefined,
  });

  /**
   * Jump to a chunk from its block in the reader text. Stable identity matters:
   * `ReaderChunkBlock` is memoized, so an unstable callback would re-render
   * every block in a book on every playback tick.
   */
  const handleJumpToChunk = useCallback(
    (chunkIndex: number) => {
      void handleSeekToChunkWithScroll(
        chunkIndex,
        chunkStartSeconds(activeChunks, chunkIndex),
      );
    },
    [activeChunks, handleSeekToChunkWithScroll],
  );

  /**
   * Retry a stalled render: re-fetch state (in case the producer died and the
   * reader missed events) and re-activate the job so the backend schedules it
   * again. Also resets the stall timer so the banner cannot re-fire instantly.
   */
  const handleRetryRender = useCallback(async () => {
    if (!job) return;
    setIsRetryingStall(true);
    try {
      await refreshReaderState("stall-retry");
      const nextJob = await api.activateJob(job.id);
      applyJobPatch(nextJob);
      setError(null);
      lastChunkAtRef.current = Date.now();
    } catch (retryError) {
      setError(
        retryError instanceof Error
          ? retryError.message
          : "Unable to retry rendering",
      );
    } finally {
      setIsRetryingStall(false);
    }
  }, [applyJobPatch, job, refreshReaderState]);

  const handleSettingsChange = useCallback(
    (patch: Partial<typeof settings>) => {
      setReaderSettings(patch);
    },
    [],
  );

  /**
   * Speed is applied to the player immediately and remembered for the next
   * session. The player owns the live rate (it re-applies it every tick on
   * Firefox MSE); the stored preference is what a reader starts from.
   */
  const handlePlaybackRateChange = useCallback(
    (rate: number) => {
      setPlaybackRate(rate);
      setReaderSettings({ playbackRate: rate });
    },
    [setPlaybackRate],
  );

  // Adopt the remembered speed on open, and follow it back after a settings
  // reset (which is the only other thing that can change it while mounted).
  useEffect(() => {
    setPlaybackRate(settings.playbackRate);
  }, [setPlaybackRate, settings.playbackRate]);

  const handleDownload = useCallback(
    async (format: DownloadFormatName) => {
      if (!job || downloadableChunks.length === 0) return;
      setDownloadError(null);
      setIsDownloading(true);
      try {
        const { blob, filename } = await api.downloadJobAudio(job.id, format);
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      } catch (downloadFailure) {
        setDownloadError(
          downloadFailure instanceof Error
            ? downloadFailure.message
            : "Unable to download rendered audio",
        );
      } finally {
        setIsDownloading(false);
      }
    },
    [downloadableChunks.length, job],
  );

  /** Manual "render the rest of this job now" — ignores a configured lookahead cap.
   *  It never un-pauses a paused job: pause stays the only intentional stop. */
  const handleRenderToEnd = useCallback(async () => {
    if (!job) return;
    setIsRenderingToEnd(true);
    try {
      const nextJob = await api.renderJobToEnd(job.id, true);
      applyJobPatch(nextJob);
      setError(null);
    } catch (renderError) {
      setError(
        renderError instanceof Error
          ? renderError.message
          : "Unable to render the rest of the job",
      );
    } finally {
      setIsRenderingToEnd(false);
    }
  }, [applyJobPatch, job]);

  const handleVoiceChange = async (
    voiceId: string,
    rerenderWritten = false,
  ) => {
    if (!job) return;
    try {
      const nextJob = await api.updateJobVoice(
        job.id,
        voiceId,
        rerenderWritten,
      );
      if (rerenderWritten && isPlaybackJob) {
        // Every chunk was invalidated so the old take is gone. Reset the local
        // playback state to match: the bumped audio epoch tears the MSE stream
        // down, and these are the reader-side equivalents (no autoplay into an
        // empty stream, playhead back at the start). Only for the document the
        // player actually has open — another chapter's stream is not touched by
        // a re-render here.
        setPlayIntent(false);
        playerPause();
        setSeekOverride(null);
        setPlaybackAnchorIndex(0, 0);
      }
      applyJobPatch(nextJob);
      setError(null);
    } catch (voiceError) {
      setError(
        voiceError instanceof Error
          ? voiceError.message
          : "Unable to change voice",
      );
    }
  };

  const handleReprocess = useCallback(
    async (chunkIndex: number, newText?: string) => {
      if (!job) return;
      try {
        setReprocessingChunkIndex(chunkIndex);
        setReprocessError(null);
        setEditingChunkIndex(null);
        const nextJob = await api.reprocessChunk(job.id, chunkIndex, {
          new_text: newText,
          new_voice_id: undefined,
        });
        applyJobPatch(nextJob);
        setError(null);
        setTimeout(() => refreshReaderState("reprocess"), 1000);
      } catch (err) {
        setReprocessError(
          err instanceof Error ? err.message : "Reprocessing failed",
        );
      } finally {
        setReprocessingChunkIndex(null);
      }
    },
    [applyJobPatch, job, refreshReaderState],
  );

  const handleVersionChange = useCallback(
    async (chunkIndex: number, version: number) => {
      if (!job) return;
      try {
        const nextJob = await api.setActiveVersion(job.id, chunkIndex, version);
        applyJobPatch(nextJob);
        setError(null);
        setReprocessError(null);
      } catch (err) {
        setReprocessError(
          err instanceof Error ? err.message : "Version switch failed",
        );
      }
    },
    [applyJobPatch, job],
  );

  const handleStartEdit = useCallback(
    (chunk: Chunk) => {
      const text = job ? getChunkText(chunk, job.source_text) : "";
      setEditText(text);
      setEditingChunkIndex(chunk.index);
    },
    [job],
  );

  const handleSaveEdit = useCallback(() => {
    if (editingChunkIndex !== null)
      void handleReprocess(editingChunkIndex, editText);
  }, [editingChunkIndex, editText, handleReprocess]);

  const handleCancelEdit = useCallback(() => {
    setEditingChunkIndex(null);
    setEditText("");
  }, []);

  const totalChunksInJob = job?.total_chunks_emitted ?? knownChunks.length;

  // ── Scroll-sync chunk content ───────────────────────────
  // The progress value is written as a CSS property rather than React state:
  // playback and scroll updates must not re-render this document per frame.
  const attachScrollProgress = useScrollProgressVar({ alsoWriteRoot: true });
  const readerChromeRef = useRef<HTMLDivElement>(null);
  const attachReaderChrome = useCallback(
    (element: HTMLDivElement | null) => {
      readerChromeRef.current = element;
      attachScrollProgress(element);
    },
    [attachScrollProgress],
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const chunkRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const handleRegisterChunkRef = useCallback(
    (chunkIndex: number, element: HTMLDivElement | null) => {
      if (element) chunkRefs.current.set(chunkIndex, element);
      else chunkRefs.current.delete(chunkIndex);
    },
    [],
  );

  const pauseSmartFollow = useCallback(() => {
    setReaderSettings({ smartFollow: false });
  }, []);
  const toggleSmartFollow = useCallback(() => {
    setReaderSettings({ smartFollow: !settings.smartFollow });
  }, [settings.smartFollow]);

  useReaderFollow({
    enabled: settings.smartFollow,
    activeChunkIndex: activeProgress.activeChunkIndex,
    activeChunkProgress,
    chunkRefs,
    chromeRef: readerChromeRef,
    bottomInset: isPhoneViewport && settings.showConveyor ? 172 : 24,
    motion,
    onPause: pauseSmartFollow,
  });

  // Reset userScrolledChunkRef after a brief window
  useEffect(() => {
    if (userScrolledChunkRef.current === null) return;
    const timer = setTimeout(() => {
      userScrolledChunkRef.current = null;
    }, 400);
    return () => clearTimeout(timer);
  }, [playbackAnchorIndex]);

  useEffect(() => {
    const activeIdx = activeProgress.activeChunkIndex;
    if (activeIdx === null) return;
    // Only scroll if this was a user-initiated change (via seek/click), not during playback
    if (userScrolledChunkRef.current !== activeIdx) return;
    const el = chunkRefs.current.get(activeIdx);
    if (!el || !contentRef.current) return;
    try {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch {
      // scrollIntoView may not be available in all environments (e.g. jsdom)
    }
  }, [activeProgress.activeChunkIndex]);

  // ── Reader text layout — must be before early returns ─────
  // Slicing the document is memoized so playback ticks (which re-render the
  // reader ~20x/s) never re-slice a book-sized source text.
  const textSegments = useMemo(
    () => buildReaderTextSegments(activeChunks, job?.source_text ?? ""),
    [activeChunks, job?.source_text],
  );

  // ── Loader / error / main content ──────────────────────
  // Still inside the bounded initial-load retry budget: a restart is the common
  // cause, so show a calm reconnect state instead of a red failure.
  const isRetryingInitialLoad =
    !job && !isMissingJob && loadRetryAttempt < INITIAL_LOAD_MAX_RETRIES;

  let content: React.ReactNode;

  if (loading) {
    content = (
      <div className="flex items-center justify-center py-20">
        <div className="flex items-center gap-3 text-sm text-[var(--ink-secondary)]">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--amber)] border-t-transparent" />
          Loading reader…
        </div>
      </div>
    );
  } else if (isMissingJob) {
    // Unknown job id — send the user back to the jobs page. `replace` keeps the
    // dead URL out of history so Back does not bounce through it again.
    content = <Navigate replace to="/" />;
  } else if (!job) {
    content = isRetryingInitialLoad ? (
      <div className="flex items-center justify-center py-20">
        <div className="flex items-center gap-3 text-sm text-[var(--ink-secondary)]">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--amber)] border-t-transparent" />
          Reconnecting to the server…
        </div>
      </div>
    ) : (
      <div className="rounded-xl border border-[var(--rose)]/20 bg-[var(--rose)]/10 px-5 py-8 text-center text-sm text-[var(--rose)]">
        {error ?? "Job not found"}
      </div>
    );
  } else {
    const readerLines: React.ReactNode = (
      <ReaderTextBody
        activeChunkIndex={activeProgress.activeChunkIndex}
        heardIndexes={heardIndexes}
        onJumpToChunk={handleJumpToChunk}
        onMarkChunk={handleMarkChunk}
        onMarkFrom={handleMarkFrom}
        onRegisterChunkRef={handleRegisterChunkRef}
        playedIndexes={playedIndexes}
        segments={textSegments}
        showJumpButtons={settings.showChunkJumpButtons}
      />
    );

    content = (
      <>
        {/* Sticky playbar wrapper — flush against the app header. Owns the
          `--scroll-progress` value every collapsing part below interpolates on. */}
        <div className="sticky top-[56px] z-30 w-full" ref={attachReaderChrome}>
          {/* Background layer — a static surface whose opacity follows scroll.
            Deliberately no CSS transition and no backdrop blur: the value is
            already continuous, a transition would just lag behind and restart
            every frame, and animating `backdrop-filter` forces the phone GPU to
            re-blur a full-width layer on every scroll frame (the flicker). */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background: "var(--surface)",
              opacity: "calc(var(--scroll-progress, 0) * 0.95)",
              borderBottom: "1px solid var(--line)",
              boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
            }}
          />
          {/* Content — padding shrinks progressively */}
          <div
            className="relative z-10 mx-auto w-full"
            style={{
              padding:
                "calc(20px - var(--scroll-progress, 0) * 12px) calc(16px - var(--scroll-progress, 0) * 4px)",
            }}
          >
            <Playbar
              canDownload={canDownloadRenderedAudio}
              displayDurationSeconds={displayDurationSeconds}
              displayRenderedDurationSeconds={displayRenderedDurationSeconds}
              displayTimeSeconds={displayTimeSeconds}
              isAutoplayBlocked={isAutoplayBlocked}
              isDownloadComplete={isDownloadComplete}
              isDownloading={isDownloading}
              isJobTerminal={isJobTerminal}
              isLoadingAudio={isLoadingAudio}
              isPlaying={isActuallyPlaying}
              isWaitingForData={isWaitingForData}
              jobStepperSlot={jobStepperSlot}
              playIntent={playIntent}
              upNextSlot={upNextSlot}
              onDownload={handleDownload}
              onPause={handlePause}
              onPlay={handlePlay}
              onSeekToChunk={handleSeekToChunkWithScroll}
              onSkip={handleSkip}
              renderedDurationSeconds={renderedDurationSeconds}
              renderAheadSlot={
                <RenderToEndButton
                  enabled={job?.render_to_end === true}
                  isPending={isRenderingToEnd}
                  isTerminal={isJobTerminal}
                  onRenderToEnd={handleRenderToEnd}
                />
              }
              showTransport={!isPhoneViewport}
              playbackRate={playbackRate}
              settingsSlot={
                <ReaderSettingsMenu
                  isOverlay={!isLargeScreen}
                  onChange={handleSettingsChange}
                  onPlaybackRateChange={handlePlaybackRateChange}
                  onReset={resetReaderSettings}
                  playbackRate={playbackRate}
                  settings={settings}
                  showConveyorControls
                />
              }
              slots={timelineSlots}
              totalChunks={totalChunksInJob}
              waveforms={waveforms}
              writtenChunks={writtenChunkCount}
            />

            {/* Chunk conveyor — the zoomed, thumb-sized scrub strip. Shares the
              sticky wrapper with the main playbar so it stays reachable while
              reading deep into a long document. Phones move it into the bottom
              dock instead, where a thumb can actually reach it. */}
            {settings.showConveyor && !isPhoneViewport ? (
              <div className="mt-2">
                <ChunkConveyor
                  isPlaying={isActuallyPlaying}
                  maxSeekSeconds={displayRenderedDurationSeconds}
                  motion={motion}
                  onSeek={handleSeekToChunkWithScroll}
                  playbackRate={playbackRate}
                  playheadSeconds={displayTimeSeconds}
                  slots={timelineSlots}
                  waveforms={waveforms}
                  windowSizeSetting={settings.conveyorWindowSize}
                />
              </div>
            ) : null}
          </div>
        </div>

        {/* Warnings — in content area, below the header */}
        <div className="mx-auto w-full max-w-6xl px-4 pt-5 md:px-6">
          <div className="h-[44px]">
            <div
              aria-live="polite"
              className={`rounded-lg border px-4 py-3 text-xs transition-all duration-200 ${
                (!isJobTerminal &&
                  (websocketStatus !== "open" || isSocketStale)) ||
                error ||
                lastPlayerError ||
                downloadError
                  ? "visible border-[var(--amber)]/20 bg-[var(--amber)]/10 text-[var(--amber)] opacity-100"
                  : "invisible opacity-0"
              }`}
            >
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {!isJobTerminal &&
                (websocketStatus !== "open" || isSocketStale) ? (
                  <span>Live updates degraded, using fallback sync</span>
                ) : null}
                {error ? <span>{error}</span> : null}
                {lastPlayerError ? <span>{lastPlayerError}</span> : null}
                {downloadError ? <span>{downloadError}</span> : null}
              </div>
            </div>
          </div>
        </div>

        {/* Waiting on a model swap — the job's chunks are queued behind another
          model that has to finish or rotate first. */}
        {waitingOnModel ? (
          <div className="mx-auto w-full max-w-6xl px-4 pt-3 md:px-6">
            <div
              className="rounded-lg border border-[var(--line)] bg-[var(--surface-raised)] px-4 py-3 text-xs text-[var(--ink-secondary)]"
              role="status"
            >
              Waiting for the GPU: currently rendering{" "}
              {modelLabel(residentModelId)}
              {residentVoiceLabel ? ` · ${residentVoiceLabel}` : ""}. This job
              starts when that model rotates (about{" "}
              {runtimeStatus?.model_residency_batches ?? 10} batches) or its
              queue finishes.
            </div>
          </div>
        ) : null}

        {/* Rendering stall — the producer stopped; offer a retry instead of
          spinning "Buffering…" forever. */}
        {renderingStalled && !stallDismissed && !waitingOnModel ? (
          <div className="mx-auto w-full max-w-6xl px-4 pt-3 md:px-6">
            <RenderingStallBanner
              isRetrying={isRetryingStall}
              onDismiss={() => setStallDismissed(true)}
              onRetry={() => void handleRetryRender()}
            />
          </div>
        ) : null}

        {atEnd ? (
          <ReaderEndCard
            continuousPlay={settings.continuousPlay}
            folderName={job.folder_path?.at(-1)?.name ?? null}
            nextJobTitle={
              job.next_job_id ? (job.next_job_title ?? "the next job") : null
            }
            onBackToLibrary={() => navigate("/")}
            onPlayNext={() =>
              job.next_job_id && openJobAndPlay(job.next_job_id)
            }
            onReplay={handleReplay}
          />
        ) : null}

        {/* Main content area — reader text + sidebar. The extra bottom padding
          keeps the phone dock from covering the last block. */}
        <div
          className={`mx-auto w-full max-w-6xl px-4 py-4 md:px-6 md:py-6 ${
            isPhoneViewport && settings.showConveyor ? "pb-40" : ""
          }`}
        >
          {isLargeScreen && !sidebarOpen ? (
            /* ── Sidebar closed: reader centered ── */
            <div className="mx-auto flex w-full max-w-4xl flex-col">
              <ReaderContent
                contentRef={contentRef}
                headerActions={
                  <ReaderReadMenu
                    activeChunkIndex={activeProgress.activeChunkIndex}
                    onMarkAll={(read) => void handleMarkAll(read)}
                    onMarkFrom={(index, read) =>
                      void handleMarkFrom(index, read)
                    }
                    onOpenDetails={!isLargeScreen ? openSidebar : undefined}
                  />
                }
                title={job.title ?? "Untitled job"}
                status={job.status}
                lines={readerLines}
                isLargeScreen={isLargeScreen}
                isPlaying={isActuallyPlaying}
                motion={motion}
                sidebarOpen={sidebarOpen}
                onToggleSidebar={toggleSidebar}
              />
            </div>
          ) : (
            /* ── Sidebar open (or mobile): side-by-side ── */
            <div className="flex gap-6">
              <div className="min-w-0 flex-1">
                <ReaderContent
                  contentRef={contentRef}
                  headerActions={
                    <ReaderReadMenu
                      activeChunkIndex={activeProgress.activeChunkIndex}
                      onMarkAll={(read) => void handleMarkAll(read)}
                      onMarkFrom={(index, read) =>
                        void handleMarkFrom(index, read)
                      }
                      onOpenDetails={!isLargeScreen ? openSidebar : undefined}
                    />
                  }
                  title={job.title ?? "Untitled job"}
                  status={job.status}
                  lines={readerLines}
                  isLargeScreen={isLargeScreen}
                  isPlaying={isActuallyPlaying}
                  motion={motion}
                  sidebarOpen={sidebarOpen}
                  onToggleSidebar={toggleSidebar}
                />
              </div>

              <ReaderSidebar
                detailChunk={detailSlot}
                activeChunks={activeChunks}
                knownChunks={knownChunks}
                activeVersions={activeVersions}
                activeChunkIndex={activeProgress.activeChunkIndex}
                job={job}
                editingChunkIndex={editingChunkIndex}
                editText={editText}
                setEditText={setEditText}
                reprocessingChunkIndex={reprocessingChunkIndex}
                reprocessError={reprocessError}
                onVoiceChange={handleVoiceChange}
                onVersionChange={handleVersionChange}
                onReprocess={handleReprocess}
                onStartEdit={handleStartEdit}
                onSaveEdit={handleSaveEdit}
                onCancelEdit={handleCancelEdit}
                appendedChunksCount={appendedChunksCount}
                playbackAnchorIndex={playbackAnchorIndex}
                expectedNextChunkIndex={expectedNextChunkIndex}
                playIntent={playIntent}
                playerState={playerState}
                isActuallyPlaying={isActuallyPlaying}
                audioDiagnostics={diagnostics}
                playbackRate={playbackRate}
                isWaitingForData={isWaitingForData}
                bufferedUntilSeconds={bufferedUntilSeconds}
                currentTimeSeconds={currentTimeSeconds}
                lastPlayerError={lastPlayerError}
                lastPlaybackSyncError={lastPlaybackSyncError}
                isJobTerminal={isJobTerminal}
                lastRefreshAt={lastRefreshAt}
                lastRefreshReason={lastRefreshReason}
                isOpen={sidebarOpen}
                onToggle={toggleSidebar}
                isOverlay={!isLargeScreen}
              />
            </div>
          )}
        </div>

        <ReaderFollowButton
          className={
            isPhoneViewport && settings.showConveyor ? "bottom-40" : "bottom-6"
          }
          enabled={settings.smartFollow}
          onToggle={toggleSmartFollow}
        />

        {/* Phone bottom dock — transport plus the conveyor, in the thumb zone. */}
        {isPhoneViewport && settings.showConveyor ? (
          <ReaderDock
            isAutoplayBlocked={isAutoplayBlocked}
            isLoadingAudio={isLoadingAudio}
            isPlaying={isActuallyPlaying}
            isWaitingForData={isWaitingForData}
            maxSeekSeconds={displayRenderedDurationSeconds}
            motion={motion}
            onPause={handlePause}
            onPlay={handlePlay}
            onSeek={handleSeekToChunkWithScroll}
            onSkip={handleSkip}
            playbackRate={playbackRate}
            playIntent={playIntent}
            playheadSeconds={displayTimeSeconds}
            slots={timelineSlots}
            waveforms={waveforms}
            windowSizeSetting={settings.conveyorWindowSize}
          />
        ) : null}
      </>
    );
  }

  return <div className="flex flex-col">{content}</div>;
}
