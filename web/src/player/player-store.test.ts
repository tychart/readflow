import { afterEach, describe, expect, it } from "vitest";

import type { Chunk } from "../types/api";
import { resetPlayerStore, usePlayerStore } from "./player-store";
import type { PlaylistChapter } from "./playlist";

function chunk(index: number): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: 4,
    start_seconds: index * 4,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 0,
  };
}

function chapter(
  jobId: string,
  overrides: Partial<PlaylistChapter> = {},
): PlaylistChapter {
  return {
    jobId,
    title: jobId,
    isTerminal: true,
    audioEpoch: 0,
    initSegmentUrl: "/api/jobs/chunks/init",
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    folderId: null,
    nextJobId: null,
    previousJobId: null,
    audioStartSeconds: 0,
    streamStartSeconds: 0,
    chunks: [chunk(0), chunk(1)],
    durationSeconds: 8,
    jobDurationSeconds: 8,
    ...overrides,
  };
}

afterEach(() => resetPlayerStore());

describe("playlist store", () => {
  it("derives the current chapter view from the playlist", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({ chapters: [chapter("a")] });

    const next = usePlayerStore.getState();
    expect(next.job?.id).toBe("a");
    expect(next.durationSeconds).toBe(8);
    expect(next.anchorOffsetSeconds).toBe(0);
    expect(next.manifest?.chunks).toHaveLength(2);
  });

  it("a resumed chapter maps stream seconds onto its own timeline", () => {
    usePlayerStore.getState().setPlaylist({
      chapters: [chapter("a", { audioStartSeconds: 40 })],
    });
    expect(usePlayerStore.getState().anchorOffsetSeconds).toBe(40);
  });

  it("appending a chapter extends the stream without disturbing the playhead", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({ chapters: [chapter("a")] });
    store.syncOutputs({ currentTimeSeconds: 3, isActuallyPlaying: true });

    usePlayerStore.getState().appendChapter(chapter("b"));

    const next = usePlayerStore.getState();
    expect(next.chapters.map((entry) => entry.jobId)).toEqual(["a", "b"]);
    // The chapter under the playhead is unchanged, and so is its clock.
    expect(next.job?.id).toBe("a");
    expect(next.currentTimeSeconds).toBe(3);
    expect(next.manifest?.chunks).toHaveLength(4);
    expect(next.durationSeconds).toBe(8);
  });

  it("derives the stream source from the origin chapter", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({
      chapters: [chapter("a", { initSegmentUrl: "/a/init", audioEpoch: 2 })],
    });
    usePlayerStore
      .getState()
      .appendChapter(
        chapter("b", { initSegmentUrl: "/b/init", audioEpoch: 7 }),
      );

    // The element is opened with the origin's init segment; the appended
    // chapter only contributes media segments.
    const manifest = usePlayerStore.getState().manifest;
    expect(manifest?.init_segment_url).toBe("/a/init");
    expect(manifest?.audio_epoch).toBe(2);
  });

  it("picks up an init segment that appears after the chapter was opened", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({ chapters: [chapter("a", { initSegmentUrl: null })] });
    expect(usePlayerStore.getState().manifest?.init_segment_url).toBeNull();

    usePlayerStore
      .getState()
      .syncChapter(chapter("a", { initSegmentUrl: "/a/init" }));

    expect(usePlayerStore.getState().manifest?.init_segment_url).toBe(
      "/a/init",
    );
  });

  it("moving the chapter cursor changes the view, not the stream", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({ chapters: [chapter("a")] });
    store.appendChapter(chapter("b"));
    const streamBefore = usePlayerStore.getState().manifest;

    usePlayerStore.getState().setCurrentChapter("b");

    const next = usePlayerStore.getState();
    expect(next.job?.id).toBe("b");
    expect(next.manifest).toBe(streamBefore);
    // Chapter b starts 8s into the stream, so job time = stream time - 8.
    expect(next.anchorOffsetSeconds).toBe(-8);
  });

  it("syncing a chapter refreshes it in place", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({
      chapters: [chapter("a", { nextJobId: null })],
    });
    store.appendChapter(chapter("b"));

    usePlayerStore
      .getState()
      .syncChapter(
        chapter("b", { isTerminal: false, nextJobId: "c", chunks: [chunk(0)] }),
      );

    const next = usePlayerStore.getState();
    expect(next.chapters[1].nextJobId).toBe("c");
    expect(next.chapters[1].durationSeconds).toBe(4);
    // Chapters shift when one grows: the stream is a concatenation.
    expect(next.chapters[1].streamStartSeconds).toBe(8);
  });

  it("keeps intent expressed before the first chapter arrives", () => {
    usePlayerStore.getState().setPlayIntent(true);
    usePlayerStore.getState().setPlaylist({ chapters: [chapter("a")] });
    expect(usePlayerStore.getState().playIntent).toBe(true);
  });

  it("replacing a playing stream starts paused unless asked to play", () => {
    const store = usePlayerStore.getState();
    store.setPlaylist({ chapters: [chapter("a")], playIntent: true });
    store.setPlaylist({ chapters: [chapter("b")] });
    expect(usePlayerStore.getState().playIntent).toBe(false);
    expect(usePlayerStore.getState().job?.id).toBe("b");
  });

  it("keeps the seek target in stream and chapter seconds together", () => {
    const next = usePlayerStore.getState();
    next.requestSeek(6, 6);
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBe(6);
    expect(usePlayerStore.getState().pendingSeekStreamSeconds).toBe(6);
    usePlayerStore.getState().seekApplied();
    expect(usePlayerStore.getState().pendingSeekStreamSeconds).toBeNull();
    expect(usePlayerStore.getState().pendingSeekJobSeconds).toBeNull();
  });

  it("mirrors player outputs without dropping unrelated ones", () => {
    usePlayerStore.getState().syncOutputs({ isActuallyPlaying: true });
    usePlayerStore.getState().syncOutputs({ currentTimeSeconds: 4 });
    const next = usePlayerStore.getState();
    expect(next.isActuallyPlaying).toBe(true);
    expect(next.currentTimeSeconds).toBe(4);
  });
});
