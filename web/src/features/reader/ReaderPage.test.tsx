import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, vi } from "vitest";
import { PlayerProvider } from "../../player/PlayerProvider";
import { resetPlayerStore, usePlayerStore } from "../../player/player-store";
import { getReaderTitle, setReaderTitle } from "../../state/reader-title";
import { useAppStore } from "../../state/store";
import {
  getReaderSettings,
  resetUserSettings,
  setUserSettings,
} from "../../state/user-settings";
import type { Chunk, JobDetail, JobStatus } from "../../types/api";
import { ReaderPage } from "./ReaderPage";

/** The reader's <audio> element lives in a shadow root (see ShadowAudio), so it
 *  is deliberately invisible to `document.querySelector(".reader audio")`-style
 *  lookups — reach it through the host element instead. */
function readerAudio(container: HTMLElement): HTMLAudioElement {
  const host = container.querySelector<HTMLElement>(
    '[data-testid="reader-audio-host"]',
  );
  const audio = host?.shadowRoot?.querySelector("audio");
  if (!audio) {
    throw new Error("reader audio element not found");
  }
  return audio;
}

/* jsdom does not implement PointerEvent; provide a minimal polyfill so the
 * timeline's pointer-based seek interactions can be exercised. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
    this.isPrimary = init.isPrimary ?? true;
  }
}

Object.defineProperty(window, "PointerEvent", {
  configurable: true,
  value: TestPointerEvent,
});

const originalFetch = globalThis.fetch;
const originalMediaSource = window.MediaSource;

afterEach(() => {
  cleanup();
  resetPlayerStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: originalMediaSource,
  });
  useAppStore.setState({ runtimeStatus: null });
});

function buildReaderJob(
  chunkCount: number,
  status: JobStatus = "queued",
): JobDetail {
  return {
    id: "job-1",
    title: "Reader job",
    status,
    voice_id: "suzy",
    model_id: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    is_active_listening: status === "playing",
    render_to_end: false,
    total_chunks_emitted: chunkCount,
    total_chunks_completed: chunkCount,
    buffered_seconds: chunkCount * 4,
    completed_seconds: 0,
    active_chunk_version: {} as Record<number, number>,
    source_kind: "text",
    source_text: "A reader page test.",
    plan_version: 1,
    chunks: Array.from({ length: chunkCount }, (_, index) => ({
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
      char_start: index * 20,
      char_end: index * 20 + 19,
    })),
    failed_reason: null,
    audio_epoch: 0,
  };
}

function buildManifest(chunkCount: number) {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    audio_epoch: 0,
    chunks: Array.from({ length: chunkCount }, (_, index) => ({
      index,
      status: "written" as const,
      duration_seconds: 4,
      start_seconds: index * 4,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: `/api/jobs/job-1/chunks/${index}`,
      peaks_url: `/api/jobs/job-1/chunks/${index}/peaks`,
      deprecated: false,
      reprocessing: false,
      char_start: index * 20,
      char_end: index * 20 + 19,
    })),
  };
}

function buildReaderJobWithChunks(
  chunks: Chunk[],
  status: JobStatus = "queued",
): JobDetail {
  const writtenChunkCount = chunks.filter(
    (chunk) => chunk.status === "written",
  ).length;
  return {
    ...buildReaderJob(0, status),
    status,
    is_active_listening: status === "playing",
    render_to_end: false,
    total_chunks_emitted: chunks.length,
    total_chunks_completed: writtenChunkCount,
    buffered_seconds: chunks
      .filter((chunk) => chunk.status === "written")
      .reduce((total, chunk) => total + chunk.duration_seconds, 0),
    audio_epoch: 0,
    chunks,
  };
}

function buildManifestFromChunks(chunks: Chunk[]) {
  const enriched = chunks.map((c) => ({
    ...c,
    version: c.version ?? 0,
    deprecated: c.deprecated ?? false,
    reprocessing: c.reprocessing ?? false,
  }));
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    audio_epoch: 0,
    chunks: enriched,
  };
}

function seedStore(
  overrides?: Partial<ReturnType<typeof useAppStore.getState>>,
) {
  useAppStore.setState({
    jobs: {},
    voices: [
      {
        id: "suzy",
        display_name: "Suzy",
        description: null,
        reference_text: "",
        compatible_model_ids: ["Qwen/Qwen3-TTS-12Hz-0.6B-Base"],
        reference_audio_seconds: null,
        created_at: null,
      },
      {
        id: "howard",
        display_name: "Howard",
        description: null,
        reference_text: "",
        compatible_model_ids: ["Qwen/Qwen3-TTS-12Hz-0.6B-Base"],
        reference_audio_seconds: null,
        created_at: null,
      },
    ],
    adminState: null,
    websocketStatus: "open",
    lastSocketMessageAt: Date.now(),
    lastSocketError: null,
    reconnectAttempt: 0,
    isSocketStale: false,
    lastEvent: null,
    ...overrides,
  });
}

beforeEach(() => {
  // Reader preferences persist to localStorage, so a test that flips a toggle
  // would otherwise leak that layout into every later test in the file.
  resetUserSettings();
  resetUserSettings();
  setReaderTitle(null);
  // jsdom does not implement scrolling; the reader scrolls to the top per job.
  vi.stubGlobal("scrollTo", vi.fn());
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      return {
        length: 1,
        start: () => 0,
        end: () => 60,
      };
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

test("loads a job and sends play plus voice actions", async () => {
  const user = userEvent.setup();
  seedStore();

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/jobs/job-1")) {
        return { ok: true, json: async () => buildReaderJob(1) };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifest(1) };
      }
      if (url.endsWith("/activate")) {
        return { ok: true, json: async () => buildReaderJob(1, "playing") };
      }
      if (url.endsWith("/pause")) {
        return { ok: true, json: async () => buildReaderJob(1, "paused") };
      }
      if (url.endsWith("/playback")) {
        return { ok: true, json: async () => buildReaderJob(1, "playing") };
      }
      if (url.endsWith("/voice")) {
        return {
          ok: true,
          json: async () => ({
            ...buildReaderJob(1),
            voice_id: "howard",
            plan_version: 2,
          }),
        };
      }
      void init;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() =>
    expect(screen.getByText("Reader job")).toBeInTheDocument(),
  );
  await user.click(screen.getByRole("button", { name: "Play" }));
  await user.selectOptions(screen.getByRole("combobox"), "howard");
  // Every voice change is confirmed: the dialog names what will be rebuilt.
  await user.click(await screen.findByRole("button", { name: "Change voice" }));

  expect(fetchMock).toHaveBeenCalledWith(
    "/api/jobs/job-1/activate",
    expect.any(Object),
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/jobs/job-1/voice",
    expect.any(Object),
  );
  const voiceCall = fetchMock.mock.calls.find(([input]) =>
    String(input).endsWith("/api/jobs/job-1/voice"),
  );
  expect(JSON.parse(String(voiceCall?.[1]?.body))).toEqual({
    voice_id: "howard",
    rerender_written: false,
  });
});

test("publishes the open job's title to the header and clears it on unmount", async () => {
  seedStore();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => buildReaderJob(1) };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifest(1) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { unmount } = renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() => expect(getReaderTitle()).toBe("Reader job"));

  unmount();
  // The header must not keep labelling the page with a job that was closed.
  expect(getReaderTitle()).toBeNull();
});

test("full re-render rebuilds written audio and resets playback", async () => {
  const user = userEvent.setup();
  seedStore();

  const writtenChunk = buildReaderJob(1).chunks[0];
  const plannedChunks = [
    {
      ...writtenChunk,
      status: "planned" as const,
      segment_url: null,
      duration_seconds: 0,
    },
  ];

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/jobs/job-1")) {
        return { ok: true, json: async () => buildReaderJob(1) };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifest(1) };
      }
      if (url.endsWith("/activate")) {
        return { ok: true, json: async () => buildReaderJob(1, "playing") };
      }
      if (url.endsWith("/pause")) {
        return { ok: true, json: async () => buildReaderJob(1, "paused") };
      }
      if (url.endsWith("/playback")) {
        return { ok: true, json: async () => buildReaderJob(1, "playing") };
      }
      if (url.endsWith("/voice")) {
        return {
          ok: true,
          json: async () => ({
            ...buildReaderJobWithChunks(plannedChunks, "queued"),
            voice_id: "howard",
            plan_version: 2,
            audio_epoch: 1,
          }),
        };
      }
      void init;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() =>
    expect(screen.getByText("Reader job")).toBeInTheDocument(),
  );
  await user.click(screen.getByRole("button", { name: "Play" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument(),
  );

  await user.selectOptions(screen.getByRole("combobox"), "howard");
  // The re-render choice lives inside the confirmation dialog.
  await user.click(
    await screen.findByLabelText(/Also re-render already-rendered chunks/),
  );
  await user.click(screen.getByRole("button", { name: "Change voice" }));

  const voiceCall = fetchMock.mock.calls.find(([input]) =>
    String(input).endsWith("/api/jobs/job-1/voice"),
  );
  expect(JSON.parse(String(voiceCall?.[1]?.body))).toEqual({
    voice_id: "howard",
    rerender_written: true,
  });
  // The whole job was invalidated, so the reader must not keep claiming to play.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument(),
  );
});

test("re-render all can be chosen later without changing the voice", async () => {
  const user = userEvent.setup();
  seedStore();

  const writtenChunk = buildReaderJob(1).chunks[0];
  const plannedChunks = [
    {
      ...writtenChunk,
      status: "planned" as const,
      segment_url: null,
      duration_seconds: 0,
    },
  ];

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/jobs/job-1")) {
        return { ok: true, json: async () => buildReaderJob(1) };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifest(1) };
      }
      if (url.endsWith("/voice")) {
        return {
          ok: true,
          json: async () => ({
            ...buildReaderJobWithChunks(plannedChunks, "queued"),
            voice_id: "suzy",
            plan_version: 2,
            audio_epoch: 1,
          }),
        };
      }
      void init;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() =>
    expect(screen.getByText("Reader job")).toBeInTheDocument(),
  );
  await user.click(
    screen.getByRole("button", { name: /Re-render all rendered chunks/ }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Re-render all" }),
  );

  const voiceCall = fetchMock.mock.calls.find(([input]) =>
    String(input).endsWith("/api/jobs/job-1/voice"),
  );
  // Same voice, but every already-rendered chunk is invalidated.
  expect(JSON.parse(String(voiceCall?.[1]?.body))).toEqual({
    voice_id: "suzy",
    rerender_written: true,
  });
});

test("asks the backend to render the rest of the job", async () => {
  const user = userEvent.setup();
  seedStore();

  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/jobs/job-1")) {
        return { ok: true, json: async () => buildReaderJob(2) };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifest(2) };
      }
      if (url.endsWith("/render-to-end")) {
        return {
          ok: true,
          json: async () => ({ ...buildReaderJob(2), render_to_end: true }),
        };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() =>
    expect(screen.getByText("Reader job")).toBeInTheDocument(),
  );
  // The player adopts the chapter asynchronously; wait for its control rather
  // than assuming the first render already shows it.
  await user.click(
    await screen.findByRole("button", {
      name: /Render the rest of this job now/,
    }),
  );

  const renderCall = fetchMock.mock.calls.find(([input]) =>
    String(input).endsWith("/api/jobs/job-1/render-to-end"),
  );
  expect(JSON.parse(String(renderCall?.[1]?.body))).toEqual({ enabled: true });
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /already renders to the end/ }),
    ).toBeDisabled(),
  );
});

test("redirects to the jobs page when the job id does not exist", async () => {
  seedStore();

  globalThis.fetch = vi.fn(async () => ({
    ok: false,
    status: 404,
    json: async () => ({ detail: "Job not found" }),
  })) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/missing-job"]}>
      <Routes>
        <Route element={<div>Jobs page</div>} path="/" />
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  // The reader resolves the 404 into a home redirect rather than an error panel.
  expect(await screen.findByText("Jobs page")).toBeInTheDocument();
  expect(screen.queryByText(/Job not found/)).not.toBeInTheDocument();
});

test("retries a transient load failure, then redirects home once the backend reports 404", async () => {
  seedStore();
  vi.useFakeTimers();

  let calls = 0;
  globalThis.fetch = vi.fn(async () => {
    calls += 1;
    // First attempt: the API is still restarting, so fetch rejects. Later
    // attempts reach the restarted backend, which no longer knows the job.
    if (calls === 1) {
      throw new TypeError("Failed to fetch");
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ detail: "Job not found" }),
    };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/missing-job"]}>
      <Routes>
        <Route element={<div>Jobs page</div>} path="/" />
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_100);
  });

  expect(calls).toBeGreaterThan(1);
  expect(screen.getByText("Jobs page")).toBeInTheDocument();
});

test("revalidates the loaded job and redirects when the live link reconnects to a restarted backend", async () => {
  seedStore(); // websocketStatus starts "open"

  let jobGone = false;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (jobGone) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ detail: "Job not found" }),
      };
    }
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => buildReaderJob(1) };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifest(1) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<div>Jobs page</div>} path="/" />
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");

  // The server restarts: the socket drops, the job is gone, the socket returns.
  jobGone = true;
  act(() => {
    useAppStore.setState({ websocketStatus: "reconnecting" });
  });
  act(() => {
    useAppStore.setState({ websocketStatus: "open" });
  });

  expect(await screen.findByText("Jobs page")).toBeInTheDocument();
});

test("reconciles the manifest when the reader returns to the foreground", async () => {
  seedStore();

  let job = buildReaderJob(0, "rendering");
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => job };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifest(job.chunks.length) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");
  expect(screen.queryByRole("slider", { name: /^Chunk 1:/ })).toBeNull();

  // A phone can wake with a socket that never reported the chunks rendered
  // while its screen was off. Visibility resume must use the HTTP source of
  // truth rather than waiting for a WebSocket close event.
  job = buildReaderJob(1, "rendering");
  fireEvent(document, new Event("visibilitychange"));

  expect(
    await screen.findByRole("slider", { name: /^Chunk 1:/ }),
  ).toBeInTheDocument();
});

test("reconciles chunk bursts so no WebSocket deltas are lost", async () => {
  seedStore();

  let job = buildReaderJob(0, "rendering");
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => job };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifest(job.chunks.length) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");

  job = buildReaderJob(2, "rendering");
  act(() => {
    for (const chunk of job.chunks) {
      useAppStore.getState().applyEvent({
        type: "chunk_ready",
        payload: {
          job,
          chunk,
          chunk_index: chunk.index,
          mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          init_segment_url: "/api/jobs/job-1/chunks/init",
        },
      });
    }
  });

  // React is allowed to batch both store updates, leaving `lastEvent` with only
  // the second delta. The debounced manifest read restores the whole burst.
  expect(
    await screen.findByRole("slider", { name: /^Chunk 2:/ }),
  ).toBeInTheDocument();
});

test("shows a calm reconnect state while retrying, then the error once retries are exhausted", async () => {
  seedStore();
  vi.useFakeTimers();

  globalThis.fetch = vi.fn(async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  // First failure flips us into the bounded retry window: neutral copy, no error.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_100);
  });
  expect(screen.getByText(/Reconnecting to the server/i)).toBeInTheDocument();
  expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();

  // Past the retry budget the reader stops retrying and surfaces the failure.
  // Advance one interval per commit so React re-renders (and schedules the next
  // retry) between ticks.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
  }
  expect(screen.getByText(/Failed to fetch/)).toBeInTheDocument();
});

test("shows waiting copy when play is armed before the first chunk exists", async () => {
  const user = userEvent.setup();
  seedStore();

  let job = {
    ...buildReaderJob(0, "rendering"),
    total_chunks_emitted: 1,
    total_chunks_completed: 0,
    buffered_seconds: 0,
    chunks: [] as Chunk[],
  };

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => job };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return {
        ok: true,
        json: async () => ({
          mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          init_segment_url: null,
          chunks: [],
        }),
      };
    }
    if (url.endsWith("/activate")) {
      // Playback transitions answer with a summary: the reader must merge it
      // into the detail it already loaded instead of expecting a full document.
      return {
        ok: true,
        json: async () => ({
          id: job.id,
          title: job.title,
          status: "playing",
          voice_id: job.voice_id,
          model_id: job.model_id,
          is_active_listening: true,
          total_chunks_emitted: job.total_chunks_emitted,
          total_chunks_completed: job.total_chunks_completed,
          buffered_seconds: job.buffered_seconds,
          completed_seconds: job.completed_seconds,
        }),
      };
    }
    if (url.endsWith("/playback")) {
      return {
        ok: true,
        json: async () => ({
          ...job,
          status: "playing",
          is_active_listening: true,
        }),
      };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Play" }));

  // The Playbar shows "Preparing stream…" when waiting for first chunk
  expect(await screen.findByText(/Preparing stream/i)).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Download not available" }),
  ).toBeDisabled();

  // After WS event with chunk data, the chunk counter updates
  job = buildReaderJob(1, "playing");
  act(() => {
    useAppStore.getState().applyEvent({
      type: "chunk_ready",
      payload: {
        job,
        chunk_index: 0,
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
      },
    });
  });

  const chunkCountElements = await screen.findAllByText(/ chunks/);
  expect(chunkCountElements.length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: /pause/i })).toBeInTheDocument();
});

test("stays in buffering mode when playback reaches the end of the current contiguous run", async () => {
  const user = userEvent.setup();
  seedStore();

  let bufferedEnd = 60;
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      return {
        length: bufferedEnd > 0 ? 1 : 0,
        start: () => 0,
        end: () => bufferedEnd,
      };
    },
  });

  const chunks: Chunk[] = [
    {
      index: 0,
      status: "written",
      duration_seconds: 4,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/0",
      peaks_url: "/api/jobs/job-1/chunks/0/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
    {
      index: 1,
      status: "written",
      duration_seconds: 4,
      start_seconds: 4,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/1",
      peaks_url: "/api/jobs/job-1/chunks/1/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
    {
      index: 2,
      status: "written",
      duration_seconds: 4,
      start_seconds: 8,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/2",
      peaks_url: "/api/jobs/job-1/chunks/2/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
    {
      index: 3,
      status: "queued",
      duration_seconds: 0,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: null,
      peaks_url: null,
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
  ];

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "queued"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/activate")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    if (url.endsWith("/playback")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { container } = renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Play" }));

  const audio = readerAudio(container);

  act(() => {
    bufferedEnd = 12;
    if (audio) {
      audio.currentTime = 12;
      audio.dispatchEvent(new Event("ended"));
    }
  });

  // Should show buffering indicator when we hit the end of contiguous chunks
  expect(await screen.findByText(/Buffering/i)).toBeInTheDocument();
  expect(container.querySelector(".animate-spin")).not.toBeNull();
  expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

  // Complete the job with the last chunk
  const completedChunks: Chunk[] = [
    ...chunks.slice(0, 3),
    {
      index: 3,
      status: "written",
      duration_seconds: 0.5,
      start_seconds: 12,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/3",
      peaks_url: "/api/jobs/job-1/chunks/3/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 60,
      char_end: 79,
    },
  ];

  act(() => {
    useAppStore.getState().applyEvent({
      type: "job_completed",
      payload: {
        job: buildReaderJobWithChunks(completedChunks, "completed"),
        chunk_index: 3,
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
      },
    });
  });

  await waitFor(() =>
    expect(screen.queryByText(/Buffering/i)).not.toBeInTheDocument(),
  );
  expect(container.querySelector(".animate-spin")).toBeNull();
  expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
});

test("shows a stall banner when the producer stops and can retry", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    seedStore();

    const bufferedEnd = 12;
    Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
      configurable: true,
      get() {
        return {
          length: bufferedEnd > 0 ? 1 : 0,
          start: () => 0,
          end: () => bufferedEnd,
        };
      },
    });

    const chunks: Chunk[] = [0, 1, 2].map((index) => ({
      index,
      status: "written" as const,
      duration_seconds: 4,
      start_seconds: index * 4,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: `/api/jobs/job-1/chunks/${index}`,
      peaks_url: `/api/jobs/job-1/chunks/${index}/peaks`,
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    }));
    chunks.push({
      index: 3,
      status: "queued" as const,
      duration_seconds: 0,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: null,
      peaks_url: null,
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    });

    let activateCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/jobs/job-1")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "queued"),
        };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifestFromChunks(chunks) };
      }
      if (url.endsWith("/activate")) {
        activateCalls += 1;
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "playing"),
        };
      }
      if (url.endsWith("/playback")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "playing"),
        };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    const { container } = renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");
    await user.click(screen.getByRole("button", { name: "Play" }));
    // The `ended` event is only meaningful once the player knows the rendered
    // duration; waiting on the mirrored player state removes a real race
    // between the manifest fetch and this synthetic event.
    await waitFor(() =>
      expect(usePlayerStore.getState().renderedDurationSeconds).toBe(12),
    );

    const audio = readerAudio(container);
    act(() => {
      if (audio) {
        audio.currentTime = 12;
        audio.dispatchEvent(new Event("ended"));
      }
    });

    await screen.findByText(/Buffering/i);

    // No new chunk for longer than the stall threshold.
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });

    expect(
      await screen.findByText(/Rendering seems stalled/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(activateCalls).toBeGreaterThan(0));
  } finally {
    vi.useRealTimers();
  }
});

test("renders analyzed waveform bars fetched from the backend", async () => {
  seedStore();

  const chunks: Chunk[] = [
    {
      index: 0,
      status: "written",
      duration_seconds: 4,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/0",
      peaks_url: "/api/jobs/job-1/chunks/0/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
  ];

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/peaks")) {
      return { ok: true, json: async () => ({ bins: 2, peaks: [0.25, 0.75] }) };
    }
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "queued"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { container } = renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");
  expect(readerAudio(container)).toBeInstanceOf(HTMLAudioElement);

  // The written chunk's bar heights come from the fetched peaks.
  // jsdom has no layout, so the timeline renders a single bar whose height
  // is the max-pooled peak (0.75 → 75%).
  await waitFor(() => {
    const bars = screen
      .getByLabelText("Audio waveform timeline")
      .querySelectorAll("[data-wave-bar]");
    expect(bars.length).toBeGreaterThan(0);
    expect((bars[0] as HTMLElement).style.height).toBe("75%");
  });
});

test("sidebar toggle button stays stable across re-renders and toggles the sidebar", async () => {
  const user = userEvent.setup();
  seedStore();

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => buildReaderJob(1) };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifest(1) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");

  // Large screen: the reader header toggle is the first "Close sidebar" button.
  const toggleButton = screen.getAllByRole("button", {
    name: "Close sidebar",
  })[0];

  // A job_updated event re-renders the page (as playback polling does).
  act(() => {
    useAppStore.getState().applyEvent({
      type: "job_updated",
      payload: { job: buildReaderJob(1, "playing") },
    });
  });

  // The toggle must be the same DOM node — the content subtree must not
  // unmount/remount on re-renders (that swallowed clicks during playback).
  expect(screen.getAllByRole("button", { name: "Close sidebar" })[0]).toBe(
    toggleButton,
  );

  // And toggling still works: close, then reopen.
  await user.click(toggleButton);
  expect(
    screen.getByRole("button", { name: "Open sidebar" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Open sidebar" }));
  expect(
    screen.getAllByRole("button", { name: "Close sidebar" }).length,
  ).toBeGreaterThan(0);
});

test("returns to Play (no spinner) after a completed job finishes playing", async () => {
  const user = userEvent.setup();
  seedStore();

  const bufferedEnd = 60;
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      return {
        length: bufferedEnd > 0 ? 1 : 0,
        start: () => 0,
        end: () => bufferedEnd,
      };
    },
  });

  const chunks: Chunk[] = [
    {
      index: 0,
      status: "written",
      duration_seconds: 4,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/0",
      peaks_url: "/api/jobs/job-1/chunks/0/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
  ];

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "completed"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/peaks")) {
      return { ok: true, json: async () => ({ bins: 1, peaks: [0.5] }) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { container } = renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");

  await user.click(screen.getByRole("button", { name: "Play" }));
  const audio = readerAudio(container);

  act(() => {
    audio!.currentTime = 4;
    audio!.dispatchEvent(new Event("ended"));
  });

  // The button must return to Play with no spinner / no stuck Pause state.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument(),
  );
  expect(container.querySelector(".animate-spin")).toBeNull();
});

test("highlights the chunk under the playhead without remounting the other blocks", async () => {
  seedStore();

  const chunks: Chunk[] = Array.from({ length: 4 }, (_, index) => ({
    index,
    status: "written" as const,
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
  }));

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/activate")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    if (url.endsWith("/playback")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { container } = renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("Reader job");

  const chunkState = (index: number) =>
    container
      .querySelector(`[data-chunk-block="${index}"]`)
      ?.getAttribute("data-chunk-state");

  // Playback starts at 0, so the first chunk is the active one.
  // The chapter is adopted into the player asynchronously, so give that one
  // tick before asserting its playhead styling.
  await waitFor(() => expect(chunkState(0)).toBe("active"));
  const untouchedBlock = container.querySelector('[data-chunk-block="2"]');
  expect(untouchedBlock).not.toBeNull();

  const audio = readerAudio(container);

  act(() => {
    Object.defineProperty(audio!, "currentTime", {
      configurable: true,
      value: 6,
    });
    audio!.dispatchEvent(new Event("timeupdate"));
  });

  // 6s in: chunk 0 is behind us and chunk 1 is under the playhead.
  expect(chunkState(0)).toBe("played");
  expect(chunkState(1)).toBe("active");
  expect(chunkState(2)).toBe("idle");
  // Blocks whose highlighting did not change keep their DOM node, which is what
  // makes a 300-chunk document affordable to re-render ~20x/s during playback.
  expect(container.querySelector('[data-chunk-block="2"]')).toBe(
    untouchedBlock,
  );
});

/* ── Reader navigation controls ───────────────────────────── */

