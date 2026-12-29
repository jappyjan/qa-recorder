import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  notFound,
  useRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { Bookmark, Download, Plus, Send } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { AppHeader } from "@/components/app-header";
import { IssueEditor, type IssueFields } from "@/components/review/issue-editor";
import { IssueList } from "@/components/review/issue-list";
import { Logs } from "@/components/review/logs";
import { OpenQuestions } from "@/components/review/open-questions";
import { SendDialog } from "@/components/review/send-dialog";
import { Stage } from "@/components/review/stage";
import { Timeline } from "@/components/review/timeline";
import { Transcript } from "@/components/review/transcript";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { answerQuestion, summarise, type AiProblem } from "@/lib/ai.functions";
import { isUnauthorizedError, notifyAuthExpired } from "@/lib/auth-errors";
import {
  fileSlug,
  formatSize,
  formatTime,
  parseRegion,
  type FullIssue,
  type MediaFile,
  type Question,
  type Region,
} from "@/lib/domain";
import { getLogTicks, listLogIssueLinks, unlinkLogFromIssue } from "@/lib/log.functions";
import { discardFailedAiJobs, resetAiJobsForRetry } from "@/lib/recorder/ai-pipeline";
import { createAiJobResumer, type AiJobResumer } from "@/lib/recorder/ai-resume";
import { clearSummaryKey, countJobs, getOrCreateSummaryKey } from "@/lib/recorder/local-store";
import { useRecovery } from "@/lib/recorder/use-recovery";
import {
  waitingChecksCanRetry,
  waitingChecksMessage,
  waitingChecksView,
} from "@/lib/recorder/waiting-checks";
import { downloadBlob } from "@/lib/report/download";
import { markdownReport } from "@/lib/report/issue-text";
import {
  createIssue,
  mergeIssuesFn,
  separateSightingFn,
  setIssueStatus,
  updateIssue,
} from "@/lib/session.functions";
import { sessionQuery, type SessionBundle } from "@/lib/session-queries";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const Route = createFileRoute("/_authenticated/sessions/$sessionId")({
  validateSearch: z.object({
    t: z.number().optional().catch(undefined),
    issue: z.string().optional().catch(undefined),
  }),
  loader: async ({ context, params }) => {
    if (!UUID.test(params.sessionId)) throw notFound();
    const bundle = await context.queryClient.fetchQuery(sessionQuery(params.sessionId));
    if (!bundle) throw notFound();
    return { title: bundle.session.title };
  },
  head: ({ loaderData }) => ({ meta: [{ title: `${loaderData?.title ?? "Session"} — Snag` }] }),
  notFoundComponent: MissingSession,
  errorComponent: SessionError,
  component: ReviewPage,
});

function SessionError({ reset }: ErrorComponentProps) {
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
          {online ? "This session couldn't load" : "This session needs a connection"}
        </h1>
        <p className="mt-3 max-w-xl text-muted-foreground">
          {online
            ? "The session couldn't be loaded right now. Please try again."
            : "Review is online-only. Reconnect to load this session's recording, transcript and issues."}
        </p>
        <p className="mt-2 max-w-xl text-sm text-muted-foreground">
          Anything saved on this device is safe in this browser
          {pending > 0 ? ` (${pending} ${pending === 1 ? "item" : "items"} pending)` : ""}. Pending
          recordings and changes stay visible in the band above and sync automatically when you are
          online.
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
            <Link to="/sessions">All sessions</Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/record">New recording</Link>
          </Button>
        </div>
      </main>
    </>
  );
}

function MissingSession() {
  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl space-y-4 px-4 py-16 sm:px-6">
        <h1 className="text-3xl font-semibold tracking-tight">This session doesn't exist</h1>
        <Button asChild variant="outline">
          <Link to="/sessions">All sessions</Link>
        </Button>
      </main>
    </>
  );
}

function ReviewPage() {
  const { sessionId } = Route.useParams();
  const { data } = useSuspenseQuery(sessionQuery(sessionId));
  return data ? <Review key={sessionId} data={data} /> : <MissingSession />;
}

interface Draft {
  atMs: number;
  shot: Blob | null;
  region: Region | null;
}

