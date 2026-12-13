import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAppStore } from "../../state/store";
import type { AdminMemoryStats, AdminState } from "../../types/events";
import { AdminPage } from "./AdminPage";

/** AdminState fixture retaining legacy nullable telemetry fields from the API. */
const GPU_ADMIN_STATE = {
  config: {
    max_prebuffer_seconds: 300,
    render_ahead_seconds: 0,
    up_next_prebuffer_seconds: 120,
    active_listener_timeout_seconds: 60,
    target_buffer_seconds: 60,
    plan_ahead_chunks: 16,
    chunk_max_attempts: 3,
    synthesis_timeout_seconds: 300,
    model_residency_batches: 10,
    voice_residency_batches: 3,
  },
  scheduler: {
    queue_depth: 2,
  },
  telemetry: {
    queue_depth: 2,
    model_state: "warm_idle",
    recent_batches: [
      {
        batch_size: 4,
        duration_seconds: 0.8,
        at: Date.now(),
      },
    ],
    recent_events: [],
  },
  memory: {
    device: "cuda",
    vram_total_mb: 12288,
    vram_used_mb: 10240,
    vram_free_mb: 2048,
    ram_total_mb: 65536,
    ram_available_mb: 31744,
    ram_used_mb: 33792,
    ram_process_mb: 2048,
    ram_cgroup_used_mb: null,
    ram_cgroup_limit_mb: null,
  },
} satisfies AdminState;

function mockFetch({ failConfigSave = false } = {}) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/jobs")) {
      return { ok: true, json: async () => [] };
    }
    if (url.endsWith("/api/voices")) {
      return { ok: true, json: async () => [] };
    }
    if (url.endsWith("/api/admin/state")) {
      return {
        ok: true,
        json: async () => useAppStore.getState().adminState,
      };
    }
    if (url.endsWith("/api/admin/queue")) {
      return {
        ok: true,
        json: async () => ({
          generated_at: "2026-11-15T18:04:11Z",
          queue_depth: 0,
          active_batch: null,
          next_batch: null,
          jobs: [],
        }),
      };
    }
    if (url.endsWith("/api/admin/config")) {
      if (failConfigSave) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ detail: "config write failed" }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          max_prebuffer_seconds: 300,
          render_ahead_seconds: 0,
          up_next_prebuffer_seconds: 120,
          active_listener_timeout_seconds: 60,
          plan_ahead_chunks: 16,
          target_buffer_seconds: 60,
          chunk_max_attempts: 3,
          synthesis_timeout_seconds: 300,
          model_residency_batches: 10,
          voice_residency_batches: 3,
        }),
      };
    }
    return { ok: true, json: async () => ({ status: "warm" }) };
  }) as unknown as typeof fetch;
}

function setStoreWithAdminState(
  adminState: AdminState,
  memory: AdminMemoryStats | null = null,
) {
  useAppStore.setState({
    jobs: {},
    voices: [],
    websocketStatus: "open",
    lastSocketMessageAt: Date.now(),
    lastSocketError: null,
    reconnectAttempt: 0,
    isSocketStale: false,
    lastEvent: null,
    adminState: { ...adminState, memory },
    setJobs: useAppStore.getState().setJobs,
    setVoices: useAppStore.getState().setVoices,
    setAdminState: useAppStore.getState().setAdminState,
    setSocketState: useAppStore.getState().setSocketState,
    applyEvent: useAppStore.getState().applyEvent,
  });
}

test("shows loading state when adminState is null", () => {
  useAppStore.setState({ adminState: null });

  render(<AdminPage />);

  expect(screen.getByText(/loading admin state/i)).toBeInTheDocument();
});

test("describes remote inference without presenting local GPU telemetry", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  expect(screen.getByText("audio.cpp")).toBeInTheDocument();
  expect(screen.getByText(/separate audio\.cpp service/)).toBeInTheDocument();
  expect(
    screen.queryByRole("meter", { name: "GPU VRAM usage" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("meter", { name: "ReadFlow server (RSS)" }),
  ).toHaveAttribute("aria-valuetext", "2 GiB used of 64 GiB");
});

test("renders 'unavailable' when memory is null", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, null);

  render(<AdminPage />);

  expect(screen.getByText("Memory stats unavailable.")).toBeInTheDocument();
});

test("renders admin telemetry and saves config", async () => {
  const user = userEvent.setup();
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  await user.clear(screen.getByLabelText(/Target buffer/i));
  await user.type(screen.getByLabelText(/Target buffer/i), "120");
  await user.click(screen.getByRole("button", { name: /save config/i }));

  // Legacy telemetry remains readable while remote requests are reported.
  expect(screen.getByText(/4 chunks/)).toBeInTheDocument();
  expect(screen.getByText(/0\.8s/)).toBeInTheDocument();
  expect(globalThis.fetch).toHaveBeenCalledWith(
    "/api/admin/config",
    expect.any(Object),
  );
});

