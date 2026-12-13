import { expect, test } from "@playwright/test";

import { mockAuthenticatedSession } from "./helpers/session";

/** A written chunk as the API returns it. `version` matters: the reader only
 *  renders the active version of a chunk, so fixtures without it are dropped. */
function buildChunk(
  index: number,
  status: "written" | "queued" | "rendering" = "written",
  overrides: Record<string, unknown> = {},
) {
  return {
    index,
    status,
    duration_seconds: status === "written" ? 4 : 0,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url:
      status === "written" ? `/api/jobs/job-1/chunks/${index}` : null,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: index * 21,
    char_end: index * 21 + 20,
    ...overrides,
  };
}

function buildJob(
  chunkCount: number,
  status: "queued" | "rendering" | "playing" = "queued",
) {
  return {
    id: "job-1",
    title: "Playwright job",
    status,
    voice_id: "suzy",
    model_id: "qwen3_tts_0_6b_base_q8_0",
    is_active_listening: status === "playing",
    total_chunks_emitted: chunkCount,
    total_chunks_completed: chunkCount,
    buffered_seconds: chunkCount * 4,
    completed_seconds: 0,
    source_kind: "text",
    source_text: "Playwright text",
    plan_version: 1,
    chunks: Array.from({ length: chunkCount }, (_, index) => buildChunk(index)),
    failed_reason: null,
  };
}

function buildManifest(chunkCount: number) {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    chunks: Array.from({ length: chunkCount }, (_, index) => buildChunk(index)),
  };
}

function buildGapJob(status: "queued" | "rendering" | "playing" = "queued") {
  return {
    ...buildJob(0, status),
    status,
    is_active_listening: status === "playing",
    total_chunks_emitted: 6,
    total_chunks_completed: 4,
    buffered_seconds: 16,
    chunks: [
      buildChunk(0),
      buildChunk(1),
      buildChunk(2),
      buildChunk(3, "queued"),
      buildChunk(4, "rendering"),
      buildChunk(5, "written", { start_seconds: 20 }),
    ],
  };
}

function buildGapManifest() {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    chunks: buildGapJob().chunks,
  };
}

/** One queue row, shaped like `QueueChunkResponse`. */
function buildQueueChunk(
  index: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    job_id: "job-1",
    // Deliberately long: the batch strip must truncate, not widen the page.
    job_title:
      "A very long chapter title that must never widen the phone layout",
    job_status: "rendering",
    job_is_active_listening: true,
    job_buffered_seconds: 12,
    job_target_buffer_seconds: 60,
    index,
    version: 0,
    status: "rendering",
    plan_version: 1,
    voice_id: "suzy",
    language: "English",
    model_id: "qwen3_tts_0_6b_base_q8_0",
    text: `Rendering chunk ${index} of the batch under inspection.`,
    char_start: index * 21,
    char_end: index * 21 + 20,
    char_count: 20,
    estimated_duration_seconds: 1.4,
    duration_seconds: 0,
    start_seconds: 0,
    priority_band: 0,
    priority_label: "Urgent",
    priority_reason: "Active listener below the target buffer.",
    rank: 1,
    is_pending: true,
    is_rendering: true,
    in_next_batch: false,
    created_at: "2025-11-15T18:04:11Z",
    updated_at: "2025-11-15T18:04:11Z",
    error: null,
    versions: [{ version: 0, status: "rendering", deprecated: false }],
    ...overrides,
  };
}

/** An admin queue snapshot with two chunks in flight. */
function buildQueueSnapshot() {
  return {
    generated_at: new Date().toISOString(),
    queue_depth: 2,
    active_batch: {
      chunk_count: 2,
      model_id: "qwen3_tts_0_6b_base_q8_0",
      language: "English",
      voice_id: "suzy",
      started_at: new Date(Date.now() - 4000).toISOString(),
    },
    next_batch: null,
    jobs: [
      {
        job_id: "job-1",
        job_title:
          "A very long chapter title that must never widen the phone layout",
        job_status: "rendering",
        job_is_active_listening: true,
        job_buffered_seconds: 12,
        job_target_buffer_seconds: 60,
        model_id: "qwen3_tts_0_6b_base_q8_0",
        language: "English",
        voice_id: "suzy",
        total_chunks: 2,
        written_chunks: 0,
        pending_chunks: 2,
        failed_chunks: 0,
        unplanned_chars: 0,
        chunks_truncated: false,
        chunks: [buildQueueChunk(12), buildQueueChunk(13, { rank: 2 })],
      },
    ],
  };
}

