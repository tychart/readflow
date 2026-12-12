import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
} from "react";
import { createPortal } from "react-dom";

import { useModalFocusTrap } from "../../hooks/useModalFocusTrap";
import { useSheetDismissGesture } from "../../hooks/useSheetDismissGesture";
import {
  isTopModal,
  lockBodyScroll,
  registerModal,
  unregisterModal,
} from "../../lib/modal-stack";
import { sheetBackdropOpacity } from "../../lib/sheet-gesture";

/* ── Types ────────────────────────────────────────────────── */

export type DialogSize = "sm" | "md" | "lg" | "xl";

/** Width cap for the centered layout. The sheet is always full width. */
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
  /** Decorative header glyph, rendered inside an amber badge. */
  icon?: ReactNode;
  /** Width cap on the centered layout (default `md`). */
  size?: DialogSize;
  /**
   * `dialog` (default) is a centered modal. `sheet` is the phone layout: a
   * bottom sheet that can be swiped down.
   */
  variant?: "dialog" | "sheet";
  /** Focused on open. Defaults to the panel itself. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Element focus returns to on close. Defaults to whatever was focused when
   * the dialog opened, which is right for a mouse-opened dialog but not for a
   * programmatic one (jsdom never focuses a clicked button).
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Pinned action row (centered layout) / trailing row (sheet). */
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
 * The two layouts share the same header/body/footer; only the geometry and the
 * scroll owner differ. A centered dialog scrolls its body between a pinned
 * header and footer, while the phone sheet is itself the scroll container — the
 * swipe-to-dismiss gesture only arms at its scroll top, so scrolling long
 * settings is untouched.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  icon,
  size = "md",
  variant = "dialog",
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
  const isSheet = variant === "sheet";

  // Both surfaces are modal, so Tab never walks into the page behind them.
  useModalFocusTrap(open, panelRef);

  const { offsetPx, isDragging } = useSheetDismissGesture({
    enabled: open && isSheet,
    onDismiss: onClose,
    panelRef,
  });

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
    <div
      className={
        isSheet
          ? "flex items-start gap-3 pb-3"
          : "flex items-start gap-3 border-b border-[var(--line)] px-5 py-4"
      }
    >
      {icon ? (
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--amber-soft)] text-[var(--amber)]"
        >
          {icon}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <h2
          className={`font-semibold text-[var(--ink-primary)] ${
            isSheet ? "text-sm" : "text-base"
          }`}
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
      className={
        isSheet
          ? "dialog-surface fixed inset-x-0 bottom-0 z-[70] max-h-[70dvh] touch-pan-y overflow-y-auto overscroll-contain rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] px-5 pb-4 pt-2 shadow-2xl"
          : `dialog-surface relative z-10 flex max-h-[calc(100dvh-1.5rem)] w-full flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)] shadow-2xl sm:max-h-[calc(100dvh-3rem)] ${SIZE_CLASSES[size]}`
      }
      data-enter={variant}
      data-testid={testId}
      id={dialogId}
      ref={panelRef}
      role="dialog"
      style={
        isSheet
          ? {
              // `dvh` tracks the URL bar collapsing; `70vh` above is the
              // fallback. The bottom padding clears the home indicator so the
              // last control is never under the system gesture area.
              maxHeight: "70dvh",
              paddingBottom: "max(1rem, env(safe-area-inset-bottom))",
              transform: offsetPx > 0 ? `translateY(${offsetPx}px)` : undefined,
              // No easing while a finger is on it; ease back when released.
              transition: isDragging ? "none" : "transform 180ms ease-out",
            }
          : undefined
      }
      tabIndex={-1}
    >
      {isSheet ? (
        /* Grabber — advertises that the sheet can be pulled down. */
        <div aria-hidden="true" className="mb-2 flex justify-center">
          <span className="h-1 w-10 rounded-full bg-[var(--ink-secondary)]/40" />
        </div>
      ) : null}

      {header}

      {isSheet ? (
        <>
          <div className="pb-4">{children}</div>
          {footer ? (
            <div className="border-t border-[var(--line)] pt-3">{footer}</div>
          ) : null}
        </>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
            {children}
          </div>
          {footer ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] px-5 py-3">
              {footer}
            </div>
          ) : null}
        </>
      )}
    </div>
  );

  // Portalled to <body>: inline, a dialog inherits its trigger's stacking
  // context (the sticky playbar's, the layer that renders it), so a sibling
  // with a higher z-index — the phone dock, the header — paints over it.
  const overlay = isSheet ? (
    <>
      {/* Dismissal by backdrop is a mouse/touch convenience: Escape is the
          keyboard path, and both layouts have an explicit close button. The
          sheet backdrop is `touch-none` so a swipe that misses it cannot chain
          to the page behind. */}
      <div
        className="fixed inset-0 z-[60] touch-none overscroll-none bg-black/60 backdrop-blur-md"
        data-testid={`${testId}-backdrop`}
        onPointerDown={onClose}
        style={{ opacity: sheetBackdropOpacity(offsetPx) }}
      />
      {panel}
    </>
  ) : (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-6">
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
