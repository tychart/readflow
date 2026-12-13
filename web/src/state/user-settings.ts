/**
 * Account-level user settings.
 *
 * These are stored on the server (`GET/PUT /api/settings`) because they belong
 * to the account, not to one browser: the same listener gets the same
 * transport and reading preferences everywhere. The module keeps a cached
 * snapshot because `useSyncExternalStore` needs a referentially stable value
 * between notifications, and it is shared by the reader dialog and the
 * settings page so the two surfaces can never disagree.
 *
 * The streaming buffer window deliberately does **not** live here. It depends
 * on the device's memory, so it stays in `state/playback-buffer.ts`.
 */

import { api } from "../lib/api";
import type { UserSettings as ApiUserSettings } from "../types/api";

export type MotionMode = "auto" | "reduced" | "always";
export type ConveyorWindowSize = "auto" | 3 | 4 | 5;

/** Bounds for the remembered playback speed, shared by the control and store. */
export const PLAYBACK_RATE_MIN = 0.1;
export const PLAYBACK_RATE_MAX = 4;
export const SKIP_SECONDS_MIN = 1;
export const SKIP_SECONDS_MAX = 120;

export interface UserSettings {
  modelId: string | null;
  voiceId: string | null;
  /**
   * The voice a new job uses when none is named. Derived by the server, not a
   * stored preference: a deleted default re-resolves on the next load.
   */
  defaultVoiceId: string | null;
  skipBackSeconds: number;
  skipForwardSeconds: number;
  playbackRate: number;
  continuousPlay: boolean;
  motionMode: MotionMode;
  showConveyor: boolean;
  showChunkJumpButtons: boolean;
  smartFollow: boolean;
  conveyorWindowSize: ConveyorWindowSize;
}

/** The subset the reader components consume. */
export type ReaderSettings = Pick<
  UserSettings,
  | "motionMode"
  | "showConveyor"
  | "showChunkJumpButtons"
  | "smartFollow"
  | "conveyorWindowSize"
  | "continuousPlay"
  | "playbackRate"
>;

export interface SkipSteps {
  backSeconds: number;
  forwardSeconds: number;
}

export const DEFAULT_SKIP_STEPS: SkipSteps = {
  backSeconds: 10,
  forwardSeconds: 10,
};

export const DEFAULT_USER_SETTINGS: UserSettings = {
  modelId: null,
  voiceId: null,
  defaultVoiceId: null,
  skipBackSeconds: DEFAULT_SKIP_STEPS.backSeconds,
  skipForwardSeconds: DEFAULT_SKIP_STEPS.forwardSeconds,
  playbackRate: 1,
  continuousPlay: true,
  motionMode: "auto",
  showConveyor: true,
  showChunkJumpButtons: true,
  smartFollow: false,
  conveyorWindowSize: "auto",
};

const MOTION_MODES: readonly MotionMode[] = ["auto", "reduced", "always"];

function clampNumber(value: unknown, min: number, max: number): number | null {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.min(max, Math.max(min, numeric));
}

function clampSkip(value: unknown): number | null {
  const clamped = clampNumber(value, SKIP_SECONDS_MIN, SKIP_SECONDS_MAX);
  return clamped === null ? null : Math.round(clamped);
}

function clampRate(value: unknown): number | null {
  return clampNumber(value, PLAYBACK_RATE_MIN, PLAYBACK_RATE_MAX);
}

/** Coerce a wire value (`"auto" | "3" | "4" | "5"`) into the UI's union. */
function windowFromWire(value: unknown): ConveyorWindowSize | null {
  if (value === "auto") return "auto";
  const numeric = Number(value);
  return numeric === 3 || numeric === 4 || numeric === 5 ? numeric : null;
}

