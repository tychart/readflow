/**
 * Geometry for the reader's optional smart-follow mode.
 *
 * The playhead is kept within a comfortable reading band rather than pinned to
 * one exact point on every playback tick. That prevents a long chunk from
 * causing constant micro-scrolls while still keeping the spoken text visible.
 */
export interface FollowScrollTargetInput {
  /** Document-coordinate top and rendered height of the active chunk. */
  chunkTop: number;
  chunkHeight: number;
  /** Playback's approximate position within the active chunk, from 0 to 1. */
  progress: number;
  /** Current document scroll offset and viewport height. */
  scrollY: number;
  viewportHeight: number;
  /** Screen regions occupied by fixed/sticky reader controls. */
  topInset: number;
  bottomInset: number;
  /** The active chunk just changed, so re-centre instead of only checking. */
  forceAlign: boolean;
}

const TARGET_RATIO = 0.38;
const SAFE_TOP_RATIO = 0.18;
const SAFE_BOTTOM_RATIO = 0.82;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Return a document scroll target when the current spoken point has moved out
 * of the readable band, or `null` when no scroll is needed.
 *
 * The spoken point is the proportional position **inside** the block, not its
 * top. Reading speed is not uniform across a block, so the position is only an
 * approximation — but it is the only information available, and it is what
 * makes "show me where I am" land on the sentence being spoken instead of the
 * start of a chunk that may be several screens tall.
 */
export function followScrollTarget({
  chunkTop,
  chunkHeight,
  progress,
  scrollY,
  viewportHeight,
  topInset,
  bottomInset,
  forceAlign,
}: FollowScrollTargetInput): number | null {
  const readableTop = scrollY + Math.max(0, topInset);
  const readableBottom =
    scrollY + Math.max(topInset, viewportHeight - bottomInset);
  const readableHeight = readableBottom - readableTop;
  if (readableHeight <= 0 || chunkHeight <= 0) return null;

  const spokenPoint = chunkTop + chunkHeight * clampUnit(progress);
  const safeTop = readableTop + readableHeight * SAFE_TOP_RATIO;
  const safeBottom = readableTop + readableHeight * SAFE_BOTTOM_RATIO;

  if (!forceAlign && spokenPoint >= safeTop && spokenPoint <= safeBottom) {
    return null;
  }

  return Math.max(0, spokenPoint - readableHeight * TARGET_RATIO - topInset);
}
