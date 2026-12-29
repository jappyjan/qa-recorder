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
import { createSerialTask } from "@/lib/serial-task";
import { subscribeSignOut } from "@/lib/sign-out";
import { clearCachedViewer, readAuthEpoch } from "@/lib/viewer-cache";
import { resolveViewer } from "@/lib/viewer-resolver";

/**
 * App-wide auth watcher: re-resolves the viewer on 401/403 events, reconnect,
 * visibility, mount and sign-out in another tab. On a definitive sign-out it
 * clears cached viewer data and in-memory queries, then routes to the sign-in
 * page without touching IndexedDB.
 */
export function AuthWatcher() {
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    let disposed = false;
    const clearAndRoute = async (search: { offline?: true; expired?: true } = {}) => {
      try {
        await queryClient.cancelQueries();
      } catch {
        // Ignore cancellation races while routing to sign-in.
      }
      queryClient.clear();
      setAuthUiState({
        status: "signed-out",
        source: null,
        offline: false,
        expired: !!search.expired,
        viewer: null,
      });
      const pathname = router.state.location.pathname;
      if (pathname === "/auth" || pathname === "/") return;
      void router.navigate({ to: "/auth", search, replace: true }).catch(() => undefined);
    };

    const refresh = createSerialTask(async () => {
      if (disposed) return;
      const epoch = readAuthEpoch();
      const previous = getAuthUiState();
      const resolution = await resolveViewer();
      if (disposed || readAuthEpoch() !== epoch) return;
      setAuthUiState(authUiStateFromResolution(resolution));
      if (resolution.status === "authenticated") {
        if (resolution.source === "server" && previous.status === "signed-out") {
          window.dispatchEvent(new Event(AUTH_RESTORED_EVENT));
        }
        return;
      }
      // A definitive sign-out or no cached identity: drop only in-memory private data.
      const pathname = router.state.location.pathname;
      if (pathname === "/auth" || pathname === "/") {
        try {
          await queryClient.cancelQueries();
        } catch {
          // Ignore cancellation races while routing to sign-in.
        }
        queryClient.clear();
        return;
      }
      if (resolution.status === "offline-no-viewer") {
        try {
          await queryClient.cancelQueries();
        } catch {
          // Ignore cancellation races while routing to sign-in.
        }
        queryClient.clear();
        void router
          .navigate({ to: "/auth", search: { offline: true }, replace: true })
          .catch(() => undefined);
      } else {
        await clearAndRoute(resolution.expired ? { expired: true } : {});
      }
    });

    void refresh();
    const onAuthExpired = () => void refresh();
    const onOnline = () => void refresh();
    const onOffline = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const unsubscribeSignOut = subscribeSignOut(() => {
      clearCachedViewer();
      void clearAndRoute();
    });
    window.addEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      unsubscribeSignOut();
      window.removeEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [queryClient, router]);

  return null;
}
