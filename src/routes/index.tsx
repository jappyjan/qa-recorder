import { createFileRoute, redirect } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";

// The home route ships no og:image, so serve-time hosting can inject the
// project's social preview (explicit og:image or latest screenshot).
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
    const { data } = await supabase.auth.getSession();
    if (data.session) throw redirect({ to: "/sessions" });
    throw redirect({ to: "/auth", search: problem ? { problem: true } : {} });
  },
});
