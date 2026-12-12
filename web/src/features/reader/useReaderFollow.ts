import {
  type RefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";

import { followScrollTarget } from "./reader-follow";

interface UseReaderFollowOptions {
  enabled: boolean;
  activeChunkIndex: number | null;
  /** Position within the active chunk, normalized to 0–1. */
  activeChunkProgress: number;
  chunkRefs: RefObject<Map<number, HTMLDivElement>>;
  chromeRef: RefObject<HTMLDivElement | null>;
  bottomInset: number;
  motion: "animated" | "reduced";
  onPause: () => void;
}

// A small tolerance absorbs sub-pixel scroll positions.
const SCROLL_TARGET_TOLERANCE_PX = 2;

/**
 * Consecutive animation frames without any movement that count as "the scroll
 * ended". Measured in frames rather than milliseconds on purpose: the only
 * signal that matters is that the page has stopped reporting a new position.
 */
const SETTLE_QUIET_FRAMES = 2;

/** Give up waiting for a movement after ~3s, so the latch can never stick. */
const SETTLE_MAX_FRAMES = 180;

/**
 * Distances longer than this many viewports are jumped rather than animated.
 *
 * A book-length correction takes seconds to interpolate and reads as a slow
 * scroll instead of "show me where I am"; an instant step also lets the
 * browser resolve the skipped-content estimates far faster, so the whole jump
 * settles in a couple of frames. Short corrections keep the smooth animation,
 * which is what makes following feel calm while reading.
 */
const ANIMATED_JUMP_MAX_VIEWPORTS = 1.5;

/**
 * How many automatic corrections one follow movement may chain together.
 *
 * Chunk blocks use `content-visibility: auto`, so their measured height is an
 * estimate until they have been on screen. A long jump therefore measures a
 * different document height than it ends up with (`contain-intrinsic-size`
 * remembers real heights), and the corrected measurement puts the target
 * somewhere else. Re-measuring after each landing converges in a couple of
 * steps; the cap bounds a layout that never settles.
 */
export const MAX_FOLLOW_STEPS = 8;

const SCROLL_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

function isReaderControl(event: KeyboardEvent): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      "input, select, textarea, [contenteditable=true], [role=dialog]",
    ),
  );
}

function boundedScrollTarget(target: number): number {
  const scrollingElement =
    document.scrollingElement ?? document.documentElement;
  const maxScroll = Math.max(
    0,
    scrollingElement.scrollHeight - window.innerHeight,
  );
  return Math.min(maxScroll, Math.max(0, target));
}

/**
 * Keep the current spoken point in a comfortable viewport band while follow is
 * enabled. Direct user scroll intent always pauses the mode; listening never
 * has to compete with reading ahead.
 *
 * Follow is a converging loop: scroll, let the page come to rest, measure
 * again. One movement is never retargeted while it is in flight, and the
 * re-measurement is triggered by the page actually stopping — not by a timer —
 * so a paused reader finishes its jump instead of needing the button toggled.
 */