test.beforeEach(async ({ page }) => {
  // Signed in as an admin: the auth gate otherwise redirects every page below.
  await mockAuthenticatedSession(page);
  await page.addInitScript({
    content: `
      class FakeSourceBuffer extends EventTarget {
        updating = false;

        appendBuffer() {
          this.updating = true;
          queueMicrotask(() => {
            this.updating = false;
            this.dispatchEvent(new Event("updateend"));
          });
        }
      }

      class FakeMediaSource extends EventTarget {
        readyState = "closed";

        constructor() {
          super();
          queueMicrotask(() => {
            this.readyState = "open";
            this.dispatchEvent(new Event("sourceopen"));
          });
        }

        addSourceBuffer() {
          return new FakeSourceBuffer();
        }
      }

      class FakeWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;

        readyState = FakeWebSocket.CONNECTING;

        constructor() {
          super();
          window.__mockSockets.push(this);
          queueMicrotask(() => {
            if (window.__mockSocketMode === "offline") {
              this.readyState = FakeWebSocket.CLOSED;
              this.dispatchEvent(new Event("close"));
              return;
            }
            this.readyState = FakeWebSocket.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }

        send(payload) {
          if (window.__mockSocketMode === "offline") {
            return;
          }
          if (payload === "ping") {
            queueMicrotask(() => {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ type: "pong", payload: {} }),
                }),
              );
            });
          }
        }

        emit(payload) {
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify(payload),
            }),
          );
        }

        close() {
          this.readyState = FakeWebSocket.CLOSED;
          this.dispatchEvent(new Event("close"));
        }

        closeFromServer() {
          this.close();
        }
      }

      window.__mockSockets = [];
      window.__mockSocketMode = "normal";
      URL.createObjectURL = () => "blob:playwright-media-source";
      URL.revokeObjectURL = () => {};
      Object.defineProperty(window, "MediaSource", {
        writable: true,
        value: FakeMediaSource,
      });
      Object.defineProperty(window, "WebSocket", {
        writable: true,
        value: FakeWebSocket,
      });
    `,
  });

  // Library snapshot is stateful so the create-job test can observe its job.
  const libraryJobs: Array<Record<string, unknown>> = [];
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: { folders: [], jobs: libraryJobs, trash_count: 0 },
    });
  });
  await page.route("**/api/trash", async (route) => {
    await route.fulfill({ json: [] });
  });

  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: [] });
      return;
    }
    const job = {
      id: "job-1",
      title: "Playwright job",
      status: "queued",
      voice_id: "suzy",
      model_id: "qwen3_tts_0_6b_base_q8_0",
      is_active_listening: false,
      render_to_end: false,
      total_chunks_emitted: 1,
      total_chunks_completed: 0,
      buffered_seconds: 0,
      completed_seconds: 0,
      source_kind: "text",
      source_text: "Playwright text",
      plan_version: 1,
      chunks: [],
      failed_reason: null,
    };
    libraryJobs.push({
      ...job,
      folder_id: null,
      position: libraryJobs.length,
      progress: null,
    });
    await route.fulfill({ json: { job } });
  });

  await page.route("**/api/models", async (route) => {
    await route.fulfill({
      json: [
        {
          id: "qwen3_tts_0_6b_base_q8_0",
          display_name: "Qwen3-TTS 0.6B Q8_0",
          description: "Recommended compact model",
          size: "0.6B",
          precision: "Q8_0",
          warnings: [],
          is_default: true,
        },
      ],
    });
  });

  await page.route("**/api/voices", async (route) => {
    await route.fulfill({
      json: [
        {
          id: "suzy",
          display_name: "Suzy",
          description: null,
          reference_text: "Reference text.",
          compatible_model_ids: ["qwen3_tts_0_6b_base_q8_0"],
          reference_audio_seconds: 31,
          created_at: null,
        },
        {
          id: "howard",
          display_name: "Howard",
          description: null,
          reference_text: "Reference text.",
          compatible_model_ids: ["qwen3_tts_0_6b_base_q8_0"],
          reference_audio_seconds: 27,
          created_at: null,
        },
      ],
    });
  });

  await page.route("**/api/status", async (route) => {
    await route.fulfill({
      json: {
        resident_model_id: null,
        resident_voice_id: null,
        model_state: "unloaded",
        model_residency_batches: 10,
        voice_residency_batches: 3,
      },
    });
  });

  // Account settings, stateful like the real endpoint.
  const settings: Record<string, unknown> = {
    model_id: null,
    voice_id: null,
    default_voice_id: "suzy",
    skip_back_seconds: 10,
    skip_forward_seconds: 10,
    playback_rate: 1,
    continuous_play: true,
    motion_mode: "auto",
    show_conveyor: true,
    show_chunk_jump_buttons: true,
    smart_follow: false,
    conveyor_window_size: "auto",
  };
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "PUT") {
      Object.assign(settings, JSON.parse(route.request().postData() ?? "{}"));
    }
    await route.fulfill({ json: settings });
  });

  await page.route("**/api/admin/state", async (route) => {
    await route.fulfill({
      json: {
        config: {
          max_prebuffer_seconds: 300,
          up_next_prebuffer_seconds: 120,
          render_ahead_seconds: 0,
          active_listener_timeout_seconds: 60,
          target_buffer_seconds: 60,
          plan_ahead_chunks: 16,
          chunk_max_attempts: 3,
          synthesis_timeout_seconds: 300,
          model_residency_batches: 10,
          voice_residency_batches: 3,
        },
        scheduler: {
          queue_depth: 0,
          running: true,
          last_tick_at: Date.now() / 1000,
          last_error: null,
          consecutive_errors: 0,
        },
        telemetry: {
          queue_depth: 0,
          model_state: "warm_idle",
          recent_batches: [],
          recent_events: [],
        },
        memory: {
          device: "unloaded",
          ram_total_mb: 65536,
          ram_available_mb: 31744,
          ram_used_mb: 33792,
          ram_process_mb: 2048,
          ram_cgroup_used_mb: 2048,
          ram_cgroup_limit_mb: 4096,
        },
      },
    });
  });
});

test("serves an installable PWA shell in development", async ({ page }) => {
  await page.goto("/");

  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    "href",
    "/manifest.webmanifest",
  );
  const manifest = await page.request.get("/manifest.webmanifest");
  expect(manifest.ok()).toBe(true);
  await expect(manifest.json()).resolves.toMatchObject({
    name: "ReadFlow",
    display: "standalone",
    icons: expect.arrayContaining([
      expect.objectContaining({ src: "/pwa-192.png" }),
      expect.objectContaining({ src: "/pwa-512.png" }),
    ]),
  });

  await page.waitForFunction(async () =>
    Boolean(await navigator.serviceWorker.getRegistration()),
  );
  // A new worker controls reloads, not the page that registered it. Exercise a
  // controlled page before checking the cache policy below.
  await page.reload();
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return Boolean(navigator.serviceWorker.controller);
  });

  await page.route("**/api/pwa-cache-probe", async (route) => {
    await route.fulfill({ json: { private: true } });
  });
  await page.evaluate(async () => {
    await fetch("/api/pwa-cache-probe", { cache: "no-store" });
  });
  const cachedUrls = await page.evaluate(async () => {
    const cacheNames = await caches.keys();
    const requests = await Promise.all(
      cacheNames.map(async (name) => (await caches.open(name)).keys()),
    );
    return requests.flat().map((request) => new URL(request.url).pathname);
  });

  expect(cachedUrls).not.toContain("/api/pwa-cache-probe");
});

test("library page creates a job in the root", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New job" }).click();
  await page.getByLabel("Text source").fill("Playwright text");
  await page.getByRole("button", { name: "Create job" }).click();
  await expect(page.getByText("Playwright job")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Folder contents" }),
  ).toBeVisible();
});

test("a long job title truncates in the library instead of widening the page", async ({
  page,
}) => {
  const longTitle =
    "The Long Dark — Supercalifragilisticexpialidociousandthensomeotheradventuresofthereader";

  await page.setViewportSize({ width: 390, height: 844 });
  // Registered in the test, so it wins over the empty snapshot from `beforeEach`.
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: {
        folders: [],
        jobs: [
          {
            id: "job-long",
            title: longTitle,
            status: "completed",
            voice_id: "suzy",
            model_id: "qwen3_tts_0_6b_base_q8_0",
            is_active_listening: false,
            render_to_end: false,
            total_chunks_emitted: 20,
            total_chunks_completed: 20,
            buffered_seconds: 48,
            completed_seconds: 0,
            folder_id: null,
            position: 0,
            progress: {
              fraction: 0.5,
              read_status: "in_progress",
              heard_chunks: [],
              remaining_seconds: 600,
              position_seconds: 0,
            },
          },
        ],
        trash_count: 0,
      },
    });
  });

  await page.goto("/");

  const cardTitle = page.getByTestId("job-card-title");
  await expect(cardTitle).toBeVisible();

  // The card is the only wide thing on the page, so this is where a `fr`/implicit
  // grid track used to grow to the title's min-content width and take the whole
  // page with it (document 805px wide on a 390px screen).
  const layout = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
  const card = await cardTitle
    .evaluateHandle((element) => element.closest("li"))
    .then((handle) => handle.asElement()?.boundingBox());
  expect(card).not.toBeNull();
  expect((card?.x ?? 0) + (card?.width ?? 0)).toBeLessThanOrEqual(390);

  // ...and the title gives up its width with an ellipsis, not by clipping.
  const title = await cardTitle.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    textOverflow: getComputedStyle(element).textOverflow,
    whiteSpace: getComputedStyle(element).whiteSpace,
  }));
  expect(title.textOverflow).toBe("ellipsis");
  expect(title.whiteSpace).toBe("nowrap");
  expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
});

test("the phone library page keeps the brand visible at the top of the page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  // The expanded lockup is `md:` only, so the compact brand is the only brand
  // on a phone and must not fade out with the navbar progress.
  const brand = page.getByRole("link", { name: "ReadFlow home" });
  await expect(brand).toBeVisible();
  expect(
    await brand.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).opacity),
    ),
  ).toBe(1);
});

