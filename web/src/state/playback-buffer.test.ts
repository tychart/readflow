import { afterEach, describe, expect, test } from "vitest";

import {
  DEFAULT_PLAYBACK_BUFFER,
  getPlaybackBuffer,
  invalidatePlaybackBufferCache,
  resetPlaybackBuffer,
  sanitizePlaybackBuffer,
  setPlaybackBuffer,
} from "./playback-buffer";

afterEach(() => {
  resetPlaybackBuffer();
  invalidatePlaybackBufferCache();
});

describe("sanitizePlaybackBuffer", () => {
  test("defaults both windows", () => {
    expect(sanitizePlaybackBuffer(undefined)).toEqual(DEFAULT_PLAYBACK_BUFFER);
    expect(sanitizePlaybackBuffer({})).toEqual(DEFAULT_PLAYBACK_BUFFER);
  });

  test("clamps to the supported range", () => {
    expect(
      sanitizePlaybackBuffer({ aheadChunks: 0, behindChunks: 999 }),
    ).toEqual({ aheadChunks: 2, behindChunks: 100 });
  });

  test("rounds to whole chunks", () => {
    expect(
      sanitizePlaybackBuffer({ aheadChunks: 7.6, behindChunks: 2.2 }),
    ).toEqual({ aheadChunks: 8, behindChunks: 2 });
  });

  test("keeps one good field when the other is corrupt", () => {
    expect(
      sanitizePlaybackBuffer({ aheadChunks: "nope", behindChunks: 4 }),
    ).toEqual({
      aheadChunks: DEFAULT_PLAYBACK_BUFFER.aheadChunks,
      behindChunks: 4,
    });
  });
});

describe("store", () => {
  test("keeps the other field when one changes", () => {
    setPlaybackBuffer({ aheadChunks: 5 });
    expect(getPlaybackBuffer().aheadChunks).toBe(5);
    expect(getPlaybackBuffer().behindChunks).toBe(
      DEFAULT_PLAYBACK_BUFFER.behindChunks,
    );
  });

  test("reset restores the defaults", () => {
    setPlaybackBuffer({ aheadChunks: 5, behindChunks: 1 });
    resetPlaybackBuffer();
    expect(getPlaybackBuffer()).toEqual(DEFAULT_PLAYBACK_BUFFER);
  });
});
