import type { Chunk, JobManifest } from "../types/api";

/**
 * The codec every ReadFlow chunk is packaged with. The server always answers
 * AAC in fragmented MP4, so a chapter with no manifest yet still has a stream
 * type to fall back to.
 */
export const DEFAULT_STREAM_MIME = 'audio/mp4; codecs="mp4a.40.2"';

/**
 * Where a chapter's media comes from: the job's init segment (the codec
 * header) and the mime type it is packaged as.
 *
 * It lives on the chapter, not in one frozen copy per stream, because it is
 * **not known when a chapter is first opened**: a job that has not rendered a
 * chunk yet has no init segment, and the URL only appears when the first chunk
 * is packaged. A copy taken at open time would stay `null` forever and the
 * stream would never prime — a listener starting a live job sat on "Loading
 * audio…" even after the awaited chunk arrived. `buildPlaylistManifest`
 * therefore derives the stream's source from the origin chapter on every
 * rebuild.
 */
export interface ChapterSource {
  initSegmentUrl: string | null;
  mimeType: string;
}

/**
 * The player streams a **playlist of chapters as one continuous media stream**.
 *
 * A chapter boundary is where playback used to stop being continuous: it tore
 * down the `MediaSource`, started a new playback session with `play()`, and on a
 * phone with the screen off the OS accepted that session and then starved it
 * (the media clock advanced, nothing was audible). Native players avoid the
 * whole class of problem by keeping one stream and moving a chapter cursor
 * across it — append the next chapter's segments ahead of the playhead and the
 * listener crosses into it without a gap, without a new session and without any
 * "did the chapter end?" detection at all.
 *
 * Everything here is pure: chapters in, stream geometry out. The store derives
 * its current-chapter view from it, the provider decides what to append, and
 * the transport maps a chapter seek onto the stream.
 */
export interface PlaylistChapter {
  jobId: string;
  title: string | null;
  /** Terminal jobs are fully rendered: their audio will not grow. */
  isTerminal: boolean;
  audioEpoch: number;
  /** The job's init segment, or `null` while no chunk has been packaged yet. */
  initSegmentUrl: string | null;
  mimeType: string;
  folderId: string | null;
  nextJobId: string | null;
  previousJobId: string | null;
  /**
   * Job-timeline seconds of the first chunk this chapter contributes. `0` when
   * the chapter is played from its start; a resume starts at the containing
   * chunk's start.
   */
  audioStartSeconds: number;
  /** Stream (element) seconds where this chapter begins. */
  streamStartSeconds: number;
  /**
   * Every active chunk of the job, from index 0 — the chapter's own timeline.
   *
   * This is what the reader draws and seeks against, so a chapter opened at a
   * late position still shows the whole document with the playhead where the
   * listener actually is, instead of a strip that starts at the resume point.
   * Optional only so hand-built fixtures can omit it; `createChapter` always
   * sets it and the store falls back to `chunks`.
   */
  timelineChunks?: Chunk[];
  /**
   * The chunks this chapter **contributes to the stream**, in play order, from
   * `audioStartSeconds`. The pump appends only these (a resume must not load the
   * whole book), and `durationSeconds` is their sum.
   */
  chunks: Chunk[];
  /** Sum of the contributed durations: the chapter's length in the stream. */
  durationSeconds: number;
  /**
   * The chapter's **full** job length. `durationSeconds` is only the part this
   * stream carries (a resume starts mid-chapter), so clocks and the media
   * session must use this one or they read "15:25 / 1:45".
   */
  jobDurationSeconds: number;
}

