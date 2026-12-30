/** Recording pieces, unfinished AI checks and leases, kept in this browser until safely stored. */
import type { SessionClockData } from "../log-clock";
import { readCachedViewer } from "../viewer-cache";
import type { HistoryFrame } from "./frame-history";
import { newId } from "./id";

export interface TrackInfo {
  id: string;
  kind: "video" | "audio";
  label: string;
}

export interface LocalRecordingDetails {
  title: string;
  brief: string;
  language: string;
  surface: string | null;
  spokenQuestions: boolean;
}

export type LocalRecordingState =
  "recording" | "paused" | "stopping" | "uploading" | "stopped" | "failed" | "quota-error";

export interface LocalRecording {
  sessionId: string;
  title: string;
  startedAt: number;
  /** Wall-clock start, stop and pause intervals for aligning logs to the recording. */
  clock?: SessionClockData;
  /** Monotonic version of `clock`, rejected by the server if stale. */
  clockRevision?: number;
  tracks: TrackInfo[];
  details: LocalRecordingDetails;
  state: LocalRecordingState;
  durationMs: number;
  updatedAt: number;
  /** Tab that currently owns recording or recovery of this session. */
  activeTabId: string | null;
  /** Last lease heartbeat from the owning tab. */
  heartbeatAt: number | null;
  /** Highest piece sequence saved per track. */
  lastSeq: Record<string, number>;
  lastError: string | null;
  progress: { label: string; fraction: number } | null;
  backupFailures: number;
  /**
   * Whether the server knows this session yet. Omitted/true for recordings made
   * before offline start existed; false until the `session.create` outbox item syncs.
   */
  sessionCreated?: boolean;
  /** Whether the server has the finished recording (markSessionReady succeeded). */
  serverReady?: boolean;
  /** Viewer who started the recording; only the same account may sync it locally. */
  ownerId?: string | null;
}

export type OutboxKind = "session.create" | "marker.add" | "question.answer";
export type OutboxItemState = "pending" | "failed";
export type OutboxErrorKind = "retryable" | "permanent" | "auth" | "blocked" | "owner";

export interface OutboxItem {
  seq?: number;
  sessionId: string;
  kind: OutboxKind;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: OutboxItemState;
  lastError: string | null;
  errorKind: OutboxErrorKind | null;
  /** Viewer who queued the change; only the same account may replay it. */
  ownerId?: string | null;
}

export interface OutboxInput {
  sessionId: string;
  kind: OutboxKind;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}

interface Piece {
  sessionId: string;
  track: string;
  seq: number;
  data: Blob;
}

export type AiProblemName = "key" | "balance" | "busy" | "failed" | "permanent" | "auth" | "owner";

interface AiJobMeta {
  id?: number;
  /** Client-generated idempotency key; Phase 2 will also send it to the server. */
  jobId?: string;
  seq?: number;
  attempts?: number;
  lastProblem?: AiProblemName | undefined;
  /** Specific user-facing detail for a permanent or blocked failure. */
  lastError?: string | null;
  /** Permanent failures stop automatic retries until manually retried or discarded. */
  permanent?: boolean;
  /** Viewer who queued the check; legacy jobs without it rely on server ownership. */
  ownerId?: string | null;
  updatedAt?: number;
}

export type AiJob = AiJobMeta &
  (
    | {
        sessionId: string;
        kind: "picture";
        atMs: number;
        full: Blob;
        crop: Blob | null;
        cropRegion: string | null;
        /** Earlier frames of the screen, oldest first, for motion context. */
        history?: HistoryFrame[];
      }
    | {
        sessionId: string;
        kind: "speech";
        startMs: number;
        endMs: number;
        audio: Blob;
        full: Blob | null;
        /** Earlier frames of the screen, oldest first, for motion context. */
        history?: HistoryFrame[];
        transcribed: boolean;
        /** Transcript text kept so a retried job does not need to transcribe again. */
        text?: string;
        /** Open question this clip may answer by voice. */
        answerQuestionId?: string;
        /** Recent voice-answered question this clip may correct. */
        reviseQuestionId?: string;
      }
  );

export interface LockLease {
  key: string;
  tabId: string;
  heartbeatAt: number;
}

interface MetaRow {
  key: string;
  value: number | string;
}

