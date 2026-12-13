import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../lib/api";
import type { UserSettings as ApiUserSettings } from "../types/api";
import {
  DEFAULT_USER_SETTINGS,
  fromApiSettings,
  getReaderSettings,
  getUserSettings,
  hydrateUserSettings,
  resetUserSettings,
  resolveAnimatedMotion,
  sanitizeUserSettings,
  saveUserSettings,
  setUserSettings,
  subscribeUserSettings,
  toApiPatch,
} from "./user-settings";

vi.mock("../lib/api", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  },
}));

const API_SETTINGS: ApiUserSettings = {
  model_id: "qwen3_tts_0_6b_base_q8_0",
  voice_id: "voice-suzy",
  default_voice_id: "voice-suzy",
  skip_back_seconds: 15,
  skip_forward_seconds: 30,
  playback_rate: 1.25,
  continuous_play: false,
  motion_mode: "reduced",
  show_conveyor: false,
  show_chunk_jump_buttons: false,
  smart_follow: true,
  conveyor_window_size: "4",
};

beforeEach(() => {
  resetUserSettings();
  vi.mocked(api.getSettings).mockReset();
  vi.mocked(api.updateSettings).mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("defaults and sanitization", () => {
  test("starts with the documented defaults", () => {
    expect(getUserSettings()).toEqual(DEFAULT_USER_SETTINGS);
  });

  test("one bad field does not reset the rest", () => {
    const settings = sanitizeUserSettings({
      ...DEFAULT_USER_SETTINGS,
      playbackRate: Number.NaN,
      skipBackSeconds: 0,
      motionMode: "bouncy",
      showChunkJumpButtons: false,
      conveyorWindowSize: 9,
    });

    expect(settings.playbackRate).toBe(DEFAULT_USER_SETTINGS.playbackRate);
    expect(settings.skipBackSeconds).toBe(1);
    expect(settings.motionMode).toBe("auto");
    expect(settings.showChunkJumpButtons).toBe(false);
    expect(settings.conveyorWindowSize).toBe("auto");
  });

  test("maps the API payload onto the UI shape", () => {
    const settings = fromApiSettings(API_SETTINGS);

    expect(settings.modelId).toBe(API_SETTINGS.model_id);
    expect(settings.voiceId).toBe("voice-suzy");
    expect(settings.defaultVoiceId).toBe("voice-suzy");
    expect(settings.playbackRate).toBe(1.25);
    expect(settings.continuousPlay).toBe(false);
    expect(settings.motionMode).toBe("reduced");
    expect(settings.conveyorWindowSize).toBe(4);
  });

  test("maps a patch back onto the wire shape", () => {
    expect(
      toApiPatch({
        skipBackSeconds: 20,
        motionMode: "always",
        conveyorWindowSize: 5,
        continuousPlay: true,
      }),
    ).toEqual({
      skip_back_seconds: 20,
      motion_mode: "always",
      conveyor_window_size: "5",
      continuous_play: true,
    });
  });
});

describe("saving", () => {
  test("applies optimistically, then stores the server's answer", async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({
      ...API_SETTINGS,
      playback_rate: 1.5,
    });
    const seen: boolean[] = [];
    const unsubscribe = subscribeUserSettings(() => {
      seen.push(getUserSettings().playbackRate === 1.5);
    });

    await saveUserSettings({ playbackRate: 1.5 });

    expect(api.updateSettings).toHaveBeenCalledWith({ playback_rate: 1.5 });
    expect(getUserSettings().playbackRate).toBe(1.5);
    expect(seen.length).toBeGreaterThan(0);
    unsubscribe();
  });

  test("a failed write leaves the local value in place", async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error("offline"));

    await saveUserSettings({ skipBackSeconds: 25 });

    expect(getUserSettings().skipBackSeconds).toBe(25);
  });
});

describe("hydration and reset", () => {
  test("hydrate replaces the snapshot from the server", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(API_SETTINGS);

    await hydrateUserSettings();

    expect(getUserSettings().motionMode).toBe("reduced");
    expect(getReaderSettings().smartFollow).toBe(true);
  });

  test("a failed hydrate keeps the defaults", async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error("offline"));

    await hydrateUserSettings();

    expect(getUserSettings()).toEqual(DEFAULT_USER_SETTINGS);
  });

  test("reset returns to the defaults locally", () => {
    setUserSettings({ playbackRate: 2, smartFollow: true });
    resetUserSettings();

    expect(getUserSettings()).toEqual(DEFAULT_USER_SETTINGS);
  });
});

describe("resolveAnimatedMotion", () => {
  test("auto follows the OS, explicit modes win", () => {
    expect(resolveAnimatedMotion("auto", true)).toBe("reduced");
    expect(resolveAnimatedMotion("auto", false)).toBe("animated");
    expect(resolveAnimatedMotion("always", true)).toBe("animated");
    expect(resolveAnimatedMotion("reduced", false)).toBe("reduced");
  });
});
