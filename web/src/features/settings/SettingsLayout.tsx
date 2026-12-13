import { Outlet, useLocation } from "react-router-dom";

import { AppShell, type SettingsPage } from "../library/AppShell";

/**
 * The settings frame.
 *
 * The sidebar is app-level navigation, so Settings uses the same `AppShell` as
 * the library and trash routes; its contextual list is the settings pages
 * instead of the folder tree.
 */
export function SettingsLayout() {
  const location = useLocation();
  const settingsPage: SettingsPage = location.pathname.endsWith("/voices")
    ? "voices"
    : "playback";

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 md:px-6">
      <AppShell
        currentFolderId={null}
        currentPage="settings"
        settingsPage={settingsPage}
        snapshot={null}
      >
        <Outlet />
      </AppShell>
    </div>
  );
}
