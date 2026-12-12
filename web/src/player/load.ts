import { isTerminalStatus } from "../features/reader/chunk-utils";
import {
  chunkIndexAtSeconds,
  chunkStartSeconds,
  deriveActiveChunks,
  deriveActiveVersionMap,
  derivePlaybackModel,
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
import { createChapter, type PlaylistChapter } from "./playlist";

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
  /** Payload the caller already loaded (the reader page), so nothing refetches. */
  preloaded?: ChapterPayload;
}

/**
 * The chunks a chapter contributes to the stream, from `fromSeconds` onward.
 *
 * This is the chapter's whole timeline (one active take per index), including
 * chunks that have no audio yet: the player appends only the ones with a
 * `segment_url`, and the timeline keeps showing the document as it really is —
 * rendered, missing, and after-a-gap.
 */
export function chapterChunks(
  detail: JobDetail,
  fromSeconds: number,
): { chunks: Chunk[]; audioStartSeconds: number } {
  const activeVersions = deriveActiveVersionMap(
    detail.chunks,
    detail.active_chunk_version,
  );
  const activeChunks = deriveActiveChunks(detail.chunks, activeVersions);
  const { knownDurationSeconds } = derivePlaybackModel(
    detail.chunks,
    activeChunks,
    activeVersions,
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
    audioStartSeconds: chunkStartSeconds(activeChunks, anchorIndex),
  };
}

/** A fetched job, ready to be chained into the stream. */
export function buildChapter(
  payload: ChapterPayload,
  { fromSeconds }: { fromSeconds: number },
): PlaylistChapter {
  const { detail } = payload;
  const { chunks, audioStartSeconds } = chapterChunks(detail, fromSeconds);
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
    chunks,
    audioStartSeconds,
  });
}

/** Where playback should start when a chapter is opened deliberately. */
export function resumeSecondsFor(detail: JobDetail): number {
  const isTerminal = isTerminalStatus(detail.status);
  const activeVersions = deriveActiveVersionMap(
    detail.chunks,
    detail.active_chunk_version,
  );
  const activeChunks = deriveActiveChunks(detail.chunks, activeVersions);
  const { knownDurationSeconds } = derivePlaybackModel(
    detail.chunks,
    activeChunks,
    activeVersions,
    0,
  );
  return resumePositionSeconds(
    detail.progress?.position_seconds ?? 0,
    knownDurationSeconds,
    isTerminal,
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
  { autoplay, positionSeconds, preloaded }: LoadJobOptions,
): Promise<boolean> {
  const epoch = beginPlayerLoad();
  const store = usePlayerStore.getState();
  if (store.job?.id === jobId) {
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

  const startSeconds = positionSeconds ?? resumeSecondsFor(payload.detail);
  const chapter = buildChapter(
    { detail: payload.detail, manifest },
    { fromSeconds: startSeconds },
  );

  usePlayerStore.getState().setPlaylist({
    chapters: [chapter],
    source: {
      initSegmentUrl: manifest?.init_segment_url ?? null,
      mimeType: manifest?.mime_type ?? 'audio/mp4; codecs="mp4a.40.2"',
      audioEpoch: payload.detail.audio_epoch,
    },
    currentJobId: chapter.jobId,
    playIntent: autoplay,
  });
  if (startSeconds > 1) {
    // `streamSeconds` is element time; `startSeconds` is chapter timeline.
    usePlayerStore
      .getState()
      .requestSeek(startSeconds, startSeconds - chapter.audioStartSeconds);
  }

  const { id, status } = payload.detail;
  if (!isTerminalStatus(status) && autoplay) {
    // Keeps the scheduler's "someone is listening" signal honest when the
    // listener moved on. A paused load does not need the GPU.
    void api.activateJob(id).catch(() => undefined);
  }
  if (autoplay) void playerRequestGesture();
  return true;
}