export const LEASE_TTL_MS = 15_000;
export const LEASE_HEARTBEAT_MS = 5_000;

const DATABASE_VERSION = 3;

let opened: Promise<IDBDatabase> | undefined;

export function normalizeRecording(
  input: Partial<LocalRecording> & {
    sessionId: string;
    title: string;
    startedAt: number;
    tracks: TrackInfo[];
  },
): LocalRecording {
  const title = input.title;
  return {
    sessionId: input.sessionId,
    title,
    startedAt: input.startedAt,
    ...(input.clock ? { clock: input.clock } : {}),
    ...(typeof input.clockRevision === "number" ? { clockRevision: input.clockRevision } : {}),
    tracks: input.tracks ?? [],
    details: input.details ?? {
      title,
      brief: "",
      language: "en",
      surface: null,
      spokenQuestions: false,
    },
    state: input.state ?? "stopped",
    durationMs: input.durationMs ?? 0,
    updatedAt: input.updatedAt ?? input.startedAt,
    activeTabId: input.activeTabId ?? null,
    heartbeatAt: input.heartbeatAt ?? null,
    lastSeq: input.lastSeq ?? {},
    lastError: input.lastError ?? null,
    progress: input.progress ?? null,
    backupFailures: input.backupFailures ?? 0,
    sessionCreated: input.sessionCreated ?? true,
    serverReady: input.serverReady ?? false,
    ownerId: input.ownerId ?? null,
  };
}

export const STORAGE_BLOCKED_MESSAGE =
  "Another Snag tab is using an older version of browser storage. Close other Snag tabs and try again.";

function open(): Promise<IDBDatabase> {
  if (opened) return opened;
  let blocked = false;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("snag", DATABASE_VERSION);
    request.onblocked = () => {
      blocked = true;
      if (opened === promise) opened = undefined;
      reject(Object.assign(new Error(STORAGE_BLOCKED_MESSAGE), { name: "DatabaseBlockedError" }));
    };
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const tx = request.transaction;
      if (!tx) return;
      const oldVersion = event.oldVersion;

      if (!db.objectStoreNames.contains("recordings")) {
        db.createObjectStore("recordings", { keyPath: "sessionId" });
      }
      if (!db.objectStoreNames.contains("pieces")) {
        db.createObjectStore("pieces", { keyPath: ["sessionId", "track", "seq"] });
      }
      let jobs: IDBObjectStore;
      if (!db.objectStoreNames.contains("jobs")) {
        jobs = db.createObjectStore("jobs", { keyPath: "id", autoIncrement: true });
      } else {
        jobs = tx.objectStore("jobs");
      }
      if (!jobs.indexNames.contains("sessionId")) jobs.createIndex("sessionId", "sessionId");
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("leases")) {
        db.createObjectStore("leases", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("outbox")) {
        const outbox = db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
        outbox.createIndex("idempotencyKey", "idempotencyKey", { unique: true });
        outbox.createIndex("sessionId", "sessionId");
      }

      if (oldVersion > 0 && oldVersion < 2) {
        const recordings = tx.objectStore("recordings");
        const recordingCursor = recordings.openCursor();
        recordingCursor.onsuccess = () => {
          const cursor = recordingCursor.result;
          if (!cursor) return;
          const value = cursor.value as Partial<LocalRecording> & {
            sessionId: string;
            title: string;
            startedAt: number;
            tracks: TrackInfo[];
          };
          cursor.update(normalizeRecording(value));
          cursor.continue();
        };

        const meta = tx.objectStore("meta");
        let seq = 0;
        const jobCursor = jobs.openCursor();
        jobCursor.onsuccess = () => {
          const cursor = jobCursor.result;
          if (!cursor) {
            meta.put({ key: "jobSeq", value: seq } satisfies MetaRow);
            return;
          }
          const value = cursor.value as AiJob;
          cursor.update({
            ...value,
            jobId: value.jobId ?? newId(),
            seq: value.seq ?? ++seq,
            attempts: value.attempts ?? 0,
            updatedAt: value.updatedAt ?? Date.now(),
          });
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      // Let another tab's upgrade proceed instead of blocking it forever.
      database.onversionchange = () => {
        database.close();
        if (opened === promise) opened = undefined;
      };
      resolve(database);
    };
    request.onerror = () => {
      if (opened === promise) opened = undefined;
      if (!blocked) reject(request.error ?? new Error("Browser storage is unavailable"));
    };
  });
  promise.catch(() => {
    if (opened === promise) opened = undefined;
  });
  opened = promise;
  return promise;
}

