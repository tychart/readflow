import { type ReactNode, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import type { LibrarySnapshot } from "../../types/api";
import { LibraryTree } from "./LibraryTree";
import { folderPath } from "./library-model";

interface AppShellProps {
  /** The library snapshot, or null on routes that do not need folders. */
  snapshot: LibrarySnapshot | null;
  /** The folder route; `null` is the library root. */
  currentFolderId: string | null;
  /**
   * Which top-level destination the route is on. The same frame is shared by
   * the library, trash and settings routes; only the highlighted entry and the
   * contextual list below the divider differ.
   */
  currentPage?: "library" | "trash" | "settings";
  /** The highlighted settings page while `currentPage` is "settings". */
  settingsPage?: SettingsPage;
  children: ReactNode;
}

export type SettingsPage = "playback" | "voices";

const SETTINGS_ROUTES: Record<SettingsPage, string> = {
  playback: "/settings/playback",
  voices: "/settings/voices",
};

/**
 * The app frame: navigation on the left (a drawer on phones), content on the
 * right.
 *
 * Shared by the library, trash and settings routes so the sidebar is identical
 * everywhere — the same top-level entries, the same folders when relevant — and
 * only the highlighted entry and the contextual list change.
 */
export function AppShell({
  snapshot,
  currentFolderId,
  currentPage = "library",
  settingsPage,
  children,
}: AppShellProps) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const isPhone = useMediaQuery(
    "(max-width: 767px)",
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  );

  // Keep the path to the open folder expanded whenever the route changes.
  useEffect(() => {
    if (!snapshot || !currentFolderId) return;
    const ancestors = folderPath(snapshot.folders, currentFolderId);
    if (ancestors.length === 0) return;
    setExpanded((previous) => {
      if (ancestors.every((folder) => previous.has(folder.id))) {
        return previous;
      }
      const next = new Set(previous);
      for (const folder of ancestors) next.add(folder.id);
      return next;
    });
  }, [currentFolderId, snapshot]);

  // Navigating always closes the phone drawer; it covered the page it was
  // navigating away from.
  useEffect(() => {
    setDrawerOpen(false);
  }, [currentFolderId, currentPage, settingsPage]);

  const openFolder = (folderId: string | null) => {
    navigate(folderId ? `/library/${folderId}` : "/");
    setDrawerOpen(false);
  };

  const openTrash = () => {
    navigate("/trash");
    setDrawerOpen(false);
  };

  const openSettings = (page: SettingsPage) => {
    navigate(SETTINGS_ROUTES[page]);
    setDrawerOpen(false);
  };

  const toggleExpanded = (folderId: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const tree = (
    <LibraryTree
      currentFolderId={currentFolderId}
      currentPage={currentPage}
      expanded={expanded}
      onOpenSettings={openSettings}
      onOpenTrash={openTrash}
      onSelectFolder={openFolder}
      onToggleExpanded={toggleExpanded}
      settingsPage={settingsPage}
      snapshot={snapshot}
    />
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 md:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="hidden min-h-[60vh] border-r border-[var(--line)] pr-4 md:block">
        {tree}
      </aside>

      {isPhone ? (
        <button
          className="mb-2 flex items-center gap-2 rounded-lg border border-[var(--line)] px-3 py-2 text-sm text-[var(--ink-primary)]"
          onClick={() => setDrawerOpen(true)}
          type="button"
        >
          <svg aria-hidden="true" height="14" viewBox="0 0 16 16" width="14">
            <path
              d="M2 4h12M2 8h12M2 12h12"
              stroke="currentColor"
              strokeWidth="1.6"
            />
          </svg>
          {currentPage === "settings" ? "Settings" : "Folders"}
        </button>
      ) : null}

      <div className="min-w-0">{children}</div>

      {isPhone && drawerOpen ? (
        <div className="fixed inset-0 z-50 flex">
          <button
            aria-label="Close navigation"
            className="absolute inset-0 bg-black/50"
            onClick={() => setDrawerOpen(false)}
            type="button"
          />
          <div className="relative z-10 h-full w-72 overflow-y-auto bg-[var(--surface)] p-4 shadow-xl">
            {tree}
          </div>
        </div>
      ) : null}
    </div>
  );
}