export function useReaderFollow({
  enabled,
  activeChunkIndex,
  activeChunkProgress,
  chunkRefs,
  chromeRef,
  bottomInset,
  motion,
  onPause,
}: UseReaderFollowOptions): void {
  const previousActiveChunkRef = useRef<number | null>(null);
  const pendingAutoScrollTargetRef = useRef<number | null>(null);
  const chainedStepsRef = useRef(0);
  const settleFrameRef = useRef(0);
  // Dispatching a counter re-runs the evaluation below with fresh layout. The
  // settle watcher owns that signal, so the effect stays declarative.
  const [settleCount, noteSettled] = useReducer(
    (count: number) => count + 1,
    0,
  );

  useEffect(
    () => () => window.cancelAnimationFrame(settleFrameRef.current),
    [],
  );

  /** Watch the page until it stops moving, then re-measure it exactly once. */
  const watchForSettle = useCallback(() => {
    const target = pendingAutoScrollTargetRef.current;
    if (target === null) return;

    window.cancelAnimationFrame(settleFrameRef.current);
    let lastScrollY = window.scrollY;
    let quietFrames = 0;
    let watchedFrames = 0;

    const settle = () => {
      pendingAutoScrollTargetRef.current = null;
      noteSettled();
    };

    const watch = () => {
      // A newer movement (or follow being switched off) owns the latch now.
      if (pendingAutoScrollTargetRef.current !== target) return;

      const scrollY = window.scrollY;
      watchedFrames += 1;
      if (scrollY === lastScrollY) {
        quietFrames += 1;
      } else {
        lastScrollY = scrollY;
        quietFrames = 0;
      }

      if (
        quietFrames >= SETTLE_QUIET_FRAMES ||
        watchedFrames > SETTLE_MAX_FRAMES
      ) {
        settle();
        return;
      }
      settleFrameRef.current = window.requestAnimationFrame(watch);
    };

    settleFrameRef.current = window.requestAnimationFrame(watch);
  }, []);

  useEffect(() => {
    if (!enabled || activeChunkIndex === null) {
      previousActiveChunkRef.current = null;
      pendingAutoScrollTargetRef.current = null;
      chainedStepsRef.current = 0;
      return;
    }

    const chunk = chunkRefs.current.get(activeChunkIndex);
    if (!chunk) return;

    // Remember the latest chunk even while a prior movement settles. When the
    // lock lifts, the normal readable-band check selects one destination for
    // the current playhead instead of queueing stale chunk jumps.
    const chunkChanged =
      previousActiveChunkRef.current !== null &&
      previousActiveChunkRef.current !== activeChunkIndex;
    previousActiveChunkRef.current = activeChunkIndex;
    if (chunkChanged) chainedStepsRef.current = 0;
    if (pendingAutoScrollTargetRef.current !== null) return;

    const chunkRect = chunk.getBoundingClientRect();
    const chromeBottom = chromeRef.current?.getBoundingClientRect().bottom ?? 0;
    const target = followScrollTarget({
      chunkTop: chunkRect.top + window.scrollY,
      chunkHeight: chunkRect.height,
      progress: activeChunkProgress,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight,
      topInset: Math.max(0, chromeBottom),
      bottomInset,
      forceAlign: chunkChanged,
    });
    const boundedTarget = target === null ? null : boundedScrollTarget(target);
    const remaining =
      boundedTarget === null ? 0 : Math.abs(window.scrollY - boundedTarget);

    if (boundedTarget === null || remaining <= SCROLL_TARGET_TOLERANCE_PX) {
      chainedStepsRef.current = 0;
      return;
    }
    if (chainedStepsRef.current >= MAX_FOLLOW_STEPS) return;

    chainedStepsRef.current += 1;
    const shouldAnimate =
      motion !== "reduced" &&
      remaining <= window.innerHeight * ANIMATED_JUMP_MAX_VIEWPORTS;

    // The destination is recorded even for an instant jump, so the same settle
    // path re-measures the page afterwards.
    pendingAutoScrollTargetRef.current = boundedTarget;
    window.scrollTo({
      top: boundedTarget,
      behavior: shouldAnimate ? "smooth" : "auto",
    });
    watchForSettle();
  }, [
    activeChunkIndex,
    activeChunkProgress,
    bottomInset,
    chromeRef,
    chunkRefs,
    enabled,
    motion,
    settleCount,
    watchForSettle,
  ]);

  useEffect(() => {
    if (!enabled) return;
    // A mobile URL bar collapsing or an orientation change resizes the viewport
    // without scrolling, which moves the readable band under the reader. Resize
    // arrives in bursts, so coalesce to one evaluation per frame.
    let frameId = 0;
    const schedule = () => {
      if (frameId) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        noteSettled();
      });
    };
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("resize", schedule);
      window.cancelAnimationFrame(frameId);
    };
  }, [enabled, noteSettled]);

  useEffect(() => {
    if (!enabled) return;

    // Programmatic scrolls do not create wheel/touch/key input events. Listening
    // here (instead of `scroll`) means our own smooth scroll never deactivates
    // following, while user input stops it before the page can fight back. A
    // moving touch, rather than a touch start, leaves ordinary button taps alone.
    const pauseForManualNavigation = () => onPause();
    const pauseForKeyNavigation = (event: KeyboardEvent) => {
      if (!isReaderControl(event) && SCROLL_KEYS.has(event.key)) onPause();
    };

    window.addEventListener("wheel", pauseForManualNavigation, {
      passive: true,
    });
    window.addEventListener("touchmove", pauseForManualNavigation, {
      passive: true,
    });
    window.addEventListener("keydown", pauseForKeyNavigation);
    return () => {
      window.removeEventListener("wheel", pauseForManualNavigation);
      window.removeEventListener("touchmove", pauseForManualNavigation);
      window.removeEventListener("keydown", pauseForKeyNavigation);
    };
  }, [enabled, onPause]);
}
