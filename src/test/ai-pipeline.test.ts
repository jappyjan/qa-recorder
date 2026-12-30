// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => ({
  checkMoment: vi.fn(),
  transcribeSpeech: vi.fn(),
  answerQuestion: vi.fn(),
  speakQuestion: vi.fn(),
  summarise: vi.fn(),
}));

vi.mock("@/lib/ai.functions", () => ai);

import {
  AiPipeline,
  discardFailedAiJobs,
  resetAiJobsForRetry,
  retryDelay,
  runWaitingJobs,
} from "@/lib/recorder/ai-pipeline";
import { createAiJobResumer, type AiResumeState } from "@/lib/recorder/ai-resume";
import { AUTH_EXPIRED_EVENT } from "@/lib/auth-errors";
import {
  claimLockLease,
  clearOutbox,
  closeLocalStore,
  countJobs,
  enqueueOutbox,
  listJobs,
  releaseLockLease,
  saveJob,
} from "@/lib/recorder/local-store";
import { aiLockName } from "@/lib/recorder/locks";
import { writeCachedViewer } from "@/lib/viewer-cache";

const SESSION = "11111111-2222-4333-8444-555555555555";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const pictureJob = () => ({
  sessionId: SESSION,
  kind: "picture" as const,
  atMs: 1000,
  full: new Blob(["image"]),
  crop: null,
  cropRegion: null,
});