test("reader updates live when a new chunk arrives without a reload", async ({
  page,
}) => {
  let chunkCount = 1;

  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(chunkCount, "rendering") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(chunkCount) });
  });
  await page.route("**/api/jobs/job-1/activate", async (route) => {
    await route.fulfill({ json: buildJob(chunkCount, "playing") });
  });
  await page.route("**/api/jobs/job-1/pause", async (route) => {
    await route.fulfill({ json: buildJob(chunkCount, "queued") });
  });
  await page.route("**/api/jobs/job-1/playback", async (route) => {
    await route.fulfill({ json: buildJob(chunkCount, "playing") });
  });
  await page.route("**/api/jobs/job-1/voice", async (route) => {
    await route.fulfill({
      json: {
        ...buildJob(chunkCount, "rendering"),
        voice_id: "howard",
        plan_version: 2,
      },
    });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(
    page.getByRole("heading", { name: "Playwright job" }),
  ).toBeVisible();
  await expect(page.getByText(/1\/1 chunks/i)).toBeVisible();

  chunkCount = 2;
  await page.evaluate(() => {
    const mockWindow = globalThis as typeof globalThis & {
      __mockSockets: Array<{
        emit: (payload: object) => void;
      }>;
    };
    const payload = {
      type: "chunk_ready",
      payload: {
        // Per-chunk events carry the job summary plus the single chunk that
        // changed; the client merges them into the detail it fetched over HTTP.
        job: {
          id: "job-1",
          title: "Playwright job",
          status: "rendering",
          voice_id: "suzy",
          model_id: "qwen3_tts_0_6b_base_q8_0",
          is_active_listening: false,
          total_chunks_emitted: 2,
          total_chunks_completed: 2,
          buffered_seconds: 8,
          completed_seconds: 0,
        },
        chunk: {
          index: 1,
          status: "written",
          duration_seconds: 4,
          start_seconds: 4,
          plan_version: 1,
          version: 0,
          voice_id: "suzy",
          segment_url: "/api/jobs/job-1/chunks/1",
          peaks_url: null,
          deprecated: false,
          reprocessing: false,
          char_start: 0,
          char_end: 0,
        },
        chunk_index: 1,
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
      },
    };
    for (const socket of mockWindow.__mockSockets) {
      socket.emit(payload);
    }
  });

  await expect(page.getByText(/2\/2 chunks/i)).toBeVisible();
  await expect(page.getByText(/Chunk 2/).first()).toBeVisible();
});

test("reader shows a visible fallback warning when the socket disconnects", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(1, "rendering") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(1) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });
  await page.route("**/api/jobs/job-1/playback", async (route) => {
    await route.fulfill({ json: buildJob(1, "rendering") });
  });

  await page.goto("/jobs/job-1");
  await expect(
    page.getByRole("heading", { name: "Playwright job" }),
  ).toBeVisible();

  await page.evaluate(() => {
    const mockWindow = globalThis as typeof globalThis & {
      __mockSocketMode: "normal" | "offline";
      __mockSockets: Array<{
        closeFromServer: () => void;
      }>;
    };
    mockWindow.__mockSocketMode = "offline";
    for (const socket of mockWindow.__mockSockets) {
      socket.closeFromServer();
    }
  });

  await expect(
    page.getByText(/Live updates degraded, using fallback sync/i),
  ).toBeVisible();
  await expect(page.getByLabel(/Connection: reconnecting/)).toBeVisible();
});

test("reader renders missing gap slots and allows a manual jump to a later ready chunk", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildGapJob("queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildGapManifest() });
  });
  await page.route("**/api/jobs/job-1/activate", async (route) => {
    await route.fulfill({ json: buildGapJob("playing") });
  });
  await page.route("**/api/jobs/job-1/playback", async (route) => {
    await route.fulfill({ json: buildGapJob("playing") });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByText(/4\/6 chunks/i)).toBeVisible();
  await expect(
    page.getByRole("slider", { name: "Chunk 4: missing_expected" }),
  ).toHaveAttribute("data-slot-state", "missing_expected");
  await expect(
    page.getByRole("slider", { name: "Chunk 5: missing_expected" }),
  ).toHaveAttribute("data-slot-state", "missing_expected");
  await expect(
    page.getByRole("slider", { name: "Chunk 6: ready_after_gap" }),
  ).toHaveAttribute("data-slot-state", "ready_after_gap");

  await page.getByRole("slider", { name: "Chunk 6: ready_after_gap" }).click();

  // The jump seeks the stream to that chunk (chunk 6 starts at 20s). Its
  // "playing" state follows the media clock, which a browser without AAC cannot
  // advance, so the seek is what this asserts.
  await expect(page.getByTestId("conveyor-readout")).not.toHaveText("0:00");
});

test("reader jumps playback to a chunk from the text", async ({ page }) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(4, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(4) });
  });
  await page.route("**/api/jobs/job-1/activate", async (route) => {
    await route.fulfill({ json: buildJob(4, "playing") });
  });
  await page.route("**/api/jobs/job-1/playback", async (route) => {
    await route.fulfill({ json: buildJob(4, "playing") });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByText(/4\/4 chunks/i)).toBeVisible();

  // Chunk 3 starts 8s into the document, so the jump control must move the
  // playhead there without the user touching the (small) top playbar.
  await page.getByTestId("chunk-2-jump").click();

  // The playbar and the strip survive the jump. Where it lands cannot be
  // asserted here: Playwright's Chromium cannot decode AAC, so the element has
  // no duration to hold a seek and a reopened stream never primes. The exact
  // position is covered by the reader unit tests, which run against a fake MSE
  // stack that does prime.
  await expect(page.getByRole("slider", { name: /^Chunk 3/ })).toBeVisible();
  await expect(page.getByTestId("conveyor-readout")).toBeVisible();
});

test("the chunk conveyor seeks when dragged and keeps the strip under the playhead", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(6, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(6) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByTestId("chunk-conveyor")).toBeVisible();
  await expect(page.getByTestId("conveyor-readout")).toHaveText("0:00");

  // A slow, deliberate drag right reveals earlier audio — and the strip must
  // not have moved on its own before the release commits the seek.
  const strip = page.getByTestId("chunk-conveyor");
  const box = await strip.boundingBox();
  expect(box).not.toBeNull();
  const centreY = (box?.y ?? 0) + (box?.height ?? 0) / 2;

  await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2, centreY);
  await page.mouse.down();
  await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2 + 40, centreY, {
    steps: 12,
  });
  await page.mouse.up();

  // The drag starts at the live position, so dragging forward from 0 clamps to
  // the start; the readout stays on a valid, playable position.
  await expect(page.getByTestId("conveyor-readout")).toHaveText(/0:0\d/);

  // Dragging left moves forward in time and commits a seek on release.
  await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2, centreY);
  await page.mouse.down();
  await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2 - 120, centreY, {
    steps: 12,
  });
  await page.mouse.up();

  await expect(page.getByTestId("conveyor-readout")).not.toHaveText("0:00");
});

