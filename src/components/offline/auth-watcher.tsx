import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { AUTH_EXPIRED_EVENT } from "@/lib/auth-errors";
import {
  AUTH_RESTORED_EVENT,
  authUiStateFromResolution,
  getAuthUiState,
  setAuthUiState,
} from "@/lib/auth-state";
import { resolveViewer } from "@/lib/viewer-resolver";

/**
 * App-wide auth watcher: re-resolves the viewer on 401/403 events, reconnect,
 * visibility and mount. On a definitive sign-out it clears cached viewer data and
 * in-memory queries, then routes to the sign-in page without touching IndexedDB.
 */
export function AuthWatcher() {
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    let disposed = false;
    let inFlight: Promise<void> | null = null;

    async function refresh(): Promise<void> {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        const previous = getAuthUiState();
        const resolution = await resolveViewer();
        if (disposed) return;
        setAuthUiState(authUiStateFromResolution(resolution));
        if (resolution.status === "authenticated") {
          if (resolution.source === "server" && previous.status === "signed-out") {
            window.dispatchEvent(new Event(AUTH_RESTORED_EVENT));
          }
          return;
        }
        // A definitive sign-out or no cached identity: drop only in-memory private data.
        try {
          await queryClient.cancelQueries();
        } catch {
          // Ignore cancellation races while routing to sign-in.
        }
        queryClient.clear();
        const pathname = router.state.location.pathname;
        if (pathname === "/auth" || pathname === "/") return;
        if (resolution.status === "offline-no-viewer") {
          void router
            .navigate({ to: "/auth", search: { offline: true }, replace: true })
            .catch(() => undefined);
        } else {
          void router
            .navigate({
              to: "/auth",
              search: resolution.expired ? { expired: true } : {},
              replace: true,
            })
            .catch(() => undefined);
        }
      })().finally(() => {
        inFlight = null;
      });
      return inFlight;
    }

    void refresh();
    const onAuthExpired = () => void refresh();
    const onOnline = () => void refresh();
    const onOffline = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.removeEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [queryClient, router]);

  return null;
}
