import type { AiProblem } from "../ai-problems";
import { isUnauthorizedError, notifyAuthExpired } from "../auth-errors";
import { readCachedViewer } from "../viewer-cache";
import { PROBLEM_TEXT, discardFailedAiJobs, jobStatus, resetAiJobsForRetry } from "./ai-pipeline";
import { createAiJobResumer, type AiJobResumer, type AiResumeState } from "./ai-resume";
import { finaliseRecording, type FinaliseProgress } from "./finalise";
import {
  countJobs,
  getRecording,
  isRecordingLeaseLive,
  listJobSessions,
  listOutbox,
  listRecordings,
  updateRecording,
  type LocalRecording,
  type LocalRecordingState,
  type OutboxItem,
} from "./local-store";
import {
  OWNER_MISMATCH_ERROR,
  discardOutboxEntry,
  ensureSessionCreated,
  flushOutbox,
  markOutboxDue,
  markOutboxForRetry,
  nextOutboxAttemptAt,
  outboxItemNeedsSync,
  resumeAuthPausedOutbox,
} from "./outbox";
import {
  hasWebLocks,
  isLockHeld,
  notifyTabs,
  sessionLockName,
  subscribeTabs,
  takeSessionOwnership,
} from "./locks";
import { TAB_ID } from "./tab-id";

export type RecoveryPhase = "local" | "syncing" | "waiting-ai" | "failed" | "owned";

export interface RecoveryItem {
  sessionId: string;
  title: string;
  startedAt: number;
  updatedAt: number;
  state: LocalRecordingState | null;
  hasLocal: boolean;
  phase: RecoveryPhase;
  progress: FinaliseProgress | null;
  durationMs: number;
  pendingJobs: number;
  permanentJobs: number;
  problem: AiProblem | null;
  detail: string | null;
  owner: "this-tab" | "other-tab" | null;
  message: string;
  quotaError: boolean;
}

export interface RecoveryState {
  online: boolean;
  started: boolean;
  items: RecoveryItem[];
  outbox: OutboxItem[];
  storageError: string | null;
}

/** Items saved under another account cannot be retried until that account signs in. */
export function isOwnerBlocked(item: Pick<RecoveryItem, "problem" | "message">): boolean {
  return item.problem === "owner" || item.message === OWNER_MISMATCH_ERROR;
}

export function recoveryTitle(item: RecoveryItem): string {
  if (item.phase === "waiting-ai") {
    if (item.permanentJobs > 0) {
      return item.permanentJobs === 1
        ? "An AI check needs attention"
        : `${item.permanentJobs} AI checks need attention`;
    }
    return item.pendingJobs === 1
      ? "1 AI check is waiting"
      : `${item.pendingJobs} AI checks are waiting`;
  }
  if (item.phase === "syncing") {
    const percent = Math.round((item.progress?.fraction ?? 0) * 100);
    return `${item.progress?.label ?? "Saving the recording"} ${percent}%`;
  }
  if (item.phase === "owned") {
    return item.owner === "other-tab" ? "In progress elsewhere" : "Recording in this tab";
  }
  if (item.phase === "failed") return item.quotaError ? "Storage is full" : "Needs attention";
  return "Saved on this device";
}

export type RecoveryStatus = "done" | "offline" | "failed" | "busy" | "skipped";

export interface RecoveryOutcome {
  status: RecoveryStatus;
  error?: string;
}

export interface RecoveryOptions {
  onProgress?: (progress: FinaliseProgress) => void;
}

/** Fired in the same tab after a queued question answer syncs, so a live recorder resumes AI. */
export const ANSWER_FLUSHED_EVENT = "snag:answer-flushed";

type ScanReason = "start" | "online" | "visible" | "message" | "manual";

const isOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" ? error : "Saving failed";
}

/** Network/offline failures keep local data and may retry by themselves. */
export function isOfflineFailure(error: unknown): boolean {
  if (!isOnline()) return true;
  if (typeof error === "object" && error !== null && "originalResponse" in error) {
    const response = (error as { originalResponse?: { getStatus?: () => number } | null })
      .originalResponse;
    const status = response?.getStatus?.();
    if (typeof status === "number" && status > 0) {
      return status >= 500 || status === 408 || status === 429;
    }
  }
  if (error instanceof TypeError) return true;
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return /failed to fetch|networkerror|network request failed|load failed|offline|err_internet_disconnected|tus: failed to/.test(
    message,
  );
}

/* ---------- reactive store ---------- */

