import { VoiceLibraryPanel } from "../voices/VoiceLibraryPanel";

/** "Voice management": one account's reference voices. */
export function VoicesSettingsPage() {
  return (
    <div className="space-y-5">
      <header>
        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--ink-secondary)]">
          Settings
        </p>
        <h1 className="mt-1 text-2xl font-semibold text-[var(--ink-primary)]">
          Voices
        </h1>
        <p className="mt-1 max-w-prose text-xs leading-relaxed text-[var(--ink-secondary)]">
          Manage the voices this account can narrate with, and choose which
          models each one may be used with.
        </p>
      </header>
      <VoiceLibraryPanel />
    </div>
  );
}
