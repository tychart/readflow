import { useCallback, useId, useRef, useState } from "react";

import { ReaderSettingsSections } from "../features/reader/ReaderSettingsSections";
import { buildId } from "../lib/build-info";
import type { ReaderSettings } from "../state/user-settings";
import { Dialog } from "./dialog";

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

/**
 * Reader settings.
 *
 * A gear trigger that opens the shared `Dialog`, whose body is the same
 * `ReaderSettingsSections` the settings page renders. The same centered modal
 * is used at every width, so the controls and persistence cannot diverge.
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
        <ReaderSettingsSections
          idPrefix={panelId}
          onChange={onChange}
          onPlaybackRateChange={onPlaybackRateChange}
          playbackRate={playbackRate}
          settings={settings}
          showConveyorControls={showConveyorControls}
          showLibraryLinks
        />
      </Dialog>
    </div>
  );
}
