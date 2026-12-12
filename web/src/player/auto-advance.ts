/** Same end tolerance the player uses for "reached the end". */
export const END_EPSILON_SECONDS = 0.5;

/**
 * True when `seconds` has reached the end of a job that is `durationSeconds`
 * long.
 *
 * This is deliberately about the **job's** end, not the end of the loaded
 * stream: a terminal job with a failed chunk in the middle stops at the gap,
 * and that is not the end of the document.
 */
export function isAtJobEnd(
  seconds: number,
  durationSeconds: number,
  /** How short of the end still counts. Encode/decode padding means an engine
   *  can stop a little before the summed chunk durations. */
  slackSeconds: number = END_EPSILON_SECONDS,
): boolean {
  return (
    durationSeconds > END_EPSILON_SECONDS &&
    seconds >= durationSeconds - slackSeconds
  );
}
