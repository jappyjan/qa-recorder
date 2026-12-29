/** Durable offline change queue with single-leader sync, ordering and retry rules. */
import { answerQuestion } from "../ai.functions";
import { addMarker, createSession } from "../session.functions";
import {
  clearJobs,
  clearOutbox,
  clearRecording,
  deleteOutboxItem,
  getRecording,
  listOutbox,
  updateOutboxItem,
  updateRecording,
  type OutboxItem,
} from "./local-store";
import { notifyTabs, withExclusiveLock } from "./locks";
import { notifyAuthExpired } from "../auth-errors";
import { readCachedViewer } from "../viewer-cache";

export const OWNER_MISMATCH_ERROR =
  "Saved under another account. Sign in with the account that saved this to sync.";

export const outboxLockName = () => "snag:outbox";

const RETRY_BASE_MS = 2000;
const RETRY_CAP_MS = 60_000;
const NEVER_RETRY_AT = Number.MAX_SAFE_INTEGER;

export function outboxRetryDelay(attempts: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export type OutboxFailureKind = "retryable" | "permanent" | "auth";

function statusOf(error: unknown): number | null {
  if (typeof Response !== "undefined" && error instanceof Response) return error.status;
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    originalResponse?: { getStatus?: () => number } | null;
  };
  if (typeof candidate.status === "number") return candidate.status;
  if (typeof candidate.statusCode === "number") return candidate.statusCode;
  const original = candidate.originalResponse?.getStatus?.();
  return typeof original === "number" ? original : null;
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 500);
  if (typeof error === "string" && error) return error.slice(0, 500);
  return "Something went wrong";
}

/** Network, 5xx, 408 and 429 retry; validation/not-found/conflict are permanent; 401 waits for sign-in. */
export function classifyOutboxFailure(error: unknown): OutboxFailureKind {
  const status = statusOf(error);
  if (status === 401) return "auth";
  if (status !== null && status > 0) {
    if (status === 408 || status === 429 || status >= 500) return "retryable";
    if (status >= 400 && status < 500) return "permanent";
  }
  const name =
    typeof error === "object" && error !== null
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  const issues =
    typeof error === "object" && error !== null
      ? (error as { issues?: unknown }).issues
      : undefined;
  const message = errorMessageOf(error).toLowerCase();
  if (name === "ZodError" || Array.isArray(issues) || message.includes("invalid input"))
    return "permanent";
  if (
    /session not found|question not found|issue not found|invalid (screenshot|media) path|invalid path/.test(
      message,
    )
  ) {
    return "permanent";
  }
  if (/unauthorized|not signed in/.test(message)) return "auth";
  if (error instanceof TypeError) return "retryable";
  if (
    /failed to fetch|networkerror|network request failed|load failed|offline|err_internet_disconnected/.test(
      message,
    )
  ) {
    return "retryable";
  }
  return "retryable";
}

const isOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

function invalidItem(message: string): Error {
  return Object.assign(new Error(message), { name: "ZodError", issues: [] });
}

async function send(item: OutboxItem): Promise<void> {
  switch (item.kind) {
    case "session.create": {
      const title = item.payload["title"];
      if (typeof title !== "string" || !title.trim())
        throw invalidItem("A session title is required");
      const brief = typeof item.payload["brief"] === "string" ? item.payload["brief"] : "";
      const language =
        typeof item.payload["language"] === "string" ? item.payload["language"] : "en";
      const surface = typeof item.payload["surface"] === "string" ? item.payload["surface"] : null;
      await createSession({
        data: { id: item.sessionId, title, brief, language, surface },
      });
      await updateRecording(item.sessionId, (current) => ({
        ...current,
        sessionCreated: true,
      })).catch(() => undefined);
      return;
    }
    case "marker.add": {
      const atMs = item.payload["atMs"];
      if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) {
        throw invalidItem("A marker needs a time");
      }
      await addMarker({
        data: { sessionId: item.sessionId, atMs: Math.round(atMs), clientKey: item.idempotencyKey },
      });
      return;
    }
    case "question.answer": {
      const questionId = item.payload["questionId"];
      const verdict = item.payload["verdict"];
      if (
        typeof questionId !== "string" ||
        (verdict !== "yes" && verdict !== "no" && verdict !== "skipped")
      ) {
        throw invalidItem("A question answer needs a question and verdict");
      }
      await answerQuestion({
        data: { questionId, verdict, clientKey: item.idempotencyKey },
      });
      return;
    }
  }
}

