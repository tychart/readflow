import { Link } from "react-router-dom";

import { useReaderSettings } from "../hooks/useReaderSettings";
import { formatClock } from "../lib/format";
import { useNowPlaying } from "./now-playing";
import {
  pausePlaybackIntent,
  resumePlayback,
  skipPlaybackBy,
} from "./transport";

/**
 * The now-playing bar for every route that is not the reader.
 *
 * It describes **the chapter the player has open**, never "the page you are
 * on": browsing the library (or another chapter's page) must show what is
 * actually playing, labelled with its name. The reader's own playbar is the
 * same surface with more controls; this is the compact one.
 */
export function MiniPlayer() {
  const now = useNowPlaying();
  const { skipBackSeconds, skipForwardSeconds } = useReaderSettings();

  if (!now.jobId) return null;

  const position = Math.min(
    Math.max(0, now.playheadSeconds),
    Math.max(now.durationSeconds, 1),
  );
  const percentage = Math.min(
    100,
    Math.max(0, (position / Math.max(now.durationSeconds, position, 1)) * 100),
  );
  const isActive = now.playIntent || now.isPlaying;

  return (
    <aside
      aria-label="Now playing"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-[var(--line)] bg-[var(--surface)]/95 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-[0_-8px_24px_rgba(0,0,0,0.18)] backdrop-blur"
    >
      <div className="mx-auto flex w-full max-w-7xl items-center gap-2 sm:gap-3">
        <button
          aria-label={isActive ? "Pause" : "Play"}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--amber)] text-[var(--canvas)] transition hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber)]"
          onClick={() => {
            if (isActive) pausePlaybackIntent();
            else resumePlayback();
          }}
          type="button"
        >
          {now.isLoadingAudio || now.isWaitingForData ? (
            <span
              aria-hidden="true"
              className="h-4 w-4 animate-spin rounded-full border-2 border-[var(--canvas)] border-t-transparent"
            />
          ) : isActive ? (
            <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16">
              <rect fill="currentColor" height="12" width="4" x="3" y="2" />
              <rect fill="currentColor" height="12" width="4" x="9" y="2" />
            </svg>
          ) : (
            <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16">
              <path d="M4 2.5v11l9-5.5-9-5.5Z" fill="currentColor" />
            </svg>
          )}
        </button>

        <button
          aria-label={`Back ${skipBackSeconds} seconds`}
          className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--ink-secondary)] transition hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)] sm:flex"
          onClick={() => skipPlaybackBy(-skipBackSeconds)}
          type="button"
        >
          −{skipBackSeconds}
        </button>

        <Link
          className="min-w-0 flex-1 rounded-lg px-1 py-1 transition hover:bg-[var(--hover-bg)]"
          data-testid="mini-player"
          to={`/jobs/${now.jobId}`}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[10px] font-semibold tracking-wider text-[var(--ink-secondary)] uppercase">
              Now playing
            </span>
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--ink-secondary)]">
              {formatClock(position)}
              {now.durationSeconds > 0
                ? ` / ${formatClock(now.durationSeconds)}`
                : null}
            </span>
          </div>
          <div
            className="truncate text-sm font-medium text-[var(--ink-primary)]"
            data-testid="mini-player-title"
            title={now.title ?? undefined}
          >
            {now.title ?? "Untitled job"}
          </div>
          <div
            aria-hidden="true"
            className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[var(--hover-bg)]"
          >
            <div
              className="h-full rounded-full bg-[var(--amber)] transition-[width] duration-500"
              style={{ width: `${percentage}%` }}
            />
          </div>
        </Link>

        <button
          aria-label={`Forward ${skipForwardSeconds} seconds`}
          className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--ink-secondary)] transition hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)] sm:flex"
          onClick={() => skipPlaybackBy(skipForwardSeconds)}
          type="button"
        >
          +{skipForwardSeconds}
        </button>
      </div>
    </aside>
  );
}
