/**
 * How much audio the player keeps in memory, in **chunks around the playhead**.
 *
 * This is the one place that decides the streaming window, and it is
 * device-local (never server state, never synced): the right numbers depend on
 * the device's memory and network, not on the account. Both bounds are counted
 * in chunks from the playhead, which is the unit the stream is actually built
 * in — a listener thinks "keep a few chapters of audio queued", not "keep 240
 * seconds of MSE buffer".
 *
 * - `aheadChunks`: how many chunks past the playhead stay fetched and appended.
 *   It is also what makes the player continue into the next chapter *before*
 *   the current one runs out (`player/stream.ts`), so it doubles as the
 *   chapter-hand-off preload.
 * - `behindChunks`: how many already-played chunks stay in memory, so a skip
 *   back (or a short re-listen) never touches the network.
 */
export interface PlaybackBufferSettings {
  aheadChunks: number;
  behindChunks: number;
}

export const PLAYBACK_BUFFER_LIMITS = {
  aheadChunks: { min: 2, max: 200 },
  behindChunks: { min: 0, max: 100 },
} as const;

export const DEFAULT_PLAYBACK_BUFFER: PlaybackBufferSettings = {
  // ~4 minutes at the 12s chunk the planner targets.
  aheadChunks: 20,
  // ~2 minutes behind, enough for the ±10s buttons and a missed sentence.
  behindChunks: 10,
};

const STORAGE_KEY = "readflow.playback-buffer.v1";

function clampChunks(value: unknown, limit: { min: number; max: number }) {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.min(limit.max, Math.max(limit.min, Math.round(numeric)));
}

/**
 * Validate field by field, so one corrupt or outdated value cannot reset the
 * others (and unreadable storage falls back to defaults).
 */
export function sanitizePlaybackBuffer(value: unknown): PlaybackBufferSettings {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_PLAYBACK_BUFFER };
  }
  const record = value as Record<string, unknown>;
  return {
    aheadChunks:
      clampChunks(record.aheadChunks, PLAYBACK_BUFFER_LIMITS.aheadChunks) ??
      DEFAULT_PLAYBACK_BUFFER.aheadChunks,
    behindChunks:
      clampChunks(record.behindChunks, PLAYBACK_BUFFER_LIMITS.behindChunks) ??
      DEFAULT_PLAYBACK_BUFFER.behindChunks,
  };
}

/* ── Store ────────────────────────────────────────────────── */

let cached: PlaybackBufferSettings | null = null;
const listeners = new Set<() => void>();

function loadFromStorage(): PlaybackBufferSettings {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_PLAYBACK_BUFFER };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PLAYBACK_BUFFER };
    return sanitizePlaybackBuffer(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PLAYBACK_BUFFER };
  }
}

function persist(settings: PlaybackBufferSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Quota/private-mode failures must not break playback.
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Current settings (stable reference until they change). */
export function getPlaybackBuffer(): PlaybackBufferSettings {
  if (!cached) cached = loadFromStorage();
  return cached;
}

export function subscribePlaybackBuffer(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPlaybackBuffer(
  patch: Partial<PlaybackBufferSettings>,
): void {
  cached = sanitizePlaybackBuffer({ ...getPlaybackBuffer(), ...patch });
  persist(cached);
  notify();
}

export function resetPlaybackBuffer(): void {
  cached = { ...DEFAULT_PLAYBACK_BUFFER };
  persist(cached);
  notify();
}

/** Drop the in-memory cache so the next read reloads from storage (tests). */
export function invalidatePlaybackBufferCache(): void {
  cached = null;
}
