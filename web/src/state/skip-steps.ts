import { api } from "../lib/api";

/**
 * How far the skip controls move, per **account**.
 *
 * These live in the user's preferences (`PUT /api/preferences`), not in device
 * settings: the same listener expects the same transport in every browser, and
 * the server clamps and stores the value. This module is the in-memory mirror
 * the transport controls read synchronously, hydrated once per session.
 */
export interface SkipSteps {
  backSeconds: number;
  forwardSeconds: number;
}

export const SKIP_SECONDS_MIN = 1;
export const SKIP_SECONDS_MAX = 120;

export const DEFAULT_SKIP_STEPS: SkipSteps = {
  backSeconds: 10,
  forwardSeconds: 10,
};

function clampSeconds(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.round(
    Math.min(SKIP_SECONDS_MAX, Math.max(SKIP_SECONDS_MIN, numeric)),
  );
}

let cached: SkipSteps = { ...DEFAULT_SKIP_STEPS };
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function getSkipSteps(): SkipSteps {
  return cached;
}

export function subscribeSkipSteps(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Take a preferences payload from the server into the local mirror. */
export function applyServerSkipSteps(preferences: {
  skip_back_seconds?: number;
  skip_forward_seconds?: number;
}): void {
  cached = {
    backSeconds: clampSeconds(
      preferences.skip_back_seconds,
      DEFAULT_SKIP_STEPS.backSeconds,
    ),
    forwardSeconds: clampSeconds(
      preferences.skip_forward_seconds,
      DEFAULT_SKIP_STEPS.forwardSeconds,
    ),
  };
  notify();
}

/**
 * Change one or both steps: applied locally at once (the controls must respond
 * immediately) and stored on the account. A failed write leaves the local value
 * — it is only a preference, and the next successful save wins.
 */
export async function saveSkipSteps(patch: Partial<SkipSteps>): Promise<void> {
  cached = {
    backSeconds: clampSeconds(
      patch.backSeconds ?? cached.backSeconds,
      cached.backSeconds,
    ),
    forwardSeconds: clampSeconds(
      patch.forwardSeconds ?? cached.forwardSeconds,
      cached.forwardSeconds,
    ),
  };
  notify();
  try {
    const saved = await api.updatePreferences({
      skip_back_seconds: cached.backSeconds,
      skip_forward_seconds: cached.forwardSeconds,
    });
    applyServerSkipSteps(saved);
  } catch {
    // Offline or signed out: the local value stands until the next load.
  }
}

/** Load the account's steps once per session (the app shell calls this). */
export async function hydrateSkipSteps(): Promise<void> {
  try {
    applyServerSkipSteps(await api.getPreferences());
  } catch {
    // Keep the defaults; the transport still works.
  }
}

/** Test hook: back to the defaults. */
export function resetSkipSteps(): void {
  cached = { ...DEFAULT_SKIP_STEPS };
  notify();
}
