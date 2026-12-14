import { act, render, waitFor } from "@testing-library/react";
import { type ReactElement, useEffect, useState } from "react";
import {
  invalidatePlaybackBufferCache,
  resetPlaybackBuffer,
  setPlaybackBuffer,
} from "../state/playback-buffer";
import type { Chunk, JobManifest } from "../types/api";
import { useMediaSourcePlayer } from "./media-source";

const originalMediaSource = window.MediaSource;

function buildManifestChunk(
  index: number,
  overrides: Partial<Chunk> = {},
): Chunk {
  return {
    index,
    status: "written",
    duration_seconds: 2,
    start_seconds: index * 2,
    plan_version: 1,
    version: 0,
    voice_id: "suzy",
    segment_url: `/api/jobs/job-1/chunks/${index}`,
    peaks_url: null,
    deprecated: false,
    reprocessing: false,
    char_start: 0,
    char_end: 0,
    ...overrides,
  };
}

function buildManifest(chunkIndexes: number[]): JobManifest {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    audio_epoch: 0,
    chunks: chunkIndexes.map((index) => buildManifestChunk(index)),
  };
}

function buildPendingManifest(): JobManifest {
  return {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: null,
    chunks: [],
    audio_epoch: 0,
  };
}

function installRecordingMediaSource(
  recording: number[],
  getBufferedEnd: () => number,
) {
  class RecordingSourceBuffer extends EventTarget {
    public updating = false;

    appendBuffer(buffer: BufferSource) {
      const bytes =
        buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer)
          : new Uint8Array(buffer.buffer);
      recording.push(bytes[0] ?? 0);
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
      void getBufferedEnd();
    }
  }

  class RecordingMediaSource extends EventTarget {
    public readyState = "closed";

    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = "open";
        this.dispatchEvent(new Event("sourceopen"));
      });
    }

    addSourceBuffer() {
      return new RecordingSourceBuffer() as unknown as SourceBuffer;
    }
  }

  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: RecordingMediaSource,
  });
}

function installBufferedAudioState(getBufferedEnd: () => number) {
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      const bufferedEnd = getBufferedEnd();
      return {
        length: bufferedEnd > 0 ? 1 : 0,
        end: () => bufferedEnd,
        start: () => 0,
      };
    },
  });
}

/** Install an arbitrary set of buffered ranges (for window / eviction tests). */
function installBufferedRanges(
  getRanges: () => Array<{ start: number; end: number }>,
) {
  Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
    configurable: true,
    get() {
      const ranges = getRanges();
      return {
        length: ranges.length,
        start: (index: number) => ranges[index]?.start ?? 0,
        end: (index: number) => ranges[index]?.end ?? 0,
      };
    },
  });
}

interface StreamLog {
  appended: number[];
  removed: Array<{ start: number; end: number }>;
  mediaSourceCount: number;
  /** Marker byte -> number of appends that should reject with a quota error. */
  remainingAppendFailures: Map<number, number>;
}

function createStreamLog(): StreamLog {
  return {
    appended: [],
    removed: [],
    mediaSourceCount: 0,
    remainingAppendFailures: new Map(),
  };
}

/**
 * A MediaSource fake that records appends, removals and stream rebuilds — the
 * three things the streaming window is responsible for.
 */
function installStreamingMediaSource(log: StreamLog) {
  class LoggingSourceBuffer extends EventTarget {
    public updating = false;
    public mode: AppendMode = "segments";

    appendBuffer(buffer: BufferSource) {
      const bytes =
        buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer)
          : new Uint8Array(buffer.buffer);
      const marker = bytes[0] ?? 0;
      const remainingFailures = log.remainingAppendFailures.get(marker) ?? 0;
      if (remainingFailures > 0) {
        log.remainingAppendFailures.set(marker, remainingFailures - 1);
        throw new DOMException(
          "The SourceBuffer is full, and cannot free space to append additional buffers.",
          "QuotaExceededError",
        );
      }
      log.appended.push(marker);
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }

    remove(start: number, end: number) {
      log.removed.push({ start, end });
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }
  }

  class LoggingMediaSource extends EventTarget {
    public readyState = "closed";

    constructor() {
      super();
      log.mediaSourceCount += 1;
      queueMicrotask(() => {
        this.readyState = "open";
        this.dispatchEvent(new Event("sourceopen"));
      });
    }

    addSourceBuffer() {
      return new LoggingSourceBuffer() as unknown as SourceBuffer;
    }
  }

  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: LoggingMediaSource,
  });
}

/** Fetch mock for the window tests: `/chunks/<index>` returns the index as byte 0. */
function installSegmentFetch(
  onChunk: (index: number) => void,
  gate?: Map<number, Promise<void>>,
) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([255]).buffer,
      };
    }
    const index = Number(url.split("/").at(-1));
    const waitFor = gate?.get(index);
    if (waitFor) {
      await waitFor;
    }
    onChunk(index);
    return {
      ok: true,
      arrayBuffer: async () => new Uint8Array([index % 250]).buffer,
    };
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
});

afterEach(() => {
  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: originalMediaSource,
  });
});

test("appends init and media chunks in ascending index order", async () => {
  let bufferedEnd = 0;
  const appendedMarkers: number[] = [];
  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource(appendedMarkers, () => bufferedEnd);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    if (url.endsWith("/chunks/0")) {
      bufferedEnd = 2;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([2]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, appendedChunksCount, isReady } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: 0,
      playIntent: false,
      isTerminal: false,
    });
    return (
      <div
        data-appended={String(appendedChunksCount)}
        data-ready={isReady ? "yes" : "no"}
      >
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-ready", "yes"),
  );
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-appended", "2"),
  );
  expect(appendedMarkers).toEqual([9, 1, 2]);
});

test("uses sequence mode so independently packaged chunks play in append order", async () => {
  let bufferedEnd = 0;
  let sourceBufferMode = "segments";

  class SequenceAwareSourceBuffer extends EventTarget {
    public updating = false;
    public mode: AppendMode = "segments";

    appendBuffer() {
      sourceBufferMode = this.mode;
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }
  }

  class SequenceAwareMediaSource extends EventTarget {
    public readyState = "closed";

    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = "open";
        this.dispatchEvent(new Event("sourceopen"));
      });
    }

    addSourceBuffer() {
      return new SequenceAwareSourceBuffer() as unknown as SourceBuffer;
    }
  }

  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: SequenceAwareMediaSource,
  });
  installBufferedAudioState(() => bufferedEnd);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 2;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, appendedChunksCount } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0]),
      playbackAnchorIndex: 0,
      playIntent: false,
      isTerminal: false,
    });
    return (
      <div data-appended={String(appendedChunksCount)}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-appended", "1"),
  );
  expect(sourceBufferMode).toBe("sequence");
});