test("the conveyor draws into a fixed canvas and repaints on resize and theme changes", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("readflow-theme", "dark"),
  );
  await page.route("**/api/jobs/job-1", (route) =>
    route.fulfill({ json: buildJob(6) }),
  );
  await page.route("**/api/jobs/job-1/manifest", (route) =>
    route.fulfill({ json: buildManifest(6) }),
  );
  await page.route("**/api/jobs/job-1/chunks/**", (route) =>
    route.fulfill({ body: "abc" }),
  );
  await page.goto("/jobs/job-1");
  const canvas = page.getByTestId("conveyor-canvas");
  await expect(canvas).toBeVisible();
  const pixels = () =>
    canvas.evaluate((element: HTMLCanvasElement) => {
      const ctx = element.getContext("2d")!;
      const data = ctx.getImageData(0, 0, element.width, element.height).data;
      let painted = 0;
      let checksum = 0;
      for (let i = 0; i < data.length; i += 1) {
        checksum = (checksum + data[i]) >>> 0;
        if (i % 4 === 3 && data[i] > 0) painted += 1;
      }
      return {
        painted,
        checksum,
        width: element.width,
        expectedWidth: Math.round(element.clientWidth * devicePixelRatio),
        height: element.height,
        expectedHeight: Math.round(element.clientHeight * devicePixelRatio),
        transform: getComputedStyle(element).transform,
        filter: getComputedStyle(element).filter,
      };
    });
  await expect.poll(async () => (await pixels()).painted).toBeGreaterThan(500);
  const before = await pixels();
  expect(before.width).toBe(before.expectedWidth);
  expect(before.height).toBe(before.expectedHeight);
  expect(before.transform).toBe("none");
  expect(before.filter).toBe("none");
  await expect(
    page.getByTestId("chunk-conveyor").locator("[data-waveform-slot]"),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect
    .poll(async () => (await pixels()).checksum)
    .not.toBe(before.checksum);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect.poll(async () => (await pixels()).width).not.toBe(before.width);
  const resized = await pixels();
  expect(resized.width).toBe(resized.expectedWidth);
  expect(resized.height).toBe(resized.expectedHeight);
  expect(resized.painted).toBeGreaterThan(500);
});

test("native cached contours remain rigid across fractional playback positions", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", (route) =>
    route.fulfill({ json: buildJob(6) }),
  );
  await page.route("**/api/jobs/job-1/manifest", (route) =>
    route.fulfill({ json: buildManifest(6) }),
  );
  await page.route("**/api/jobs/job-1/chunks/**", (route) =>
    route.fulfill({ body: "abc" }),
  );
  await page.goto("/jobs/job-1");
  const mismatches = await page.evaluate(async () => {
    // The selected look is native Canvas2D image filtering, not per-frame
    // vector rasterization or supersampling. Compare actual pixels with a
    // rigid native stamp at several phases/densities, including fractional
    // logical slot widths. This guards the user's preferred rendering path;
    // it intentionally does NOT promise constant linear-light luminance.
    const moduleUrl = "/src/lib/conveyor-canvas.ts";
    const { createConveyorScene, paintConveyor } = await import(moduleUrl);
    const scene = createConveyorScene(
      [{ chunkIndex: 0, state: "playing", durationSeconds: 1000.03 }],
      [0],
      new Map([[0, new Float32Array([0.2, 1, 0.3, 0.8, 0.4, 0.9])]]),
      5.2,
    );
    const palette = {
      amber: "#f59e0b",
      active: "rgba(245,158,11,0.15)",
      bar: "rgba(255,255,255,0.18)",
      muted: "rgba(255,255,255,0.10)",
    };
    let differingChannels = 0;
    for (const dpr of [1, 1.5, 2]) {
      const canvas = document.createElement("canvas");
      const reference = document.createElement("canvas");
      canvas.width = reference.width = 1800 * dpr;
      canvas.height = reference.height = 64 * dpr;
      const ctx = canvas.getContext("2d")!;
      const expectedCtx = reference.getContext("2d")!;
      const image = scene.texture(0, 64, dpr, dpr, palette)!.played;
      expectedCtx.imageSmoothingEnabled = true;
      expectedCtx.imageSmoothingQuality = "high";
      for (let phase = 0; phase < 8; phase += 1) {
        const centerSeconds = 500 + phase / 8 / 5.2;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintConveyor(ctx, scene, {
          width: 1800,
          height: 64,
          centerSeconds,
          renderedDurationSeconds: 1000.03,
          palette,
        });
        expectedCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        expectedCtx.clearRect(0, 0, 1800, 64);
        expectedCtx.drawImage(
          image,
          900 - centerSeconds * 5.2,
          0,
          image.width / dpr,
          image.height / dpr,
        );
        // Entirely before the fixed playhead; includes varied-height contours.
        const actual = ctx.getImageData(128 * dpr, 0, 656 * dpr, 64 * dpr).data;
        const expected = expectedCtx.getImageData(
          128 * dpr,
          0,
          656 * dpr,
          64 * dpr,
        ).data;
        for (let i = 0; i < actual.length; i += 1) {
          if (actual[i] !== expected[i]) differingChannels += 1;
        }
      }
    }
    return differingChannels;
  });
  expect(mismatches).toBe(0);
});

test("reader settings hide the per-chunk jump controls", async ({ page }) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(2, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(2) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByTestId("chunk-1-jump")).toBeVisible();

  await page.getByRole("button", { name: "Reader settings" }).click();
  await expect(
    page.getByRole("dialog", { name: "Reader settings" }),
  ).toBeVisible();
  await page.getByLabel("Show chunk jump buttons").uncheck();

  await expect(page.getByTestId("chunk-1-jump")).toBeHidden();

  // The shortcut guide lives in the same panel.
  await expect(page.getByTestId("shortcut-guide")).toBeVisible();
});

test("the download control offers every encoding and keeps its panel on screen", async ({
  page,
}) => {
  // Phone width is the stress case: the panel is 288px wide, and it is
  // portalled out of the playbar's metadata row (which clips its own content
  // so it can collapse on scroll).
  await page.setViewportSize({ width: 390, height: 844 });

  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(2, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(2) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });
  await page.route("**/api/jobs/job-1/download**", async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": "audio/flac",
        "content-disposition": 'attachment; filename="playwright-job.flac"',
      },
      body: "flac-bytes",
    });
  });

  await page.goto("/jobs/job-1");
  await page.getByRole("button", { name: "Choose download format" }).click();

  const panel = page.getByTestId("download-format-panel");
  await expect(panel).toBeVisible();
  for (const label of ["M4A (AAC)", "MP3", "Opus", "FLAC", "WAV"]) {
    await expect(panel.getByText(label, { exact: true })).toBeVisible();
  }

  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);

  const requested = page.waitForRequest(
    "**/api/jobs/job-1/download?format=flac",
  );
  await panel.getByRole("button", { name: /FLAC/ }).click();
  await requested;
  await expect(panel).toBeHidden();
});

test("phone widths get a bottom dock and keep the top bar as an overview", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(6, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(6) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");

  const dock = page.getByTestId("reader-dock");
  await expect(dock).toBeVisible();
  await expect(dock.getByTestId("chunk-conveyor")).toBeVisible();

  // Transport lives in the dock and nowhere else — the top bar is the overview.
  // `exact` matters: Playwright's accessible-name match is substring based, and
  // "Jump playback to chunk N" would otherwise count as a Play button.
  await expect(
    page.getByRole("button", { name: "Play", exact: true }),
  ).toHaveCount(1);
  await expect(
    dock.getByRole("button", { name: "Play", exact: true }),
  ).toBeVisible();
  // Secondary metadata is dropped on phone widths.
  await expect(page.getByText(/6\/6 chunks/i)).toBeHidden();

  // Details is diagnostic UI, so it has no persistent mobile control competing
  // with the dock. It remains reachable from the reader title's ⋮ menu.
  await expect(page.getByRole("button", { name: "Open sidebar" })).toHaveCount(
    0,
  );

  // The dock controls stay reachable and still seek.
  await dock.getByRole("button", { name: "Forward 10 seconds" }).click();
  await expect(dock.getByTestId("conveyor-readout")).toBeVisible();

  await page.getByRole("button", { name: "Listening state actions" }).click();
  await page.getByRole("button", { name: "Open details" }).click();
  await expect(
    page.getByRole("button", { name: "Close sidebar" }),
  ).toBeVisible();
});