let windowTarget: EventTarget;

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {});
  windowTarget = new EventTarget();
  vi.stubGlobal("window", {
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
  });
  ai.checkMoment.mockReset();
  ai.transcribeSpeech.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AI job persistence and resume", () => {
  it("stores a job before running it and deletes it after success", async () => {
    let duringRun = 0;
    let jobKey: string | undefined;
    let jobSeq: number | undefined;
    ai.checkMoment.mockImplementation(async () => {
      const jobs = await listJobs(SESSION);
      duringRun = jobs.length;
      jobKey = jobs[0]?.jobId;
      jobSeq = jobs[0]?.seq;
      return { ok: true };
    });
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    await pipeline.add(pictureJob());
    pipeline.dispose();

    expect(duringRun).toBe(1);
    expect(jobKey).toBeTruthy();
    expect(jobSeq).toBe(1);
    expect(await countJobs(SESSION)).toBe(0);
  });

  it("keeps a failed job with its idempotency metadata so a reload can resume it", async () => {
    ai.checkMoment.mockRejectedValueOnce(new Error("offline"));
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    await pipeline.add(pictureJob());
    pipeline.dispose();

    const stored = await listJobs(SESSION);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ attempts: 1, lastProblem: "failed" });
    const originalKey = stored[0]?.jobId;
    expect(originalKey).toBeTruthy();

    ai.checkMoment.mockResolvedValue({ ok: true });
    const resumer = createAiJobResumer(SESSION);
    const result = await resumer.kick();
    resumer.stop();
    expect(result.left).toBe(0);
    expect(await countJobs(SESSION)).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
  });

  it("sends earlier frames with their age before the trigger", async () => {
    ai.checkMoment.mockResolvedValue({ ok: true });
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    const first = new Blob(["first"], { type: "image/jpeg" });
    const second = new Blob(["second"], { type: "image/jpeg" });
    await pipeline.add({
      ...pictureJob(),
      history: [
        { full: first, beforeMs: 1500 },
        { full: second, beforeMs: 400 },
      ],
    });
    pipeline.dispose();
    const form = ai.checkMoment.mock.calls[0]?.[0]?.data as FormData;
    const frames = form.getAll("history");
    expect(frames).toHaveLength(2);
    expect(await (frames[0] as Blob).text()).toBe("first");
    expect(await (frames[1] as Blob).text()).toBe("second");
    expect(form.getAll("historyMs")).toEqual(["1500", "400"]);
  });

  it("remembers a finished transcript across retries", async () => {
    ai.transcribeSpeech.mockResolvedValue({ ok: true, text: "the button does nothing" });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "failed" });
    const job = await saveJob({
      sessionId: SESSION,
      kind: "speech",
      startMs: 100,
      endMs: 900,
      audio: new Blob(["wav"]),
      full: null,
      transcribed: false,
    });
    expect(job.kind === "speech" && job.transcribed).toBe(false);

    const first = await runWaitingJobs(SESSION);
    expect(first.left).toBe(1);
    expect(ai.transcribeSpeech).toHaveBeenCalledTimes(1);
    const stored = await listJobs(SESSION);
    expect(stored[0]?.kind === "speech" && stored[0].transcribed).toBe(true);
    expect(stored[0]?.attempts).toBe(1);

    ai.checkMoment.mockResolvedValue({ ok: true });
    const second = await runWaitingJobs(SESSION);
    expect(second.left).toBe(0);
    expect(ai.transcribeSpeech).toHaveBeenCalledTimes(1);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
  });

  it("does not run the same queued job in two tabs at once", async () => {
    ai.checkMoment.mockResolvedValue({ ok: true });
    await saveJob(pictureJob());
    expect(await claimLockLease(aiLockName(SESSION), "other-tab")).toBe(true);

    const busy = await runWaitingJobs(SESSION);
    expect(busy.busy).toBe(true);
    expect(busy.left).toBe(1);
    expect(ai.checkMoment).not.toHaveBeenCalled();

    await releaseLockLease(aiLockName(SESSION), "other-tab");
    const done = await runWaitingJobs(SESSION);
    expect(done.left).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
  });

  it("retries busy jobs on a bounded timer after another tab releases the lock", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockResolvedValue({ ok: true });
    await saveJob(pictureJob());
    expect(await claimLockLease(aiLockName(SESSION), "other-tab")).toBe(true);
    const states: AiResumeState[] = [];
    const onFinished = vi.fn();
    const resumer = createAiJobResumer(SESSION, {
      onState: (state) => states.push(state),
      onFinished,
    });
    const busy = await resumer.kick();
    expect(busy.busy).toBe(true);
    expect(busy.left).toBe(1);
    expect(busy.nextRetryAt).not.toBeNull();
    expect(busy.nextRetryAt!).toBeGreaterThan(0);
    expect(onFinished).not.toHaveBeenCalled();
    expect(ai.checkMoment).not.toHaveBeenCalled();

    await releaseLockLease(aiLockName(SESSION), "other-tab");
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(async () => expect(await countJobs(SESSION)).toBe(0));
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.left).toBe(0);
    expect(onFinished).toHaveBeenCalledTimes(1);
    resumer.stop();
  });

  it("retries instead of calling onFinished when running waiting jobs throws", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockResolvedValue({ ok: true });
    await saveJob(pictureJob());
    vi.stubGlobal("navigator", {
      locks: { request: vi.fn().mockRejectedValueOnce(new Error("lock failed")) },
    });
    const states: AiResumeState[] = [];
    const onFinished = vi.fn();
    const resumer = createAiJobResumer(SESSION, {
      onState: (state) => states.push(state),
      onFinished,
    });
    const first = await resumer.kick();
    expect(first.left).toBe(1);
    expect(first.permanent).toBe(0);
    expect(first.nextRetryAt).not.toBeNull();
    expect(onFinished).not.toHaveBeenCalled();
    expect(ai.checkMoment).not.toHaveBeenCalled();

    vi.stubGlobal("navigator", {});
    windowTarget.dispatchEvent(new Event("online"));
    await vi.waitFor(async () => expect(await countJobs(SESSION)).toBe(0));
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(onFinished).toHaveBeenCalledTimes(1);
    resumer.stop();
  });

  it("gates live pipeline jobs after permanent, auth or owner failures", async () => {
    for (const problem of ["permanent", "auth"] as const) {
      await closeLocalStore();
      vi.stubGlobal("indexedDB", new IDBFactory());
      ai.checkMoment.mockReset();
      ai.checkMoment.mockResolvedValueOnce({ ok: false, problem });
      const pipeline = new AiPipeline(
        () => undefined,
        () => undefined,
      );
      await pipeline.add(pictureJob());
      await pipeline.add({ ...pictureJob(), atMs: 2000 });
      pipeline.dispose();
      expect(ai.checkMoment, problem).toHaveBeenCalledTimes(1);
      const jobs = await listJobs(SESSION);
      expect(jobs, problem).toHaveLength(2);
      expect(
        jobs.find((job) => job.kind === "picture" && job.atMs === 2000)?.attempts,
        problem,
      ).toBe(0);
    }

    await closeLocalStore();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    writeCachedViewer({ userId: "user-b", email: "b@example.com" }, storage, Date.now());
    ai.checkMoment.mockReset();
    ai.checkMoment.mockResolvedValue({ ok: true });
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    await pipeline.add({ ...pictureJob(), ownerId: "user-a" });
    await pipeline.add({ ...pictureJob(), atMs: 2000, ownerId: "user-a" });
    pipeline.dispose();
    expect(ai.checkMoment).not.toHaveBeenCalled();
    expect((await listJobs(SESSION)).map((job) => job.attempts ?? 0)).toEqual([0, 0]);
  });

  it("retries queued jobs when the browser comes back online instead of looping in memory", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "failed" });
    const states: AiResumeState[] = [];
    const resumer = createAiJobResumer(SESSION, { onState: (state) => states.push(state) });
    await saveJob(pictureJob());

    const first = await resumer.kick();
    expect(first.left).toBe(1);
    expect(first.problem).toBe("failed");
    expect(first.nextRetryAt).toBeGreaterThan(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(retryDelay("failed", 1)).toBe(3000);
    expect(retryDelay("failed", 3)).toBe(12_000);
    expect(retryDelay("failed", 10)).toBe(30_000);

    ai.checkMoment.mockResolvedValue({ ok: true });
    windowTarget.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(states.at(-1)?.left).toBe(0));
    expect(await countJobs(SESSION)).toBe(0);
    resumer.stop();
  });

  it("stops auto-retrying permanent failures and lets manual retry/discard reuse or drop the job", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockResolvedValue({
      ok: false,
      problem: "permanent",
      detail: "This recording is no longer available.",
    });
    const states: AiResumeState[] = [];
    const resumer = createAiJobResumer(SESSION, { onState: (state) => states.push(state) });
    await saveJob(pictureJob());

    const first = await resumer.kick();
    expect(first.left).toBe(1);
    expect(first.problem).toBe("permanent");
    expect(first.permanent).toBe(1);
    expect(first.nextRetryAt).toBeNull();
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    const stored = await listJobs(SESSION);
    expect(stored[0]).toMatchObject({
      permanent: true,
      lastProblem: "permanent",
      lastError: "This recording is no longer available.",
    });
    const key = stored[0]?.jobId;
    const formKey = (ai.checkMoment.mock.calls[0]?.[0]?.data as FormData).get("clientKey");
    expect(formKey).toBe(key);

    // No timer loop even after a long wait.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);

    // Manual retry resets the permanent marker and reuses the same idempotency key.
    await resetAiJobsForRetry(SESSION);
    ai.checkMoment.mockResolvedValue({ ok: true });
    const retried = await resumer.kick();
    expect(retried.left).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
    expect((ai.checkMoment.mock.calls[1]?.[0]?.data as FormData).get("clientKey")).toBe(key);
    expect(await countJobs(SESSION)).toBe(0);
    resumer.stop();

    // Discard removes permanently failed jobs.
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "permanent", detail: "Deleted." });
    await saveJob(pictureJob());
    await runWaitingJobs(SESSION);
    expect(await countJobs(SESSION)).toBe(1);
    expect(await discardFailedAiJobs(SESSION)).toBe(1);
    expect(await countJobs(SESSION)).toBe(0);
  });

  it("classifies thrown 404/validation errors as permanent and 401 as auth without loops", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockRejectedValueOnce(
      Object.assign(new Error("Session belongs to another user"), { statusCode: 404 }),
    );
    await saveJob(pictureJob());
    const gone = await runWaitingJobs(SESSION);
    expect(gone.left).toBe(1);
    expect(gone.problem).toBe("permanent");
    expect((await listJobs(SESSION))[0]).toMatchObject({ permanent: true });
    expect((await listJobs(SESSION))[0]?.lastError).not.toContain("another user");

    ai.checkMoment.mockRejectedValueOnce(new Error("Invalid UUID"));
    await resetAiJobsForRetry(SESSION);
    const invalid = await runWaitingJobs(SESSION);
    expect(invalid.problem).toBe("permanent");
    expect((await listJobs(SESSION))[0]).toMatchObject({ permanent: true });
    await discardFailedAiJobs(SESSION);

    const expired = vi.fn();
    windowTarget.addEventListener(AUTH_EXPIRED_EVENT, expired);
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "auth" });
    await saveJob(pictureJob());
    const states: AiResumeState[] = [];
    const resumer = createAiJobResumer(SESSION, { onState: (state) => states.push(state) });
    const auth = await resumer.kick();
    expect(auth.problem).toBe("auth");
    expect(auth.auth).toBe(true);
    expect(auth.nextRetryAt).toBeNull();
    expect(expired).toHaveBeenCalledTimes(1);
    const authJob = (await listJobs(SESSION))[0];
    expect(authJob?.lastProblem).toBe("auth");
    expect(authJob?.permanent).not.toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ai.checkMoment).toHaveBeenCalledTimes(3);
    resumer.stop();
    windowTarget.removeEventListener(AUTH_EXPIRED_EVENT, expired);
  });

  it("skips jobs owned by another signed-in viewer and still runs legacy jobs without an owner", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    await saveJob(pictureJob());
    const owned = (await listJobs(SESSION))[0];
    expect(owned?.ownerId).toBe("user-a");

    writeCachedViewer({ userId: "user-b", email: "b@example.com" }, storage, Date.now());
    ai.checkMoment.mockResolvedValue({ ok: true });
    const skipped = await runWaitingJobs(SESSION);
    expect(skipped.left).toBe(1);
    expect(skipped.owner).toBe(true);
    expect(skipped.retryable).toBe(0);
    expect(ai.checkMoment).not.toHaveBeenCalled();

    // Legacy job without ownerId relies on server ownership and still runs.
    await saveJob({ ...pictureJob(), ownerId: null });
    const legacy = await runWaitingJobs(SESSION);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(legacy.left).toBe(1);
    expect(legacy.owner).toBe(true);

    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    const done = await runWaitingJobs(SESSION);
    expect(done.left).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
  });

  it("stops the queue on transport/outage errors without incrementing later jobs", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    let first = true;
    ai.checkMoment.mockImplementation(async () => {
      if (first) {
        first = false;
        throw new TypeError("Failed to fetch");
      }
      return { ok: true };
    });
    await saveJob(pictureJob());
    await saveJob({ ...pictureJob(), atMs: 2000 });
    await saveJob({ ...pictureJob(), atMs: 3000 });

    const during = await runWaitingJobs(SESSION);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(during.left).toBe(3);
    const after = await listJobs(SESSION);
    expect(after.map((job) => job.attempts)).toEqual([1, 0, 0]);
    expect(after[0]?.lastProblem).toBe("failed");

    // Offline: nothing is attempted and no attempt counters change.
    vi.stubGlobal("navigator", { onLine: false });
    const offline = await runWaitingJobs(SESSION);
    expect(offline.offline).toBe(true);
    expect(offline.retryable).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect((await listJobs(SESSION)).map((job) => job.attempts)).toEqual([1, 0, 0]);
  });

  it("keeps going past an explicit unusable-answer failure to later jobs", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    ai.checkMoment
      .mockResolvedValueOnce({ ok: false, problem: "failed" })
      .mockResolvedValueOnce({ ok: true });
    await saveJob(pictureJob());
    await saveJob({ ...pictureJob(), atMs: 2000 });
    const result = await runWaitingJobs(SESSION);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
    expect(result.left).toBe(1);
    expect(result.problem).toBe("failed");
    const remaining = await listJobs(SESSION);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.attempts).toBe(1);
  });

  it("stops the queue on a serialized outage without incrementing later jobs", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "failed", outage: true });
    await saveJob(pictureJob());
    await saveJob({ ...pictureJob(), atMs: 2000 });
    await saveJob({ ...pictureJob(), atMs: 3000 });
    const during = await runWaitingJobs(SESSION);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(during.left).toBe(3);
    expect(during.problem).toBe("failed");
    const after = await listJobs(SESSION);
    expect(after.map((job) => job.attempts)).toEqual([1, 0, 0]);
    expect(after[0]?.lastProblem).toBe("failed");
  });

  it("preserves a busy outage classification without incrementing later jobs", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "busy", outage: true });
    await saveJob(pictureJob());
    await saveJob({ ...pictureJob(), atMs: 2000 });
    await saveJob({ ...pictureJob(), atMs: 3000 });
    const during = await runWaitingJobs(SESSION);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(during.left).toBe(3);
    expect(during.problem).toBe("busy");
    const after = await listJobs(SESSION);
    expect(after.map((job) => job.attempts)).toEqual([1, 0, 0]);
    expect(after[0]?.lastProblem).toBe("busy");
  });

  it("waits for pending question answers to flush before running AI checks", async () => {
    const questionId = "44444444-4444-4444-8444-444444444444";
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "question.answer",
      idempotencyKey: "55555555-3333-4333-8333-333333333333",
      payload: { questionId, verdict: "yes" },
    });
    await saveJob(pictureJob());
    ai.checkMoment.mockResolvedValue({ ok: true });

    const blocked = await runWaitingJobs(SESSION);
    expect(blocked.waiting).toBe(true);
    expect(blocked.left).toBe(1);
    expect(ai.checkMoment).not.toHaveBeenCalled();

    await clearOutbox(SESSION);
    const done = await runWaitingJobs(SESSION);
    expect(done.left).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
  });

  it("treats a lingering server-ready recording as ready for AI jobs", async () => {
    const { saveRecording, clearRecording } = await import("@/lib/recorder/local-store");
    const { aiJobsBlocked } = await import("@/lib/recorder/ai-pipeline");
    const base = {
      sessionId: SESSION,
      title: "Cleanup pending",
      startedAt: 1,
      tracks: [{ id: "video", kind: "video" as const, label: "Screen recording" }],
      details: {
        title: "Cleanup pending",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
      state: "uploading" as const,
      durationMs: 1000,
      updatedAt: 1,
      activeTabId: null,
      heartbeatAt: null,
      lastSeq: {},
      lastError: null,
      progress: null,
      backupFailures: 0,
      sessionCreated: true,
    };
    await saveRecording(base);
    expect(await aiJobsBlocked(SESSION)).toBe(true);
    await saveRecording({ ...base, serverReady: true });
    expect(await aiJobsBlocked(SESSION)).toBe(false);
    await clearRecording(SESSION);
  });

  it("does not run or retry a job for another viewer from the resumer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    await saveJob(pictureJob());
    writeCachedViewer({ userId: "user-b", email: "b@example.com" }, storage, Date.now());
    ai.checkMoment.mockResolvedValue({ ok: true });
    const states: AiResumeState[] = [];
    const resumer = createAiJobResumer(SESSION, { onState: (state) => states.push(state) });
    const result = await resumer.kick();
    expect(result.owner).toBe(true);
    expect(result.nextRetryAt).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ai.checkMoment).not.toHaveBeenCalled();
    expect(states.at(-1)?.owner).toBe(true);
    resumer.stop();
  });
});
