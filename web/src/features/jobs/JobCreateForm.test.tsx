import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DEFAULT_MODEL_ID, FALLBACK_MODELS } from "../../lib/models";
import { resetUserSettings, setUserSettings } from "../../state/user-settings";
import type { Voice } from "../../types/api";
import { JobCreateForm } from "./JobCreateForm";

const VOICES: Voice[] = [
  {
    id: "suzy",
    display_name: "Suzy",
    description: null,
    reference_text: "",
    compatible_model_ids: FALLBACK_MODELS.map((model) => model.id),
    reference_audio_seconds: 12,
    created_at: null,
  },
  {
    id: "custom-1",
    display_name: "My narrator",
    description: null,
    reference_text: "",
    compatible_model_ids: [DEFAULT_MODEL_ID],
    reference_audio_seconds: 8,
    created_at: "2026-12-13T00:00:00Z",
  },
];

function mockApi(options: { voicesFail?: boolean } = {}) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/models")) {
      return { ok: true, json: async () => FALLBACK_MODELS } as Response;
    }
    if (url.endsWith("/api/voices")) {
      return {
        ok: !options.voicesFail,
        status: options.voicesFail ? 500 : 200,
        json: async () =>
          options.voicesFail ? { detail: "voices unavailable" } : VOICES,
      } as Response;
    }
    return { ok: true, json: async () => null } as Response;
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  resetUserSettings();
  mockApi();
});

test("submits the selected catalog model and voice", async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<JobCreateForm onSubmit={onSubmit} />);

  await screen.findByRole("option", { name: "My narrator" });
  await user.type(screen.getByLabelText(/job title/i), "Story");
  await user.type(screen.getByLabelText(/text source/i), "Long-form content");
  await user.selectOptions(screen.getByLabelText(/^voice$/i), "custom-1");
  await user.click(screen.getByRole("button", { name: /create job/i }));

  const formData = onSubmit.mock.calls[0][0] as FormData;
  expect(formData.get("title")).toBe("Story");
  expect(formData.get("text")).toBe("Long-form content");
  expect(formData.get("voice_id")).toBe("custom-1");
  expect(formData.get("model_id")).toBe(DEFAULT_MODEL_ID);
});

test("lists every account voice, seeded examples included", async () => {
  render(<JobCreateForm onSubmit={vi.fn()} />);
  await screen.findByRole("option", { name: "My narrator" });

  const options = within(screen.getByLabelText(/^voice$/i)).getAllByRole(
    "option",
  );
  expect(options.map((option) => option.textContent)).toEqual([
    "Suzy",
    "My narrator",
  ]);
});

test("uses the account's remembered compatible selection", async () => {
  setUserSettings({ modelId: DEFAULT_MODEL_ID, voiceId: "custom-1" });

  render(<JobCreateForm onSubmit={vi.fn()} />);

  await waitFor(() =>
    expect((screen.getByLabelText(/^voice$/i) as HTMLSelectElement).value).toBe(
      "custom-1",
    ),
  );
});

test("filters voices by model compatibility", async () => {
  const user = userEvent.setup();
  render(<JobCreateForm onSubmit={vi.fn()} />);
  await screen.findByRole("option", { name: "My narrator" });

  await user.selectOptions(
    screen.getByLabelText(/^model$/i),
    "qwen3_tts_1_7b_base_q8_0",
  );

  expect(screen.queryByRole("option", { name: "My narrator" })).toBeNull();
  expect((screen.getByLabelText(/^voice$/i) as HTMLSelectElement).value).toBe(
    "suzy",
  );
});

test("shows catalog warnings from the server", async () => {
  render(<JobCreateForm onSubmit={vi.fn()} />);
  expect(
    await screen.findByText(/fast default with low memory use/i),
  ).toBeInTheDocument();
});

test("shows an actionable catalog error", async () => {
  mockApi({ voicesFail: true });
  render(<JobCreateForm onSubmit={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /could not load models and voices/i,
  );
});

test("asks for the model before the voice it constrains", async () => {
  render(<JobCreateForm onSubmit={vi.fn()} />);
  await screen.findByRole("option", { name: "My narrator" });

  // The model decides which voices are offered, so it reads (and is tabbed)
  // first. DOM order is what both the eye and the keyboard follow.
  const model = screen.getByLabelText(/^model$/i);
  const voice = screen.getByLabelText(/^voice$/i);
  expect(
    model.compareDocumentPosition(voice) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test("explains a model that no voice is assigned to", async () => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/models")) {
      return { ok: true, json: async () => FALLBACK_MODELS } as Response;
    }
    return {
      ok: true,
      json: async () => [
        {
          ...VOICES[0],
          // Assigned only to the last package, so the default model has none.
          compatible_model_ids: [FALLBACK_MODELS[3].id],
        },
      ],
    } as Response;
  }) as unknown as typeof fetch;

  render(<JobCreateForm onSubmit={vi.fn()} />);

  expect(
    await screen.findByText(/no voice is assigned to this model/i),
  ).toBeInTheDocument();
  expect(screen.getByLabelText(/^voice$/i)).toBeDisabled();
  expect(screen.getByRole("button", { name: /create job/i })).toBeDisabled();
});