test("does not recreate the media source when the manifest object changes but the stream key stays the same", async () => {
  let bufferedEnd = 0;
  const appendedMarkers: number[] = [];
  let mediaSourceCount = 0;

  class StableSourceBuffer extends EventTarget {
    public updating = false;

    appendBuffer(buffer: BufferSource) {
      const bytes =
        buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer)
          : new Uint8Array(buffer.buffer);
      appendedMarkers.push(bytes[0] ?? 0);
      this.updating = true;
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event("updateend"));
      });
    }
  }

  class StableMediaSource extends EventTarget {
    public readyState = "closed";

    constructor() {
      super();
      mediaSourceCount += 1;
      queueMicrotask(() => {
        this.readyState = "open";
        this.dispatchEvent(new Event("sourceopen"));
      });
    }

    addSourceBuffer() {
      return new StableSourceBuffer() as unknown as SourceBuffer;
    }
  }

  Object.defineProperty(window, "MediaSource", {
    writable: true,
    value: StableMediaSource,
  });
  installBufferedAudioState(() => bufferedEnd);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    if (url.endsWith("/chunks/0")) {
      bufferedEnd = 2;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([2]).buffer };
  }) as unknown as typeof fetch;

  function Harness({
    manifest,
    playIntent = false,
  }: {
    manifest: JobManifest;
    playIntent?: boolean;
  }) {
    const { audioRef, appendedChunksCount } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest,
      playbackAnchorIndex: 0,
      playIntent,
      isTerminal: false,
    });
    return (
      <div data-appended={String(appendedChunksCount)}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container, rerender } = render(
    <Harness manifest={buildManifest([0])} />,
  );

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-appended", "1"),
  );

  rerender(<Harness manifest={buildManifest([0, 1])} />);

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-appended", "2"),
  );
  expect(mediaSourceCount).toBe(1);
  expect(appendedMarkers).toEqual([9, 1, 2]);
});

test("tries to resume playback after waiting when play intent remains true and new audio arrives", async () => {
  let bufferedEnd = 0;
  const playMock = vi.fn().mockResolvedValue(undefined);

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = playMock;

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 3;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness({
    manifest,
    playIntent,
  }: {
    manifest: JobManifest;
    playIntent: boolean;
  }) {
    const { audioRef } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest,
      playbackAnchorIndex: 0,
      playIntent,
      isTerminal: false,
    });
    return <audio ref={audioRef} />;
  }

  const { container, rerender } = render(
    <Harness manifest={buildManifest([])} playIntent={true} />,
  );
  const audio = container.querySelector("audio");
  expect(audio).not.toBeNull();

  act(() => {
    audio?.dispatchEvent(new Event("waiting"));
  });

  rerender(<Harness manifest={buildManifest([0])} playIntent={true} />);

  await waitFor(() => expect(playMock).toHaveBeenCalled());
});

test("starts playback after the first hydrated chunk arrives when play was pressed early", async () => {
  let bufferedEnd = 0;
  const playMock = vi.fn().mockResolvedValue(undefined);

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = playMock;

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 3;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness({
    manifest,
    playIntent,
  }: {
    manifest: JobManifest;
    playIntent: boolean;
  }) {
    const { audioRef } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest,
      playbackAnchorIndex: 0,
      playIntent,
      isTerminal: false,
    });
    return <audio ref={audioRef} />;
  }

  const { rerender } = render(
    <Harness manifest={buildPendingManifest()} playIntent={true} />,
  );

  rerender(<Harness manifest={buildManifest([0])} playIntent={true} />);

  await waitFor(() => expect(playMock).toHaveBeenCalled());
});

test("surfaces autoplay blocking when automatic resume is rejected by the browser", async () => {
  let bufferedEnd = 0;
  const blockedPlay = vi
    .fn()
    .mockRejectedValue(new DOMException("blocked", "NotAllowedError"));

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = blockedPlay;

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 3;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, isAutoplayBlocked, lastPlayerError } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: true,
        isTerminal: false,
      });
    return (
      <div data-autoplay-blocked={isAutoplayBlocked ? "yes" : "no"}>
        <audio ref={audioRef} />
        <span>{lastPlayerError}</span>
      </div>
    );
  }

  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { container } = render(<Harness />);

    // A refusal is retried with a doubling delay before it is surfaced: an OS
    // moving audio focus during a background hand-off refuses briefly.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(container.firstChild).toHaveAttribute("data-autoplay-blocked", "no");
    expect(blockedPlay.mock.calls.length).toBeGreaterThan(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute(
        "data-autoplay-blocked",
        "yes",
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("retries an automatic play that a hidden page was refused", async () => {
  // The phone chapter hand-off: the OS refuses the new playback session while
  // the page is hidden, then allows it a moment later. One refusal must not be
  // final, or the next chapter is loaded and silent forever.
  let bufferedEnd = 0;
  let refusalsLeft = 2;
  const play = vi.fn(async () => {
    if (refusalsLeft > 0) {
      refusalsLeft -= 1;
      throw new DOMException("blocked", "NotAllowedError");
    }
    return undefined;
  });

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = play;

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 3;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, isAutoplayBlocked } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0]),
      playbackAnchorIndex: 0,
      playIntent: true,
      isTerminal: true,
    });
    return (
      <div data-autoplay-blocked={isAutoplayBlocked ? "yes" : "no"}>
        <audio ref={audioRef} />
      </div>
    );
  }

  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { container } = render(<Harness />);
    await vi.advanceTimersByTimeAsync(10_000);

    // Three attempts: refused, refused, accepted — and never surfaced as a
    // block, because it recovered on its own.
    expect(play.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(container.firstChild).toHaveAttribute("data-autoplay-blocked", "no");
  } finally {
    vi.useRealTimers();
  }
});

test("clamps custom timeline seeking to currently buffered audio", async () => {
  let bufferedEnd = 0;

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 2;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, bufferedUntilSeconds, seekToSeconds } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });

    useEffect(() => {
      if (bufferedUntilSeconds < 2) {
        return;
      }
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      audio.currentTime = 0;
      seekToSeconds(9);
    }, [audioRef, bufferedUntilSeconds, seekToSeconds]);

    return <audio ref={audioRef} />;
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");

  await waitFor(() => expect(audio?.currentTime).toBe(2));
});