test("surfaces a failed config save instead of failing silently", async () => {
  const user = userEvent.setup();
  mockFetch({ failConfigSave: true });
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  await user.clear(screen.getByLabelText(/Target buffer/i));
  await user.type(screen.getByLabelText(/Target buffer/i), "120");
  await user.click(screen.getByRole("button", { name: /save config/i }));

  expect(await screen.findByText(/config write failed/i)).toBeInTheDocument();
});

test("form does not reset when adminState changes via WebSocket", () => {
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  const input = screen.getByLabelText(/Target buffer/i) as HTMLInputElement;
  expect(input.value).toBe("60");

  // Simulate a WebSocket telemetry update (new adminState reference, same config)
  act(() => {
    useAppStore.getState().applyEvent({
      type: "telemetry",
      payload: {
        telemetry: {
          queue_depth: 5,
          model_state: "busy",
          recent_batches: [],
          recent_events: [],
        },
      },
    });
  });

  expect(input.value).toBe("60");
});

test("form initializes from adminState.config once", () => {
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  const input = screen.getByLabelText(/Target buffer/i) as HTMLInputElement;
  expect(input.value).toBe("60");

  // Simulate a WebSocket admin_config_updated event
  act(() => {
    useAppStore.getState().applyEvent({
      type: "admin_config_updated",
      payload: {
        max_prebuffer_seconds: 300,
        render_ahead_seconds: 0,
        up_next_prebuffer_seconds: 120,
        active_listener_timeout_seconds: 60,
        target_buffer_seconds: 90,
        plan_ahead_chunks: 16,
        chunk_max_attempts: 3,
        synthesis_timeout_seconds: 300,
        model_residency_batches: 10,
        voice_residency_batches: 3,
      },
    });
  });

  // The form should not reset to the pushed value because it may contain edits.
  expect(input.value).toBe("60");
});

test("defaults to the Overview tab", () => {
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByRole("tab", { name: "Queue" })).toHaveAttribute(
    "aria-selected",
    "false",
  );
  expect(screen.getByLabelText(/Target buffer/i)).toBeInTheDocument();
});

