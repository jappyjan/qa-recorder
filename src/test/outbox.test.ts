// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  createSession: vi.fn(),
  addMarker: vi.fn(),
}));
const ai = vi.hoisted(() => ({
  answerQuestion: vi.fn(),
}));
vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/ai.functions", () => ai);

import {
  classifyOutboxFailure,
  discardOutboxEntry,
  ensureSessionCreated,
  flushOutbox,
  markOutboxForRetry,
  outboxRetryDelay,
} from "@/lib/recorder/outbox";
import {
  clearOutbox,
  closeLocalStore,
  countJobs,
  enqueueOutbox,
  getRecording,
  listJobs,
  listOutbox,
  saveJob,
  saveRecording,
  updateOutboxItem,
  type LocalRecording,
} from "@/lib/recorder/local-store";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

let online = true;

const recording = (sessionId: string): LocalRecording => ({
  sessionId,
  title: "Offline recording",
  startedAt: 1,
  tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
  details: {
    title: "Offline recording",
    brief: "",
    language: "en",
    surface: "window",
    spokenQuestions: false,
  },
  state: "recording",
  durationMs: 0,
  updatedAt: 1,
  activeTabId: null,
  heartbeatAt: null,
  lastSeq: {},
  lastError: null,
  progress: null,
  backupFailures: 0,
  sessionCreated: false,
});

