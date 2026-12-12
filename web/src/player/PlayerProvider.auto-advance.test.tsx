import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  invalidateReaderSettingsCache,
  resetReaderSettings,
  setReaderSettings,
} from "../state/reader-settings";
import { PlayerProvider } from "./PlayerProvider";
import {
  registerPlayerNavigate,
  resetPlayerStore,
  setViewedJobId,
  usePlayerStore,
} from "./player-store";

/**
 * `PlayerProvider` owns the auto-advance decision, but it can only be observed
 * through the media hook. Mocking that hook lets the test drive the one signal
 * the rule uses (`hasEnded`) instead of pretending jsdom decodes AAC — the
 * real hook's end detection is covered in `media-source.test.tsx`.
 */
const media = vi.hoisted(() => ({
  player: null as unknown as Record<string, unknown>,
}));

vi.mock("../lib/media-source", () => ({
  useMediaSourcePlayer: () => media.player,
}));

/**
 * The provider swaps the stream itself now (no route change), so this test
 * observes the handoff at the loader boundary. The loader is covered by
 * `load.test.ts`; here only the *decision* matters.
 */
const loadJobIntoPlayer = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./load", () => ({ loadJobIntoPlayer }));

interface PlayerOverrides {
  hasEnded?: boolean;
  renderedDurationSeconds?: number;
  isActuallyPlaying?: boolean;
  currentTimeSeconds?: number;
  bufferedUntilSeconds?: number;
  readyState?: number;
}

function makePlayer({
  hasEnded = false,
  renderedDurationSeconds = 30,
  isActuallyPlaying = false,
  currentTimeSeconds = renderedDurationSeconds,
  bufferedUntilSeconds = renderedDurationSeconds,
  readyState = 4,
}: PlayerOverrides = {}): Record<string, unknown> {
  return {
    audioRef: { current: null },
    appendedChunksCount: 1,
    bufferedUntilSeconds,
    currentTimeSeconds,
    diagnostics: {
      paused: !isActuallyPlaying,
      readyState,
      networkState: 1,
      playbackRate: 1,
    },
    hasEnded,
    isActuallyPlaying,
    isAutoplayBlocked: false,
    isLoadingAudio: false,
    isReady: true,
    isSecondsBehindRetainedAudio: () => false,
    isSecondsLoaded: () => true,
    isStreamPrimed: true,
    isWaitingForData: false,
    lastPlayerError: null,
    pausePlayback: vi.fn(),
    playerState: hasEnded ? "ended" : "ready_paused",
    playbackRate: 1,
    renderedDurationSeconds,
    requestUserGesturePlay: vi.fn(async () => true),
    seekToSeconds: vi.fn(),
    seekWithinBuffered: vi.fn(() => 0),
    setPlaybackRate: vi.fn(),
  };
}

function openTerminalJob(nextJobId: string | null = "job-2") {
  usePlayerStore.getState().openJob({
    id: "job-1",
    title: "First book",
    isTerminal: true,
    audioEpoch: 0,
    folderId: "books",
    nextJobId,
    previousJobId: null,
  });
  usePlayerStore
    .getState()
    .setStream({ manifest: null, chunks: [], durationSeconds: 30 });
}

const navigate = vi.fn();

beforeEach(() => {
  resetReaderSettings();
  invalidateReaderSettingsCache();
  registerPlayerNavigate(navigate);
  media.player = makePlayer();
});

afterEach(() => {
  cleanup();
  setViewedJobId(null);
  resetPlayerStore();
  registerPlayerNavigate(null);
  navigate.mockReset();
  loadJobIntoPlayer.mockReset();
  loadJobIntoPlayer.mockResolvedValue(true);
});

it("starts the next chapter at its beginning, not at its saved position", async () => {
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );
  expect(loadJobIntoPlayer).not.toHaveBeenCalled();

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(loadJobIntoPlayer).toHaveBeenCalledTimes(1);
  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", {
    autoplay: true,
    positionSeconds: 0,
  });
  // The listener is not looking at the chapter that ended, so the route stays
  // where it is and only the audio moves on.
  await act(async () => {});
  expect(navigate).not.toHaveBeenCalled();
});

it("follows the audio with the route only when the reader showed that chapter", async () => {
  setViewedJobId("job-1");
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  await act(async () => {});
  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", {
    autoplay: true,
    positionSeconds: 0,
  });
  expect(navigate).toHaveBeenCalledTimes(1);
  // No `?play=1`: the loader already started the audio.
  expect(navigate).toHaveBeenCalledWith("/jobs/job-2");
});

