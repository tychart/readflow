import { useMemo } from "react";

import type { LibrarySnapshot } from "../../types/api";
import type { SettingsPage } from "./AppShell";
import { buildFolderTree, type FolderNode } from "./library-model";

interface LibraryTreeProps {
  /** Null on routes that do not need folders (the settings pages). */
  snapshot: LibrarySnapshot | null;
  currentFolderId: string | null;
  /**
   * Which top-level entry the route is showing. Trash and Settings render the
   * same tree, so exactly one entry is highlighted.
   */
  currentPage?: "library" | "trash" | "settings";
  /** The highlighted page while `currentPage` is "settings". */
  settingsPage?: SettingsPage;
  expanded: ReadonlySet<string>;
  onToggleExpanded: (folderId: string) => void;
  onSelectFolder: (folderId: string | null) => void;
  onOpenTrash: () => void;
  onOpenSettings: (page: SettingsPage) => void;
}

const SETTINGS_ENTRIES: ReadonlyArray<{ page: SettingsPage; label: string }> = [
  { page: "playback", label: "Playback" },
  { page: "voices", label: "Voices" },
];

const ENTRY_BASE =
  "w-full rounded-lg px-2 py-1.5 text-left text-sm transition-colors";

/**
 * Top-level navigation plus the current section's list.
 *
 * Library, Settings and Trash are always present. Below them sits the current
 * section: the folder tree on the library/trash routes, and the settings pages
 * on the settings routes. That keeps folders — the library's only grouping
 * concept — where they are useful instead of showing them beside a form.
 */
export function LibraryTree({
  snapshot,
  currentFolderId,
  currentPage = "library",
  settingsPage,
  expanded,
  onToggleExpanded,
  onSelectFolder,
  onOpenTrash,
  onOpenSettings,
}: LibraryTreeProps) {
  const { roots } = useMemo(
    () =>
      buildFolderTree(snapshot ?? { folders: [], jobs: [], trash_count: 0 }),
    [snapshot],
  );
  const librarySelected = currentPage === "library" && currentFolderId === null;
  const settingsSelected = currentPage === "settings";
  const trashSelected = currentPage === "trash";

  const renderNode = (node: FolderNode, depth: number) => {
    const isOpen = expanded.has(node.folder.id);
    const hasChildren = node.folders.length > 0;
    const selected = node.folder.id === currentFolderId;
    return (
      <li key={node.folder.id}>
        <div
          className={`group flex items-center gap-1 rounded-lg pr-1 ${
            selected
              ? "bg-[var(--amber-soft)] text-[var(--amber)]"
              : "text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
          }`}
          style={{ paddingLeft: `${depth * 12}px` }}
        >
          <button
            aria-label={isOpen ? "Collapse folder" : "Expand folder"}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded transition ${
              hasChildren ? "opacity-70 hover:opacity-100" : "opacity-0"
            }`}
            disabled={!hasChildren}
            onClick={() => onToggleExpanded(node.folder.id)}
            tabIndex={hasChildren ? 0 : -1}
            type="button"
          >
            <svg
              aria-hidden="true"
              className={`h-3 w-3 transition-transform ${isOpen ? "rotate-90" : ""}`}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              viewBox="0 0 12 12"
            >
              <path d="M4 2l4 4-4 4" />
            </svg>
          </button>
          <button
            aria-current={selected ? "page" : undefined}
            className="min-w-0 flex-1 truncate py-1.5 text-left text-sm font-medium"
            onClick={() => onSelectFolder(node.folder.id)}
            type="button"
          >
            {node.folder.name}
          </button>
          {node.folder.job_count > 0 ? (
            <span className="shrink-0 pr-1 text-[10px] tabular-nums opacity-60">
              {node.folder.job_count}
            </span>
          ) : null}
        </div>
        {hasChildren && isOpen ? (
          <ul>{node.folders.map((child) => renderNode(child, depth + 1))}</ul>
        ) : null}
      </li>
    );
  };

  return (
    <nav aria-label="Navigation" className="flex h-full flex-col">
      <ul className="space-y-0.5">
        <li>
          <button
            aria-current={librarySelected ? "page" : undefined}
            className={`${ENTRY_BASE} font-semibold ${
              librarySelected
                ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                : "text-[var(--ink-primary)] hover:bg-[var(--hover-bg)]"
            }`}
            onClick={() => onSelectFolder(null)}
            type="button"
          >
            Library
          </button>
        </li>
        <li>
          <button
            aria-current={settingsSelected ? "page" : undefined}
            className={`${ENTRY_BASE} ${
              settingsSelected
                ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                : "text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
            }`}
            onClick={() => onOpenSettings(settingsPage ?? "playback")}
            type="button"
          >
            Settings
          </button>
          {/* The section list: only while Settings is the current route, so the
              sidebar always describes where you are rather than every place
              you could go. */}
          {settingsSelected ? (
            <ul aria-label="Settings pages" className="mt-0.5 space-y-0.5">
              {SETTINGS_ENTRIES.map((entry) => (
                <li key={entry.page}>
                  <button
                    aria-current={
                      settingsPage === entry.page ? "page" : undefined
                    }
                    className={`${ENTRY_BASE} pl-6 ${
                      settingsPage === entry.page
                        ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                        : "text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
                    }`}
                    onClick={() => onOpenSettings(entry.page)}
                    type="button"
                  >
                    {entry.label}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </li>
        <li>
          {/* Trash is a top-level destination, so it sits with Library rather
              than at the bottom of the tree. `mt-auto` put it at the bottom of
              the *page-length* sidebar, which pushed it out of view as soon as a
              folder had a few rows. */}
          <button
            aria-current={trashSelected ? "page" : undefined}
            className={`${ENTRY_BASE} flex items-center justify-between gap-2 ${
              trashSelected
                ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                : "text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink-primary)]"
            }`}
            onClick={onOpenTrash}
            type="button"
          >
            <span>Trash</span>
            {snapshot && snapshot.trash_count > 0 ? (
              <span className="rounded-full bg-[var(--hover-bg)] px-1.5 text-[10px] tabular-nums">
                {snapshot.trash_count}
              </span>
            ) : null}
          </button>
        </li>

        {currentPage === "settings" ? null : (
          <>
            <li
              aria-hidden="true"
              className="my-1.5 border-t border-[var(--line)]"
            />
            {roots.map((node) => renderNode(node, 0))}
            {roots.length === 0 ? (
              <li className="px-2 py-2 text-xs text-[var(--ink-secondary)]">
                No folders yet.
              </li>
            ) : null}
          </>
        )}
      </ul>
    </nav>
  );
}
