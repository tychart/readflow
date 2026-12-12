import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  clearNowPlaying,
  publishNowPlaying,
  registerNowPlayingCommands,
} from "./media-session";

/**
 * jsdom implements neither `navigator.mediaSession` nor `MediaMetadata`, so the
 * module has to be exercised against a stand-in for both.
 */
function installMediaSession() {
  const handlers = new Map<string, (() => void) | null>();
  const metadataHistory: Array<Record<string, unknown>> = [];
  const session = {
    metadata: null as unknown,
    playbackState: "none" as MediaSessionPlaybackState,
    setActionHandler: (action: string, handler: (() => void) | null) => {
      handlers.set(action, handler);
    },
    setPositionState: vi.fn(),
  };
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: session,
  });
  return { handlers, metadataHistory, session };
}

const nowPlaying = {
  durationSeconds: 600,
  positionSeconds: 120,
  playbackRate: 1.25,
  isPlaying: true,
};

beforeEach(() => {
  class FakeMediaMetadata {
    constructor(init: Record<string, unknown>) {
      Object.assign(this, init);
    }
  }
  vi.stubGlobal("MediaMetadata", FakeMediaMetadata);
});

afterEach(() => {
  delete (navigator as { mediaSession?: unknown }).mediaSession;
  clearNowPlaying();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registerNowPlayingCommands", () => {
  test("installs the transport actions the app implements and clears the rest", () => {
    const { handlers } = installMediaSession();

    registerNowPlayingCommands({
      play: vi.fn(),
      pause: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
    });

    expect(handlers.get("play")).toBeTypeOf("function");
    expect(handlers.get("pause")).toBeTypeOf("function");
    expect(handlers.get("nexttrack")).toBeTypeOf("function");
    expect(handlers.get("previoustrack")).toBeTypeOf("function");
    // Never leave a control on the lock screen that does nothing.
    for (const action of ["seekbackward", "seekforward", "seekto", "stop"]) {
      expect(handlers.get(action)).toBeNull();
    }
  });

  test("routes every action to the current commands", () => {
    const { handlers } = installMediaSession();
    const play = vi.fn();
    const pause = vi.fn();
    const next = vi.fn();
    const previous = vi.fn();

    registerNowPlayingCommands({ play, pause, next, previous });
    handlers.get("play")?.();
    handlers.get("pause")?.();
    handlers.get("nexttrack")?.();
    handlers.get("previoustrack")?.();

    expect(play).toHaveBeenCalledOnce();
    expect(pause).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(previous).toHaveBeenCalledOnce();
  });

  test("removes the actions when there is nothing to control", () => {
    const { handlers } = installMediaSession();

    registerNowPlayingCommands({
      play: vi.fn(),
      pause: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
    });
    registerNowPlayingCommands(null);

    expect(handlers.get("play")).toBeNull();
    expect(handlers.get("nexttrack")).toBeNull();
  });

  test("survives engines that reject an action", () => {
    const session = {
      metadata: null,
      playbackState: "none",
      setActionHandler: vi.fn(() => {
        throw new Error("NotSupportedError");
      }),
      setPositionState: vi.fn(),
    };
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: session,
    });

    expect(() =>
      registerNowPlayingCommands({
        play: vi.fn(),
        pause: vi.fn(),
        next: vi.fn(),
        previous: vi.fn(),
      }),
    ).not.toThrow();
  });
});

describe("publishNowPlaying", () => {
  test("publishes the chapter, the state and the playhead", () => {
    const { session } = installMediaSession();

    publishNowPlaying({ ...nowPlaying, title: "Chapter four" });

    expect(session.metadata).toMatchObject({
      title: "Chapter four",
      artist: "ReadFlow",
    });
    expect(session.playbackState).toBe("playing");
    expect(session.setPositionState).toHaveBeenCalledWith({
      duration: 600,
      playbackRate: 1.25,
      position: 120,
    });
  });

  test("clamps a playhead past the reported duration", () => {
    const { session } = installMediaSession();

    publishNowPlaying({
      ...nowPlaying,
      title: "Chapter four",
      positionSeconds: 900,
    });

    expect(session.setPositionState).toHaveBeenCalledWith(
      expect.objectContaining({ position: 600 }),
    );
  });

  test("replaces the metadata only when the chapter changes", () => {
    const { session } = installMediaSession();

    publishNowPlaying({ ...nowPlaying, title: "Chapter four" });
    const first = session.metadata;
    publishNowPlaying({
      ...nowPlaying,
      title: "Chapter four",
      positionSeconds: 130,
    });
    expect(session.metadata).toBe(first);
    expect(session.setPositionState).toHaveBeenCalledTimes(2);

    publishNowPlaying({ ...nowPlaying, title: "Chapter five" });
    expect(session.metadata).not.toBe(first);
  });

  test("skips the position clock when the duration is unknown", () => {
    const { session } = installMediaSession();

    publishNowPlaying({
      ...nowPlaying,
      title: "Chapter four",
      durationSeconds: 0,
    });

    expect(session.setPositionState).not.toHaveBeenCalled();
  });
});

describe("clearNowPlaying", () => {
  test("drops the metadata, the state and the controls", () => {
    const { handlers, session } = installMediaSession();
    registerNowPlayingCommands({
      play: vi.fn(),
      pause: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
    });
    publishNowPlaying({ ...nowPlaying, title: "Chapter four" });

    clearNowPlaying();

    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe("none");
    expect(handlers.get("play")).toBeNull();
  });

  test("is a no-op without a MediaSession API", () => {
    expect(() => clearNowPlaying()).not.toThrow();
    expect(() =>
      publishNowPlaying({ ...nowPlaying, title: "x" }),
    ).not.toThrow();
  });
});
