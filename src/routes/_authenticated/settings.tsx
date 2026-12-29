import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AppHeader } from "@/components/app-header";
import { DestinationPicker } from "@/components/destination-picker";
import { LinearConnectionSettings } from "@/components/linear-settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TrackerSummary } from "@/lib/domain";
import {
  TARGETS,
  TRACKERS,
  trackersQuery,
  type Destination,
  type Target,
  type TrackerProblem,
} from "@/lib/trackers";
import { connectTracker, disconnectTracker, setTrackerDefault } from "@/lib/trackers.functions";

export const Route = createFileRoute("/_authenticated/settings")({
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(trackersQuery);
  },
  head: () => ({ meta: [{ title: "Settings — Snag" }] }),
  component: Settings,
});

const KEY_HELP: Record<Target, { label: string; url: string; linkText: string; hint: string }> = {
  github: {
    label: "Personal access token",
    url: "https://github.com/settings/personal-access-tokens/new?name=Snag&description=Send+QA+issues&issues=write",
    linkText: "Create a token on GitHub",
    hint: "Choose the repositories it may use and keep Issues on “Read and write”. It stops working on the expiry date you pick.",
  },
  linear: {
    label: "Personal API key",
    url: "https://linear.app/settings/account/security",
    linkText: "Create a key in Linear",
    hint: "It needs permission to read and to create issues.",
  },
};

const PROBLEMS: Record<TrackerProblem, (service: string) => string> = {
  key: (service) => `${service} doesn't recognise this key. Check that you copied all of it.`,
  access: (service) => `This key may not read your ${service} account. Give it more permissions.`,
  failed: (service) => `${service} didn't answer. Please try again.`,
};

function Settings() {
  const { data: trackers } = useSuspenseQuery(trackersQuery);
  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-2xl px-4 py-10 sm:px-6">
        <h1 className="text-3xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-2 text-muted-foreground">
          Connect the places you send issues to. Your keys are stored encrypted and only used for
          your account.
        </p>
        <div className="mt-8 border-t">
          {TARGETS.map((target) => (
            <TrackerSettings
              key={target}
              target={target}
              connection={trackers.find((item) => item.target === target)}
            />
          ))}
        </div>
      </main>
    </>
  );
}

function TrackerSettings({
  target,
  connection,
}: {
  target: Target;
  connection: TrackerSummary | undefined;
}) {
  const { service, place } = TRACKERS[target];
  const queryClient = useQueryClient();
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);

  async function change(work: () => Promise<void>, done: string) {
    setBusy(true);
    try {
      await work();
      await queryClient.invalidateQueries({ queryKey: ["trackers"] });
      toast.success(done);
    } catch (error) {
      console.error(error);
      toast.error("That could not be saved. Please try again.");
    }
    setBusy(false);
  }

  const setDefault = (destination: Destination) =>
    change(
      () =>
        setTrackerDefault({
          data: {
            target,
            destinationId: destination.id,
            destinationLabel: destination.label,
          },
        }),
      `Issues go to ${destination.label} by default`,
    );

  async function disconnect() {
    await change(() => disconnectTracker({ data: { target } }), `${service} disconnected`);
    queryClient.removeQueries({ queryKey: ["destinations", target] });
    if (target === "linear") queryClient.removeQueries({ queryKey: ["linear-metadata"] });
  }

  return (
    <section aria-label={service} className="space-y-4 border-b py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">{service}</h2>
          <p className="text-sm text-muted-foreground">
            {connection ? `Connected as ${connection.account}` : "Not connected"}
          </p>
        </div>
        {connection && !replacing && (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setReplacing(true)}>
              Replace key
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </div>
        )}
      </div>
      {connection && !replacing ? (
        <>
          <DestinationPicker
            inSettings
            target={target}
            label={`Default ${place}`}
            value={connection.default_destination ?? ""}
            onChange={(destination) => void setDefault(destination)}
          />
          {target === "linear" && <LinearConnectionSettings connection={connection} />}
        </>
      ) : (
        <KeyForm
          target={target}
          onDone={() => setReplacing(false)}
          onCancel={connection && (() => setReplacing(false))}
        />
      )}
    </section>
  );
}

function KeyForm({
  target,
  onDone,
  onCancel,
}: {
  target: Target;
  onDone: () => void;
  onCancel: (() => void) | undefined;
}) {
  const { service } = TRACKERS[target];
  const help = KEY_HELP[target];
  const connect = useServerFn(connectTracker);
  const queryClient = useQueryClient();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<TrackerProblem | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      // Anything but plain characters can't be a key, so it isn't worth asking the service.
      const clean = key.trim();
      const result = /^[\x21-\x7e]{1,500}$/.test(clean)
        ? await connect({ data: { target, key: clean } })
        : { ok: false as const, problem: "key" as const };
      if (result.ok) {
        queryClient.removeQueries({ queryKey: ["destinations", target] });
        if (target === "linear") queryClient.removeQueries({ queryKey: ["linear-metadata"] });
        await queryClient.invalidateQueries({ queryKey: ["trackers"] });
        toast.success(`${service} connected`);
        onDone();
        return;
      }
      setProblem(result.problem);
    } catch (error) {
      console.error(error);
      setProblem("failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm">
        <a
          href={help.url}
          target="_blank"
          rel="noreferrer"
          className="font-medium underline underline-offset-4"
        >
          {help.linkText}
        </a>
        , then paste it here. {help.hint}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor={`${target}-key`}>{help.label}</Label>
        <Input
          id={`${target}-key`}
          type="password"
          autoComplete="off"
          required
          value={key}
          aria-invalid={problem !== null}
          onChange={(event) => setKey(event.target.value)}
        />
      </div>
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {PROBLEMS[problem](service)}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || key.trim() === ""}>
          {busy ? "Checking…" : `Connect ${service}`}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
