/** Recording pieces, unfinished AI checks and leases, kept in this browser until safely stored. */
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
}

interface Piece {
  sessionId: string;
  track: string;
  seq: number;
  data: Blob;
}

export type AiProblemName = "key" | "balance" | "busy" | "failed";

interface AiJobMeta {
  id?: number;
  /** Client-generated idempotency key; Phase 2 will also send it to the server. */
  jobId?: string;
  seq?: number;
  attempts?: number;
  lastProblem?: AiProblemName;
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
      }
    | {
        sessionId: string;
        kind: "speech";
        startMs: number;
        endMs: number;
        audio: Blob;
        full: Blob | null;
        transcribed: boolean;
      }
  );

export interface LockLease {
  key: string;
  tabId: string;
  heartbeatAt: number;
}

interface MetaRow {
  key: string;
  value: number;
}

export const LEASE_TTL_MS = 15_000;
export const LEASE_HEARTBEAT_MS = 5_000;

const DATABASE_VERSION = 2;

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
  };
}

function open(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("snag", DATABASE_VERSION);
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
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      opened = undefined;
      reject(request.error ?? new Error("Browser storage is unavailable"));
    };
  });
  return opened;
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
  store: "recordings" | "pieces" | "jobs" | "meta" | "leases",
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
      const current = (seqRequest.result as MetaRow | undefined)?.value ?? 0;
      const seq = job.seq ?? current + 1;
      if (job.seq === undefined) {
        meta.put({ key: "jobSeq", value: seq } satisfies MetaRow);
      }
      const record: AiJob = {
        ...job,
        jobId: job.jobId ?? newId(),
        seq,
        attempts: job.attempts ?? 0,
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
