import { isTerminalStatus } from "../features/reader/chunk-utils";
import {
  chunkIndexAtSeconds,
  chunkStartSeconds,
  deriveActiveChunks,
  deriveActiveVersionMap,
  resumePositionSeconds,
} from "../features/reader/reader-model";
import { api } from "../lib/api";
import type { Chunk, JobDetail, JobManifest } from "../types/api";
import {
  beginPlayerLoad,
  isPlayerLoadCurrent,
  playerRequestGesture,
  usePlayerStore,
} from "./player-store";
import {
  createChapter,
  DEFAULT_STREAM_MIME,
  type PlaylistChapter,
} from "./playlist";

/**
 * Opening a chapter, and turning a fetched job into a playlist chapter.
 *
 * The player streams a **playlist** (see `playlist.ts`): opening a chapter
 * *replaces* the stream (a deliberate action — the audio you were hearing is
 * being switched), while continuing into the next chapter appends to it and is
 * handled by `stream.ts`. Nothing here runs at a chapter boundary.
 */
export interface ChapterPayload {
  detail: JobDetail;
  manifest: JobManifest | null;
}

export interface LoadJobOptions {
  /** Start playing as soon as the new stream has audio. */
  autoplay: boolean;
  /** Chapter-timeline seconds to start from; defaults to the saved position. */
  positionSeconds?: number | null;
  /**
   * Start this many seconds before the chapter's end. Used for a skip backwards
   * into a chapter that is not part of the loaded stream (the previous chapter),
   * where only its tail is wanted.
   */
  positionFromEnd?: number;
  /**
   * Rebuild even when this chapter is already open. Needed when the requested
   * position is *outside* the loaded stream (the stream starts where the
   * listener resumed, so an earlier position cannot be reached by seeking).
   */
  restart?: boolean;
  /** Payload the caller already loaded (the reader page), so nothing refetches. */
  preloaded?: ChapterPayload;
}

/** One active take per index, in index order — the job's own timeline. */
function activeChunksOf(detail: JobDetail): Chunk[] {
  return deriveActiveChunks(
    detail.chunks,
    deriveActiveVersionMap(detail.chunks, detail.active_chunk_version),
  );
}

/**
 * The chunks a chapter contributes to the stream, from `fromSeconds` onward,
 * plus the job's whole active timeline.
 *
 * The two are deliberately separate: the stream contribution starts at the
 * anchor (a resume must not pull a whole book into memory), while the timeline
 * always starts at the job's first chunk so the bar shows the real position.
 * `timelineChunks` also includes chunks that have no audio yet — the player
 * appends only the ones with a `segment_url`, and the strip keeps showing the
 * document as it really is: rendered, missing, and after-a-gap.
 */
export function chapterChunks(
  detail: JobDetail,
  fromSeconds: number,
): { chunks: Chunk[]; timelineChunks: Chunk[]; audioStartSeconds: number } {
  const activeChunks = activeChunksOf(detail);
  const knownDurationSeconds = activeChunks.reduce(
    (total, chunk) => total + chunk.duration_seconds,
    0,
  );
  const startSeconds =
    fromSeconds > 0
      ? Math.min(fromSeconds, Math.max(0, knownDurationSeconds - 1))
      : 0;
  const anchorIndex =
    startSeconds > 1
      ? chunkIndexAtSeconds(activeChunks, startSeconds)
      : (activeChunks[0]?.index ?? 0);
  return {
    chunks: activeChunks.filter((chunk) => chunk.index >= anchorIndex),
    timelineChunks: activeChunks,
    audioStartSeconds: chunkStartSeconds(activeChunks, anchorIndex),
  };
}

