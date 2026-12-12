import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Chunk } from "../types/api";
import {
  registerPlayerControls,
  resetPlayerStore,
  usePlayerStore,
} from "./player-store";
import type { PlaylistChapter } from "./playlist";
import { seekToJobSeconds, skipPlaybackBy } from "./transport";

const loadJobIntoPlayer = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./load", () => ({ loadJobIntoPlayer }));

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
    jobDurationSeconds: 12,
    ...overrides,
  };
}

let loaded = true;

function installControls(overrides: { loaded?: boolean } = {}) {
  loaded = overrides.loaded ?? true;
  registerPlayerControls({
    isSecondsBehindRetainedAudio: vi.fn(() => false),
    isSecondsLoaded: vi.fn(() => loaded),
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
  installControls();
});

afterEach(() => {
  registerPlayerControls(null);
  resetPlayerStore();
  loadJobIntoPlayer.mockReset();
  loadJobIntoPlayer.mockResolvedValue(true);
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

  test("reopens when the target is not in memory", () => {
    openStream();
    // Not loaded and not buffered: the only way to land exactly is to reopen.
    installControls({ loaded: false });
    seekToJobSeconds(6);
    expect(loadJobIntoPlayer).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ positionSeconds: 6, restart: true }),
    );
  });
});

describe("skipPlaybackBy", () => {
  test("skips forward within the chapter", () => {
    openStream({ currentTimeSeconds: 2 });
    skipPlaybackBy(5);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(7);
  });

  test("crosses into the next chapter when it is part of the stream", () => {
    openStream({
      chapters: [chapter("job-1"), chapter("job-2")],
      currentTimeSeconds: 10,
    });

    skipPlaybackBy(10);

    const state = usePlayerStore.getState();
    // 20s is 8s into chapter two (chapter one is 12s long).
    expect(state.pendingSeekStreamSeconds).toBe(20);
    expect(state.job?.id).toBe("job-2");
    expect(state.pendingSeekJobSeconds).toBe(8);
  });

  test("opens the next chapter when it is not loaded yet", () => {
    openStream({
      chapters: [chapter("job-1", { nextJobId: "job-2" })],
      currentTimeSeconds: 10,
    });

    skipPlaybackBy(10);

    expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", {
      autoplay: false,
      positionSeconds: 0,
      positionFromEnd: undefined,
      restart: true,
    });
  });

  test("reaches back into the previous chapter's tail", () => {
    openStream({
      chapters: [chapter("job-1", { previousJobId: "job-0" })],
      currentTimeSeconds: 2,
    });

    skipPlaybackBy(-10);

    expect(loadJobIntoPlayer).toHaveBeenCalledWith(
      "job-0",
      expect.objectContaining({
        autoplay: false,
        positionFromEnd: 8,
        restart: true,
      }),
    );
  });

  test("goes to the very start when there is nothing before the stream", () => {
    openStream({ currentTimeSeconds: 2 });
    skipPlaybackBy(-10);
    expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-1", {
      autoplay: false,
      positionSeconds: 0,
      positionFromEnd: undefined,
      restart: true,
    });
  });

  test("reopens when a jump is before the audio the stream holds", () => {
    // The listener resumed at 40s: the stream begins there, so a jump to 8s
    // cannot be a seek.
    openStream({
      chapters: [chapter("job-1", { audioStartSeconds: 40 })],
      currentTimeSeconds: 0,
    });
    seekToJobSeconds(8);
    expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-1", {
      autoplay: false,
      positionSeconds: 8,
      positionFromEnd: undefined,
      restart: true,
    });
  });
});
