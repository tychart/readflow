import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FALLBACK_MODELS } from "../../lib/models";
import type { Voice } from "../../types/api";
import { VoiceLibraryPanel } from "./VoiceLibraryPanel";

const VOICES: Voice[] = [
  {
    id: "voice-suzy",
    display_name: "Suzy",
    description: "Warm narrator",
    reference_text: "Reference transcript.",
    compatible_model_ids: FALLBACK_MODELS.map((model) => model.id),
    reference_audio_seconds: 31,
    created_at: null,
  },
  {
    id: "voice-howard",
    display_name: "Howard",
    description: null,
    reference_text: "Another transcript.",
    compatible_model_ids: ["qwen3_tts_0_6b_base_q8_0"],
    reference_audio_seconds: 27,
    created_at: null,
  },
];

let deleted: string | null = null;

beforeEach(() => {
  deleted = null;
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url.endsWith("/api/voices") &&
        (!init?.method || init.method === "GET")
      ) {
        return { ok: true, json: async () => VOICES } as Response;
      }
      if (url.match(/\/api\/voices\/[^/]+$/) && init?.method === "DELETE") {
        deleted = url.split("/").pop() ?? null;
        return { ok: true, status: 204, json: async () => null } as Response;
      }
      if (url.endsWith("/api/models")) {
        return { ok: true, json: async () => FALLBACK_MODELS } as Response;
      }
      return { ok: true, json: async () => null } as Response;
    },
  ) as unknown as typeof fetch;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("VoiceLibraryPanel", () => {
  test("lists the account's voices with a preview and assignments", async () => {
    render(<VoiceLibraryPanel />);

    expect(await screen.findByText("Suzy")).toBeInTheDocument();
    expect(screen.getByText("Howard")).toBeInTheDocument();
    const preview = screen.getByLabelText("Reference audio for Suzy");
    expect(preview).toHaveAttribute("src", "/api/voices/voice-suzy/reference");
    expect(
      screen.getAllByText(FALLBACK_MODELS[0].display_name).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/31\.0s/)).toBeInTheDocument();
  });

  test("deleting asks first, then removes the voice", async () => {
    render(<VoiceLibraryPanel />);
    await screen.findByText("Suzy");

    const card = screen.getByText("Suzy").closest("li");
    fireEvent.click(
      within(card as HTMLElement).getByRole("button", { name: "Delete" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Delete this voice?" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete voice" }));

    await waitFor(() => expect(deleted).toBe("voice-suzy"));
    expect(screen.queryByText("Suzy")).toBeNull();
  });

  test("opens the voice editor for a new voice", async () => {
    render(<VoiceLibraryPanel />);
    await screen.findByText("Suzy");

    fireEvent.click(screen.getByRole("button", { name: "Add voice" }));

    expect(
      screen.getByRole("dialog", { name: "Add a voice" }),
    ).toBeInTheDocument();
  });
});
