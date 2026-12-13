import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import type { LibrarySnapshot } from "../../types/api";
import { LibraryTree } from "./LibraryTree";

const SNAPSHOT: LibrarySnapshot = {
  folders: [
    {
      id: "folder-1",
      name: "Books",
      parent_id: null,
      position: 0,
      job_count: 2,
      folder_count: 0,
      progress_fraction: 0,
    },
  ],
  jobs: [],
  trash_count: 3,
};

function buildProps(
  overrides: Partial<Parameters<typeof LibraryTree>[0]> = {},
) {
  return {
    snapshot: SNAPSHOT,
    currentFolderId: null,
    currentPage: "library" as const,
    expanded: new Set<string>(),
    onToggleExpanded: vi.fn(),
    onSelectFolder: vi.fn(),
    onOpenTrash: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
}

describe("LibraryTree", () => {
  test("shows the folder tree on library routes", () => {
    render(<LibraryTree {...buildProps()} />);

    expect(screen.getByRole("button", { name: "Library" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("button", { name: /^Books/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Playback" })).toBeNull();
  });

  test("replaces the folder tree with the settings pages", () => {
    const props = buildProps({
      currentPage: "settings",
      settingsPage: "voices",
    });
    render(<LibraryTree {...props} />);

    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: /^Books/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Playback" }),
    ).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("button", { name: "Voices" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(screen.getByRole("button", { name: "Playback" }));
    expect(props.onOpenSettings).toHaveBeenCalledWith("playback");
  });

  test("keeps the trash entry and its count on every route", () => {
    render(
      <LibraryTree
        {...buildProps({
          currentPage: "trash",
          snapshot: { ...SNAPSHOT, folders: [] },
        })}
      />,
    );

    const trash = screen.getByRole("button", { name: /^Trash/ });
    expect(trash).toHaveAttribute("aria-current", "page");
    expect(trash).toHaveTextContent("3");
  });

  test("works without a snapshot on the settings routes", () => {
    render(
      <LibraryTree
        {...buildProps({ snapshot: null, currentPage: "settings" })}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Settings" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Trash/ })).not.toBeNull();
  });
});