/** A chapter's entry, before it is chained into a playlist. */
export function createChapter(input: {
  job: {
    id: string;
    title: string | null;
    isTerminal: boolean;
    audioEpoch: number;
    folderId: string | null;
    nextJobId: string | null;
    previousJobId: string | null;
  };
  /** The job's media source, as the manifest reports it right now. */
  source: ChapterSource;
  /** The stream contribution, from `audioStartSeconds`. */
  chunks: Chunk[];
  /** The job's whole timeline. Defaults to the contribution (a fresh chapter). */
  timelineChunks?: Chunk[];
  audioStartSeconds: number;
  jobDurationSeconds: number;
}): PlaylistChapter {
  return {
    jobId: input.job.id,
    title: input.job.title,
    isTerminal: input.job.isTerminal,
    audioEpoch: input.job.audioEpoch,
    initSegmentUrl: input.source.initSegmentUrl,
    mimeType: input.source.mimeType,
    folderId: input.job.folderId,
    nextJobId: input.job.nextJobId,
    previousJobId: input.job.previousJobId,
    audioStartSeconds: Math.max(0, input.audioStartSeconds),
    streamStartSeconds: 0,
    chunks: input.chunks,
    timelineChunks: input.timelineChunks ?? input.chunks,
    durationSeconds: sumDurations(input.chunks),
    jobDurationSeconds: Math.max(
      input.jobDurationSeconds,
      input.audioStartSeconds + sumDurations(input.chunks),
    ),
  };
}

function sumDurations(chunks: Chunk[]): number {
  return chunks.reduce((total, chunk) => total + chunk.duration_seconds, 0);
}

/**
 * Recompute each chapter's position in the stream. Call this after any change
 * to the list or to a chapter's chunks; the positions are derived, never stored
 * per-edit, so they cannot drift.
 */
export function chainChapters(chapters: PlaylistChapter[]): PlaylistChapter[] {
  let streamStart = 0;
  return chapters.map((chapter) => {
    const chained = {
      ...chapter,
      streamStartSeconds: streamStart,
      durationSeconds: sumDurations(chapter.chunks),
    };
    streamStart += chained.durationSeconds;
    return chained;
  });
}

/** Total audio in the stream. */
export function playlistDurationSeconds(chapters: PlaylistChapter[]): number {
  const last = chapters.at(-1);
  return last ? last.streamStartSeconds + last.durationSeconds : 0;
}

/** The chapter the playhead is inside (the last one if it is at the very end). */
export function chapterAtStreamSeconds(
  chapters: PlaylistChapter[],
  streamSeconds: number,
): PlaylistChapter | null {
  let current: PlaylistChapter | null = null;
  for (const chapter of chapters) {
    if (streamSeconds < chapter.streamStartSeconds) break;
    if (chapter.durationSeconds <= 0) continue;
    current = chapter;
  }
  return current ?? chapters.find((c) => c.durationSeconds > 0) ?? null;
}

export function chapterByJobId(
  chapters: PlaylistChapter[],
  jobId: string | null,
): PlaylistChapter | null {
  if (!jobId) return null;
  return chapters.find((chapter) => chapter.jobId === jobId) ?? null;
}

/** Stream seconds → chapter-timeline seconds. */
export function jobSecondsForStreamSeconds(
  chapter: PlaylistChapter,
  streamSeconds: number,
): number {
  return (
    chapter.audioStartSeconds +
    Math.max(0, streamSeconds - chapter.streamStartSeconds)
  );
}

/**
 * The flat manifest the media element appends from.
 *
 * Chunk indexes are renumbered **globally**: the player keys its append
 * bookkeeping on `chunk.index`, and every chapter has its own chunk 0.
 * `start_seconds` is cumulative in stream seconds for the same reason — in
 * sequence mode the segments are laid out back-to-back, so a gap in the
 * chapter's own timeline must not leave a hole here.
 *
 * The stream's source is the **origin chapter's** (the first one): the element
 * is opened with that job's init segment, and later chapters only append media
 * segments to it. Reading it from the chapter (instead of a copy taken when the
 * playlist was created) is what lets a live job's init segment appear mid-wait.
 */
export function buildPlaylistManifest(
  chapters: PlaylistChapter[],
): JobManifest | null {
  const origin = chapters[0];
  if (!origin) return null;
  const chunks: Chunk[] = [];
  let offset = 0;
  for (const chapter of chapters) {
    for (const chunk of chapter.chunks) {
      if (!chunk.segment_url) continue;
      chunks.push({
        ...chunk,
        index: chunks.length,
        start_seconds: offset,
      });
      offset += chunk.duration_seconds;
    }
  }
  return {
    mime_type: origin.mimeType,
    init_segment_url: origin.initSegmentUrl,
    chunks,
    audio_epoch: origin.audioEpoch,
  };
}