/** Fetch mock for a reader job whose chunks are all rendered. */
function mockReaderFetch(
  chunks: Chunk[],
  status: "paused" | "playing" = "paused",
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, status),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/activate")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "playing"),
      };
    }
    if (url.endsWith("/pause")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "paused"),
      };
    }
    if (url.endsWith("/playback")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, status),
      };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;
  globalThis.fetch = fetchMock;
  return fetchMock;
}

function buildTextChunks(count: number): Chunk[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    status: "written" as const,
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
  }));
}

test("the chunk jump button moves the playhead without starting playback", async () => {
  const user = userEvent.setup();
  seedStore();
  const fetchMock = mockReaderFetch(buildTextChunks(3));

  renderReader();
  await screen.findByText("Reader job");

  // Chunk 2 starts 4s into the document.
  await user.click(
    screen.getByRole("button", { name: "Jump playback to chunk 2" }),
  );

  // Both the playbar clock and the conveyor readout follow the jump.
  expect(screen.getByTestId("conveyor-readout")).toHaveTextContent("0:04");
  // A seek on a paused reader must not activate backend scheduling.
  expect(fetchMock).not.toHaveBeenCalledWith(
    "/api/jobs/job-1/activate",
    expect.anything(),
  );
});

test("the now-playing equalizer only runs while audio is actually playing", async () => {
  const user = userEvent.setup();
  seedStore();
  mockReaderFetch(buildTextChunks(3));

  const { container } = renderReader();
  await screen.findByText("Reader job");

  // Idle: the marker exists but the stylesheet keeps the bars paused, so it can
  // never claim audio is playing when it is not.
  expect(container.querySelector("[data-now-playing]")).toHaveAttribute(
    "data-now-playing",
    "paused",
  );

  const audio = readerAudio(container);
  await user.click(screen.getByRole("button", { name: "Play" }));

  // jsdom's mocked `play()` resolves without ever clearing `paused`, and the
  // player correctly re-derives its state from that flag — so a test that wants
  // "audio is running" has to say so on the element, as a browser would.
  act(() => {
    Object.defineProperty(audio, "paused", {
      configurable: true,
      value: false,
    });
    audio!.dispatchEvent(new Event("playing"));
  });
  expect(container.querySelector("[data-now-playing]")).toHaveAttribute(
    "data-now-playing",
    "running",
  );
});