test("the now-playing marker only moves while audio is actually running", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(4, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(4) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");

  // Chunk 1 sits under the playhead, so it carries the now-playing marker.
  const marker = page.getByTestId("chunk-0-now-playing");
  await expect(marker).toBeVisible();

  /** Sample the marker over time; a moving equalizer produces differing frames. */
  async function sampleFrames(): Promise<string[]> {
    const frames: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      frames.push((await marker.screenshot()).toString("base64"));
      await page.waitForTimeout(220);
    }
    return frames;
  }

  // Idle: audio is not running, so the marker must be perfectly still. This is
  // what the player pauses every time a reader opens a job without pressing play.
  const paused = await sampleFrames();
  expect(new Set(paused).size).toBe(1);

  // ...and it must actually animate once playback is reported as running, so the
  // test cannot pass by the animation never being applied at all.
  await marker.evaluate((element) => {
    element
      .closest("[data-now-playing]")
      ?.setAttribute("data-now-playing", "running");
  });
  const running = await sampleFrames();
  expect(new Set(running).size).toBeGreaterThan(1);
});

test("the playbar shrinks continuously with scroll instead of flipping states", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(40, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(40) });
  });
  await page.route("**/api/jobs/job-1/activate", async (route) => {
    await route.fulfill({ json: buildJob(40, "playing") });
  });
  await page.route("**/api/jobs/job-1/playback", async (route) => {
    await route.fulfill({ json: buildJob(40, "playing") });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByText(/40\/40 chunks/i)).toBeVisible();

  /**
   * Reads the compacting geometry the browser actually resolved. Scroll
   * progress is a CSS custom property, so this is also the assertion that the
   * `calc()` interpolation is wired up (jsdom cannot check it).
   */
  const measure = async () =>
    page.evaluate(() => {
      const pick = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`missing ${selector}`);
        const style = getComputedStyle(element);
        return {
          height: Number.parseFloat(style.height),
          opacity: Number.parseFloat(style.opacity),
          padding: Number.parseFloat(style.paddingTop),
        };
      };
      return {
        meta: pick('[data-testid="playbar-meta"]'),
        scrollY: window.scrollY,
        timeline: pick('[aria-label="Audio waveform timeline"]'),
        topRow: pick('[data-testid="playbar-top-row"]'),
      };
    });

  const scrollTo = async (top: number) => {
    await page.evaluate(
      (value) => window.scrollTo({ top: value, behavior: "instant" }),
      top,
    );
    // The write is rAF-coalesced, so wait for the next frame.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve(0))),
    );
  };

  await scrollTo(0);
  const expanded = await measure();
  expect(expanded.topRow.padding).toBe(20);
  expect(expanded.timeline.height).toBe(80);
  expect(expanded.meta.opacity).toBe(1);

  // Halfway through the 220px range → halfway between expanded and compact.
  // A threshold-based implementation would still be fully expanded here.
  await scrollTo(110);
  const halfway = await measure();
  // Scroll anchoring must not drag the page back up as the bar shrinks: that
  // correction is what used to oscillate the bar between expanded and compact.
  expect(halfway.scrollY).toBe(110);
  expect(halfway.topRow.padding).toBeGreaterThan(0);
  expect(halfway.topRow.padding).toBeLessThan(20);
  expect(halfway.timeline.height).toBeGreaterThan(40);
  expect(halfway.timeline.height).toBeLessThan(80);
  expect(halfway.meta.opacity).toBeGreaterThan(0);
  expect(halfway.meta.opacity).toBeLessThan(1);

  await scrollTo(220);
  const compact = await measure();
  expect(compact.scrollY).toBe(220);
  expect(compact.topRow.padding).toBe(0);
  expect(compact.timeline.height).toBe(40);
  expect(compact.meta.opacity).toBe(0);

  // Monotonic shrink: no state flips, so no value may grow again on the way down.
  expect(halfway.topRow.padding).toBeLessThan(expanded.topRow.padding);
  expect(compact.topRow.padding).toBeLessThan(halfway.topRow.padding);
  expect(halfway.timeline.height).toBeLessThan(expanded.timeline.height);
  expect(compact.timeline.height).toBeLessThan(halfway.timeline.height);
});

test("a long job title truncates instead of widening the phone layout", async ({
  page,
}) => {
  // Long and unbroken enough to challenge both the header slot and the reader's
  // heading (a single word has a min-content width larger than the viewport).
  const longTitle =
    "The Long Dark — Supercalifragilisticexpialidociousandthensomeotheradventuresofthereader";

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({
      json: { ...buildJob(20, "queued"), title: longTitle },
    });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(20) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");

  const titleButton = page.getByTestId("navbar-job-title").getByRole("button");
  await expect(titleButton).toBeVisible();

  // The header clips the label with an ellipsis instead of growing the layout.
  const title = await titleButton.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    textOverflow: getComputedStyle(element).textOverflow,
    whiteSpace: getComputedStyle(element).whiteSpace,
  }));
  expect(title.textOverflow).toBe("ellipsis");
  expect(title.whiteSpace).toBe("nowrap");
  expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);

  // Nothing may stick out horizontally. This is the bug that made the reader
  // unusable on a phone: a stray absolutely-positioned node inside the
  // truncated button escaped `overflow: hidden` (the button is not a positioned
  // ancestor) and widened the document to ~830px. The sideways scroll then
  // carried the sticky bars — only as wide as the viewport — out of view.
  const layout = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    heading: document.querySelector("h2")?.getBoundingClientRect()
      .right as number,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
  expect(layout.heading).toBeLessThanOrEqual(layout.innerWidth);

  // Scrolling down keeps both sticky bars on screen, with no horizontal drift.
  await page.evaluate(() => window.scrollTo({ top: 400, behavior: "instant" }));
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => resolve(0))),
  );
  const afterScroll = await page.evaluate(() => ({
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    header: document
      .querySelector('[data-testid="navbar"]')
      ?.getBoundingClientRect()
      .toJSON(),
    playbar: document
      .querySelector('[aria-label="Playback controls"]')
      ?.getBoundingClientRect()
      .toJSON(),
  }));
  expect(afterScroll.scrollY).toBe(400);
  expect(afterScroll.scrollX).toBe(0);
  expect(afterScroll.header?.top).toBe(0);
  // The playbar's sticky wrapper starts at 56px; its own compact padding puts
  // the toolbar a few pixels lower. What matters is that it is on screen.
  expect(afterScroll.playbar?.top).toBeGreaterThanOrEqual(56);
  expect(afterScroll.playbar?.top).toBeLessThan(120);
});

