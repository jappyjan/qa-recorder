import type { AiProblem } from "../ai.functions";
import { readCachedViewer } from "../viewer-cache";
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
  problem: AiProblem | null;
  owner: "this-tab" | "other-tab" | null;
  message: string;
  quotaError: boolean;
}

export interface RecoveryState {
  online: boolean;
  started: boolean;
  items: RecoveryItem[];
  outbox: OutboxItem[];
}

export function recoveryTitle(item: RecoveryItem): string {
  if (item.phase === "waiting-ai") {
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
  let due: number | null = null;
  for (const item of outbox) {
    if (item.state !== "pending" || item.errorKind === "auth") continue;
    const time = Number.isFinite(item.nextAttemptAt) ? item.nextAttemptAt : null;
    if (time === null) continue;
    due = due === null ? time : Math.min(due, time);
  }
  if (due === null) return;
  const delay = Math.max(1000, Math.min(60_000, due - Date.now()));
  outboxTimer = setTimeout(() => {
    outboxTimer = undefined;
    if (!isOnline()) return;
    void scanPending("visible");
  }, delay);
}

async function syncOutbox(): Promise<OutboxItem[]> {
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

function itemFromRecording(recording: LocalRecording, pendingJobs: number): RecoveryItem {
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
    problem: null,
    owner: null,
    message: "",
    quotaError: recording.state === "quota-error",
  };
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
      void runRecovery(sessionId);
    }, delay),
  );
}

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
      setItem({
        ...itemFromRecording(recording, await countJobs(sessionId).catch(() => 0)),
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
          setItem({
            ...itemFromRecording(recording, await countJobs(sessionId).catch(() => 0)),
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
        setItem({
          ...itemFromRecording(recording, await countJobs(sessionId).catch(() => 0)),
          phase: "local",
          message: "Saved on this device. It will upload when you are back online.",
        });
      }
      return { status: "offline" };
    }

    const ownership = await takeSessionOwnership(sessionId);
    if (!ownership) {
      if (recording && !items.has(sessionId)) {
        setItem({
          ...itemFromRecording(recording, await countJobs(sessionId).catch(() => 0)),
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
      const pendingJobs = await countJobs(sessionId).catch(() => 0);
      const base = latest
        ? itemFromRecording(latest, pendingJobs)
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
            problem: null,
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
          const offline = created.status === "waiting";
          const failure = created.error ?? "Waiting to create the session.";
          const message = offline
            ? "Saved on this device. It will upload automatically when the connection returns."
            : failure;
          if (latest) {
            await updateRecording(sessionId, (current) => ({
              ...current,
              state: offline ? "stopped" : "failed",
              lastError: failure,
              progress: null,
            })).catch(() => undefined);
          }
          await syncOutbox();
          if (offline) {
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
              quotaError: false,
            });
          }
          notifyTabs({ type: "changed", sessionId });
          return { status: offline ? "offline" : "failed", error: failure };
        }
        await finaliseRecording(sessionId, onProgress);
      } catch (error) {
        console.error("Saving the recording failed", error);
        const offline = isOfflineFailure(error);
        const message = offline
          ? "Saved on this device. It will upload automatically when the connection returns."
          : "Saving failed. The recording is still kept in this browser; try again.";
        if (latest) {
          await updateRecording(sessionId, (current) => ({
            ...current,
            state: offline ? "stopped" : "failed",
            lastError: errorMessage(error),
            progress: null,
          })).catch(() => undefined);
        }
        await syncOutbox();
        if (offline) {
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
            quotaError: false,
          });
        }
        notifyTabs({ type: "changed", sessionId });
        return { status: offline ? "offline" : "failed", error: errorMessage(error) };
      }

      failedSessions.delete(sessionId);
      failures.delete(sessionId);
      cancelRetry(sessionId);
      await syncOutbox();
      const lingering = await getRecording(sessionId).catch(() => undefined);
      const leftJobs = await countJobs(sessionId).catch(() => 0);
      if (leftJobs > 0) {
        const current = items.get(sessionId);
        setItem({
          ...(current ?? base),
          hasLocal: lingering !== undefined,
          state: lingering?.state ?? null,
          phase: "waiting-ai",
          owner: null,
          progress: null,
          pendingJobs: leftJobs,
          message: "Saved. The AI checks are waiting.",
          quotaError: false,
        });
        if (isOnline()) void ensureResumer(sessionId).kick();
      } else if (lingering) {
        patchItem(sessionId, {
          hasLocal: true,
          state: lingering.state,
          phase: "local",
          owner: null,
          progress: null,
          message: "Saved. Finishing local cleanup…",
          quotaError: false,
        });
        scheduleRetry(sessionId);
      } else {
        removeItem(sessionId);
        stopResumerIfIdle(sessionId);
      }
      notifyTabs({ type: "changed", sessionId });
      return { status: "done" };
    } finally {
      await ownership.release().catch(() => undefined);
    }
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

