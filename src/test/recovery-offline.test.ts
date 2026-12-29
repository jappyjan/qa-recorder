// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  createSession: vi.fn(),
  addMarker: vi.fn(),
}));
const ai = vi.hoisted(() => ({
  checkMoment: vi.fn(),
  transcribeSpeech: vi.fn(),
  answerQuestion: vi.fn(),
  speakQuestion: vi.fn(),
  summarise: vi.fn(),
}));
const finalise = vi.hoisted(() => ({ finaliseRecording: vi.fn() }));

vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/ai.functions", () => ai);
vi.mock("@/lib/recorder/finalise", () => finalise);

import {
  clearRecording,
  closeLocalStore,
  countJobs,
  enqueueOutbox,
  getRecording,
  listOutbox,
  saveJob,
  saveRecording,
  updateOutboxItem,
  type LocalRecording,
} from "@/lib/recorder/local-store";
import { AUTH_EXPIRED_EVENT } from "@/lib/auth-errors";
import {
  ANSWER_FLUSHED_EVENT,
  getRecoveryState,
  requestOutboxFlush,
  retryRecording,
  runRecovery,
} from "@/lib/recorder/recovery";

const SESSION = "11111111-2222-4333-8444-555555555555";

const recording = (overrides: Partial<LocalRecording> = {}): LocalRecording => ({
  sessionId: SESSION,
  title: "Offline recording",
  startedAt: 100,
  tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
  details: {
    title: "Offline recording",
    brief: "",
    language: "en",
    surface: "window",
    spokenQuestions: false,
  },
  state: "stopped",
  durationMs: 1000,
  updatedAt: 100,
  activeTabId: null,
  heartbeatAt: null,
  lastSeq: {},
  lastError: null,
  progress: null,
  backupFailures: 0,
  sessionCreated: false,
  ...overrides,
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
  server.createSession.mockReset();
  server.addMarker.mockReset();
  ai.checkMoment.mockReset();
  ai.transcribeSpeech.mockReset();
  ai.answerQuestion.mockReset();
  finalise.finaliseRecording.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await clearRecording(SESSION).catch(() => undefined);
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("recovery ordering with the outbox", () => {
  it("creates the session before finalising and uploads, with the marker flushed after creation", async () => {
    await saveRecording(recording());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording", brief: "", language: "en", surface: "window" },
    });
    await enqueueOutbox({ sessionId: SESSION, kind: "marker.add", payload: { atMs: 250 } });

    const order: string[] = [];
    server.createSession.mockImplementation(async () => {
      order.push("create");
      return { id: SESSION };
    });
    server.addMarker.mockImplementation(async () => {
      order.push("marker");
      return { id: "m" };
    });
    finalise.finaliseRecording.mockImplementation(async (sessionId: string, onProgress) => {
      order.push("finalise");
      onProgress?.({ label: "Saving the recording", fraction: 1 });
      await clearRecording(sessionId);
    });

    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome).toEqual({ status: "done" });
    expect(order).toEqual(["create", "marker", "finalise"]);
    expect(finalise.finaliseRecording).toHaveBeenCalledWith(SESSION, expect.any(Function));
    expect(await getRecording(SESSION)).toBeUndefined();
    expect(await listOutbox(SESSION)).toEqual([]);
  });

  it("keeps local data and skips finalise when session creation fails retryably", async () => {
    await saveRecording(recording());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    server.createSession.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome.status).toBe("offline");
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    expect(await getRecording(SESSION)).toBeDefined();
    const item = (await listOutbox(SESSION))[0];
    expect(item).toMatchObject({ state: "pending", errorKind: "retryable", attempts: 1 });

    // A manual retry makes the queued creation due immediately and proceeds in order.
    const order: string[] = [];
    server.createSession.mockImplementation(async () => {
      order.push("create");
      return { id: SESSION };
    });
    finalise.finaliseRecording.mockImplementation(async (sessionId: string) => {
      order.push("finalise");
      await clearRecording(sessionId);
    });
    await updateOutboxItem(item!.seq!, { nextAttemptAt: Date.now() + 60_000 });
    // Manual retry ignores the remaining backoff.
    const retried = await retryRecording(SESSION);
    expect(retried).toEqual({ status: "done" });
    expect(order).toEqual(["create", "finalise"]);
  });

  it("stops before finalise when session creation fails permanently and marks the error", async () => {
    await saveRecording(recording());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    await enqueueOutbox({ sessionId: SESSION, kind: "marker.add", payload: { atMs: 10 } });
    server.createSession.mockRejectedValueOnce(
      Object.assign(new Error("Invalid input"), { name: "ZodError", issues: [] }),
    );

    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome.status).toBe("failed");
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    expect((await getRecording(SESSION))?.state).toBe("failed");
    const items = await listOutbox(SESSION);
    expect(items[0]).toMatchObject({ state: "failed", errorKind: "permanent" });
    expect(items[1]).toMatchObject({ state: "failed", errorKind: "blocked" });
    const recovery = getRecoveryState().items.find((entry) => entry.sessionId === SESSION);
    expect(recovery?.phase).toBe("failed");
  });

  it("runs queued AI jobs only after the session is created and the recording is finalised", async () => {
    await saveRecording(recording());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    await saveJob({
      sessionId: SESSION,
      kind: "picture",
      atMs: 500,
      full: new Blob(["shot"]),
      crop: null,
      cropRegion: null,
    });
    const order: string[] = [];
    server.createSession.mockImplementation(async () => {
      order.push("create");
      return { id: SESSION };
    });
    finalise.finaliseRecording.mockImplementation(async (sessionId: string) => {
      order.push("finalise");
      await clearRecording(sessionId);
    });
    ai.checkMoment.mockImplementation(async () => {
      order.push("check");
      return { ok: true };
    });

    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome).toEqual({ status: "done" });
    await waitFor(async () => (await countJobs(SESSION)) === 0);
    expect(order).toEqual(["create", "finalise", "check"]);
    expect(ai.checkMoment).toHaveBeenCalledWith({ data: expect.any(FormData) });
    const data = ai.checkMoment.mock.calls[0]?.[0]?.data as FormData;
    expect(data.get("clientKey")).toBeTruthy();
  });

  it("reports auth expiry when session creation gets 401 and waits for sign-in", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const expired = vi.fn();
    target.addEventListener(AUTH_EXPIRED_EVENT, expired);
    await saveRecording(recording());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    server.createSession.mockRejectedValueOnce(
      Object.assign(new Error("Unauthorized"), { statusCode: 401 }),
    );
    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome.status).toBe("failed");
    expect(expired).toHaveBeenCalled();
    expect((await getRecording(SESSION))?.state).toBe("failed");
    expect((await getRecording(SESSION))?.lastError).toBe("Sign in again to sync.");
    const item = getRecoveryState().items.find((entry) => entry.sessionId === SESSION);
    expect(item?.phase).toBe("failed");
    expect(item?.message).toBe("Sign in again to sync.");
    expect((await listOutbox(SESSION))[0]).toMatchObject({
      state: "pending",
      errorKind: "auth",
    });
  });

  it("resumes waiting AI checks after a queued question answer flushes", async () => {
    const questionId = "44444444-4444-4444-8444-444444444444";
    await saveJob({
      sessionId: SESSION,
      kind: "picture",
      atMs: 500,
      full: new Blob(["shot"]),
      crop: null,
      cropRegion: null,
    });
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "question.answer",
      idempotencyKey: "55555555-3333-4333-8333-333333333333",
      payload: { questionId, verdict: "yes" },
    });
    ai.answerQuestion.mockResolvedValue({
      questionId,
      status: "yes",
      issueId: null,
      replayed: false,
    });
    ai.checkMoment.mockResolvedValue({ ok: true });

    await requestOutboxFlush();
    await waitFor(async () => (await countJobs(SESSION)) === 0);
    expect(ai.answerQuestion).toHaveBeenCalledTimes(1);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(await listOutbox(SESSION)).toEqual([]);
  });

  it("retries lingering cleanup with growing backoff across scans", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await saveRecording(recording({ serverReady: true, state: "uploading", sessionCreated: true }));
    finalise.finaliseRecording.mockImplementation(async () => undefined);
    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome).toEqual({ status: "done" });
    expect(finalise.finaliseRecording).toHaveBeenCalledTimes(1);
    const item = getRecoveryState().items.find((entry) => entry.sessionId === SESSION);
    expect(item?.phase).toBe("local");
    expect(item?.message).toContain("cleanup");

    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(finalise.finaliseRecording).toHaveBeenCalledTimes(2));
    // The second cleanup retry waits 6s (exponential), not another 3s.
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(0);
    expect(finalise.finaliseRecording).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(finalise.finaliseRecording).toHaveBeenCalledTimes(3));
  });

  it("stops the AI resumer listeners once recovery finishes the last job", async () => {
    const adds: string[] = [];
    const removes: string[] = [];
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: (type: string, ...args: unknown[]) => {
        adds.push(type);
        return target.addEventListener(
          type,
          args[0] as EventListener,
          args[1] as AddEventListenerOptions,
        );
      },
      removeEventListener: (type: string, ...args: unknown[]) => {
        removes.push(type);
        return target.removeEventListener(
          type,
          args[0] as EventListener,
          args[1] as EventListenerOptions,
        );
      },
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    await saveRecording(recording({ sessionCreated: true }));
    await saveJob({
      sessionId: SESSION,
      kind: "picture",
      atMs: 500,
      full: new Blob(["shot"]),
      crop: null,
      cropRegion: null,
    });
    finalise.finaliseRecording.mockImplementation(async (sessionId: string) => {
      await clearRecording(sessionId);
    });
    ai.checkMoment.mockResolvedValue({ ok: true });
    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome).toEqual({ status: "done" });
    await waitFor(async () => (await countJobs(SESSION)) === 0);
    await waitFor(() => removes.includes("online"));
    expect(getRecoveryState().items.some((entry) => entry.sessionId === SESSION)).toBe(false);
    expect(removes.filter((type) => type === "online").length).toBeGreaterThanOrEqual(
      adds.filter((type) => type === "online").length,
    );
  });

  it("notifies a live recording when its queued answer syncs", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const flushed = vi.fn();
    target.addEventListener(ANSWER_FLUSHED_EVENT, flushed);
    await saveRecording(recording({ state: "recording" }));
    const questionId = "44444444-4444-4444-8444-444444444444";
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "question.answer",
      idempotencyKey: "66666666-3333-4333-8333-333333333333",
      payload: { questionId, verdict: "yes" },
    });
    ai.answerQuestion.mockResolvedValue({
      questionId,
      status: "yes",
      issueId: null,
      replayed: false,
    });
    await requestOutboxFlush();
    expect(ai.answerQuestion).toHaveBeenCalledTimes(1);
    expect(flushed).toHaveBeenCalledTimes(1);
  });
});
