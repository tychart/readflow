import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Chunk } from "../types/api";
import {
  registerPlayerControls,
  resetPlayerStore,
  usePlayerStore,
} from "./player-store";
import type { PlaylistChapter } from "./playlist";
import { seekToChunk, seekToJobSeconds, skipPlaybackBy } from "./transport";

function chunk(index: number): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: 4,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/job-1/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 0,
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
    folderId: null,
    nextJobId: null,
    previousJobId: null,
    audioStartSeconds: 0,
    streamStartSeconds: 0,
    chunks: [chunk(0), chunk(1), chunk(2)],
    durationSeconds: 12,
    ...overrides,
  };
}

let evicted = false;

function installControls() {
  registerPlayerControls({
    isSecondsBehindRetainedAudio: vi.fn(() => evicted),
    isSecondsLoaded: vi.fn(() => true),
    pausePlayback: vi.fn(),
    requestUserGesturePlay: vi.fn(async () => true),
    seekToSeconds: vi.fn(),
    seekWithinBuffered: vi.fn(() => null),
    setPlaybackRate: vi.fn(),
  });
}

function openStream({
  chapters = [chapter("job-1")],
  currentTimeSeconds = 0,
}: {
  chapters?: PlaylistChapter[];
  currentTimeSeconds?: number;
} = {}) {
  usePlayerStore.getState().setPlaylist({
    chapters,
    source: {
      initSegmentUrl: "/init.mp4",
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      audioEpoch: 0,
    },
  });
  usePlayerStore.getState().syncOutputs({
    currentTimeSeconds,
    isStreamPrimed: true,
    renderedDurationSeconds: 12,
  });
}

beforeEach(() => {
  resetPlayerStore();
  evicted = false;
  installControls();
});

afterEach(() => {
  registerPlayerControls(null);
  resetPlayerStore();
  vi.restoreAllMocks();
});

describe("seekToJobSeconds", () => {
  test("maps a chapter position onto the stream", () => {
    openStream();

    seekToJobSeconds(6);

    const state = usePlayerStore.getState();
    expect(state.pendingSeekJobSeconds).toBe(6);
    expect(state.pendingSeekStreamSeconds).toBe(6);
  });

  test("stays inside the chapter it belongs to", () => {
    openStream();

    // Chapter timeline is 0..12; a jump past the end lands on the end.
    seekToJobSeconds(99);

    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(12);
  });

  test("maps an appended chapter's timeline into the stream", () => {
    openStream({ chapters: [chapter("job-1"), chapter("job-2")] });
    usePlayerStore.getState().setCurrentChapter("job-2");

    seekToJobSeconds(4);

    // Chapter two starts at stream 12, so job time 4 is stream 16.
    expect(usePlayerStore.getState().pendingSeekStreamSeconds).toBe(16);
  });

  test("reopens the stream when the target was evicted", () => {
    openStream();
    evicted = true;
    const before = usePlayerStore.getState().streamRestartKey;

    seekToJobSeconds(6);

    expect(usePlayerStore.getState().streamRestartKey).toBe(before + 1);
  });

  test("seeks to a chunk's start", () => {
    openStream();
    seekToChunk(2);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(8);
  });
});

describe("skipPlaybackBy", () => {
  test("skips forward within the chapter", () => {
    openStream({ currentTimeSeconds: 2 });
    skipPlaybackBy(5);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(7);
  });

  test("clamps at the end of the chapter instead of jumping into the next one", () => {
    openStream({
      chapters: [chapter("job-1"), chapter("job-2")],
      currentTimeSeconds: 10,
    });

    skipPlaybackBy(10);

    const state = usePlayerStore.getState();
    expect(state.pendingSeekJobSeconds).toBe(12);
    // Still chapter one: a skip never silently crosses a chapter boundary.
    expect(state.job?.id).toBe("job-1");
  });

  test("clamps at the start of the chapter", () => {
    openStream({ currentTimeSeconds: 2 });
    skipPlaybackBy(-10);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(0);
  });
});
