import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { focusableWithin } from "../hooks/useModalFocusTrap";
import {
  getPlaybackBuffer,
  invalidatePlaybackBufferCache,
  resetPlaybackBuffer,
} from "../state/playback-buffer";
import {
  DEFAULT_USER_SETTINGS,
  type ReaderSettings,
} from "../state/user-settings";
import { ReaderSettingsMenu } from "./ReaderSettingsMenu";

/* jsdom has no PointerEvent; the backdrop dismisses on a pointer press. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

Object.defineProperty(window, "PointerEvent", {
  configurable: true,
  value: TestPointerEvent,
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
});

beforeEach(() => {
  resetPlaybackBuffer();
  invalidatePlaybackBufferCache();
});

type MenuProps = Parameters<typeof ReaderSettingsMenu>[0];

function buildProps({
  settings,
  ...overrides
}: Partial<Omit<MenuProps, "settings">> & {
  settings?: Partial<ReaderSettings>;
} = {}): MenuProps {
  return {
    onChange: vi.fn(),
    onReset: vi.fn(),
    playbackRate: 1,
    onPlaybackRateChange: vi.fn(),
    showConveyorControls: false,
    ...overrides,
    settings: { ...DEFAULT_USER_SETTINGS, ...settings },
  };
}

/** The panel links to the library and trash, so it needs router context. */
function renderMenu(ui: React.ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

function openMenu(props: ReturnType<typeof buildProps>) {
  renderMenu(<ReaderSettingsMenu {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Reader settings" }));
}

describe("ReaderSettingsMenu", () => {
  test("is closed until the gear is pressed, and reports its expanded state", () => {
    renderMenu(<ReaderSettingsMenu {...buildProps()} />);
    const gear = screen.getByRole("button", { name: "Reader settings" });

    expect(gear).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(gear);
    expect(gear).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("opens the full dialog rather than a skinny anchored popover", () => {
    openMenu(buildProps());

    const dialog = screen.getByRole("dialog", { name: "Reader settings" });
    // Centered modal on a blurred, dismissable backdrop.
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.className).toContain("max-w-2xl");
    const backdrop = screen.getByTestId("reader-settings-backdrop");
    expect(backdrop.className).toContain("backdrop-blur-md");
  });

  test("groups its controls into titled sections", () => {
    openMenu(buildProps({ showConveyorControls: true }));

    for (const heading of [
      "Playback",
      "Reading",
      "Transport",
      "Keyboard",
      "Library",
    ]) {
      expect(
        screen.getByRole("heading", { name: heading }),
      ).toBeInTheDocument();
    }
  });

  test("lists the playback keyboard shortcuts", () => {
    openMenu(buildProps());
    const guide = screen.getByTestId("shortcut-guide");
    expect(guide).toHaveTextContent("Space or K");
    expect(guide).toHaveTextContent("Play or pause");
    expect(guide).toHaveTextContent("Shift + ← / →");
  });

  test("toggles chunk jump buttons", () => {
    const props = buildProps();
    openMenu(props);

    fireEvent.click(screen.getByLabelText("Show chunk jump buttons"));

    expect(props.onChange).toHaveBeenCalledWith({
      showChunkJumpButtons: false,
    });
  });

  test("reflects the stored value of each control", () => {
    openMenu(buildProps({ settings: { showChunkJumpButtons: false } }));
    expect(screen.getByLabelText("Show chunk jump buttons")).not.toBeChecked();
  });

  test("hides conveyor controls until that feature is available", () => {
    openMenu(buildProps({ showConveyorControls: false }));
    expect(
      screen.queryByLabelText("Show chunk conveyor"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Playback motion")).not.toBeInTheDocument();
  });

  test("offers conveyor controls, and window sizes only while the conveyor is on", () => {
    const props = buildProps({ showConveyorControls: true });
    openMenu(props);

    fireEvent.click(screen.getByLabelText("Reduced"));
    expect(props.onChange).toHaveBeenCalledWith({ motionMode: "reduced" });

    fireEvent.click(screen.getByLabelText("Always animate"));
    expect(props.onChange).toHaveBeenCalledWith({ motionMode: "always" });

    expect(screen.getByText("Chunks in view")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("4"));
    expect(props.onChange).toHaveBeenCalledWith({ conveyorWindowSize: 4 });

    cleanup();
    openMenu(
      buildProps({
        showConveyorControls: true,
        settings: { showConveyor: false },
      }),
    );
    expect(screen.queryByText("Chunks in view")).not.toBeInTheDocument();
  });

  test("closes on Escape and returns focus to the gear", () => {
    openMenu(buildProps());
    const gear = screen.getByRole("button", { name: "Reader settings" });

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(gear).toHaveFocus();
    expect(gear).toHaveAttribute("aria-expanded", "false");
  });

  test("closes when the close button is pressed", () => {
    openMenu(buildProps());
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("dismisses the centered dialog on a backdrop press", () => {
    openMenu(buildProps());
    fireEvent.pointerDown(screen.getByTestId("reader-settings-backdrop"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("keeps the dialog open for a press inside it", () => {
    openMenu(buildProps());
    fireEvent.pointerDown(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("resets settings on request", () => {
    const props = buildProps();
    openMenu(props);

    fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(props.onReset).toHaveBeenCalledTimes(1);
  });

  test("shows the build id in the dialog footer", () => {
    openMenu(buildProps());
    expect(screen.getByTestId("settings-build-id")).toBeInTheDocument();
  });

  test("edits playback speed in the panel, including the one-tap presets", () => {
    const props = buildProps({ playbackRate: 1.5 });
    openMenu(props);

    // The rate is player state passed in, not part of the persisted settings patch.
    expect(screen.getByRole("button", { name: "1.5×" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByRole("textbox", { name: /playback speed value/i }),
    ).toHaveValue("1.5");

    fireEvent.click(screen.getByRole("button", { name: "2×" }));
    expect(props.onPlaybackRateChange).toHaveBeenCalledWith(2);
    expect(props.onChange).not.toHaveBeenCalled();
  });

  test("resetting settings does not silently change the live speed", () => {
    const props = buildProps({ playbackRate: 1.75 });
    openMenu(props);

    fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));

    // The reader re-applies the stored default through the settings subscription;
    // the menu itself only reports the reset.
    expect(props.onReset).toHaveBeenCalled();
    expect(props.onPlaybackRateChange).not.toHaveBeenCalled();
  });
});

describe("ReaderSettingsMenu modal behaviour", () => {
  function openDialog() {
    openMenu(buildProps());
    return screen.getByRole("dialog", { name: "Reader settings" });
  }

  test("locks the page while open and restores it on close", () => {
    openDialog();
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(document.body.style.overflow).toBe("");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("portals the dialog out of the playbar's stacking context", () => {
    openDialog();

    // Inline, the panel inherited the sticky playbar's `z-30` context, so the
    // phone dock (z-40) painted over it and cut off its bottom controls.
    expect(screen.getByTestId("reader-settings").closest("body")).toBe(
      document.body,
    );
  });

  test("uses the same centered card at every width", () => {
    const panel = openDialog();

    expect(panel.className).toContain("max-w-2xl");
    expect(panel.className).toContain("rounded-2xl");
    expect(panel.className).not.toContain("bottom-0");
    expect(panel.parentElement?.className).toContain("items-center");
  });

  test("keeps Tab inside the dialog, wrapping at both ends", () => {
    const panel = openDialog();
    const focusables = focusableWithin(panel);
    expect(focusables.length).toBeGreaterThan(1);

    const last = focusables[focusables.length - 1];
    last.focus();
    const forward = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
    });
    document.dispatchEvent(forward);

    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[0]);

    const backwards = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: true,
    });
    document.dispatchEvent(backwards);

    expect(backwards.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  test("leaves in-panel tabbing to the browser", () => {
    const panel = openDialog();
    const focusables = focusableWithin(panel);
    focusables[0].focus();

    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
    });
    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(focusables[0]);
  });

  test("dismissing with the backdrop returns focus to the gear", () => {
    openDialog();
    const gear = screen.getByRole("button", { name: "Reader settings" });

    fireEvent.pointerDown(screen.getByTestId("reader-settings-backdrop"));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(gear);
  });
});

describe("numeric fields", () => {
  test("can be cleared completely without changing the setting", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Buffer ahead");
    expect(field).toHaveValue(20);

    fireEvent.change(field, { target: { value: "" } });

    // Empty is a draft, not a value: it must not collapse to the minimum.
    expect(field).toHaveValue(null);
    expect(getPlaybackBuffer().aheadChunks).toBe(20);
  });

  test("restores the last number when the field is left empty", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Buffer ahead");

    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);

    expect(field).toHaveValue(20);
    expect(getPlaybackBuffer().aheadChunks).toBe(20);
  });

  test("applies a typed number on blur, not on every keystroke", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Buffer ahead");

    fireEvent.change(field, { target: { value: "35" } });
    expect(field).toHaveValue(35);
    expect(getPlaybackBuffer().aheadChunks).toBe(20);

    fireEvent.blur(field);
    expect(getPlaybackBuffer().aheadChunks).toBe(35);
  });

  test("commits on Enter and clamps to the field's range", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Buffer ahead");

    fireEvent.change(field, { target: { value: "999" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(field).toHaveValue(200);
    expect(getPlaybackBuffer().aheadChunks).toBe(200);
  });

  test("flushes a draft when the dialog closes without a blur", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Buffer ahead");

    fireEvent.change(field, { target: { value: "35" } });
    // Escape dismisses without moving focus, so no blur ever fires.
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(getPlaybackBuffer().aheadChunks).toBe(35);
  });

  test("skip fields revert an emptied draft without writing anything", () => {
    openMenu(buildProps());
    const field = screen.getByLabelText("Skip back");
    expect(field).toHaveValue(10);

    fireEvent.change(field, { target: { value: "" } });
    expect(field).toHaveValue(null);

    fireEvent.blur(field);
    expect(field).toHaveValue(10);
  });
});

test("offers continuous play and links into the library", () => {
  const props = buildProps({ settings: { continuousPlay: false } });
  openMenu(props);

  const continuous = screen.getByLabelText("Continuous play");
  expect(continuous).not.toBeChecked();
  fireEvent.click(continuous);
  expect(props.onChange).toHaveBeenCalledWith({ continuousPlay: true });

  expect(screen.getByRole("link", { name: "Open library" })).toHaveAttribute(
    "href",
    "/",
  );
  expect(screen.getByRole("link", { name: "Manage voices" })).toHaveAttribute(
    "href",
    "/settings/voices",
  );
});