/** Closes the cached connection (used by tests). */
export async function closeLocalStore(): Promise<void> {
  const pending = opened;
  opened = undefined;
  if (!pending) return;
  try {
    (await pending).close();
  } catch {
    // Storage was unavailable; nothing to close.
  }
}

async function run<T>(
  store: "recordings" | "pieces" | "jobs" | "meta" | "leases" | "outbox",
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = action(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

const pieceRange = (sessionId: string, track?: string) =>
  track === undefined
    ? IDBKeyRange.bound([sessionId], [sessionId, []])
    : IDBKeyRange.bound([sessionId, track], [sessionId, track, []]);

export const saveRecording = (
  recording:
    | LocalRecording
    | (Pick<LocalRecording, "sessionId" | "title" | "startedAt" | "tracks"> &
        Partial<LocalRecording>),
) => run("recordings", "readwrite", (store) => store.put(normalizeRecording(recording)));

export const getRecording = async (sessionId: string): Promise<LocalRecording | undefined> => {
  const value = await run<LocalRecording | undefined>("recordings", "readonly", (store) =>
    store.get(sessionId),
  );
  return value ? normalizeRecording(value) : undefined;
};

export const listRecordings = async (): Promise<LocalRecording[]> => {
  const values = await run<LocalRecording[]>("recordings", "readonly", (store) => store.getAll());
  return values.map(normalizeRecording);
};

export async function updateRecording(
  sessionId: string,
  update: (current: LocalRecording) => LocalRecording,
): Promise<LocalRecording | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("recordings", "readwrite");
    const store = transaction.objectStore("recordings");
    let result: LocalRecording | undefined;
    const request = store.get(sessionId);
    request.onsuccess = () => {
      const raw = request.result as Partial<LocalRecording> | undefined;
      if (!raw) return;
      const current = normalizeRecording(raw as Parameters<typeof normalizeRecording>[0]);
      result = { ...update(current), updatedAt: Date.now() };
      store.put(result);
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

/**
 * Updates the persisted clock of an existing local recording in ONE readwrite
 * transaction, so concurrent pause/resume/stop updates cannot clobber a newer
 * snapshot with an older read.
 */
export async function updateRecordingClock(
  sessionId: string,
  clock: SessionClockData,
  revision?: number,
): Promise<void> {
  await updateRecording(sessionId, (current) => ({
    ...current,
    clock,
    ...(revision !== undefined ? { clockRevision: revision } : {}),
  }));
}

export const savePiece = (piece: Piece) => run("pieces", "readwrite", (store) => store.put(piece));

export async function readPieces(sessionId: string, track: string): Promise<Blob[]> {
  const pieces: Piece[] = await run("pieces", "readonly", (store) =>
    store.getAll(pieceRange(sessionId, track)),
  );
  return pieces.map((piece) => piece.data);
}

export async function clearRecording(sessionId: string): Promise<void> {
  await run("pieces", "readwrite", (store) => store.delete(pieceRange(sessionId)));
  await run("recordings", "readwrite", (store) => store.delete(sessionId));
}

/* ---------- recording ownership lease ---------- */

export function isRecordingLeaseLive(
  recording: Pick<LocalRecording, "activeTabId" | "heartbeatAt">,
  now = Date.now(),
): boolean {
  return (
    recording.activeTabId !== null &&
    recording.heartbeatAt !== null &&
    now - recording.heartbeatAt < LEASE_TTL_MS
  );
}

/** Takes the lease unconditionally (the caller already holds the session lock). */
export async function takeRecordingLease(sessionId: string, tabId: string): Promise<void> {
  await updateRecording(sessionId, (current) => ({
    ...current,
    activeTabId: tabId,
    heartbeatAt: Date.now(),
  }));
}

export async function refreshRecordingLease(sessionId: string, tabId: string): Promise<boolean> {
  let owned = false;
  await updateRecording(sessionId, (current) => {
    if (current.activeTabId !== tabId) return current;
    owned = true;
    return { ...current, heartbeatAt: Date.now() };
  });
  return owned;
}

export async function releaseRecordingLease(sessionId: string, tabId: string): Promise<void> {
  await updateRecording(sessionId, (current) =>
    current.activeTabId === tabId ? { ...current, activeTabId: null, heartbeatAt: null } : current,
  );
}

/* ---------- generic lock leases (fallback when Web Locks is unavailable) ---------- */

export async function claimLockLease(key: string, tabId: string): Promise<boolean> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("leases", "readwrite");
    const store = transaction.objectStore("leases");
    let claimed = false;
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result as LockLease | undefined;
      const live = current !== undefined && Date.now() - current.heartbeatAt < LEASE_TTL_MS;
      if (live) return;
      claimed = true;
      store.put({ key, tabId, heartbeatAt: Date.now() } satisfies LockLease);
    };
    transaction.oncomplete = () => resolve(claimed);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export async function refreshLockLease(key: string, tabId: string): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("leases", "readwrite");
    const store = transaction.objectStore("leases");
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result as LockLease | undefined;
      if (current?.tabId === tabId) store.put({ ...current, heartbeatAt: Date.now() });
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export async function releaseLockLease(key: string, tabId: string): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("leases", "readwrite");
    const store = transaction.objectStore("leases");
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result as LockLease | undefined;
      if (current?.tabId === tabId) store.delete(key);
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export async function getLockLease(key: string): Promise<LockLease | undefined> {
  return run<LockLease | undefined>("leases", "readonly", (store) => store.get(key));
}

/* ---------- AI jobs ---------- */

/** Stores a job, filling in its idempotency key and sequence the first time. */
export async function saveJob(job: AiJob): Promise<AiJob> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(["jobs", "meta"], "readwrite");
    const jobs = transaction.objectStore("jobs");
    const meta = transaction.objectStore("meta");
    const now = Date.now();
    let saved: AiJob | undefined;
    const seqRequest = meta.get("jobSeq");
    seqRequest.onsuccess = () => {
      const raw = (seqRequest.result as MetaRow | undefined)?.value;
      const current = typeof raw === "number" ? raw : 0;
      const seq = job.seq ?? current + 1;
      if (job.seq === undefined) {
        meta.put({ key: "jobSeq", value: seq } satisfies MetaRow);
      }
      const record: AiJob = {
        ...job,
        jobId: job.jobId ?? newId(),
        seq,
        attempts: job.attempts ?? 0,
        ownerId: job.ownerId !== undefined ? job.ownerId : (readCachedViewer()?.userId ?? null),
        updatedAt: now,
      };
      const putRequest = jobs.put(record);
      putRequest.onsuccess = () => {
        saved = { ...record, id: putRequest.result as number };
      };
    };
    transaction.oncomplete = () => resolve(saved ?? job);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export const deleteJob = (id: number) => run("jobs", "readwrite", (store) => store.delete(id));

export async function listJobs(sessionId: string): Promise<AiJob[]> {
  const jobs = await run<AiJob[]>("jobs", "readonly", (store) =>
    store.index("sessionId").getAll(sessionId),
  );
  return jobs.sort(
    (left, right) =>
      (left.seq ?? left.id ?? 0) - (right.seq ?? right.id ?? 0) || (left.id ?? 0) - (right.id ?? 0),
  );
}

export const countJobs = (sessionId: string): Promise<number> =>
  run("jobs", "readonly", (store) => store.index("sessionId").count(sessionId));

export async function listJobSessions(): Promise<string[]> {
  const jobs = await run<AiJob[]>("jobs", "readonly", (store) => store.getAll());
  return [...new Set(jobs.map((job) => job.sessionId))];
}

export async function clearJobs(sessionId: string): Promise<void> {
  for (const job of await listJobs(sessionId)) if (job.id !== undefined) await deleteJob(job.id);
}

/* ---------- offline outbox ---------- */

function containsBinary(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (
    (typeof Blob !== "undefined" && value instanceof Blob) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.some(containsBinary);
  return Object.values(value as Record<string, unknown>).some(containsBinary);
}

/** Stores a queued change. Re-enqueuing the same idempotency key returns the existing item. */
export async function enqueueOutbox(input: OutboxInput): Promise<OutboxItem> {
  if (containsBinary(input.payload)) throw new Error("Queued changes cannot contain files");
  const idempotencyKey =
    input.idempotencyKey ?? (input.kind === "session.create" ? input.sessionId : newId());
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("outbox", "readwrite");
    const store = transaction.objectStore("outbox");
    let result: OutboxItem | undefined;
    const existing = store.index("idempotencyKey").get(idempotencyKey);
    existing.onsuccess = () => {
      if (existing.result) {
        result = existing.result as OutboxItem;
        return;
      }
      const now = Date.now();
      const record: OutboxItem = {
        sessionId: input.sessionId,
        kind: input.kind,
        payload: input.payload,
        idempotencyKey,
        createdAt: now,
        attempts: 0,
        nextAttemptAt: now,
        state: "pending",
        lastError: null,
        errorKind: null,
        ownerId: readCachedViewer()?.userId ?? null,
      };
      const added = store.add(record);
      added.onsuccess = () => {
        result = { ...record, seq: added.result as number };
      };
    };
    transaction.oncomplete = () => {
      if (result) resolve(result);
      else reject(new Error("The change could not be queued"));
    };
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export const getOutboxItem = (seq: number): Promise<OutboxItem | undefined> =>
  run<OutboxItem | undefined>("outbox", "readonly", (store) => store.get(seq));

export async function listOutbox(sessionId?: string): Promise<OutboxItem[]> {
  const items = await run<OutboxItem[]>("outbox", "readonly", (store) =>
    sessionId === undefined ? store.getAll() : store.index("sessionId").getAll(sessionId),
  );
  return items.sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
}

export async function updateOutboxItem(
  seq: number,
  update: Partial<OutboxItem> | ((current: OutboxItem) => OutboxItem),
): Promise<OutboxItem | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("outbox", "readwrite");
    const store = transaction.objectStore("outbox");
    let result: OutboxItem | undefined;
    const request = store.get(seq);
    request.onsuccess = () => {
      const current = request.result as OutboxItem | undefined;
      if (!current) return;
      const next = typeof update === "function" ? update(current) : { ...current, ...update };
      result = { ...next, seq };
      store.put(result);
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export const deleteOutboxItem = (seq: number): Promise<void> =>
  run("outbox", "readwrite", (store) => store.delete(seq)).then(() => undefined);

export async function clearOutbox(sessionId: string): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("outbox", "readwrite");
    const store = transaction.objectStore("outbox");
    const request = store.index("sessionId").getAllKeys(sessionId);
    request.onsuccess = () => {
      for (const key of request.result) store.delete(key);
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export async function findOutboxItem(idempotencyKey: string): Promise<OutboxItem | undefined> {
  return run<OutboxItem | undefined>("outbox", "readonly", (store) =>
    store.index("idempotencyKey").get(idempotencyKey),
  );
}

/** A session whose create request is still queued (or failed) has no server rows yet. */
export async function hasPendingSessionCreate(sessionId: string): Promise<boolean> {
  const items = await listOutbox(sessionId);
  return items.some((item) => item.kind === "session.create");
}

export async function pendingAnsweredQuestionIds(sessionId: string): Promise<Set<string>> {
  const items = await listOutbox(sessionId);
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind !== "question.answer") continue;
    const questionId = item.payload["questionId"];
    if (typeof questionId === "string") ids.add(questionId);
  }
  return ids;
}

export async function hasPendingQuestionAnswers(sessionId: string): Promise<boolean> {
  const items = await listOutbox(sessionId);
  return items.some((item) => item.kind === "question.answer");
}

/* ---------- persisted summary request key ---------- */

const summaryKey = (sessionId: string) => `summaryKey:${sessionId}`;

export async function getOrCreateSummaryKey(sessionId: string): Promise<string> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("meta", "readwrite");
    const store = transaction.objectStore("meta");
    let result = "";
    const request = store.get(summaryKey(sessionId));
    request.onsuccess = () => {
      const row = request.result as MetaRow | undefined;
      if (typeof row?.value === "string" && row.value) {
        result = row.value;
        return;
      }
      result = newId();
      store.put({ key: summaryKey(sessionId), value: result } satisfies MetaRow);
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export async function clearSummaryKey(sessionId: string): Promise<void> {
  await run("meta", "readwrite", (store) => store.delete(summaryKey(sessionId)));
}
