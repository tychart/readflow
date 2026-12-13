import { useSyncExternalStore } from "react";

import {
  getUserSettings,
  subscribeUserSettings,
  type UserSettings,
} from "../state/user-settings";

/** The account's settings, shared across every component on the page. */
export function useUserSettings(): UserSettings {
  return useSyncExternalStore(
    subscribeUserSettings,
    getUserSettings,
    getUserSettings,
  );
}