async function captureFrame(video: HTMLVideoElement): Promise<Blob | null> {
  if (!video.videoWidth) return null;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d")?.drawImage(video, 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
}

function isScrollContainer(node: HTMLElement | null) {
  return node !== null && getComputedStyle(node).overflowY === "auto";
}

function Review({ data }: { data: SessionBundle }) {
  const { session, issues, questions, markers, transcript, media, exports } = data;
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const video = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(search.t ?? 0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [view, setView] = useState<"open" | "dismissed">("open");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState<FullIssue[] | null>(null);
  const [showLogTicks, setShowLogTicks] = useState(true);

  const linksQuery = useQuery({
    queryKey: ["log-links", session.id],
    queryFn: () => listLogIssueLinks({ data: { sessionId: session.id } }),
    staleTime: 30_000,
  });
  const ticksQuery = useQuery({
    queryKey: ["log-ticks", session.id],
    queryFn: () => getLogTicks({ data: { sessionId: session.id } }),
    staleTime: 30_000,
  });
  const logLinks = linksQuery.data?.links ?? [];
  const logTicks = ticksQuery.data?.ticks ?? [];
  const alignedLogCount = ticksQuery.data?.totalAlignedEvents ?? 0;

  const refreshLinks = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["log-links", session.id] }),
    [queryClient, session.id],
  );
  const refreshLogTicks = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["log-ticks", session.id] });
  }, [queryClient, session.id]);

  const recording = media.find((file) => file.kind === "video");
  const videoUrl = recording ? `/api/files/${recording.path}` : undefined;

  const open = issues.filter((issue) => issue.status === "open");
  const shown = issues.filter((issue) => issue.status === view);
  const waitingQuestions = questions.filter((q) => q.status === "open" || q.status === "skipped");
  const selected = issues.find((issue) => issue.id === search.issue);
  const pickedIssues = shown.filter((issue) => picked.has(issue.id));
  const shownPlace = selected
    ? [selected, ...selected.sightings].find((place) => Math.abs(time - place.at_ms) < 1500)
    : undefined;
  const selectedRegion = parseRegion(shownPlace?.region);

  const panel = useRef<HTMLElement>(null);
  const listScroll = useRef(0);
  const listWindowScroll = useRef<number | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<string | null>(selected?.id ?? null);
  const editing = draft !== null || selected !== undefined;
  const editingIssueId = selected?.id ?? null;
  const editorKey = draft ? `new-${draft.atMs}` : editingIssueId;
  const wasEditing = useRef(editing);

  useLayoutEffect(() => {
    if (editing) returnFocus.current = editingIssueId;
  }, [editing, editingIssueId]);

  useLayoutEffect(() => {
    if (!editorKey || !panel.current) return;
    panel.current.scrollTop = 0;
  }, [editorKey]);

  useLayoutEffect(() => {
    const was = wasEditing.current;
    wasEditing.current = editing;
    if (editing) {
      if (!was && panel.current && !isScrollContainer(panel.current)) {
        panel.current.scrollIntoView({ block: "start" });
      }
      return;
    }
    if (!was) return;
    const target = returnFocus.current;
    const cached = queryClient.getQueryData<SessionBundle>(sessionQuery(session.id).queryKey);
    const exists = cached
      ? cached.issues.some((issue) => issue.id === target && issue.status === view)
      : shown.some((issue) => issue.id === target);
    const found = !!target && exists;
    if (isScrollContainer(panel.current)) {
      if (panel.current) panel.current.scrollTop = found ? listScroll.current : 0;
      if (!found) listHeading.current?.focus({ preventScroll: true });
    } else {
      const saved = listWindowScroll.current;
      if (saved !== null) {
        window.scrollTo({ top: saved, left: 0 });
        if (!found) {
          const heading = listHeading.current;
          const rect = heading?.getBoundingClientRect();
          const visible = !!rect && rect.top >= 0 && rect.bottom <= window.innerHeight;
          (visible ? heading : panel.current)?.focus({ preventScroll: true });
        }
      } else if (found) {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && panel.current?.contains(focused)) {
          focused.scrollIntoView({ block: "nearest" });
        } else {
          panel.current?.scrollIntoView({ block: "start" });
          listHeading.current?.focus({ preventScroll: true });
        }
      } else {
        panel.current?.scrollIntoView({ block: "start" });
        listHeading.current?.focus({ preventScroll: true });
      }
    }
    listWindowScroll.current = null;
    returnFocus.current = null;
  }, [editing, shown, view, queryClient, session.id]);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["session", session.id] }),
    [queryClient, session.id],
  );

  function seek(ms: number) {
    setTime(ms);
    if (video.current) video.current.currentTime = ms / 1000;
  }

  function select(issue: FullIssue | null, atMs = issue?.at_ms ?? 0) {
    if (issue && !draft && !selected) {
      if (panel.current) listScroll.current = panel.current.scrollTop;
      listWindowScroll.current = isScrollContainer(panel.current) ? null : window.scrollY;
    }
    setDraft(null);
    if (issue) {
      video.current?.pause();
      seek(atMs);
    }
    void navigate({
      to: ".",
      search: issue ? { issue: issue.id, t: atMs } : {},
      replace: true,
      resetScroll: false,
    });
  }

  async function attempt(work: () => Promise<void>, failure: string, after?: () => void) {
    try {
      await work();
      await refresh();
      after?.();
    } catch (error) {
      console.error(error);
      if (isUnauthorizedError(error)) {
        notifyAuthExpired();
        toast.error("Sign in again to continue. Everything saved on this device stays here.");
        return;
      }
      toast.error(failure);
    }
  }

  async function startIssue() {
    const player = video.current;
    player?.pause();
    if (panel.current) listScroll.current = panel.current.scrollTop;
    listWindowScroll.current = isScrollContainer(panel.current) ? null : window.scrollY;
    void navigate({ to: ".", search: {}, replace: true, resetScroll: false });
    const atMs = Math.round(player ? player.currentTime * 1000 : time);
    setDraft({ atMs, shot: player ? await captureFrame(player) : null, region: null });
  }

  async function addIssue(fields: IssueFields) {
    if (!draft) return;
    await attempt(async () => {
      let path: string | null = null;
      if (draft.shot) {
        path = `${session.id}/shots/${crypto.randomUUID()}.jpg`;
        const uploaded = await fetch(`/api/files/${path}`, {
          method: "PUT",
          credentials: "same-origin",
          body: draft.shot,
        });
        if (uploaded.status === 401 || uploaded.status === 403) {
          notifyAuthExpired();
          throw new Error("Sign in again to add the issue.");
        }
        if (!uploaded.ok) throw new Error("The screenshot could not be uploaded");
      }
      await createIssue({
        data: {
          sessionId: session.id,
          fields,
          atMs: draft.atMs,
          region: parseRegion(draft.region),
          screenshotPath: path,
        },
      });
      setDraft(null);
      setView("open");
    }, "The issue could not be added. Please try again.");
  }

  const saveIssue = (issue: FullIssue, fields: IssueFields) =>
    attempt(async () => {
      await updateIssue({ data: { issueId: issue.id, fields } });
      toast.success("Issue saved");
      select(null);
    }, "The changes could not be saved. Please try again.");

  const setStatus = (list: FullIssue[], status: "open" | "dismissed") =>
    attempt(
      async () => {
        await setIssueStatus({
          data: { issueIds: list.map((issue) => issue.id), status },
        });
        setPicked(new Set());
      },
      "The issues could not be changed. Please try again.",
      () => select(null),
    );

  const merge = () =>
    attempt(async () => {
      const [keep, ...others] = pickedIssues;
      if (!keep || others.length === 0) return;
      await mergeIssuesFn({
        data: { keepId: keep.id, dropIds: others.map((issue) => issue.id) },
      });
      setPicked(new Set());
    }, "The issues could not be merged. Please try again.");

  const answer = (question: Question, verdict: "yes" | "no") =>
    attempt(async () => {
      await answerQuestion({ data: { questionId: question.id, verdict } });
    }, "Your answer could not be saved. Please try again.");

  return (
    <>
      <AppHeader>
        <ExportMenu data={data} open={open} />
        <Button size="sm" disabled={open.length === 0} onClick={() => setSending(open)}>
          <Send /> Send issues
        </Button>
      </AppHeader>
      <main className="mx-auto grid max-w-[100rem] gap-8 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
        <div className="min-w-0 space-y-6">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{session.title}</h1>
            {session.brief && (
              <p className="mt-1 max-w-3xl text-muted-foreground">{session.brief}</p>
            )}
          </div>
          <WaitingChecks sessionId={session.id} onDone={refresh} />
          {recording && videoUrl ? (
            <Stage
              video={video}
              src={videoUrl}
              region={draft ? draft.region : selectedRegion}
              drawing={draft !== null}
              onDraw={(region) => setDraft((old) => (old ? { ...old, region } : old))}
              onTime={setTime}
              onReady={() => seek(time)}
              onExpired={() => undefined}
            />
          ) : (
            <div className="rounded-lg bg-stage px-6 py-16 text-stage-foreground">
              {recording ? (
                "Loading the recording…"
              ) : (
                <>
                  The recording isn't stored yet.{" "}
                  <Link to="/sessions" className="underline underline-offset-4">
                    Finish saving it from your sessions
                  </Link>
                  .
                </>
              )}
            </div>
          )}
          <Timeline
            duration={recording?.duration_ms ?? session.duration_ms}
            time={time}
            issues={open}
            markers={markers}
            questions={waitingQuestions}
            selectedId={selected?.id}
            onSeek={seek}
            onSelectIssue={select}
            logTicks={logTicks}
            showLogTicks={showLogTicks}
            onToggleLogTicks={() => setShowLogTicks((on) => !on)}
          />
          {markers.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="mr-1 text-muted-foreground">Moments you marked</span>
              {markers.map((marker) => (
                <Button
                  key={marker.id}
                  variant="outline"
                  size="sm"
                  className="font-mono"
                  onClick={() => seek(marker.at_ms)}
                >
                  <Bookmark /> {formatTime(marker.at_ms)}
                </Button>
              ))}
            </div>
          )}
          <Summary
            data={data}
            hasContent={open.length + transcript.length > 0}
            logsAiEnabled={session.logs_ai_enabled}
            hasAlignedLogs={alignedLogCount > 0}
            onDone={refresh}
          />
          <Tabs defaultValue="transcript" className="space-y-1">
            <TabsList>
              <TabsTrigger value="transcript">Transcript</TabsTrigger>
              <TabsTrigger value="logs">Logs</TabsTrigger>
            </TabsList>
            <TabsContent value="transcript" className="mt-4">
              <Transcript segments={transcript} time={time} onSeek={seek} />
            </TabsContent>
            <TabsContent value="logs" className="mt-4">
              <Logs
                sessionId={session.id}
                issues={issues}
                links={logLinks}
                time={time}
                onSeek={seek}
                onSelectIssue={(issue) => select(issue)}
                onLinksChanged={refreshLinks}
                onRefresh={refreshLogTicks}
                logsAiEnabled={session.logs_ai_enabled}
              />
            </TabsContent>
          </Tabs>
        </div>

        <aside
          ref={panel}
          tabIndex={0}
          className="min-w-0 space-y-5 break-words focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring lg:sticky lg:top-6 lg:max-h-[calc(100dvh-5rem)] lg:self-start lg:overflow-y-auto lg:pt-2 lg:pr-2 lg:pb-2 lg:pl-2 lg:[scrollbar-gutter:stable]"
          aria-label="Issues"
        >
          {draft ? (
            <IssueEditor
              key={`new-${draft.atMs}`}
              issue={null}
              atMs={draft.atMs}
              exports={[]}
              onSave={addIssue}
              onClose={() => setDraft(null)}
            />
          ) : selected ? (
            <IssueEditor
              key={selected.id}
              issue={selected}
              atMs={selected.at_ms}
              exports={exports.filter((item) => item.issue_id === selected.id)}
              onSave={(fields) => saveIssue(selected, fields)}
              onStatus={(status) => setStatus([selected], status)}
              onSeek={(ms) => select(selected, ms)}
              onSeparate={(sighting) =>
                attempt(async () => {
                  await separateSightingFn({ data: { sightingId: sighting.id } });
                  toast.success("This is now its own issue");
                }, "It could not be separated. Please try again.")
              }
              logLinks={logLinks.filter((link) => link.issue_id === selected.id)}
              onSeekLog={(ms) => select(selected, ms)}
              onUnlinkLog={async (link) => {
                try {
                  await unlinkLogFromIssue({ data: { sessionId: session.id, linkId: link.id } });
                  await refreshLinks();
                  toast.success("Log excerpt unlinked");
                } catch (error) {
                  console.error(error);
                  toast.error("The log excerpt could not be unlinked. Please try again.");
                }
              }}
              onClose={() => select(null)}
            />
          ) : (
            <>
              <Button size="lg" className="w-full" disabled={!videoUrl} onClick={startIssue}>
                <Plus /> Add an issue at {formatTime(time)}
              </Button>
              <OpenQuestions questions={waitingQuestions} onSeek={seek} onAnswer={answer} />
              <div className="flex items-center justify-between gap-3">
                <h2
                  ref={listHeading}
                  tabIndex={-1}
                  className="text-lg font-semibold tracking-tight focus:outline-hidden"
                >
                  {view === "open"
                    ? `${open.length} ${open.length === 1 ? "issue" : "issues"}`
                    : "Dismissed"}
                </h2>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setView(view === "open" ? "dismissed" : "open");
                    setPicked(new Set());
                  }}
                >
                  {view === "open" ? "Show dismissed" : "Show open"}
                </Button>
              </div>
              {pickedIssues.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-md bg-secondary px-3 py-2">
                  <span className="mr-auto text-sm">{pickedIssues.length} selected</span>
                  {view === "open" ? (
                    <>
                      {pickedIssues.length > 1 && (
                        <Button size="sm" variant="outline" onClick={merge}>
                          Merge
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setStatus(pickedIssues, "dismissed")}
                      >
                        Dismiss
                      </Button>
                      <Button size="sm" onClick={() => setSending(pickedIssues)}>
                        Send
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" onClick={() => setStatus(pickedIssues, "open")}>
                      Restore
                    </Button>
                  )}
                </div>
              )}
              {shown.length === 0 ? (
                <p className="border-t py-6 text-sm text-muted-foreground">
                  {view === "open"
                    ? "No open issues. Pause the recording where something is wrong and add one."
                    : "Nothing was dismissed."}
                </p>
              ) : (
                <IssueList
                  issues={shown}
                  exports={exports}
                  picked={picked}
                  focusId={returnFocus.current}
                  onPick={(id, on) =>
                    setPicked((old) => {
                      const next = new Set(old);
                      if (on) next.add(id);
                      else next.delete(id);
                      return next;
                    })
                  }
                  onSelect={(issue) => select(issue)}
                />
              )}
            </>
          )}
        </aside>
      </main>
      {sending && (
        <SendDialog
          issues={sending}
          exports={exports}
          sessionTitle={session.title}
          onClose={() => setSending(null)}
          onSent={refresh}
        />
      )}
    </>
  );
}