function errorWith(properties: Record<string, unknown>, message = "failed"): Error {
  return Object.assign(new Error(message), properties);
}

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  online = true;
  vi.stubGlobal("navigator", {
    get onLine() {
      return online;
    },
  });
  vi.stubGlobal("BroadcastChannel", undefined);
  server.createSession.mockReset();
  server.addMarker.mockReset();
  ai.answerQuestion.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("outbox sync engine", () => {
  it("puts session creation before markers and answers, and blocks later work for a retrying session", async () => {
    const log: string[] = [];
    let aAttempts = 0;
    server.createSession.mockImplementation(async ({ data }: { data: { id: string } }) => {
      log.push(`create:${data.id}`);
      if (data.id === A) {
        aAttempts++;
        if (aAttempts === 1) throw new TypeError("Failed to fetch");
      }
      return { id: data.id };
    });
    server.addMarker.mockImplementation(async ({ data }: { data: { sessionId: string } }) => {
      log.push(`marker:${data.sessionId}`);
      return { id: "marker-id" };
    });
    ai.answerQuestion.mockImplementation(async () => {
      log.push("answer");
      return { questionId: "q", status: "yes", issueId: null, replayed: false };
    });

    const aCreate = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    const aMarker = await enqueueOutbox({
      sessionId: A,
      kind: "marker.add",
      payload: { atMs: 1200 },
    });
    const aAnswer = await enqueueOutbox({
      sessionId: A,
      kind: "question.answer",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
      payload: { questionId: "44444444-4444-4444-8444-444444444444", verdict: "yes" },
    });
    const bCreate = await enqueueOutbox({
      sessionId: B,
      kind: "session.create",
      payload: { title: "Second" },
    });
    const bMarker = await enqueueOutbox({
      sessionId: B,
      kind: "marker.add",
      payload: { atMs: 500 },
    });

    await flushOutbox();
    // Session B continues while session A is retrying; A's marker and answer wait.
    expect(log).toEqual([`create:${A}`, `create:${B}`, `marker:${B}`]);
    expect(server.addMarker).toHaveBeenCalledWith({
      data: { sessionId: B, atMs: 500, clientKey: bMarker.idempotencyKey },
    });
    expect(ai.answerQuestion).not.toHaveBeenCalled();
    const afterFirst = await listOutbox(A);
    expect(afterFirst.map((item) => item.kind)).toEqual([
      "session.create",
      "marker.add",
      "question.answer",
    ]);
    expect(afterFirst[0]).toMatchObject({
      attempts: 1,
      state: "pending",
      errorKind: "retryable",
    });
    expect(afterFirst[0]?.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(afterFirst[1]?.attempts).toBe(0);
    expect(afterFirst[2]?.attempts).toBe(0);
    expect(await listOutbox(B)).toEqual([]);

    // Flushing again before the backoff expires does nothing for A.
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(2);

    // Once due again, A succeeds in strict order with the same idempotency keys.
    await updateOutboxItem(aCreate.seq!, { nextAttemptAt: Date.now() - 1 });
    await flushOutbox();
    expect(log).toEqual([
      `create:${A}`,
      `create:${B}`,
      `marker:${B}`,
      `create:${A}`,
      `marker:${A}`,
      "answer",
    ]);
    expect(server.addMarker).toHaveBeenLastCalledWith({
      data: { sessionId: A, atMs: 1200, clientKey: aMarker.idempotencyKey },
    });
    expect(ai.answerQuestion).toHaveBeenCalledWith({
      data: {
        questionId: "44444444-4444-4444-8444-444444444444",
        verdict: "yes",
        clientKey: aAnswer.idempotencyKey,
      },
    });
    expect(await listOutbox(A)).toEqual([]);
  });

  it("marks a failed session creation permanently and blocks its dependents clearly", async () => {
    server.createSession.mockRejectedValueOnce(
      errorWith({ name: "ZodError", issues: [] }, "Invalid input"),
    );
    const create = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Bad" },
    });
    const marker = await enqueueOutbox({
      sessionId: A,
      kind: "marker.add",
      payload: { atMs: 100 },
    });
    const answer = await enqueueOutbox({
      sessionId: A,
      kind: "question.answer",
      idempotencyKey: "55555555-3333-4333-8333-333333333333",
      payload: { questionId: "44444444-4444-4444-8444-444444444444", verdict: "no" },
    });

    await flushOutbox();
    const items = await listOutbox(A);
    expect(items.find((item) => item.seq === create.seq)).toMatchObject({
      state: "failed",
      errorKind: "permanent",
      lastError: "Invalid input",
    });
    expect(items.find((item) => item.seq === marker.seq)).toMatchObject({
      state: "failed",
      errorKind: "blocked",
    });
    expect(items.find((item) => item.seq === answer.seq)).toMatchObject({
      state: "failed",
      errorKind: "blocked",
    });
    expect(server.addMarker).not.toHaveBeenCalled();
    expect(ai.answerQuestion).not.toHaveBeenCalled();

    // Permanent failures are not retried forever.
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(1);

    // A manual retry revives the session and its blocked dependents with the same keys.
    server.createSession.mockResolvedValueOnce({ id: A });
    server.addMarker.mockResolvedValueOnce({ id: "marker-id" });
    ai.answerQuestion.mockResolvedValueOnce({
      questionId: "44444444-4444-4444-8444-444444444444",
      status: "no",
      issueId: null,
      replayed: false,
    });
    await markOutboxForRetry(create.seq!);
    await flushOutbox();
    expect(server.addMarker).toHaveBeenCalledWith({
      data: { sessionId: A, atMs: 100, clientKey: marker.idempotencyKey },
    });
    expect(ai.answerQuestion).toHaveBeenCalledWith({
      data: {
        questionId: "44444444-4444-4444-8444-444444444444",
        verdict: "no",
        clientKey: answer.idempotencyKey,
      },
    });
    expect(await listOutbox(A)).toEqual([]);
  });

  it("keeps a permanent marker failure from blocking the rest of the queue", async () => {
    server.createSession.mockResolvedValue({ id: A });
    server.addMarker
      .mockRejectedValueOnce(errorWith({ statusCode: 400 }, "Invalid input"))
      .mockResolvedValueOnce({ id: "ok" });
    ai.answerQuestion.mockResolvedValue({
      questionId: "44444444-4444-4444-8444-444444444444",
      status: "yes",
      issueId: null,
      replayed: false,
    });
    await enqueueOutbox({ sessionId: A, kind: "session.create", payload: { title: "x" } });
    const bad = await enqueueOutbox({
      sessionId: A,
      kind: "marker.add",
      payload: { atMs: 100 },
    });
    await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 200 } });
    await enqueueOutbox({
      sessionId: A,
      kind: "question.answer",
      payload: { questionId: "44444444-4444-4444-8444-444444444444", verdict: "yes" },
    });

    await flushOutbox();
    const left = await listOutbox(A);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ seq: bad.seq, state: "failed", errorKind: "permanent" });
    expect(server.addMarker).toHaveBeenCalledTimes(2);
    expect(ai.answerQuestion).toHaveBeenCalledTimes(1);

    await flushOutbox();
    expect(server.addMarker).toHaveBeenCalledTimes(2);

    await discardOutboxEntry(bad.seq!);
    expect(await listOutbox(A)).toEqual([]);
  });

  it("pauses pending items on 401 until re-auth instead of failing them", async () => {
    server.createSession
      .mockRejectedValueOnce(errorWith({ statusCode: 401 }, "Unauthorized"))
      .mockResolvedValue({ id: A });
    server.createSession.mockResolvedValueOnce({ id: B });
    const create = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "x" },
    });
    await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 10 } });
    await enqueueOutbox({ sessionId: B, kind: "session.create", payload: { title: "y" } });

    await flushOutbox();
    const items = await listOutbox(A);
    expect(items[0]).toMatchObject({
      state: "pending",
      errorKind: "auth",
      lastError: "Sign in again to sync.",
    });
    // Following items in the same session are auth-paused too, not enabled no-ops.
    expect(items[1]).toMatchObject({
      state: "pending",
      errorKind: "auth",
      lastError: "Sign in again to sync.",
    });
    expect(await listOutbox(B)).toEqual([]);
    expect(server.createSession).toHaveBeenCalledTimes(2);

    // Still paused: normal flushes do not retry it.
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(2);

    // A change queued after the 401 is also annotated as auth-paused.
    const late = await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 20 } });
    await flushOutbox();
    expect(server.addMarker).not.toHaveBeenCalled();
    expect((await listOutbox(A)).find((item) => item.seq === late.seq)).toMatchObject({
      state: "pending",
      errorKind: "auth",
    });

    await markOutboxForRetry(create.seq!);
    await flushOutbox();
    expect(server.addMarker).toHaveBeenCalledTimes(2);
    expect(await listOutbox(A)).toEqual([]);
  });

  it("classifies failures and caps exponential backoff", () => {
    expect(classifyOutboxFailure(new TypeError("Failed to fetch"))).toBe("retryable");
    expect(classifyOutboxFailure(new Error("offline"))).toBe("retryable");
    expect(classifyOutboxFailure(errorWith({ statusCode: 500 }))).toBe("retryable");
    expect(classifyOutboxFailure(errorWith({ statusCode: 408 }))).toBe("retryable");
    expect(classifyOutboxFailure(errorWith({ statusCode: 429 }))).toBe("retryable");
    expect(classifyOutboxFailure(errorWith({ statusCode: 400 }))).toBe("permanent");
    expect(classifyOutboxFailure(errorWith({ statusCode: 404 }))).toBe("permanent");
    expect(classifyOutboxFailure(errorWith({ statusCode: 409 }))).toBe("permanent");
    expect(classifyOutboxFailure(errorWith({ statusCode: 422 }))).toBe("permanent");
    expect(classifyOutboxFailure(errorWith({ name: "ZodError", issues: [] }))).toBe("permanent");
    expect(classifyOutboxFailure(errorWith({ statusCode: 401 }))).toBe("auth");
    expect(classifyOutboxFailure(errorWith({ statusCode: 403 }))).toBe("auth");
    expect(classifyOutboxFailure(new Error("Session not found"))).toBe("permanent");
    expect(classifyOutboxFailure(new Error("Unauthorized"))).toBe("auth");
    // TanStack serializes only the message: Zod validation must still be permanent.
    expect(
      classifyOutboxFailure(new Error("Too big: expected string to have <=500 characters")),
    ).toBe("permanent");
    expect(classifyOutboxFailure(new Error("Invalid UUID"))).toBe("permanent");
    expect(classifyOutboxFailure(new Error("invalid_format"))).toBe("permanent");
    expect(
      classifyOutboxFailure(
        new Error(JSON.stringify([{ code: "too_small", path: ["title"], message: "Too small" }])),
      ),
    ).toBe("permanent");

    expect(outboxRetryDelay(1)).toBe(2000);
    expect(outboxRetryDelay(2)).toBe(4000);
    expect(outboxRetryDelay(3)).toBe(8000);
    expect(outboxRetryDelay(20)).toBe(60_000);
  });

  it("fails invalid queued payloads permanently without sending them", async () => {
    server.createSession.mockResolvedValue({ id: A });
    const longTitle = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "x".repeat(501) },
    });
    const marker = await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 10 } });
    const badUuid = await enqueueOutbox({
      sessionId: B,
      kind: "question.answer",
      idempotencyKey: "66666666-3333-4333-8333-333333333333",
      payload: { questionId: "not-a-uuid", verdict: "yes" },
    });
    await enqueueOutbox({
      sessionId: B,
      kind: "session.create",
      payload: { title: "Valid" },
    });
    // Ordering means B's create must sync before B's answer; make it succeed but keep answer bad.
    server.createSession.mockImplementation(async ({ data }: { data: { id: string } }) => ({
      id: data.id,
    }));

    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(1);
    expect(server.createSession).toHaveBeenCalledWith({
      data: {
        id: B,
        title: "Valid",
        brief: "",
        language: "en",
        surface: null,
      },
    });
    const aItems = await listOutbox(A);
    expect(aItems.find((item) => item.seq === longTitle.seq)).toMatchObject({
      state: "failed",
      errorKind: "permanent",
      lastError: "The session title is too long",
    });
    expect(aItems.find((item) => item.seq === marker.seq)).toMatchObject({
      state: "failed",
      errorKind: "blocked",
    });
    const bItems = await listOutbox(B);
    expect(bItems.find((item) => item.seq === badUuid.seq)).toMatchObject({
      state: "failed",
      errorKind: "permanent",
      lastError: "A question answer needs a question and verdict",
    });
    expect(ai.answerQuestion).not.toHaveBeenCalled();
  });

  it("retrying a blocked dependent retries its failed session.create parent", async () => {
    server.createSession.mockRejectedValueOnce(
      errorWith({ name: "ZodError", issues: [] }, "Invalid input"),
    );
    const create = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    const marker = await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 10 } });
    await flushOutbox();
    expect((await listOutbox(A)).every((item) => item.state === "failed")).toBe(true);

    server.createSession.mockResolvedValueOnce({ id: A });
    server.addMarker.mockResolvedValueOnce({ id: "marker-id" });
    await markOutboxForRetry(marker.seq!);
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(2);
    expect(server.addMarker).toHaveBeenCalledWith({
      data: { sessionId: A, atMs: 10, clientKey: marker.idempotencyKey },
    });
    expect(create.seq).toBeTruthy();
    expect(await listOutbox(A)).toEqual([]);
  });

  it("ensures the session exists before returning created, waiting or failed", async () => {
    await saveRecording(recording(A));
    await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });

    online = false;
    expect(await ensureSessionCreated(A)).toEqual({
      status: "waiting",
      error: "Waiting for a connection.",
    });
    expect(server.createSession).not.toHaveBeenCalled();

    online = true;
    server.createSession.mockResolvedValueOnce({ id: A });
    expect(await ensureSessionCreated(A)).toEqual({ status: "created" });
    expect((await getRecording(A))?.sessionCreated).toBe(true);
    expect(await listOutbox(A)).toEqual([]);

    // Old recordings without outbox metadata are already on the server.
    expect(await ensureSessionCreated(B)).toEqual({ status: "created" });
  });

  it("discards a pending session creation together with its local recording, pieces and jobs", async () => {
    await saveRecording(recording(A));
    await saveJob({
      sessionId: A,
      kind: "picture",
      atMs: 10,
      full: new Blob(["shot"]),
      crop: null,
      cropRegion: null,
    });
    const create = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    await enqueueOutbox({ sessionId: A, kind: "marker.add", payload: { atMs: 10 } });

    await discardOutboxEntry(create.seq!);
    expect(await getRecording(A)).toBeUndefined();
    expect(await countJobs(A)).toBe(0);
    expect(await listJobs(A)).toEqual([]);
    expect(await listOutbox(A)).toEqual([]);
    await clearOutbox(A);
  });
});