test("keeps the custom player clock in sync while audio time advances live", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  const animationFrameCallbacks: FrameRequestCallback[] = [];
  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

  const requestAnimationFrameSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback: FrameRequestCallback) => {
      animationFrameCallbacks.push(callback);
      return animationFrameCallbacks.length;
    });
  const cancelAnimationFrameSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, currentTimeSeconds } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0]),
      playbackAnchorIndex: 0,
      playIntent: true,
      isTerminal: false,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
    }, [audioRef]);

    return (
      <div data-current-time={currentTimeSeconds.toFixed(1)}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);

  await waitFor(() => expect(requestAnimationFrameSpy).toHaveBeenCalled());

  act(() => {
    simulatedCurrentTime = 1.2;
    const nextFrame = animationFrameCallbacks.shift();
    nextFrame?.(performance.now());
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-current-time", "1.2"),
  );

  requestAnimationFrameSpy.mockRestore();
  cancelAnimationFrameSpy.mockRestore();
});

describe("playbackRate", () => {
  test("starts at 1.0x", async () => {
    let bufferedEnd = 0;
    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, playbackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      return (
        <div data-playback-rate={playbackRate}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-playback-rate", "1"),
    );
  });

  test("setPlaybackRate sets audio.playbackRate and updates state", async () => {
    let bufferedEnd = 0;
    let setPlaybackRateFromHook: (rate: number) => void = () => {};

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, playbackRate, setPlaybackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      setPlaybackRateFromHook = setPlaybackRate;
      return (
        <div data-playback-rate={playbackRate}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();

    act(() => {
      setPlaybackRateFromHook(1.5);
    });

    expect(audio!.playbackRate).toBe(1.5);
    expect(container.firstChild).toHaveAttribute("data-playback-rate", "1.5");
  });

  test("setPlaybackRate clamps to minimum of 0.05", async () => {
    let setPlaybackRateFromHook: (rate: number) => void = () => {};
    let bufferedEnd = 0;

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, setPlaybackRate, playbackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      setPlaybackRateFromHook = setPlaybackRate;
      return (
        <div data-playback-rate={playbackRate}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();

    act(() => {
      setPlaybackRateFromHook(0.01);
    });

    expect(audio!.playbackRate).toBe(0.05);
    expect(container.firstChild).toHaveAttribute("data-playback-rate", "0.05");
  });

  test("setPlaybackRate works before stream is primed and applies when primed", async () => {
    let bufferedEnd = 0;
    let setPlaybackRateFromHook: (rate: number) => void = () => {};

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, setPlaybackRate, playbackRate, isStreamPrimed } =
        useMediaSourcePlayer({
          jobId: "job-1",
          manifest: buildManifest([0]),
          playbackAnchorIndex: 0,
          playIntent: false,
          isTerminal: false,
        });
      setPlaybackRateFromHook = setPlaybackRate;
      return (
        <div
          data-playback-rate={playbackRate}
          data-stream-primed={isStreamPrimed ? "yes" : "no"}
        >
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();

    act(() => {
      setPlaybackRateFromHook(2.0);
    });

    // Before primed, audio element isn't ready yet, but ref and state track it
    expect(audio!.playbackRate).toBe(2.0);
    expect(container.firstChild).toHaveAttribute("data-playback-rate", "2");

    // Once the stream becomes primed, the effect re-syncs playbackRate
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-stream-primed", "yes"),
    );
    expect(audio!.playbackRate).toBe(2.0);
  });

  test("multiple rapid setPlaybackRate calls preserve the last value", async () => {
    let setPlaybackRateFromHook: (rate: number) => void = () => {};
    let bufferedEnd = 0;

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, setPlaybackRate, playbackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      setPlaybackRateFromHook = setPlaybackRate;
      return (
        <div data-playback-rate={playbackRate}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const audio = container.querySelector("audio");

    act(() => {
      setPlaybackRateFromHook(0.75);
    });
    act(() => {
      setPlaybackRateFromHook(1.25);
    });
    act(() => {
      setPlaybackRateFromHook(2.5);
    });

    expect(container.firstChild).toHaveAttribute("data-playback-rate", "2.5");
    expect(audio!.playbackRate).toBe(2.5);
    expect(audio!.defaultPlaybackRate).toBe(2.5);
  });

  test("a stream rebuild keeps the chosen speed (the element reloads from defaultPlaybackRate)", async () => {
    let bufferedEnd = 0;
    let setPlaybackRateFromHook: (rate: number) => void = () => {};

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);

    // Real browsers restore `playbackRate` from `defaultPlaybackRate` when a new
    // source loads, and jsdom does not. Emulate it, otherwise this test would
    // pass even if only `playbackRate` were set — which is exactly the bug that
    // made the reader look like it "forgot" the speed on a chunk jump.
    const srcDescriptor = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "src",
    )!;
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      configurable: true,
      get: srcDescriptor.get,
      set(value: string) {
        srcDescriptor.set!.call(this, value);
        this.playbackRate = this.defaultPlaybackRate;
      },
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/init")) {
        bufferedEnd = 0.5;
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness({ anchor }: { anchor: number }) {
      const { audioRef, setPlaybackRate, playbackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1]),
        playbackAnchorIndex: anchor,
        playIntent: false,
        isTerminal: false,
      });
      setPlaybackRateFromHook = setPlaybackRate;
      return (
        <div data-playback-rate={playbackRate}>
          <audio ref={audioRef} />
        </div>
      );
    }

    try {
      const { container, rerender } = render(<Harness anchor={0} />);
      const audio = container.querySelector("audio");
      expect(audio).not.toBeNull();

      act(() => {
        setPlaybackRateFromHook(1.75);
      });
      expect(audio!.playbackRate).toBe(1.75);

      // A chunk jump reopens the MSE stream at the new anchor (`src` reassigned).
      rerender(<Harness anchor={1} />);

      await waitFor(() =>
        expect(container.firstChild).toHaveAttribute(
          "data-playback-rate",
          "1.75",
        ),
      );
      expect(audio!.playbackRate).toBe(1.75);
      expect(audio!.defaultPlaybackRate).toBe(1.75);
    } finally {
      Object.defineProperty(HTMLMediaElement.prototype, "src", srcDescriptor);
    }
  });

  test("does not route the element through the Web Audio API", async () => {
    let bufferedEnd = 0;
    let setPlaybackRateFromHook: (rate: number) => void = () => {};
    const playMock = vi.fn().mockResolvedValue(undefined);
    const audioContextConstructions: string[] = [];

    installBufferedAudioState(() => bufferedEnd);
    installRecordingMediaSource([], () => bufferedEnd);
    HTMLMediaElement.prototype.play = playMock;

    // Firefox bug 1517199 made `playbackRate` inert on elements feeding the Web
    // Audio API; it was fixed in Firefox 91, but the old workaround stayed and
    // routed every element through an AudioContext to "fix" Firefox. That path
    // is a failure mode of its own (suspended context, one source per element),
    // so construction is deliberately asserted against here.
    class ForbiddenAudioContext {
      constructor() {
        audioContextConstructions.push("constructed");
        throw new Error("AudioContext must not be created for plain playback");
      }
    }
    const originalAudioContext = (
      window as unknown as { AudioContext?: unknown }
    ).AudioContext;
    (window as unknown as { AudioContext?: unknown }).AudioContext =
      ForbiddenAudioContext;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/init")) {
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([9]).buffer,
        };
      }
      bufferedEnd = 4;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }) as unknown as typeof fetch;

    function Harness() {
      const { audioRef, setPlaybackRate } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1]),
        playbackAnchorIndex: 0,
        playIntent: true,
        isTerminal: false,
      });
      setPlaybackRateFromHook = setPlaybackRate;
      return <audio ref={audioRef} />;
    }

    try {
      const { container } = render(<Harness />);
      const audio = container.querySelector("audio");
      act(() => {
        setPlaybackRateFromHook(2);
      });

      await waitFor(() => expect(playMock).toHaveBeenCalled());
      expect(audioContextConstructions).toEqual([]);
      expect(audio!.playbackRate).toBe(2);
      expect(audio!.defaultPlaybackRate).toBe(2);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext =
        originalAudioContext;
    }
  });
});

