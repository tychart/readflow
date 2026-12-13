import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { AdminUsersTab } from "../../app/auth/AdminUsersTab";
import { useAppBootstrap } from "../../hooks/useAppBootstrap";
import { api } from "../../lib/api";
import { useAppStore } from "../../state/store";
import type { AdminConfig } from "../../types/api";
import { QueueInspector } from "./QueueInspector";

/* ── Styles ───────────────────────────────────────────────── */

function inputClass() {
  return "w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--ink-primary)] transition focus:outline-none focus:border-[var(--amber)] focus:ring-1 focus:ring-[var(--amber)]";
}

function labelClass() {
  return "block text-xs font-medium uppercase tracking-wider text-[var(--ink-secondary)]";
}

/* ── Types ────────────────────────────────────────────────── */

type ModelAction = "idle" | "reset";

const MODEL_STATE_LABELS: Record<string, string> = {
  unloaded: "Not requested",
  loading: "Preparing…",
  warm_idle: "Idle",
  busy: "Busy",
  error: "Error — dispatch paused",
};

const MODEL_STATE_COLORS: Record<string, { dot: string; pulse?: boolean }> = {
  unloaded: { dot: "bg-[var(--ink-secondary)]" },
  loading: { dot: "bg-amber-400", pulse: true },
  warm_idle: { dot: "bg-emerald-400" },
  busy: { dot: "bg-blue-400" },
  error: { dot: "bg-rose-500" },
};

