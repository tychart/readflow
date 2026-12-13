import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import {
  invalidatePlaybackBufferCache,
  resetPlaybackBuffer,
  setPlaybackBuffer,
} from "../state/playback-buffer";
import { resetUserSettings, setUserSettings } from "../state/user-settings";
import type { Chunk } from "../types/api";
import { resetPlayerStore, usePlayerStore } from "./player-store";
import type { PlaylistChapter } from "./playlist";
import {
  chunksAhead,
  ensureStreamAhead,
  writtenRunFromManifest,
} from "./stream";

vi.mock("../lib/api", () => ({
  api: { getJob: vi.fn(), getManifest: vi.fn() },
}));

function chunk(index: number, overrides: Partial<Chunk> = {}): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: 4,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 0,
    ...overrides,
  };
}

function chapter(
  jobId: string,
  overrides: Partial<PlaylistChapter> = {},
): PlaylistChapter {
  return {
    jobId,
    title: jobId,
    isTerminal: true,
    audioEpoch: 0,
    initSegmentUrl: "/api/jobs/chunks/init",
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    folderId: null,
    nextJobId: null,
    previousJobId: null,
    audioStartSeconds: 0,
    streamStartSeconds: 0,
    chunks: [chunk(0)],
    durationSeconds: 4,
    jobDurationSeconds: 4,
    ...overrides,
  };
}

function openChapter(overrides: Partial<PlaylistChapter> = {}) {
  usePlayerStore.getState().setPlaylist({
    chapters: [chapter("job-1", overrides)],
  });
}

const getJob = vi.mocked(api.getJob);
const getManifest = vi.mocked(api.getManifest);

beforeEach(() => {
  resetPlayerStore();
  resetPlaybackBuffer();
  invalidatePlaybackBufferCache();
  resetUserSettings();
  resetUserSettings();
  // A small window keeps the decision arithmetic obvious.
  setPlaybackBuffer({ aheadChunks: 2, behindChunks: 1 });
  vi.clearAllMocks();
});

afterEach(() => {
  resetPlayerStore();
  vi.restoreAllMocks();
});

describe("chunksAhead", () => {
  test("counts the chunks still to be heard", () => {
    const chunks = [chunk(0), chunk(1), chunk(2)];
    expect(chunksAhead(chunks, 0)).toBe(3);
    expect(chunksAhead(chunks, 4)).toBe(2);
    expect(chunksAhead(chunks, 99)).toBe(0);
  });
});

describe("writtenRunFromManifest", () => {
  test("keeps the contiguous written run from an anchor", () => {
    const run = writtenRunFromManifest(
      {
        mime_type: "x",
        init_segment_url: null,
        audio_epoch: 0,
        chunks: [chunk(0), chunk(1), chunk(2), chunk(3), chunk(4)],
      },
      2,
    );
    expect(run.map((entry) => entry.index)).toEqual([2, 3, 4]);
  });

  test("keeps the contiguous written run from the start", () => {
    const run = writtenRunFromManifest({
      mime_type: "x",
      init_segment_url: null,
      audio_epoch: 0,
      chunks: [
        chunk(0),
        chunk(1),
        chunk(2, { status: "queued", segment_url: null }),
        chunk(3),
      ],
    });
    expect(run.map((entry) => entry.index)).toEqual([0, 1]);
  });
});

