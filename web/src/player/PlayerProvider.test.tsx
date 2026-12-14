import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it } from "vitest";

import { PlayerProvider } from "./PlayerProvider";
import { resetPlayerStore, usePlayerStore } from "./player-store";

afterEach(() => {
  cleanup();
  resetPlayerStore();
});

function OpenJob() {
  useEffect(() => {
    usePlayerStore.getState().setPlaylist({
      chapters: [
        {
          jobId: "job-1",
          title: "A book",
          isTerminal: false,
          audioEpoch: 0,
          initSegmentUrl: "/api/jobs/chunks/init",
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          folderId: null,
          nextJobId: null,
          previousJobId: null,
          audioStartSeconds: 0,
          streamStartSeconds: 0,
          chunks: [],
          durationSeconds: 0,
          jobDurationSeconds: 0,
        },
      ],
    });
  }, []);
  return <p>reader page</p>;
}

it("keeps the audio element and the open job across a route change", () => {
  const { container, rerender } = render(
    <PlayerProvider>
      <OpenJob />
    </PlayerProvider>,
  );

  const host = container.querySelector<HTMLElement>(
    '[data-testid="reader-audio-host"]',
  );
  const audio = host?.shadowRoot?.querySelector("audio");
  expect(audio).toBeTruthy();
  expect(usePlayerStore.getState().job?.id).toBe("job-1");

  // Simulate navigating from the reader to the library: the routed children
  // unmount, but the provider (and therefore the media element) does not.
  rerender(
    <PlayerProvider>
      <p>library page</p>
    </PlayerProvider>,
  );

  const hostAfter = container.querySelector<HTMLElement>(
    '[data-testid="reader-audio-host"]',
  );
  expect(hostAfter).toBe(host);
  expect(hostAfter?.shadowRoot?.querySelector("audio")).toBe(audio);
  expect(usePlayerStore.getState().job?.id).toBe("job-1");
  expect(usePlayerStore.getState().job?.id).toBe("job-1");
});

it("adopts a pause the transport did not request", () => {
  // A media key or the OS pauses the element directly: it never reaches
  // `pausePlaybackIntent`. Leaving the intent at true left the playbar on
  // “Starting…” with a spinner while nothing played, and every later media key
  // press repeated the same pause. The element is the authority.
  const { container } = render(
    <PlayerProvider>
      <OpenJob />
    </PlayerProvider>,
  );
  const host = container.querySelector<HTMLElement>(
    '[data-testid="reader-audio-host"]',
  );
  const audio = host?.shadowRoot?.querySelector("audio");
  expect(audio).toBeTruthy();
  // jsdom reports every element as paused; the hook reads the element, so the
  // test has to model a stream that is actually running.
  let paused = false;
  Object.defineProperty(audio as HTMLAudioElement, "paused", {
    configurable: true,
    get: () => paused,
  });

  act(() => {
    usePlayerStore.getState().setPlayIntent(true);
  });
  act(() => {
    audio?.dispatchEvent(new Event("play"));
  });
  act(() => {
    paused = true;
    audio?.dispatchEvent(new Event("pause"));
  });

  expect(usePlayerStore.getState().playIntent).toBe(false);
});

it("adopts a play the transport did not request", () => {
  // The opposite case, and why the two must be reconciled symmetrically: the OS
  // resuming the element (or a media key while we report "paused") is the
  // listener playing, and the intent has to agree with what is audible.
  const { container } = render(
    <PlayerProvider>
      <OpenJob />
    </PlayerProvider>,
  );
  const host = container.querySelector<HTMLElement>(
    '[data-testid="reader-audio-host"]',
  );
  const audio = host?.shadowRoot?.querySelector("audio");
  expect(audio).toBeTruthy();
  expect(usePlayerStore.getState().playIntent).toBe(false);

  act(() => {
    audio?.dispatchEvent(new Event("play"));
  });

  expect(usePlayerStore.getState().playIntent).toBe(true);
});