/** Human-readable age of the scheduler's last tick (an ISO instant). */
function formatTickAge(iso: string | null | undefined): string {
  if (!iso) return "never";
  const seconds = Math.max(
    0,
    Math.round((Date.now() - Date.parse(iso)) / 1000),
  );
  if (seconds < 2) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.round(seconds / 60)}m ago`;
}

/** API sizes are binary MiB, never decimal MB. */
function formatMemory(mib: number | null): string {
  if (mib == null) return "—";
  return mib >= 1024
    ? `${(mib / 1024).toLocaleString(undefined, { maximumFractionDigits: 2 })} GiB`
    : `${mib.toLocaleString()} MiB`;
}

function MemoryUsage({
  label,
  used,
  total,
  color,
  highlight = false,
}: {
  label: string;
  used: number | null;
  total: number | null;
  color: string;
  highlight?: boolean;
}) {
  const available = used != null && total != null && total > 0;
  const percent = available
    ? Math.min(100, Math.max(0, (used / total) * 100))
    : 0;
  return (
    <div
      className={`rounded-lg border p-3 ${highlight ? "mt-1 border-[var(--amber)]/25 bg-[var(--amber)]/5" : "border-transparent"}`}
    >
      {highlight ? (
        <>
          <div className="text-[10px] font-semibold text-[var(--amber)]">
            {label}
          </div>
          <div className="mt-1 whitespace-nowrap text-2xl font-bold text-[var(--amber)]">
            {formatMemory(used)}
          </div>
        </>
      ) : (
        <>
          <div className="text-[10px] text-[var(--ink-secondary)]">{label}</div>
          <div className="mt-1 text-2xl font-bold text-[var(--ink-primary)]">
            {formatMemory(used)}
          </div>
        </>
      )}
      {available && (
        <>
          <div className="text-[10px] text-[var(--ink-secondary)]">
            {highlight ? "of" : "used of"} {formatMemory(total)}
            {highlight ? " capacity" : ""} ({Math.round(percent)}%)
          </div>
          {/* A gauge, so `role="meter"`; native <meter> cannot render this
              two-tone capacity bar consistently across engines. */}
          {/* biome-ignore lint/a11y/useSemanticElements: styled two-tone gauge; see comment above. */}
          <div
            role="meter"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={Math.min(total, Math.max(0, used))}
            aria-valuetext={`${formatMemory(used)} used of ${formatMemory(total)}`}
            className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--line)]"
          >
            <div
              className="h-full rounded-full transition-[width]"
              style={{ width: `${percent}%`, backgroundColor: color }}
            />
          </div>
        </>
      )}
    </div>
  );
}

/* ── Stat Card ────────────────────────────────────────────── */

function StatCard({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-4">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
        {label}
      </div>
      {children}
    </div>
  );
}

/* ── Component ────────────────────────────────────────────── */

function AdminOverview() {
  const adminState = useAppStore((state) => state.adminState);
  const setAdminState = useAppStore((state) => state.setAdminState);
  const [formState, setFormState] = useState<AdminConfig | null>(null);
  const hasInitialized = useRef(false);
  const [modelActionPending, setModelActionPending] =
    useState<ModelAction>("idle");
  const [feedbackMessage, setFeedbackMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function showFeedback(type: "success" | "error", text: string) {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setFeedbackMessage({ type, text });
    feedbackTimerRef.current = setTimeout(() => {
      setFeedbackMessage(null);
      feedbackTimerRef.current = null;
    }, 5000);
  }

  // The banner auto-dismisses; a pending timer must not outlive the view.
  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  async function handleResetModel() {
    setModelActionPending("reset");
    setFeedbackMessage(null);
    try {
      await api.resetModel();
      showFeedback(
        "success",
        "Provider reset — scheduling will resume on the next tick",
      );
    } catch (error) {
      showFeedback(
        "error",
        error instanceof Error ? error.message : "Failed to reset provider",
      );
    } finally {
      setModelActionPending("idle");
    }
  }

  useEffect(() => {
    if (adminState?.config && !hasInitialized.current) {
      hasInitialized.current = true;
      setFormState(adminState.config);
    }
  }, [adminState]);

  if (!adminState || !formState) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="flex items-center gap-3 text-sm text-[var(--ink-secondary)]">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--amber)] border-t-transparent" />
          Loading admin state…
        </div>
      </div>
    );
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const nextConfig = await api.updateAdminConfig(formState);
      setFormState(nextConfig);
      setAdminState({ ...adminState, config: nextConfig });
    } catch (error) {
      showFeedback(
        "error",
        error instanceof Error ? error.message : "Failed to save config",
      );
    }
  };

  const hasUnsavedChanges =
    formState.max_prebuffer_seconds !==
      adminState.config.max_prebuffer_seconds ||
    formState.target_buffer_seconds !==
      adminState.config.target_buffer_seconds ||
    formState.up_next_prebuffer_seconds !==
      adminState.config.up_next_prebuffer_seconds ||
    formState.render_ahead_seconds !== adminState.config.render_ahead_seconds ||
    formState.active_listener_timeout_seconds !==
      adminState.config.active_listener_timeout_seconds ||
    formState.plan_ahead_chunks !== adminState.config.plan_ahead_chunks ||
    formState.chunk_max_attempts !== adminState.config.chunk_max_attempts ||
    formState.synthesis_timeout_seconds !==
      adminState.config.synthesis_timeout_seconds ||
    formState.model_residency_batches !==
      adminState.config.model_residency_batches ||
    formState.voice_residency_batches !==
      adminState.config.voice_residency_batches;

  const recentBatch = adminState.telemetry?.recent_batches[0];

  // `minmax(0, …)` keeps a long unbreakable value (a job title, a model id) from
  // setting the track's automatic minimum to its min-content width and widening
  // the page — the same trap the jobs page hit.
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
      {/* ── Config Form ──────────────────────────────────── */}
      <form
        className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-5"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div className="mb-5">
          <p className="text-xs uppercase tracking-[0.2em] text-[var(--ink-secondary)]">
            Admin
          </p>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-bold text-[var(--ink-primary)]">
              Queue and inference control
            </h1>
            {hasUnsavedChanges && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--amber)]/20 bg-[var(--amber)]/10 px-2.5 py-1 text-[10px] font-semibold text-[var(--amber)]">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400" />
                Unsaved
              </span>
            )}
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <label className={labelClass()}>
            Target buffer (seconds)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="0"
              value={formState.target_buffer_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  target_buffer_seconds: Number(e.target.value),
                })
              }
            />
          </label>

          <label className={labelClass()}>
            Comfortable buffer (seconds)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="0"
              value={formState.max_prebuffer_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  max_prebuffer_seconds: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              Priority threshold: above this an active listener shares the
              lowest band with background work. It never stops rendering.
            </span>
          </label>

          <label className={labelClass()}>
            Up-next prebuffer (seconds, 0 = off)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="0"
              value={formState.up_next_prebuffer_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  up_next_prebuffer_seconds: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              While a folder plays, the next job in it is warmed to this many
              seconds of audio so advancing is a short gap, not a stall.
            </span>
          </label>

          <label className={labelClass()}>
            Render-ahead cap (seconds, 0 = render everything)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="0"
              value={formState.render_ahead_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  render_ahead_seconds: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              0 (default) renders every job to the end; only pausing stops it. A
              positive value stops planning new chunks once a job has this much
              audio buffered (chunks already planned still finish).
            </span>
          </label>

          <label className={labelClass()}>
            Listener timeout (seconds)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="0"
              value={formState.active_listener_timeout_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  active_listener_timeout_seconds: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              How long a job stays "actively listened" without a playback
              report. The reader syncs every ~3s while playing.
            </span>
          </label>

          <label className={labelClass()}>
            Plan-ahead window (chunks)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="1"
              value={formState.plan_ahead_chunks}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  plan_ahead_chunks: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              Chunks kept ready per job so the scheduler can continue without
              repeatedly revisiting the planner.
            </span>
          </label>

          <label className={labelClass()}>
            Chunk max attempts
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="1"
              value={formState.chunk_max_attempts}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  chunk_max_attempts: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              Failed attempts before a chunk is skipped. The rest of the job
              keeps rendering.
            </span>
          </label>

          <label className={labelClass()}>
            Synthesis timeout (seconds)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="1"
              value={formState.synthesis_timeout_seconds}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  synthesis_timeout_seconds: Number(e.target.value),
                })
              }
            />
          </label>

          <label className={labelClass()}>
            Model affinity (requests)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="1"
              value={formState.model_residency_batches}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  model_residency_batches: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              Completed requests before another waiting model package gets a
              turn. Urgent listener work can still preempt at a request
              boundary.
            </span>
          </label>

          <label className={labelClass()}>
            Voice affinity (requests)
            <input
              className={`${inputClass()} mt-1.5`}
              type="number"
              min="1"
              value={formState.voice_residency_batches}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  voice_residency_batches: Number(e.target.value),
                })
              }
            />
            <span className="mt-1 block text-[10px] text-[var(--ink-secondary)]">
              Completed requests before another waiting voice gets a turn.
            </span>
          </label>
        </div>

        {/* Action buttons */}
        <div className="mt-5 flex flex-wrap gap-3">
          <button
            className={`rounded-lg px-5 py-2.5 text-sm font-semibold transition ${
              hasUnsavedChanges
                ? "bg-[var(--amber)] text-white ring-2 ring-[var(--amber)] ring-offset-2 ring-offset-[var(--surface)]"
                : "bg-[var(--amber)] text-white hover:brightness-110"
            }`}
            type="submit"
          >
            Save config
          </button>

          <button
            className="inline-flex items-center gap-2 rounded-lg border border-[var(--rose)]/40 bg-[var(--surface)] px-4 py-2.5 text-sm font-semibold text-[var(--rose)] transition hover:bg-[var(--rose)]/10 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={modelActionPending !== "idle"}
            onClick={() => void handleResetModel()}
            title="Recover from an errored inference connection"
            type="button"
          >
            {modelActionPending === "reset" && (
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--rose)] border-t-transparent" />
            )}
            {modelActionPending === "reset" ? "Resetting…" : "Reset provider"}
          </button>
        </div>

        {/* Feedback */}
        {feedbackMessage && (
          <div
            className={`mt-4 rounded-lg border px-4 py-3 text-xs font-medium ${
              feedbackMessage.type === "success"
                ? "border-[var(--emerald)]/20 bg-[var(--emerald)]/10 text-[var(--emerald)]"
                : "border-[var(--rose)]/20 bg-[var(--rose)]/10 text-[var(--rose)]"
            }`}
            role="alert"
            aria-live="polite"
          >
            <div className="flex items-center gap-2">
              {feedbackMessage.type === "success" ? (
                <svg
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z"
                    clipRule="evenodd"
                  />
                </svg>
              ) : (
                <svg
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.28 7.22a.75.75 0 00-1.06 1.06L8.94 10l-1.72 1.72a.75.75 0 101.06 1.06L10 11.06l1.72 1.72a.75.75 0 101.06-1.06L11.06 10l1.72-1.72a.75.75 0 00-1.06-1.06L10 8.94 8.28 7.22z"
                    clipRule="evenodd"
                  />
                </svg>
              )}
              <span>{feedbackMessage.text}</span>
            </div>
          </div>
        )}
      </form>

      {/* ── Dashboard ────────────────────────────────────── */}
      <div className="space-y-4">
        {/* Scheduler */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-5">
          <h2 className="mb-3 text-sm font-semibold text-[var(--ink-primary)]">
            Live scheduler
          </h2>
          <div className="grid gap-3 md:grid-cols-2">
            <StatCard label="Queue depth">
              <div className="mt-1 text-2xl font-bold text-[var(--ink-primary)]">
                {adminState.scheduler.queue_depth}
              </div>
            </StatCard>
            <StatCard label="Model state">
              <div className="mt-2">
                {(() => {
                  const raw = adminState.telemetry?.model_state ?? "";
                  const label = MODEL_STATE_LABELS[raw] ?? (raw || "Unknown");
                  const colors = MODEL_STATE_COLORS[raw] ?? {
                    dot: "bg-[var(--ink-secondary)]",
                  };
                  return (
                    <span className="inline-flex items-center gap-2 rounded-md border border-[var(--line)] bg-[var(--surface-raised)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)]">
                      <span
                        className={`inline-block h-2 w-2 rounded-full ${colors.dot} ${colors.pulse ? "animate-pulse" : ""}`}
                      />
                      {label}
                    </span>
                  );
                })()}
              </div>
            </StatCard>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-[var(--ink-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  adminState.scheduler.running
                    ? "bg-emerald-400"
                    : "bg-rose-500"
                }`}
              />
              Scheduler {adminState.scheduler.running ? "running" : "stopped"}
            </span>
            <span>
              Last tick {formatTickAge(adminState.scheduler.last_tick_at)}
            </span>
            {(adminState.scheduler.consecutive_errors ?? 0) > 0 && (
              <span className="text-[var(--rose)]">
                {adminState.scheduler.consecutive_errors} consecutive error
                {adminState.scheduler.consecutive_errors === 1 ? "" : "s"}
              </span>
            )}
          </div>
          {adminState.scheduler.last_error && (
            <div
              className="mt-2 rounded-md border border-[var(--rose)]/20 bg-[var(--rose)]/10 px-3 py-2 text-[10px] text-[var(--rose)]"
              role="status"
            >
              Last scheduler error: {adminState.scheduler.last_error}
            </div>
          )}
          {adminState.scheduler.warning && (
            <div
              className="mt-2 rounded-md border border-[var(--amber)]/30 bg-[var(--amber)]/10 px-3 py-2 text-[10px] text-[var(--amber)]"
              role="status"
            >
              {adminState.scheduler.warning}
            </div>
          )}
          {adminState.model_last_error && (
            <div
              className="mt-2 rounded-md border border-[var(--rose)]/20 bg-[var(--rose)]/10 px-3 py-2 text-[10px] text-[var(--rose)]"
              role="status"
            >
              Model error: {adminState.model_last_error}
            </div>
          )}
        </div>

        {/* System resources */}
        <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-5">
          <h2 className="mb-3 text-sm font-semibold text-[var(--ink-primary)]">
            System resources
          </h2>
          <p className="mb-3 text-[10px] text-[var(--ink-secondary)]">
            These measurements cover the ReadFlow API host. Inference runs in
            the separate audio.cpp service, so its GPU and process memory are
            intentionally not presented as ReadFlow telemetry.
          </p>
          {adminState.memory ? (
            <>
              <div className="grid gap-3 md:grid-cols-2">
                <StatCard label="Inference service">
                  <div className="mt-1 text-2xl font-bold text-[var(--ink-primary)]">
                    audio.cpp
                  </div>
                  <div className="mt-0.5 text-[10px] text-[var(--ink-secondary)]">
                    Remote HTTP inference · device and idle unloading are owned
                    by the audio.cpp deployment.
                  </div>
                </StatCard>
              </div>

              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <StatCard label="System RAM">
                  <MemoryUsage
                    label="System RAM usage"
                    used={adminState.memory.ram_used_mb}
                    total={adminState.memory.ram_total_mb}
                    color="var(--emerald)"
                  />
                  <MemoryUsage
                    label="ReadFlow server (RSS)"
                    used={adminState.memory.ram_process_mb}
                    total={adminState.memory.ram_total_mb}
                    color="var(--amber)"
                    highlight
                  />
                  <div className="mt-2 space-y-1 text-[10px] text-[var(--ink-secondary)]">
                    <div>
                      Available to the system:{" "}
                      {formatMemory(adminState.memory.ram_available_mb)}
                    </div>
                    <div>
                      System usage includes other processes and excludes
                      reclaimable cache. RSS is the API server process only.
                    </div>
                    {adminState.memory.ram_cgroup_limit_mb != null && (
                      <div className="mt-2 border-t border-[var(--line)] pt-2">
                        Container / cgroup:{" "}
                        {formatMemory(adminState.memory.ram_cgroup_used_mb)}{" "}
                        used of{" "}
                        {formatMemory(adminState.memory.ram_cgroup_limit_mb)}{" "}
                        limit (includes cache)
                      </div>
                    )}
                  </div>
                </StatCard>

                <StatCard label="Last inference">
                  {recentBatch ? (
                    <div className="mt-1 space-y-1">
                      <div className="text-xs text-[var(--ink-primary)]">
                        {recentBatch.batch_size} chunk
                        {recentBatch.batch_size !== 1 ? "s" : ""} ·{" "}
                        {recentBatch.duration_seconds.toFixed(1)}s
                      </div>
                    </div>
                  ) : (
                    <div className="mt-1 text-xs text-[var(--ink-secondary)]">
                      No completed requests yet
                    </div>
                  )}
                </StatCard>
              </div>
            </>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--line)] px-4 py-8 text-center text-sm text-[var(--ink-secondary)]">
              Memory stats unavailable.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ── Tabs ─────────────────────────────────────────────────── */