test("reader settings can remove the per-chunk jump controls", async () => {
  const user = userEvent.setup();
  seedStore();
  mockReaderFetch(buildTextChunks(2));

  renderReader();
  await screen.findByText("Reader job");
  expect(
    screen.getByRole("button", { name: "Jump playback to chunk 2" }),
  ).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Reader settings" }));
  await user.click(screen.getByLabelText("Show chunk jump buttons"));

  expect(
    screen.queryByRole("button", { name: "Jump playback to chunk 2" }),
  ).toBeNull();
});

test("the settings panel exposes the conveyor controls", async () => {
  const user = userEvent.setup();
  seedStore();
  mockReaderFetch(buildTextChunks(2));

  renderReader();
  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Reader settings" }));

  expect(screen.getByTestId("shortcut-guide")).toBeInTheDocument();
  expect(screen.getByLabelText("Show chunk conveyor")).toBeChecked();
  expect(screen.getByText("Chunks in view")).toBeInTheDocument();
});

test("hiding the conveyor removes the strip", async () => {
  const user = userEvent.setup();
  seedStore();
  mockReaderFetch(buildTextChunks(2));

  renderReader();
  await screen.findByText("Reader job");
  expect(screen.getByTestId("chunk-conveyor")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Reader settings" }));
  await user.click(screen.getByLabelText("Show chunk conveyor"));

  expect(screen.queryByTestId("chunk-conveyor")).toBeNull();
});

test("space toggles playback without focusing the controls first", async () => {
  seedStore();
  const fetchMock = mockReaderFetch(buildTextChunks(2));

  renderReader();
  await screen.findByText("Reader job");
  expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

  act(() => {
    fireEvent.keyDown(window, { key: " " });
  });

  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/jobs/job-1/activate",
      expect.anything(),
    ),
  );
  expect(
    await screen.findByRole("button", { name: "Pause" }),
  ).toBeInTheDocument();
});

