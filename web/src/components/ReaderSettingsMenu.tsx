import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { PlaybackSpeedControl } from "../features/reader/PlaybackSpeedControl";
import { usePlaybackBuffer } from "../hooks/usePlaybackBuffer";
import { playbackShortcutGuide } from "../hooks/usePlaybackShortcuts";
import { useSkipSteps } from "../hooks/useSkipSteps";
import { buildId } from "../lib/build-info";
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
import { Dialog, DialogSection } from "./dialog";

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
  /**
   * Only render controls whose feature exists. Keeps the panel from offering a
   * switch that does nothing while a feature is still landing.
   */
  showConveyorControls: boolean;
}

/* ── Small building blocks ────────────────────────────────── */

/**
 * A switch-shaped checkbox.
 *
 * The `<input>` is a real checkbox laid transparently over the track: native
 * checkbox semantics (label association, keyboard, `aria-describedby`) with the
 * custom look, and no `role="switch"` re-implementation to keep in sync.
 */
function ToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const descriptionId = `${id}-description`;
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label
          className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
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
      <span className="relative mt-0.5 flex h-5 w-9 shrink-0 items-center">
        <input
          aria-describedby={description ? descriptionId : undefined}
          checked={checked}
          className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
          id={id}
          onChange={(event) => onChange(event.target.checked)}
          type="checkbox"
        />
        <span
          aria-hidden="true"
          className="h-5 w-9 rounded-full bg-[var(--track)] transition-colors peer-checked:bg-[var(--amber)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--amber)]"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-4"
        />
      </span>
    </div>
  );
}

/**
 * Read a draft into a setting value, or null when it is not a usable number.
 *
 * Shared by the commit handler and the unmount flush so a typed value means the
 * same thing in both places. Clamping here (rather than trusting the store) is
 * what shows the user the value that was actually accepted.
 */
function parseNumberDraft(
  text: string,
  limits: { min: number; max: number },
): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(limits.max, Math.max(limits.min, Math.round(parsed)));
}

/**
 * A clamped number field for the transport and streaming window.
 *
 * The input owns a draft string, so it can be emptied or half-typed while the
 * committed value stays put: the setting changes on blur, Enter, or when the
 * dialog unmounts (which is how Escape and a backdrop press close it, without
 * ever firing a blur). Leaving it blank (or with something unparseable)
 * restores the last committed number instead of silently snapping to the
 * minimum, which is what a write-through input did when its empty string became
 * `0`.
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
  const [draft, setDraft] = useState(() => String(value));
  const committedRef = useRef(value);

  // Follow the committed value when it changes anywhere else (reset, an async
  // store round-trip), without clobbering text that is still being typed.
  if (value !== committedRef.current) {
    committedRef.current = value;
    setDraft(String(value));
  }

  const commit = useCallback(() => {
    const next = parseNumberDraft(draft, limits);
    if (next === null) {
      // Empty or unparseable: put the last committed number back.
      setDraft(String(value));
      return;
    }
    // Show the clamped number even when the store already holds it.
    setDraft(String(next));
    if (next !== value) onChange(next);
  }, [draft, limits, onChange, value]);

  // Closing the dialog (Escape, backdrop, the X) can unmount the field without a
  // blur, so flush the draft on the way out instead of losing the edit.
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => () => commitRef.current(), []);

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
          className="text-[11px] leading-snug text-[var(--ink-secondary)]"
          id={`${id}-description`}
        >
          {description}
        </p>
      </div>
      <input
        aria-describedby={`${id}-description`}
        className="w-16 shrink-0 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-2 py-1.5 text-right font-mono text-xs tabular-nums text-[var(--ink-primary)] transition-colors focus:border-[var(--amber)] focus:outline-none"
        id={id}
        max={limits.max}
        min={limits.min}
        onBlur={commit}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        type="number"
        value={draft}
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

/**
 * Radio options rendered as a row of chips.
 *
 * The native radios stay in the DOM (`sr-only`), so arrow-key behaviour, label
 * association and `getByLabelText` all keep working; only the skin is custom.
 */