test("the header fades in the open job's title as the playbar compacts", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(40, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(40) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  await expect(page.getByText(/40\/40 chunks/i)).toBeVisible();

  const title = page
    .getByTestId("navbar-job-title")
    .getByRole("button", { name: /Playwright job/ });

  /**
   * The title's opacity is a `calc()` on the reader's scroll progress (mirrored
   * onto `<html>`), so this is the assertion that the header actually resolves
   * it — jsdom cannot. It also proves the fade is continuous rather than a
   * threshold that flips on at one offset.
   */
  const opacity = async () =>
    title.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).opacity),
    );

  const scrollTo = async (top: number) => {
    await page.evaluate(
      (value) => window.scrollTo({ top: value, behavior: "instant" }),
      top,
    );
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve(0))),
    );
  };

  await scrollTo(0);
  // Expanded: the page heading is on screen, so the header stays a brand.
  expect(await opacity()).toBe(0);

  await scrollTo(110);
  const halfway = await opacity();
  expect(halfway).toBeGreaterThan(0);
  expect(halfway).toBeLessThan(1);

  await scrollTo(220);
  expect(await opacity()).toBe(1);

  // Clicking it returns to the top of the document, where the expanded reader
  // controls are.
  await title.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

  // Phone widths show the same title; the brand wordmark steps aside so the
  // name still fits beside the nav tabs without overflowing the header.
  await page.setViewportSize({ width: 390, height: 844 });
  await scrollTo(220);
  await expect(title).toBeVisible();
  expect(await opacity()).toBe(1);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("playback speed lives in the reader settings dialog and badges the playbar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(6, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(6) });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });

  await page.goto("/jobs/job-1");
  // The heading, not just any node with this text: the open job's title also
  // lives in the header once the reader has loaded.
  await expect(
    page.getByRole("heading", { name: "Playwright job" }),
  ).toBeVisible();

  // The playbar keeps its space: no speed control until the panel is opened.
  await expect(
    page.getByRole("slider", { name: /playback speed slider/i }),
  ).toHaveCount(0);
  await expect(page.getByTestId("playback-rate-indicator")).toHaveCount(0);

  await page.getByRole("button", { name: "Reader settings" }).click();
  const panel = page.getByRole("dialog", { name: "Reader settings" });
  await expect(panel).toBeVisible();

  // One tap on a preset, no dragging (the whole mobile point).
  await panel.getByRole("button", { name: "1.5×", exact: true }).click();
  await expect(
    panel.getByRole("textbox", { name: /playback speed value/i }),
  ).toHaveValue("1.5");

  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.getByTestId("playback-rate-indicator")).toHaveText("1.5×");
});

test.describe("reader settings dialog on a phone", () => {
  async function openSettings(page: import("@playwright/test").Page) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/api/jobs/job-1", async (route) => {
      await route.fulfill({ json: buildJob(20, "queued") });
    });
    await page.route("**/api/jobs/job-1/manifest", async (route) => {
      await route.fulfill({ json: buildManifest(20) });
    });
    await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
      await route.fulfill({ body: "abc" });
    });

    await page.goto("/jobs/job-1");
    await expect(
      page.getByRole("heading", { name: "Playwright job" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Reader settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Reader settings" });
    await expect(dialog).toBeVisible();
    return dialog;
  }

  test("is the same centered dialog as wider screens and paints over the dock", async ({
    page,
  }) => {
    const dialog = await openSettings(page);

    // Portalled to <body>, so it covers the dock instead of being clipped
    // behind it. Hit-testing the dock's centre is the real paint-order check.
    const dockCovered = await page.evaluate(() => {
      const dock = document
        .querySelector('[data-testid="reader-dock"]')
        ?.getBoundingClientRect();
      if (!dock) throw new Error("reader dock is not rendered");
      const hit = document.elementFromPoint(
        dock.left + dock.width / 2,
        dock.top + dock.height / 2,
      );
      return !hit?.closest('[data-testid="reader-dock"]');
    });
    expect(dockCovered).toBe(true);

    // Centered with breathing room, not pinned to the bottom edge.
    const geometry = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
      };
    });
    expect(geometry.top).toBeGreaterThan(0);
    expect(geometry.left).toBeGreaterThan(0);
    expect(geometry.bottom).toBeLessThan(geometry.viewportHeight);
    expect(geometry.right).toBeLessThan(geometry.viewportWidth);

    // The last control is reachable by scrolling the dialog's own body.
    await dialog
      .getByRole("button", { name: "Reset to defaults" })
      .scrollIntoViewIfNeeded();
    await expect(
      dialog.getByRole("button", { name: "Reset to defaults" }),
    ).toBeVisible();
  });

  test("locks the page behind it and unlocks on close", async ({ page }) => {
    await openSettings(page);

    // Scroll the reader first, so "the page moved" is detectable.
    await page.evaluate(() =>
      window.scrollTo({ top: 120, behavior: "instant" }),
    );
    await page.waitForTimeout(120);

    const dialog = page.getByRole("dialog", { name: "Reader settings" });
    expect(await page.evaluate(() => document.body.style.overflow)).toBe(
      "hidden",
    );

    await dialog
      .getByRole("button", { name: "Reset to defaults" })
      .scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => window.scrollY)).toBe(120);

    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
    expect(await page.evaluate(() => window.scrollY)).toBe(120);
  });
});