async function markDependentsBlocked(sessionId: string): Promise<void> {
  const items = await listOutbox(sessionId);
  for (const item of items) {
    if (item.seq === undefined || item.kind === "session.create") continue;
    if (item.state === "failed" && item.errorKind !== "blocked") continue;
    await updateOutboxItem(item.seq, {
      state: "failed",
      errorKind: "blocked",
      lastError:
        "The session could not be created, so this cannot sync. Retry or discard the session first.",
      nextAttemptAt: NEVER_RETRY_AT,
    });
  }
}

export interface FlushOutboxResult {
  processed: number;
}

let inFlight: Promise<FlushOutboxResult> | undefined;

async function flushLocked(): Promise<FlushOutboxResult> {
  const now = Date.now();
  const items = await listOutbox();
  const stopped = new Set<string>();
  const currentUserId = readCachedViewer()?.userId ?? null;
  let processed = 0;

  for (const item of items) {
    if (item.seq === undefined) continue;
    if (stopped.has(item.sessionId)) continue;
    if (item.ownerId && currentUserId && item.ownerId !== currentUserId) {
      // Local work is not encrypted per account: pause it for other signed-in viewers.
      if (item.errorKind !== "owner" || item.state !== "pending") {
        await updateOutboxItem(item.seq, {
          state: "pending",
          errorKind: "owner",
          lastError: OWNER_MISMATCH_ERROR,
          nextAttemptAt: 0,
        });
      }
      stopped.add(item.sessionId);
      continue;
    }
    if (item.state === "failed") {
      if (item.kind === "session.create" || item.errorKind === "blocked")
        stopped.add(item.sessionId);
      continue;
    }
    if (item.errorKind === "auth") {
      stopped.add(item.sessionId);
      continue;
    }
    if (item.nextAttemptAt > now) {
      // A retryable failure blocks later changes for this session, never other sessions.
      stopped.add(item.sessionId);
      continue;
    }
    try {
      await send(item);
      await deleteOutboxItem(item.seq);
      processed++;
      notifyTabs({ type: "changed", sessionId: item.sessionId });
    } catch (error) {
      const kind = classifyOutboxFailure(error);
      const attempts = item.attempts + 1;
      const message = errorMessageOf(error);
      if (kind === "retryable") {
        await updateOutboxItem(item.seq, {
          attempts,
          nextAttemptAt: Date.now() + outboxRetryDelay(attempts),
          state: "pending",
          errorKind: "retryable",
          lastError: message,
        });
        stopped.add(item.sessionId);
      } else if (kind === "auth") {
        await updateOutboxItem(item.seq, {
          attempts,
          nextAttemptAt: NEVER_RETRY_AT,
          state: "pending",
          errorKind: "auth",
          lastError: "Sign in again to sync.",
        });
        stopped.add(item.sessionId);
        notifyAuthExpired();
      } else {
        await updateOutboxItem(item.seq, {
          attempts,
          nextAttemptAt: NEVER_RETRY_AT,
          state: "failed",
          errorKind: "permanent",
          lastError: message,
        });
        if (item.kind === "session.create") {
          await markDependentsBlocked(item.sessionId);
          stopped.add(item.sessionId);
        }
      }
      notifyTabs({ type: "changed", sessionId: item.sessionId });
    }
  }
  return { processed };
}

/**
 * Sends due queued changes. Only one tab flushes at a time (Web Lock plus an
 * in-tab single-flight promise). Items stay in order within a session.
 */
export async function flushOutbox(): Promise<FlushOutboxResult> {
  if (!isOnline()) return { processed: 0 };
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const locked = await withExclusiveLock(outboxLockName(), flushLocked);
      return locked.acquired ? locked.value : { processed: 0 };
    } finally {
      inFlight = undefined;
    }
  })();
  return inFlight;
}

