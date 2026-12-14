import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FALLBACK_MODELS } from "../../lib/models";
import type { Voice } from "../../types/api";
import { VoiceEditorDialog } from "./VoiceEditorDialog";

// jsdom has no decoder, so the re-encode step is replaced; everything the
// dialog does around it (dirty tracking, the preview, the discard prompt) is
// the real code.
vi.mock("../../lib/audio-wav", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/audio-wav")>();
  return {
    ...actual,
    prepareReferenceAudio: async (source: Blob) => ({
      file: new File([source], "reference.wav", { type: "audio/wav" }),
      seconds: 30,
    }),
  };
});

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
  vi.unstubAllGlobals();
});

/**
 * jsdom has neither a microphone nor `MediaRecorder`, so both are injected.
 * `constructed` records every stream a recorder was built on.
 */
function stubMicrophone(getUserMedia: () => Promise<MediaStream>): {
  restore: () => void;
  constructed: MediaStream[];
} {
  const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const constructed: MediaStream[] = [];
  class StubMediaRecorder {
    state = "inactive";
    mimeType = "audio/webm";
    constructor(stream: MediaStream) {
      constructed.push(stream);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
    }
  }
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  vi.stubGlobal("MediaRecorder", StubMediaRecorder);
  return {
    constructed,
    restore: () => {
      if (original) {
        Object.defineProperty(navigator, "mediaDevices", original);
      } else {
        Reflect.deleteProperty(navigator, "mediaDevices");
      }
    },
  };
}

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

  test("explains a prompt that never completed", async () => {
    const { restore } = stubMicrophone(() =>
      Promise.reject(new DOMException("denied", "NotAllowedError")),
    );
    try {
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

      expect(await screen.findByRole("alert")).toHaveTextContent(
        /prompt was not completed/i,
      );
      expect(
        screen.getByRole("button", { name: "Try again" }),
      ).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  test("points at site settings when the browser blocks the microphone", async () => {
    const { restore } = stubMicrophone(() =>
      Promise.reject(new DOMException("denied", "NotAllowedError")),
    );
    const permissions = Object.getOwnPropertyDescriptor(
      navigator,
      "permissions",
    );
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: async () => ({ state: "denied" }) },
    });
    try {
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

      expect(await screen.findByRole("alert")).toHaveTextContent(
        /allow it in your browser's site settings/i,
      );
    } finally {
      if (permissions) {
        Object.defineProperty(navigator, "permissions", permissions);
      } else {
        Reflect.deleteProperty(navigator, "permissions");
      }
      restore();
    }
  });

  test("says what it is waiting for while the prompt is up", async () => {
    // Never resolves: this test is about the state while the prompt is up.
    const { restore } = stubMicrophone(
      () => new Promise<MediaStream>(() => undefined),
    );
    try {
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

      const button = screen.getByRole("button", {
        name: "Record with microphone",
      });
      fireEvent.click(button);

      expect(screen.getByRole("status")).toHaveTextContent(
        /waiting for the microphone/i,
      );
      // A disabled button cannot fire a second request: two `getUserMedia`
      // calls at once is what makes Android report that the site “can't ask
      // for your permission”.
      expect(button).toBeDisabled();
    } finally {
      restore();
    }
  });

  test("stops a microphone request that arrives after the dialog closed", async () => {
    const stop = vi.fn();
    let answer: (stream: MediaStream) => void = () => undefined;
    const { constructed, restore } = stubMicrophone(
      () => new Promise<MediaStream>((resolve) => (answer = resolve)),
    );
    try {
      const props = {
        existingNames: [] as string[],
        models: FALLBACK_MODELS,
        onClose: vi.fn(),
        onSaved: vi.fn(),
        voice: null,
      };
      const { rerender } = render(<VoiceEditorDialog {...props} open />);

      fireEvent.click(
        screen.getByRole("button", { name: "Record with microphone" }),
      );
      rerender(<VoiceEditorDialog {...props} open={false} />);

      // The prompt resolved after the dialog was dismissed: the stream must be
      // released, and no recorder may start on it.
      answer({ getTracks: () => [{ stop }] } as unknown as MediaStream);

      await waitFor(() => expect(stop).toHaveBeenCalled());
      expect(constructed).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("closes straight away when nothing was entered", () => {
    const onClose = vi.fn();
    render(
      <VoiceEditorDialog
        existingNames={[]}
        models={FALLBACK_MODELS}
        onClose={onClose}
        onSaved={vi.fn()}
        open
        voice={null}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: /discard/i })).toBeNull();
  });

  test("asks before discarding typed details", () => {
    const onClose = vi.fn();
    render(
      <VoiceEditorDialog
        existingNames={[]}
        models={FALLBACK_MODELS}
        onClose={onClose}
        onSaved={vi.fn()}
        open
        voice={null}
      />,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "My voice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.getByRole("dialog", { name: "Discard this voice?" }),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name")).toHaveValue("My voice");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("names the audio that would be lost", async () => {
    const onClose = vi.fn();
    const { baseElement } = render(
      <VoiceEditorDialog
        existingNames={[]}
        models={FALLBACK_MODELS}
        onClose={onClose}
        onSaved={vi.fn()}
        open
        voice={null}
      />,
    );

    // The dialog is portalled to <body>, so it is outside `container`.
    const fileInput = baseElement.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["audio"], "reference.mp3", { type: "audio/mpeg" })],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByLabelText("Reference audio preview"),
      ).toBeInTheDocument(),
    );

    // The close button is the mistap this prompt exists for.
    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));

    expect(
      screen.getByText(/uploaded audio \(30\.0s\) and the rest of this form/),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  test("marks the required fields", () => {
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

    expect(screen.getByLabelText("Name")).toHaveAttribute(
      "aria-required",
      "true",
    );
    expect(screen.getByLabelText("Exact transcript")).toHaveAttribute(
      "aria-required",
      "true",
    );
    expect(screen.getByLabelText(/Description/)).not.toHaveAttribute(
      "aria-required",
    );
  });
});