test("the ±10s buttons seek within the rendered stream", async () => {
  const user = userEvent.setup();
  seedStore();
  mockReaderFetch(buildTextChunks(3));

  const { container } = renderReader();
  await screen.findByText("Reader job");

  // Playing primes the stream and appends the rendered chunks, which is what
  // makes the short clips seekable at all.
  await user.click(screen.getByRole("button", { name: "Play" }));
  await waitFor(() =>
    expect(screen.getByLabelText("Audio waveform timeline")).toHaveAttribute(
      "aria-valuemax",
      "12",
    ),
  );

  const audio = readerAudio(container);

  await user.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
  expect(audio!.currentTime).toBeCloseTo(10, 5);

  await user.click(screen.getByRole("button", { name: "Back 10 seconds" }));
  expect(audio!.currentTime).toBeCloseTo(0, 5);
});

/**
 * A real-enough MSE stack for skip tests.
 *
 * `mediaSourceCount` is how many streams have existed: the player builds one
 * `MediaSource` per stream, so an increase is the assertion that a skip
 * *reopened* the stream at another chunk instead of being clamped. `buffered` is
 * a single range the test can move, standing in for the player's sliding window.
 */
function installFakeStream() {
  const stream = { mediaSourceCount: 0, bufferedStart: 0, bufferedEnd: 60 };

  class TestSourceBuffer extends EventTarget {
    public updating = false;
    public mode: AppendMode = "segments";

    appendBuffer() {
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }

    remove() {
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }
  }

  class TestMediaSource extends EventTarget {
    public readyState = "closed";

    constructor() {
      super();
      stream.mediaSourceCount += 1;
      queueMicrotask(() => {
        this.readyState = "open";
        this.dispatchEvent(new Event("sourceopen"));
      });
    }

    addSourceBuffer() {
      return new TestSourceBuffer() as unknown as SourceBuffer;
    }
  }

  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: TestMediaSource,
  });
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      const { bufferedStart, bufferedEnd } = stream;
      return {
        length: bufferedEnd > 0 ? 1 : 0,
        start: () => bufferedStart,
        end: () => bufferedEnd,
      };
    },
  });

  return stream;
}

test("a skip back into evicted audio reopens the stream instead of clamping", async () => {
  const user = userEvent.setup();
  seedStore();
  const stream = installFakeStream();
  stream.bufferedEnd = 0;

  const chunks = buildTextChunks(3);
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "paused"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/init")) {
      stream.bufferedStart = 0;
      stream.bufferedEnd = 0.5;
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([255]).buffer,
      };
    }
    const index = Number(url.split("/").at(-1));
    stream.bufferedStart = 0;
    stream.bufferedEnd = (index + 1) * 4;
    return {
      ok: true,
      arrayBuffer: async () => new Uint8Array([index]).buffer,
    };
  }) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");

  const audio = readerAudio(document.body);
  await waitFor(() => expect(stream.mediaSourceCount).toBe(1));
  await waitFor(() => expect(stream.bufferedEnd).toBe(12));

  // The listener played deep into the document, so the player evicted everything
  // before 10s — MSE in sequence mode cannot seek back into it.
  act(() => {
    audio!.currentTime = 11;
    stream.bufferedStart = 10;
    audio!.dispatchEvent(new Event("timeupdate"));
  });

  await user.click(screen.getByRole("button", { name: "Back 10 seconds" }));

  // Reopened, not clamped: the 1s target was outside the retained window, so the
  // stream is rebuilt from the chunk that contains it.
  await waitFor(() => expect(stream.mediaSourceCount).toBe(2));
  await waitFor(() => expect(audio!.currentTime).toBeCloseTo(1, 5));
});

test("jumping and skipping stay inside one continuous stream", async () => {
  const user = userEvent.setup();
  seedStore();
  const stream = installFakeStream();
  mockReaderFetch(buildTextChunks(5));

  const { container } = renderReader();
  await screen.findByText("Reader job");
  const openedStreams = stream.mediaSourceCount;

  const audio = readerAudio(container);

  // A chunk jump inside the stream is a seek, not a reopen.
  await user.click(screen.getByTestId("chunk-3-jump"));
  await waitFor(() => expect(audio.currentTime).toBeCloseTo(12, 5));
  expect(stream.mediaSourceCount).toBe(openedStreams);

  // A skip within the loaded audio stays on the same stream.
  act(() => {
    audio.currentTime = 12;
    audio.dispatchEvent(new Event("timeupdate"));
  });
  await user.click(screen.getByRole("button", { name: "Back 10 seconds" }));
  await waitFor(() => expect(audio.currentTime).toBeCloseTo(2, 5));
  expect(stream.mediaSourceCount).toBe(openedStreams);

  // One more would fall before the audio this stream holds, so it reopens: the
  // button lands where asked instead of clamping to the stream's start.
  await user.click(screen.getByRole("button", { name: "Back 10 seconds" }));
  await waitFor(() =>
    expect(stream.mediaSourceCount).toBeGreaterThan(openedStreams),
  );
});

