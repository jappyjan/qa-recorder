// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimLockLease,
  clearOutbox,
  clearRecording,
  closeLocalStore,
  countJobs,
  enqueueOutbox,
  findOutboxItem,
  getOrCreateSummaryKey,
  clearSummaryKey,
  getRecording,
  isRecordingLeaseLive,
  listJobs,
  listOutbox,
  listRecordings,
  pendingAnsweredQuestionIds,
  readPieces,
  refreshRecordingLease,
  releaseLockLease,
  releaseRecordingLease,
  saveJob,
  savePiece,
  saveRecording,
  takeRecordingLease,
  updateOutboxItem,
  updateRecording,
} from "@/lib/recorder/local-store";

const SESSION = "11111111-2222-4333-8444-555555555555";

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(async () => {
  await closeLocalStore();
  vi.unstubAllGlobals();
});

async function createV1Database() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("snag", 1);
    request.onupgradeneeded = () => {
      const result = request.result;
      result.createObjectStore("recordings", { keyPath: "sessionId" });
      result.createObjectStore("pieces", { keyPath: ["sessionId", "track", "seq"] });
      const jobs = result.createObjectStore("jobs", { keyPath: "id", autoIncrement: true });
      jobs.createIndex("sessionId", "sessionId");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["recordings", "pieces", "jobs"], "readwrite");
    tx.objectStore("recordings").put({
      sessionId: SESSION,
      title: "Old recording",
      startedAt: 1000,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
    });
    tx.objectStore("pieces").put({
      sessionId: SESSION,
      track: "video",
      seq: 0,
      data: new Blob(["a"]),
    });
    tx.objectStore("pieces").put({
      sessionId: SESSION,
      track: "video",
      seq: 1,
      data: new Blob(["b"]),
    });
    tx.objectStore("jobs").put({
      sessionId: SESSION,
      kind: "picture",
      atMs: 500,
      full: new Blob(["image"]),
      crop: null,
      cropRegion: null,
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

describe("IndexedDB v2", () => {
  it("upgrades v1 data without losing recordings, pieces or jobs", async () => {
    await createV1Database();

    const recordings = await listRecordings();
    expect(recordings).toHaveLength(1);
    expect(recordings[0]).toMatchObject({
      sessionId: SESSION,
      title: "Old recording",
      startedAt: 1000,
      state: "stopped",
      activeTabId: null,
      heartbeatAt: null,
      lastSeq: {},
      backupFailures: 0,
      details: {
        title: "Old recording",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
    });
    expect(recordings[0]?.tracks).toEqual([
      { id: "video", kind: "video", label: "Screen recording" },
    ]);

    const pieces = await readPieces(SESSION, "video");
    expect(pieces).toHaveLength(2);

    const jobs = await listJobs(SESSION);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: "picture",
      atMs: 500,
      seq: 1,
      attempts: 0,
    });
    expect(typeof jobs[0]?.jobId).toBe("string");
    expect(jobs[0]?.jobId?.length).toBeGreaterThan(10);
    expect(await countJobs(SESSION)).toBe(1);

    const next = await saveJob({
      sessionId: SESSION,
      kind: "picture",
      atMs: 600,
      full: new Blob(["next"]),
      crop: null,
      cropRegion: null,
    });
    expect(next.seq).toBe(2);

    const version = await new Promise<number>((resolve, reject) => {
      const request = indexedDB.open("snag");
      request.onsuccess = () => {
        const value = request.result.version;
        request.result.close();
        resolve(value);
      };
      request.onerror = () => reject(request.error);
    });
    expect(version).toBe(3);
  });

  it("upgrades a v2 database to v3 and keeps recordings, pieces and jobs", async () => {
    await closeLocalStore();
    const v2 = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("snag", 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("recordings", { keyPath: "sessionId" }).put({
          sessionId: SESSION,
          title: "Version two",
          startedAt: 10,
          tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
          state: "stopped",
          details: {
            title: "Version two",
            brief: "",
            language: "en",
            surface: null,
            spokenQuestions: false,
          },
        });
        db.createObjectStore("pieces", { keyPath: ["sessionId", "track", "seq"] }).put({
          sessionId: SESSION,
          track: "video",
          seq: 0,
          data: new Blob(["piece"]),
        });
        const jobs = db.createObjectStore("jobs", { keyPath: "id", autoIncrement: true });
        jobs.createIndex("sessionId", "sessionId");
        jobs.put({
          sessionId: SESSION,
          kind: "picture",
          atMs: 10,
          full: new Blob(["shot"]),
          crop: null,
          cropRegion: null,
          jobId: "job-1",
          seq: 1,
        });
        db.createObjectStore("meta", { keyPath: "key" });
        db.createObjectStore("leases", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    v2.close();

    expect((await getRecording(SESSION))?.sessionCreated).toBe(true);
    expect(await readPieces(SESSION, "video")).toHaveLength(1);
    expect(await listJobs(SESSION)).toHaveLength(1);

    const queued = await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Version two" },
    });
    expect(queued.seq).toBe(1);
    expect(await listOutbox(SESSION)).toHaveLength(1);
  });

  it("persists recording details, state transitions and per-track last seq", async () => {
    await saveRecording({
      sessionId: SESSION,
      title: "Checkout",
      startedAt: 100,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
      details: {
        title: "Checkout",
        brief: "Guest checkout works",
        language: "nl",
        surface: "monitor",
        spokenQuestions: true,
      },
      state: "recording",
      durationMs: 0,
      updatedAt: 100,
      activeTabId: "tab-a",
      heartbeatAt: 100,
      lastSeq: {},
      lastError: null,
      progress: null,
      backupFailures: 0,
    });
    await savePiece({ sessionId: SESSION, track: "video", seq: 0, data: new Blob(["0"]) });
    await updateRecording(SESSION, (current) => ({
      ...current,
      lastSeq: { ...current.lastSeq, video: 0 },
      durationMs: 5000,
    }));
    const stored = await getRecording(SESSION);
    expect(stored).toMatchObject({
      state: "recording",
      durationMs: 5000,
      lastSeq: { video: 0 },
      details: { brief: "Guest checkout works", language: "nl", spokenQuestions: true },
    });
    expect(isRecordingLeaseLive(stored!, 1000)).toBe(true);
    expect(isRecordingLeaseLive(stored!, 999_999)).toBe(false);

    await takeRecordingLease(SESSION, "tab-b");
    expect((await getRecording(SESSION))?.activeTabId).toBe("tab-b");
    expect(await refreshRecordingLease(SESSION, "tab-a")).toBe(false);
    expect(await refreshRecordingLease(SESSION, "tab-b")).toBe(true);
    await releaseRecordingLease(SESSION, "tab-b");
    expect((await getRecording(SESSION))?.activeTabId).toBeNull();

    await clearRecording(SESSION);
    expect(await getRecording(SESSION)).toBeUndefined();
    expect(await readPieces(SESSION, "video")).toEqual([]);
  });

  it("stores AI jobs with increasing sequence and stable idempotency key", async () => {
    const first = await saveJob({
      sessionId: SESSION,
      kind: "picture",
      atMs: 1000,
      full: new Blob(["one"]),
      crop: null,
      cropRegion: null,
    });
    const second = await saveJob({
      sessionId: SESSION,
      kind: "speech",
      startMs: 2000,
      endMs: 3000,
      audio: new Blob(["voice"]),
      full: null,
      transcribed: false,
    });
    expect(first.id).toBeTypeOf("number");
    expect(first.jobId).toBeTruthy();
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(second.jobId).not.toBe(first.jobId);

    const updated = await saveJob({ ...first, attempts: 2, lastProblem: "failed" });
    expect(updated.id).toBe(first.id);
    expect(updated.jobId).toBe(first.jobId);
    expect(updated.seq).toBe(first.seq);
    expect(updated.attempts).toBe(2);
    const stored = await listJobs(SESSION);
    expect(stored.map((job) => job.seq)).toEqual([1, 2]);
    expect(stored[0]?.lastProblem).toBe("failed");
  });

  it("uses the IndexedDB lease fallback for exclusive locks", async () => {
    expect(await claimLockLease("lock-a", "tab-a")).toBe(true);
    expect(await claimLockLease("lock-a", "tab-b")).toBe(false);
    await releaseLockLease("lock-a", "tab-a");
    expect(await claimLockLease("lock-a", "tab-b")).toBe(true);
  });

  it("stores an ordered outbox with unique idempotency keys and per-session cleanup", async () => {
    const marker = await enqueueOutbox({
      sessionId: SESSION,
      kind: "marker.add",
      idempotencyKey: "22222222-2222-4222-8222-222222222222",
      payload: { atMs: 1500 },
    });
    const answer = await enqueueOutbox({
      sessionId: SESSION,
      kind: "question.answer",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
      payload: { questionId: "44444444-4444-4444-8444-444444444444", verdict: "yes" },
    });
    // Re-enqueuing the same key returns the existing item instead of duplicating it.
    const again = await enqueueOutbox({
      sessionId: SESSION,
      kind: "marker.add",
      idempotencyKey: marker.idempotencyKey,
      payload: { atMs: 9999 },
    });
    expect(again.seq).toBe(marker.seq);
    expect(marker.seq).toBeLessThan(answer.seq!);
    expect(await findOutboxItem(marker.idempotencyKey)).toMatchObject({
      sessionId: SESSION,
      state: "pending",
      attempts: 0,
    });
    await expect(
      enqueueOutbox({
        sessionId: SESSION,
        kind: "marker.add",
        payload: { atMs: 1, file: new Blob(["no"]) },
      }),
    ).rejects.toThrow(/files/i);

    const OTHER = "99999999-2222-4333-8444-555555555555";
    await enqueueOutbox({ sessionId: OTHER, kind: "marker.add", payload: { atMs: 10 } });
    expect(
      (await pendingAnsweredQuestionIds(SESSION)).has("44444444-4444-4444-8444-444444444444"),
    ).toBe(true);

    await updateOutboxItem(marker.seq!, {
      state: "failed",
      errorKind: "permanent",
      lastError: "bad",
    });
    expect((await listOutbox(SESSION))[0]).toMatchObject({
      state: "failed",
      errorKind: "permanent",
      lastError: "bad",
    });

    await clearOutbox(SESSION);
    expect(await listOutbox(SESSION)).toEqual([]);
    expect(await listOutbox(OTHER)).toHaveLength(1);
  });

  it("keeps one summary request key per session until cleared", async () => {
    const first = await getOrCreateSummaryKey(SESSION);
    expect(first).toBeTruthy();
    expect(await getOrCreateSummaryKey(SESSION)).toBe(first);
    await clearSummaryKey(SESSION);
    const next = await getOrCreateSummaryKey(SESSION);
    expect(next).not.toBe(first);
  });

  it("rejects instead of hanging when another tab blocks an upgrade, allows retry and releases on versionchange", async () => {
    await closeLocalStore();
    const makeDb = () => {
      const db = {
        close: vi.fn(),
        onversionchange: null as (() => void) | null,
        transaction: () => {
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            objectStore: () => ({
              get: () => {
                const request = { result: undefined };
                queueMicrotask(() => tx.oncomplete?.());
                return request;
              },
            }),
          };
          return tx;
        },
      };
      return db;
    };
    const makeRequest = () => ({
      result: undefined as unknown,
      error: null as unknown,
      onblocked: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onupgradeneeded: null as ((event: { oldVersion: number }) => void) | null,
    });
    const blocked = makeRequest();
    const retry = makeRequest();
    const db = makeDb();
    retry.result = db;
    const open = vi
      .fn()
      .mockReturnValueOnce(blocked)
      .mockReturnValueOnce(retry)
      .mockReturnValueOnce(retry);
    vi.stubGlobal("indexedDB", { open });

    const first = getRecording(SESSION);
    blocked.onblocked?.();
    await expect(first).rejects.toMatchObject({
      name: "DatabaseBlockedError",
      message: expect.stringMatching(/Close other Snag tabs/),
    });

    const second = getRecording(SESSION);
    retry.onsuccess?.();
    await expect(second).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledTimes(2);

    // A future upgrade asks this connection to close and drops the cached handle.
    db.onversionchange?.();
    expect(db.close).toHaveBeenCalledTimes(1);

    const third = getRecording(SESSION);
    retry.onsuccess?.();
    await expect(third).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledTimes(3);
  });
});
