import {
  deriveActiveChunks,
  deriveActiveVersionMap,
} from "../features/reader/reader-model";
import { api } from "../lib/api";
import { getPlaybackBuffer } from "../state/playback-buffer";
import { getReaderSettings } from "../state/reader-settings";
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
async function refreshChapterChunks(chapter: PlaylistChapter): Promise<void> {
  const manifest = await api.getManifest(chapter.jobId).catch(() => null);
  if (!manifest) return;
  // The listener may have moved on (or the store been reset) while this was in
  // flight; writing then would apply this chapter's chunks to another stream.
  if (!chapterByJobId(usePlayerStore.getState().chapters, chapter.jobId))
    return;
  const chunks = writtenRunFromManifest(manifest);
  if (chunks.length <= chapter.chunks.length) return;
  usePlayerStore.getState().syncChapter({
    ...chapter,
    chunks,
    durationSeconds: chunks.reduce(
      (total, chunk) => total + chunk.duration_seconds,
      0,
    ),
  });
}

/**
 * The contiguous written run from the chapter's start, taken from a manifest.
 *
 * Deliberately manifest-only: the job detail carries the whole source text, and
 * refreshing a rendering chapter must not pull a book over the wire.
 */
export function writtenRunFromManifest(manifest: JobManifest): Chunk[] {
  const active = deriveActiveChunks(
    manifest.chunks,
    deriveActiveVersionMap(manifest.chunks, undefined),
  ).sort((left, right) => left.index - right.index);
  const run: Chunk[] = [];
  for (const chunk of active) {
    if (chunk.index !== run.length) break;
    if (chunk.status !== "written" || !chunk.segment_url) break;
    run.push(chunk);
  }
  return run;
}

/** How many manifest chunks start at or after the playhead. */
export function chunksAhead(chunks: Chunk[], playheadSeconds: number): number {
  return chunks.filter((chunk) => chunk.start_seconds >= playheadSeconds - 0.01)
    .length;
}
