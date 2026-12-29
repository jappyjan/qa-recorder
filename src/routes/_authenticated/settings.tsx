import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Copy } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AppHeader } from "@/components/app-header";
import { DestinationPicker } from "@/components/destination-picker";
import { LinearConnectionSettings } from "@/components/linear-settings";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TrackerSummary } from "@/lib/domain";
import { mcpConnectionsQuery, type McpConnection } from "@/lib/mcp-oauth";
import { revokeMcpConnection } from "@/lib/mcp-oauth.functions";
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
    await Promise.all([
      context.queryClient.ensureQueryData(trackersQuery),
      context.queryClient.ensureQueryData(mcpConnectionsQuery),
    ]);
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
          <McpAccess />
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

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : DATE_FORMAT.format(date);
}

async function copyToClipboard(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`${label} copied`);
  } catch {
    toast.error("Copying didn't work. Select the text and copy it instead.");
  }
}

function McpAccess() {
  const { data: connections } = useSuspenseQuery(mcpConnectionsQuery);
  const queryClient = useQueryClient();
  const endpointId = useId();
  const [endpoint, setEndpoint] = useState("/mcp");
  const [confirming, setConfirming] = useState<McpConnection | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setEndpoint(`${window.location.origin}/mcp`);
  }, []);

  async function revoke(connection: McpConnection) {
    setConfirming(null);
    setRevokingId(connection.client_id);
    try {
      const result = await revokeMcpConnection({ data: { client_id: connection.client_id } });
      if (result.ok) {
        toast.success("Access revoked");
      } else {
        toast.error("That app could not be disconnected. Please try again.");
      }
    } catch (error) {
      console.error(error);
      toast.error("That app could not be disconnected. Please try again.");
    } finally {
      await queryClient
        .invalidateQueries({ queryKey: ["mcp-connections"] })
        .catch((error) => console.error(error));
      setRevokingId(null);
    }
  }

  return (
    <section aria-labelledby="mcp-access-heading" className="space-y-5 border-b py-6">
      <div className="space-y-1.5">
        <h2 id="mcp-access-heading" className="text-xl font-semibold">
          MCP access
        </h2>
        <p className="text-sm text-muted-foreground">
          Connect MCP clients such as Claude, OpenCode or other MCP tools to the Snag MCP server to
          read your QA sessions, issues, transcripts, screenshots and recordings. No token to copy:
          your MCP client opens Snag in your browser to sign in and approve read-only access.
          Connected apps can be revoked here at any time.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={endpointId}>Server URL</Label>
        <div className="flex gap-2">
          <Input
            id={endpointId}
            readOnly
            value={endpoint}
            spellCheck={false}
            className="font-mono text-xs sm:text-sm"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            aria-label="Copy server URL"
            onClick={() => void copyToClipboard(endpoint, "Server URL")}
          >
            <Copy /> Copy
          </Button>
        </div>
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Add the server URL above as a remote MCP server in your client.</li>
        <li>
          Your client opens Snag in your browser — sign in and click Allow to give it read-only
          access.
        </li>
      </ol>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Connected apps</h3>
        {connections.length === 0 ? (
          <p className="text-sm text-muted-foreground">No apps connected yet.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {connections.map((connection) => (
              <li
                key={connection.client_id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-medium break-words">{connection.client_name}</span>
                    <code className="font-mono text-xs break-all text-muted-foreground">
                      {connection.client_id}
                    </code>
                  </div>
                  <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <span>Authorized {formatDate(connection.authorized_at)}</span>
                    <span>
                      Last used{" "}
                      {connection.last_used_at ? formatDate(connection.last_used_at) : "Never"}
                    </span>
                    <span>
                      {connection.expires_at
                        ? `Access until ${formatDate(connection.expires_at)}`
                        : "Access until revoked"}
                    </span>
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={revokingId !== null}
                  onClick={() => setConfirming(connection)}
                >
                  {revokingId === connection.client_id ? "Revoking…" : "Revoke access"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke access to “{confirming?.client_name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The app loses access immediately. It can ask to connect again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep access</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirming && void revoke(confirming)}>
              Revoke access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
