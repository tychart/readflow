import { useSyncExternalStore } from "react";

import {
  getSkipSteps,
  type SkipSteps,
  subscribeSkipSteps,
} from "../state/skip-steps";

/** The account's skip steps, kept in step with `PUT /api/preferences`. */
export function useSkipSteps(): SkipSteps {
  return useSyncExternalStore(subscribeSkipSteps, getSkipSteps, getSkipSteps);
}
