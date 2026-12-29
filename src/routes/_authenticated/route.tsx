import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { SyncBridge } from "@/components/offline/sync-bridge";
import { RecoveryCoordinator } from "@/components/recorder/recovery-coordinator";
import { decideAuthenticatedRoute } from "@/lib/auth-routing";
import { claimSignedInFlag } from "@/lib/auth-search";
import { clearPendingLogout } from "@/lib/viewer-cache";
import { resolveViewer } from "@/lib/viewer-resolver";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    if (typeof window !== "undefined" && window.location.pathname === "/sessions") {
      const url = new URL(window.location.href);
      const claim = claimSignedInFlag(url.search);
      if (claim.signedIn) {
        // Only a server-confirmed sign-in callback reaches /sessions with this flag;
        // clear any pending-logout marker before resolving the fresh session cookie.
        clearPendingLogout();
        url.search = claim.cleanSearch;
        window.history.replaceState(
          window.history.state,
          "",
          `${url.pathname}${url.search}${url.hash}`,
        );
      }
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