test("applies a pending seek only after the new stream (anchor change) is primed and buffered", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  const appendedMarkers: number[] = [];
  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource(appendedMarkers, () => bufferedEnd);

  const manifestAnchor0 = buildManifest([0, 1]);
  // A stream anchored at chunk 1 is normalized: chunk 1 starts at 0s.
  const manifestAnchor1: JobManifest = {
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    init_segment_url: "/api/jobs/job-1/chunks/init",
    audio_epoch: 0,
    chunks: [
      buildManifestChunk(1, { start_seconds: 0 }),
      buildManifestChunk(2, { start_seconds: 2 }),
    ],
  };

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    if (url.endsWith("/chunks/0")) {
      bufferedEnd = 2;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    }
    if (url.endsWith("/chunks/1")) {
      bufferedEnd = 3;
      return { ok: true, arrayBuffer: async () => new Uint8Array([2]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([3]).buffer };
  }) as unknown as typeof fetch;

  const onSeekApplied = vi.fn();

  function Harness() {
    const [seekIntent, setSeekIntent] = useState<{
      anchor: number;
      target: number;
    } | null>(null);
    const { audioRef, currentTimeSeconds, isStreamPrimed } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest: seekIntent ? manifestAnchor1 : manifestAnchor0,
        playbackAnchorIndex: seekIntent?.anchor ?? 0,
        playIntent: false,
        isTerminal: false,
        pendingSeekSeconds: seekIntent?.target ?? null,
        onSeekApplied,
      });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
    }, [audioRef]);

    return (
      <div
        data-current-time={currentTimeSeconds.toFixed(1)}
        data-primed={isStreamPrimed ? "yes" : "no"}
      >
        <audio ref={audioRef} />
        <button
          onClick={() => setSeekIntent({ anchor: 1, target: 1.2 })}
          type="button"
        >
          seek
        </button>
      </div>
    );
  }

  const { container } = render(<Harness />);

  // The anchor-0 stream primes and fully buffers chunks 0 and 1.
  await waitFor(() => expect(appendedMarkers).toEqual([9, 1, 2]));

  // Click a different chunk mid-way through it (chunk 1, 1.2s in): the anchor
  // changes and a pending seek is set in the same batch — exactly what a
  // timeline click on another chunk does.
  act(() => {
    (container.querySelector("button") as HTMLButtonElement).click();
  });

  // The pending seek must NOT be applied against the old stream's primed/
  // buffered state while the new stream is resetting and priming.
  expect(onSeekApplied).not.toHaveBeenCalled();
  expect(simulatedCurrentTime).toBe(0);

  // Once the new stream primes and buffers past the target, the seek lands
  // exactly at 1.2s (not at the start of chunk 1, and not at 0).
  await waitFor(() => expect(onSeekApplied).toHaveBeenCalledTimes(1));
  expect(simulatedCurrentTime).toBeCloseTo(1.2, 5);
  expect(container.firstChild).toHaveAttribute("data-current-time", "1.2");
});

