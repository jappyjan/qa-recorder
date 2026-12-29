import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { z } from "zod";
import { Brand } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";

export const Route = createFileRoute("/auth")({
  ssr: false,
  validateSearch: z.object({ problem: z.boolean().optional() }),
  beforeLoad: async () => {
    const { data } = await supabase.auth.getSession();
    if (data.session) throw redirect({ to: "/sessions" });
  },
  head: () => ({
    meta: [
      { title: "Sign in — Snag" },
      { name: "description", content: "Sign in to your private QA recorder." },
      { property: "og:title", content: "Sign in — Snag" },
      { property: "og:description", content: "Sign in to your private QA recorder." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: SignIn,
});

function SignIn() {
  const { problem } = Route.useSearch();
  const embedded = window.self !== window.top;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    problem ? "Your sign-in provider didn't complete the sign-in. Please try again." : null,
  );

  async function signIn() {
    setBusy(true);
    setError(null);
    const { error: failure } = await supabase.auth.signInWithOAuth({
      provider: "custom:app-oidc",
      options: { redirectTo: window.location.origin },
    });
    // Without an error the browser is already on its way to the provider.
    if (failure) {
      console.error(failure);
      setError("Your sign-in provider couldn't be reached. Please try again.");
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <section className="flex flex-col justify-between gap-12 bg-stage p-8 text-stage-foreground lg:p-14">
        <span className="font-mono text-sm">
          <span className="mr-2 inline-block size-2.5 rounded-full bg-record" />
          00:00
        </span>
        <h1 className="max-w-lg text-4xl font-semibold leading-tight tracking-tight lg:text-6xl">
          Use it. Say what's wrong. Get the list.
        </h1>
        <p className="max-w-md text-stage-foreground/75">
          Record any app, website or your full desktop. Your remarks and visible defects become
          issues, each tied to its moment.
        </p>
      </section>
      <section className="flex flex-col justify-center px-6 py-12 lg:px-16">
        <div className="mx-auto w-full max-w-sm space-y-6">
          <Brand />
          {embedded ? (
            <>
              <p className="text-muted-foreground">
                Sign-in and recording need their own browser tab.
              </p>
              <Button asChild size="lg" className="w-full">
                <a href={window.location.origin} target="_blank" rel="noreferrer">
                  Open in a new tab
                </a>
              </Button>
            </>
          ) : (
            <Button size="lg" className="w-full" disabled={busy} onClick={signIn}>
              {busy ? "Opening your sign-in page…" : "Sign in"}
            </Button>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </section>
    </main>
  );
}