/** Checks that could not run while recording start by themselves; the button is for what still fails. */
function WaitingChecks({ sessionId, onDone }: { sessionId: string; onDone: () => Promise<void> }) {
  const recovery = useRecovery();
  const { online } = recovery;
  const { data: count = 0, refetch } = useQuery({
    queryKey: ["waiting-checks", sessionId],
    queryFn: () => countJobs(sessionId),
  });
  const [left, setLeft] = useState<number | null>(null);
  const [problem, setProblem] = useState<AiProblem | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [permanent, setPermanent] = useState(0);
  const [retryable, setRetryable] = useState(0);
  const [busy, setBusy] = useState(false);
  const [scheduled, setScheduled] = useState(false);
  const [ownerBlocked, setOwnerBlocked] = useState(false);
  const resumer = useRef<AiJobResumer | null>(null);
  const summarised = useRef(false);
  const active = count > 0;

  // Recovery-band actions (and sync messages from other tabs) publish new recovery
  // state; refresh the waiting-check count so this panel follows along.
  useEffect(() => {
    void refetch();
  }, [recovery.items, recovery.outbox, refetch]);

  useEffect(() => {
    if (!active) return;
    summarised.current = false;
    setLeft(null);
    setProblem(null);
    setDetail(null);
    setPermanent(0);
    setRetryable(0);
    setBusy(false);
    setScheduled(false);
    setOwnerBlocked(false);
    const runner = createAiJobResumer(sessionId, {
      onProgress: (remaining) => setLeft(remaining),
      onState: (state) => {
        const view = waitingChecksView(state);
        setProblem(view.problem);
        setDetail(view.detail);
        setPermanent(view.permanent);
        setRetryable(view.retryable);
        setBusy(view.busy);
        setScheduled(view.scheduled);
        setLeft(view.left);
        setOwnerBlocked(view.ownerBlocked);
      },
      onFinished: async () => {
        if (!summarised.current) {
          summarised.current = true;
          let clientKey: string | undefined;
          try {
            clientKey = await getOrCreateSummaryKey(sessionId);
            const result = await summarise({
              data: { sessionId, ...(clientKey ? { clientKey } : {}) },
            });
            if (result.ok) {
              await clearSummaryKey(sessionId).catch(() => undefined);
            } else if (result.problem === "auth") {
              notifyAuthExpired();
              setProblem("auth");
              toast.error("Sign in again to write the summary.");
            }
          } catch (error) {
            console.error(error);
            if (isUnauthorizedError(error)) {
              notifyAuthExpired();
              setProblem("auth");
              toast.error("Sign in again to write the summary.");
            } else {
              toast.error("DeepSeek could not write the summary. Please try again later.");
            }
          }
        }
        await Promise.all([refetch(), onDone()]);
      },
    });
    resumer.current = runner;
    void runner.kick().catch((error: unknown) => {
      console.error(error);
      setLeft(null);
    });
    return () => {
      runner.stop();
      resumer.current = null;
    };
  }, [sessionId, active, refetch, onDone]);

  if (count === 0) return null;
  const waiting = left === null;
  const canRetry = waitingChecksCanRetry({ left, permanent, busy, retryable, ownerBlocked });
  const message = waitingChecksMessage({
    online,
    problem,
    detail,
    busy,
    scheduled,
    waiting,
    ownerBlocked,
  });
  async function retryNow() {
    if (ownerBlocked) return;
    await resetAiJobsForRetry(sessionId).catch(() => undefined);
    setPermanent(0);
    setDetail(null);
    setProblem(null);
    setOwnerBlocked(false);
    await resumer.current?.kick().catch(() => setLeft(null));
  }
  async function discardFailed() {
    await discardFailedAiJobs(sessionId);
    setPermanent(0);
    setDetail(null);
    setProblem(null);
    await Promise.all([refetch(), onDone()]).catch(() => undefined);
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-accent px-4 py-3">
      <div>
        <p role="status">
          {waiting
            ? `${count} AI ${count === 1 ? "check" : "checks"} waiting to run.`
            : `Finishing AI checks, ${left} to go…`}
        </p>
        <p className="text-xs text-muted-foreground">{message}</p>
      </div>
      <div className="flex items-center gap-2">
        {canRetry && (
          <Button
            size="sm"
            disabled={!online}
            title={!online ? "Try again when you are back online" : undefined}
            onClick={() => void retryNow()}
          >
            Try again
          </Button>
        )}
        {permanent > 0 && (
          <Button size="sm" variant="ghost" onClick={() => void discardFailed()}>
            Discard
          </Button>
        )}
      </div>
    </div>
  );
}

