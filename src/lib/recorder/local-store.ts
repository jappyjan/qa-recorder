/** Recording pieces and unfinished AI checks, kept in this browser until they are safely stored. */
import type { SessionClockData } from "../log-clock";

export interface TrackInfo {
  id: string;
  kind: "video" | "audio";
  label: string;
}

export interface LocalRecording {
  sessionId: string;
  title: string;
  startedAt: number;
  /** Wall-clock start, stop and pause intervals for aligning logs to the recording. */
  clock?: SessionClockData;
  /** Monotonic version of `clock`, rejected by the server if stale. */
  clockRevision?: number;
  tracks: TrackInfo[];
}

interface Piece {
  sessionId: string;
  track: string;
  seq: number;
  data: Blob;
}

export type AiJob =
  | {
      id?: number;
      sessionId: string;
      kind: "picture";
      atMs: number;
      full: Blob;
      crop: Blob | null;
      cropRegion: string | null;
    }
  | {
      id?: number;
      sessionId: string;
      kind: "speech";
      startMs: number;
      endMs: number;
      audio: Blob;
      full: Blob | null;
      transcribed: boolean;
      /** Transcript text kept so a retried job does not need to transcribe again. */
      text?: string;
      /** Open question this clip may answer by voice. */
      answerQuestionId?: string;
      /** Recent voice-answered question this clip may correct. */
      reviseQuestionId?: string;
    };

let opened: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("snag", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("recordings", { keyPath: "sessionId" });
      db.createObjectStore("pieces", { keyPath: ["sessionId", "track", "seq"] });
      const jobs = db.createObjectStore("jobs", { keyPath: "id", autoIncrement: true });
      jobs.createIndex("sessionId", "sessionId");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      opened = undefined;
      reject(request.error ?? new Error("Browser storage is unavailable"));
    };
  });
  return opened;
}

async function run<T>(
  store: "recordings" | "pieces" | "jobs",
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

export const saveRecording = (recording: LocalRecording) =>
  run("recordings", "readwrite", (store) => store.put(recording));

export const getRecording = (sessionId: string): Promise<LocalRecording | undefined> =>
  run("recordings", "readonly", (store) => store.get(sessionId));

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
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("recordings", "readwrite");
    const store = transaction.objectStore("recordings");
    const request = store.get(sessionId);
    request.onsuccess = () => {
      const existing = request.result as LocalRecording | undefined;
      if (!existing) return;
      const updated: LocalRecording = {
        ...existing,
        clock,
        ...(revision !== undefined ? { clockRevision: revision } : {}),
      };
      store.put(updated);
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Browser storage failed"));
  });
}

export const listRecordings = (): Promise<LocalRecording[]> =>
  run("recordings", "readonly", (store) => store.getAll());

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

export const saveJob = (job: AiJob) => run("jobs", "readwrite", (store) => store.put(job));

export const deleteJob = (id: number) => run("jobs", "readwrite", (store) => store.delete(id));

export const listJobs = (sessionId: string): Promise<AiJob[]> =>
  run("jobs", "readonly", (store) => store.index("sessionId").getAll(sessionId));

export const countJobs = (sessionId: string): Promise<number> =>
  run("jobs", "readonly", (store) => store.index("sessionId").count(sessionId));

export async function clearJobs(sessionId: string): Promise<void> {
  for (const job of await listJobs(sessionId)) if (job.id !== undefined) await deleteJob(job.id);
}
