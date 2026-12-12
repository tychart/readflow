import { describe, expect, test } from "vitest";

import {
  chunkWindowAheadSeconds,
  chunkWindowBehindSeconds,
  isSecondsBuffered,
  isSecondsEvicted,
  resolveEvictionRange,
  type SecondsRange,
  STREAM_WINDOW_EMERGENCY_KEEP_BEHIND_SECONDS,
  STREAM_WINDOW_KEEP_BEHIND_SECONDS,
} from "./media-window";

describe("resolveEvictionRange", () => {
  test("never evicts at the start of a stream", () => {
    expect(resolveEvictionRange(0, 0)).toBeNull();
    expect(
      resolveEvictionRange(0, STREAM_WINDOW_KEEP_BEHIND_SECONDS),
    ).toBeNull();
  });

  test("evicts everything before the keep-behind margin", () => {
    expect(resolveEvictionRange(0, 400)).toEqual({
      start: 0,
      end: 400 - STREAM_WINDOW_KEEP_BEHIND_SECONDS,
    });
    // A partial trim removes from the buffered start up to the margin.
    expect(resolveEvictionRange(100, 400)).toEqual({
      start: 0,
      end: 400 - STREAM_WINDOW_KEEP_BEHIND_SECONDS,
    });
    // Already-trimmed audio does not need a second removal call.
    expect(resolveEvictionRange(300, 400)).toBeNull();
  });

  test("leaves the margin untouched", () => {
    const playhead = 400;
    const keepBehind = STREAM_WINDOW_KEEP_BEHIND_SECONDS;
    expect(resolveEvictionRange(playhead - keepBehind, playhead)).toBeNull();
    expect(
      resolveEvictionRange(playhead - keepBehind + 5, playhead),
    ).toBeNull();
  });

  test("the end always stays behind the playhead", () => {
    const range = resolveEvictionRange(0, 1000);
    expect(range).not.toBeNull();
    expect(range!.end).toBeLessThan(1000);
  });

  test("an emergency keep-behind frees almost everything", () => {
    expect(
      resolveEvictionRange(
        0,
        1000,
        STREAM_WINDOW_EMERGENCY_KEEP_BEHIND_SECONDS,
      ),
    ).toEqual({
      start: 0,
      end: 1000 - STREAM_WINDOW_EMERGENCY_KEEP_BEHIND_SECONDS,
    });
  });
});

describe("isSecondsBuffered", () => {
  test("matches inside a range, with float slack at the edges", () => {
    const ranges: SecondsRange[] = [{ start: 0, end: 10 }];
    expect(isSecondsBuffered(ranges, 0)).toBe(true);
    expect(isSecondsBuffered(ranges, 5)).toBe(true);
    expect(isSecondsBuffered(ranges, 10.02)).toBe(true);
    expect(isSecondsBuffered(ranges, 11)).toBe(false);
  });

  test("handles multiple ranges (a stream with a hole)", () => {
    const ranges: SecondsRange[] = [
      { start: 0, end: 10 },
      { start: 20, end: 30 },
    ];
    expect(isSecondsBuffered(ranges, 5)).toBe(true);
    expect(isSecondsBuffered(ranges, 15)).toBe(false);
    expect(isSecondsBuffered(ranges, 25)).toBe(true);
  });

  test("an empty buffer holds nothing", () => {
    expect(isSecondsBuffered([], 0)).toBe(false);
  });
});

describe("isSecondsEvicted", () => {
  test("positions behind the retained audio were played and dropped", () => {
    const ranges: SecondsRange[] = [{ start: 120, end: 360 }];
    expect(isSecondsEvicted(ranges, 0)).toBe(true);
    expect(isSecondsEvicted(ranges, 119)).toBe(true);
    expect(isSecondsEvicted(ranges, 130)).toBe(false);
  });

  test("positions ahead of the retained audio are not evicted", () => {
    // Ahead of the buffered end the window simply appends forward; nothing was
    // dropped, so a seek there must wait rather than reopen the stream.
    const ranges: SecondsRange[] = [{ start: 0, end: 10 }];
    expect(isSecondsEvicted(ranges, 60)).toBe(false);
    expect(isSecondsEvicted([], 60)).toBe(false);
  });
});

describe("chunk windows", () => {
  const chunks = Array.from({ length: 10 }, (_, index) => ({
    start_seconds: index * 4,
    duration_seconds: 4,
  }));

  test("ahead reaches the end of the chunk N ahead of the playhead", () => {
    // From 0, three chunks ahead ends at 12s.
    expect(chunkWindowAheadSeconds(chunks, 0, 3)).toBe(12);
    // From inside chunk 2 (8s), two chunks ahead (8-12, 12-16) ends at 16s.
    expect(chunkWindowAheadSeconds(chunks, 9, 2)).toBe(16);
  });

  test("ahead is capped by the stream", () => {
    expect(chunkWindowAheadSeconds(chunks, 30, 50)).toBe(40);
  });

  test("behind returns the boundary N chunks back, never past the playhead", () => {
    expect(chunkWindowBehindSeconds(chunks, 20, 2)).toBe(12);
    expect(chunkWindowBehindSeconds(chunks, 20, 0)).toBe(20);
    // Asking for more history than exists keeps the start of the stream.
    expect(chunkWindowBehindSeconds(chunks, 8, 99)).toBe(0);
  });
});