function RadioGroup<T extends string | number>({
  legend,
  name,
  value,
  options,
  onChange,
}: RadioGroupProps<T>) {
  return (
    <fieldset>
      <legend className="text-[11px] font-medium text-[var(--ink-secondary)]">
        {legend}
      </legend>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {options.map((option) => (
          <label
            className="flex cursor-pointer items-center rounded-full border border-[var(--line)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-secondary)]/40 has-checked:border-[var(--amber)] has-checked:bg-[var(--amber-soft)] has-checked:text-[var(--amber)]"
            key={String(option.value)}
          >
            <input
              checked={value === option.value}
              className="sr-only"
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

/* ── Icons ────────────────────────────────────────────────── */

function GearIcon() {
  return (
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
  );
}

/* ── Component ────────────────────────────────────────────── */

/**
 * Reader settings.
 *
 * A gear trigger that opens the shared `Dialog`. The same centered modal is
 * used at every width, so the controls, labels and persistence cannot diverge.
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const close = useCallback(() => setOpen(false), []);

  return (
    <div>
      <button
        aria-controls={panelId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Reader settings"
        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber)]"
        onClick={() => setOpen(true)}
        ref={triggerRef}
        title="Reader settings"
        type="button"
      >
        <GearIcon />
      </button>

      <Dialog
        closeLabel="Close settings"
        description="Playback, reading and shortcut preferences."
        footer={
          <>
            {/* Which build this device is running. A PWA can keep serving its
                cached shell until the update prompt is accepted, so "it still
                behaves the same" is only answerable with this number. */}
            <p
              className="font-mono text-[10px] text-[var(--ink-secondary)]/70"
              data-testid="settings-build-id"
            >
              ReadFlow · build {buildId}
            </p>
            <button
              className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-[11px] font-semibold text-[var(--ink-secondary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
              onClick={onReset}
              type="button"
            >
              Reset to defaults
            </button>
          </>
        }
        icon={<GearIcon />}
        id={panelId}
        onClose={close}
        open={open}
        returnFocusRef={triggerRef}
        size="lg"
        testId="reader-settings"
        title="Reader settings"
      >
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <DialogSection className="sm:col-span-2" title="Playback">
            {/* Speed first: it is the control people actually reach for
                mid-listen, and it used to occupy the playbar's scarcest space. */}
            <PlaybackSpeedControl
              onChange={onPlaybackRateChange}
              value={playbackRate}
            />
            <div className="border-t border-[var(--line)] pt-3">
              <ToggleRow
                checked={settings.continuousPlay}
                description="When a job in a folder ends, open and play the next job."
                id={`${panelId}-continuous`}
                label="Continuous play"
                onChange={(continuousPlay) => onChange({ continuousPlay })}
              />
            </div>
          </DialogSection>

          <DialogSection title="Reading">
            {showConveyorControls ? (
              <>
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
              </>
            ) : null}
            <ToggleRow
              checked={settings.showChunkJumpButtons}
              description="A jump control on every chunk block in the text."
              id={`${panelId}-jump`}
              label="Show chunk jump buttons"
              onChange={(showChunkJumpButtons) =>
                onChange({ showChunkJumpButtons })
              }
            />
          </DialogSection>

          <DialogSection title="Transport">
            {/* Account-level (stored with the user), not device-local: the same
                listener gets the same transport in every browser. */}
            <NumberField
              description="How far the back control moves (← / J). Saved to your account."
              id={`${panelId}-skip-back`}
              label="Skip back"
              limits={{ min: SKIP_SECONDS_MIN, max: SKIP_SECONDS_MAX }}
              onChange={(backSeconds) => void saveSkipSteps({ backSeconds })}
              value={skipSteps.backSeconds}
            />
            <NumberField
              description="How far the forward control moves (→ / L). Saved to your account."
              id={`${panelId}-skip-forward`}
              label="Skip forward"
              limits={{ min: SKIP_SECONDS_MIN, max: SKIP_SECONDS_MAX }}
              onChange={(forwardSeconds) =>
                void saveSkipSteps({ forwardSeconds })
              }
              value={skipSteps.forwardSeconds}
            />
            <div className="border-t border-[var(--line)] pt-3">
              {/* How much audio the player keeps in memory, in chunks around the
                  playhead: ahead is also the chapter hand-off preload, behind is
                  what makes a skip back instant. Device-local, like the speed. */}
              <NumberField
                description="Chunks fetched and queued ahead of the playhead."
                id={`${panelId}-buffer-ahead`}
                label="Buffer ahead"
                limits={PLAYBACK_BUFFER_LIMITS.aheadChunks}
                onChange={(aheadChunks) => onBufferChange({ aheadChunks })}
                value={buffer.aheadChunks}
              />
            </div>
            <NumberField
              description="Played chunks kept behind the playhead for skips back."
              id={`${panelId}-buffer-behind`}
              label="Buffer behind"
              limits={PLAYBACK_BUFFER_LIMITS.behindChunks}
              onChange={(behindChunks) => onBufferChange({ behindChunks })}
              value={buffer.behindChunks}
            />
          </DialogSection>

          <DialogSection title="Keyboard">
            <dl className="space-y-1.5" data-testid="shortcut-guide">
              {playbackShortcutGuide(skipSteps).map((entry) => (
                <div
                  className="flex items-baseline justify-between gap-3"
                  key={entry.keys}
                >
                  <dt className="shrink-0 rounded border border-[var(--line)] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-primary)]">
                    {entry.keys}
                  </dt>
                  <dd className="text-right text-[11px] text-[var(--ink-secondary)]">
                    {entry.action}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="border-t border-[var(--line)] pt-3 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
              Shortcuts work anywhere on the reader page, not only while the
              controls have focus.
            </p>
          </DialogSection>

          <DialogSection title="Library">
            <p className="text-[11px] leading-relaxed text-[var(--ink-secondary)]">
              Play folder resumes at the first job you have not finished, then
              continuous play follows the folder's order.
            </p>
            <div className="flex flex-wrap gap-3 text-[11px]">
              <Link
                className="rounded-lg border border-[var(--line)] px-2.5 py-1 font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
                to="/"
              >
                Open library
              </Link>
              <Link
                className="rounded-lg border border-[var(--line)] px-2.5 py-1 font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
                to="/trash"
              >
                Trash
              </Link>
            </div>
          </DialogSection>
        </div>
      </Dialog>
    </div>
  );
}
