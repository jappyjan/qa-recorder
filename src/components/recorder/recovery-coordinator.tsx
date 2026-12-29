import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  recoveryTitle,
  retryAiJobs,
  retryRecording,
  type RecoveryItem,
} from "@/lib/recorder/recovery";
import { useRecovery } from "@/lib/recorder/use-recovery";

function phaseDetail(item: RecoveryItem): string {
  if (item.message) return item.message;
  if (item.phase === "local") return "Local only — ready to upload.";
  if (item.phase === "syncing") return "Uploading and saving.";
  if (item.phase === "waiting-ai") return "Waiting for the AI checks.";
  if (item.phase === "owned") return "Only one tab handles a recording at a time.";
  return "Try again when you are ready.";
}

function ItemActions({ item, online }: { item: RecoveryItem; online: boolean }) {
  if (item.phase === "syncing" || item.phase === "owned") return null;
  if (item.phase === "waiting-ai") {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={!online}
        onClick={() => void retryAiJobs(item.sessionId)}
      >
        Try AI checks
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!online}
      onClick={() => void retryRecording(item.sessionId)}
    >
      Try again
    </Button>
  );
}

/** App-wide band showing unfinished local recordings, uploads and waiting AI work. */
export function RecoveryCoordinator() {
  const state = useRecovery();
  if (state.items.length === 0 && state.online) return null;

  return (
    <section
      aria-label="Saved on this device"
      className="border-b bg-accent/70 px-4 py-3 text-sm sm:px-6"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-2">
        {!state.online && (
          <p role="status" className="font-medium">
            You are offline. Recordings and checks stay in this browser and continue when the
            connection returns.
          </p>
        )}
        {state.items.length > 0 && (
          <ul className="space-y-2">
            {state.items.map((item) => (
              <li
                key={item.sessionId}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border bg-background px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {item.title}{" "}
                    <span className="font-normal text-muted-foreground">
                      — {recoveryTitle(item)}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">{phaseDetail(item)}</p>
                  {item.phase === "syncing" && (
                    <Progress className="mt-2 h-1.5" value={(item.progress?.fraction ?? 0) * 100} />
                  )}
                </div>
                <ItemActions item={item} online={state.online} />
                {!item.hasLocal && item.phase === "waiting-ai" && (
                  <Button asChild size="sm" variant="ghost">
                    <Link to="/sessions/$sessionId" params={{ sessionId: item.sessionId }}>
                      Open
                    </Link>
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
