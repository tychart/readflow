import type { ReactNode } from "react";

export interface DialogSectionProps {
  /** Section heading, rendered as a small uppercase group label. */
  title: string;
  /** Optional one-line explanation shown under the heading. */
  description?: string;
  /** Extra layout classes for the section card (grid spans, widths). */
  className?: string;
  children: ReactNode;
}

/**
 * A titled card that groups related controls inside a `Dialog`.
 *
 * Sections are what keep a long settings form readable: each one is a visual
 * unit with its own heading, so the dialog reads as a few groups instead of one
 * column of loose rows.
 */
export function DialogSection({
  title,
  description,
  className,
  children,
}: DialogSectionProps) {
  return (
    <section
      className={`rounded-xl border border-[var(--line)] bg-[var(--surface-raised)]/40 p-4 ${
        className ?? ""
      }`}
    >
      <header className="mb-3">
        <h3 className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--ink-secondary)]">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--amber)]"
          />
          {title}
        </h3>
        {description ? (
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
            {description}
          </p>
        ) : null}
      </header>
      <div className="space-y-3">{children}</div>
    </section>
  );
}