function applyAiState(sessionId: string, next: AiResumeState) {
  const current = items.get(sessionId);
  if (next.left === 0) {
    if (!current) return;
    if (!current.hasLocal) {
      removeItem(sessionId);
      return;
    }
    patchItem(sessionId, {
      pendingJobs: 0,
      problem: null,
      ...(current.phase === "waiting-ai"
        ? { phase: "local" as const, message: "Saved. Finishing local cleanup…" }
        : {}),
    });
    return;
  }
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
      problem: next.problem,
      owner: null,
      message: next.waiting
        ? "AI checks wait until the recording has finished saving."
        : next.busy
          ? "AI checks are running in another tab."
          : next.problem
            ? "Waiting for the AI checks to finish; they retry on their own."
            : "AI checks are waiting.",
      quotaError: false,
    });
    return;
  }
  if (current.phase === "waiting-ai" || current.phase === "local" || current.phase === "failed") {
    patchItem(sessionId, {
      pendingJobs: next.left,
      problem: next.problem,
      ...(current.phase === "local" && current.hasLocal
        ? {}
        : {
            phase: "waiting-ai" as const,
            message: next.waiting
              ? "AI checks wait until the recording has finished saving."
              : next.busy
                ? "AI checks are running in another tab."
                : next.problem
                  ? "Waiting for the AI checks to finish; they retry on their own."
                  : "AI checks are running…",
          }),
    });
  } else {
    patchItem(sessionId, { pendingJobs: next.left, problem: next.problem });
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
      applyAiState(sessionId, { left: 0, problem: null, busy: false, nextRetryAt: null });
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
  try {
    recordings = await listRecordings();
  } catch (error) {
    console.error("Local recordings could not be listed", error);
  }
  let jobSessions: string[] = [];
  try {
    jobSessions = await listJobSessions();
  } catch (error) {
    console.error("Waiting AI checks could not be listed", error);
  }

  const recordingIds = new Set<string>();
  const liveOwned = new Set<string>();

  for (const recording of recordings) {
    const { sessionId } = recording;
    recordingIds.add(sessionId);
    if (running.has(sessionId)) continue;
    const pendingJobs = await countJobs(sessionId).catch(() => 0);

    if (recording.state === "quota-error") {
      liveOwned.add(sessionId);
      cancelRetry(sessionId);
      stopResumerIfIdle(sessionId);
      setItem({
        ...itemFromRecording(recording, pendingJobs),
        phase: "failed",
        owner: null,
        progress: null,
        quotaError: true,
        message:
          "This browser ran out of space, so the recording stopped safely. Free up space, then try again.",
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
        ...itemFromRecording(recording, pendingJobs),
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
          ...itemFromRecording(recording, pendingJobs),
          phase: "failed",
          message: "Saving failed. The recording is still kept in this browser; try again.",
        });
      }
      continue;
    }
    if (retryTimers.has(sessionId) && reason !== "online" && reason !== "start") continue;

    const base = itemFromRecording(recording, pendingJobs);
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
      void runRecovery(sessionId);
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
    const pendingJobs = await countJobs(sessionId).catch(() => 0);
    if (pendingJobs === 0) {
      removeItem(sessionId);
      stopResumerIfIdle(sessionId);
      continue;
    }
    if (liveOwned.has(sessionId)) continue;
    const current = items.get(sessionId);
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
        problem: null,
        owner: null,
        message: online
          ? "Saved. The AI checks are waiting."
          : "Waiting for AI checks. They will run when you are back online.",
        quotaError: false,
      });
    } else if (current.pendingJobs !== pendingJobs) {
      patchItem(sessionId, { pendingJobs });
    }
    if (online && !resumers.has(sessionId)) void ensureResumer(sessionId).kick();
  }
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

/** Manual retry for waiting AI checks. */
export async function retryAiJobs(sessionId: string): Promise<void> {
  if (!isOnline()) {
    patchItem(sessionId, {
      message: "Waiting for a connection. The AI checks will run when online.",
    });
    return;
  }
  const created = await ensureSessionCreated(sessionId, { force: true });
  if (created.status !== "created") {
    patchItem(sessionId, {
      message: created.error ?? "The session is not ready for the AI checks yet.",
    });
    await syncOutbox();
    return;
  }
  await ensureResumer(sessionId).kick();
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
  await scanPending("online");
}

/** Manual retry of one queued change from the recovery band. Same idempotency key. */
export async function retryOutboxItem(seq: number): Promise<void> {
  await markOutboxForRetry(seq);
  await requestOutboxFlush();
  await scanPending("message");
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
      void scanPending("online");
    });
    // Keep queued changes moving even when nothing else wakes the coordinator.
    setInterval(() => {
      if (isOnline() && state.outbox.some((item) => item.state === "pending")) {
        void scanPending("visible");
      }
    }, 30_000);
    window.addEventListener("offline", () => {
      publish({ online: false });
    });
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void scanPending("visible");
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
        void scanPending("message");
      }, 100);
    }
  });
  void scanPending("start");
}

/** Mounts the app-wide coordinator; safe to call from several components. */
export function startRecoveryCoordinator(): void {
  start();
}
