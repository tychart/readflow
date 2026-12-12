import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { MAX_FOLLOW_STEPS, useReaderFollow } from "./useReaderFollow";

const scrollTo = vi.fn();

// Mutable layout, so a test can emulate the document growing once a jump puts
// previously-unmeasured chunk blocks on screen.
let scrollY = 0;
let chunkTop = 1_000;
let chunkHeight = 400;

/** The destination of the most recent scroll the hook issued. */
function lastScrollTop(): number {
  const options = scrollTo.mock.calls.at(-1)?.[0] as
    | { top: number }
    | undefined;
  return options?.top ?? Number.NaN;
}

/** Let React flush the frames in which the page settles. */
async function runFrames(count: number) {
  for (let frame = 0; frame < count; frame += 1) {
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => resolve(null)),
      );
    });
  }
}

function FollowHarness({
  enabled,
  onPause,
  activeChunkProgress = 0,
}: {
  enabled: boolean;
  onPause: () => void;
  activeChunkProgress?: number;
}) {
  const chunkRefs = useRef(new Map<number, HTMLDivElement>());
  const chromeRef = useRef<HTMLDivElement>(null);

  useReaderFollow({
    enabled,
    activeChunkIndex: 4,
    activeChunkProgress,
    chunkRefs,
    chromeRef,
    bottomInset: 24,
    motion: "animated",
    onPause,
  });

  return (
    <>
      <div
        ref={(element) => {
          chromeRef.current = element;
          if (element) {
            element.getBoundingClientRect = () => new DOMRect(0, 0, 1, 160);
          }
        }}
      />
      <div
        ref={(element) => {
          if (element) {
            element.getBoundingClientRect = () =>
              new DOMRect(0, chunkTop - scrollY, 400, chunkHeight);
            chunkRefs.current.set(4, element);
          } else {
            chunkRefs.current.delete(4);
          }
        }}
      />
    </>
  );
}

describe("useReaderFollow", () => {
  beforeEach(() => {
    scrollTo.mockReset();
    // The browser's own effect of a scroll: the page ends up at the target.
    scrollTo.mockImplementation((options: { top: number }) => {
      scrollY = options.top;
    });
    scrollY = 0;
    chunkTop = 1_000;
    chunkHeight = 400;
    vi.stubGlobal("scrollTo", scrollTo);
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      get: () => scrollY,
    });
    Object.defineProperty(document.documentElement, "scrollHeight", {
      configurable: true,
      get: () => chunkTop + 5_000,
    });
  });

  afterEach(() => {
    delete (document.documentElement as { scrollHeight?: number }).scrollHeight;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("aligns the reading position when smart follow starts", () => {
    render(<FollowHarness enabled onPause={vi.fn()} />);

    expect(lastScrollTop()).toBeCloseTo(605.92, 2);
    expect(scrollTo).toHaveBeenCalledWith({
      top: 605.92,
      behavior: "smooth",
    });
  });

  test("aims at the spoken point, not the start of a long chunk", () => {
    chunkHeight = 2_000;
    render(
      <FollowHarness activeChunkProgress={0.5} enabled onPause={vi.fn()} />,
    );

    // Halfway into the block, not its first line.
    expect(lastScrollTop()).toBeCloseTo(1_605.92, 2);
  });

  test("waits for native smooth scrolling to finish before choosing another target", async () => {
    const { rerender } = render(<FollowHarness enabled onPause={vi.fn()} />);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // Playback may advance while a long initial movement is still in flight. It
    // must not retarget that browser animation.
    rerender(
      <FollowHarness activeChunkProgress={1} enabled onPause={vi.fn()} />,
    );
    expect(scrollTo).toHaveBeenCalledTimes(1);

    await runFrames(6);
    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(lastScrollTop()).toBeCloseTo(1_005.92, 2);
  });

  test("finishes the jump once the page comes to rest, even while paused", async () => {
    render(<FollowHarness enabled onPause={vi.fn()} />);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // The blocks above the jump were still layout estimates while the page was
    // moving, so the reading point is much further down than it first measured.
    // This is the reported bug: a paused reader stopped a short distance down
    // and only continued after the button was toggled again.
    chunkTop = 3_000;
    await runFrames(6);

    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(lastScrollTop()).toBeCloseTo(2_605.92, 2);
  });

  test("settles when the browser stops moving even without reaching the target", async () => {
    render(<FollowHarness enabled onPause={vi.fn()} />);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // A long jump can be cut short (layout shift, an interrupted animation).
    // Wherever the page stops is where it is measured from.
    scrollY = 200;
    await runFrames(6);

    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  test("leaves an already visible reading position alone", () => {
    chunkTop = 300;
    render(<FollowHarness enabled onPause={vi.fn()} />);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  test("animates a short correction but jumps a long distance", () => {
    const { unmount } = render(<FollowHarness enabled onPause={vi.fn()} />);
    // 605px away: a calm smooth movement.
    expect(scrollTo).toHaveBeenCalledWith({
      top: 605.92,
      behavior: "smooth",
    });
    unmount();

    scrollTo.mockReset();
    scrollY = 0;
    chunkTop = 20_000;
    render(<FollowHarness enabled onPause={vi.fn()} />);
    // Far away: interpolating that would take seconds, so it is jumped.
    expect(scrollTo).toHaveBeenCalledWith({ top: 19_605.92, behavior: "auto" });
  });

  test("gives up after a bounded number of corrections", async () => {
    // A layout that keeps sliding away from wherever the page lands.
    scrollTo.mockImplementation((options: { top: number }) => {
      scrollY = options.top;
      chunkTop = options.top + 2_000;
    });

    render(<FollowHarness enabled onPause={vi.fn()} />);
    await runFrames(60);

    expect(scrollTo).toHaveBeenCalledTimes(MAX_FOLLOW_STEPS);
  });

  test("immediately pauses for direct user scroll intent", () => {
    const onPause = vi.fn();
    render(<FollowHarness enabled onPause={onPause} />);

    window.dispatchEvent(new WheelEvent("wheel"));
    expect(onPause).toHaveBeenCalledOnce();
  });

  test("does not intercept reader navigation while paused", () => {
    const onPause = vi.fn();
    render(<FollowHarness enabled={false} onPause={onPause} />);

    window.dispatchEvent(new WheelEvent("wheel"));
    expect(onPause).not.toHaveBeenCalled();
  });
});
