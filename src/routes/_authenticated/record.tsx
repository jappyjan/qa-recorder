import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute, useBlocker, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { AppHeader } from "@/components/app-header";
import { useFloatingWindow } from "@/components/recorder/floating-window";
import { RecordingPanel } from "@/components/recorder/recording-panel";
import { SetupForm } from "@/components/recorder/setup-form";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { getAiStatus } from "@/lib/ai.functions";
import {
  RecorderController,
  canRecord,
  type RecorderState,
  type SessionDetails,
} from "@/lib/recorder/controller";
import { useRecovery } from "@/lib/recorder/use-recovery";

export const Route = createFileRoute("/_authenticated/record")({
  head: () => ({ meta: [{ title: "New recording — Snag" }] }),
  component: RecordPage,
});

function RecordPage() {
  const [controller] = useState(
    () => new RecorderController((message) => toast.error(message, { duration: Infinity })),
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const { online } = useRecovery();
  const floating = useFloatingWindow();
  const navigate = useNavigate();
  const active = state.phase === "recording" || state.phase === "paused";
  const unsaved = active || state.phase === "saving";
  const { close } = floating;

  useBlocker({
    shouldBlockFn: () =>
      unsaved && !window.confirm("The recording isn't saved yet. Leave this page anyway?"),
    enableBeforeUnload: () => unsaved,
  });

  useEffect(
    () => () => {
      void controller.dispose();
    },
    [controller],
  );

  useEffect(() => {
    if (!active) close();
  }, [active, close]);

  useEffect(() => {
    if (state.phase === "saved" && state.sessionId) {
      void navigate({ to: "/sessions/$sessionId", params: { sessionId: state.sessionId } });
    }
  }, [state.phase, state.sessionId, navigate]);

  useEffect(() => {
    if (state.phase !== "save-failed") return;
    const retry = () => void controller.save();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [state.phase, controller]);

  async function start(details: SessionDetails) {
    // The window must be requested first: browsers allow it only right after a click.
    const opened = await floating.open();
    if (!opened) toast.info("The small window was blocked. You can open it from this page.");
    try {
      await controller.start(details);
    } catch (error) {
      console.error(error);
      close();
      const message =
        error instanceof Error && /other Snag tabs|storage/i.test(error.message)
          ? error.message
          : "The recording could not start. Please try again.";
      toast.error(message);
    }
  }

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
        {state.phase === "setup" && (
          <Setup controller={controller} state={state} onStart={start} online={online} />
        )}
        {active && (
          <div className="grid gap-8 lg:grid-cols-[1fr_22rem]">
            <div className="space-y-4">
              <h1 className="text-3xl font-semibold tracking-tight">Recording</h1>
              <p className="max-w-md text-muted-foreground">
                Switch to what you want to test and talk about what you notice. Keep this tab open.
              </p>
              <LivePicture stream={state.screen?.stream ?? null} />
            </div>
            {floating.isOpen ? (
              <p className="self-start border-t pt-4 text-sm text-muted-foreground">
                The controls are in the small window on top of your other apps.
              </p>
            ) : (
              <div className="space-y-3">
                <div className="h-[34rem] overflow-hidden rounded-lg border">
                  <RecordingPanel controller={controller} state={state} />
                </div>
                <Button variant="outline" className="w-full" onClick={() => void floating.open()}>
                  Show the small window
                </Button>
              </div>
            )}
          </div>
        )}
        {state.phase === "saving" && (
          <section className="mx-auto max-w-md space-y-4 py-20" role="status">
            <h1 className="text-2xl font-semibold tracking-tight">
              {state.progress?.label ?? "Saving the recording"}…
            </h1>
            <Progress value={(state.progress?.fraction ?? 0) * 100} />
            <p className="text-muted-foreground">
              Keep this tab open until your review appears. Long recordings take a few minutes.
            </p>
          </section>
        )}
        {state.phase === "save-failed" && (
          <section className="mx-auto max-w-md space-y-4 py-20">
            <h1 className="text-2xl font-semibold tracking-tight">The recording isn't saved yet</h1>
            <p className="text-muted-foreground">
              {state.storageError ??
                "It is still safe in this browser. It finishes automatically when the connection returns, or try again now."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void controller.save()}>Try again</Button>
              <Button asChild variant="outline">
                <Link to="/sessions">Your sessions</Link>
              </Button>
            </div>
          </section>
        )}
        {state.phase === "storage-full" && (
          <section className="mx-auto max-w-md space-y-4 py-20" role="alert">
            <h1 className="text-2xl font-semibold tracking-tight">
              {state.storageKind === "storage"
                ? "The recording was stopped to keep what was saved"
                : "This browser is out of space"}
            </h1>
            <p className="text-muted-foreground">
              {state.storageError ??
                (state.storageKind === "storage"
                  ? "A piece of the recording could not be saved. What was saved stays in this browser."
                  : "The recording was stopped so nothing else is lost. What was saved stays in this browser.")}
            </p>
            <p className="text-sm text-muted-foreground">
              {state.storageKind === "storage"
                ? "Try saving again, or finish saving later from your sessions."
                : "Free up space in this browser or on this device, then try saving again. You can also finish saving later from your sessions."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void controller.save()}>Try saving again</Button>
              <Button asChild variant="outline">
                <Link to="/sessions">Your sessions</Link>
              </Button>
            </div>
          </section>
        )}
      </main>
      {active &&
        floating.render(
          <div className="h-screen">
            <RecordingPanel controller={controller} state={state} />
          </div>,
        )}
    </>
  );
}

function LivePicture({ stream }: { stream: MediaStream | null }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (video.current) video.current.srcObject = stream;
  }, [stream]);
  return (
    <video
      ref={video}
      muted
      autoPlay
      playsInline
      aria-label="What is being recorded"
      className="aspect-video w-full rounded-lg bg-stage object-contain"
    />
  );
}

function Setup({
  controller,
  state,
  onStart,
  online,
}: {
  controller: RecorderController;
  state: RecorderState;
  onStart: (details: SessionDetails) => Promise<void>;
  online: boolean;
}) {
  const embedded = window.self !== window.top;
  const { data: ai } = useQuery({ queryKey: ["ai-status"], queryFn: () => getAiStatus() });

  if (embedded || !canRecord()) {
    return (
      <section className="max-w-lg space-y-4 py-12">
        <h1 className="text-3xl font-semibold tracking-tight">
          {embedded ? "Open the recorder in its own tab" : "Use Chrome or Edge on a computer"}
        </h1>
        <p className="text-muted-foreground">
          {embedded
            ? "Browsers don't allow screen recording inside a preview."
            : "This browser can't record another app together with its sound."}
        </p>
        {embedded && (
          <Button asChild>
            <a href={window.location.href} target="_blank" rel="noreferrer">
              Open in a new tab
            </a>
          </Button>
        )}
      </section>
    );
  }

  return (
    <SetupForm
      controller={controller}
      state={state}
      onStart={onStart}
      aiNotice={
        !online
          ? "You are offline. You can still start recording; everything syncs when the connection returns."
          : aiNotice(ai)
      }
      picture={<LivePicture stream={state.screen?.stream ?? null} />}
    />
  );
}

function aiNotice(status: Awaited<ReturnType<typeof getAiStatus>> | undefined): string | null {
  if (!status) return null;
  if (status.ok) {
    return status.available
      ? null
      : "Your DeepSeek balance is empty. You can record, but the AI checks have to wait.";
  }
  return "DeepSeek can't be reached right now. You can record, and run the AI checks later.";
}