test("shows waiting for data when playback stalls at the rendered boundary without a waiting event", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, isWaitingForData, playerState } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: 0,
      playIntent: true,
      isTerminal: false,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => false,
      });
    }, [audioRef]);

    return (
      <div
        data-state={playerState}
        data-waiting={isWaitingForData ? "yes" : "no"}
      >
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");
  expect(audio).not.toBeNull();

  act(() => {
    simulatedCurrentTime = 3.9;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  act(() => {
    simulatedCurrentTime = 4;
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute(
      "data-state",
      "stalled_waiting_for_next_chunk",
    ),
  );
  expect(container.firstChild).toHaveAttribute("data-waiting", "yes");
});

test("reconciles a terminal job that stops at the end of the stream to ended (no stuck spinner)", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  const pauseMock = vi.fn();
  const animationFrameCallbacks: FrameRequestCallback[] = [];

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = pauseMock;

  const requestAnimationFrameSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback: FrameRequestCallback) => {
      animationFrameCallbacks.push(callback);
      return animationFrameCallbacks.length;
    });
  const cancelAnimationFrameSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, isActuallyPlaying, isWaitingForData, playerState } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1]),
        playbackAnchorIndex: 0,
        playIntent: true,
        isTerminal: true,
      });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => false,
      });
    }, [audioRef]);

    return (
      <div
        data-playing={isActuallyPlaying ? "yes" : "no"}
        data-state={playerState}
        data-waiting={isWaitingForData ? "yes" : "no"}
      >
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");
  expect(audio).not.toBeNull();

  await waitFor(() => expect(requestAnimationFrameSpy).toHaveBeenCalled());

  // Playback advances near the end of the buffered stream…
  act(() => {
    simulatedCurrentTime = 3.9;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  // …then the playhead freezes at the end without a browser 'ended' event.
  act(() => {
    simulatedCurrentTime = 4;
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  // One more frozen tick: the playhead stopped at the end of the buffered
  // stream, so the player must reconcile to ended on its own.
  act(() => {
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "ended"),
  );
  expect(container.firstChild).toHaveAttribute("data-playing", "no");
  expect(container.firstChild).toHaveAttribute("data-waiting", "no");
  expect(pauseMock).toHaveBeenCalled();

  requestAnimationFrameSpy.mockRestore();
  cancelAnimationFrameSpy.mockRestore();
});

test("reconciles the end of the stream while the page is hidden (no animation frames)", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  const animationFrameCallbacks: FrameRequestCallback[] = [];

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();

  // A hidden page receives no animation frames at all. The frame loop therefore
  // never runs, which is exactly the state a phone is in with the screen off.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(
    (callback: FrameRequestCallback) => {
      animationFrameCallbacks.push(callback);
      return animationFrameCallbacks.length;
    },
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, hasEnded, isActuallyPlaying, playerState } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1]),
        playbackAnchorIndex: 0,
        playIntent: true,
        isTerminal: true,
      });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) {
        return;
      }
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => false,
      });
    }, [audioRef]);

    return (
      <div
        data-ended={hasEnded ? "yes" : "no"}
        data-playing={isActuallyPlaying ? "yes" : "no"}
        data-state={playerState}
      >
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");
  expect(audio).not.toBeNull();

  act(() => {
    simulatedCurrentTime = 3.9;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  // The last chunk runs out. With the screen off nothing else happens: the
  // element stops advancing, so `timeupdate` stops too — only the heartbeat can
  // still notice. Without it a folder auto-advance could not fire until the
  // listener turned the screen on.
  act(() => {
    simulatedCurrentTime = 4;
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(
    () => expect(container.firstChild).toHaveAttribute("data-state", "ended"),
    { timeout: 3_000 },
  );
  expect(container.firstChild).toHaveAttribute("data-ended", "yes");
  expect(container.firstChild).toHaveAttribute("data-playing", "no");
  // Nothing in this test ever ran an animation frame.
  expect(animationFrameCallbacks.length).toBeGreaterThan(0);

  vi.restoreAllMocks();
});

test("a new stream starts not-ended (the previous chapter's end does not survive)", async () => {
  const bufferedEnd = 4;
  let simulatedCurrentTime = 4;
  const animationFrameCallbacks: FrameRequestCallback[] = [];

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(
    (callback: FrameRequestCallback) => {
      animationFrameCallbacks.push(callback);
      return animationFrameCallbacks.length;
    },
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    arrayBuffer: async () => new Uint8Array([1]).buffer,
  })) as unknown as typeof fetch;

  function Harness({ anchorIndex }: { anchorIndex: number }) {
    const { audioRef, hasEnded, playerState } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: anchorIndex,
      playIntent: true,
      isTerminal: true,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => false,
      });
    }, [audioRef]);

    return (
      <div data-ended={hasEnded ? "yes" : "no"} data-state={playerState}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container, rerender } = render(<Harness anchorIndex={0} />);
  const audio = container.querySelector("audio");

  act(() => {
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "ended"),
  );
  expect(container.firstChild).toHaveAttribute("data-ended", "yes");

  // A chapter switch (or any stream rebuild) is a new playback session: the
  // finished state must not be attributed to the new stream, or the next
  // chapter auto-advances the moment it loads.
  simulatedCurrentTime = 0;
  rerender(<Harness anchorIndex={1} />);

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-ended", "no"),
  );

  vi.restoreAllMocks();
});

test("a self-pause at the end ends the chapter before the intent is cleared", async () => {
  // The reported desktop-vs-phone split: Firefox fires `ended`, and Chromium on
  // Android pauses the element at the end of the MSE stream instead. The
  // provider's `pause` handler clears the play intent for a terminal job (that
  // is how the play button returns to "Play"), so a reconcile tick one moment
  // later can no longer tell "the listener paused" from "the stream ran out" —
  // and the chapter never advanced. The pause handler must decide right then.
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  let simulatedPaused = true;

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness({ intent }: { intent: boolean }) {
    const { audioRef, hasEnded, playerState } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: 0,
      playIntent: intent,
      isTerminal: true,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => simulatedPaused,
      });
    }, [audioRef]);

    return (
      <div data-ended={hasEnded ? "yes" : "no"} data-state={playerState}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container, rerender } = render(<Harness intent />);
  const audio = container.querySelector("audio");
  await waitFor(() => expect(bufferedEnd).toBe(4));

  act(() => {
    simulatedCurrentTime = 3.9;
    simulatedPaused = false;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  act(() => {
    simulatedCurrentTime = 4;
    simulatedPaused = true;
    audio?.dispatchEvent(new Event("pause"));
  });
  // What the provider does in response to that pause, before any tick.
  rerender(<Harness intent={false} />);

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-ended", "yes"),
  );
  expect(container.firstChild).toHaveAttribute("data-state", "ended");
});

test("a terminal chapter whose playhead freezes near the end still ends (no event at all)", async () => {
  // Android Chromium's other ending: no `ended`, no `pause`, and a buffered end
  // that does not line up with the manifest duration. The playhead just stops.
  // Desktop Firefox fires `ended`, so only a browser matrix catches this.
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, hasEnded, playerState } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: 0,
      playIntent: true,
      isTerminal: true,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => false,
      });
    }, [audioRef]);

    return (
      <div data-ended={hasEnded ? "yes" : "no"} data-state={playerState}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");
  await waitFor(() => expect(bufferedEnd).toBe(4));

  act(() => {
    simulatedCurrentTime = 3.9;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  // The audio stops 0.8s short of the manifest duration, because the engine's
  // final buffered timestamp disagrees with the summed chunk durations — the
  // exact mismatch that made the precise "buffered end reached" rule miss.
  act(() => {
    simulatedCurrentTime = 3.2;
    bufferedEnd = 3.2;
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(
    () => {
      expect(container.firstChild).toHaveAttribute("data-ended", "yes");
      expect(container.firstChild).toHaveAttribute("data-state", "ended");
    },
    { timeout: 5_000 },
  );
});

test("recognizes a mobile MSE pause at the terminal end without ended", async () => {
  let bufferedEnd = 0;
  let simulatedCurrentTime = 0;
  let simulatedPaused = true;

  installBufferedAudioState(() => bufferedEnd);
  installRecordingMediaSource([], () => bufferedEnd);
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/init")) {
      bufferedEnd = 0.5;
      return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
    }
    bufferedEnd = 4;
    return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  }) as unknown as typeof fetch;

  function Harness() {
    const { audioRef, hasEnded, playerState } = useMediaSourcePlayer({
      jobId: "job-1",
      manifest: buildManifest([0, 1]),
      playbackAnchorIndex: 0,
      playIntent: true,
      isTerminal: true,
    });

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      Object.defineProperty(audio, "currentTime", {
        configurable: true,
        get: () => simulatedCurrentTime,
        set: (value: number) => {
          simulatedCurrentTime = value;
        },
      });
      Object.defineProperty(audio, "paused", {
        configurable: true,
        get: () => simulatedPaused,
      });
    }, [audioRef]);

    return (
      <div data-ended={hasEnded ? "yes" : "no"} data-state={playerState}>
        <audio ref={audioRef} />
      </div>
    );
  }

  const { container } = render(<Harness />);
  const audio = container.querySelector("audio");
  expect(audio).not.toBeNull();

  await waitFor(() => expect(bufferedEnd).toBe(4));

  act(() => {
    simulatedCurrentTime = 3.9;
    simulatedPaused = false;
    audio?.dispatchEvent(new Event("play"));
    audio?.dispatchEvent(new Event("timeupdate"));
  });
  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-state", "playing"),
  );

  // Chromium/Vivaldi on a phone can pause at the end of an MSE stream without
  // dispatching `ended`. The end transition itself must still publish hasEnded;
  // waiting for a second frozen animation frame loses the signal after the
  // player stops its rAF loop.
  act(() => {
    simulatedCurrentTime = 4;
    simulatedPaused = true;
    audio?.dispatchEvent(new Event("timeupdate"));
  });

  await waitFor(() =>
    expect(container.firstChild).toHaveAttribute("data-ended", "yes"),
  );
  expect(container.firstChild).toHaveAttribute("data-state", "ended");
});

