/**
 * Modal stacking and page-scroll locking.
 *
 * A dialog is modal, so while it is open the page behind it must not scroll,
 * Escape must close only the topmost surface, and closing must hand the keyboard
 * back to whatever opened it. All three are global concerns, which is why they
 * live here instead of inside each dialog component: a confirm opened from
 * inside another dialog would otherwise dismiss both on one Escape and unlock
 * the page while the parent is still open.
 *
 * Pure module state, no React: the callers are effects, and keeping the rules
 * out of components is what makes them directly testable.
 */

/* ── Stack ────────────────────────────────────────────────── */

/** Open modal ids, topmost last. */
const stack: string[] = [];

/** Put a modal on top of the stack (idempotent for one id). */
export function registerModal(id: string): void {
  const existing = stack.indexOf(id);
  if (existing !== -1) {
    stack.splice(existing, 1);
  }
  stack.push(id);
}

/** Remove a modal, wherever it sits. */
export function unregisterModal(id: string): void {
  const index = stack.indexOf(id);
  if (index !== -1) {
    stack.splice(index, 1);
  }
}

/** True when `id` is the surface Escape (and focus restoration) should act on. */
export function isTopModal(id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

/** The topmost open modal id, or null when nothing is open. */
export function topModalId(): string | null {
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/* ── Page scroll lock ─────────────────────────────────────── */

let lockCount = 0;
let savedOverflow: string | null = null;

/**
 * Freeze the page behind the modal and return the matching release.
 *
 * Reference counted so nested dialogs cannot unlock each other: only the first
 * lock saves the original value and only the last release restores it. The
 * returned function is idempotent, because a cleanup can run twice (close and
 * unmount) and a double release would unlock a still-open parent.
 */
export function lockBodyScroll(): () => void {
  lockCount += 1;
  if (lockCount === 1) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    lockCount = Math.max(0, lockCount - 1);
    if (lockCount === 0) {
      document.body.style.overflow = savedOverflow ?? "";
      savedOverflow = null;
    }
  };
}

/** Test hook: forget every open modal and every lock. */
export function resetModalStack(): void {
  stack.length = 0;
  lockCount = 0;
  savedOverflow = null;
  if (typeof document !== "undefined") {
    document.body.style.overflow = "";
  }
}