describe("chunk versioning & reprocessing", () => {
  beforeEach(() => {
    seedStore();
  });

  test("shows version badges for chunk with multiple versions", async () => {
    const multiVersionChunks: Chunk[] = [
      {
        index: 0,
        status: "written",
        duration_seconds: 4,
        start_seconds: 0,
        plan_version: 1,
        version: 0,
        voice_id: "suzy",
        segment_url: "/api/jobs/job-1/chunks/0",
        peaks_url: "/api/jobs/job-1/chunks/0/peaks",
        deprecated: true,
        reprocessing: false,
        char_start: 0,
        char_end: 0,
      },
      {
        index: 0,
        status: "written",
        duration_seconds: 4,
        start_seconds: 0,
        plan_version: 2,
        version: 1,
        voice_id: "suzy",
        segment_url: "/api/jobs/job-1/chunks/0",
        peaks_url: "/api/jobs/job-1/chunks/0/peaks",
        deprecated: false,
        reprocessing: false,
        char_start: 0,
        char_end: 0,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/jobs/job-1")) {
          return new Response(
            JSON.stringify(
              buildReaderJobWithChunks(multiVersionChunks, "queued"),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/jobs/job-1/manifest")) {
          return new Response(
            JSON.stringify(buildManifestFromChunks(multiVersionChunks)),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(new Uint8Array([1]).buffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }),
    );

    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");

    // Both version buttons (V0, V1) should appear in the Chunk status panel
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "V0" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "V1" })).toBeInTheDocument();
    });
  });

  test("shows duration for written chunks in status list", async () => {
    const chunks: Chunk[] = [
      {
        index: 0,
        status: "written",
        duration_seconds: 4.5,
        start_seconds: 0,
        plan_version: 1,
        version: 0,
        voice_id: "suzy",
        segment_url: "/api/jobs/job-1/chunks/0",
        peaks_url: "/api/jobs/job-1/chunks/0/peaks",
        deprecated: false,
        reprocessing: false,
        char_start: 0,
        char_end: 0,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/jobs/job-1")) {
          return new Response(
            JSON.stringify(buildReaderJobWithChunks(chunks, "queued")),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/jobs/job-1/manifest")) {
          return new Response(JSON.stringify(buildManifestFromChunks(chunks)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(new Uint8Array([1]).buffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }),
    );

    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");

    // Duration should be shown in the Chunk status panel
    await waitFor(() =>
      expect(screen.getAllByText("4.5s").length).toBeGreaterThan(0),
    );
  });

  test("shows version badges in chunk status list", async () => {
    const chunks: Chunk[] = [
      {
        index: 0,
        status: "written",
        duration_seconds: 4,
        start_seconds: 0,
        plan_version: 1,
        version: 1,
        voice_id: "suzy",
        segment_url: "/api/jobs/job-1/chunks/0",
        peaks_url: "/api/jobs/job-1/chunks/0/peaks",
        deprecated: false,
        reprocessing: false,
        char_start: 0,
        char_end: 0,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/jobs/job-1")) {
          return new Response(
            JSON.stringify(buildReaderJobWithChunks(chunks, "queued")),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/jobs/job-1/manifest")) {
          return new Response(JSON.stringify(buildManifestFromChunks(chunks)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(new Uint8Array([1]).buffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }),
    );

    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");

    // Version span "V1" should appear in the status list
    await waitFor(() =>
      expect(screen.queryAllByText("V1").length).toBeGreaterThan(0),
    );
  });

  test("seeking while paused stays paused at the new position (no backend activation)", async () => {
    seedStore();
    const chunks: Chunk[] = Array.from({ length: 3 }, (_, index) => ({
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
      char_start: 0,
      char_end: 0,
    }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/peaks")) {
        return { ok: true, json: async () => ({ bins: 2, peaks: [0.5, 0.5] }) };
      }
      if (url.endsWith("/api/jobs/job-1")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "paused"),
        };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifestFromChunks(chunks) };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    // 300px maps to 12s of timeline, so x=225 → 9s → 1s into chunk 2.
    const timeline = screen.getByLabelText("Audio waveform timeline");
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 300,
      top: 0,
      bottom: 40,
      width: 300,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const slotEls = timeline.querySelectorAll<HTMLElement>("[data-slot-state]");
    expect(slotEls.length).toBe(3);

    fireEvent.pointerDown(slotEls[2], {
      button: 0,
      clientX: 225,
      pointerId: 1,
    });
    fireEvent.pointerUp(slotEls[2], { clientX: 225, pointerId: 1 });

    // A paused seek must not re-activate the job for backend scheduling.
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/jobs/job-1/activate",
      expect.any(Object),
    );
    // The player stays paused.
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    // The playhead must stay at the released position (9s, 1s into chunk 2)
    // while the seek is pending and the stream rebuilds from the new anchor —
    // not snap back to the anchor start (8s). Chunks 0-1 are fully filled and
    // chunk 2 is filled 25% ((9-8)/4). This guards against the stream-reset
    // race that used to leave the fill at the beginning of the section.
    await waitFor(() => {
      const bars = timeline.querySelectorAll<HTMLElement>("[data-wave-bar]");
      expect(bars.length).toBe(3);
      const fills = Array.from(bars).map((bar) =>
        bar.querySelector<HTMLElement>("[data-wave-fill]"),
      );
      expect(fills[0]?.style.width).toBe("100%");
      expect(fills[1]?.style.width).toBe("100%");
      expect(fills[2]?.style.width).toBe("25%");
    });
    // The clock shows the seeked position, not the anchor start (0:08). The
    // conveyor readout is driven by the same coordinate and must agree.
    expect(screen.getByTestId("conveyor-readout")).toHaveTextContent("0:09");
  });

  test("seeking while playing keeps playing and re-activates the job", async () => {
    const user = userEvent.setup();
    seedStore();
    const chunks: Chunk[] = Array.from({ length: 3 }, (_, index) => ({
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
      char_start: 0,
      char_end: 0,
    }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/peaks")) {
        return { ok: true, json: async () => ({ bins: 2, peaks: [0.5, 0.5] }) };
      }
      if (url.endsWith("/api/jobs/job-1")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "playing"),
        };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifestFromChunks(chunks) };
      }
      if (url.endsWith("/activate")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "playing"),
        };
      }
      if (url.endsWith("/playback")) {
        return {
          ok: true,
          json: async () => buildReaderJobWithChunks(chunks, "playing"),
        };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Reader job");
    await user.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/jobs/job-1/activate",
        expect.any(Object),
      ),
    );

    // 300px maps to 12s of timeline, so x=225 → 9s → 1s into chunk 2.
    const timeline = screen.getByLabelText("Audio waveform timeline");
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 300,
      top: 0,
      bottom: 40,
      width: 300,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const slotEls = timeline.querySelectorAll<HTMLElement>("[data-slot-state]");
    fireEvent.pointerDown(slotEls[2], {
      button: 0,
      clientX: 225,
      pointerId: 1,
    });
    fireEvent.pointerUp(slotEls[2], { clientX: 225, pointerId: 1 });

    // The playing seek re-activates the job (play activation + seek activation).
    await waitFor(() => {
      const activations = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/activate"),
      );
      expect(activations.length).toBe(2);
    });
    // Playback intent is preserved across the seek.
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });
});

/* ── Long-document reader behavior ───────────────────────── */

const LONG_SOURCE =
  "First chunk sentence. Second chunk sentence the planner has not reached yet.";

function buildLongReaderJob(chunks: Chunk[]) {
  return {
    ...buildReaderJobWithChunks(chunks),
    source_text: LONG_SOURCE,
  };
}

function mockLongJobFetch(chunks: Chunk[]) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => buildLongReaderJob(chunks) };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/peaks")) {
      return { ok: true, json: async () => ({ bins: 2, peaks: [0.5, 0.5] }) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;
}

/**
 * The player now lives above the reader, so every reader test mounts the
 * provider too. Passing a tree lets a test use its own router setup; the
 * default is the standard single-job reader route.
 */
function renderReader(ui?: React.ReactElement) {
  return render(
    <PlayerProvider>
      {ui ?? (
        <MemoryRouter initialEntries={["/jobs/job-1"]}>
          <Routes>
            <Route element={<ReaderPage />} path="/jobs/:jobId" />
          </Routes>
        </MemoryRouter>
      )}
    </PlayerProvider>,
  );
}

test("toggles smart follow and pauses it immediately for manual scrolling", async () => {
  seedStore();
  mockReaderFetch(buildTextChunks(2));

  renderReader();
  await screen.findByText("Reader job");

  const follow = screen.getByRole("button", {
    name: "Resume smart follow",
  });
  expect(follow).toHaveAttribute("aria-pressed", "false");

  fireEvent.click(follow);
  expect(getReaderSettings().smartFollow).toBe(true);
  expect(
    screen.getByRole("button", { name: "Pause smart follow" }),
  ).toHaveAttribute("aria-pressed", "true");

  act(() => window.dispatchEvent(new WheelEvent("wheel")));
  await waitFor(() => expect(getReaderSettings().smartFollow).toBe(false));
  expect(
    screen.getByRole("button", { name: "Resume smart follow" }),
  ).toHaveAttribute("aria-pressed", "false");
});

test("shows the whole pasted document before any chunk is planned", async () => {
  seedStore();
  mockLongJobFetch([]);

  renderReader();

  await screen.findByText("Reader job");

  // Chunk planning is lazy and buffer-aware. Before that fix the reader only
  // rendered planned chunks, so a long paste looked truncated: the text after
  // the last planned chunk simply was not in the DOM.
  expect(screen.getByText(LONG_SOURCE)).toBeInTheDocument();
  expect(screen.getByText(/Upcoming text/)).toBeInTheDocument();
});

test("merges a streamed chunk delta without losing the document text", async () => {
  seedStore();
  mockLongJobFetch([]);

  renderReader();

  await screen.findByText("Reader job");

  const readyChunk = {
    index: 0,
    status: "written",
    duration_seconds: 4,
    start_seconds: 0,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: "/api/jobs/job-1/chunks/0",
    peaks_url: "/api/jobs/job-1/chunks/0/peaks",
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 22,
  } satisfies Chunk;
  // The authoritative reconciliation scheduled after the delta must observe
  // the same completed chunk rather than replacing it with the old snapshot.
  mockLongJobFetch([readyChunk]);

  // Per-chunk events carry the job summary plus the single chunk that changed;
  // they no longer repeat the source text or every chunk record.
  act(() => {
    useAppStore.getState().applyEvent({
      type: "chunk_ready",
      payload: {
        job: {
          id: "job-1",
          title: "Reader job",
          status: "rendering",
          voice_id: "suzy",
          model_id: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
          is_active_listening: false,
          render_to_end: false,
          total_chunks_emitted: 1,
          total_chunks_completed: 1,
          buffered_seconds: 4,
          completed_seconds: 0,
        },
        chunk: readyChunk,
        chunk_index: 0,
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
      },
    });
  });

  // The chunk reached the timeline (manifest merge) and split the document: the
  // first sentence is now a chunk block and the tail is the remaining text, so
  // the merged summary must not have dropped source_text.
  expect(
    await screen.findByRole("slider", { name: /^Chunk 1:/ }),
  ).toBeInTheDocument();
  expect(screen.queryByText(LONG_SOURCE)).not.toBeInTheDocument();
  expect(
    screen.getByText("Second chunk sentence the planner has not reached yet."),
  ).toBeInTheDocument();
});

/* ── Phone layout ─────────────────────────────────────────── */

/**
 * Phone widths move the transport and the conveyor into a fixed bottom dock,
 * because the sticky top playbar is out of thumb reach and its whole-document
 * waveform has no resolution to seek with. The first render derives the
 * breakpoint from `window.innerWidth` (jsdom reports every media query as
 * non-matching), so pinning it is enough to exercise that layout.
 */
