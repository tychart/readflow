import { afterEach, describe, expect, test } from "vitest";

import {
  isTopModal,
  lockBodyScroll,
  registerModal,
  resetModalStack,
  topModalId,
  unregisterModal,
} from "./modal-stack";

afterEach(() => {
  resetModalStack();
});

describe("modal stack", () => {
  test("the most recently registered modal is on top", () => {
    registerModal("settings");
    expect(isTopModal("settings")).toBe(true);

    registerModal("confirm");
    expect(isTopModal("confirm")).toBe(true);
    expect(isTopModal("settings")).toBe(false);
    expect(topModalId()).toBe("confirm");

    unregisterModal("confirm");
    expect(isTopModal("settings")).toBe(true);
  });

  test("registering the same id twice keeps one entry and moves it to the top", () => {
    registerModal("a");
    registerModal("b");
    registerModal("a");

    expect(topModalId()).toBe("a");
    unregisterModal("a");
    expect(topModalId()).toBe("b");
    unregisterModal("b");
    expect(topModalId()).toBeNull();
  });

  test("unregistering an unknown id is a no-op", () => {
    registerModal("a");
    unregisterModal("missing");
    expect(topModalId()).toBe("a");
  });
});

describe("page scroll lock", () => {
  test("locks on the first holder and restores only after the last releases", () => {
    document.body.style.overflow = "auto";

    const releaseOuter = lockBodyScroll();
    const releaseInner = lockBodyScroll();
    expect(document.body.style.overflow).toBe("hidden");

    releaseInner();
    expect(document.body.style.overflow).toBe("hidden");

    releaseOuter();
    expect(document.body.style.overflow).toBe("auto");
  });

  test("a repeated release cannot unlock a still-open dialog", () => {
    const releaseOuter = lockBodyScroll();
    const releaseInner = lockBodyScroll();

    releaseInner();
    releaseInner();
    expect(document.body.style.overflow).toBe("hidden");

    releaseOuter();
    expect(document.body.style.overflow).toBe("");
  });
});