let state: RecoveryState = {
  online: isOnline(),
  started: false,
  items: [],
  outbox: [],
  storageError: null,
};
const listeners = new Set<() => void>();
const items = new Map<string, RecoveryItem>();
const running = new Set<string>();
const failedSessions = new Set<string>();
const failures = new Map<string, number>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const resumers = new Map<string, AiJobResumer>();
let started = false;
let messageScanTimer: ReturnType<typeof setTimeout> | undefined;
let outboxTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleOutboxTimer(outbox: OutboxItem[]) {
  if (outboxTimer !== undefined) clearTimeout(outboxTimer);
  outboxTimer = undefined;
  if (!isOnline()) return;
  // auth/owner items wait for sign-in or viewer change, never a polling timer.
  const due = nextOutboxAttemptAt(outbox);
  if (due === null) return;
  const delay = Math.max(1000, Math.min(60_000, due - Date.now()));
  outboxTimer = setTimeout(() => {
    outboxTimer = undefined;
    if (!isOnline()) return;
    void scanPending("visible").catch((error: unknown) =>
      console.error("Pending work could not be checked", error),
    );
  }, delay);
}

async function syncOutbox(): Promise<OutboxItem[]> {
  const before = await listOutbox().catch(() => [] as OutboxItem[]);
  if (isOnline()) {
    try {
      await flushOutbox();
    } catch (error) {
      console.error("Queued changes could not be synced", error);
    }
  }
  let outbox: OutboxItem[] = [];
  try {
    outbox = await listOutbox();
  } catch (error) {
    console.error("Queued changes could not be listed", error);
  }
  publish({ outbox });
  scheduleOutboxTimer(outbox);
  if (isOnline()) {
    const remaining = new Set(outbox.map((item) => item.seq));
    const flushedAnswers = new Set(
      before
        .filter(
          (item) =>
            item.kind === "question.answer" && item.seq !== undefined && !remaining.has(item.seq),
        )
        .map((item) => item.sessionId),
    );
    for (const sessionId of flushedAnswers) {
      const recording = await getRecording(sessionId).catch(() => undefined);
      if (recording && (recording.state === "recording" || recording.state === "paused")) {
        if (typeof window !== "undefined" && typeof CustomEvent === "function") {
          window.dispatchEvent(new CustomEvent(ANSWER_FLUSHED_EVENT, { detail: { sessionId } }));
        }
        continue;
      }
      const jobs = await countJobs(sessionId).catch(() => 0);
      if (jobs > 0) {
        void ensureResumer(sessionId)
          .kick()
          .catch((error: unknown) => console.error("AI checks could not be resumed", error));
      }
    }
  }
  return outbox;
}

function publish(change: Partial<RecoveryState> = {}) {
  state = {
    ...state,
    ...change,
    items: [...items.values()].sort((left, right) => right.startedAt - left.startedAt),
  };
  listeners.forEach((listener) => listener());
}

export function getRecoveryState(): RecoveryState {
  return state;
}

