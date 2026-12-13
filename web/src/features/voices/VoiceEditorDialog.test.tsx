import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FALLBACK_MODELS } from "../../lib/models";
import type { Voice } from "../../types/api";
import { VoiceEditorDialog } from "./VoiceEditorDialog";

const VOICE: Voice = {
  id: "voice-1",
  display_name: "Narrator",
  description: "Calm",
  reference_text: "The exact transcript.",
  compatible_model_ids: [FALLBACK_MODELS[0].id],
  reference_audio_seconds: 30,
  created_at: null,
};

let patchBody: Record<string, unknown> | null = null;

beforeEach(() => {
  patchBody = null;
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/voices/voice-1") && init?.method === "PATCH") {
        patchBody = JSON.parse(String(init.body));
        return {
          ok: true,
          json: async () => ({ ...VOICE, ...(patchBody as object) }),
        } as Response;
      }
      return { ok: true, json: async () => VOICE } as Response;
    },
  ) as unknown as typeof fetch;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("VoiceEditorDialog", () => {
  test("prefills an edited voice and its model assignment", () => {
    render(
      <VoiceEditorDialog
        existingNames={["Narrator"]}
        models={FALLBACK_MODELS}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        open
        voice={VOICE}
      />,
    );

    expect(screen.getByLabelText("Name")).toHaveValue("Narrator");
    expect(screen.getByLabelText("Exact transcript")).toHaveValue(
      "The exact transcript.",
    );
    expect(
      screen.getByRole("checkbox", { name: /0\.6B Base · Q8_0/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /1\.7B Base · BF16/ }),
    ).not.toBeChecked();
    expect(screen.getByText(/about 30 seconds/i)).toBeInTheDocument();
  });

  test("saves metadata and the new assignment without touching the audio", async () => {
    const onSaved = vi.fn();
    render(
      <VoiceEditorDialog
        existingNames={["Narrator"]}
        models={FALLBACK_MODELS}
        onClose={vi.fn()}
        onSaved={onSaved}
        open
        voice={VOICE}
      />,
    );

    fireEvent.click(
      screen.getByRole("checkbox", { name: /1\.7B Base · BF16/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save voice" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patchBody).toMatchObject({
      display_name: "Narrator",
      reference_text: "The exact transcript.",
      model_ids: [FALLBACK_MODELS[0].id, FALLBACK_MODELS[3].id],
    });
  });

  test("a new voice cannot be saved without audio", () => {
    render(
      <VoiceEditorDialog
        existingNames={[]}
        models={FALLBACK_MODELS}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        open
        voice={null}
      />,
    );

    expect(screen.getByRole("button", { name: "Add voice" })).toBeDisabled();
  });

  test("explains when the browser cannot record", () => {
    render(
      <VoiceEditorDialog
        existingNames={[]}
        models={FALLBACK_MODELS}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        open
        voice={null}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Record with microphone" }),
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/cannot record audio/i);
  });
});
