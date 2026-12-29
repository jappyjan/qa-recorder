import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { SyncBridge } from "@/components/offline/sync-bridge";
import { RecoveryCoordinator } from "@/components/recorder/recovery-coordinator";
import { decideAuthenticatedRoute } from "@/lib/auth-routing";
import { clearSignedInMarkerCookie, hasSignedInMarker } from "@/lib/auth-search";
import { clearPendingLogout } from "@/lib/viewer-cache";
import { resolveViewer } from "@/lib/viewer-resolver";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    if (typeof document !== "undefined" && hasSignedInMarker(document.cookie)) {
      // Only the auth callback sets this short-lived cookie after a confirmed sign-in;
      // clear any pending-logout marker before resolving the fresh session cookie.
      clearPendingLogout();
      document.cookie = clearSignedInMarkerCookie(window.location.protocol === "https:");
    }
    const resolution = await resolveViewer();
    const decision = decideAuthenticatedRoute(resolution);
    if (!decision.allow) throw redirect({ to: "/auth", search: decision.search });
    if (resolution.status !== "authenticated") throw redirect({ to: "/auth" });
    return { user: { id: resolution.viewer.userId, email: resolution.viewer.email } };
  },
  component: () => (
    <>
      <RecoveryCoordinator />
      <SyncBridge />
      <Outlet />
    </>
  ),
});
