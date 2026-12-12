import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../lib/api";
import {
  DEFAULT_SKIP_STEPS,
  getSkipSteps,
  hydrateSkipSteps,
  resetSkipSteps,
  saveSkipSteps,
} from "./skip-steps";

vi.mock("../lib/api", () => ({
  api: { getPreferences: vi.fn(), updatePreferences: vi.fn() },
}));

const getPreferences = vi.mocked(api.getPreferences);
const updatePreferences = vi.mocked(api.updatePreferences);

beforeEach(() => {
  resetSkipSteps();
  vi.clearAllMocks();
  updatePreferences.mockResolvedValue({
    model_id: null,
    voice_id: null,
    skip_back_seconds: 15,
    skip_forward_seconds: 30,
  });
});

afterEach(() => resetSkipSteps());

describe("skip steps", () => {
  test("start at the app defaults", () => {
    expect(getSkipSteps()).toEqual(DEFAULT_SKIP_STEPS);
  });

  test("hydrate from the account and clamp out-of-range values", async () => {
    getPreferences.mockResolvedValue({
      model_id: null,
      voice_id: null,
      skip_back_seconds: 0,
      skip_forward_seconds: 999,
    });

    await hydrateSkipSteps();

    expect(getSkipSteps()).toEqual({ backSeconds: 1, forwardSeconds: 120 });
  });

  test("an unavailable account leaves the defaults in place", async () => {
    getPreferences.mockRejectedValue(new Error("offline"));
    await hydrateSkipSteps();
    expect(getSkipSteps()).toEqual(DEFAULT_SKIP_STEPS);
  });

  test("saving applies locally, then takes the stored value", async () => {
    let settle: (
      value: Awaited<ReturnType<typeof api.updatePreferences>>,
    ) => void = () => {};
    updatePreferences.mockImplementation(
      () => new Promise((resolve) => (settle = resolve)),
    );

    const saving = saveSkipSteps({ backSeconds: 15 });

    // Local first: the controls must respond without waiting for the request.
    expect(getSkipSteps().backSeconds).toBe(15);
    expect(getSkipSteps().forwardSeconds).toBe(
      DEFAULT_SKIP_STEPS.forwardSeconds,
    );
    expect(updatePreferences).toHaveBeenCalledWith({
      skip_back_seconds: 15,
      skip_forward_seconds: DEFAULT_SKIP_STEPS.forwardSeconds,
    });

    // The server's stored value is authoritative once it answers.
    settle({
      model_id: null,
      voice_id: null,
      skip_back_seconds: 15,
      skip_forward_seconds: 30,
    });
    await saving;
    expect(getSkipSteps()).toEqual({ backSeconds: 15, forwardSeconds: 30 });
  });

  test("a failed write keeps the local value", async () => {
    updatePreferences.mockRejectedValue(new Error("offline"));
    await saveSkipSteps({ forwardSeconds: 45 });
    expect(getSkipSteps().forwardSeconds).toBe(45);
  });
});
