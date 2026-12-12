import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

import { PlaybackSpeedControl } from "../features/reader/PlaybackSpeedControl";
import { useModalFocusTrap } from "../hooks/useModalFocusTrap";
import { usePlaybackBuffer } from "../hooks/usePlaybackBuffer";
import { playbackShortcutGuide } from "../hooks/usePlaybackShortcuts";
import { useSheetDismissGesture } from "../hooks/useSheetDismissGesture";
import { useSkipSteps } from "../hooks/useSkipSteps";
import { buildId } from "../lib/build-info";
import { sheetBackdropOpacity } from "../lib/sheet-gesture";
import {
  PLAYBACK_BUFFER_LIMITS,
  setPlaybackBuffer,
} from "../state/playback-buffer";
import type {
  ConveyorWindowSize,
  MotionMode,
  ReaderSettings,
} from "../state/reader-settings";
import {
  SKIP_SECONDS_MAX,
  SKIP_SECONDS_MIN,
  saveSkipSteps,
} from "../state/skip-steps";

/* ── Types ────────────────────────────────────────────────── */

export interface ReaderSettingsMenuProps {
  settings: ReaderSettings;
  onChange: (patch: Partial<ReaderSettings>) => void;
  onReset: () => void;
  /**
   * Live playback speed. It is player state, not a stored preference, so it is
   * passed in and out separately from `settings` (the reader also persists it).
   */
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  /** Phone widths get a bottom sheet; wider screens get an anchored popover. */
  isOverlay: boolean;
  /**
   * Only render controls whose feature exists. Keeps the panel from offering a
   * switch that does nothing while a feature is still landing.
   */
  showConveyorControls: boolean;
}

/* ── Small building blocks ────────────────────────────────── */

interface ToggleRowProps {
  id: string;
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * A clamped chunk-count field for the streaming window.
 *
 * Native number input on purpose: the page-wide playback shortcuts leave form
 * controls alone, so the arrows and typing behave normally here.
 */
function NumberField({
  id,
  label,
  description,
  value,
  limits,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  value: number;
  limits: { min: number; max: number };
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <label
          className="text-xs font-medium text-[var(--ink-primary)]"
          htmlFor={id}
        >
          {label}
        </label>
        <p
          className="text-[11px] text-[var(--ink-secondary)]"
          id={`${id}-description`}
        >
          {description}
        </p>
      </div>
      <input
        aria-describedby={`${id}-description`}
        className="w-16 shrink-0 rounded-md border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-right font-mono text-xs tabular-nums text-[var(--ink-primary)]"
        id={id}
        max={limits.max}
        min={limits.min}
        onChange={(event) => onChange(Number(event.target.value))}
        type="number"
        value={value}
      />
    </div>
  );
}

function ToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
}: ToggleRowProps) {
  const descriptionId = `${id}-description`;
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <label
          className="block text-xs font-medium text-[var(--ink-primary)]"
          htmlFor={id}
        >
          {label}
        </label>
        {description ? (
          <p
            className="mt-0.5 text-[11px] leading-snug text-[var(--ink-secondary)]"
            id={descriptionId}
          >
            {description}
          </p>
        ) : null}
      </div>
      <input
        aria-describedby={description ? descriptionId : undefined}
        checked={checked}
        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--amber)]"
        id={id}
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
    </div>
  );
}

interface RadioGroupProps<T extends string | number> {
  legend: string;
  name: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}

