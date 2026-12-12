import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
} from "react";
import { createPortal } from "react-dom";

import { useModalFocusTrap } from "../../hooks/useModalFocusTrap";
import {
  isTopModal,
  lockBodyScroll,
  registerModal,
  unregisterModal,
} from "../../lib/modal-stack";

/* ── Types ────────────────────────────────────────────────── */

export type DialogSize = "sm" | "md" | "lg" | "xl";

/** Width cap for the centered layout. */
const SIZE_CLASSES: Record<DialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-lg",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
};

export interface DialogProps {
  open: boolean;
  /** Dismiss request: Escape, the backdrop, the close button or a swipe down. */
  onClose: () => void;
  /** Accessible name, also rendered as the visible heading. */
  title: string;
  /** One line under the heading explaining the dialog. */
  description?: ReactNode;
  /** Decorative header glyph, rendered inside a badge. */
  icon?: ReactNode;
  /** Accent for the icon badge. `danger` tints it red for destructive actions. */
  tone?: "primary" | "danger";
  /** Width cap (default `md`). */
  size?: DialogSize;
  /** Focused on open. Defaults to the panel itself. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Element focus returns to on close. Defaults to whatever was focused when
   * the dialog opened, which is right for a mouse-opened dialog but not for a
   * programmatic one (jsdom never focuses a clicked button).
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Pinned action row under the scrollable body. */
  footer?: ReactNode;
  /** Accessible name for the close control. */
  closeLabel?: string;
  /** Element id, when a trigger needs it for `aria-controls`. */
  id?: string;
  /** Test id for the panel; the backdrop is `<testId>-backdrop`. */
  testId?: string;
  children?: ReactNode;
}

/* ── Component ────────────────────────────────────────────── */

/**
 * Accessible modal dialog.
 *
 * One shell for every modal in the app: portal, blurred backdrop, focus trap,
 * Escape/backdrop dismissal, page-scroll lock, focus restoration and an
 * aria-labelledby heading. `DialogSection` groups content inside it.
 *
 * The same centered layout is used at every width. On a phone that means a
 * near-full-screen card whose body scrolls between a pinned header and footer,
 * which keeps one set of controls, one dismissal model and one look instead of a
 * separate gesture-driven sheet.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  icon,
  tone = "primary",
  size = "md",
  initialFocusRef,
  returnFocusRef,
  footer,
  closeLabel = "Close dialog",
  id,
  testId = "dialog",
  children,
}: DialogProps) {
  const generatedId = useId();
  const dialogId = id ?? generatedId;
  const titleId = `${dialogId}-title`;
  const descriptionId = `${dialogId}-description`;
  const panelRef = useRef<HTMLDivElement>(null);
  const returnToRef = useRef<HTMLElement | null>(null);

  // The dialog is modal, so Tab never walks into the page behind it.
  useModalFocusTrap(open, panelRef);

  // Register on the modal stack and freeze the page. The cleanup is also the
  // close path: it restores focus only when this dialog was the topmost one, so
  // closing an inner confirm cannot steal the keyboard from its parent.
  useEffect(() => {
    if (!open) return undefined;
    returnToRef.current =
      returnFocusRef?.current ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    registerModal(dialogId);
    const unlock = lockBodyScroll();

    return () => {
      const wasTop = isTopModal(dialogId);
      unregisterModal(dialogId);
      unlock();
      const target = returnFocusRef?.current ?? returnToRef.current;
      // `isConnected`: a dialog closed by navigating away must not pull focus
      // back into a detached trigger.
      if (wasTop && target?.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, [dialogId, open, returnFocusRef]);

  // Escape closes the topmost modal only, so a confirm opened from a dialog
  // does not dismiss both.
  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && isTopModal(dialogId)) {
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [dialogId, onClose, open]);

  // Focus lands on the named control, or the panel itself (so the dialog is
  // announced and the next Tab starts inside it).
  useEffect(() => {
    if (!open) return;
    const target = initialFocusRef?.current ?? panelRef.current;
    target?.focus({ preventScroll: true });
  }, [initialFocusRef, open]);

  if (!open) return null;

  const header = (
    <div className="flex items-start gap-3 border-b border-[var(--line)] px-5 py-4">
      {icon ? (
        <span
          aria-hidden="true"
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
            tone === "danger"
              ? "bg-[var(--rose)]/10 text-[var(--rose)]"
              : "bg-[var(--amber-soft)] text-[var(--amber)]"
          }`}
        >
          {icon}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <h2
          className="text-base font-semibold text-[var(--ink-primary)]"
          id={titleId}
        >
          {title}
        </h2>
        {description ? (
          <p
            className="mt-0.5 text-xs leading-relaxed text-[var(--ink-secondary)]"
            id={descriptionId}
          >
            {description}
          </p>
        ) : null}
      </div>
      <button
        aria-label={closeLabel}
        className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
        onClick={onClose}
        type="button"
      >
        <svg
          aria-hidden="true"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="2"
          viewBox="0 0 24 24"
        >
          <line x1="6" x2="18" y1="6" y2="18" />
          <line x1="6" x2="18" y1="18" y2="6" />
        </svg>
      </button>
    </div>
  );

  const panel = (
    <div
      aria-describedby={description ? descriptionId : undefined}
      aria-labelledby={titleId}
      aria-modal="true"
      className={`dialog-surface relative z-10 flex max-h-[calc(100dvh-1.5rem)] w-full flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)] shadow-2xl sm:max-h-[calc(100dvh-3rem)] ${SIZE_CLASSES[size]}`}
      data-testid={testId}
      id={dialogId}
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
    >
      {header}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
        {children}
      </div>

      {footer ? (
        <div className="flex flex-col gap-2 border-t border-[var(--line)] px-5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
          {footer}
        </div>
      ) : null}
    </div>
  );

  // Portalled to <body>: inline, a dialog inherits its trigger's stacking
  // context (the sticky playbar's, the layer that renders it), so a sibling
  // with a higher z-index — the phone dock, the header — paints over it.
  const overlay = (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-6">
      {/* Dismissal by backdrop is a mouse/touch convenience: Escape is the
          keyboard path, and the header has an explicit close button. */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-md"
        data-testid={`${testId}-backdrop`}
        onPointerDown={onClose}
      />
      {panel}
    </div>
  );

  return createPortal(overlay, document.body);
}