/** A fetched job, ready to be chained into the stream. */
export function buildChapter(
  payload: ChapterPayload,
  { fromSeconds }: { fromSeconds: number },
): PlaylistChapter {
  const { detail, manifest } = payload;
  const { chunks, timelineChunks, audioStartSeconds } = chapterChunks(
    detail,
    fromSeconds,
  );
  return createChapter({
    job: {
      id: detail.id,
      title: detail.title,
      isTerminal: isTerminalStatus(detail.status),
      audioEpoch: detail.audio_epoch,
      folderId: detail.folder_id ?? null,
      nextJobId: detail.next_job_id ?? null,
      previousJobId: detail.previous_job_id ?? null,
    },
    // A job that has not rendered a chunk yet has no init segment; the URL
    // arrives with the first packaged chunk and `syncChapter` refreshes it.
    source: {
      initSegmentUrl: manifest?.init_segment_url ?? null,
      mimeType: manifest?.mime_type ?? DEFAULT_STREAM_MIME,
    },
    chunks,
    timelineChunks,
    audioStartSeconds,
    jobDurationSeconds: knownDurationOf(detail),
  });
}

/**
 * The chapter's total length, from its active chunks (anchor-independent).
 *
 * Summed over the live take of each index: `detail.chunks` also carries
 * superseded takes, so deriving this from the raw list counted a reprocessed
 * chunk twice and inflated the clock.
 */
export function knownDurationOf(detail: JobDetail): number {
  return activeChunksOf(detail).reduce(
    (total, chunk) => total + chunk.duration_seconds,
    0,
  );
}

/**
 * Where playback should start when a chapter is opened deliberately.
 *
 * A chapter that is fully read starts over (the listener asked to hear it
 * again); anything else resumes at the stored position. Heard marks are
 * additive server-side, so replaying never un-reads the chapter.
 */
export function resumeSecondsFor(detail: JobDetail): number {
  return resumePositionSeconds(
    detail.progress?.position_seconds ?? 0,
    knownDurationOf(detail),
    isTerminalStatus(detail.status),
  );
}

/**
 * Load `jobId` as the whole stream and return whether it is now open.
 *
 * Re-loading the chapter that is already the current one never rebuilds the
 * stream: it only (re)starts playback, so pressing play on a paused chapter
 * cannot interrupt audio.
 */
export async function loadJobIntoPlayer(
  jobId: string,
  {
    autoplay,
    positionSeconds,
    positionFromEnd,
    preloaded,
    restart,
  }: LoadJobOptions,
): Promise<boolean> {
  const epoch = beginPlayerLoad();
  const store = usePlayerStore.getState();
  if (!restart && store.job?.id === jobId) {
    if (autoplay) {
      store.setPlayIntent(true);
      void playerRequestGesture();
    }
    return true;
  }

  let payload: ChapterPayload;
  try {
    payload =
      preloaded ??
      ({
        detail: await api.getJob(jobId),
        manifest: await api.getManifest(jobId),
      } satisfies ChapterPayload);
  } catch {
    return false;
  }
  const manifest =
    payload.manifest ?? (await api.getManifest(jobId).catch(() => null));
  // The player may have been closed (logout, reset) while this was in flight.
  if (!isPlayerLoadCurrent(epoch)) return false;

  const startSeconds =
    positionSeconds ??
    (positionFromEnd !== undefined
      ? Math.max(0, knownDurationOf(payload.detail) - positionFromEnd)
      : resumeSecondsFor(payload.detail));
  const chapter = buildChapter(
    { detail: payload.detail, manifest },
    { fromSeconds: startSeconds },
  );

  usePlayerStore.getState().setPlaylist({
    chapters: [chapter],
    currentJobId: chapter.jobId,
    playIntent: autoplay,
  });
  // Mid-chunk positions need a seek inside the rebuilt stream; a chunk-aligned
  // start (including 0:00) is simply where the stream begins.
  const streamStartSeconds = startSeconds - chapter.audioStartSeconds;
  if (streamStartSeconds > 0.05) {
    usePlayerStore.getState().requestSeek(startSeconds, streamStartSeconds);
  }

  const { id, status } = payload.detail;
  if (!isTerminalStatus(status) && autoplay) {
    // Keeps the scheduler's "someone is listening" signal honest when the
    // listener moved on. A paused load does not need urgent inference.
    void api.activateJob(id).catch(() => undefined);
  }
  if (autoplay) void playerRequestGesture();
  return true;
}
