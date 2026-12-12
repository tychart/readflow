import { registerSW } from "virtual:pwa-register";

export interface PwaUpdateController {
  /** Starts one service-worker registration for this browser tab. */
  start: () => void;
  /** Subscribes to whether a downloaded version is waiting for user approval. */
  subscribe: (listener: (updateReady: boolean) => void) => () => void;
  /** Activates the waiting worker; it reloads the page once it takes control. */
  reload: () => Promise<void>;
}

type RegisterPwaWorker = (options: {
  immediate: boolean;
  onNeedRefresh: () => void;
}) => () => Promise<void>;

type GetRegistration = () => Promise<ServiceWorkerRegistration | undefined>;

function defaultGetRegistration(): Promise<
  ServiceWorkerRegistration | undefined
> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return Promise.resolve(undefined);
  }
  return navigator.serviceWorker.getRegistration();
}

/**
 * Builds a tab-local controller. Keeping its small state here, rather than in a
 * React component, lets the app shell survive route changes without registering
 * a second worker and makes waiting-worker behavior directly testable.
 */
export function createPwaUpdateController(
  register: RegisterPwaWorker,
  getRegistration: GetRegistration = defaultGetRegistration,
): PwaUpdateController {
  const listeners = new Set<(updateReady: boolean) => void>();
  let hasRegistered = false;
  let updateReady = false;
  let updateServiceWorker: (() => Promise<void>) | null = null;

  const publish = () => {
    for (const listener of listeners) {
      listener(updateReady);
    }
  };

  /**
   * Ask the browser to re-check the worker script.
   *
   * A tab that was opened before a deploy (or a phone resuming a PWA hours
   * later) otherwise keeps its cached shell until the browser decides to look,
   * which reads exactly like "the fix did nothing". Checking when the app
   * becomes visible turns that into an update prompt instead.
   */
  const checkForUpdate = async () => {
    try {
      const registration = await getRegistration();
      await registration?.update();
    } catch {
      // Offline, or no worker in this browser: nothing to do.
    }
  };

  return {
    start() {
      if (hasRegistered) return;
      hasRegistered = true;
      updateServiceWorker = register({
        immediate: true,
        onNeedRefresh() {
          updateReady = true;
          publish();
        },
      });
      const recheckWhenVisible = () => {
        if (document.visibilityState === "visible") void checkForUpdate();
      };
      document.addEventListener("visibilitychange", recheckWhenVisible);
      window.addEventListener("focus", recheckWhenVisible);
    },

    subscribe(listener) {
      listeners.add(listener);
      listener(updateReady);
      return () => listeners.delete(listener);
    },

    async reload() {
      if (updateServiceWorker) {
        await updateServiceWorker();
      }
    },
  };
}

export const pwaUpdates = createPwaUpdateController(registerSW);
