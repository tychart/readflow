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
      source: {
        initSegmentUrl: null,
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        audioEpoch: 0,
      },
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

it("keeps the play intent through an engine pause, so playback can resume", () => {
  // Android suspends a background stream and then lets it resume. Treating that
  // pause as "the listener stopped" cleared the only flag that retries it, and
  // the chapter stayed silent until the screen came back on.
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

  act(() => {
    usePlayerStore.getState().setPlayIntent(true);
  });
  act(() => {
    audio?.dispatchEvent(new Event("pause"));
  });

  expect(usePlayerStore.getState().playIntent).toBe(true);
});
