import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetPlayerStore } from "../../player/player-store";
import {
  applyServerSettings,
  resetUserSettings,
} from "../../state/user-settings";
import type { UserSettings } from "../../types/api";
import { PlaybackSettingsPage } from "./PlaybackSettingsPage";

const SETTINGS: UserSettings = {
  model_id: null,
  voice_id: null,
  default_voice_id: null,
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

let putBody: unknown = null;

beforeEach(() => {
  resetUserSettings();
  resetPlayerStore();
  putBody = null;
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/settings")) {
        if (init?.method === "PUT") {
          putBody = JSON.parse(String(init.body));
          return {
            ok: true,
            json: async () => ({ ...SETTINGS, ...(putBody as object) }),
          } as Response;
        }
        return { ok: true, json: async () => SETTINGS } as Response;
      }
      return { ok: true, json: async () => null } as Response;
    },
  ) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  resetUserSettings();
});

describe("PlaybackSettingsPage", () => {
  test("renders the shared playback sections", () => {
    act(() => applyServerSettings(SETTINGS));
    render(<PlaybackSettingsPage />);

    expect(
      screen.getByRole("heading", { name: "Job playback" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Playback", { selector: "h3" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Reading", { selector: "h3" })).toBeInTheDocument();
    expect(
      screen.getByText("Transport", { selector: "h3" }),
    ).toBeInTheDocument();
  });

  test("saving a toggle writes it to the account", async () => {
    act(() => applyServerSettings(SETTINGS));
    render(<PlaybackSettingsPage />);

    fireEvent.click(screen.getByLabelText("Continuous play"));

    await waitFor(() =>
      expect(putBody).toMatchObject({ continuous_play: false }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });

  test("reset writes the defaults back to the account", async () => {
    act(() => applyServerSettings(SETTINGS));
    render(<PlaybackSettingsPage />);

    fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));

    await waitFor(() =>
      expect(putBody).toMatchObject({
        playback_rate: 1,
        continuous_play: true,
        motion_mode: "auto",
        conveyor_window_size: "auto",
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });
});
