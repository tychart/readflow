import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { deriveActiveChunkProgress } from "../features/reader/reader-model";
import type { Chunk } from "../types/api";
import { useNowPlaying } from "./now-playing";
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

function chapter(jobId: string, chunkCount: number): PlaylistChapter {
  const chunks = Array.from({ length: chunkCount }, (_, index) => chunk(index));
  return {
    jobId,
    title: jobId,
    isTerminal: true,
    audioEpoch: 0,
    folderId: null,
    nextJobId: null,
    previousJobId: null,
    audioStartSeconds: 0,
    streamStartSeconds: 0,
    chunks,
    timelineChunks: chunks,
    durationSeconds: chunkCount * 4,
    jobDurationSeconds: chunkCount * 4,
  };
}

/** Two 40s chapters: the stream is 80s, each chapter's timeline is 0..40. */
function openTwoChapters() {
  usePlayerStore.getState().setPlaylist({
    chapters: [chapter("job-1", 10), chapter("job-2", 10)],
    source: {
      initSegmentUrl: "/init.mp4",
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      audioEpoch: 0,
    },
  });
  usePlayerStore.getState().syncOutputs({
    currentTimeSeconds: 30,
    renderedDurationSeconds: 80,
    isStreamPrimed: true,
  });
}

beforeEach(() => resetPlayerStore());
afterEach(() => resetPlayerStore());

describe("useNowPlaying", () => {
  test("keeps the timeline's playable range inside the current chapter", () => {
    openTwoChapters();
    const { result } = renderHook(() => useNowPlaying());

    // The stream is 80s long, but this chapter's timeline ends at 40s. A range
    // of 80 would leave the strip drawing one chapter across half of itself.
    expect(result.current.playheadSeconds).toBeCloseTo(30, 5);
    expect(result.current.durationSeconds).toBe(40);
    expect(result.current.renderedSeconds).toBe(40);
  });

  test("a resumed chapter's timeline is anchored at the job start", () => {
    // The stream carries only chunks 2..9 (job 8s..40s) of a 40s job; the bar
    // must still span the whole job with the playhead where the listener is.
    const allChunks = Array.from({ length: 10 }, (_, index) => chunk(index));
    usePlayerStore.getState().setPlaylist({
      chapters: [
        {
          ...chapter("job-1", 10),
          audioStartSeconds: 8,
          chunks: allChunks.slice(2),
          timelineChunks: allChunks,
          durationSeconds: 32,
          jobDurationSeconds: 40,
        },
      ],
      source: {
        initSegmentUrl: "/init.mp4",
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        audioEpoch: 0,
      },
    });
    usePlayerStore.getState().syncOutputs({
      currentTimeSeconds: 25,
      renderedDurationSeconds: 32,
      isStreamPrimed: true,
    });

    const { result } = renderHook(() => useNowPlaying());
    // 25s into the loaded tail, which starts at job second 8 → 0:33.
    expect(result.current.playheadSeconds).toBeCloseTo(33, 5);
    expect(result.current.chapterAudioStartSeconds).toBe(8);
    expect(result.current.durationSeconds).toBe(40);
    // The strip covers the whole job, so the playhead is 33s along it — not 25s
    // into a 32s strip that starts at the resume point.
    expect(result.current.timelineSeconds).toBeCloseTo(33, 5);
    expect(result.current.timelineRenderedSeconds).toBeCloseTo(40, 5);
    expect(result.current.slots).toHaveLength(10);
    expect(
      result.current.slots.find((slot) => slot.state === "playing")?.chunkIndex,
    ).toBe(8);
  });

  test("the spoken chunk is found with timeline seconds, not stream seconds", () => {
    openTwoChapters();
    // Chapter two of a two-chapter stream, 10s in (stream 50s).
    act(() => {
      usePlayerStore.getState().syncOutputs({ currentTimeSeconds: 50 });
      usePlayerStore.getState().setCurrentChapter("job-2");
    });
    const now = renderHook(() => useNowPlaying()).result.current;
    const chapterChunks = now.chunks;

    // Chapter two's slots accumulate from its own first chunk, so 10s in is its
    // third chunk. The raw stream time (50s) is past the end of the chapter —
    // which is what made the highlight go missing / trail a whole chapter.
    const spoken = deriveActiveChunkProgress(
      chapterChunks,
      now.timelineSeconds - now.chapterAudioStartSeconds,
    );
    expect(spoken.activeChunkIndex).toBe(2);
    expect(
      deriveActiveChunkProgress(chapterChunks, 50).activeChunkIndex,
    ).toBeNull();
  });

  test("the playing slot follows the chapter's clock, not the stream's", () => {
    openTwoChapters();
    act(() => {
      usePlayerStore.getState().syncOutputs({ currentTimeSeconds: 50 });
      usePlayerStore.getState().setCurrentChapter("job-2");
    });
    const now = renderHook(() => useNowPlaying()).result.current;

    // 10s into chapter two: its third chunk is the playing slot. Built from the
    // stream clock (50s) every slot would read as played and none as playing,
    // which is what made the strip's highlight lag behind the audio.
    expect(now.slots.find((slot) => slot.state === "playing")?.chunkIndex).toBe(
      2,
    );
  });

  test("re-anchors the range when the chapter cursor moves", () => {
    openTwoChapters();
    const { result } = renderHook(() => useNowPlaying());

    // The playhead is 10s into chapter two (stream 50s, chapter two at 40s).
    act(() => {
      usePlayerStore.getState().syncOutputs({ currentTimeSeconds: 50 });
      usePlayerStore.getState().setCurrentChapter("job-2");
    });
    const next = result.current;

    expect(next.jobId).toBe("job-2");
    expect(next.playheadSeconds).toBeCloseTo(10, 5);
    expect(next.renderedSeconds).toBe(40);
    expect(next.durationSeconds).toBe(40);
  });
});
