import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Chunk, JobDetail, JobManifest } from "../types/api";
import { loadJobIntoPlayer } from "./load";
import { resetPlayerStore, usePlayerStore } from "./player-store";

function buildChunk(index: number, overrides: Partial<Chunk> = {}): Chunk {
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
    ...overrides,
  };
}

function buildDetail(overrides: Partial<JobDetail> = {}): JobDetail {
  const chunks = [buildChunk(0), buildChunk(1), buildChunk(2)];
  return {
    id: "job-1",
    title: "First book",
    status: "completed",
    voice_id: "suzy",
    model_id: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    is_active_listening: false,
    render_to_end: false,
    total_chunks_emitted: 3,
    total_chunks_completed: 3,
    buffered_seconds: 12,
    completed_seconds: 0,
    active_chunk_version: {},
    source_kind: "text",
    source_text: "Hello there.",
    plan_version: 1,
    chunks,
    ...overrides,
  } as JobDetail;
}

function buildManifest(chunks: Chunk[]): JobManifest {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    chunks,
    audio_epoch: 0,
  };
}

let detail: JobDetail;

beforeEach(() => {
  resetPlayerStore();
  detail = buildDetail();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/manifest")) {
      return { ok: true, json: async () => buildManifest(detail.chunks) };
    }
    return { ok: true, json: async () => detail };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  resetPlayerStore();
  vi.restoreAllMocks();
});