export function subscribeRecovery(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setItem(item: RecoveryItem) {
  items.set(item.sessionId, item);
  publish();
}

function patchItem(sessionId: string, patch: Partial<RecoveryItem>) {
  const current = items.get(sessionId);
  if (!current) return;
  items.set(sessionId, { ...current, ...patch, updatedAt: Date.now() });
  publish();
}

function removeItem(sessionId: string) {
  if (!items.delete(sessionId)) return;
  publish();
}

function itemFromRecording(
  recording: LocalRecording,
  pendingJobs: number,
  extra: Partial<RecoveryItem> = {},
): RecoveryItem {
  return {
    sessionId: recording.sessionId,
    title: recording.details.title || recording.title,
    startedAt: recording.startedAt,
    updatedAt: recording.updatedAt,
    state: recording.state,
    hasLocal: true,
    phase: "local",
    progress: null,
    durationMs: recording.durationMs,
    pendingJobs,
    permanentJobs: 0,
    problem: null,
    detail: null,
    owner: null,
    message: "",
    quotaError: recording.state === "quota-error",
    ...extra,
  };
}

async function jobInfo(sessionId: string) {
  try {
    const status = await jobStatus(sessionId);
    return {
      pendingJobs: status.total,
      permanentJobs: status.permanent,
      detail: status.detail,
      owner: status.owner,
      auth: status.auth,
    };
  } catch {
    return {
      pendingJobs: await countJobs(sessionId).catch(() => 0),
      permanentJobs: 0,
      detail: null,
      owner: false,
      auth: false,
    };
  }
}

/* ---------- ownership ---------- */

export async function recordingOwnership(
  recording: Pick<LocalRecording, "sessionId" | "activeTabId" | "heartbeatAt">,
): Promise<"this-tab" | "other-tab" | null> {
  const locked = await isLockHeld(sessionLockName(recording.sessionId));
  if (locked) return recording.activeTabId === TAB_ID ? "this-tab" : "other-tab";
  // Browsers without Web Locks (or without query()) only have the heartbeat lease.
  if (!hasWebLocks() || typeof navigator.locks.query !== "function") {
    if (isRecordingLeaseLive(recording)) {
      return recording.activeTabId === TAB_ID ? "this-tab" : "other-tab";
    }
  }
  return null;
}

/* ---------- recovery ---------- */

function cancelRetry(sessionId: string) {
  const timer = retryTimers.get(sessionId);
  if (timer !== undefined) clearTimeout(timer);
  retryTimers.delete(sessionId);
}

function scheduleRetry(sessionId: string, problem: AiProblem | null = null) {
  cancelRetry(sessionId);
  const count = (failures.get(sessionId) ?? 0) + 1;
  failures.set(sessionId, count);
  const delay =
    problem === "key" || problem === "balance" ? 60_000 : Math.min(30_000, 3000 * 2 ** (count - 1));
  retryTimers.set(
    sessionId,
    setTimeout(() => {
      retryTimers.delete(sessionId);
      if (!isOnline()) return;
      void runRecovery(sessionId).catch((error: unknown) =>
        console.error("Recording retry failed", error),
      );
    }, delay),
  );
}

function isAuthFailure(error: unknown): boolean {
  if (isUnauthorizedError(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /^(unauthorized|not signed in|sign in again.*)$/i.test(message.trim());
}

const QUOTA_MESSAGE =
  "This browser ran out of space, so the recording stopped safely. Free up space, then try again.";

/**
 * Finalises a local recording (or server parts) under the session lock.
 * Used automatically by the coordinator and manually by the fallback buttons.
 */
export async function runRecovery(
  sessionId: string,
  options: RecoveryOptions & { manual?: boolean } = {},
): Promise<RecoveryOutcome> {
  if (running.has(sessionId)) return { status: "busy" };
  running.add(sessionId);
  try {
    const recording = await getRecording(sessionId).catch(() => undefined);
    const currentUserId = readCachedViewer()?.userId ?? null;
    if (recording?.ownerId && currentUserId && recording.ownerId !== currentUserId) {
      failedSessions.add(sessionId);
      const info = await jobInfo(sessionId);
      setItem({
        ...itemFromRecording(recording, info.pendingJobs, {
          permanentJobs: info.permanentJobs,
          detail: info.detail,
        }),
        phase: "failed",
        progress: null,
        message: OWNER_MISMATCH_ERROR,
        quotaError: false,
      });
      return { status: "failed", error: OWNER_MISMATCH_ERROR };
    }
    if (recording) {
      const owner = await recordingOwnership(recording);
      if (owner === "other-tab") {
        await syncOutbox();
        if (items.has(sessionId)) {
          patchItem(sessionId, {
            phase: "owned",
            owner: "other-tab",
            message: "In progress in another tab.",
          });
        } else {
          const info = await jobInfo(sessionId);
          setItem({
            ...itemFromRecording(recording, info.pendingJobs, {
              permanentJobs: info.permanentJobs,
              detail: info.detail,
            }),
            phase: "owned",
            owner: "other-tab",
            message: "In progress in another tab.",
          });
        }
        return { status: "busy" };
      }
      if (owner === "this-tab") return { status: "busy" };
    }
    if (!isOnline()) {
      if (recording) {
        failedSessions.delete(sessionId);
        const info = await jobInfo(sessionId);
        setItem({
          ...itemFromRecording(recording, info.pendingJobs, {
            permanentJobs: info.permanentJobs,
            detail: info.detail,
          }),
          phase: "local",
          message: "Saved on this device. It will upload when you are back online.",
        });
      }
      return { status: "offline" };
    }

    const ownership = await takeSessionOwnership(sessionId);
    if (!ownership) {
      if (recording && !items.has(sessionId)) {
        const info = await jobInfo(sessionId);
        setItem({
          ...itemFromRecording(recording, info.pendingJobs, {
            permanentJobs: info.permanentJobs,
            detail: info.detail,
          }),
          phase: "owned",
          owner: "other-tab",
          message: "In progress in another tab.",
        });
      } else {
        patchItem(sessionId, {
          phase: "owned",
          owner: "other-tab",
          message: "In progress in another tab.",
        });
      }
      return { status: "busy" };
    }

    try {
      const latest = await getRecording(sessionId).catch(() => undefined);
      const cleanupRetry = latest?.serverReady === true;
      const info = await jobInfo(sessionId);
      const pendingJobs = info.pendingJobs;
      const wasQuota =
        latest?.state === "quota-error" || (items.get(sessionId)?.quotaError ?? false);
      const base = latest
        ? itemFromRecording(latest, pendingJobs, {
            permanentJobs: info.permanentJobs,
            detail: info.detail,
          })
        : (items.get(sessionId) ?? {
            sessionId,
            title: "Recording",
            startedAt: 0,
            updatedAt: Date.now(),
            state: null,
            hasLocal: false,
            phase: "syncing" as const,
            progress: null,
            durationMs: 0,
            pendingJobs,
            permanentJobs: info.permanentJobs,
            problem: null,
            detail: info.detail,
            owner: "this-tab" as const,
            message: "",
            quotaError: false,
          });
      const startProgress: FinaliseProgress = { label: "Looking for the recording", fraction: 0 };
      setItem({
        ...base,
        phase: "syncing",
        owner: "this-tab",
        progress: startProgress,
        quotaError: false,
        message: "",
      });
      if (latest) {
        await updateRecording(sessionId, (current) => ({
          ...current,
          state: "uploading",
          lastError: null,
          progress: startProgress,
        })).catch(() => undefined);
      }
      notifyTabs({ type: "changed", sessionId });

      const onProgress = (progress: FinaliseProgress) => {
        patchItem(sessionId, { phase: "syncing", owner: "this-tab", progress });
        options.onProgress?.(progress);
        notifyTabs({
          type: "progress",
          sessionId,
          label: progress.label,
          fraction: progress.fraction,
        });
      };

      try {
        // Strict sync order: the server session must exist before finalise/TUS upload.
        const created = await ensureSessionCreated(sessionId);
        if (created.status !== "created") {
          const auth =
            created.auth === true ||
            /^sign in again/i.test((created.error ?? "").trim()) ||
            /^unauthorized$/i.test((created.error ?? "").trim());
          const offline = !auth && created.status === "waiting";
          const failure = auth
            ? "Sign in again to sync."
            : (created.error ?? "Waiting to create the session.");
          if (auth) notifyAuthExpired();
          const keepQuota = wasQuota && !auth;
          const message = auth
            ? "Sign in again to sync."
            : offline
              ? keepQuota
                ? QUOTA_MESSAGE
                : "Saved on this device. It will upload automatically when the connection returns."
              : keepQuota
                ? QUOTA_MESSAGE
                : failure;
          if (latest) {
            await updateRecording(sessionId, (current) => ({
              ...current,
              state: keepQuota ? "quota-error" : offline ? "stopped" : "failed",
              lastError: auth || keepQuota ? message : failure,
              progress: null,
            })).catch(() => undefined);
          }
          await syncOutbox();
          if (offline && !keepQuota) {
            failedSessions.delete(sessionId);
            patchItem(sessionId, {
              phase: "local",
              owner: null,
              progress: null,
              message,
              quotaError: false,
            });
          } else {
            failedSessions.add(sessionId);
            patchItem(sessionId, {
              phase: "failed",
              owner: null,
              progress: null,
              message,
              quotaError: keepQuota,
            });
          }
          notifyTabs({ type: "changed", sessionId });
          return { status: offline && !keepQuota ? "offline" : "failed", error: failure };
        }
        await finaliseRecording(sessionId, onProgress);
      } catch (error) {
        console.error("Saving the recording failed", error);
        const auth = isAuthFailure(error);
        const offline = !auth && isOfflineFailure(error);
        if (auth) notifyAuthExpired();
        const keepQuota = wasQuota && !auth;
        const message = auth
          ? "Sign in again to sync."
          : keepQuota
            ? QUOTA_MESSAGE
            : offline
              ? "Saved on this device. It will upload automatically when the connection returns."
              : "Saving failed. The recording is still kept in this browser; try again.";
        if (latest) {
          await updateRecording(sessionId, (current) => ({
            ...current,
            state: keepQuota ? "quota-error" : offline ? "stopped" : "failed",
            lastError: auth || keepQuota ? message : errorMessage(error),
            progress: null,
          })).catch(() => undefined);
        }
        await syncOutbox();
        if (offline && !keepQuota) {
          failedSessions.delete(sessionId);
          patchItem(sessionId, {
            phase: "local",
            owner: null,
            progress: null,
            message,
            quotaError: false,
          });
          scheduleRetry(sessionId);
        } else {
          failedSessions.add(sessionId);
          patchItem(sessionId, {
            phase: "failed",
            owner: null,
            progress: null,
            message,
            quotaError: keepQuota,
          });
        }
        notifyTabs({ type: "changed", sessionId });
        return { status: offline && !keepQuota ? "offline" : "failed", error: errorMessage(error) };
      }

      failedSessions.delete(sessionId);
      if (!cleanupRetry) {
        // A fresh successful finalise resets earlier save failures; cleanup retries keep
        // their own backoff counter across scans instead of rescheduling at 3s forever.
        failures.delete(sessionId);
        cancelRetry(sessionId);
      }
      await syncOutbox();
      const lingering = await getRecording(sessionId).catch(() => undefined);
      const left = await jobInfo(sessionId);
      if (left.pendingJobs > 0) {
        const current = items.get(sessionId);
        const permanent = left.permanentJobs > 0;
        setItem({
          ...(current ?? base),
          hasLocal: lingering !== undefined,
          state: lingering?.state ?? null,
          phase: "waiting-ai",
          owner: null,
          progress: null,
          pendingJobs: left.pendingJobs,
          permanentJobs: left.permanentJobs,
          problem: permanent ? "permanent" : null,
          detail: left.detail,
          message: permanent
            ? `${PROBLEM_TEXT.permanent}${left.detail ? ` ${left.detail}` : ""}`
            : lingering
              ? "Saved. The AI checks are waiting while local cleanup finishes."
              : "Saved. The AI checks are waiting.",
          quotaError: false,
        });
        if (lingering) scheduleRetry(sessionId);
        else cancelRetry(sessionId);
        if (isOnline()) {
          void ensureResumer(sessionId)
            .kick()
            .catch((error: unknown) => console.error("AI checks could not be resumed", error));
        }
      } else if (lingering) {
        patchItem(sessionId, {
          hasLocal: true,
          state: lingering.state,
          phase: "local",
          owner: null,
          progress: null,
          permanentJobs: 0,
          detail: null,
          problem: null,
          message: "Saved. Finishing local cleanup…",
          quotaError: false,
        });
        scheduleRetry(sessionId);
      } else {
        failures.delete(sessionId);
        cancelRetry(sessionId);
        removeItem(sessionId);
        stopResumerIfIdle(sessionId);
      }
      notifyTabs({ type: "changed", sessionId });
      return { status: "done" };
    } finally {
      await ownership.release().catch(() => undefined);
    }
  } catch (error) {
    console.error("Recovery failed unexpectedly", error);
    return { status: "failed", error: errorMessage(error) };
  } finally {
    running.delete(sessionId);
  }
}

/* ---------- AI queue resume ---------- */

function stopResumerIfIdle(sessionId: string) {
  const resumer = resumers.get(sessionId);
  if (!resumer) return;
  resumer.stop();
  resumers.delete(sessionId);
}

function aiMessage(next: AiResumeState): string {
  if (next.owner) return OWNER_MISMATCH_ERROR;
  if (next.auth) return PROBLEM_TEXT.auth;
  if (next.offline) return "Waiting for a connection. The AI checks will run when online.";
  if (next.problem === "permanent") {
    return `${PROBLEM_TEXT.permanent}${next.detail ? ` ${next.detail}` : ""}`;
  }
  if (next.problem) {
    return `${PROBLEM_TEXT[next.problem]}${next.detail ? ` ${next.detail}` : ""}`;
  }
  if (next.waiting) return "AI checks wait until the recording has finished saving.";
  if (next.busy) return "AI checks are running in another tab.";
  return "AI checks are running…";
}

function applyAiState(sessionId: string, next: AiResumeState) {
  const current = items.get(sessionId);
  if (next.left === 0) {
    stopResumerIfIdle(sessionId);
    if (!current) return;
    if (!current.hasLocal) {
      removeItem(sessionId);
      return;
    }
    patchItem(sessionId, {
      pendingJobs: 0,
      permanentJobs: 0,
      problem: null,
      detail: null,
      ...(current.phase === "waiting-ai"
        ? { phase: "local" as const, message: "Saved. Finishing local cleanup…" }
        : {}),
    });
    return;
  }
  const permanentJobs =
    next.permanent ?? (next.problem === "permanent" ? next.left : (current?.permanentJobs ?? 0));
  const detail = next.detail ?? (next.problem === "permanent" ? (current?.detail ?? null) : null);
  const message = aiMessage({ ...next, detail });
  if (!current) {
    setItem({
      sessionId,
      title: "Recording",
      startedAt: 0,
      updatedAt: Date.now(),
      state: null,
      hasLocal: false,
      phase: "waiting-ai",
      progress: null,
      durationMs: 0,
      pendingJobs: next.left,
      permanentJobs,
      problem: next.problem,
      detail,
      owner: null,
      message,
      quotaError: false,
    });
    return;
  }
  if (current.phase === "waiting-ai" || current.phase === "local" || current.phase === "failed") {
    patchItem(sessionId, {
      pendingJobs: next.left,
      permanentJobs,
      problem: next.problem,
      detail,
      ...(current.phase === "local" && current.hasLocal
        ? {}
        : { phase: "waiting-ai" as const, message }),
    });
  } else {
    patchItem(sessionId, {
      pendingJobs: next.left,
      permanentJobs,
      problem: next.problem,
      detail,
    });
  }
}

function ensureResumer(sessionId: string): AiJobResumer {
  const existing = resumers.get(sessionId);
  if (existing) return existing;
  const resumer = createAiJobResumer(sessionId, {
    onProgress: (left) => {
      const current = items.get(sessionId);
      if (current) patchItem(sessionId, { pendingJobs: left });
    },
    onState: (next) => applyAiState(sessionId, next),
    onFinished: async () => {
      const info = await jobInfo(sessionId);
      if (info.pendingJobs > 0) {
        applyAiState(sessionId, {
          left: info.pendingJobs,
          problem:
            info.permanentJobs > 0 ? "permanent" : info.owner ? "owner" : info.auth ? "auth" : null,
          detail: info.detail,
          busy: false,
          owner: info.owner,
          auth: info.auth,
          permanent: info.permanentJobs,
          retryable: 0,
          nextRetryAt: null,
        });
      } else {
        applyAiState(sessionId, { left: 0, problem: null, busy: false, nextRetryAt: null });
        stopResumerIfIdle(sessionId);
      }
      notifyTabs({ type: "changed", sessionId });
    },
  });
  resumers.set(sessionId, resumer);
  return resumer;
}

/* ---------- scanning and lifecycle ---------- */

export async function scanPending(reason: ScanReason = "visible"): Promise<void> {
  const online = isOnline();
  publish({ online });
  if (reason === "online" || reason === "start") {
    failures.clear();
    failedSessions.clear();
  }
  if (reason === "start") {
    await resumeAuthPausedOutbox().catch((error: unknown) =>
      console.error("Auth-paused changes could not be resumed", error),
    );
  }

  await syncOutbox();

  let recordings: LocalRecording[] = [];
  let storageError: string | null = null;
  try {
    recordings = await listRecordings();
  } catch (error) {
    console.error("Local recordings could not be listed", error);
    storageError = errorMessage(error);
  }
  let jobSessions: string[] = [];
  try {
    jobSessions = await listJobSessions();
  } catch (error) {
    console.error("Waiting AI checks could not be listed", error);
    storageError = storageError ?? errorMessage(error);
  }
  if (state.storageError !== storageError) publish({ storageError });

  const recordingIds = new Set<string>();
  const liveOwned = new Set<string>();

  for (const recording of recordings) {
    const { sessionId } = recording;
    recordingIds.add(sessionId);
    if (running.has(sessionId)) continue;
    const info = await jobInfo(sessionId);
    const pendingJobs = info.pendingJobs;

    if (recording.state === "quota-error") {
      liveOwned.add(sessionId);
      cancelRetry(sessionId);
      stopResumerIfIdle(sessionId);
      setItem({
        ...itemFromRecording(recording, pendingJobs, {
          permanentJobs: info.permanentJobs,
          detail: info.detail,
        }),
        phase: "failed",
        owner: null,
        progress: null,
        quotaError: true,
        message: QUOTA_MESSAGE,
      });
      continue;
    }

    const owner = await recordingOwnership(recording);
    if (owner) {
      liveOwned.add(sessionId);
      cancelRetry(sessionId);
      stopResumerIfIdle(sessionId);
      if (owner === "this-tab") {
        // This tab's own controller shows its state on the recorder page.
        if (items.delete(sessionId)) publish();
        continue;
      }
      setItem({
        ...itemFromRecording(recording, pendingJobs, {
          permanentJobs: info.permanentJobs,
          detail: info.detail,
        }),
        phase: "owned",
        owner: "other-tab",
        progress: null,
        message: "Recording or saving in another tab.",
      });
      continue;
    }

    const current = items.get(sessionId);
    if (failedSessions.has(sessionId) && reason !== "online" && reason !== "start") {
      if (current) {
        if (current.pendingJobs !== pendingJobs) patchItem(sessionId, { pendingJobs });
      } else {
        setItem({
          ...itemFromRecording(recording, pendingJobs, {
            permanentJobs: info.permanentJobs,
            detail: info.detail,
          }),
          phase: "failed",
          message: "Saving failed. The recording is still kept in this browser; try again.",
        });
      }
      continue;
    }
    if (retryTimers.has(sessionId) && reason !== "online" && reason !== "start") continue;

    const base = itemFromRecording(recording, pendingJobs, {
      permanentJobs: info.permanentJobs,
      detail: info.detail,
    });
    const item: RecoveryItem = {
      ...base,
      phase: "local",
      message: online
        ? "Saved on this device. Saving starts automatically."
        : "Saved on this device. It will upload when you are back online.",
    };
    setItem(item);
    if (online) {
      cancelRetry(sessionId);
      void runRecovery(sessionId).catch((error: unknown) =>
        console.error("Recovery could not start", error),
      );
    }
  }

  // Remove items that are neither local nor have jobs anymore.
  const jobSet = new Set(jobSessions);
  for (const sessionId of [...items.keys()]) {
    if (running.has(sessionId) || recordingIds.has(sessionId)) continue;
    if (!jobSet.has(sessionId)) {
      removeItem(sessionId);
      stopResumerIfIdle(sessionId);
    }
  }
  for (const sessionId of [...resumers.keys()]) {
    if (!jobSet.has(sessionId)) stopResumerIfIdle(sessionId);
  }

  for (const sessionId of jobSessions) {
    if (recordingIds.has(sessionId)) continue; // Handled above or by the live recorder.
    const info = await jobInfo(sessionId);
    const pendingJobs = info.pendingJobs;
    if (pendingJobs === 0) {
      removeItem(sessionId);
      stopResumerIfIdle(sessionId);
      continue;
    }
    if (liveOwned.has(sessionId)) continue;
    const current = items.get(sessionId);
    const permanent = info.permanentJobs > 0;
    if (!current) {
      setItem({
        sessionId,
        title: "Recording",
        startedAt: 0,
        updatedAt: Date.now(),
        state: null,
        hasLocal: false,
        phase: "waiting-ai",
        progress: null,
        durationMs: 0,
        pendingJobs,
        permanentJobs: info.permanentJobs,
        problem: permanent ? "permanent" : info.owner ? "owner" : info.auth ? "auth" : null,
        detail: info.detail,
        owner: null,
        message: permanent
          ? `${PROBLEM_TEXT.permanent}${info.detail ? ` ${info.detail}` : ""}`
          : info.owner
            ? OWNER_MISMATCH_ERROR
            : info.auth
              ? PROBLEM_TEXT.auth
              : online
                ? "Saved. The AI checks are waiting."
                : "Waiting for AI checks. They will run when you are back online.",
        quotaError: false,
      });
    } else if (
      current.pendingJobs !== pendingJobs ||
      current.permanentJobs !== info.permanentJobs ||
      current.detail !== info.detail
    ) {
      patchItem(sessionId, {
        pendingJobs,
        permanentJobs: info.permanentJobs,
        detail: info.detail,
      });
    }
    if (online && !resumers.has(sessionId)) {
      void ensureResumer(sessionId)
        .kick()
        .catch((error: unknown) => console.error("AI checks could not be resumed", error));
    }
  }
  if (online) {
    for (const item of items.values()) {
      if (!waitingNeedsRecheck(item)) continue;
      void ensureResumer(item.sessionId)
        .kick()
        .catch((error: unknown) => console.error("AI checks could not be resumed", error));
    }
  }
}

function waitingNeedsRecheck(item: RecoveryItem): boolean {
  if (item.phase !== "waiting-ai" || item.permanentJobs > 0) return false;
  if (item.problem === "auth" || item.problem === "owner") return false;
  if (item.message === PROBLEM_TEXT.auth || item.message === OWNER_MISMATCH_ERROR) return false;
  const resumer = resumers.get(item.sessionId);
  return !resumer || !resumer.hasPendingWork();
}

/** Whether the coordinator's periodic check should rescan (outbox, locks, storage error or stuck AI). */
export function recoveryNeedsRecheck(): boolean {
  if (state.storageError !== null) return true;
  if (state.outbox.some(outboxItemNeedsSync)) return true;
  if (state.items.some((item) => item.phase === "owned" && item.owner === "other-tab")) return true;
  for (const item of items.values()) {
    if (waitingNeedsRecheck(item)) return true;
  }
  return false;
}

/** Manual retry for a local recording shown in the banner, sessions list or recorder. */
export async function retryRecording(sessionId: string): Promise<RecoveryOutcome> {
  cancelRetry(sessionId);
  failedSessions.delete(sessionId);
  failures.delete(sessionId);
  await markOutboxDue(sessionId).catch(() => undefined);
  const outcome = await runRecovery(sessionId, { manual: true });
  if (outcome.status !== "busy") notifyTabs({ type: "changed", sessionId });
  return outcome;
}

/** Manual retry for waiting AI checks: resets permanent markers and reuses the same keys. */
export async function retryAiJobs(sessionId: string): Promise<void> {
  if (!isOnline()) {
    patchItem(sessionId, {
      message: "Waiting for a connection. The AI checks will run when online.",
    });
    return;
  }
  const info = await jobInfo(sessionId);
  if (info.owner) {
    patchItem(sessionId, { message: OWNER_MISMATCH_ERROR, problem: "owner" });
    return;
  }
  await resetAiJobsForRetry(sessionId).catch((error: unknown) =>
    console.error("AI checks could not be reset", error),
  );
  const created = await ensureSessionCreated(sessionId, { force: true }).catch(
    (error: unknown) => ({
      status: "failed" as const,
      error: errorMessage(error),
    }),
  );
  if (created.status !== "created") {
    patchItem(sessionId, {
      message: created.error ?? "The session is not ready for the AI checks yet.",
    });
    await syncOutbox();
    return;
  }
  patchItem(sessionId, { permanentJobs: 0, detail: null, problem: null });
  await ensureResumer(sessionId)
    .kick()
    .catch((error: unknown) => console.error("AI checks could not be retried", error));
}

/** Discards permanently failed AI checks so they no longer block summarising. */
export async function discardFailedAiChecks(sessionId: string): Promise<void> {
  await discardFailedAiJobs(sessionId);
  const info = await jobInfo(sessionId);
  const current = items.get(sessionId);
  if (info.pendingJobs === 0 && !(current?.hasLocal ?? false)) {
    removeItem(sessionId);
    stopResumerIfIdle(sessionId);
  } else if (current) {
    patchItem(sessionId, {
      pendingJobs: info.pendingJobs,
      permanentJobs: info.permanentJobs,
      detail: info.detail,
      problem: info.permanentJobs > 0 ? "permanent" : null,
    });
  }
  notifyTabs({ type: "changed", sessionId });
}

/** Manual ownership/status check for recordings shown as "In progress elsewhere". */
export async function checkAgain(): Promise<void> {
  failures.clear();
  failedSessions.clear();
  await scanPending("manual");
}

/** Triggered after enqueuing a change (app open, online, visibility and timers also flush). */
export async function requestOutboxFlush(): Promise<void> {
  publish({ online: isOnline() });
  await syncOutbox();
}

/**
 * Manual "Sync now" and Background Sync wake-up: reuse the coordinator's single
 * leader/locking paths, retrying due queued changes, local recordings and waiting AI.
 */
export async function syncNow(): Promise<void> {
  publish({ online: isOnline() });
  if (!isOnline()) return;
  failures.clear();
  failedSessions.clear();
  await resumeAuthPausedOutbox().catch((error: unknown) =>
    console.error("Auth-paused changes could not be resumed", error),
  );
  try {
    const queued = await listOutbox();
    const sessionIds = new Set(queued.map((item) => item.sessionId));
    for (const sessionId of sessionIds) await markOutboxDue(sessionId);
  } catch (error) {
    console.error("Queued changes could not be marked due", error);
  }
  await scanPending("online").catch((error: unknown) =>
    console.error("Pending work could not be synced", error),
  );
}

/** Manual retry of one queued change from the recovery band. Same idempotency key. */
export async function retryOutboxItem(seq: number): Promise<void> {
  await markOutboxForRetry(seq);
  await requestOutboxFlush();
  await scanPending("message").catch((error: unknown) =>
    console.error("Queued change could not be retried", error),
  );
  notifyTabs({ type: "changed" });
}

/** Manual discard of one queued change; discarding session creation drops its local recording. */
export async function discardOutboxItem(seq: number): Promise<void> {
  const item = await discardOutboxEntry(seq);
  if (!item) return;
  await requestOutboxFlush();
  await scanPending("message");
}

/** Manual fallback used by the Finish saving button on /sessions. */
export async function recoverSession(
  sessionId: string,
  options: RecoveryOptions = {},
): Promise<RecoveryOutcome> {
  const outcome = await runRecovery(sessionId, { ...options, manual: true });
  if (outcome.status === "done") {
    notifyTabs({ type: "changed", sessionId });
  }
  return outcome;
}

function start() {
  if (started) return;
  started = true;
  publish({ started: true, online: isOnline() });
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      publish({ online: true });
      failures.clear();
      failedSessions.clear();
      void scanPending("online").catch((error: unknown) =>
        console.error("Pending work could not be checked", error),
      );
    });
    // Keep truly active queued changes moving, and recheck locks held elsewhere.
    setInterval(() => {
      if (!isOnline()) return;
      if (recoveryNeedsRecheck()) {
        void scanPending("visible").catch((error: unknown) =>
          console.error("Pending work could not be checked", error),
        );
      }
    }, 30_000);
    window.addEventListener("offline", () => {
      publish({ online: false });
    });
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void scanPending("visible").catch((error: unknown) =>
          console.error("Pending work could not be checked", error),
        );
      }
    });
  }
  subscribeTabs((message) => {
    if (message.type === "progress") {
      const current = items.get(message.sessionId);
      if (current?.phase === "syncing") {
        patchItem(message.sessionId, {
          progress: { label: message.label, fraction: message.fraction },
        });
      }
      return;
    }
    if (message.type === "changed") {
      if (messageScanTimer !== undefined) return;
      messageScanTimer = setTimeout(() => {
        messageScanTimer = undefined;
        void scanPending("message").catch((error: unknown) =>
          console.error("Pending work could not be checked", error),
        );
      }, 100);
    }
  });
  void scanPending("start").catch((error: unknown) =>
    console.error("Pending work could not be checked", error),
  );
}

/** Mounts the app-wide coordinator; safe to call from several components. */
export function startRecoveryCoordinator(): void {
  start();
}
