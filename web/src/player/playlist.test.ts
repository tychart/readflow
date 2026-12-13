import { describe, expect, test } from "vitest";

import type { Chunk } from "../types/api";
import {
  buildPlaylistManifest,
  chainChapters,
  chapterAtStreamSeconds,
  chapterByJobId,
  jobSecondsForStreamSeconds,
  type PlaylistChapter,
  playlistDurationSeconds,
} from "./playlist";

function chunk(index: number, duration = 4): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: duration,
    start_seconds: index * duration,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/${index}/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 0,
  };
}

function chapter(
  jobId: string,
  chunkCount: number,
  overrides: Partial<PlaylistChapter> = {},
): PlaylistChapter {
  return {
    jobId,
    title: jobId,
    isTerminal: true,
    audioEpoch: 0,
    initSegmentUrl: "/api/jobs/chunks/init",
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    folderId: "folder",
    nextJobId: null,
    previousJobId: null,
    audioStartSeconds: 0,
    streamStartSeconds: 0,
    chunks: Array.from({ length: chunkCount }, (_, index) => chunk(index)),
    durationSeconds: chunkCount * 4,
    jobDurationSeconds: chunkCount * 4,
    ...overrides,
  };
}

describe("chainChapters", () => {
  test("lays chapters end to end and derives each duration", () => {
    const chained = chainChapters([chapter("a", 2), chapter("b", 3)]);
    expect(chained[0].streamStartSeconds).toBe(0);
    expect(chained[0].durationSeconds).toBe(8);
    expect(chained[1].streamStartSeconds).toBe(8);
    expect(chained[1].durationSeconds).toBe(12);
    expect(playlistDurationSeconds(chained)).toBe(20);
  });
});

describe("chapterAtStreamSeconds", () => {
  const chapters = chainChapters([chapter("a", 2), chapter("b", 3)]);

  test("finds the chapter under the playhead", () => {
    expect(chapterAtStreamSeconds(chapters, 0)?.jobId).toBe("a");
    expect(chapterAtStreamSeconds(chapters, 7.9)?.jobId).toBe("a");
    // Exactly on the boundary belongs to the chapter that starts there.
    expect(chapterAtStreamSeconds(chapters, 8)?.jobId).toBe("b");
    expect(chapterAtStreamSeconds(chapters, 19)?.jobId).toBe("b");
  });

  test("keeps the last chapter at the very end", () => {
    expect(chapterAtStreamSeconds(chapters, 20)?.jobId).toBe("b");
  });

  test("ignores chapters with no audio yet", () => {
    const withEmpty = chainChapters([chapter("a", 2), chapter("b", 0)]);
    expect(chapterAtStreamSeconds(withEmpty, 5)?.jobId).toBe("a");
  });
});

describe("chapter/stream position mapping", () => {
  test("maps a resumed first chapter (positive offset)", () => {
    const resumed = chapter("a", 2, { audioStartSeconds: 20 });
    expect(jobSecondsForStreamSeconds(resumed, 4)).toBe(24);
  });

  test("maps an appended chapter (its stream start follows the previous one)", () => {
    const [, second] = chainChapters([chapter("a", 2), chapter("b", 2)]);
    expect(jobSecondsForStreamSeconds(second, 12)).toBe(4);
  });
});

describe("buildPlaylistManifest", () => {
  test("renumbers chunks globally and cumulatively across chapters", () => {
    const chapters = chainChapters([
      chapter("a", 2, { initSegmentUrl: "/init.mp4", audioEpoch: 3 }),
      chapter("b", 2, { initSegmentUrl: "/other-init.mp4" }),
    ]);
    const manifest = buildPlaylistManifest(chapters);

    // The stream is opened with the *origin* chapter's init segment; later
    // chapters only append media segments to it.
    expect(manifest?.init_segment_url).toBe("/init.mp4");
    expect(manifest?.audio_epoch).toBe(3);
    // Every chapter has its own chunk 0; the stream must not.
    expect(manifest?.chunks.map((entry) => entry.index)).toEqual([0, 1, 2, 3]);
    expect(manifest?.chunks.map((entry) => entry.start_seconds)).toEqual([
      0, 4, 8, 12,
    ]);
  });

  test("leaves out chunks with no audio", () => {
    const chapters = chainChapters([
      chapter("a", 2, {
        chunks: [
          chunk(0),
          { ...chunk(1), status: "queued", segment_url: null },
        ],
      }),
    ]);
    expect(buildPlaylistManifest(chapters)?.chunks).toHaveLength(1);
  });

  test("has no manifest without chapters", () => {
    expect(buildPlaylistManifest([])).toBeNull();
  });
});

test("chapterByJobId", () => {
  const chapters = chainChapters([chapter("a", 1), chapter("b", 1)]);
  expect(chapterByJobId(chapters, "b")?.jobId).toBe("b");
  expect(chapterByJobId(chapters, "missing")).toBeNull();
  expect(chapterByJobId(chapters, null)).toBeNull();
});
