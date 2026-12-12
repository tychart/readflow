import { useSyncExternalStore } from "react";

import {
  getPlaybackBuffer,
  type PlaybackBufferSettings,
  subscribePlaybackBuffer,
} from "../state/playback-buffer";

/**
 * The device-local streaming window (chunks ahead / chunks behind).
 *
 * A hook rather than a constant so changing it applies immediately: the player
 * re-reads it while filling and evicting, and the settings panel writes it.
 */
export function usePlaybackBuffer(): PlaybackBufferSettings {
  return useSyncExternalStore(
    subscribePlaybackBuffer,
    getPlaybackBuffer,
    getPlaybackBuffer,
  );
}