test("switches to the Queue tab and back to Overview", async () => {
  const user = userEvent.setup();
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  await user.click(screen.getByRole("tab", { name: "Queue" }));

  expect(screen.getByRole("tab", { name: "Queue" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(await screen.findByText(/Nothing queued/i)).toBeInTheDocument();
  expect(screen.getByRole("tabpanel")).toHaveAttribute(
    "id",
    "admin-panel-queue",
  );

  await user.click(screen.getByRole("tab", { name: "Overview" }));

  expect(screen.getByLabelText(/Target buffer/i)).toBeInTheDocument();
  expect(screen.queryByText(/Nothing queued/i)).not.toBeInTheDocument();
});

test("tabs expose tablist semantics and support arrow-key navigation", async () => {
  const user = userEvent.setup();
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  expect(
    screen.getByRole("tablist", { name: /admin sections/i }),
  ).toBeInTheDocument();

  const overviewTab = screen.getByRole("tab", { name: "Overview" });
  overviewTab.focus();
  await user.keyboard("{ArrowRight}");

  expect(screen.getByRole("tab", { name: "Queue" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("edits and saves the plan-ahead window setting", async () => {
  const user = userEvent.setup();
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  const input = screen.getByLabelText(/Plan-ahead window/i) as HTMLInputElement;
  expect(input.value).toBe("16");

  await user.clear(input);
  await user.type(input, "4");
  expect(input.value).toBe("4");

  await user.click(screen.getByRole("button", { name: /Save config/i }));

  await waitFor(() =>
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/admin/config",
      expect.objectContaining({ method: "POST" }),
    ),
  );
});

test("surfaces scheduler liveness and the last error", () => {
  setStoreWithAdminState(
    {
      ...GPU_ADMIN_STATE,
      scheduler: {
        queue_depth: 2,
        running: false,
        last_tick_at: new Date(Date.now() - 30_000).toISOString(),
        last_error: "RuntimeError: boom",
        consecutive_errors: 2,
        warning: "Inference service unavailable; dispatch is paused.",
      },
      model_last_error: "Synthesis timed out after 300s",
    },
    GPU_ADMIN_STATE.memory,
  );

  render(<AdminPage />);

  expect(screen.getByText(/Scheduler stopped/)).toBeInTheDocument();
  expect(screen.getByText(/2 consecutive errors/)).toBeInTheDocument();
  expect(
    screen.getByText(/Last scheduler error: RuntimeError: boom/),
  ).toBeInTheDocument();
  expect(screen.getByText(/Inference service unavailable/)).toBeInTheDocument();
  expect(
    screen.getByText(/Model error: Synthesis timed out after 300s/),
  ).toBeInTheDocument();
});

test("reset provider button calls the reset endpoint", async () => {
  const user = userEvent.setup();
  mockFetch();
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);

  render(<AdminPage />);

  await user.click(screen.getByRole("button", { name: /reset provider/i }));

  await waitFor(() =>
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/admin/model/reset",
      expect.objectContaining({ method: "POST" }),
    ),
  );
});

test("shows whole-system RAM pressure separately from ReadFlow's RSS", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);
  render(<AdminPage />);

  expect(screen.getByText("33 GiB")).toBeInTheDocument();
  expect(screen.getByText("used of 64 GiB (52%)")).toBeInTheDocument();
  expect(
    screen.getByText("Available to the system: 31 GiB"),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("meter", { name: "ReadFlow server (RSS)" }),
  ).toHaveAttribute("aria-valuetext", "2 GiB used of 64 GiB");
  const meter = screen.getByRole("meter", { name: "System RAM usage" });
  expect(meter).toHaveAttribute("aria-valuenow", "33792");
  expect(meter).toHaveAttribute("aria-valuemax", "65536");
  expect(meter.firstElementChild).toHaveStyle({ width: "51.5625%" });
  expect(screen.queryByText(/Container \/ cgroup:/)).not.toBeInTheDocument();
});

test("shows a tighter container budget without substituting it for the host RAM", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, {
    ...GPU_ADMIN_STATE.memory,
    ram_cgroup_used_mb: 2048,
    ram_cgroup_limit_mb: 4096,
  });
  render(<AdminPage />);

  expect(screen.getByText("used of 64 GiB (52%)")).toBeInTheDocument();
  expect(
    screen.getByText(
      "Container / cgroup: 2 GiB used of 4 GiB limit (includes cache)",
    ),
  ).toBeInTheDocument();
  expect(screen.getByText(/separate audio\.cpp service/)).toBeInTheDocument();
});

test("updates system and process readings live without resetting the config form", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);
  render(<AdminPage />);

  act(() =>
    useAppStore.getState().applyEvent({
      type: "memory_stats",
      payload: {
        memory: {
          ...GPU_ADMIN_STATE.memory,
          ram_used_mb: 40960,
          ram_available_mb: 24576,
          ram_process_mb: 3072,
          vram_used_mb: 11264,
          vram_free_mb: 1024,
        },
      },
    }),
  );

  expect(screen.getByText("40 GiB")).toBeInTheDocument();
  expect(
    screen.getByRole("meter", { name: "ReadFlow server (RSS)" }),
  ).toHaveAttribute("aria-valuetext", "3 GiB used of 64 GiB");
  expect(screen.queryByText("11 GiB")).not.toBeInTheDocument();
  expect(screen.getByLabelText(/Target buffer/)).toHaveValue(60);
});

test("clears stale measurements when the monitor reports a failure", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);
  render(<AdminPage />);

  act(() =>
    useAppStore.getState().applyEvent({
      type: "memory_stats",
      payload: { memory: null },
    }),
  );

  expect(screen.getByText("Memory stats unavailable.")).toBeInTheDocument();
  expect(screen.queryByRole("meter")).not.toBeInTheDocument();
});

test("compares ReadFlow and system usage with separately labeled bars on the same scale", () => {
  setStoreWithAdminState(GPU_ADMIN_STATE, GPU_ADMIN_STATE.memory);
  render(<AdminPage />);

  const system = screen.getByRole("meter", { name: "System RAM usage" });
  const process = screen.getByRole("meter", { name: "ReadFlow server (RSS)" });
  expect(process).toHaveAttribute(
    "aria-valuemax",
    system.getAttribute("aria-valuemax"),
  );
  expect(process).toHaveAttribute("aria-valuenow", "2048");
  expect(process.firstElementChild).toHaveStyle({
    width: "3.125%",
    backgroundColor: "var(--amber)",
  });
  expect(system.firstElementChild).toHaveStyle({
    width: "51.5625%",
    backgroundColor: "var(--emerald)",
  });
  expect(screen.getByText("of 64 GiB capacity (3%)")).toBeInTheDocument();

  expect(
    screen.queryByRole("meter", { name: "GPU VRAM usage" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText(/separate audio\.cpp service/)).toBeInTheDocument();
});
