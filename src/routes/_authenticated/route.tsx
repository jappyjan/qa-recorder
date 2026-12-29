import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { RecoveryCoordinator } from "@/components/recorder/recovery-coordinator";
import { getViewer } from "@/lib/auth.functions";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    const viewer = await getViewer();
    if (!viewer) throw redirect({ to: "/auth" });
    return { user: { id: viewer.userId, email: viewer.email } };
  },
  component: () => (
    <>
      <RecoveryCoordinator />
      <Outlet />
    </>
  ),
});
