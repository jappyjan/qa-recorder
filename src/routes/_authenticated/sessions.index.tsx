import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { Circle, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { AppHeader } from "@/components/app-header";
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
import { Progress } from "@/components/ui/progress";
import { isUnauthorizedError, notifyAuthExpired } from "@/lib/auth-errors";
import { useRecovery } from "@/lib/recorder/use-recovery";
import { formatTime, type SessionSummary } from "@/lib/domain";
import { clearJobs, clearOutbox, clearRecording } from "@/lib/recorder/local-store";
import { OWNER_MISMATCH_ERROR } from "@/lib/recorder/outbox";
import {
  checkAgain,
  discardFailedAiChecks,
  isOwnerBlocked,
  recoverSession,
  recoveryTitle,
  requestOutboxFlush,
  retryAiJobs,
  retryRecording,
} from "@/lib/recorder/recovery";
import { deleteSessionFn } from "@/lib/session.functions";
import { SESSIONS_PER_PAGE, sessionsQuery } from "@/lib/session-queries";

const clampPage = (page: number) => Math.max(1, Math.floor(page));

export const Route = createFileRoute("/_authenticated/sessions/")({
  validateSearch: z.object({ page: z.number().default(1).catch(1) }),
  loaderDeps: ({ search }) => ({ page: clampPage(search.page) }),
  loader: ({ context, deps }) => context.queryClient.ensureQueryData(sessionsQuery(deps.page)),
  head: () => ({ meta: [{ title: "Sessions — Snag" }] }),
  component: Sessions,
  errorComponent: SessionsError,
});

function SessionsError({ reset }: ErrorComponentProps) {
  const router = useRouter();
  const { online, items, outbox } = useRecovery();
  const pending = items.length + outbox.length;
  const wasOffline = useRef(!online);

  useEffect(() => {
    if (!online) {
      wasOffline.current = true;
      return;
    }
    if (wasOffline.current) {
      wasOffline.current = false;
      void router.invalidate();
      reset();
    }
  }, [online, reset, router]);

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-16 sm:px-6">
        <h1 className="text-3xl font-semibold tracking-tight">
          {online ? "Your sessions couldn't load" : "Your sessions need a connection"}
        </h1>
        <p className="mt-3 max-w-xl text-muted-foreground">
          {online
            ? "The sessions list couldn't be loaded right now. Please try again."
            : "You're offline, so saved sessions can't be loaded. Review is online-only."}
        </p>
        <p className="mt-2 max-w-xl text-sm text-muted-foreground">
          Recordings, marks, answers and AI checks saved on this device are safe in this browser
          {pending > 0 ? ` (${pending} ${pending === 1 ? "item" : "items"} pending)` : ""}. They
          stay visible in the band above and sync automatically when you are online.
        </p>
        <div className="mt-6 flex flex-wrap gap-2">
          <Button
            onClick={() => {
              void router.invalidate();
              reset();
            }}
          >
            Try again
          </Button>
          <Button asChild variant="outline">
            <Link to="/record">New recording</Link>
          </Button>
        </div>
      </main>
    </>
  );
}

type SessionRow = SessionSummary;

async function deleteSession(sessionId: string) {
  await deleteSessionFn({ data: { sessionId } });
  await Promise.all([clearRecording(sessionId), clearJobs(sessionId), clearOutbox(sessionId)]);
  await requestOutboxFlush().catch(() => undefined);
}

