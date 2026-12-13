import { useEffect, useRef, useState } from "react";
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { useShallow } from "zustand/shallow";
import readflowIcon from "../assets/brand/readflow-icon.svg";
import readflowLockupDark from "../assets/brand/readflow-lockup-dark.svg";
import readflowLockupLight from "../assets/brand/readflow-lockup-light.svg";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { NavbarJobTitle } from "../components/NavbarJobTitle";
import { PwaUpdatePrompt } from "../components/PwaUpdatePrompt";
import { ThemeToggle } from "../components/ThemeToggle";
import { AdminPage } from "../features/admin/AdminPage";
import { LibraryPage } from "../features/library/LibraryPage";
import { TrashPage } from "../features/library/TrashPage";
import { ReaderPage } from "../features/reader/ReaderPage";
import { PlaybackSettingsPage } from "../features/settings/PlaybackSettingsPage";
import { SettingsLayout } from "../features/settings/SettingsLayout";
import { VoicesSettingsPage } from "../features/settings/VoicesSettingsPage";
import { useAuth } from "../hooks/useAuth";
import { useReaderTitle } from "../hooks/useReaderTitle";
import { useScrollProgressVar } from "../hooks/useScrollProgress";
import { useTheme } from "../hooks/useTheme";
import { MiniPlayer } from "../player/MiniPlayer";
import { PlayerProvider } from "../player/PlayerProvider";
import { registerPlayerNavigate, usePlayerStore } from "../player/player-store";
import { pwaUpdates } from "../pwa/updates";
import { useAppStore } from "../state/store";
import { hydrateUserSettings, resetUserSettings } from "../state/user-settings";
import type { WebSocketStatus } from "../types/events";
import { AuthGate } from "./auth/AuthGate";
import { LoginPage } from "./auth/LoginPage";
import { SetupPage } from "./auth/SetupPage";
import { UserMenu } from "./auth/UserMenu";

/* ── Connection Badge ─────────────────────────────────────── */

interface ConnectionBadgeState {
  websocketStatus: WebSocketStatus;
  lastSocketMessageAt: number | null;
  lastSocketError: string | null;
  reconnectAttempt: number;
  isSocketStale: boolean;
}

function formatSocketMessageAge(timestamp: number | null): string {
  if (!timestamp) return "no live events yet";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  return seconds === 0 ? "just now" : `${seconds}s ago`;
}