describe("streaming window", () => {
  /**
   * These tests drive the playhead by hand: jsdom has no media clock, so
   * `currentTime` is a getter over a mutable variable that the test advances and
   * then announces with a `timeupdate` event (the signal a real element emits).
   */
  const LONG_JOB_SECONDS = 400;

  beforeEach(() => {
    invalidatePlaybackBufferCache();
    // The window is the listener's setting now, measured in chunks. These tests
    // exercise the geometry with 2s chunks, so pin the equivalent of the old
    // 240s ahead / 120s behind defaults.
    setPlaybackBuffer({ aheadChunks: 120, behindChunks: 60 });
  });

  afterEach(() => {
    resetPlaybackBuffer();
    invalidatePlaybackBufferCache();
  });

  test("appends only the audio inside the lookahead window", async () => {
    const log = createStreamLog();
    installStreamingMediaSource(log);
    let bufferedEnd = 0;
    installBufferedRanges(() =>
      bufferedEnd > 0 ? [{ start: 0, end: bufferedEnd }] : [],
    );

    const chunkCount = LONG_JOB_SECONDS / 2;
    const fetchedIndexes: number[] = [];
    installSegmentFetch((index) => {
      fetchedIndexes.push(index);
      bufferedEnd = (index + 1) * 2;
    });

    function Harness() {
      const { audioRef, appendedChunksCount } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest(
          Array.from({ length: chunkCount }, (_, index) => index),
        ),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      return (
        <div data-appended={String(appendedChunksCount)}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);

    // 240s of lookahead / 2s chunks = chunks 0..119. Chunk 120 starts *at* the
    // window edge and must never be fetched.
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-appended", "120"),
    );
    expect(fetchedIndexes).toContain(119);
    expect(fetchedIndexes).not.toContain(120);
    expect(fetchedIndexes).not.toContain(400);
    expect(log.appended).toHaveLength(121);
  });

  test("extends the window as the playhead advances", async () => {
    const log = createStreamLog();
    installStreamingMediaSource(log);
    let bufferedEnd = 0;
    let playhead = 0;
    installBufferedRanges(() =>
      bufferedEnd > 0 ? [{ start: 0, end: bufferedEnd }] : [],
    );
    installSegmentFetch((index) => {
      bufferedEnd = (index + 1) * 2;
    });

    const chunkCount = LONG_JOB_SECONDS / 2;

    function Harness() {
      const { audioRef, appendedChunksCount } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest(
          Array.from({ length: chunkCount }, (_, index) => index),
        ),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });

      useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
          return;
        }
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          get: () => playhead,
          set: (value: number) => {
            playhead = value;
          },
        });
      }, [audioRef]);

      return (
        <div data-appended={String(appendedChunksCount)}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-appended", "120"),
    );

    // Halfway through the buffered window: the lookahead is topped back up from
    // the new playhead instead of the stream growing to the whole document.
    act(() => {
      // Near the end of the stream the window reaches the last chunk.
      playhead = 380;
      container.querySelector("audio")?.dispatchEvent(new Event("timeupdate"));
    });

    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-appended", "200"),
    );
  });

  test("evicts played audio behind the keep-behind margin without rebuilding the stream", async () => {
    // The window is measured in chunks now, so the manifest has to be long
    // enough to express "60 chunks (120s) of history" — a 5-chunk stream cannot.
    setPlaybackBuffer({ aheadChunks: 2, behindChunks: 2 });
    const log = createStreamLog();
    installStreamingMediaSource(log);
    let bufferedEnd = 0;
    let playhead = 0;
    installBufferedRanges(() =>
      bufferedEnd > 0 ? [{ start: 0, end: bufferedEnd }] : [],
    );
    installSegmentFetch((index) => {
      bufferedEnd = (index + 1) * 2;
    });

    function Harness() {
      const { audioRef, appendedChunksCount } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1, 2, 3, 4]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });

      useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
          return;
        }
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          get: () => playhead,
          set: (value: number) => {
            playhead = value;
          },
        });
      }, [audioRef]);

      return (
        <div data-appended={String(appendedChunksCount)}>
          <audio ref={audioRef} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-appended", "2"),
    );

    act(() => {
      playhead = 4;
      container.querySelector("audio")?.dispatchEvent(new Event("timeupdate"));
    });
    // 100s in, the whole stream is still inside the 120s keep-behind margin.
    expect(log.removed).toEqual([]);

    act(() => {
      playhead = 12;
      container.querySelector("audio")?.dispatchEvent(new Event("timeupdate"));
    });

    // The exact boundary is unit-tested (`chunkWindowBehindSeconds`); here the
    // contract is that the front is trimmed and the stream is NOT reopened.
    await waitFor(() => expect(log.removed.length).toBeGreaterThan(0));
    // Eviction trims the front of the same stream; it never reopens it.
    expect(log.mediaSourceCount).toBe(1);
  });

  test("stays in the loading state until a seek outside the loaded audio arrives", async () => {
    const log = createStreamLog();
    installStreamingMediaSource(log);
    let bufferedEnd = 0;
    let playhead = 0;
    installBufferedRanges(() =>
      bufferedEnd > 0 ? [{ start: 0, end: bufferedEnd }] : [],
    );

    let releaseChunk: () => void = () => {};
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    installSegmentFetch(
      (index) => {
        bufferedEnd = (index + 1) * 2;
      },
      new Map([[5, chunkGate]]),
    );

    const onSeekApplied = vi.fn();

    function Harness() {
      const [pendingSeek, setPendingSeek] = useState<number | null>(null);
      const { audioRef, currentTimeSeconds, isLoadingAudio, isStreamPrimed } =
        useMediaSourcePlayer({
          jobId: "job-1",
          manifest: buildManifest([0, 1, 2, 3, 4, 5]),
          playbackAnchorIndex: 0,
          playIntent: false,
          isTerminal: false,
          pendingSeekSeconds: pendingSeek,
          onSeekApplied: () => {
            setPendingSeek(null);
            onSeekApplied();
          },
        });

      useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
          return;
        }
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          get: () => playhead,
          set: (value: number) => {
            playhead = value;
          },
        });
      }, [audioRef]);

      return (
        <div
          data-loading={isLoadingAudio ? "yes" : "no"}
          data-primed={isStreamPrimed ? "yes" : "no"}
          data-time={currentTimeSeconds.toFixed(1)}
        >
          <audio ref={audioRef} />
          <button onClick={() => setPendingSeek(11)} type="button">
            seek
          </button>
        </div>
      );
    }

    const { container } = render(<Harness />);

    // The stream is primed and buffered through chunk 4 (10s); chunk 5 — which
    // holds the 11s target — is still in flight.
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-primed", "yes"),
    );
    await waitFor(() => expect(log.appended).toHaveLength(5 + 1));

    act(() => {
      (container.querySelector("button") as HTMLButtonElement).click();
    });

    // The listener asked for audio this client does not hold: spinner on, no seek
    // applied, and the clock does not jump to a clamped position.
    expect(container.firstChild).toHaveAttribute("data-loading", "yes");
    expect(container.firstChild).toHaveAttribute("data-time", "0.0");
    expect(onSeekApplied).not.toHaveBeenCalled();

    await act(async () => {
      releaseChunk();
      await chunkGate;
    });

    await waitFor(() => expect(onSeekApplied).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-time", "11.0"),
    );
    expect(container.firstChild).toHaveAttribute("data-loading", "no");
    expect(playhead).toBeCloseTo(11, 5);
  });

  test("reopening the stream at the same anchor applies a seek into evicted audio", async () => {
    const log = createStreamLog();
    installStreamingMediaSource(log);
    let ranges: Array<{ start: number; end: number }> = [];
    let playhead = 0;
    installBufferedRanges(() => ranges);
    installSegmentFetch((index) => {
      ranges = [{ start: 0, end: (index + 1) * 2 }];
    });

    const onSeekApplied = vi.fn();

    function Harness() {
      const [pendingSeek, setPendingSeek] = useState<number | null>(null);
      const [restartKey, setRestartKey] = useState(0);
      const { audioRef, isLoadingAudio, currentTimeSeconds } =
        useMediaSourcePlayer({
          jobId: "job-1",
          manifest: buildManifest([0, 1, 2, 3, 4, 5]),
          playbackAnchorIndex: 0,
          playIntent: false,
          isTerminal: false,
          pendingSeekSeconds: pendingSeek,
          onSeekApplied: () => {
            setPendingSeek(null);
            onSeekApplied();
          },
          streamRestartKey: restartKey,
        });

      useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
          return;
        }
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          get: () => playhead,
          set: (value: number) => {
            playhead = value;
          },
        });
      }, [audioRef]);

      return (
        <div
          data-loading={isLoadingAudio ? "yes" : "no"}
          data-time={currentTimeSeconds.toFixed(1)}
        >
          <audio ref={audioRef} />
          <button
            onClick={() => {
              setPendingSeek(3);
              setRestartKey((key) => key + 1);
            }}
            type="button"
          >
            seek evicted
          </button>
        </div>
      );
    }

    const { container } = render(<Harness />);
    await waitFor(() => expect(log.appended).toHaveLength(6 + 1));

    // The listener played on: everything before 9s has been evicted.
    ranges = [{ start: 9, end: 12 }];

    act(() => {
      (container.querySelector("button") as HTMLButtonElement).click();
    });
    // The reopened stream starts empty and is filled again from its origin.
    ranges = [];

    expect(container.firstChild).toHaveAttribute("data-loading", "yes");

    await waitFor(() => expect(onSeekApplied).toHaveBeenCalledTimes(1));
    // A second MediaSource proves the stream was reopened rather than clamped.
    expect(log.mediaSourceCount).toBe(2);
    expect(playhead).toBeCloseTo(3, 5);
    expect(container.firstChild).toHaveAttribute("data-loading", "no");
  });

  test("frees played audio and retries once when the browser reports a full SourceBuffer", async () => {
    const log = createStreamLog();
    log.remainingAppendFailures.set(3, 1);
    installStreamingMediaSource(log);
    let playhead = 300;
    installBufferedRanges(() => [{ start: 0, end: 20 }]);
    installSegmentFetch(() => {});

    function Harness() {
      const { audioRef, appendedChunksCount, lastPlayerError } =
        useMediaSourcePlayer({
          jobId: "job-1",
          manifest: buildManifest([0, 1, 2, 3, 4]),
          playbackAnchorIndex: 0,
          playIntent: false,
          isTerminal: false,
        });

      useEffect(() => {
        const audio = audioRef.current;
        if (!audio) {
          return;
        }
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          get: () => playhead,
          set: (value: number) => {
            playhead = value;
          },
        });
      }, [audioRef]);

      return (
        <div data-appended={String(appendedChunksCount)}>
          <audio ref={audioRef} />
          <span data-testid="error">{lastPlayerError}</span>
        </div>
      );
    }

    const { container } = render(<Harness />);

    await waitFor(() =>
      expect(container.firstChild).toHaveAttribute("data-appended", "5"),
    );
    expect(log.removed.length).toBeGreaterThan(0);
    expect(container.querySelector("span")).toBeEmptyDOMElement();
  });

  test("reports a readable error when a full SourceBuffer cannot be recovered", async () => {
    const log = createStreamLog();
    log.remainingAppendFailures.set(0, 10);
    installStreamingMediaSource(log);
    // Nothing buffered yet, so there is nothing the player can free.
    installBufferedRanges(() => []);
    installSegmentFetch(() => {});

    function Harness() {
      const { audioRef, lastPlayerError } = useMediaSourcePlayer({
        jobId: "job-1",
        manifest: buildManifest([0, 1]),
        playbackAnchorIndex: 0,
        playIntent: false,
        isTerminal: false,
      });
      return (
        <div>
          <audio ref={audioRef} />
          <span data-testid="error">{lastPlayerError}</span>
        </div>
      );
    }

    const { container } = render(<Harness />);
    const error = container.querySelector('[data-testid="error"]');

    await waitFor(() =>
      expect(error).toHaveTextContent(/ran out of audio buffer space/i),
    );
    // The raw browser message never reaches the listener.
    expect(error).not.toHaveTextContent(/appendBuffer/i);
    expect(log.removed).toEqual([]);
  });
});

