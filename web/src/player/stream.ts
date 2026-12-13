import { isTerminalStatus } from "../features/reader/chunk-utils";
import {
  deriveActiveChunks,
  deriveActiveVersionMap,
} from "../features/reader/reader-model";
import { api } from "../lib/api";
import { getPlaybackBuffer } from "../state/playback-buffer";
import { getReaderSettings } from "../state/user-settings";
import type { Chunk, JobManifest } from "../types/api";
import { usePlayerStore } from "./player-store";
import { chapterByJobId, type PlaylistChapter } from "./playlist";

/**
 * Keep the stream topped up: this is what replaced "auto-advance".
 *
 * The player is one continuous timeline, so continuing into the next chapter is
 * an **append**, not a new playback session: the media element never stops, the
 * OS keeps the same audio session, and a locked phone keeps playing. The
 * listener's buffer settings decide how much audio is kept queued ahead.
 *
 * `ensureStreamAhead` is called on every playback tick and must stay cheap: it
 * exits immediately while enough audio is queued, and one fetch at a time.
 */
let inFlight = false;

/** One appending step: either more chunks of a rendering chapter, or a new one. */
export async function ensureStreamAhead(): Promise<void> {
  if (inFlight) return;

  const state = usePlayerStore.getState();
  const { chapters, manifest, currentTimeSeconds } = state;
  const last = chapters.at(-1);
  if (!last || !manifest) return;
  if (!getReaderSettings().continuousPlay) return;

  const { aheadChunks } = getPlaybackBuffer();
  if (chunksAhead(manifest.chunks, currentTimeSeconds) >= aheadChunks) return;
  if (!last.isTerminal) {
    // The chapter being appended is still rendering: refresh its chunks
    // instead of moving on. Its job detail is unchanged.
    inFlight = true;
    try {
      await refreshChapterChunks(last);
    } finally {
      inFlight = false;
    }
    return;
  }
  const nextJobId = last.nextJobId;
  if (!nextJobId) return;
  if (chapterByJobId(state.chapters, nextJobId)) return;

  inFlight = true;
  try {
    const [detail, manifestB] = await Promise.all([
      api.getJob(nextJobId),
      api.getManifest(nextJobId),
    ]);
    // A newer stream (the listener opened something else) wins.
    if (usePlayerStore.getState().chapters.at(-1)?.jobId !== last.jobId) return;
    const { buildChapter } = await import("./load");
    usePlayerStore
      .getState()
      .appendChapter(
        buildChapter({ detail, manifest: manifestB }, { fromSeconds: 0 }),
      );
  } catch {
    // Offline or the job vanished: the next tick tries again.
  } finally {
    inFlight = false;
  }
}

/**
 * Re-read one chapter's manifest and take its new chunks.
 *
 * Used while a chapter is still being rendered, so a stream that catches up to
 * the producer keeps growing instead of stalling.
 */
export async function refreshChapterChunks(
  chapter: PlaylistChapter,
): Promise<void> {
  const [detail, manifest] = await Promise.all([
    Promise.resolve(api.getJob(chapter.jobId)).catch(() => null),
    Promise.resolve(api.getManifest(chapter.jobId)).catch(() => null),
  ]);
  if (!manifest) return;
  // The listener may have moved on (or the store been reset) while this was in
  // flight; writing then would apply this chapter's chunks to another stream.
  if (!chapterByJobId(usePlayerStore.getState().chapters, chapter.jobId))
    return;
  // Only this chapter's contribution: a chapter that resumed mid-job must never
  // be handed the job's earlier chunks, which the element does not contain.
  const anchorIndex = chapter.chunks[0]?.index ?? 0;
  const chunks = writtenRunFromManifest(manifest, anchorIndex);
  const timelineChunks = activeChunksFromManifest(manifest);
  usePlayerStore.getState().syncChapter({
    ...chapter,
    title: detail?.title ?? chapter.title,
    isTerminal: detail ? isTerminalStatus(detail.status) : chapter.isTerminal,
    audioEpoch: detail?.audio_epoch ?? chapter.audioEpoch,
    // The init segment only exists once a chunk has been packaged, so a fresh
    // load of a live job opens with `null` and learns it here. Only the origin
    // chapter's source reaches the stream, so this is what un-sticks a listener
    // who pressed play before the first chunk was rendered. An absent URL never
    // erases a known one.
    initSegmentUrl: manifest.init_segment_url ?? chapter.initSegmentUrl,
    mimeType: manifest.mime_type,
    folderId: detail?.folder_id ?? chapter.folderId,
    nextJobId: detail?.next_job_id ?? chapter.nextJobId,
    previousJobId: detail?.previous_job_id ?? chapter.previousJobId,
    chunks,
    timelineChunks,
    durationSeconds: chunks.reduce(
      (total, chunk) => total + chunk.duration_seconds,
      0,
    ),
    jobDurationSeconds: timelineChunks.reduce(
      (total, chunk) => total + chunk.duration_seconds,
      0,
    ),
  });
}

/** Reconcile every loaded chapter after a WebSocket reconnect. */
export async function refreshLoadedChapters(): Promise<void> {
  const chapters = [...usePlayerStore.getState().chapters];
  for (const chapter of chapters) await refreshChapterChunks(chapter);
}

/** One active take per index, in index order (the chapter's whole timeline). */
function activeChunksFromManifest(manifest: JobManifest): Chunk[] {
  return deriveActiveChunks(
    manifest.chunks,
    deriveActiveVersionMap(manifest.chunks, undefined),
  ).sort((left, right) => left.index - right.index);
}

/**
 * The contiguous written run from `fromIndex` onward, taken from a manifest.
 *
 * Deliberately manifest-only: the job detail carries the whole source text, and
 * refreshing a rendering chapter must not pull a book over the wire. `fromIndex`
 * is the chapter's first contributed chunk: a chapter that resumed mid-job owns
 * only the audio from there, and the run has to start at that chunk rather than
 * at zero.
 */
export function writtenRunFromManifest(
  manifest: JobManifest,
  fromIndex = 0,
): Chunk[] {
  const active = activeChunksFromManifest(manifest);
  const run: Chunk[] = [];
  let expected = fromIndex;
  for (const chunk of active) {
    if (chunk.index < fromIndex) continue;
    if (chunk.index !== expected) break;
    if (chunk.status !== "written" || !chunk.segment_url) break;
    run.push(chunk);
    expected += 1;
  }
  return run;
}

/** How many manifest chunks start at or after the playhead. */
export function chunksAhead(chunks: Chunk[], playheadSeconds: number): number {
  return chunks.filter((chunk) => chunk.start_seconds >= playheadSeconds - 0.01)
    .length;
}