for (const viewport of [
  { width: 1365, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`admin distinguishes host, ReadFlow, and container memory at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/admin");
    await page
      .getByRole("heading", { name: "System resources" })
      .scrollIntoViewIfNeeded();

    await expect(page.getByText("used of 64 GiB (52%)")).toBeVisible();
    await expect(
      page.getByRole("meter", { name: "ReadFlow server (RSS)" }),
    ).toHaveAttribute("aria-valuetext", "2 GiB used of 64 GiB");
    await expect(page.getByText("audio.cpp", { exact: true })).toBeVisible();
    await expect(
      page.getByText(/Inference runs in the separate audio\.cpp service/),
    ).toBeVisible();
    await expect(
      page.getByText(
        "Container / cgroup: 2 GiB used of 4 GiB limit (includes cache)",
      ),
    ).toBeVisible();
    const meter = page.getByRole("meter", { name: "System RAM usage" });
    await expect(meter).toHaveAttribute("aria-valuenow", "33792");
    await expect(meter).toHaveAttribute("aria-valuemax", "65536");
    const ratio = await meter.evaluate(
      (element) =>
        element.firstElementChild!.getBoundingClientRect().width /
        element.getBoundingClientRect().width,
    );
    expect(ratio).toBeCloseTo(33 / 64, 2);
    const processMeter = page.getByRole("meter", {
      name: "ReadFlow server (RSS)",
    });
    await expect(processMeter).toHaveAttribute("aria-valuemax", "65536");
    await expect(processMeter).toHaveAttribute("aria-valuenow", "2048");
    const processRatio = await processMeter.evaluate(
      (element) =>
        element.firstElementChild!.getBoundingClientRect().width /
        element.getBoundingClientRect().width,
    );
    expect(processRatio).toBeCloseTo(2 / 64, 2);
    const systemBox = (await meter.boundingBox())!;
    const processBox = (await processMeter.boundingBox())!;
    expect(processBox.width).toBeCloseTo(systemBox.width, 1);
    expect(processBox.x).toBeCloseTo(systemBox.x, 1);
    await expect(page.getByText("of 64 GiB capacity (3%)")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
}

test("the queue tab lists the request being rendered", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/admin/queue", async (route) => {
    await route.fulfill({ json: buildQueueSnapshot() });
  });

  await page.goto("/admin");
  await page.getByRole("tab", { name: "Queue" }).click();

  // "Rendering now" is a named region grouping the request summary with the
  // chunks it is actually made of — not just a count.
  const strip = page.getByRole("region", { name: "Rendering now" });
  await expect(strip).toBeVisible();
  await expect(
    strip.getByText(/2 chunks · voice suzy · English/),
  ).toBeVisible();
  const rows = strip.getByRole("button");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("#12");
  await expect(rows.nth(0)).toContainText("Rendering chunk 12");
  await expect(rows.nth(1)).toContainText("#13");
  await expect(rows.nth(1)).toContainText("Rendering chunk 13");

  // The rows carry a long job title and long text on a phone: they truncate
  // instead of widening the document (the sticky header would scroll away),
  // and the chunk text keeps usable width instead of being squeezed out by the
  // job title.
  const rowBox = (await rows.nth(0).boundingBox())!;
  expect(rowBox.width).toBeLessThanOrEqual(390);
  const textWidth = await rows
    .nth(0)
    .evaluate(
      (row) =>
        row.querySelector<HTMLElement>("[data-batch-chunk-text]")
          ?.clientWidth ?? 0,
    );
  expect(textWidth).toBeGreaterThan(150);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("playback survives leaving the reader and keeps a mini-player", async ({
  page,
}) => {
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: buildJob(4, "queued") });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({ json: buildManifest(4) });
  });
  await page.route("**/api/jobs/job-1/activate", async (route) => {
    await route.fulfill({ json: buildJob(4, "playing") });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });
  await page.route("**/api/jobs", async (route) => {
    await route.fulfill({ json: [buildJob(4, "playing")] });
  });
  await page.route("**/api/voices", async (route) => {
    await route.fulfill({ json: [] });
  });
  await page.route("**/api/status", async (route) => {
    await route.fulfill({
      json: {
        resident_model_id: null,
        resident_voice_id: null,
        model_state: "unloaded",
        model_residency_batches: 10,
        voice_residency_batches: 3,
      },
    });
  });

  await page.goto("/jobs/job-1");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();

  // Mark the media element so the assertion is about identity, not just
  // presence: a remount would create a new, unmarked element.
  await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>(
      '[data-testid="reader-audio-host"]',
    );
    host?.shadowRoot
      ?.querySelector("audio")
      ?.setAttribute("data-survived", "yes");
  });

  await page.getByRole("link", { name: "ReadFlow home" }).click();
  await expect(page).toHaveURL(/\/$/);

  const miniPlayer = page.getByLabel("Now playing");
  await expect(miniPlayer).toBeVisible();
  await expect(miniPlayer.getByText("Playwright job")).toBeVisible();
  await expect(miniPlayer.getByRole("button", { name: "Pause" })).toBeVisible();

  const survived = await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>(
      '[data-testid="reader-audio-host"]',
    );
    return host?.shadowRoot
      ?.querySelector("audio")
      ?.getAttribute("data-survived");
  });
  expect(survived).toBe("yes");

  // The mini-player is also a working control surface.
  await miniPlayer.getByRole("button", { name: "Pause" }).click();
  await expect(miniPlayer.getByRole("button", { name: "Play" })).toBeVisible();
});

function libraryJob(
  id: string,
  title: string,
  folderId: string | null,
  position: number,
) {
  return {
    id,
    title,
    status: "completed",
    voice_id: "suzy",
    model_id: "qwen3_tts_0_6b_base_q8_0",
    is_active_listening: false,
    render_to_end: false,
    total_chunks_emitted: 8,
    total_chunks_completed: 8,
    buffered_seconds: 0,
    completed_seconds: 0,
    folder_id: folderId,
    position,
    progress: {
      fraction: 0.5,
      read_status: "in_progress",
      heard_chunks: [],
      remaining_seconds: 300,
      position_seconds: 0,
    },
  };
}

test("library drags a job into a new order in organize mode", async ({
  page,
}) => {
  const requests: Array<{ url: string; body: unknown }> = [];
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: {
        folders: [
          {
            id: "books",
            name: "Books",
            parent_id: null,
            position: 0,
            job_count: 2,
            folder_count: 0,
            progress_fraction: 0.5,
          },
        ],
        jobs: [
          libraryJob("a", "Alpha", "books", 0),
          libraryJob("b", "Beta", "books", 1),
        ],
        trash_count: 0,
      },
    });
  });
  await page.route("**/api/library/reorder", async (route) => {
    requests.push({
      url: route.request().url(),
      body: route.request().postDataJSON(),
    });
    await route.fulfill({ status: 204 });
  });

  await page.goto("/library/books");
  await page.getByRole("button", { name: "Organize" }).click();

  const alpha = page.getByText("Alpha").locator("xpath=ancestor::li[1]");
  const beta = page.getByText("Beta").locator("xpath=ancestor::li[1]");
  await alpha.dragTo(beta);

  await expect
    .poll(() => requests.length, { timeout: 2_000 })
    .toBeGreaterThan(0);
  expect(requests.at(0)?.body).toMatchObject({
    parent_id: "books",
    job_ids: ["b", "a"],
  });
});

test("library moves a selected job into another folder", async ({ page }) => {
  const requests: Array<{ url: string; body: unknown }> = [];
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: {
        folders: [
          {
            id: "books",
            name: "Books",
            parent_id: null,
            position: 0,
            job_count: 1,
            folder_count: 0,
            progress_fraction: 0.5,
          },
          {
            id: "archive",
            name: "Archive",
            parent_id: null,
            position: 1,
            job_count: 0,
            folder_count: 0,
            progress_fraction: 0,
          },
        ],
        jobs: [libraryJob("a", "Alpha", "books", 0)],
        trash_count: 0,
      },
    });
  });
  await page.route("**/api/library/move", async (route) => {
    requests.push({
      url: route.request().url(),
      body: route.request().postDataJSON(),
    });
    await route.fulfill({ status: 204 });
  });

  await page.goto("/library/books");
  await page.getByRole("button", { name: "Organize" }).click();
  await page.getByRole("checkbox", { name: "Select Alpha" }).check();
  await page.getByRole("button", { name: "Move…" }).click();
  await page.getByLabel("Destination").selectOption("archive");
  await page.getByRole("button", { name: "Move here" }).click();

  await expect
    .poll(() => requests.length, { timeout: 2_000 })
    .toBeGreaterThan(0);
  expect(requests.at(0)?.body).toEqual({
    items: [{ kind: "job", id: "a" }],
    folder_id: "archive",
  });
});

test("moving a job to the trash asks for confirmation first", async ({
  page,
}) => {
  const deletes: unknown[] = [];
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: {
        folders: [
          {
            id: "books",
            name: "Books",
            parent_id: null,
            position: 0,
            job_count: 1,
            folder_count: 0,
            progress_fraction: 0.5,
          },
        ],
        jobs: [libraryJob("a", "Alpha", "books", 0)],
        trash_count: 0,
      },
    });
  });
  await page.route("**/api/library/delete", async (route) => {
    deletes.push(route.request().postDataJSON());
    await route.fulfill({ status: 204 });
  });

  await page.goto("/library/books");
  const row = page.getByText("Alpha").locator("xpath=ancestor::li[1]");
  await row.getByRole("button", { name: "Row actions" }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();

  // A real modal: named dialog, backdrop above the page, copy naming the item.
  const dialog = page.getByRole("dialog", { name: "Move to trash?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("“Alpha” moves to Trash");
  await expect(page.getByTestId("dialog-backdrop")).toHaveCSS(
    "backdrop-filter",
    /blur/,
  );
  expect(deletes).toHaveLength(0);

  // Cancelling leaves the row and sends nothing.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Alpha")).toBeVisible();
  expect(deletes).toHaveLength(0);

  // Confirming sends the same request the row menu used to send directly.
  await row.getByRole("button", { name: "Row actions" }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();
  await page
    .getByRole("dialog", { name: "Move to trash?" })
    .getByRole("button", { name: "Move to trash" })
    .click();
  await expect
    .poll(() => deletes.length, { timeout: 2_000 })
    .toBeGreaterThan(0);
  expect(deletes.at(0)).toEqual({ items: [{ kind: "job", id: "a" }] });
});

test("the trash entry stays in view in the sidebar inside a folder", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route("**/api/library", async (route) => {
    await route.fulfill({
      json: {
        folders: [
          {
            id: "books",
            name: "Books",
            parent_id: null,
            position: 0,
            job_count: 30,
            folder_count: 0,
            progress_fraction: 0.5,
          },
        ],
        jobs: Array.from({ length: 30 }, (_, index) =>
          libraryJob(`j${index}`, `Job ${index + 1}`, "books", index),
        ),
        trash_count: 2,
      },
    });
  });

  await page.goto("/library/books");

  const trash = page
    .getByRole("navigation", { name: "Navigation" })
    .getByRole("button", { name: /^Trash/ });
  await expect(trash).toBeVisible();
  // Inside the first viewport without scrolling. `mt-auto` used to place it at
  // the bottom of a page-length sidebar, far below the fold.
  const box = await trash.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThan(0);
  expect(box!.y).toBeLessThan(720);
  await expect(trash).toContainText("2");

  await trash.click();
  await expect(page.getByRole("heading", { name: "Trash" })).toBeVisible();
});

test("the trash select-all control selects and purges every entry", async ({
  page,
}) => {
  const purges: unknown[] = [];
  await page.route("**/api/trash", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fulfill({ status: 204 });
      return;
    }
    await route.fulfill({
      json: [
        {
          id: "e1",
          kind: "job",
          name: "Old job",
          parent_id: null,
          job_count: 1,
          created_at: "2024-01-01T00:00:00Z",
        },
        {
          id: "e2",
          kind: "folder",
          name: "Old folder",
          parent_id: null,
          job_count: 3,
          created_at: "2024-01-02T00:00:00Z",
        },
        {
          id: "e3",
          kind: "job",
          name: "Another job",
          parent_id: null,
          job_count: 1,
          created_at: "2024-01-03T00:00:00Z",
        },
      ],
    });
  });
  await page.route("**/api/trash/purge", async (route) => {
    purges.push(route.request().postDataJSON());
    await route.fulfill({ status: 204 });
  });

  await page.goto("/trash");

  // The trash reuses the library frame, with Trash as the current top-level
  // entry and the folder tree still there.
  const tree = page.getByRole("navigation", { name: "Navigation" });
  await expect(tree.getByRole("button", { name: /^Trash/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    tree.getByRole("button", { name: "Library" }),
  ).not.toHaveAttribute("aria-current", "page");

  const selectAll = page.getByRole("checkbox", { name: "Select all" });

  await selectAll.check();
  for (const name of ["Old job", "Old folder", "Another job"]) {
    await expect(
      page.getByRole("checkbox", { name: `Select ${name}` }),
    ).toBeChecked();
  }
  await expect(page.getByText("3 selected")).toBeVisible();

  // A partial selection is a real native indeterminate checkbox.
  await page.getByRole("checkbox", { name: "Select Another job" }).uncheck();
  expect(
    await selectAll.evaluate(
      (element) => (element as HTMLInputElement).indeterminate,
    ),
  ).toBe(true);
  await page.getByRole("checkbox", { name: "Select Another job" }).check();

  await page.getByRole("button", { name: "Delete forever" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete selected items?" });
  await expect(dialog).toContainText("3 items");
  await dialog.getByRole("button", { name: "Delete forever" }).click();

  await expect.poll(() => purges.length, { timeout: 2_000 }).toBeGreaterThan(0);
  expect(purges.at(0)).toEqual({
    entry_ids: ["e1", "e2", "e3"],
    empty: false,
  });
});

// NOTE: chapter hand-off is no longer a route change. The player streams a
// playlist and moves a chapter cursor across it (`web/src/player/playlist.ts`,
// `stream.ts`), which is exercised by the unit tests: a browser without AAC
// cannot drive a playhead across a boundary at all. What stays checkable here is
// the end-of-folder behaviour below.

test("continuous play off stops at the end of the job", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "readflow.reader-settings.v1",
      JSON.stringify({ continuousPlay: false }),
    );
  });
  const first = {
    ...buildJob(2, "playing"),
    status: "completed",
    source_kind: "text",
    source_text: "First book source.",
    plan_version: 1,
    chunks: [buildChunk(0), buildChunk(1, "written", { start_seconds: 4 })],
    failed_reason: null,
    audio_epoch: 0,
    folder_path: [{ id: "books", name: "Books" }],
    next_job_id: "job-2",
    next_job_title: "Second book",
    folder_index: 1,
    folder_count: 2,
    progress: {
      fraction: 0,
      read_status: "in_progress",
      heard_chunks: [],
      remaining_seconds: 8,
      position_seconds: 0,
    },
  };
  await page.route("**/api/jobs/job-1", async (route) => {
    await route.fulfill({ json: first });
  });
  await page.route("**/api/jobs/job-1/manifest", async (route) => {
    await route.fulfill({
      json: {
        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
        init_segment_url: "/api/jobs/job-1/chunks/init",
        chunks: first.chunks,
        audio_epoch: 0,
      },
    });
  });
  await page.route("**/api/jobs/job-1/chunks/**", async (route) => {
    await route.fulfill({ body: "abc" });
  });
  await page.route("**/api/jobs/job-2", async (route) => {
    await route.fulfill({ status: 404, json: { detail: "not found" } });
  });

  await page.goto("/jobs/job-1?play=1");
  await expect(
    page.getByRole("heading", { name: "Playwright job" }),
  ).toBeVisible();

  await page.evaluate(async () => {
    const host = document.querySelector<HTMLElement>(
      '[data-testid="reader-audio-host"]',
    );
    const audio = host?.shadowRoot?.querySelector("audio");
    if (!audio) throw new Error("audio element missing");
    audio.currentTime = 8;
    audio.dispatchEvent(new Event("timeupdate"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    audio.dispatchEvent(new Event("ended"));
  });

  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/jobs\/job-1$/);
  const card = page.getByTestId("end-of-folder");
  await expect(card).toBeVisible();
  // The folder does have a next job; the card must say so instead of claiming
  // this was the last one.
  await expect(card).toContainText("Up next: Second book");
  await expect(card.getByRole("button", { name: "Play next" })).toBeVisible();
});

test("settings pages live in the sidebar and share the reader's controls", async ({
  page,
}) => {
  await page.goto("/settings/playback");

  const nav = page.getByRole("navigation", { name: "Navigation" });
  await expect(nav.getByRole("button", { name: "Settings" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(nav.getByRole("button", { name: "Playback" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // The folder tree belongs to the library routes, not to a settings form.
  await expect(
    nav.getByRole("button", { name: "Library", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Job playback" }),
  ).toBeVisible();
  await expect(page.getByLabel("Continuous play")).toBeVisible();

  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/settings") && request.method() === "PUT") {
      sent.push(request.postDataJSON());
    }
  });
  await page.getByLabel("Continuous play").click();
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  expect(sent[0]).toMatchObject({ continuous_play: false });

  await nav.getByRole("button", { name: "Voices" }).click();
  await expect(page).toHaveURL(/\/settings\/voices$/);
  await expect(nav.getByRole("button", { name: "Voices" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    page.getByRole("heading", { name: "Voices", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Reference audio for Suzy")).toBeVisible();
});
