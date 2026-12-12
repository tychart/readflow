import { expect, it } from "vitest";

import { END_EPSILON_SECONDS, isAtJobEnd } from "./auto-advance";

it("counts the end of the job, not the end of the loaded stream", () => {
  expect(isAtJobEnd(300, 300)).toBe(true);
  expect(isAtJobEnd(300 - END_EPSILON_SECONDS, 300)).toBe(true);
  expect(isAtJobEnd(12, 300)).toBe(false);
});

it("accepts a slack for engines that stop just short of the nominal end", () => {
  // Encoder padding can leave the final timestamp a little behind the summed
  // chunk durations; the end must still be recognised.
  expect(isAtJobEnd(298.9, 300, 1.5)).toBe(true);
  expect(isAtJobEnd(298.9, 300)).toBe(false);
});

it("does not call an unknown duration an end", () => {
  expect(isAtJobEnd(0, 0)).toBe(false);
});