type AdminTab = "overview" | "queue" | "users";

const ADMIN_TABS: Array<{ id: AdminTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "queue", label: "Queue" },
  { id: "users", label: "Users" },
];

function AdminTabs({
  active,
  onChange,
}: {
  active: AdminTab;
  onChange: (tab: AdminTab) => void;
}) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const index = ADMIN_TABS.findIndex((tab) => tab.id === active);
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next =
      ADMIN_TABS[(index + delta + ADMIN_TABS.length) % ADMIN_TABS.length];
    onChange(next.id);
  };

  return (
    <div
      aria-label="Admin sections"
      className="mb-6 flex items-center gap-1 border-b border-[var(--line)]"
      role="tablist"
    >
      {ADMIN_TABS.map((tab) => {
        const isActive = tab.id === active;
        return (
          <button
            aria-controls={`admin-panel-${tab.id}`}
            aria-selected={isActive}
            className={`-mb-px rounded-t-lg border-b-2 px-4 py-2 text-sm font-medium transition ${
              isActive
                ? "border-[var(--amber)] text-[var(--amber)]"
                : "border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            }`}
            id={`admin-tab-${tab.id}`}
            key={tab.id}
            onClick={() => onChange(tab.id)}
            onKeyDown={handleKeyDown}
            role="tab"
            tabIndex={isActive ? 0 : -1}
            type="button"
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────── */

export function AdminPage() {
  useAppBootstrap(true);
  const [activeTab, setActiveTab] = useState<AdminTab>("overview");

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 md:px-6 md:py-8">
      <AdminTabs active={activeTab} onChange={setActiveTab} />
      {activeTab === "overview" ? (
        <div
          aria-labelledby="admin-tab-overview"
          id="admin-panel-overview"
          role="tabpanel"
        >
          <AdminOverview />
        </div>
      ) : null}
      {activeTab === "queue" ? (
        <div
          aria-labelledby="admin-tab-queue"
          id="admin-panel-queue"
          role="tabpanel"
        >
          <QueueInspector />
        </div>
      ) : null}
      {activeTab === "users" ? (
        <div
          aria-labelledby="admin-tab-users"
          id="admin-panel-users"
          role="tabpanel"
        >
          <AdminUsersTab />
        </div>
      ) : null}
    </div>
  );
}
