import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useAuthUiState } from "@/lib/auth-state";
import { formatTime } from "@/lib/domain";
import { OWNER_MISMATCH_ERROR } from "@/lib/recorder/outbox";
import type { OutboxItem } from "@/lib/recorder/local-store";
import {
  checkAgain,
  discardFailedAiChecks,
  discardOutboxItem,
  recoveryTitle,
  retryAiJobs,
  retryOutboxItem,
  retryRecording,
  syncNow,
  type RecoveryItem,
} from "@/lib/recorder/recovery";
import { useRecovery } from "@/lib/recorder/use-recovery";

function outboxLabel(item: OutboxItem): string {
  if (item.kind === "session.create") {
    const title = typeof item.payload["title"] === "string" ? item.payload["title"] : "Recording";
    return `Create session “${title}”`;
  }
  if (item.kind === "marker.add") {
    const atMs = typeof item.payload["atMs"] === "number" ? item.payload["atMs"] : 0;
    return `Marked moment at ${formatTime(atMs)}`;
  }
  const verdict = item.payload["verdict"];
  return `Question answer (${typeof verdict === "string" ? verdict : "saved"})`;
}

function outboxStatus(item: OutboxItem): string {
  if (item.state === "failed") {
    if (item.errorKind === "blocked") return "Waiting for the session to be created.";
    return item.lastError ?? "Could not sync.";
  }
  if (item.errorKind === "auth") return "Sign in again to sync.";
  if (item.errorKind === "owner") {
    return item.lastError ?? "Saved under another account. Sign in with that account to sync.";
  }
  if (item.errorKind === "retryable") {
    return `${item.lastError ?? "Waiting to retry"} — tries again automatically.`;
  }
  return "Waiting to sync.";
}

async function discardQueued(item: OutboxItem) {
  if (!item.seq) return;
  if (
    item.kind === "session.create" &&
    !window.confirm(
      "Discard this unsynced recording? Everything recorded for it stays only in this browser and will be deleted.",
    )
  ) {
    return;
  }
  await discardOutboxItem(item.seq);
}

function OutboxQueued({ items, online }: { items: OutboxItem[]; online: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className="space-y-1" aria-label="Waiting to sync">
      <p className="text-xs font-medium text-muted-foreground">
        {items.length === 1
          ? "1 change waiting to sync"
          : `${items.length} changes waiting to sync`}
      </p>
      <ul className="space-y-1">
        {items.map((item) => (
          <li
            key={item.seq}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-background px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{outboxLabel(item)}</p>
              <p
                className={
                  item.state === "failed"
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {outboxStatus(item)}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={!online || item.errorKind === "owner" || item.errorKind === "auth"}
              title={
                !online
                  ? "Retry when you are back online"
                  : item.errorKind === "owner"
                    ? "Sign in with the account that saved this to retry"
                    : item.errorKind === "auth"
                      ? "Sign in again to retry"
                      : undefined
              }
              onClick={() => item.seq && void retryOutboxItem(item.seq)}
            >
              Retry
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void discardQueued(item)}>
              Discard
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function phaseDetail(item: RecoveryItem): string {
  if (item.message) return item.message;
  if (item.phase === "local") return "Local only — ready to upload.";
  if (item.phase === "syncing") return "Uploading and saving.";
  if (item.phase === "waiting-ai") {
    return item.problem === "permanent" && item.detail
      ? `A check can't be processed: ${item.detail}`
      : "Waiting for the AI checks.";
  }
  if (item.phase === "owned") return "Only one tab handles a recording at a time.";
  return "Try again when you are ready.";
}

function isOwnerBlocked(item: RecoveryItem): boolean {
  return item.problem === "owner" || item.message === OWNER_MISMATCH_ERROR;
}

function ItemActions({ item, online }: { item: RecoveryItem; online: boolean }) {
  if (item.phase === "syncing") return null;
  if (item.phase === "owned") {
    if (item.owner !== "other-tab") return null;
    return (
      <Button size="sm" variant="outline" onClick={() => void checkAgain()}>
        Check again
      </Button>
    );
  }
  const ownerBlocked = isOwnerBlocked(item);
  const retryTitle = !online
    ? "Try again when you are back online"
    : ownerBlocked
      ? OWNER_MISMATCH_ERROR
      : undefined;
  if (item.phase === "waiting-ai") {
    return (
      <>
        <Button
          size="sm"
          variant="outline"
          disabled={!online || ownerBlocked}
          title={retryTitle}
          onClick={() => void retryAiJobs(item.sessionId)}
        >
          {item.permanentJobs > 0 ? "Retry" : "Try AI checks"}
        </Button>
        {item.permanentJobs > 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void discardFailedAiChecks(item.sessionId)}
          >
            Discard
          </Button>
        )}
      </>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!online || ownerBlocked}
      title={retryTitle}
      onClick={() => void retryRecording(item.sessionId)}
    >
      Try again
    </Button>
  );
}

/** App-wide status band: offline, pending counts, syncing, sign-in required and local work. */
export function RecoveryCoordinator() {
  const state = useRecovery();
  const auth = useAuthUiState();
  const [syncingNow, setSyncingNow] = useState(false);
  const pendingCount = state.items.length + state.outbox.length;
  const uploading = state.items.some((item) => item.phase === "syncing");
  const signInRequired =
    auth.status === "signed-out" ||
    state.outbox.some((item) => item.errorKind === "auth") ||
    state.items.some((item) => item.phase === "failed" && /sign in again/i.test(item.message));

  if (pendingCount === 0 && !signInRequired && state.online && !state.storageError) return null;

  async function sync() {
    setSyncingNow(true);
    try {
      await syncNow();
    } finally {
      setSyncingNow(false);
    }
  }

  return (
    <section
      aria-label="Saved on this device"
      className="border-b bg-accent/70 px-4 py-3 text-sm sm:px-6"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-2">
        {(pendingCount > 0 || uploading) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="text-xs font-medium">
              {uploading
                ? "Syncing…"
                : `${pendingCount} ${pendingCount === 1 ? "item" : "items"} waiting to sync`}
              {!state.online ? " · Offline" : ""}
            </p>
            {state.online && (
              <Button
                size="sm"
                variant="outline"
                disabled={syncingNow || uploading}
                onClick={() => void sync()}
              >
                {syncingNow ? "Syncing…" : "Sync now"}
              </Button>
            )}
          </div>
        )}
        {signInRequired && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-background px-3 py-2"
          >
            <p className="min-w-0 flex-1">
              {state.online
                ? "Your session has ended. Sign in again to sync. Everything saved on this device stays in this browser."
                : "Sign in again when you are back online to sync. Everything saved on this device stays in this browser."}
            </p>
            <Button asChild size="sm" variant="outline">
              <Link to="/auth" search={{ expired: true }}>
                Sign in again
              </Link>
            </Button>
          </div>
        )}
        {!state.online && (
          <p role="status" className="font-medium">
            You are offline. You can start and record; recordings, marks and answers stay in this
            browser and sync when the connection returns. Review page edits need a connection.
          </p>
        )}
        {state.storageError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-background px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">Browser storage is not available</p>
              <p className="text-xs text-muted-foreground">{state.storageError}</p>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void (state.online ? syncNow() : checkAgain())}
            >
              Try again
            </Button>
          </div>
        )}
        <OutboxQueued items={state.outbox} online={state.online} />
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
