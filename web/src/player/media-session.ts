/**
 * OS media integration: the lock screen and notification shade.
 *
 * On a phone this is what makes the app behave like a native audiobook player:
 * the chapter name is visible without unlocking, play/pause works from a
 * headset or steering wheel, and the next/previous chapter can be triggered
 * without touching the screen.
 *
 * It also matters for reliability, not just polish. A page that owns an active
 * media session is unmistakably "background media" to the OS, which is the
 * state in which a browser keeps the renderer running instead of freezing it.
 *
 * Everything here degrades to a no-op: `navigator.mediaSession` is absent in
 * jsdom and old browsers, `MediaMetadata` is missing in some of them too, and
 * `setActionHandler` throws for actions an engine does not implement.
 */

export interface NowPlayingState {
  title: string;
  /** Total job duration in seconds; `0` when it is not known yet. */
  durationSeconds: number;
  /** Playhead in job-timeline seconds. */
  positionSeconds: number;
  playbackRate: number;
  isPlaying: boolean;
}

export interface NowPlayingCommands {
  play(): void;
  pause(): void;
  next(): void;
  previous(): void;
}

let commands: NowPlayingCommands | null = null;
let publishedTitle: string | null = null;

function mediaSession(): MediaSession | null {
  if (typeof navigator === "undefined") return null;
  return navigator.mediaSession ?? null;
}

function setHandler(action: MediaSessionAction, handler: (() => void) | null) {
  const session = mediaSession();
  if (!session) return;
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Engines reject actions they do not implement (and older ones reject
    // `null`). Nothing to do: the remaining controls still work.
  }
}

/**
 * Install the transport commands the OS may invoke, or clear them when there is
 * nothing to control (signed out, no job open).
 *
 * Actions this app does not implement are registered as `null` so the OS does
 * not show dead controls.
 */
export function registerNowPlayingCommands(
  next: NowPlayingCommands | null,
): void {
  commands = next;
  const invoke = (run: (current: NowPlayingCommands) => void) => () => {
    if (commands) run(commands);
  };

  setHandler("play", next ? invoke((current) => current.play()) : null);
  setHandler("pause", next ? invoke((current) => current.pause()) : null);
  setHandler("nexttrack", next ? invoke((current) => current.next()) : null);
  setHandler(
    "previoustrack",
    next ? invoke((current) => current.previous()) : null,
  );
  setHandler("seekbackward", null);
  setHandler("seekforward", null);
  setHandler("seekto", null);
  setHandler("stop", null);
}

/** Publish what is playing, and where, to the OS. */
export function publishNowPlaying(state: NowPlayingState): void {
  const session = mediaSession();
  if (!session) return;

  if (typeof MediaMetadata !== "undefined" && state.title !== publishedTitle) {
    publishedTitle = state.title;
    session.metadata = new MediaMetadata({
      title: state.title,
      artist: "ReadFlow",
    });
  }
  session.playbackState = state.isPlaying ? "playing" : "paused";

  if (state.durationSeconds > 0) {
    try {
      session.setPositionState({
        duration: state.durationSeconds,
        playbackRate: state.playbackRate > 0 ? state.playbackRate : 1,
        position: Math.min(
          Math.max(0, state.positionSeconds),
          state.durationSeconds,
        ),
      });
    } catch {
      // The position is cosmetic: a rejected value must not break playback.
    }
  }
}

/** Drop the media session's metadata and controls. */
export function clearNowPlaying(): void {
  registerNowPlayingCommands(null);
  publishedTitle = null;
  const session = mediaSession();
  if (!session) return;
  session.metadata = null;
  session.playbackState = "none";
}
