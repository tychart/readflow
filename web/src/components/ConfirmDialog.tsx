import { type ReactNode, useRef } from "react";

import { Dialog } from "./dialog";

interface ConfirmDialogProps {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /**
   * `danger` colors the confirm action (and the header glyph, when there is
   * one) red. Use it for irreversible actions and for moving things to Trash.
   */
  tone?: "primary" | "danger";
  /** Optional decorative glyph for the header. */
  icon?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}

/**
 * Small accessible confirmation modal, built on the shared `Dialog`.
 *
 * Focus moves to the confirm button on open, Escape cancels (only this dialog,
 * even when it was opened from inside another one), and the page behind it is
 * frozen. The reader's page-wide shortcuts already ignore keys inside
 * `[role="dialog"]`, so this can live inside the reader/jobs pages without
 * stealing Space or arrow keys.
 */
export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "primary",
  icon,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      footer={
        <div className="flex justify-end gap-2">
          <button
            className="rounded-lg border border-[var(--line)] px-4 py-2 text-sm font-semibold text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
            onClick={onCancel}
            type="button"
          >
            {cancelLabel}
          </button>
          <button
            className={`rounded-lg px-4 py-2 text-sm font-semibold text-white transition hover:brightness-110 ${
              tone === "danger" ? "bg-[var(--rose)]" : "bg-[var(--amber)]"
            }`}
            onClick={onConfirm}
            type="button"
          >
            {confirmLabel}
          </button>
        </div>
      }
      icon={icon}
      initialFocusRef={confirmRef}
      onClose={onCancel}
      open
      size="sm"
      title={title}
      tone={tone}
    >
      <div className="text-sm leading-relaxed text-[var(--ink-secondary)]">
        {description}
      </div>
      {children}
    </Dialog>
  );
}