function RadioGroup<T extends string | number>({
  legend,
  name,
  value,
  options,
  onChange,
}: RadioGroupProps<T>) {
  return (
    <fieldset>
      <legend className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
        {legend}
      </legend>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
        {options.map((option) => (
          <label
            className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--ink-primary)]"
            key={String(option.value)}
          >
            <input
              checked={value === option.value}
              className="h-3.5 w-3.5 accent-[var(--amber)]"
              name={name}
              onChange={() => onChange(option.value)}
              type="radio"
              value={String(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/* ── Component ────────────────────────────────────────────── */

/**
 * Reader settings.
 *
 * A gear trigger plus a settings body that renders either as an anchored
 * popover (desktop) or a bottom sheet (phones). Both shells share one body so
 * the controls, labels and persistence cannot diverge.
 *
 * Controls are native `input`s on purpose: the page-wide playback shortcuts
 * leave form widgets alone, so a radio or checkbox keeps its own keyboard
 * behaviour without any custom ARIA.
 */
export function ReaderSettingsMenu({
  settings,
  onChange,
  onReset,
  playbackRate,
  onPlaybackRateChange,
  isOverlay,
  showConveyorControls,
}: ReaderSettingsMenuProps) {
  const [open, setOpen] = useState(false);
  const buffer = usePlaybackBuffer();
  const skipSteps = useSkipSteps();
  const onBufferChange = useCallback(
    (patch: Partial<{ aheadChunks: number; behindChunks: number }>) =>
      setPlaybackBuffer(patch),
    [],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  // `preventScroll` keeps the page from jumping when focus returns to the gear
  // in the sticky playbar (notably on a phone, where the sheet covered the page).
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  // Swiping the sheet away is a dismissal like any other: the trigger gets focus
  // back so the keyboard does not end up on `<body>`.
  const dismissSheet = useCallback(() => close(true), [close]);

  // The sheet is modal, so Tab must not walk into the reader behind it. The
  // desktop popover stays non-modal and is excluded on purpose.
  useModalFocusTrap(open && isOverlay, panelRef);

  /**
   * Swipe-down-to-close for the phone sheet (see `useSheetDismissGesture`). It
   * only arms at the panel's scroll top, so scrolling the settings still works.
   */
  const { offsetPx: sheetOffsetPx, isDragging: isDraggingSheet } =
    useSheetDismissGesture({
      enabled: open && isOverlay,
      onDismiss: dismissSheet,
      panelRef,
    });

  // Lock the page behind the sheet. Without this, a swipe anywhere on the sheet
  // or its backdrop scrolled the reader text underneath instead of moving the
  // sheet — the sheet is a modal, so the page must not move at all.
  useEffect(() => {
    if (!open || !isOverlay) return undefined;
    const { body } = document;
    const previousOverflow = body.style.overflow;
    body.style.overflow = "hidden";
    return () => {
      body.style.overflow = previousOverflow;
    };
  }, [isOverlay, open]);

  // Escape closes from anywhere; every dismissal returns focus to the trigger
  // so the keyboard is never left on `<body>`.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(true);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [close, open]);

  // An anchored popover dismisses on an outside press. The sheet instead uses
  // its backdrop, because it covers the viewport.
  useEffect(() => {
    if (!open || isOverlay) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [isOverlay, open]);

  // Move focus into the panel so the controls are reachable without a click.
  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  const sectionLabel = (label: string) => (
    <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
      {label}
    </p>
  );

  const body = (
    <div className="space-y-4">
      {sectionLabel("Playback")}
      {/* Speed first: it is the control people actually reach for mid-listen,
          and it used to occupy the playbar's scarcest space. */}
      <section className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
          Speed
        </p>
        <PlaybackSpeedControl
          onChange={onPlaybackRateChange}
          value={playbackRate}
        />
      </section>

      <section>
        <ToggleRow
          checked={settings.continuousPlay}
          description="When a job in a folder ends, open and play the next job."
          id={`${panelId}-continuous`}
          label="Continuous play"
          onChange={(continuousPlay) => onChange({ continuousPlay })}
        />
      </section>

      {sectionLabel("Reading")}

      {showConveyorControls ? (
        <section className="space-y-3">
          <RadioGroup<MotionMode>
            legend="Playback motion"
            name={`${panelId}-motion`}
            onChange={(motionMode) => onChange({ motionMode })}
            options={[
              { value: "auto", label: "Match system" },
              { value: "reduced", label: "Reduced" },
              { value: "always", label: "Always animate" },
            ]}
            value={settings.motionMode}
          />
          <ToggleRow
            checked={settings.showConveyor}
            description="The scrolling chunk strip under the main playbar."
            id={`${panelId}-conveyor`}
            label="Show chunk conveyor"
            onChange={(showConveyor) => onChange({ showConveyor })}
          />
          {settings.showConveyor ? (
            <RadioGroup<ConveyorWindowSize>
              legend="Chunks in view"
              name={`${panelId}-window`}
              onChange={(conveyorWindowSize) =>
                onChange({ conveyorWindowSize })
              }
              options={[
                { value: "auto", label: "Auto" },
                { value: 3, label: "3" },
                { value: 4, label: "4" },
                { value: 5, label: "5" },
              ]}
              value={settings.conveyorWindowSize}
            />
          ) : null}
        </section>
      ) : null}

      <section>
        <ToggleRow
          checked={settings.showChunkJumpButtons}
          description="A jump control on every chunk block in the text."
          id={`${panelId}-jump`}
          label="Show chunk jump buttons"
          onChange={(showChunkJumpButtons) =>
            onChange({ showChunkJumpButtons })
          }
        />
      </section>

      {sectionLabel("Library")}
      <section className="space-y-1.5 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
        <p>
          Play folder resumes at the first job you have not finished, then
          continuous play follows the folder's order.
        </p>
        <p className="flex flex-wrap gap-3">
          <Link
            className="text-[var(--amber)] underline-offset-2 hover:underline"
            to="/"
          >
            Open library
          </Link>
          <Link
            className="text-[var(--amber)] underline-offset-2 hover:underline"
            to="/trash"
          >
            Trash
          </Link>
        </p>
      </section>

      {sectionLabel("Keyboard")}
      <section>
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
          Keyboard shortcuts
        </p>
        <dl className="mt-1.5 space-y-1" data-testid="shortcut-guide">
          {playbackShortcutGuide(skipSteps).map((entry) => (
            <div
              className="flex items-baseline justify-between gap-3"
              key={entry.keys}
            >
              <dt className="font-mono text-[11px] text-[var(--ink-primary)]">
                {entry.keys}
              </dt>
              <dd className="text-right text-[11px] text-[var(--ink-secondary)]">
                {entry.action}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
          Skip steps
        </p>
        {/* Account-level (stored with the user), not device-local: the same
            listener gets the same transport in every browser. */}
        <NumberField
          description="Seconds the back control moves (← / J). Saved to your account."
          id={`${panelId}-skip-back`}
          label="Back"
          limits={{ min: SKIP_SECONDS_MIN, max: SKIP_SECONDS_MAX }}
          onChange={(backSeconds) => void saveSkipSteps({ backSeconds })}
          value={skipSteps.backSeconds}
        />
        <NumberField
          description="Seconds the forward control moves (→ / L). Saved to your account."
          id={`${panelId}-skip-forward`}
          label="Forward"
          limits={{ min: SKIP_SECONDS_MIN, max: SKIP_SECONDS_MAX }}
          onChange={(forwardSeconds) => void saveSkipSteps({ forwardSeconds })}
          value={skipSteps.forwardSeconds}
        />
      </section>

      <section className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
          Audio buffer
        </p>
        {/* How much audio the player keeps in memory, in chunks around the
            playhead: ahead is also the chapter hand-off preload, behind is what
            makes a skip back instant. Device-local, like the speed. */}
        <NumberField
          description="Chunks fetched and queued ahead of the playhead."
          id={`${panelId}-buffer-ahead`}
          label="Ahead"
          limits={PLAYBACK_BUFFER_LIMITS.aheadChunks}
          onChange={(aheadChunks) => onBufferChange({ aheadChunks })}
          value={buffer.aheadChunks}
        />
        <NumberField
          description="Played chunks kept behind the playhead for skips back."
          id={`${panelId}-buffer-behind`}
          label="Behind"
          limits={PLAYBACK_BUFFER_LIMITS.behindChunks}
          onChange={(behindChunks) => onBufferChange({ behindChunks })}
          value={buffer.behindChunks}
        />
      </section>

      <button
        className="w-full rounded-lg border border-[var(--line)] px-3 py-1.5 text-[11px] font-semibold text-[var(--ink-secondary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
        onClick={onReset}
        type="button"
      >
        Reset to defaults
      </button>
      {/* Which build this device is running. A PWA can keep serving its cached
          shell until the update prompt is accepted, so "it still behaves the
          same" is only answerable with this number. */}
      <p
        className="mt-2 text-center font-mono text-[10px] text-[var(--ink-secondary)]/70"
        data-testid="settings-build-id"
      >
        ReadFlow · build {buildId}
      </p>
    </div>
  );

  const dialog = open ? (
    <div
      aria-label="Reader settings"
      className={
        isOverlay
          ? "fixed inset-x-0 bottom-0 z-[70] max-h-[70vh] touch-pan-y overflow-y-auto overscroll-contain rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-2xl"
          : "absolute right-0 top-full z-50 mt-2 w-72 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-2xl"
      }
      aria-modal={isOverlay ? true : undefined}
      id={panelId}
      ref={panelRef}
      role="dialog"
      style={
        isOverlay
          ? {
              // `dvh` (when supported) tracks the URL bar collapsing; `70vh` above
              // is the fallback. The bottom padding clears the home indicator so
              // the last control is never under the system gesture area.
              maxHeight: "70dvh",
              paddingBottom: "max(1rem, env(safe-area-inset-bottom))",
              transform:
                sheetOffsetPx > 0
                  ? `translateY(${sheetOffsetPx}px)`
                  : undefined,
              // No easing while a finger is on it; ease back when released.
              transition: isDraggingSheet ? "none" : "transform 180ms ease-out",
            }
          : undefined
      }
      tabIndex={-1}
    >
      {isOverlay ? (
        /* Grabber — advertises that the sheet can be pulled down. */
        <div aria-hidden="true" className="mb-2 flex justify-center">
          <span className="h-1 w-10 rounded-full bg-[var(--ink-secondary)]/40" />
        </div>
      ) : null}

      <div className="mb-3 flex items-start justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
          Reader settings
        </h3>
        <button
          aria-label="Close settings"
          className="-mr-1 -mt-1 flex h-6 w-6 items-center justify-center rounded text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
          onClick={() => close(true)}
          type="button"
        >
          <svg
            aria-hidden="true"
            className="h-3.5 w-3.5"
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
      {body}
    </div>
  ) : null;

  // The sheet is portalled to <body> on purpose. Inline it would inherit the
  // sticky playbar wrapper's `z-30` stacking context, so the phone bottom dock
  // (z-40, a sibling at the root) painted over the sheet and cut off its bottom
  // controls — the reset button and shortcuts were unreachable. A portal puts the
  // modal above the whole app, which is what a modal sheet is supposed to be.
  const overlay =
    open && isOverlay ? (
      <>
        {/* Dismissal by backdrop is a mouse-only convenience: Escape closes from
            anywhere (see the keydown effect), the sheet has its own close button
            and a swipe-down gesture. Making the backdrop a focusable button
            would add a second "close" stop that duplicates them. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: see the backdrop comment above. */}
        <div
          // `touch-none overscroll-none`: a swipe that misses the sheet must not
          // scroll (or chain to) the page behind it.
          className="fixed inset-0 z-[60] touch-none overscroll-none bg-black/50"
          data-testid="reader-settings-backdrop"
          onClick={() => close(true)}
          style={{ opacity: sheetBackdropOpacity(sheetOffsetPx) }}
        />
        {dialog}
      </>
    ) : null;

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-controls={panelId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Reader settings"
        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber)]"
        onClick={() => setOpen((previous) => !previous)}
        ref={triggerRef}
        title="Reader settings"
        type="button"
      >
        {/* Gear icon */}
        <svg
          aria-hidden="true"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.8"
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.9.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.8 8.4l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9.6a1.7 1.7 0 0 0 1-1.5V4a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H22a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </svg>
      </button>

      {overlay ? createPortal(overlay, document.body) : dialog}
    </div>
  );
}