function ConnectionBadge() {
  const {
    websocketStatus,
    lastSocketMessageAt,
    lastSocketError,
    reconnectAttempt,
    isSocketStale,
  } = useAppStore(
    useShallow(
      (state): ConnectionBadgeState => ({
        websocketStatus: state.websocketStatus,
        lastSocketMessageAt: state.lastSocketMessageAt,
        lastSocketError: state.lastSocketError,
        reconnectAttempt: state.reconnectAttempt,
        isSocketStale: state.isSocketStale,
      }),
    ),
  );

  // Derive visual state
  const isHealthy = websocketStatus === "open" && !isSocketStale;
  const isConnecting =
    websocketStatus === "connecting" || websocketStatus === "reconnecting";
  const isError = websocketStatus === "error";

  const label = isSocketStale
    ? "stale"
    : websocketStatus === "reconnecting"
      ? `reconnecting${reconnectAttempt ? ` #${reconnectAttempt}` : ""}`
      : websocketStatus;

  return (
    <div
      aria-label={`Connection: ${label}. Last message ${formatSocketMessageAge(lastSocketMessageAt)}`}
      aria-live="polite"
      className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
        isHealthy
          ? "border-emerald-900/30 bg-emerald-950/30 text-emerald-400"
          : isConnecting
            ? "border-amber-900/30 bg-amber-950/30 text-amber-400"
            : isError
              ? "border-rose-900/30 bg-rose-950/30 text-rose-400"
              : "border-[var(--line)] bg-[var(--hover-bg)] text-[var(--ink-secondary)]"
      }`}
      role="status"
      title={lastSocketError ?? "WebSocket connection status"}
    >
      {/* Status dot */}
      <span
        aria-hidden="true"
        className={`inline-block h-1.5 w-1.5 rounded-full ${
          isHealthy
            ? "bg-[var(--emerald)]"
            : isConnecting
              ? "bg-[var(--amber)]"
              : isError
                ? "bg-[var(--rose)]"
                : "bg-[var(--ink-secondary)]"
        } ${isConnecting ? "animate-pulse" : ""}`}
      />
      <span className="hidden font-medium uppercase tracking-wider sm:inline">
        {label}
      </span>
      <span className="hidden opacity-60 sm:inline">
        {formatSocketMessageAge(lastSocketMessageAt)}
      </span>
    </div>
  );
}

/* ── Navbar scroll shrink ─────────────────────────────────────── */

/** Expanded (top of jobs page) and compact (scrolled / other pages) navbar heights in px. */
const NAVBAR_EXPANDED_HEIGHT = 96;
const NAVBAR_COMPACT_HEIGHT = 56;

/* ── Shell ────────────────────────────────────────────────── */

function Shell() {
  const location = useLocation();
  // Only an admin sees the Admin tab; the route itself is gated again below,
  // because hiding a link is not access control.
  const isAdmin = useAuth().user?.is_admin === true;
  const hasPlayer = usePlayerStore((state) => state.job !== null);
  const isAuthenticated = useAuth().phase === "authenticated";
  // Settings live on the account, so they are loaded once per signed-in
  // session and cleared on sign-out (the next account must not inherit them).
  useEffect(() => {
    if (isAuthenticated) void hydrateUserSettings();
    else resetUserSettings();
  }, [isAuthenticated]);
  // The reader owns its full playbar; every other route gets the mini-player.
  // A signed-out tab shows neither: the player is cleared on logout, and the
  // login/setup screens are the only thing on screen.
  const showMiniPlayer =
    isAuthenticated && hasPlayer && !location.pathname.startsWith("/jobs/");
  const updatePromptPlacement = location.pathname.startsWith("/jobs/")
    ? "above-reader-dock"
    : showMiniPlayer
      ? "above-mini-player"
      : "default";
  const { theme } = useTheme();
  // Periodically re-render to update the "seconds ago" display
  const [, forceUpdate] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // The expanded brand (lockup + tagline) only appears at the top of the
  // library page; every other route keeps the compact navbar.
  const isLibraryPage = location.pathname === "/";

  // Collapse the navbar as the user scrolls by writing progress into a CSS
  // custom property instead of component state: a scroll-rate re-render of the
  // whole shell (and the page inside it) is pure waste. Routes other than the
  // library page pin the value at 1, i.e. fully compact.
  const attachNavbarProgress = useScrollProgressVar<HTMLElement>({
    variable: "--navbar-progress",
    forced: isLibraryPage ? undefined : 1,
  });

  // The open reader's job title, published by `ReaderPage`. This is route-level
  // state (set when a job loads, cleared when the reader unmounts), so it only
  // re-renders the header on navigation — the fade itself is CSS.
  const readerTitle = useReaderTitle();

  useEffect(() => {
    timerRef.current = setInterval(() => forceUpdate((n) => n + 1), 10_000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  const lockupSrc = theme === "dark" ? readflowLockupDark : readflowLockupLight;

  return (
    <div className="app-shell flex min-h-screen flex-col bg-[var(--canvas)] text-[var(--ink-primary)]">
      {/* Header — expands on the jobs page, shrinks smoothly on scroll */}
      <header
        className="sticky top-0 z-50 bg-[var(--surface)]/80 backdrop-blur-md"
        data-testid="navbar"
        ref={attachNavbarProgress}
        style={{
          height: `calc(${NAVBAR_EXPANDED_HEIGHT}px - var(--navbar-progress, 1) * ${
            NAVBAR_EXPANDED_HEIGHT - NAVBAR_COMPACT_HEIGHT
          }px)`,
        }}
      >
        {/* Hairline border — fades in with the collapse instead of being toggled
            on a threshold (a toggle repainted the header mid-scroll). */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-[var(--line)]"
          style={{ opacity: "var(--navbar-progress, 1)" }}
        />
        <div className="relative mx-auto flex h-full max-w-7xl items-center justify-between px-4 md:px-6">
          {/* Expanded brand lockup — a decorative overlay behind the compact
              brand link (which is the real, always-present home link), so it
              never pushes layout around and needs no interactivity of its own.
              Hidden on small screens where it would crowd the nav. */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-1/2 hidden h-12 w-auto -translate-y-1/2 md:block md:h-16"
            data-testid="navbar-lockup"
            style={{ opacity: "calc(1 - var(--navbar-progress, 1))" }}
          >
            <img
              alt=""
              className="h-full w-auto"
              draggable={false}
              src={lockupSrc}
            />
          </span>

          {/* Brand + the open job's title. `min-w-0` on the cluster and on the
              title is what lets a long job name truncate instead of pushing the
              nav tabs off a phone screen. */}
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {/* Compact brand — always present; cross-fades under the lockup.
                The lockup is `md:` only, so below `md` there is nothing to fade
                against and the brand stays opaque (at `progress = 0` it used to
                fade out entirely, leaving the phone jobs page with no brand at
                all). */}
            <Link
              aria-label="ReadFlow home"
              className="flex shrink-0 items-center transition hover:opacity-80 md:opacity-[var(--navbar-progress,1)]"
              to="/"
            >
              <img
                alt=""
                className="h-7 w-7"
                draggable={false}
                src={readflowIcon}
              />
              {/* The wordmark steps aside for the job title on phone widths
                  (the icon stays as the home link): both do not fit beside the
                  nav tabs at 375px. */}
              <span
                className={`text-sm font-semibold tracking-wide text-[var(--ink-primary)] ${
                  readerTitle ? "hidden sm:inline" : ""
                }`}
              >
                ReadFlow
              </span>
            </Link>

            <NavbarJobTitle title={readerTitle} />
          </div>

          {/* Right: nav tabs + connection badge + theme toggle */}
          <div className="flex items-center gap-3">
            <nav className="flex gap-1">
              {[
                ["/", "Library"],
                ...(isAdmin ? [["/admin", "Admin"]] : []),
              ].map(([to, label]) => (
                <NavLink
                  className={({ isActive }) =>
                    `rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                      isActive
                        ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--hover-bg)]"
                    }`
                  }
                  end={to === "/"}
                  key={to}
                  to={to}
                >
                  {label}
                </NavLink>
              ))}
            </nav>
            <ConnectionBadge />
            <ThemeToggle />
            <UserMenu />
          </div>
        </div>
      </header>

      {/* Main content — each page owns its own layout container.
          Keyed by pathname so navigating away from a crashed page resets the
          boundary instead of leaving the fallback in place. */}
      <main className={showMiniPlayer ? "flex-1 pb-24" : "flex-1"}>
        <ErrorBoundary key={location.pathname}>
          <Routes>
            <Route element={<LoginPage />} path="/login" />
            <Route element={<SetupPage />} path="/setup" />
            <Route
              element={
                <AuthGate>
                  <LibraryPage />
                </AuthGate>
              }
              path="/"
            />
            <Route
              element={
                <AuthGate>
                  <LibraryPage />
                </AuthGate>
              }
              path="/library/:folderId"
            />
            <Route
              element={
                <AuthGate>
                  <TrashPage />
                </AuthGate>
              }
              path="/trash"
            />
            <Route
              element={
                <AuthGate>
                  <ReaderPage />
                </AuthGate>
              }
              path="/jobs/:jobId"
            />
            <Route
              element={
                <AuthGate>
                  <SettingsLayout />
                </AuthGate>
              }
              path="/settings"
            >
              <Route
                element={<Navigate replace to="/settings/playback" />}
                index
              />
              <Route element={<PlaybackSettingsPage />} path="playback" />
              <Route element={<VoicesSettingsPage />} path="voices" />
            </Route>
            <Route
              element={
                <AuthGate>
                  <AdminOnly />
                </AuthGate>
              }
              path="/admin"
            />
            {/* Unknown URLs redirect to the library (replace keeps history clean) */}
            <Route element={<Navigate replace to="/" />} path="*" />
          </Routes>
        </ErrorBoundary>
      </main>
      {showMiniPlayer ? <MiniPlayer /> : null}
      <PwaUpdatePrompt placement={updatePromptPlacement} updates={pwaUpdates} />
    </div>
  );
}

/**
 * `/admin` for admins only.
 *
 * Lives inside `AuthGate` on purpose: the gate renders its children only once
 * the session is resolved, so this sees the real user. Checking in the route
 * element instead read `isAdmin` before the status arrived and bounced an
 * admin to the library.
 */
function AdminOnly() {
  const isAdmin = useAuth().user?.is_admin === true;
  return isAdmin ? <AdminPage /> : <Navigate replace to="/" />;
}

/** Gives the app-level player SPA navigation without coupling it to the router. */
function PlayerNavigationBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    registerPlayerNavigate((path) => navigate(path));
    return () => registerPlayerNavigate(null);
  }, [navigate]);
  return null;
}

/* ── App ──────────────────────────────────────────────────── */

export function App() {
  return (
    <BrowserRouter>
      <PlayerProvider>
        <PlayerNavigationBridge />
        <Shell />
      </PlayerProvider>
    </BrowserRouter>
  );
}