describe("ensureStreamAhead", () => {
  test("appends the next chapter to the running stream", async () => {
    openChapter({ nextJobId: "job-2" });
    getJob.mockResolvedValue({
      id: "job-2",
      title: "Chapter two",
      status: "completed",
      chunks: [chunk(0)],
    } as never);
    getManifest.mockResolvedValue({
      mime_type: "x",
      init_segment_url: "/init.mp4",
      audio_epoch: 0,
      chunks: [chunk(0)],
    } as never);

    await ensureStreamAhead();

    const state = usePlayerStore.getState();
    expect(state.chapters.map((entry) => entry.jobId)).toEqual([
      "job-1",
      "job-2",
    ]);
    // The chapter under the playhead did not change: the audio just got longer.
    expect(state.job?.id).toBe("job-1");
    expect(state.manifest?.chunks).toHaveLength(2);
  });

  test("does nothing while enough audio is queued ahead", async () => {
    openChapter({
      nextJobId: "job-2",
      chunks: [chunk(0), chunk(1), chunk(2)],
      durationSeconds: 12,
      jobDurationSeconds: 12,
    });

    await ensureStreamAhead();

    expect(getJob).not.toHaveBeenCalled();
  });

  test("does not continue when continuous play is off", async () => {
    setUserSettings({ continuousPlay: false });
    openChapter({ nextJobId: "job-2" });

    await ensureStreamAhead();

    expect(getJob).not.toHaveBeenCalled();
  });

  test("stops at the last chapter of the folder", async () => {
    openChapter({ nextJobId: null });
    await ensureStreamAhead();
    expect(getJob).not.toHaveBeenCalled();
  });

  test("refreshes an anchored chapter without pulling in earlier chunks", async () => {
    // The stream opened at chunk 2 of a job still rendering; chunks 0..3 are
    // written upstream, but only 2 and 3 belong to this chapter's stream.
    openChapter({
      isTerminal: false,
      audioStartSeconds: 8,
      chunks: [chunk(2)],
      durationSeconds: 4,
      jobDurationSeconds: 16,
      timelineChunks: [chunk(0), chunk(1), chunk(2)],
    });
    getManifest.mockResolvedValue({
      mime_type: "x",
      init_segment_url: "/init.mp4",
      audio_epoch: 0,
      chunks: [chunk(0), chunk(1), chunk(2), chunk(3)],
    } as never);

    await ensureStreamAhead();

    const state = usePlayerStore.getState();
    expect(state.chapters[0].chunks.map((entry) => entry.index)).toEqual([
      2, 3,
    ]);
    // Chunks before the anchor never re-enter the element: it does not contain
    // them, and appending them at stream 0 would play the wrong audio.
    expect(state.manifest?.chunks.map((entry) => entry.index)).toEqual([0, 1]);
    expect(state.chapters[0].timelineChunks).toHaveLength(4);
  });

  test("takes an init segment that only appears while the chapter renders", async () => {
    // A listener who presses play on a brand-new job opens a chapter whose
    // manifest has no init segment yet (`router.get_manifest` reports the file
    // on disk). The chapter has to learn it, or the stream never primes and the
    // reader sits on "Loading audio…" after the awaited chunk arrives.
    openChapter({
      isTerminal: false,
      initSegmentUrl: null,
      chunks: [],
      durationSeconds: 0,
      jobDurationSeconds: 0,
    });
    expect(usePlayerStore.getState().manifest?.init_segment_url).toBeNull();

    getManifest.mockResolvedValue({
      mime_type: 'audio/mp4; codecs="mp4a.40.2"',
      init_segment_url: "/api/jobs/job-1/chunks/init",
      audio_epoch: 0,
      chunks: [chunk(0)],
    } as never);

    await ensureStreamAhead();

    const state = usePlayerStore.getState();
    expect(state.chapters[0].initSegmentUrl).toBe(
      "/api/jobs/job-1/chunks/init",
    );
    expect(state.manifest?.init_segment_url).toBe(
      "/api/jobs/job-1/chunks/init",
    );
  });

  test("an absent init segment never erases a known one", async () => {
    openChapter({ isTerminal: false, chunks: [chunk(0)] });
    getManifest.mockResolvedValue({
      mime_type: 'audio/mp4; codecs="mp4a.40.2"',
      init_segment_url: null,
      audio_epoch: 0,
      chunks: [chunk(0), chunk(1)],
    } as never);

    await ensureStreamAhead();

    expect(usePlayerStore.getState().manifest?.init_segment_url).toBe(
      "/api/jobs/chunks/init",
    );
  });

  test("refreshes a chapter that is still rendering instead of moving on", async () => {
    openChapter({
      isTerminal: false,
      nextJobId: "job-2",
      chunks: [chunk(0)],
      durationSeconds: 4,
      jobDurationSeconds: 4,
    });
    getManifest.mockResolvedValue({
      mime_type: "x",
      init_segment_url: "/init.mp4",
      audio_epoch: 0,
      chunks: [chunk(0), chunk(1), chunk(2)],
    } as never);

    await ensureStreamAhead();

    const state = usePlayerStore.getState();
    expect(getJob).toHaveBeenCalledWith("job-1");
    expect(state.chapters[0].chunks).toHaveLength(3);
    expect(state.manifest?.chunks).toHaveLength(3);
  });
});
