import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Chunk } from "../types/api";
import {
  registerPlayerControls,
  resetPlayerStore,
  usePlayerStore,
} from "./player-store";
import { seekToChunk, seekToJobSeconds, skipPlaybackBy } from "./transport";

function buildChunk(index: number): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: 4,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/job-1/chunks/${index}`,
    peaks_url: `/api/jobs/job-1/chunks/${index}/peaks`,
    deprecated: false,
    reprocessing: false,
    char_start: index * 5,
    char_end: index * 5 + 4,
  };
}

let controls: {
  seekToSeconds: ReturnType<typeof vi.fn>;
  seekWithinBuffered: ReturnType<typeof vi.fn>;
  isSecondsLoaded: ReturnType<typeof vi.fn>;
  isSecondsBehindRetainedAudio: ReturnType<typeof vi.fn>;
};

function installControls({
  loaded = true,
  behindRetained = false,
  withinBuffered = null as number | null,
} = {}) {
  controls = {
    seekToSeconds: vi.fn(),
    seekWithinBuffered: vi.fn(() => withinBuffered),
    isSecondsLoaded: vi.fn(() => loaded),
    isSecondsBehindRetainedAudio: vi.fn(() => behindRetained),
  };
  registerPlayerControls({
    ...controls,
    pausePlayback: vi.fn(),
    requestUserGesturePlay: vi.fn(async () => true),
    setPlaybackRate: vi.fn(),
  });
}

/** Open a three-chunk, 12s chapter with the playhead where the test wants it. */
function openChapter({
  anchorIndex = 0,
  currentTimeSeconds = 0,
  renderedDurationSeconds = 12,
} = {}) {
  const store = usePlayerStore.getState();
  store.openJob({
    id: "job-1",
    title: "Chapter one",
    isTerminal: true,
    audioEpoch: 0,
    folderId: null,
    nextJobId: null,
    previousJobId: null,
  });
  store.setStream({
    manifest: null,
    chunks: [buildChunk(0), buildChunk(1), buildChunk(2)],
    durationSeconds: 12,
  });
  store.setAnchorIndex(anchorIndex, anchorIndex * 4);
  store.syncOutputs({
    currentTimeSeconds,
    isStreamPrimed: true,
    renderedDurationSeconds,
  });
}

beforeEach(() => {
  resetPlayerStore();
  installControls();
});

afterEach(() => {
  registerPlayerControls(null);
  resetPlayerStore();
  vi.restoreAllMocks();
});

describe("seekToJobSeconds", () => {
  test("moves the anchor and its offset together", () => {
    openChapter();

    seekToJobSeconds(6);

    const state = usePlayerStore.getState();
    expect(state.anchorIndex).toBe(1);
    expect(state.anchorOffsetSeconds).toBe(4);
    expect(state.pendingSeekJobSeconds).toBe(6);
  });

  test("reopens the stream when the same anchor no longer holds the audio", () => {
    openChapter({ anchorIndex: 1 });
    installControls({ loaded: false });
    const before = usePlayerStore.getState().streamRestartKey;

    seekToJobSeconds(5);

    expect(usePlayerStore.getState().streamRestartKey).toBe(before + 1);
  });

  test("does not reopen when the anchor moved (that rebuilds by itself)", () => {
    openChapter({ anchorIndex: 0 });
    installControls({ loaded: false });
    const before = usePlayerStore.getState().streamRestartKey;

    seekToJobSeconds(9);

    expect(usePlayerStore.getState().streamRestartKey).toBe(before);
  });

  test("does not activate a terminal job", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    openChapter();

    seekToJobSeconds(6);
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("seeks to a chunk's start", () => {
    openChapter();
    seekToChunk(2);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(8);
  });
});

describe("skipPlaybackBy", () => {
  test("crosses the playback anchor instead of clamping to it", () => {
    // Two seconds into the stream that starts at chunk 1 (4s).
    openChapter({ anchorIndex: 1, currentTimeSeconds: 2 });

    skipPlaybackBy(-10);

    const state = usePlayerStore.getState();
    expect(state.anchorIndex).toBe(0);
    expect(state.pendingSeekJobSeconds).toBe(0);
  });

  test("seeks inside the retained audio without moving the anchor", () => {
    openChapter({ anchorIndex: 0, currentTimeSeconds: 8 });
    installControls({ withinBuffered: 6 });

    skipPlaybackBy(-2);

    expect(controls.seekWithinBuffered).toHaveBeenCalledWith(6);
    expect(usePlayerStore.getState().anchorIndex).toBe(0);
  });

  test("reopens when the target was evicted", () => {
    openChapter({ anchorIndex: 0, currentTimeSeconds: 8 });
    installControls({ behindRetained: true });

    skipPlaybackBy(-10);

    expect(usePlayerStore.getState().anchorIndex).toBe(0);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(0);
  });

  test("clamps a forward skip to the rendered end", () => {
    openChapter({ anchorIndex: 0, currentTimeSeconds: 8 });
    installControls({ withinBuffered: null });

    skipPlaybackBy(10);

    // Not loaded ahead: the player is told to go to the last playable second
    // and enters its waiting state.
    expect(controls.seekToSeconds).toHaveBeenCalledWith(expect.closeTo(12, 5));
  });
});