describe("loadJobIntoPlayer", () => {
  test("opens a job resumed at its saved position", async () => {
    detail = buildDetail({
      status: "paused",
      progress: {
        fraction: 0.5,
        read_status: "in_progress",
        heard_chunks: [0],
        remaining_seconds: 6,
        position_seconds: 6,
      },
    });

    await loadJobIntoPlayer("job-1", { autoplay: false });

    const state = usePlayerStore.getState();
    expect(state.job?.id).toBe("job-1");
    expect(state.job?.title).toBe("First book");
    // 6s is inside chunk 1, so the stream starts there and seeks 2s in.
    expect(state.anchorIndex).toBe(1);
    expect(state.anchorOffsetSeconds).toBe(4);
    expect(state.pendingSeekJobSeconds).toBe(6);
    expect(state.playIntent).toBe(false);
    expect(state.manifest?.chunks).toHaveLength(2);
  });

  test("keeps the whole timeline when the stream opens at a later chunk", async () => {
    const chunks = Array.from({ length: 30 }, (_, index) => buildChunk(index));
    detail = buildDetail({
      chunks,
      total_chunks_emitted: 30,
      total_chunks_completed: 30,
      buffered_seconds: 120,
    });

    await loadJobIntoPlayer("job-1", {
      autoplay: false,
      positionSeconds: 112,
    });

    const state = usePlayerStore.getState();
    // The stream starts at chunk 28 (job second 112)...
    expect(state.anchorIndex).toBe(28);
    expect(state.anchorOffsetSeconds).toBe(112);
    expect(state.chapterAudioStartSeconds).toBe(112);
    expect(state.manifest?.chunks).toHaveLength(2);
    // ...but the bar still spans the whole 120s job.
    expect(state.chunks).toHaveLength(30);
    expect(state.durationSeconds).toBe(120);
  });

  test("counts a reprocessed chunk once in the job duration", async () => {
    detail = buildDetail({
      chunks: [
        buildChunk(0),
        buildChunk(1, { version: 0 }),
        buildChunk(1, { version: 1 }),
        buildChunk(2),
      ],
      active_chunk_version: { 1: 1 },
      total_chunks_emitted: 3,
    });

    await loadJobIntoPlayer("job-1", { autoplay: false, positionSeconds: 0 });

    // Three chunks of 4s. Summing the raw record list (which keeps the
    // superseded take) used to report 16s and inflate the clock.
    expect(usePlayerStore.getState().durationSeconds).toBe(12);
    expect(usePlayerStore.getState().chunks).toHaveLength(3);
  });

  test("starts a finished job over instead of resuming at its end", async () => {
    detail = buildDetail({
      progress: {
        fraction: 1,
        read_status: "read",
        heard_chunks: [0, 1, 2],
        remaining_seconds: 0,
        position_seconds: 12,
      },
    });

    await loadJobIntoPlayer("job-1", { autoplay: true });

    const state = usePlayerStore.getState();
    expect(state.anchorIndex).toBe(0);
    expect(state.pendingSeekJobSeconds).toBeNull();
    expect(state.playIntent).toBe(true);
  });

  test("honours an explicit start position", async () => {
    await loadJobIntoPlayer("job-1", {
      autoplay: false,
      positionSeconds: 9,
    });

    const state = usePlayerStore.getState();
    expect(state.anchorIndex).toBe(2);
    expect(state.anchorOffsetSeconds).toBe(8);
    expect(state.pendingSeekJobSeconds).toBe(9);
  });

  test("uses a preloaded payload instead of fetching", async () => {
    const payload = { detail, manifest: buildManifest(detail.chunks) };

    await loadJobIntoPlayer("job-1", { autoplay: false, preloaded: payload });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().job?.id).toBe("job-1");
  });

  test("re-loading the open job never rebuilds the stream", async () => {
    await loadJobIntoPlayer("job-1", { autoplay: false });
    const sourceBefore = usePlayerStore.getState().manifest;

    await loadJobIntoPlayer("job-1", { autoplay: true });

    const state = usePlayerStore.getState();
    expect(state.manifest).toBe(sourceBefore);
    expect(state.anchorIndex).toBe(0);
    // Pressing play on the chapter that is already open only starts it.
    expect(state.playIntent).toBe(true);
  });

  test("activates the job only when it is actually going to play", async () => {
    detail = buildDetail({ status: "paused" });
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

    await loadJobIntoPlayer("job-1", { autoplay: false });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/activate")),
    ).toBe(false);

    resetPlayerStore();
    fetchMock.mockClear();
    await loadJobIntoPlayer("job-1", { autoplay: true });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/activate")),
    ).toBe(true);
  });

  test("a load that resolves after the player was closed writes nothing", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = vi.fn(async () => {
      await gate;
      return { ok: true, json: async () => detail };
    }) as unknown as typeof fetch;

    const loading = loadJobIntoPlayer("job-1", { autoplay: true });
    // Signed out (or the store was reset) while the request was in flight.
    resetPlayerStore();
    release();
    await loading;

    expect(usePlayerStore.getState().job).toBeNull();
  });

  test("reports failure instead of loading an unknown job", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ detail: "Job not found" }),
    })) as unknown as typeof fetch;

    expect(await loadJobIntoPlayer("nope", { autoplay: true })).toBe(false);
    expect(usePlayerStore.getState().job).toBeNull();
  });
});

describe("loadJobIntoPlayer stream source", () => {
  test("opens a job whose init segment does not exist yet", async () => {
    // `router.get_manifest` only reports an init segment once a chunk has been
    // packaged, so a listener starting a live job opens on `null`. The chapter
    // records that as its source and `syncChapter` refreshes it with the first
    // chunk — the reason the source cannot be frozen when the stream is opened.
    detail = buildDetail({
      status: "queued",
      chunks: [],
      total_chunks_emitted: 0,
      total_chunks_completed: 0,
      buffered_seconds: 0,
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/manifest")) {
        return {
          ok: true,
          json: async () => ({
            mime_type: 'audio/mp4; codecs="mp4a.40.2"',
            init_segment_url: null,
            chunks: [],
            audio_epoch: 0,
          }),
        };
      }
      return { ok: true, json: async () => detail };
    }) as unknown as typeof fetch;

    await loadJobIntoPlayer("job-1", { autoplay: true });

    const state = usePlayerStore.getState();
    expect(state.playIntent).toBe(true);
    expect(state.chapters[0].initSegmentUrl).toBeNull();
    expect(state.manifest?.init_segment_url).toBeNull();
    expect(state.manifest?.mime_type).toBe('audio/mp4; codecs="mp4a.40.2"');
  });
});
