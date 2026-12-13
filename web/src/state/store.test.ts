import { beforeEach, describe, expect, it } from "vitest";
import type {
  AdminConfig,
  AdminMemoryStats,
  AdminState,
} from "../types/events";
import { useAppStore } from "./store";

function setAdminState(memory: AdminMemoryStats | null) {
  useAppStore.setState({
    adminState: {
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
      scheduler: { queue_depth: 1 },
      telemetry: {
        queue_depth: 1,
        model_state: "warm_idle",
        recent_batches: [],
        recent_events: [],
      },
      memory,
    },
  });
}

const EMPTY_CONFIG: AdminConfig = {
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
};

function makeAdminState(memory: AdminMemoryStats | null): AdminState {
  return {
    config: EMPTY_CONFIG,
    scheduler: { queue_depth: 0 },
    telemetry: null,
    memory,
  };
}

const MEMORY: AdminMemoryStats = {
  device: "cuda",
  vram_total_mb: 24000,
  vram_used_mb: 8000,
  vram_free_mb: 16000,
  ram_total_mb: 32000,
  ram_available_mb: 16000,
  ram_used_mb: 16000,
  ram_process_mb: 2048,
  ram_cgroup_used_mb: null,
  ram_cgroup_limit_mb: null,
};

const DIFFERENT_MEMORY: AdminMemoryStats = {
  device: "cuda",
  vram_total_mb: 24000,
  vram_used_mb: 12000,
  vram_free_mb: 12000,
  ram_total_mb: 32000,
  ram_available_mb: 12000,
  ram_used_mb: 20000,
  ram_process_mb: 2500,
  ram_cgroup_used_mb: null,
  ram_cgroup_limit_mb: null,
};

describe("applyEvent — memory_stats", () => {
  beforeEach(() => {
    useAppStore.setState({
      adminState: null,
      runtimeStatus: null,
      jobs: {},
      voices: [],
      websocketStatus: "connecting",
      lastSocketMessageAt: null,
      lastSocketError: null,
      reconnectAttempt: 0,
      isSocketStale: false,
      lastEvent: null,
    });
  });

  it("updates adminState.memory on memory_stats event", () => {
    setAdminState(null);

    useAppStore.getState().applyEvent({
      type: "memory_stats",
      payload: { memory: MEMORY },
    });

    const state = useAppStore.getState();
    expect(state.adminState?.memory).toEqual(MEMORY);
  });

  it("does nothing when adminState is null (memory_stats event)", () => {
    useAppStore.getState().applyEvent({
      type: "memory_stats",
      payload: { memory: MEMORY },
    });

    expect(useAppStore.getState().adminState).toBeNull();
  });

  it("preserves adminState.memory on telemetry event", () => {
    setAdminState(MEMORY);

    useAppStore.getState().applyEvent({
      type: "telemetry",
      payload: {
        telemetry: {
          queue_depth: 2,
          model_state: "busy",
          recent_batches: [],
          recent_events: [],
        },
      },
    });

    const state = useAppStore.getState();
    expect(state.adminState?.memory).toEqual(MEMORY);
    expect(state.adminState?.telemetry?.model_state).toBe("busy");
  });

  it("preserves adminState.memory on scheduler_state event", () => {
    setAdminState(MEMORY);

    useAppStore.getState().applyEvent({
      type: "scheduler_state",
      payload: { queue_depth: 5 },
    });

    const state = useAppStore.getState();
    expect(state.adminState?.memory).toEqual(MEMORY);
    expect(state.adminState?.scheduler.queue_depth).toBe(5);
  });

  it("stores the active batch from a scheduler_state event", () => {
    setAdminState(MEMORY);

    const activeBatch = {
      chunk_count: 2,
      model_id: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
      language: "English",
      voice_id: "suzy",
      started_at: "1970-01-01T00:02:03Z",
    };

    useAppStore.getState().applyEvent({
      type: "scheduler_state",
      payload: {
        queue_depth: 3,
        active_batch: activeBatch,
      },
    });

    expect(useAppStore.getState().adminState?.scheduler.active_batch).toEqual(
      activeBatch,
    );
  });

  it("tracks residency from a scheduler_state event without admin state", () => {
    useAppStore.setState({ adminState: null, runtimeStatus: null });

    useAppStore.getState().applyEvent({
      type: "scheduler_state",
      payload: {
        queue_depth: 1,
        resident_model_id: "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        resident_voice_id: "howard",
        model_residency_batches: 10,
        voice_residency_batches: 3,
      },
    });

    expect(useAppStore.getState().runtimeStatus).toEqual({
      resident_model_id: "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
      resident_voice_id: "howard",
      model_residency_batches: 10,
      voice_residency_batches: 3,
    });
  });

  it("preserves adminState.memory on admin_config_updated event", () => {
    setAdminState(MEMORY);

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

    const state = useAppStore.getState();
    expect(state.adminState?.memory).toEqual(MEMORY);
    expect(state.adminState?.config.target_buffer_seconds).toBe(90);
  });

  it("preserves adminState.memory on model_state event", () => {
    setAdminState(MEMORY);

    useAppStore.getState().applyEvent({
      type: "model_state",
      payload: { state: "busy" },
    });

    const state = useAppStore.getState();
    expect(state.adminState?.memory).toEqual(MEMORY);
    expect(state.adminState?.telemetry?.model_state).toBe("busy");
  });
});

describe("adminStateEqual", () => {
  it("returns true when both memory states are null", () => {
    const stateA = makeAdminState(null);
    const stateB = makeAdminState(null);

    // setAdminState uses adminStateEqual internally;
    // set to A first, then verify B doesn't trigger an update
    useAppStore.setState({ adminState: stateA });
    useAppStore.getState().setAdminState(stateB);
    expect(useAppStore.getState().adminState).toBe(stateA);
  });

  it("returns false when one has memory and the other is null", () => {
    const stateA = makeAdminState(MEMORY);
    const stateB = makeAdminState(null);

    useAppStore.setState({ adminState: stateA });
    useAppStore.getState().setAdminState(stateB);
    // Should have updated to stateB because memory differs
    expect(useAppStore.getState().adminState?.memory).toBeNull();
  });

  it("returns false when memory values differ", () => {
    const stateA = makeAdminState(MEMORY);
    const stateB = makeAdminState(DIFFERENT_MEMORY);

    useAppStore.setState({ adminState: stateA });
    useAppStore.getState().setAdminState(stateB);
    expect(useAppStore.getState().adminState?.memory).toEqual(DIFFERENT_MEMORY);
  });
});