it("does not advance when continuous play is off", () => {
  setReaderSettings({ continuousPlay: false });
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(loadJobIntoPlayer).not.toHaveBeenCalled();
});

it("does not advance from the end of a job that has no next job", () => {
  openTerminalJob(null);
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(navigate).not.toHaveBeenCalled();
});

it("rechecks a finished job when folder metadata arrives after the end", () => {
  openTerminalJob(null);
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  expect(loadJobIntoPlayer).not.toHaveBeenCalled();

  // A mobile tab can miss the library update that supplies the folder
  // successor. The player must retry the already-observed end when that
  // metadata is reconciled, rather than requiring a second playback end.
  act(() => {
    usePlayerStore.getState().openJob({
      id: "job-1",
      title: "First book",
      isTerminal: true,
      audioEpoch: 0,
      folderId: "books",
      nextJobId: "job-2",
      previousJobId: null,
    });
  });

  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", {
    autoplay: true,
    positionSeconds: 0,
  });
});

it("does not advance when a gap stopped the stream before the job's end", () => {
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  // The stream could only play 12s of a 30s job (a failed chunk behind it).
  media.player = makePlayer({ hasEnded: true, renderedDurationSeconds: 12 });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(loadJobIntoPlayer).not.toHaveBeenCalled();
});

it("advances when the stream just runs out at the chapter's end (no event, no hasEnded)", async () => {
  // The phone case: the engine stopped the stream with no `ended` and no
  // `pause`, and no intent flag survived. The condition that needs no event at
  // all is what has to carry it.
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  // Playhead at the end, nothing buffered ahead, element stopped, readyState
  // below HAVE_FUTURE_DATA.
  media.player = makePlayer({
    hasEnded: false,
    isActuallyPlaying: false,
    readyState: 2,
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  // The first render after a chapter opens never decides (the outputs still
  // describe the previous one); the player ticks continuously, so mirror a tick.
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  await act(async () => {});
  expect(loadJobIntoPlayer).toHaveBeenCalledTimes(1);
  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", {
    autoplay: true,
    positionSeconds: 0,
  });

  // The same stuck state must not advance a second chapter.
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  await act(async () => {});
  expect(loadJobIntoPlayer).toHaveBeenCalledTimes(1);
});

it("does not treat a mid-chapter stall as the chapter ending", async () => {
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  // Stopped with nothing ahead, but only 12s into a 30s chapter: that is a gap
  // or a producer stall, not the end of the job.
  media.player = makePlayer({
    hasEnded: false,
    isActuallyPlaying: false,
    renderedDurationSeconds: 12,
    readyState: 2,
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  await act(async () => {});
  expect(loadJobIntoPlayer).not.toHaveBeenCalled();
});

it("does not advance a listener who paused with audio still buffered ahead", async () => {
  openTerminalJob();
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  // One second short of the end with a second still buffered, element paused by
  // the listener (readyState still HAVE_FUTURE_DATA).
  media.player = makePlayer({
    hasEnded: false,
    isActuallyPlaying: false,
    currentTimeSeconds: 29,
    bufferedUntilSeconds: 30,
    readyState: 4,
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  await act(async () => {});
  expect(loadJobIntoPlayer).not.toHaveBeenCalled();
});

it("a carried-over end never advances the chapter that just opened", async () => {
  // A `hasEnded` that survived a chapter switch must not advance the incoming
  // chapter — that is what skipped two chapters whenever both were about the
  // same length.
  openTerminalJob("job-2");
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: true });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });
  expect(loadJobIntoPlayer).toHaveBeenCalledTimes(1);

  act(() => {
    const store = usePlayerStore.getState();
    store.openJob({
      id: "job-2",
      title: "Second book",
      isTerminal: true,
      audioEpoch: 0,
      folderId: "books",
      nextJobId: "job-3",
      previousJobId: "job-1",
    });
    store.setStream({ manifest: null, chunks: [], durationSeconds: 30 });
    store.syncOutputs({
      currentTimeSeconds: 30,
      hasEnded: true,
      renderedDurationSeconds: 30,
    });
  });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(loadJobIntoPlayer).toHaveBeenCalledTimes(1);
  expect(loadJobIntoPlayer).not.toHaveBeenCalledWith(
    "job-3",
    expect.anything(),
  );
});
