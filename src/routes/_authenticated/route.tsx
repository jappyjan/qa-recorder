import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { getViewer } from "@/lib/auth.functions";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    const viewer = await getViewer();
    if (!viewer) throw redirect({ to: "/auth" });
    return { user: { id: viewer.userId, email: viewer.email } };
  },
  component: () => <Outlet />,
});