function Summary({
  data,
  hasContent,
  logsAiEnabled,
  hasAlignedLogs,
  onDone,
}: {
  data: SessionBundle;
  hasContent: boolean;
  logsAiEnabled: boolean;
  hasAlignedLogs: boolean;
  onDone: () => Promise<void>;
}) {
  const { session } = data;
  const [busy, setBusy] = useState(false);
  const logsContextAvailable = logsAiEnabled && hasAlignedLogs;
  async function write() {
    setBusy(true);
    const clientKey = await getOrCreateSummaryKey(session.id).catch(() => undefined);
    let result: Awaited<ReturnType<typeof summarise>> | null = null;
    try {
      result = await summarise({
        data: { sessionId: session.id, ...(clientKey ? { clientKey } : {}) },
      });
    } catch (error) {
      console.error(error);
      if (isUnauthorizedError(error)) {
        notifyAuthExpired();
        toast.error("Sign in again to write the summary.");
      } else {
        toast.error("DeepSeek could not write the summary. Please try again later.");
      }
      await onDone();
      setBusy(false);
      return;
    }
    if (result.ok) {
      if (clientKey) await clearSummaryKey(session.id).catch(() => undefined);
    } else if (result.problem === "auth") {
      notifyAuthExpired();
      toast.error("Sign in again to write the summary.");
    } else {
      toast.error("DeepSeek could not write the summary. Please try again later.");
    }
    await onDone();
    setBusy(false);
  }
  if (!session.summary && !hasContent && !logsContextAvailable) return null;
  const writeLabel = logsContextAvailable
    ? session.summary
      ? "Rewrite summary with logs"
      : "Write summary with logs"
    : "Write a summary";
  return (
    <section aria-label="Summary" className="space-y-2">
      <h2 className="text-lg font-semibold tracking-tight">Summary</h2>
      {session.summary ? (
        <>
          <p className="max-w-3xl whitespace-pre-wrap leading-relaxed">{session.summary}</p>
          {logsContextAvailable && (
            <Button variant="outline" size="sm" disabled={busy} onClick={write}>
              {busy ? "Writing…" : writeLabel}
            </Button>
          )}
        </>
      ) : (
        <Button variant="outline" size="sm" disabled={busy} onClick={write}>
          {busy ? "Writing…" : writeLabel}
        </Button>
      )}
      {logsContextAvailable && (
        <p className="text-xs text-muted-foreground">
          Log excerpts are included in new summaries. Existing AI moment checks are not rerun
          retroactively.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {session.ai_checks} AI checks and {formatTime(session.ai_speech_ms)} of speech, about $
        {session.ai_cost_usd.toFixed(session.ai_cost_usd < 0.1 ? 3 : 2)} at DeepSeek's list prices
      </p>
    </section>
  );
}

function ExportMenu({ data, open }: { data: SessionBundle; open: FullIssue[] }) {
  const { session, media } = data;
  const [busy, setBusy] = useState(false);
  const name = fileSlug(session.title);

  async function savePdf() {
    setBusy(true);
    const { pdfReport, UnsupportedScriptError } = await import("@/lib/report/pdf");
    try {
      const blob = await pdfReport(session, open, async (path) => {
        const response = await fetch(`/api/files/${path}`, { credentials: "same-origin" });
        if (!response.ok) throw new Error("A screenshot could not be loaded");
        return response.arrayBuffer();
      });
      downloadBlob(blob, `${name}.pdf`);
    } catch (error) {
      console.error(error);
      toast.error(
        error instanceof UnsupportedScriptError
          ? "The PDF can't show this writing system. Use the Markdown report instead."
          : "The PDF could not be made. Please try again.",
      );
    }
    setBusy(false);
  }

  function saveMarkdown() {
    const text = markdownReport(session, open, window.location.origin);
    downloadBlob(new Blob([text], { type: "text/markdown;charset=utf-8" }), `${name}.md`);
  }

  function saveMedia(file: MediaFile) {
    const filename = `${name}-${file.track}.webm`;
    window.location.assign(`/api/files/${file.path}?download=${encodeURIComponent(filename)}`);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={busy}>
          <Download /> {busy ? "Preparing…" : "Export"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onSelect={() => void savePdf()}>Report as PDF</DropdownMenuItem>
        <DropdownMenuItem onSelect={saveMarkdown}>Report as Markdown</DropdownMenuItem>
        {media.length > 0 && <DropdownMenuSeparator />}
        {media.map((file) => (
          <DropdownMenuItem key={file.id} onSelect={() => saveMedia(file)}>
            <span className="min-w-0 flex-1 truncate">{file.label}</span>
            <span className="text-muted-foreground">{formatSize(file.size_bytes)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
