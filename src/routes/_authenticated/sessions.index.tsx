import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Circle, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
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
import { supabase } from "@/integrations/supabase/client";
import { formatTime } from "@/lib/domain";
import { finaliseRecording, type FinaliseProgress } from "@/lib/recorder/finalise";
import { clearJobs, clearRecording } from "@/lib/recorder/local-store";
import { listFiles, removeFiles } from "@/lib/recorder/upload";
import { SESSIONS_PER_PAGE, sessionsQuery } from "@/lib/session-queries";

const clampPage = (page: number) => Math.max(1, Math.floor(page));

export const Route = createFileRoute("/_authenticated/sessions/")({
  validateSearch: z.object({ page: z.number().default(1).catch(1) }),
  loaderDeps: ({ search }) => ({ page: clampPage(search.page) }),
  loader: ({ context, deps }) => context.queryClient.ensureQueryData(sessionsQuery(deps.page)),
  head: () => ({ meta: [{ title: "Sessions — Snag" }] }),
  component: Sessions,
});

type SessionRow = Awaited<
  ReturnType<NonNullable<ReturnType<typeof sessionsQuery>["queryFn"]>>
>["sessions"][number];

async function deleteSession(sessionId: string) {
  for (const folder of ["media", "shots", "parts"]) {
    await removeFiles(await listFiles(`${sessionId}/${folder}`));
  }
  const { error } = await supabase.from("sessions").delete().eq("id", sessionId);
  if (error) throw error;
  await Promise.all([clearRecording(sessionId), clearJobs(sessionId)]);
}

function Sessions() {
  const page = clampPage(Route.useSearch().page);
  const { data } = useSuspenseQuery(sessionsQuery(page));
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = useState<SessionRow | null>(null);
  const pages = Math.max(1, Math.ceil(data.total / SESSIONS_PER_PAGE));

  async function confirmDelete(session: SessionRow) {
    setDeleting(null);
    try {
      await deleteSession(session.id);
      toast.success("Session deleted");
    } catch (error) {
      console.error(error);
      toast.error("The session could not be deleted completely. Please try again.");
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

function SessionItem({ session, onDelete }: { session: SessionRow; onDelete: () => void }) {
  const issues = session.issues[0]?.count ?? 0;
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
        </p>
      </div>
      <div className="flex items-center gap-2">
        {session.status !== "ready" && <Recover session={session} />}
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Delete ${session.title}`}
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
  const [progress, setProgress] = useState<FinaliseProgress | null>(null);

  useEffect(() => {
    if (!progress) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [progress]);

  async function recover() {
    setProgress({ label: "Looking for the recording", fraction: 0 });
    try {
      await finaliseRecording(session.id, setProgress);
      await queryClient.invalidateQueries();
      toast.success("Recording recovered");
    } catch (error) {
      console.error(error);
      toast.error("The recording could not be recovered. Try the browser you recorded with.");
    }
    setProgress(null);
  }

  return progress ? (
    <span role="status" className="text-sm text-muted-foreground">
      {progress.label} {Math.round(progress.fraction * 100)}%
    </span>
  ) : (
    <Button variant="outline" size="sm" onClick={recover}>
      Finish saving
    </Button>
  );
}
