import { createFileRoute, redirect } from "@tanstack/react-router";
import { getViewer } from "@/lib/auth.functions";

export const Route = createFileRoute("/")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "Snag — QA recorder" },
      {
        name: "description",
        content: "Record what you test, talk it through and get a reviewed list of issues.",
      },
    ],
  }),
  beforeLoad: async () => {
    // The sign-in provider reports a refusal in the address it sends the visitor back to.
    const problem = [window.location.hash.slice(1), window.location.search].some((part) =>
      new URLSearchParams(part).has("error"),
    );
    const viewer = await getViewer();
    if (viewer) throw redirect({ to: "/sessions" });
    throw redirect({ to: "/auth", search: problem ? { problem: true } : {} });
  },
});