describe("phone layout", () => {
  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
  });

  test("puts the transport and the conveyor in a bottom dock", async () => {
    const user = userEvent.setup();
    seedStore();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    mockReaderFetch(buildTextChunks(4));

    renderReader();
    await screen.findByText("Reader job");

    const dock = screen.getByTestId("reader-dock");
    expect(dock).toBeInTheDocument();

    // Exactly one transport, and it lives in the dock.
    expect(
      within(dock).getByRole("button", { name: "Play" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Play" })).toHaveLength(1);
    expect(within(dock).getByTestId("chunk-conveyor")).toBeInTheDocument();
    expect(screen.getAllByTestId("chunk-conveyor")).toHaveLength(1);

    // Details is intentionally not persistent on a phone; it is available from
    // the reader title's existing overflow menu, leaving Smart Follow alone in
    // the thumb-friendly corner above the dock.
    expect(screen.queryByRole("button", { name: "Open sidebar" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Resume smart follow" }),
    ).toHaveClass("bottom-40");

    await user.click(
      screen.getByRole("button", { name: "Listening state actions" }),
    );
    await user.click(screen.getByRole("button", { name: "Open details" }));
    expect(screen.getByRole("button", { name: "Close sidebar" })).toBeVisible();
  });

  test("uses on-screen sizes for the dock controls", async () => {
    seedStore();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    mockReaderFetch(buildTextChunks(4));

    renderReader();
    await screen.findByText("Reader job");

    // Larger tap targets than the compact desktop playbar.
    const play = within(screen.getByTestId("reader-dock")).getByRole("button", {
      name: "Play",
    });
    expect(play.style.width).toBe("52px");
  });

  test("phone dock follows the show-conveyor setting", async () => {
    const user = userEvent.setup();
    seedStore();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    mockReaderFetch(buildTextChunks(4));

    renderReader();
    await screen.findByText("Reader job");
    expect(screen.getByTestId("reader-dock")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Reader settings" }));
    await user.click(screen.getByLabelText("Show chunk conveyor"));

    expect(screen.queryByTestId("reader-dock")).toBeNull();
  });
});

describe("playback speed control", () => {
  beforeEach(() => {
    seedStore();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/jobs/job-1")) {
          return new Response(JSON.stringify(buildReaderJob(2, "completed")), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/api/jobs/job-1/manifest")) {
          return new Response(JSON.stringify(buildManifest(2)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(new Uint8Array([1]).buffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }),
    );
  });

  /** Renders the reader and opens the settings panel that now owns the control. */
  async function openSettings() {
    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Reader job");
    fireEvent.click(screen.getByRole("button", { name: "Reader settings" }));
  }

  test("lives inside the reader settings panel, not the playbar chrome", async () => {
    renderReader(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route element={<ReaderPage />} path="/jobs/:jobId" />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Reader job");

    // The whole point of the move: the playbar's top row keeps its space, so
    // nothing speed-related is in the page until the panel is opened.
    expect(
      screen.queryByRole("slider", { name: /playback speed slider/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: /playback speed value/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reader settings" }));

    const panel = screen.getByRole("dialog", { name: "Reader settings" });
    expect(panel).toContainElement(
      screen.getByRole("slider", { name: /playback speed slider/i }),
    );
    expect(panel).toContainElement(
      screen.getByRole("textbox", { name: /playback speed value/i }),
    );
  });

  test("starts at 1x with no speed badge in the playbar", async () => {
    await openSettings();

    expect(
      screen.getByRole("slider", { name: /playback speed slider/i }),
    ).toHaveValue("1");
    expect(
      screen.getByRole("textbox", { name: /playback speed value/i }),
    ).toHaveValue("1");
    expect(
      screen.queryByTestId("playback-rate-indicator"),
    ).not.toBeInTheDocument();
  });

  test("slider and typed value both update the live speed", async () => {
    await openSettings();

    const input = screen.getByRole("textbox", {
      name: /playback speed value/i,
    });
    fireEvent.change(
      screen.getByRole("slider", { name: /playback speed slider/i }),
      {
        target: { value: "2" },
      },
    );
    expect(input).toHaveValue("2");

    fireEvent.change(input, { target: { value: "0.75" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("0.75");
  });

  test("a preset sets the speed, persists it, and badges the playbar", async () => {
    await openSettings();

    fireEvent.click(screen.getByRole("button", { name: "1.5×" }));

    expect(
      screen.getByRole("textbox", { name: /playback speed value/i }),
    ).toHaveValue("1.5");
    // Remembered per device, so the next reader opens at the same rate.
    expect(getReaderSettings().playbackRate).toBe(1.5);
    expect(screen.getByTestId("playback-rate-indicator")).toHaveTextContent(
      "1.5×",
    );
  });

  test("adopts the remembered speed when the reader opens", async () => {
    setUserSettings({ playbackRate: 1.75 });

    await openSettings();

    expect(
      screen.getByRole("textbox", { name: /playback speed value/i }),
    ).toHaveValue("1.75");
    expect(screen.getByTestId("playback-rate-indicator")).toHaveTextContent(
      "1.75×",
    );
  });

  test("invalid speed input reverts to the current value", async () => {
    await openSettings();

    const input = screen.getByRole("textbox", {
      name: /playback speed value/i,
    });

    // Type nonsense and blur: the field reverts to the current speed.
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.blur(input);

    expect(input).toHaveValue("1");
  });
});

test("shows a waiting note when the job's model is not resident", async () => {
  seedStore();

  const chunks: Chunk[] = [
    {
      index: 0,
      status: "written",
      duration_seconds: 4,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/0",
      peaks_url: "/api/jobs/job-1/chunks/0/peaks",
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
    {
      index: 1,
      status: "queued",
      duration_seconds: 0,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: null,
      peaks_url: null,
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
  ];

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "queued"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  useAppStore.setState({
    runtimeStatus: {
      resident_model_id: "qwen3_tts_1_7b_base_q8_0",
      resident_voice_id: "howard",
      model_residency_batches: 10,
      voice_residency_batches: 3,
    },
  });

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route element={<ReaderPage />} path="/jobs/:jobId" />
      </Routes>
    </MemoryRouter>,
  );

  expect(await screen.findByText(/Waiting for inference/)).toBeInTheDocument();
  expect(screen.getByText(/Qwen3-TTS 1.7B Base/)).toBeInTheDocument();
});

test("keeps the reader's audio element out of page-wide media queries", async () => {
  seedStore();

  const chunks: Chunk[] = [
    {
      index: 0,
      status: "written",
      duration_seconds: 4,
      start_seconds: 0,
      plan_version: 1,
      version: 0,
      voice_id: "suzy",
      segment_url: "/api/jobs/job-1/chunks/0",
      peaks_url: null,
      deprecated: false,
      reprocessing: false,
      char_start: 0,
      char_end: 0,
    },
  ];

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks(chunks, "queued"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");

  expect(readerAudio(document.body)).toBeInstanceOf(HTMLAudioElement);
  // Media-speed extensions find players with `document.querySelectorAll("video,audio")`
  // and then force their own playbackRate, which made the reader's speed control
  // look broken. The element must stay invisible to that scan (see ShadowAudio).
  expect(document.querySelectorAll("audio")).toHaveLength(0);
});

/* ── Listening state (M5) ─────────────────────────────────── */

function listeningChunks(): Chunk[] {
  return [0, 1, 2].map((index) => ({
    index,
    status: "written" as const,
    duration_seconds: 4,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/job-1/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: index * 4,
    char_end: index * 4 + 4,
  }));
}

function mockListeningJob(
  progress: JobDetail["progress"],
  overrides: Partial<JobDetail> = {},
) {
  const chunks = listeningChunks();
  const job = {
    ...buildReaderJobWithChunks(chunks, "completed"),
    progress,
    ...overrides,
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => job };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    if (url.endsWith("/peaks")) {
      return { ok: true, json: async () => ({ bins: 2, peaks: [0.5, 0.5] }) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;
  return job;
}

test("restores the saved listening position on open", async () => {
  seedStore();
  mockListeningJob({
    fraction: 0.5,
    read_status: "in_progress",
    heard_chunks: [0],
    remaining_seconds: 8,
    position_seconds: 8,
  });

  renderReader();
  await screen.findByText("Reader job");

  // The clock is rendered from the pending seek target while the stream
  // rebuilds, so the restored position is visible immediately.
  expect((await screen.findAllByText("0:08")).length).toBeGreaterThan(0);
});

test("starts a finished job over instead of resuming at its end", async () => {
  seedStore();
  mockListeningJob({
    fraction: 1,
    read_status: "read",
    heard_chunks: [0, 1, 2],
    remaining_seconds: 0,
    // Mark-read moves the stored position to the end of the job.
    position_seconds: 12,
  });

  renderReader();
  await screen.findByText("Reader job");

  // Resuming at the end ends instantly, which is what turned folder
  // auto-advance into a cascade through already-read jobs.
  expect(usePlayerStore.getState().pendingSeekJobSeconds).toBeNull();
  expect((await screen.findAllByText("0:00")).length).toBeGreaterThan(0);
});

test("does not restore a zero position as a seek", async () => {
  seedStore();
  mockListeningJob({
    fraction: 0,
    read_status: "unread",
    heard_chunks: [],
    remaining_seconds: 12,
    position_seconds: 0,
  });

  const { container } = renderReader();
  await screen.findByText("Reader job");
  expect(readerAudio(container).currentTime).toBe(0);
});

test("shows the server's heard check on a chunk", async () => {
  seedStore();
  mockListeningJob({
    fraction: 0.4,
    read_status: "in_progress",
    heard_chunks: [0],
    remaining_seconds: 8,
    position_seconds: 4,
  });

  renderReader();
  await screen.findByText("Reader job");

  const block = document.querySelector('[data-chunk-block="0"]');
  expect(block).not.toBeNull();
  expect(
    within(block as HTMLElement).getByLabelText("Heard"),
  ).toBeInTheDocument();
  const second = document.querySelector('[data-chunk-block="1"]');
  expect(within(second as HTMLElement).queryByLabelText("Heard")).toBeNull();
});

test("marks a chunk heard from its actions menu", async () => {
  seedStore();
  const user = userEvent.setup();
  const job = mockListeningJob({
    fraction: 0,
    read_status: "unread",
    heard_chunks: [],
    remaining_seconds: 12,
    position_seconds: 0,
  });
  const calls: Array<{ url: string; body: unknown }> = [];
  const baseFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/heard")) {
        calls.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return {
          ok: true,
          json: async () => ({
            job_id: "job-1",
            position_seconds: 0,
            progress: {
              ...(job.progress as NonNullable<JobDetail["progress"]>),
              fraction: 0.1,
              heard_chunks: [0],
            },
          }),
        };
      }
      return baseFetch(input, init);
    },
  ) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Chunk 1 actions" }));
  await user.click(screen.getByRole("button", { name: "Mark heard" }));

  await waitFor(() => expect(calls.length).toBe(1));
  expect(calls[0]?.url).toContain("/chunks/0/heard");
  expect(calls[0]?.body).toEqual({ heard: true });
  const block = document.querySelector('[data-chunk-block="0"]');
  expect(
    await within(block as HTMLElement).findByLabelText("Heard"),
  ).toBeInTheDocument();
});

test("bulk-marks the document read from the header menu", async () => {
  seedStore();
  const user = userEvent.setup();
  const job = mockListeningJob({
    fraction: 0.4,
    read_status: "in_progress",
    heard_chunks: [0],
    remaining_seconds: 8,
    position_seconds: 4,
  });
  const calls: Array<{ url: string; body: unknown }> = [];
  const baseFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/read")) {
        calls.push({ url, body: JSON.parse(String(init?.body)) });
        return {
          ok: true,
          json: async () => ({
            job_id: "job-1",
            position_seconds: 12,
            progress: {
              ...(job.progress as NonNullable<JobDetail["progress"]>),
              fraction: 1,
              read_status: "read",
              heard_chunks: [0, 1, 2],
              position_seconds: 12,
            },
          }),
        };
      }
      return baseFetch(input, init);
    },
  ) as unknown as typeof fetch;

  renderReader();
  await screen.findByText("Reader job");
  await user.click(
    screen.getByRole("button", { name: "Listening state actions" }),
  );
  await user.click(screen.getByRole("button", { name: "Mark all read" }));

  await waitFor(() => expect(calls.length).toBe(1));
  expect(calls[0]?.body).toMatchObject({ read: true, from_chunk: null });
  await waitFor(() =>
    expect(screen.getAllByLabelText("Heard")).toHaveLength(3),
  );
});

test("shows the folder job stepper and the up-next chip", async () => {
  seedStore();
  mockListeningJob(
    {
      fraction: 0.4,
      read_status: "in_progress",
      heard_chunks: [0],
      remaining_seconds: 8,
      position_seconds: 4,
    },
    {
      folder_path: [
        { id: "books", name: "Books" },
        { id: "scifi", name: "Sci-fi" },
      ],
      folder_index: 1,
      folder_count: 3,
      next_job_id: "job-2",
      next_job_title: "Next book",
      previous_job_id: null,
    },
  );

  renderReader();
  await screen.findByText("Reader job");

  expect(screen.getByTestId("job-stepper")).toHaveTextContent("Job 1 of 3");
  expect(screen.getByTestId("up-next-chip")).toHaveTextContent("Next book");
});

function NavigateProbe({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button onClick={() => navigate(to)} type="button">
      Go
    </button>
  );
}

test("autoplay follows the route's job, not the detail still on screen", async () => {
  seedStore();
  const user = userEvent.setup();
  const calls: string[] = [];
  const jobOne = { ...buildReaderJob(1), id: "job-1", title: "First book" };
  const jobTwo = { ...buildReaderJob(1), id: "job-2", title: "Second book" };

  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url}`);
      if (url.endsWith("/api/jobs/job-1")) {
        return { ok: true, json: async () => jobOne };
      }
      if (url.endsWith("/api/jobs/job-1/manifest")) {
        return { ok: true, json: async () => buildManifest(1) };
      }
      if (url.endsWith("/api/jobs/job-2")) {
        return { ok: true, json: async () => jobTwo };
      }
      if (url.endsWith("/api/jobs/job-2/manifest")) {
        return {
          ok: true,
          json: async () => ({
            ...buildManifest(1),
            init_segment_url: "/api/jobs/job-2/chunks/init",
          }),
        };
      }
      if (url.endsWith("/api/jobs/job-2/activate")) {
        return {
          ok: true,
          json: async () => ({ ...jobTwo, status: "playing" }),
        };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
  ) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route
          element={
            <>
              <ReaderPage />
              <NavigateProbe to="/jobs/job-2?play=1" />
            </>
          }
          path="/jobs/:jobId"
        />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("First book");
  await user.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("Second book");

  // The previous job's detail is still mounted for a render after navigating.
  // Autoplay used to be consumed against it, so the incoming job opened paused.
  await waitFor(() => expect(usePlayerStore.getState().playIntent).toBe(true));
  expect(calls).not.toContain("POST /api/jobs/job-1/activate");
  expect(calls).toContain("POST /api/jobs/job-2/activate");
});

test("does not let a foreground refresh for the old route block navigation", async () => {
  seedStore();
  const user = userEvent.setup();
  const jobOne = { ...buildReaderJob(1), id: "job-1", title: "First book" };
  const jobTwo = { ...buildReaderJob(1), id: "job-2", title: "Second book" };
  let delayOldRefresh = false;
  let jobOneRefreshRequests = 0;
  let releaseOldRefresh = () => {};
  const oldRefresh = new Promise<void>((resolve) => {
    releaseOldRefresh = resolve;
  });

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      if (delayOldRefresh) {
        jobOneRefreshRequests += 1;
        await oldRefresh;
      }
      return { ok: true, json: async () => jobOne };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      if (delayOldRefresh) {
        jobOneRefreshRequests += 1;
        await oldRefresh;
      }
      return { ok: true, json: async () => buildManifest(1) };
    }
    if (url.endsWith("/api/jobs/job-2")) {
      return { ok: true, json: async () => jobTwo };
    }
    if (url.endsWith("/api/jobs/job-2/manifest")) {
      return {
        ok: true,
        json: async () => ({
          ...buildManifest(1),
          init_segment_url: "/api/jobs/job-2/chunks/init",
        }),
      };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route
          element={
            <>
              <ReaderPage />
              <NavigateProbe to="/jobs/job-2" />
            </>
          }
          path="/jobs/:jobId"
        />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("First book");
  delayOldRefresh = true;
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(jobOneRefreshRequests).toBe(2));

  await user.click(screen.getByRole("button", { name: "Go" }));
  releaseOldRefresh();

  await screen.findByText("Second book");
  // Opening a chapter is only viewing it now: the player keeps the chapter it
  // was already playing unless the listener asks for this one.
  expect(usePlayerStore.getState().job?.id).toBe("job-1");
});

test("auto-advance opens the next job at its first chunk", async () => {
  seedStore();
  const user = userEvent.setup();
  // Both books have the same chunk count on purpose: the outgoing job's anchor
  // index (its last chunk) exists in the incoming job too, so a stale anchor is
  // accepted instead of being corrected by the "that index does not exist"
  // guard. That is how auto-advance used to open the next book on its last
  // chunk and end instantly.
  const jobOne = {
    ...buildReaderJobWithChunks(listeningChunks(), "completed"),
    id: "job-1",
    title: "First book",
    next_job_id: "job-2",
    progress: {
      fraction: 0.67,
      read_status: "in_progress" as const,
      heard_chunks: [0, 1],
      remaining_seconds: 4,
      position_seconds: 8,
    },
  };
  const jobTwo = {
    ...buildReaderJobWithChunks(
      listeningChunks().map((chunk) => ({
        ...chunk,
        segment_url: `/api/jobs/job-2/chunks/${chunk.index}`,
      })),
      "completed",
    ),
    id: "job-2",
    title: "Second book",
    previous_job_id: "job-1",
    progress: {
      fraction: 0,
      read_status: "unread" as const,
      heard_chunks: [],
      remaining_seconds: 12,
      position_seconds: 0,
    },
  };

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => jobOne };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return {
        ok: true,
        json: async () => buildManifestFromChunks(listeningChunks()),
      };
    }
    if (url.endsWith("/api/jobs/job-2")) {
      return { ok: true, json: async () => jobTwo };
    }
    if (url.endsWith("/api/jobs/job-2/manifest")) {
      return {
        ok: true,
        json: async () => buildManifestFromChunks(jobTwo.chunks),
      };
    }
    if (url.endsWith("/activate")) {
      return { ok: true, json: async () => jobTwo };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route
          element={
            <>
              <ReaderPage />
              <NavigateProbe to="/jobs/job-2?play=1" />
            </>
          }
          path="/jobs/:jobId"
        />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("First book");
  // Resuming at 8s anchors playback on the last chunk.
  await waitFor(() => expect(usePlayerStore.getState().anchorIndex).toBe(2));

  await user.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("Second book");

  await waitFor(() => expect(usePlayerStore.getState().job?.id).toBe("job-2"));
  await waitFor(() => expect(usePlayerStore.getState().playIntent).toBe(true));
  expect(usePlayerStore.getState().anchorIndex).toBe(0);
  expect(usePlayerStore.getState().anchorOffsetSeconds).toBe(0);
  expect(usePlayerStore.getState().pendingSeekJobSeconds).toBeNull();
});

test("browsing another chapter never interrupts the one that is playing", async () => {
  seedStore();
  const user = userEvent.setup();
  const chunksFor = (jobId: string) =>
    buildTextChunks(2).map((chunk) => ({
      ...chunk,
      segment_url: `/api/jobs/${jobId}/chunks/${chunk.index}`,
    }));
  const jobOne = {
    ...buildReaderJobWithChunks(chunksFor("job-1"), "completed"),
    id: "job-1",
    title: "First book",
    next_job_id: "job-2",
  };
  const jobTwo = {
    ...buildReaderJobWithChunks(chunksFor("job-2"), "completed"),
    id: "job-2",
    title: "Second book",
    previous_job_id: "job-1",
  };

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const job of [jobOne, jobTwo]) {
      if (url.endsWith(`/api/jobs/${job.id}`)) {
        return { ok: true, json: async () => job };
      }
      if (url.endsWith(`/api/jobs/${job.id}/manifest`)) {
        return {
          ok: true,
          json: async () => buildManifestFromChunks(job.chunks),
        };
      }
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  renderReader(
    <MemoryRouter initialEntries={["/jobs/job-1"]}>
      <Routes>
        <Route
          element={
            <>
              <ReaderPage />
              <NavigateProbe to="/jobs/job-2" />
            </>
          }
          path="/jobs/:jobId"
        />
      </Routes>
    </MemoryRouter>,
  );

  await screen.findByText("First book");
  // Listening to chapter one.
  await user.click(screen.getByRole("button", { name: /^Play$/ }));
  await waitFor(() => expect(usePlayerStore.getState().playIntent).toBe(true));
  const playingJobId = usePlayerStore.getState().job?.id;

  // …then opening another chapter.
  await user.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("Second book");

  // The player is untouched: same chapter, still playing.
  expect(usePlayerStore.getState().job?.id).toBe(playingJobId);
  expect(usePlayerStore.getState().playIntent).toBe(true);
  // The bar keeps controlling the chapter that is playing, and says so…
  expect(screen.getByTestId("playbar-now-playing")).toHaveTextContent(
    "First book",
  );

  // …while asking for *this* chapter is its own explicit action.
  await user.click(screen.getByRole("button", { name: "Play this chapter" }));
  await waitFor(() => expect(usePlayerStore.getState().job?.id).toBe("job-2"));
  expect(usePlayerStore.getState().playIntent).toBe(true);
});

test("a jump before the resume point reloads and lands on the requested chunk", async () => {
  seedStore();
  const chunks = buildTextChunks(6);
  const job = {
    ...buildReaderJobWithChunks(chunks, "completed"),
    progress: {
      fraction: 0.8,
      read_status: "in_progress" as const,
      heard_chunks: [0, 1, 2, 3, 4],
      remaining_seconds: 4,
      position_seconds: 20,
    },
  };
  const stream = installFakeStream();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return { ok: true, json: async () => job };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildManifestFromChunks(chunks) };
    }
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  const { container } = renderReader();
  await screen.findByText("Reader job");

  // Resumed at 20s: the stream *begins* at chunk 6, so chunk 2's audio is not
  // part of it and cannot be reached by seeking.
  const audio = readerAudio(container);
  await waitFor(() => expect(stream.mediaSourceCount).toBe(1));
  const before = stream.mediaSourceCount;

  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Jump playback to chunk 2" }));

  // Reopened at chunk 2: a new stream, with the playhead at its start and the
  // clock showing the requested position (4s), not the old resume point.
  await waitFor(() => expect(stream.mediaSourceCount).toBeGreaterThan(before));
  await waitFor(() => expect(audio.currentTime).toBeCloseTo(0, 5));
  expect(usePlayerStore.getState().pendingSeekJobSeconds).toBeNull();
});

test("starts a job at the top of the page", async () => {
  seedStore();
  mockListeningJob({
    fraction: 0,
    read_status: "unread",
    heard_chunks: [],
    remaining_seconds: 12,
    position_seconds: 0,
  });

  renderReader();
  await screen.findByText("Reader job");

  // A scroll offset carried over from the library or from the end of the
  // previous book must not land the listener mid-document.
  expect(window.scrollTo).toHaveBeenCalledWith({
    top: 0,
    left: 0,
    behavior: "auto",
  });
});
/** A written chunk payload for a live job's next render. */
function buildLiveChunk(index: number): Chunk {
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
    char_start: index * 20,
    char_end: index * 20 + 19,
  };
}

/**
 * A job that is still being rendered, exactly as the server reports it: the
 * manifest's `init_segment_url` is **null until the first chunk is packaged**
 * (`router.get_manifest` asks whether the init file exists on disk).
 */
function buildLiveManifest(chunks: Chunk[]) {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: chunks.length > 0 ? "/api/jobs/job-1/chunks/init" : null,
    audio_epoch: 0,
    chunks,
  };
}

/** Wire a live job's endpoints to a caller-owned chunk list. */
function mockLiveJob(written: Chunk[]) {
  const media = { bufferedEnd: 0 };
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      return {
        length: media.bufferedEnd > 0 ? 1 : 0,
        start: () => 0,
        end: () => media.bufferedEnd,
      };
    },
  });

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs/job-1")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks([...written], "rendering"),
      };
    }
    if (url.endsWith("/api/jobs/job-1/manifest")) {
      return { ok: true, json: async () => buildLiveManifest([...written]) };
    }
    if (url.endsWith("/activate")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks([...written], "playing"),
      };
    }
    if (url.endsWith("/playback")) {
      return {
        ok: true,
        json: async () => buildReaderJobWithChunks([...written], "playing"),
      };
    }
    if (url.endsWith("/init")) {
      media.bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    const index = Number(url.split("/").at(-1));
    if (!Number.isNaN(index)) media.bufferedEnd = (index + 1) * 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  return media;
}

/** Deliver a rendered chunk over the (fake) live socket. */
function emitChunkReady(written: Chunk[], chunk: Chunk) {
  written.push(chunk);
  act(() => {
    useAppStore.getState().applyEvent({
      type: "chunk_ready",
      payload: {
        job: buildReaderJobWithChunks([...written], "rendering"),
        chunk,
        chunk_index: chunk.index,
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
      },
    });
  });
}

test("starts a live job whose first chunk arrives after play was pressed", async () => {
  const user = userEvent.setup();
  seedStore();
  const written: Chunk[] = [];
  const media = mockLiveJob(written);

  const { container } = renderReader();
  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Play" }));
  expect(await screen.findByText(/Preparing stream/i)).toBeInTheDocument();

  const audio = readerAudio(container);
  expect(audio).not.toBeNull();
  // The press could not start anything: the stream has no init segment yet.
  const playCalls = vi.mocked(HTMLMediaElement.prototype.play).mock.calls
    .length;

  emitChunkReady(written, buildLiveChunk(0));

  // The stream must pick up the init segment the chunk brought with it and
  // append the chunk — leaving the listener on "Loading audio…" forever was the
  // bug: the source had been frozen as `null` when the job was opened.
  await waitFor(() => expect(media.bufferedEnd).toBe(4));
  await waitFor(() =>
    expect(usePlayerStore.getState().isStreamPrimed).toBe(true),
  );
  expect(usePlayerStore.getState().appendedChunksCount).toBe(1);
  await waitFor(() =>
    expect(
      vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length,
    ).toBeGreaterThan(playCalls),
  );
  expect(screen.queryByText(/Preparing stream/i)).not.toBeInTheDocument();
});

test("resumes playback when the awaited chunk arrives while buffering", async () => {
  const user = userEvent.setup();
  seedStore();
  const written: Chunk[] = [buildLiveChunk(0), buildLiveChunk(1)];
  const media = mockLiveJob(written);

  const { container } = renderReader();
  await screen.findByText("Reader job");
  await user.click(screen.getByRole("button", { name: "Play" }));
  await waitFor(() =>
    expect(usePlayerStore.getState().renderedDurationSeconds).toBe(8),
  );

  const audio = readerAudio(container);
  act(() => {
    audio.dispatchEvent(new Event("play"));
    audio.currentTime = 8;
    audio.dispatchEvent(new Event("timeupdate"));
  });
  expect(await screen.findByText(/Buffering/i)).toBeInTheDocument();

  const playCalls = vi.mocked(HTMLMediaElement.prototype.play).mock.calls
    .length;
  emitChunkReady(written, buildLiveChunk(2));

  // The producer caught up: the append is what the player was waiting for, so a
  // wanted playback has to resume without the listener pressing play again.
  await waitFor(() => expect(media.bufferedEnd).toBe(12));
  await waitFor(() =>
    expect(
      vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length,
    ).toBeGreaterThan(playCalls),
  );
  await waitFor(() =>
    expect(screen.queryByText(/Buffering/i)).not.toBeInTheDocument(),
  );
});
