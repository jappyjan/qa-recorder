/**
 * Production-only service worker registration and update prompt state.
 * The worker never calls skipWaiting on its own; the page offers a manual
 * "Reload to update" button (never auto-reloading while a recording is active).
 */
let registered = false;
let updateReady = false;
let waitingWorker: ServiceWorker | null = null;
let reloadRequested = false;
const updateListeners = new Set<() => void>();

function setUpdateReady(ready: boolean): void {
  if (updateReady === ready) return;
  updateReady = ready;
  updateListeners.forEach((listener) => listener());
}

export function getUpdateReady(): boolean {
  return updateReady;
}

export function subscribeUpdateReady(listener: () => void): () => void {
  updateListeners.add(listener);
  return () => updateListeners.delete(listener);
}

/** Manual update action: ask the waiting worker to activate, then reload once it controls the page. */
export function applyServiceWorkerUpdate(): void {
  if (typeof window === "undefined") return;
  if (!waitingWorker) {
    window.location.reload();
    return;
  }
  reloadRequested = true;
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
  window.setTimeout(() => {
    if (reloadRequested) {
      reloadRequested = false;
      window.location.reload();
    }
  }, 1500);
}

export async function registerServiceWorker(): Promise<void> {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!("serviceWorker" in navigator)) return;

  if (!import.meta.env.PROD) {
    // Never let a leftover production worker intercept the dev server.
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    } catch {
      // Ignore cleanup failures in development.
    }
    return;
  }

  if (registered) return;
  registered = true;
  try {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!reloadRequested) return;
      reloadRequested = false;
      window.location.reload();
    });
    const registration = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    const offer = (worker: ServiceWorker | null | undefined) => {
      if (!worker) return;
      if (worker.state === "installed" && navigator.serviceWorker.controller) {
        waitingWorker = worker;
        setUpdateReady(true);
      }
    };
    if (registration.waiting && navigator.serviceWorker.controller) offer(registration.waiting);
    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          offer(installing);
        }
      });
    });
    // Check for updates when the user returns to the tab; the browser also checks on navigation.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void registration.update().catch(() => undefined);
      }
    });
  } catch (error) {
    registered = false;
    console.warn("Service worker registration failed", error);
  }
}
