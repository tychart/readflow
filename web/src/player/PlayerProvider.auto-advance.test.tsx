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
}

function makePlayer({
  hasEnded = false,
  renderedDurationSeconds = 30,
  isActuallyPlaying = false,
}: PlayerOverrides = {}): Record<string, unknown> {
  return {
    audioRef: { current: null },
    appendedChunksCount: 1,
    bufferedUntilSeconds: renderedDurationSeconds,
    currentTimeSeconds: renderedDurationSeconds,
    diagnostics: {
      paused: !isActuallyPlaying,
      readyState: 4,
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
  usePlayerStore.getState().setSource({
    manifest: null,
    anchorIndex: 0,
    anchorOffsetSeconds: 0,
    durationSeconds: 30,
  });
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

it("hands the next folder job to the player when playback reaches the end", async () => {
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
  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", { autoplay: true });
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
  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", { autoplay: true });
  expect(navigate).toHaveBeenCalledTimes(1);
  // No `?play=1`: the loader already started the audio.
  expect(navigate).toHaveBeenCalledWith("/jobs/job-2");
});

it("advances from a terminal playhead when mobile omits end signals", () => {
  openTerminalJob();
  usePlayerStore.getState().setPlayIntent(true);
  const { rerender } = render(
    <PlayerProvider>
      <p>reader</p>
    </PlayerProvider>,
  );

  media.player = makePlayer({ hasEnded: false, isActuallyPlaying: false });
  act(() => {
    rerender(
      <PlayerProvider>
        <p>reader</p>
      </PlayerProvider>,
    );
  });

  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", { autoplay: true });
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

  expect(loadJobIntoPlayer).toHaveBeenCalledWith("job-2", { autoplay: true });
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
