import { useMemo } from "react";
import type { SkipSteps } from "../state/user-settings";
import { useUserSettings } from "./useUserSettings";

/** How far the skip controls move, from the account's settings. */
export function useSkipSteps(): SkipSteps {
  const { skipBackSeconds, skipForwardSeconds } = useUserSettings();
  return useMemo(
    () => ({
      backSeconds: skipBackSeconds,
      forwardSeconds: skipForwardSeconds,
    }),
    [skipBackSeconds, skipForwardSeconds],
  );
}