/** Coerce an untrusted object into complete settings, field by field. */
export function sanitizeUserSettings(raw: unknown): UserSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_USER_SETTINGS };
  const value = raw as Partial<Record<keyof UserSettings, unknown>>;
  const windowSize = windowFromWire(value.conveyorWindowSize);
  return {
    modelId:
      typeof value.modelId === "string" || value.modelId === null
        ? (value.modelId ?? null)
        : DEFAULT_USER_SETTINGS.modelId,
    voiceId:
      typeof value.voiceId === "string" || value.voiceId === null
        ? (value.voiceId ?? null)
        : DEFAULT_USER_SETTINGS.voiceId,
    defaultVoiceId:
      typeof value.defaultVoiceId === "string" || value.defaultVoiceId === null
        ? (value.defaultVoiceId ?? null)
        : DEFAULT_USER_SETTINGS.defaultVoiceId,
    skipBackSeconds:
      clampSkip(value.skipBackSeconds) ?? DEFAULT_USER_SETTINGS.skipBackSeconds,
    skipForwardSeconds:
      clampSkip(value.skipForwardSeconds) ??
      DEFAULT_USER_SETTINGS.skipForwardSeconds,
    playbackRate:
      clampRate(value.playbackRate) ?? DEFAULT_USER_SETTINGS.playbackRate,
    continuousPlay:
      typeof value.continuousPlay === "boolean"
        ? value.continuousPlay
        : DEFAULT_USER_SETTINGS.continuousPlay,
    motionMode: MOTION_MODES.includes(value.motionMode as MotionMode)
      ? (value.motionMode as MotionMode)
      : DEFAULT_USER_SETTINGS.motionMode,
    showConveyor:
      typeof value.showConveyor === "boolean"
        ? value.showConveyor
        : DEFAULT_USER_SETTINGS.showConveyor,
    showChunkJumpButtons:
      typeof value.showChunkJumpButtons === "boolean"
        ? value.showChunkJumpButtons
        : DEFAULT_USER_SETTINGS.showChunkJumpButtons,
    smartFollow:
      typeof value.smartFollow === "boolean"
        ? value.smartFollow
        : DEFAULT_USER_SETTINGS.smartFollow,
    conveyorWindowSize: windowSize ?? DEFAULT_USER_SETTINGS.conveyorWindowSize,
  };
}

/** Map the API's snake_case payload into the UI's shape. */
export function fromApiSettings(payload: ApiUserSettings): UserSettings {
  return sanitizeUserSettings({
    modelId: payload.model_id,
    voiceId: payload.voice_id,
    defaultVoiceId: payload.default_voice_id,
    skipBackSeconds: payload.skip_back_seconds,
    skipForwardSeconds: payload.skip_forward_seconds,
    playbackRate: payload.playback_rate,
    continuousPlay: payload.continuous_play,
    motionMode: payload.motion_mode,
    showConveyor: payload.show_conveyor,
    showChunkJumpButtons: payload.show_chunk_jump_buttons,
    smartFollow: payload.smart_follow,
    conveyorWindowSize: windowFromWire(payload.conveyor_window_size),
  });
}

/** Map a frontend patch onto the API's partial payload. */
export function toApiPatch(
  patch: Partial<UserSettings>,
): Partial<ApiUserSettings> {
  const payload: Partial<ApiUserSettings> = {};
  if ("modelId" in patch) payload.model_id = patch.modelId ?? null;
  if ("voiceId" in patch) payload.voice_id = patch.voiceId ?? null;
  if (patch.skipBackSeconds !== undefined) {
    payload.skip_back_seconds = patch.skipBackSeconds;
  }
  if (patch.skipForwardSeconds !== undefined) {
    payload.skip_forward_seconds = patch.skipForwardSeconds;
  }
  if (patch.playbackRate !== undefined) {
    payload.playback_rate = patch.playbackRate;
  }
  if (patch.continuousPlay !== undefined) {
    payload.continuous_play = patch.continuousPlay;
  }
  if (patch.motionMode !== undefined) payload.motion_mode = patch.motionMode;
  if (patch.showConveyor !== undefined) {
    payload.show_conveyor = patch.showConveyor;
  }
  if (patch.showChunkJumpButtons !== undefined) {
    payload.show_chunk_jump_buttons = patch.showChunkJumpButtons;
  }
  if (patch.smartFollow !== undefined) payload.smart_follow = patch.smartFollow;
  if (patch.conveyorWindowSize !== undefined) {
    payload.conveyor_window_size = String(patch.conveyorWindowSize) as
      | "auto"
      | "3"
      | "4"
      | "5";
  }
  return payload;
}

