/**
 * Transport presentation state.
 *
 * The same play/pause button appears in the top playbar and in the phone bottom
 * dock, so the rules for what it says and whether it spins live here once rather
 * than being re-derived per surface.
 */

export interface TransportState {
  isAutoplayBlocked: boolean;
  isJobTerminal: boolean;
  /**
   * The client is still fetching/priming the audio the listener asked for (a
   * pending seek, or a stream that has not opened yet). Separate from
   * `isWaitingForData`, which means the producer has not rendered far enough.
   */
  isLoadingAudio: boolean;
  isPlaying: boolean;
  isWaitingForData: boolean;
  playIntent: boolean;
}

/** Accessible name and icon choice for the play/pause button. */
export function resolvePlayButtonLabel({
  isAutoplayBlocked,
  playIntent,
}: Pick<TransportState, "isAutoplayBlocked" | "playIntent">):
  | "Play"
  | "Pause"
  | "Resume" {
  if (isAutoplayBlocked) return "Resume";
  return playIntent ? "Pause" : "Play";
}

/** True while the play button should show a spinner instead of an icon. */
export function resolveShowSpinner({
  isAutoplayBlocked,
  isLoadingAudio,
  isPlaying,
  isWaitingForData,
  playIntent,
}: Omit<TransportState, "isJobTerminal">): boolean {
  // "Waiting for data" is producer starvation, which only matters while the
  // listener wants to play. Leaving it to drive the spinner after a pause was a
  // stuck "loading" play button after pausing during a stall. A client-side
  // fetch the listener asked for (a seek or a reopen) still shows, because that
  // one really is about to produce audio.
  if (!playIntent) return isLoadingAudio;
  return (
    isLoadingAudio || (!isAutoplayBlocked && !isPlaying) || isWaitingForData
  );
}

export interface PlayerStateInput extends TransportState {
  renderedDurationSeconds: number;
  displayTimeSeconds: number;
  displayDurationSeconds: number;
}

/** The status pill's text, e.g. "Playing" / "Buffering…" / "Ready". */
export function resolvePlayerStateLabel(state: PlayerStateInput): string {
  if (state.isAutoplayBlocked) return "Playback blocked by browser";
  if (
    state.isJobTerminal &&
    state.renderedDurationSeconds > 0 &&
    state.displayTimeSeconds >= state.displayDurationSeconds
  ) {
    return "Playback complete";
  }
  if (state.isPlaying && !state.isLoadingAudio) return "Playing";
  // "Loading audio…" is about fetching/buffering audio this client asked for.
  // With nothing rendered yet there is nothing to load, and "Preparing
  // stream…" is the honest copy (the producer has not emitted a chunk).
  if (state.isLoadingAudio && state.renderedDurationSeconds > 0)
    return "Loading audio…";
  if (state.playIntent && state.isWaitingForData) return "Buffering…";
  if (
    state.playIntent &&
    !state.isPlaying &&
    state.renderedDurationSeconds <= 0
  ) {
    return "Preparing stream…";
  }
  if (state.playIntent) return "Starting…";
  return "Ready";
}

/**
 * How long playback can wait for new audio before we call the producer stalled.
 * Long enough to not fire on a single slow batch, short enough to be useful.
 */
export const RENDERING_STALL_SECONDS = 25;

export interface RenderStallInput {
  isJobTerminal: boolean;
  playIntent: boolean;
  isWaitingForData: boolean;
}

/**
 * True when the player wants audio, is starved, and none has arrived for a
 * while. A terminal (completed/failed) job never "stalls" — it is simply done.
 * `secondsSinceChunk` is null when no chunk has ever arrived.
 */
export function isRenderingStalled(
  state: RenderStallInput,
  secondsSinceChunk: number | null,
): boolean {
  if (state.isJobTerminal) return false;
  if (!state.playIntent) return false;
  if (!state.isWaitingForData) return false;
  return (
    secondsSinceChunk !== null && secondsSinceChunk >= RENDERING_STALL_SECONDS
  );
}
