import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { resetModalStack } from "../../lib/modal-stack";
import { Dialog } from "./Dialog";
import { DialogSection } from "./DialogSection";

afterEach(() => {
  cleanup();
  resetModalStack();
  document.body.style.overflow = "";
});

test("renders nothing while closed", () => {
  render(
    <Dialog onClose={vi.fn()} open={false} title="Preferences">
      body
    </Dialog>,
  );

  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("labels itself with its heading and description", () => {
  render(
    <Dialog
      description="Saved on this device."
      onClose={vi.fn()}
      open
      title="Preferences"
    >
      body
    </Dialog>,
  );

  const dialog = screen.getByRole("dialog", { name: "Preferences" });
  expect(dialog).toHaveAccessibleDescription("Saved on this device.");
  expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(screen.getByRole("heading", { name: "Preferences" })).toBeVisible();
});

test("closes on Escape and on the close button", () => {
  const onClose = vi.fn();
  const { rerender } = render(
    <Dialog onClose={onClose} open title="Preferences">
      body
    </Dialog>,
  );

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);

  rerender(
    <Dialog closeLabel="Dismiss" onClose={onClose} open title="Preferences">
      body
    </Dialog>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(onClose).toHaveBeenCalledTimes(2);
});

test("Escape closes only the topmost dialog", () => {
  const closeOuter = vi.fn();
  const closeInner = vi.fn();

  // A confirm opened *from* a dialog: the inner one opens later and therefore
  // owns Escape until it is dismissed.
  function Harness({ innerOpen }: { innerOpen: boolean }) {
    return (
      <Dialog onClose={closeOuter} open title="Outer">
        outer
        {innerOpen ? (
          <Dialog onClose={closeInner} open title="Inner">
            inner
          </Dialog>
        ) : null}
      </Dialog>
    );
  }

  const { rerender } = render(<Harness innerOpen={false} />);
  rerender(<Harness innerOpen />);
  expect(screen.getByRole("dialog", { name: "Inner" })).toBeInTheDocument();

  fireEvent.keyDown(document, { key: "Escape" });
  expect(closeInner).toHaveBeenCalledTimes(1);
  expect(closeOuter).not.toHaveBeenCalled();
});

test("dismisses on a backdrop press but not on a press inside the panel", () => {
  const onClose = vi.fn();
  render(
    <Dialog onClose={onClose} open testId="prefs" title="Preferences">
      body
    </Dialog>,
  );

  fireEvent.pointerDown(screen.getByTestId("prefs"));
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.pointerDown(screen.getByTestId("prefs-backdrop"));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("focuses the panel on open and returns focus to the trigger on close", () => {
  const trigger = document.createElement("button");
  trigger.textContent = "open";
  document.body.append(trigger);
  trigger.focus();

  const { rerender } = render(
    <Dialog onClose={vi.fn()} open title="Preferences">
      body
    </Dialog>,
  );
  expect(screen.getByTestId("dialog")).toHaveFocus();

  rerender(<Dialog onClose={vi.fn()} open={false} title="Preferences" />);
  expect(trigger).toHaveFocus();
  trigger.remove();
});

test("focuses the requested control instead of the panel", () => {
  const actionRef = { current: null as HTMLButtonElement | null };

  render(
    <Dialog initialFocusRef={actionRef} onClose={vi.fn()} open title="Confirm">
      <button ref={actionRef} type="button">
        Yes
      </button>
    </Dialog>,
  );

  expect(screen.getByRole("button", { name: "Yes" })).toHaveFocus();
});

test("locks the page scroll while open and releases it exactly once", () => {
  document.body.style.overflow = "scroll";

  const { rerender } = render(
    <Dialog onClose={vi.fn()} open title="Outer">
      outer
      <Dialog onClose={vi.fn()} open title="Inner">
        inner
      </Dialog>
    </Dialog>,
  );
  expect(document.body.style.overflow).toBe("hidden");

  rerender(
    <Dialog onClose={vi.fn()} open title="Outer">
      outer
    </Dialog>,
  );
  // The inner dialog closed, but the outer still holds the lock.
  expect(document.body.style.overflow).toBe("hidden");

  rerender(<Dialog onClose={vi.fn()} open={false} title="Outer" />);
  expect(document.body.style.overflow).toBe("scroll");
});

test("renders a footer and grouped sections", () => {
  render(
    <Dialog
      footer={<button type="button">Done</button>}
      onClose={vi.fn()}
      open
      title="Preferences"
    >
      <DialogSection title="Playback">
        <p>speed</p>
      </DialogSection>
    </Dialog>,
  );

  expect(screen.getByRole("button", { name: "Done" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Playback" })).toBeInTheDocument();
});

test("renders the sheet layout as a bottom sheet with a swipe-dismissable backdrop", () => {
  render(
    <Dialog
      onClose={vi.fn()}
      open
      testId="sheet"
      title="Preferences"
      variant="sheet"
    >
      body
    </Dialog>,
  );

  const panel = screen.getByTestId("sheet");
  expect(panel.className).toContain("bottom-0");
  expect(panel.getAttribute("data-enter")).toBe("sheet");
  expect(screen.getByTestId("sheet-backdrop").className).toContain(
    "backdrop-blur-md",
  );
});