let cached: UserSettings = { ...DEFAULT_USER_SETTINGS };
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function getUserSettings(): UserSettings {
  return cached;
}

export function subscribeUserSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The reader-facing subset (a fresh object on each call). */
export function getReaderSettings(): ReaderSettings {
  const {
    motionMode,
    showConveyor,
    showChunkJumpButtons,
    smartFollow,
    conveyorWindowSize,
    continuousPlay,
    playbackRate,
  } = cached;
  return {
    motionMode,
    showConveyor,
    showChunkJumpButtons,
    smartFollow,
    conveyorWindowSize,
    continuousPlay,
    playbackRate,
  };
}

export function getSkipSteps(): SkipSteps {
  return {
    backSeconds: cached.skipBackSeconds,
    forwardSeconds: cached.skipForwardSeconds,
  };
}

/**
 * Merge a patch locally (clamped) and notify. Low-level: components call
 * `saveUserSettings`, which does this and then persists.
 */
export function setUserSettings(patch: Partial<UserSettings>): void {
  cached = sanitizeUserSettings({ ...cached, ...patch });
  notify();
}

/** Replace the snapshot from a server payload. */
export function applyServerSettings(payload: ApiUserSettings): void {
  cached = fromApiSettings(payload);
  notify();
}

/**
 * Persist a patch on the account.
 *
 * The local value changes immediately (controls must respond at once), then
 * the server's answer replaces it. A failed write leaves the local value in
 * place — it is only a preference, and the next successful save wins.
 */
export async function saveUserSettings(
  patch: Partial<UserSettings>,
): Promise<void> {
  setUserSettings(patch);
  try {
    applyServerSettings(await api.updateSettings(toApiPatch(patch)));
  } catch {
    // Offline or signed out: the local value stands until the next load.
  }
}

/** Load the account's settings once per signed-in session. */
export async function hydrateUserSettings(): Promise<void> {
  try {
    applyServerSettings(await api.getSettings());
  } catch {
    // Keep the defaults; the app still works.
  }
}

/** Back to the defaults without touching the account (sign-out, tests). */
export function resetUserSettings(): void {
  cached = { ...DEFAULT_USER_SETTINGS };
  notify();
}

/**
 * Reset the playback/reading settings (the reset button).
 *
 * The remembered create-job model/voice are deliberately kept: this button sits
 * on the playback panel and resets that panel, not the account's remembered
 * choices.
 */
export async function resetUserSettingsOnServer(): Promise<void> {
  const reset: Partial<UserSettings> = {
    skipBackSeconds: DEFAULT_USER_SETTINGS.skipBackSeconds,
    skipForwardSeconds: DEFAULT_USER_SETTINGS.skipForwardSeconds,
    playbackRate: DEFAULT_USER_SETTINGS.playbackRate,
    continuousPlay: DEFAULT_USER_SETTINGS.continuousPlay,
    motionMode: DEFAULT_USER_SETTINGS.motionMode,
    showConveyor: DEFAULT_USER_SETTINGS.showConveyor,
    showChunkJumpButtons: DEFAULT_USER_SETTINGS.showChunkJumpButtons,
    smartFollow: DEFAULT_USER_SETTINGS.smartFollow,
    conveyorWindowSize: DEFAULT_USER_SETTINGS.conveyorWindowSize,
  };
  setUserSettings(reset);
  try {
    applyServerSettings(await api.updateSettings(toApiPatch(reset)));
  } catch {
    // Offline: the local defaults stand.
  }
}

/** Combine the motion setting with the OS preference (one decision point). */
export function resolveAnimatedMotion(
  mode: MotionMode,
  prefersReducedMotion: boolean,
): "animated" | "reduced" {
  if (mode === "reduced") return "reduced";
  if (mode === "always") return "animated";
  return prefersReducedMotion ? "reduced" : "animated";
}
