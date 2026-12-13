import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import {
  getUserSettings,
  type ReaderSettings,
  resolveAnimatedMotion,
  subscribeUserSettings,
} from "../state/user-settings";

/** The reader-relevant slice of the account's settings. */
export function useReaderSettings(): ReaderSettings {
  const settings = useSyncExternalStore(
    subscribeUserSettings,
    getUserSettings,
    getUserSettings,
  );
  return useMemo(
    () => ({
      motionMode: settings.motionMode,
      showConveyor: settings.showConveyor,
      showChunkJumpButtons: settings.showChunkJumpButtons,
      smartFollow: settings.smartFollow,
      conveyorWindowSize: settings.conveyorWindowSize,
      continuousPlay: settings.continuousPlay,
      playbackRate: settings.playbackRate,
    }),
    [
      settings.motionMode,
      settings.showConveyor,
      settings.showChunkJumpButtons,
      settings.smartFollow,
      settings.conveyorWindowSize,
      settings.continuousPlay,
      settings.playbackRate,
    ],
  );
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function currentPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** Live `prefers-reduced-motion` state, following OS changes. */
export function usePrefersReducedMotion(): boolean {
  const [prefersReduced, setPrefersReduced] = useState(
    currentPrefersReducedMotion,
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const handleChange = (event: MediaQueryListEvent) =>
      setPrefersReduced(event.matches);
    query.addEventListener("change", handleChange);
    setPrefersReduced(query.matches);
    return () => query.removeEventListener("change", handleChange);
  }, []);

  return prefersReduced;
}

/**
 * Whether playback visuals should animate, after combining the reader setting
 * with the OS preference. This is the single decision point the reader uses, so
 * "Auto" and an explicit override cannot drift apart.
 */
export function useReaderMotion(): "animated" | "reduced" {
  const { motionMode } = useReaderSettings();
  return resolveAnimatedMotion(motionMode, usePrefersReducedMotion());
}
