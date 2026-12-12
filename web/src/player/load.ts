import { isTerminalStatus } from "../features/reader/chunk-utils";
import {
  buildStreamManifest,
  chunkIndexAtSeconds,
  deriveActiveChunks,
  deriveActiveVersionMap,
  derivePlaybackModel,
  resumePositionSeconds,
} from "../features/reader/reader-model";
import { api } from "../lib/api";
import type { JobDetail, JobManifest } from "../types/api";
import {
  beginPlayerLoad,
  isPlayerLoadCurrent,
  playerRequestGesture,
  usePlayerStore,
} from "./player-store";

/**
 * Hand a job to the player.
 *
 * The player is deliberately independent of what the reader is showing: the
 * route is a *document you are looking at*, while the player owns *the chapter
 * you are listening to*. Opening another chapter therefore must not rebuild the
 * stream, and starting one is an explicit action ("Play chapter").
 *
 * It is also what background auto-advance uses. Swapping the stream from here
 * avoids mounting the next chapter's document in the background, which for a
 * book means fetching and rendering thousands of blocks on a locked phone.
 *
 * Note the dependency on `features/reader/reader-model`: those helpers are the
 * playback-timeline math (anchors, the contiguous rendered run, stream
 * renaming). They are pure and belong in `player/` eventually; the reader also
 * consumes them today, which is why they still live there.
 */
export interface PreloadedJob {
  detail: JobDetail;
  manifest: JobManifest | null;
}

export interface LoadJobOptions {
  /** Start playing as soon as the new stream has audio. */
  autoplay: boolean;
  /** Job-timeline seconds to start from; defaults to the saved position. */
  positionSeconds?: number | null;
  /** Payload the caller already loaded (the reader page), so nothing refetches. */
  preloaded?: PreloadedJob;
}

/**
 * Load `jobId` into the player and return whether it is now the open job.
 *
 * Re-loading the job that is already open never rebuilds the stream: it only
 * (re)starts playback, so pressing play on a paused chapter, or auto-advance
 * firing twice, cannot interrupt audio.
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

  let payload: PreloadedJob;
  try {
    payload =
      preloaded ??
      ({
        detail: await api.getJob(jobId),
        manifest: await api.getManifest(jobId),
      } satisfies PreloadedJob);
  } catch {
    return false;
  }
  const detail = payload.detail;
  const manifest =
    payload.manifest ?? (await api.getManifest(jobId).catch(() => null));
  // The player may have been closed (logout, reset) while this was in flight.
  if (!isPlayerLoadCurrent(epoch)) return false;
  const isTerminal = isTerminalStatus(detail.status);
  const activeVersions = deriveActiveVersionMap(
    detail.chunks,
    detail.active_chunk_version,
  );
  const activeChunks = deriveActiveChunks(detail.chunks, activeVersions);

  // The document's total duration is anchor-independent, so read it once with a
  // neutral anchor and then resolve the real starting chunk from it.
  const { knownDurationSeconds } = derivePlaybackModel(
    detail.chunks,
    activeChunks,
    activeVersions,
    0,
  );
  const startSeconds =
    positionSeconds ??
    resumePositionSeconds(
      detail.progress?.position_seconds ?? 0,
      knownDurationSeconds,
      isTerminal,
    );
  const anchorIndex =
    startSeconds > 1
      ? chunkIndexAtSeconds(activeChunks, startSeconds)
      : (activeChunks[0]?.index ?? 0);
  const { contiguousReadyChunks, anchorOffsetSeconds } = derivePlaybackModel(
    detail.chunks,
    activeChunks,
    activeVersions,
    anchorIndex,
  );

  const next = usePlayerStore.getState();
  next.openJob({
    id: detail.id,
    title: detail.title,
    isTerminal,
    audioEpoch: detail.audio_epoch,
    folderId: detail.folder_id ?? null,
    nextJobId: detail.next_job_id ?? null,
    previousJobId: detail.previous_job_id ?? null,
  });
  next.setStream({
    manifest: buildStreamManifest(manifest, contiguousReadyChunks),
    chunks: activeChunks,
    durationSeconds: knownDurationSeconds,
  });
  // Written together: the player maps a pending seek through the offset.
  next.setAnchorIndex(anchorIndex, anchorOffsetSeconds);
  next.requestSeek(startSeconds > 1 ? startSeconds : null);
  next.setPlayIntent(autoplay);

  if (!isTerminal && autoplay) {
    // Keeps the scheduler's "someone is listening" signal honest when the
    // listener moved on; the response is not needed here (the reader patches
    // its own copy from its events). A paused load does not need the GPU.
    void api.activateJob(detail.id).catch(() => undefined);
  }
  if (autoplay) void playerRequestGesture();
  return true;
}
