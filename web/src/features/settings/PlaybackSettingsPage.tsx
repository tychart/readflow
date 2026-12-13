import { useCallback } from "react";

import { useReaderSettings } from "../../hooks/useReaderSettings";
import { useUserSettings } from "../../hooks/useUserSettings";
import { buildId } from "../../lib/build-info";
import { usePlayerStore } from "../../player/player-store";
import {
  resetUserSettingsOnServer,
  saveUserSettings,
} from "../../state/user-settings";
import { ReaderSettingsSections } from "../reader/ReaderSettingsSections";

/**
 * "Job playback": the same controls the reader's settings dialog exposes,
 * edited as a page and stored on the account.
 */
export function PlaybackSettingsPage() {
  const settings = useUserSettings();
  const readerSettings = useReaderSettings();
  const hasPlayer = usePlayerStore((state) => state.job !== null);
  const playerRate = usePlayerStore((state) => state.playbackRate);
  const setPlaybackRate = usePlayerStore((state) => state.setPlaybackRate);
  // The player owns the live rate while a chapter is open; otherwise the
  // stored preference is the value this page shows.
  const playbackRate = hasPlayer ? playerRate : settings.playbackRate;

  const changeSettings = useCallback(
    (patch: Parameters<typeof saveUserSettings>[0]) => {
      void saveUserSettings(patch);
    },
    [],
  );

  const changePlaybackRate = useCallback(
    (rate: number) => {
      setPlaybackRate(rate);
      void saveUserSettings({ playbackRate: rate });
    },
    [setPlaybackRate],
  );

  const reset = useCallback(() => {
    setPlaybackRate(1);
    void resetUserSettingsOnServer();
  }, [setPlaybackRate]);

  return (
    <div className="space-y-5">
      <header>
        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--ink-secondary)]">
          Settings
        </p>
        <h1 className="mt-1 text-2xl font-semibold text-[var(--ink-primary)]">
          Job playback
        </h1>
        <p className="mt-1 max-w-prose text-xs leading-relaxed text-[var(--ink-secondary)]">
          These preferences belong to your account, so they follow you into the
          reader on every device. The buffer sizes are the exception: they
          depend on this device's memory and stay local.
        </p>
      </header>

      <ReaderSettingsSections
        idPrefix="settings-playback"
        onChange={changeSettings}
        onPlaybackRateChange={changePlaybackRate}
        playbackRate={playbackRate}
        settings={readerSettings}
        showConveyorControls
      />

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4">
        <p className="font-mono text-[10px] text-[var(--ink-secondary)]/70">
          ReadFlow · build {buildId}
        </p>
        <button
          className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-[11px] font-semibold text-[var(--ink-secondary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
          onClick={reset}
          type="button"
        >
          Reset to defaults
        </button>
      </footer>
    </div>
  );
}
