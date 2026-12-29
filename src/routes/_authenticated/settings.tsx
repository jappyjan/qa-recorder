import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Copy, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AppHeader } from "@/components/app-header";
import { DestinationPicker } from "@/components/destination-picker";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { mcpTokensQuery, type McpTokenSummary } from "@/lib/mcp-tokens";
import { createMcpToken, revokeMcpToken } from "@/lib/mcp-tokens.functions";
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
      context.queryClient.ensureQueryData(mcpTokensQuery),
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

interface Connection {
  account: string;
  default_destination: string | null;
}

function TrackerSettings({
  target,
  connection,
}: {
  target: Target;
  connection: Connection | undefined;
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
        <DestinationPicker
          inSettings
          target={target}
          label={`Default ${place}`}
          value={connection.default_destination ?? ""}
          onChange={(destination) => void setDefault(destination)}
        />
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

const EXPIRY_OPTIONS = [
  { value: "90", label: "90 days" },
  { value: "30", label: "30 days" },
  { value: "365", label: "1 year" },
  { value: "never", label: "Never" },
] as const;

const DEFAULT_EXPIRY = "90";

type TokenProblem = "name" | "limit";

const TOKEN_PROBLEMS: Record<TokenProblem, string> = {
  name: "Enter a name for this token.",
  limit: "You already have the maximum number of tokens. Revoke one first.",
};

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleDateString(undefined, { dateStyle: "medium" });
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
  const { data: tokens } = useSuspenseQuery(mcpTokensQuery);
  const queryClient = useQueryClient();
  const nameId = useId();
  const expiryId = useId();
  const endpointId = useId();
  const errorId = useId();
  const [endpoint, setEndpoint] = useState("/mcp");
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState<string>(DEFAULT_EXPIRY);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<TokenProblem | null>(null);
  const [issued, setIssued] = useState<{ id: string; token: string; name: string } | null>(null);
  const [confirming, setConfirming] = useState<McpTokenSummary | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setEndpoint(`${window.location.origin}/mcp`);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") {
      setProblem("name");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      try {
        const result = await createMcpToken({
          data: { name: trimmed, expiresInDays: expiry === "never" ? null : Number(expiry) },
        });
        if (!result.ok) {
          setProblem(result.problem);
          return;
        }
        setIssued({ id: result.record.id, token: result.token, name: result.record.name });
        setName("");
        setExpiry(DEFAULT_EXPIRY);
        toast.success("Token created");
      } catch (error) {
        console.error(error);
        toast.error("The token could not be created. Please try again.");
        return;
      }
      await queryClient
        .invalidateQueries({ queryKey: ["mcp-tokens"] })
        .catch((error) => console.error(error));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(token: McpTokenSummary) {
    setConfirming(null);
    setRevokingId(token.id);
    try {
      const result = await revokeMcpToken({ data: { id: token.id } });
      if (result.ok) {
        setProblem((current) => (current === "limit" ? null : current));
        setIssued((current) => (current?.id === token.id ? null : current));
        toast.success("Token revoked");
      } else {
        toast.error("That token could not be revoked. Please try again.");
      }
    } catch (error) {
      console.error(error);
      toast.error("That token could not be revoked. Please try again.");
    } finally {
      await queryClient
        .invalidateQueries({ queryKey: ["mcp-tokens"] })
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
          Let AI agents and tools such as Claude, OpenCode or other MCP clients read your QA
          sessions, issues, transcripts, screenshots and recordings through the MCP server. Tokens
          are read-only, shown only once and stored hashed. Revoke any token here.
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
            onClick={() => void copyToClipboard(endpoint, "Server URL")}
          >
            <Copy /> Copy
          </Button>
        </div>
      </div>

      {issued && (
        <div className="space-y-3 rounded-lg border border-primary/30 bg-card p-4 shadow-sm">
          <div className="flex items-start gap-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-primary" />
            <div className="min-w-0">
              <p className="font-medium">Token “{issued.name}” created</p>
              <p className="text-sm text-muted-foreground">
                Copy this token now — it won't be shown again.
              </p>
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              readOnly
              aria-label="New MCP token"
              value={issued.token}
              spellCheck={false}
              autoComplete="off"
              className="font-mono text-xs sm:text-sm"
              onFocus={(event) => event.currentTarget.select()}
            />
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="flex-1 sm:flex-none"
                onClick={() => void copyToClipboard(issued.token, "Token")}
              >
                <Copy /> Copy
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="flex-1 sm:flex-none"
                onClick={() => setIssued(null)}
              >
                Dismiss
              </Button>
            </div>
          </div>
        </div>
      )}

      <form noValidate onSubmit={submit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>Token name</Label>
            <Input
              id={nameId}
              required
              maxLength={100}
              placeholder="e.g. OpenCode"
              autoComplete="off"
              value={name}
              disabled={busy}
              aria-invalid={problem === "name"}
              aria-describedby={problem === "name" ? errorId : undefined}
              onChange={(event) => {
                setName(event.target.value);
                if (problem === "name") setProblem(null);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={expiryId}>Expires</Label>
            <Select value={expiry} onValueChange={setExpiry} disabled={busy}>
              <SelectTrigger id={expiryId}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button type="submit" disabled={busy}>
            {busy ? "Creating…" : "Create token"}
          </Button>
        </div>
        {problem && (
          <p id={errorId} role="alert" className="text-sm text-destructive">
            {TOKEN_PROBLEMS[problem]}
          </p>
        )}
      </form>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Your tokens</h3>
        {tokens.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No tokens yet. Create one to connect an MCP client.
          </p>
        ) : (
          <ul className="divide-y rounded-md border">
            {tokens.map((token) => (
              <li
                key={token.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium break-words">{token.name}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                      {token.token_hint}
                    </code>
                    {token.expired && <Badge variant="destructive">Expired</Badge>}
                  </div>
                  <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <span>Created {formatDate(token.created_at)}</span>
                    <span>
                      Last used {token.last_used_at ? formatDate(token.last_used_at) : "Never"}
                    </span>
                    <span>Expires {token.expires_at ? formatDate(token.expires_at) : "Never"}</span>
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={revokingId !== null}
                  onClick={() => setConfirming(token)}
                >
                  {revokingId === token.id ? "Revoking…" : "Revoke"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke “{confirming?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Any MCP client using this token stops working right away. This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep token</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirming && void revoke(confirming)}>
              Revoke token
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