/** Puts retryable pending items for one session back at the front of the queue (manual actions). */
export async function markOutboxDue(sessionId: string): Promise<void> {
  const items = await listOutbox(sessionId);
  for (const item of items) {
    if (item.seq === undefined || item.state !== "pending" || item.errorKind === "auth") continue;
    await updateOutboxItem(item.seq, { nextAttemptAt: Date.now() });
  }
}

/** Manual retry from the UI: same idempotency key, due immediately. */
export async function markOutboxForRetry(seq: number): Promise<OutboxItem | undefined> {
  const item = await updateOutboxItem(seq, (current) => ({
    ...current,
    state: "pending",
    errorKind: null,
    lastError: null,
    nextAttemptAt: Date.now(),
  }));
  if (item?.kind === "session.create") {
    const items = await listOutbox(item.sessionId);
    for (const dependent of items) {
      if (dependent.seq === undefined || dependent.kind === "session.create") continue;
      if (dependent.errorKind !== "blocked") continue;
      await updateOutboxItem(dependent.seq, {
        state: "pending",
        errorKind: null,
        lastError: null,
        nextAttemptAt: Date.now(),
      });
    }
  }
  return item;
}

/** Discards a queued change. Discarding session creation discards its local recording too. */
export async function discardOutboxEntry(seq: number): Promise<OutboxItem | undefined> {
  const items = await listOutbox();
  const item = items.find((entry) => entry.seq === seq);
  if (!item) return undefined;
  if (item.kind === "session.create") {
    await clearOutbox(item.sessionId);
    await Promise.all([
      clearRecording(item.sessionId).catch(() => undefined),
      clearJobs(item.sessionId).catch(() => undefined),
    ]);
  } else {
    await deleteOutboxItem(seq);
  }
  notifyTabs({ type: "changed", sessionId: item.sessionId });
  return item;
}

/** After a fresh sign-in/page load, auth-paused items can be tried again. */
export async function resumeAuthPausedOutbox(): Promise<void> {
  const items = await listOutbox();
  for (const item of items) {
    if (item.seq === undefined || item.errorKind !== "auth") continue;
    await updateOutboxItem(item.seq, {
      state: "pending",
      errorKind: null,
      lastError: null,
      nextAttemptAt: Date.now(),
    });
  }
}

export interface SessionCreatedState {
  status: "created" | "waiting" | "failed";
  error?: string;
}

/**
 * Makes sure the server knows a session before finalising uploads or running AI.
 * Returns waiting for offline/retryable states and failed for permanent ones.
 */
export async function ensureSessionCreated(
  sessionId: string,
  options: { force?: boolean } = {},
): Promise<SessionCreatedState> {
  const recording = await getRecording(sessionId).catch(() => undefined);
  let items = await listOutbox(sessionId);
  let createItem = items.find((item) => item.kind === "session.create");
  if (!createItem) {
    if (recording && recording.sessionCreated === false) {
      return { status: "failed", error: "The session was not created." };
    }
    return { status: "created" };
  }
  if (!isOnline()) {
    return { status: "waiting", error: "Waiting for a connection." };
  }
  if (options.force && createItem.state === "pending" && createItem.errorKind !== "auth") {
    await markOutboxDue(sessionId);
    items = await listOutbox(sessionId);
    createItem = items.find((item) => item.kind === "session.create");
    if (!createItem) return { status: "created" };
  }
  await flushOutbox();
  const remaining = (await listOutbox(sessionId)).find((item) => item.kind === "session.create");
  if (!remaining) return { status: "created" };
  if (remaining.errorKind === "auth") {
    return { status: "failed", error: "Sign in again to sync." };
  }
  if (remaining.errorKind === "owner") {
    return { status: "failed", error: remaining.lastError ?? OWNER_MISMATCH_ERROR };
  }
  if (remaining.state === "failed") {
    return { status: "failed", error: remaining.lastError ?? "The session could not be created." };
  }
  return {
    status: "waiting",
    error: remaining.lastError ?? "Waiting to create the session.",
  };
}