function Sessions() {
  const page = clampPage(Route.useSearch().page);
  const { data } = useSuspenseQuery(sessionsQuery(page));
  const queryClient = useQueryClient();
  const recovery = useRecovery();
  const [deleting, setDeleting] = useState<SessionRow | null>(null);
  const pages = Math.max(1, Math.ceil(data.total / SESSIONS_PER_PAGE));

  async function confirmDelete(session: SessionRow) {
    setDeleting(null);
    try {
      await deleteSession(session.id);
      toast.success("Session deleted");
    } catch (error) {
      console.error(error);
      if (isUnauthorizedError(error)) {
        notifyAuthExpired();
        toast.error("Sign in again to delete the session.");
      } else {
        toast.error("The session could not be deleted completely. Please try again.");
      }
    }
    await queryClient.invalidateQueries({ queryKey: ["sessions"] });
  }

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <h1 className="text-3xl font-semibold tracking-tight">Sessions</h1>
          <Button asChild size="lg" className="bg-record text-record-foreground hover:bg-record/90">
            <Link to="/record">
              <Circle className="fill-current" /> New recording
            </Link>
          </Button>
        </div>
        {recovery.items.length > 0 && (
          <LocalPending items={recovery.items} online={recovery.online} />
        )}
        {data.sessions.length === 0 ? (
          <div className="border-y py-16">
            <h2 className="text-xl font-semibold">Nothing recorded yet</h2>
            <p className="mt-2 max-w-md text-muted-foreground">
              Start a recording, use the app you want to test and say what you notice. You review
              the issues here afterwards.
            </p>
          </div>
        ) : (
          <ul className="border-t">
            {data.sessions.map((session) => (
              <SessionItem
                key={session.id}
                session={session}
                onDelete={() => setDeleting(session)}
              />
            ))}
          </ul>
        )}
        {pages > 1 && (
          <nav aria-label="Pages" className="mt-6 flex items-center gap-4 text-sm">
            {page > 1 && (
              <Button asChild variant="outline" size="sm">
                <Link to="/sessions" search={{ page: page - 1 }}>
                  Newer
                </Link>
              </Button>
            )}
            <span className="text-muted-foreground">
              Page {page} of {pages}
            </span>
            {page < pages && (
              <Button asChild variant="outline" size="sm">
                <Link to="/sessions" search={{ page: page + 1 }}>
                  Older
                </Link>
              </Button>
            )}
          </nav>
        )}
      </main>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.title}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The recording, transcript and all its issues are removed for good. Issues you already
              sent to GitHub or Linear stay there.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleting && void confirmDelete(deleting)}>
              Delete session
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function LocalPending({
  items,
  online,
}: {
  items: ReturnType<typeof useRecovery>["items"];
  online: boolean;
}) {
  return (
    <section aria-label="On this device" className="mb-8 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-semibold tracking-tight">On this device</h2>
        {!online && <span className="text-sm text-muted-foreground">Offline</span>}
      </div>
      <ul className="border-t">
        {items.map((item) => {
          const ownerBlocked = isOwnerBlocked(item);
          const disabledTitle = ownerBlocked
            ? OWNER_MISMATCH_ERROR
            : !online
              ? "Try again when you are back online"
              : undefined;
          return (
            <li
              key={item.sessionId}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b py-3"
            >
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {item.title}{" "}
                  <span className="font-normal text-muted-foreground">— {recoveryTitle(item)}</span>
                </p>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {ownerBlocked
                    ? OWNER_MISMATCH_ERROR
                    : item.message ||
                      (item.phase === "local"
                        ? "Local only — saved in this browser."
                        : item.phase === "syncing"
                          ? "Uploading to the server."
                          : item.phase === "waiting-ai"
                            ? "Saved on the server; AI checks still to run."
                            : item.phase === "owned"
                              ? "Only one tab handles a recording at a time."
                              : "Needs a retry.")}
                </p>
                {item.phase === "syncing" && (
                  <Progress className="mt-2 h-1.5" value={(item.progress?.fraction ?? 0) * 100} />
                )}
              </div>
              {item.phase === "waiting-ai" ? (
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!online || ownerBlocked}
                    title={disabledTitle}
                    onClick={() => void retryAiJobs(item.sessionId)}
                  >
                    {item.permanentJobs > 0 ? "Retry" : "Try AI checks"}
                  </Button>
                  {item.permanentJobs > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void discardFailedAiChecks(item.sessionId)}
                    >
                      Discard
                    </Button>
                  )}
                </div>
              ) : item.phase === "local" || item.phase === "failed" ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!online || ownerBlocked}
                  title={disabledTitle}
                  onClick={() => void retryRecording(item.sessionId)}
                >
                  Try again
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function SessionItem({ session, onDelete }: { session: SessionRow; onDelete: () => void }) {
  const issues = session.open_issues;
  const { items } = useRecovery();
  const local = items.find((item) => item.sessionId === session.id);
  const busyElsewhere = local?.phase === "owned" && local.owner === "other-tab";
  const date = new Date(session.created_at).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b py-4">
      <div className="min-w-0">
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: session.id }}
          className="block truncate text-lg font-medium underline-offset-4 hover:underline"
        >
          {session.title}
        </Link>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {date}
          {session.duration_ms > 0 && (
            <span className="ml-3 font-mono">{formatTime(session.duration_ms)}</span>
          )}
          <span className="ml-3">
            {issues} {issues === 1 ? "issue" : "issues"}
          </span>
          {session.status !== "ready" && (
            <span className="ml-3">
              {local && isOwnerBlocked(local)
                ? "Saved under another account"
                : local?.phase === "syncing"
                  ? "Uploading…"
                  : local?.phase === "waiting-ai"
                    ? "Waiting for AI"
                    : local?.phase === "owned"
                      ? local.owner === "other-tab"
                        ? "In progress elsewhere"
                        : "In progress here"
                      : local?.phase === "failed"
                        ? local.quotaError
                          ? "Storage full"
                          : "Waiting to retry"
                        : "Not saved yet"}
            </span>
          )}
        </p>
      </div>
      <div className="flex items-center gap-2">
        {session.status !== "ready" && <Recover session={session} />}
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Delete ${session.title}`}
          disabled={busyElsewhere}
          title={busyElsewhere ? "This recording is being handled in another tab" : undefined}
          onClick={onDelete}
        >
          <Trash2 />
        </Button>
      </div>
    </li>
  );
}

/** Finishes a recording that was interrupted by a crash, a closed tab or a lost connection. */
function Recover({ session }: { session: SessionRow }) {
  const queryClient = useQueryClient();
  const { items, online } = useRecovery();
  const local = items.find((item) => item.sessionId === session.id);
  const [progress, setProgress] = useState<{ label: string; fraction: number } | null>(null);
  const busyElsewhere = local?.phase === "owned" && local.owner === "other-tab";
  const ownerBlocked = local ? isOwnerBlocked(local) : false;
  const activeProgress = progress ?? (local?.phase === "syncing" ? local.progress : null) ?? null;

  useEffect(() => {
    if (!activeProgress) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [activeProgress]);

  async function recover() {
    if (ownerBlocked) return;
    setProgress({ label: "Looking for the recording", fraction: 0 });
    try {
      const outcome = await recoverSession(session.id, { onProgress: setProgress });
      if (outcome.status === "done") {
        await queryClient.invalidateQueries();
        toast.success("Recording recovered");
      } else if (outcome.status === "busy") {
        toast.info("This recording is already being saved in another tab.");
      } else if (outcome.status === "offline") {
        toast.info(
          "No connection right now. The recording stays in this browser and will finish automatically.",
        );
        await queryClient.invalidateQueries();
      } else {
        toast.error("The recording could not be recovered. Try the browser you recorded with.");
      }
    } catch (error) {
      console.error(error);
      toast.error("The recording could not be recovered. Try the browser you recorded with.");
    }
    setProgress(null);
  }

  if (activeProgress) {
    return (
      <span role="status" className="text-sm text-muted-foreground">
        {activeProgress.label} {Math.round(activeProgress.fraction * 100)}%
      </span>
    );
  }
  if (busyElsewhere) {
    return (
      <span className="flex items-center gap-2">
        <span role="status" className="text-sm text-muted-foreground">
          In progress elsewhere
        </span>
        <Button variant="outline" size="sm" onClick={() => void checkAgain()}>
          Check again
        </Button>
      </span>
    );
  }
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={recover}
      disabled={!online || ownerBlocked}
      title={
        ownerBlocked
          ? OWNER_MISMATCH_ERROR
          : !online
            ? "Finish saving when you are back online"
            : undefined
      }
    >
      Finish saving
    </Button>
  );
}