describe("pauses the playback owner did not ask for", () => {
  /**
   * jsdom has no media clock, so the playhead and `paused` are getters over
   * mutable variables the test moves by hand, announced with the events a real
   * element emits.
   */
  function installPlayback(get: () => { time: number; paused: boolean }) {
    Object.defineProperty(HTMLMediaElement.prototype, "paused", {
      configurable: true,
      get: () => get().paused,
    });
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
      configurable: true,
      get: () => get().time,
      set: (value: number) => {
        get().time = value;
      },
    });
  }

  function Harness({
    manifest,
    isTerminal = false,
    onExternalPause,
    onReady,
  }: {
    manifest: JobManifest;
    isTerminal?: boolean;
    onExternalPause?: () => void;
    onReady?: (controls: {
      pausePlayback: () => void;
      streamRestartKey: number;
    }) => void;
  }) {
    const { appendedChunksCount, audioRef, pausePlayback, isWaitingForData } =
      useMediaSourcePlayer({
        jobId: "job-1",
        manifest,
        playbackAnchorIndex: 0,
        playIntent: true,
        isTerminal,
        onExternalPause,
      });
    useEffect(() => {
      onReady?.({ pausePlayback, streamRestartKey: 0 });
    }, [onReady, pausePlayback]);
    return (
      <div
        data-appended={String(appendedChunksCount)}
        data-waiting={isWaitingForData ? "yes" : "no"}
      >
        <audio ref={audioRef} />
      </div>
    );
  }

  /** Render and let the initial appends land, so no update escapes `act`. */
  async function renderHarness(ui: ReactElement) {
    const result = render(ui);
    await waitFor(() =>
      expect(result.container.firstChild).toHaveAttribute("data-appended", "6"),
    );
    return result;
  }

  /** Any bytes will do: the SourceBuffer fake records and acknowledges them. */
  function installSegments() {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    })) as unknown as typeof fetch;
  }

  beforeEach(() => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
  });

  test("reports a pause that stopped real playback", async () => {
    const state = { time: 0, paused: false };
    installPlayback(() => state);
    installBufferedAudioState(() => 12);
    installRecordingMediaSource([], () => 12);
    installSegments();
    const onExternalPause = vi.fn();

    const { container } = await renderHarness(
      <Harness
        manifest={buildManifest([0, 1, 2, 3, 4, 5])}
        onExternalPause={onExternalPause}
      />,
    );
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no audio");

    act(() => {
      state.time = 3;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("timeupdate"));
    });

    // A headset/media key pauses the element directly; nothing in the app asked
    // for it, so the intent would otherwise stay true forever.
    act(() => {
      state.paused = true;
      audio.dispatchEvent(new Event("pause"));
    });

    expect(onExternalPause).toHaveBeenCalledTimes(1);
  });

  test("does not report a stop at the end of the rendered audio", async () => {
    // Producer starvation: the next rendered chunk resumes this, so the intent
    // has to survive (this is the mobile MSE pause at the end of the buffer).
    const state = { time: 0, paused: false };
    installPlayback(() => state);
    installBufferedAudioState(() => 12);
    installRecordingMediaSource([], () => 12);
    installSegments();
    const onExternalPause = vi.fn();

    const { container } = await renderHarness(
      <Harness
        manifest={buildManifest([0, 1, 2, 3, 4, 5])}
        onExternalPause={onExternalPause}
      />,
    );
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no audio");

    act(() => {
      state.time = 11.98;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("timeupdate"));
    });
    act(() => {
      state.paused = true;
      audio.dispatchEvent(new Event("pause"));
    });

    expect(onExternalPause).not.toHaveBeenCalled();
    expect(container.firstChild).toHaveAttribute("data-waiting", "yes");
  });

  test("does not report our own pause", async () => {
    const state = { time: 0, paused: false };
    installPlayback(() => state);
    installBufferedAudioState(() => 12);
    installRecordingMediaSource([], () => 12);
    installSegments();
    const onExternalPause = vi.fn();
    let controls: { pausePlayback: () => void } | null = null;

    const { container } = await renderHarness(
      <Harness
        manifest={buildManifest([0, 1, 2, 3, 4, 5])}
        onExternalPause={onExternalPause}
        onReady={(next) => {
          controls = next;
        }}
      />,
    );
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no audio");

    act(() => {
      state.time = 3;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("timeupdate"));
    });
    act(() => {
      state.paused = true;
      controls?.pausePlayback();
    });

    expect(onExternalPause).not.toHaveBeenCalled();
    // A stale "we paused" flag must not swallow the next real external pause.
    act(() => {
      state.paused = false;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("timeupdate"));
    });
    act(() => {
      state.time = 5;
      state.paused = true;
      audio.dispatchEvent(new Event("pause"));
    });
    expect(onExternalPause).toHaveBeenCalledTimes(1);
  });

  test("does not report a finished chapter as an external pause", async () => {
    const state = { time: 0, paused: false };
    installPlayback(() => state);
    installBufferedAudioState(() => 12);
    installRecordingMediaSource([], () => 12);
    installSegments();
    const onExternalPause = vi.fn();

    const { container } = await renderHarness(
      <Harness
        manifest={buildManifest([0, 1, 2, 3, 4, 5])}
        isTerminal
        onExternalPause={onExternalPause}
      />,
    );
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no audio");

    act(() => {
      state.time = 11.9;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("timeupdate"));
    });
    act(() => {
      state.paused = true;
      audio.dispatchEvent(new Event("pause"));
    });

    // The end rules own this one: they set `hasEnded` and let the folder move on.
    expect(onExternalPause).not.toHaveBeenCalled();
  });
});
