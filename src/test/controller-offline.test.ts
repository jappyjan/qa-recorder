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
const server = vi.hoisted(() => ({
  createSession: vi.fn(),
  addMarker: vi.fn(),
  getLiveState: vi.fn(),
  setSessionStatus: vi.fn(async () => undefined),
}));
const finalise = vi.hoisted(() => ({ finaliseRecording: vi.fn() }));
const storeControl = vi.hoisted(() => ({ failEnqueue: false }));

vi.mock("@/lib/ai.functions", () => ai);
vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/recorder/finalise", () => finalise);
vi.mock("@/lib/recorder/local-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recorder/local-store")>();
  return {
    ...actual,
    enqueueOutbox: vi.fn(async (input: Parameters<typeof actual.enqueueOutbox>[0]) => {
      if (storeControl.failEnqueue) {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      return actual.enqueueOutbox(input);
    }),
  };
});

import {
  RecorderController,
  type RecorderState,
  type SessionDetails,
} from "@/lib/recorder/controller";
import {
  clearOutbox,
  clearRecording,
  closeLocalStore,
  getLockLease,
  getRecording,
  listOutbox,
  listRecordings,
  readPieces,
  updateRecording,
} from "@/lib/recorder/local-store";
import { AUTH_EXPIRED_EVENT } from "@/lib/auth-errors";
import { sessionLockName } from "@/lib/recorder/locks";
import { requestOutboxFlush } from "@/lib/recorder/recovery";
import type { Question } from "@/lib/domain";

const DETAILS: SessionDetails = {
  title: "Offline checkout",
  brief: "Guest checkout works",
  language: "other",
  spokenQuestions: false,
};

let online = false;

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state: "inactive" | "recording" | "paused" = "inactive";
  private handlers = new Map<string, ((event: { data: Blob | undefined }) => void)[]>();
  constructor(
    public stream: unknown,
    public options: unknown,
  ) {}
  addEventListener(type: string, listener: (event: { data: Blob | undefined }) => void) {
    const list = this.handlers.get(type) ?? [];
    list.push(listener);
    this.handlers.set(type, list);
  }
  emit(type: string, data?: Blob) {
    for (const listener of this.handlers.get(type) ?? []) listener({ data });
  }
  start() {
    this.state = "recording";
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.emit("stop");
  }
}

class FakeMediaStream {
  constructor(public readonly tracks: unknown[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((track) => Boolean((track as { video?: boolean }).video));
  }
  getAudioTracks() {
    return [];
  }
}

class FakeWorker {
  addEventListener() {}
  removeEventListener() {}
  postMessage() {}
  terminate() {}
}

class FakeTrackProcessor {
  readable = new ReadableStream();
  constructor(public init: { track: unknown }) {}
}

class FakeAudioContext {
  sampleRate = 48_000;
  state = "running";
  createMediaStreamDestination() {
    return { stream: new FakeMediaStream() };
  }
  createMediaStreamSource() {
    return { connect() {} };
  }
  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }
  createAnalyser() {
    return { fftSize: 0, getFloatTimeDomainData() {} };
  }
  async resume() {}
  async close() {}
}

function fakeTrack(): Record<string, unknown> {
  const track: Record<string, unknown> = {
    video: true,
    contentHint: "",
    addEventListener() {},
    getSettings: () => ({ displaySurface: "window" }),
    stop() {},
  };
  track["clone"] = () => fakeTrack();
  return track;
}

function attachScreen(controller: RecorderController) {
  const stream = new FakeMediaStream([fakeTrack()]);
  const internals = controller as unknown as { state: RecorderState };
  internals.state = {
    ...controller.getState(),
    screen: { stream: stream as unknown as MediaStream, surface: "window", hasAudio: false },
  };
}

const question = (sessionId: string): Question => ({
  id: "44444444-4444-4444-8444-444444444444",
  session_id: sessionId,
  question: "Is this broken?",
  candidate: {},
  at_ms: 500,
  region: null,
  screenshot_path: null,
  status: "open",
  answer: "",
  issue_id: null,
  answered_by: "user",
  issue_created: false,
  created_at: "2026-01-01T00:00:00.000Z",
});

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  online = false;
  vi.stubGlobal("navigator", {
    get onLine() {
      return online;
    },
  });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("MediaStreamTrackProcessor", FakeTrackProcessor);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200 })),
  );
  server.createSession.mockReset();
  server.addMarker.mockReset();
  server.getLiveState.mockReset();
  ai.answerQuestion.mockReset();
  ai.summarise.mockReset();
  ai.checkMoment.mockReset();
  finalise.finaliseRecording.mockReset();
  storeControl.failEnqueue = false;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(
    (await listRecordings().catch(() => [])).map((recording) =>
      clearRecording(recording.sessionId),
    ),
  );
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("offline recording start, marks and answers", () => {
  it("starts offline with a client UUID and durable outbox, queues marks/answers and syncs in order", async () => {
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await controller.start(DETAILS);

    const state = controller.getState();
    expect(state.phase).toBe("recording");
    const sessionId = state.sessionId!;
    expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(server.createSession).not.toHaveBeenCalled();

    const recording = await getRecording(sessionId);
    expect(recording).toMatchObject({
      sessionId,
      title: DETAILS.title,
      state: "recording",
      sessionCreated: false,
      details: {
        title: DETAILS.title,
        brief: DETAILS.brief,
        language: DETAILS.language,
        surface: "window",
      },
    });
    const create = (await listOutbox(sessionId))[0];
    expect(create).toMatchObject({
      kind: "session.create",
      idempotencyKey: sessionId,
      payload: {
        title: DETAILS.title,
        brief: DETAILS.brief,
        language: DETAILS.language,
        surface: "window",
      },
    });

    // Marking offline resolves optimistically and leaves a durable marker item.
    await controller.mark();
    expect(controller.getState().marks).toBe(1);
    expect(server.addMarker).not.toHaveBeenCalled();
    const marker = (await listOutbox(sessionId)).find((item) => item.kind === "marker.add");
    expect(marker).toMatchObject({
      kind: "marker.add",
      idempotencyKey: expect.any(String),
      payload: { atMs: expect.any(Number) },
    });
    expect(marker?.idempotencyKey).not.toBe(sessionId);

    // Answering removes the question immediately and does not come back on refresh.
    const open = question(sessionId);
    (controller as unknown as { state: RecorderState }).state = {
      ...controller.getState(),
      questions: [open],
    };
    await controller.answer(open.id, "yes");
    expect(controller.getState().questions).toEqual([]);
    const answer = (await listOutbox(sessionId)).find((item) => item.kind === "question.answer");
    expect(answer).toMatchObject({
      kind: "question.answer",
      payload: { questionId: open.id, verdict: "yes" },
    });
    expect(ai.answerQuestion).not.toHaveBeenCalled();

    // Even if a live refresh still returns the question, the pending answer hides it.
    server.getLiveState.mockResolvedValue({ issues: [], questions: [open] });
    online = true;
    await (controller as unknown as { refresh(): Promise<void> }).refresh();
    expect(controller.getState().questions).toEqual([]);
    online = false;

    // Going back online syncs strictly in order: create -> marker -> answer.
    online = true;
    const order: string[] = [];
    server.createSession.mockImplementation(async () => {
      order.push("create");
      return { id: sessionId };
    });
    server.addMarker.mockImplementation(async () => {
      order.push("marker");
      return { id: "marker-id" };
    });
    ai.answerQuestion.mockImplementation(async () => {
      order.push("answer");
      return { questionId: open.id, status: "yes", issueId: null, replayed: false };
    });
    await requestOutboxFlush();
    expect(order).toEqual(["create", "marker", "answer"]);
    expect(server.createSession).toHaveBeenCalledWith({
      data: {
        id: sessionId,
        title: DETAILS.title,
        brief: DETAILS.brief,
        language: DETAILS.language,
        surface: "window",
      },
    });
    expect(server.addMarker).toHaveBeenCalledWith({
      data: {
        sessionId,
        atMs: expect.any(Number),
        clientKey: marker?.idempotencyKey,
      },
    });
    expect(ai.answerQuestion).toHaveBeenCalledWith({
      data: { questionId: open.id, verdict: "yes", clientKey: answer?.idempotencyKey },
    });
    expect(await listOutbox(sessionId)).toEqual([]);
    expect((await getRecording(sessionId))?.sessionCreated).toBe(true);
    await clearOutbox(sessionId);
    controller.dispose();
  });

  it("fails the local start cleanly when durable IndexedDB writes fail", async () => {
    storeControl.failEnqueue = true;
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await expect(controller.start(DETAILS)).rejects.toThrow();
    expect(controller.getState().phase).toBe("setup");
    expect(await listRecordings()).toEqual([]);
    expect(await listOutbox()).toEqual([]);
    expect(server.createSession).not.toHaveBeenCalled();

    // A failed mark reverts its optimistic count; a failed answer restores the question.
    storeControl.failEnqueue = false;
    await controller.start(DETAILS);
    const sessionId = controller.getState().sessionId!;
    storeControl.failEnqueue = true;
    await expect(controller.mark()).rejects.toThrow();
    expect(controller.getState().marks).toBe(0);
    expect((await listOutbox(sessionId)).filter((item) => item.kind === "marker.add")).toEqual([]);

    const open = question(sessionId);
    (controller as unknown as { state: RecorderState }).state = {
      ...controller.getState(),
      questions: [open],
    };
    await expect(controller.answer(open.id, "yes")).rejects.toThrow();
    expect(controller.getState().questions.map((item) => item.id)).toEqual([open.id]);
    controller.dispose();
  });

  it("starts a fresh session offline even while an older local recording is pending", async () => {
    const first = new RecorderController(() => undefined);
    attachScreen(first);
    await first.start(DETAILS);
    const firstId = first.getState().sessionId!;

    const second = new RecorderController(() => undefined);
    attachScreen(second);
    await second.start({ ...DETAILS, title: "Second offline session" });
    const secondId = second.getState().sessionId!;

    expect(secondId).not.toBe(firstId);
    const recordings = await listRecordings();
    expect(recordings.map((item) => item.sessionId).sort()).toEqual([firstId, secondId].sort());
    const outbox = await listOutbox();
    expect(outbox.filter((item) => item.kind === "session.create")).toHaveLength(2);
    expect((await getRecording(firstId))?.title).toBe(DETAILS.title);
    expect((await getRecording(secondId))?.title).toBe("Second offline session");
    first.dispose();
    second.dispose();
  });

  it("does not send video part backups before the server session exists", async () => {
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await controller.start(DETAILS);
    const sessionId = controller.getState().sessionId!;
    const fetchMock = vi.fn(async (_input: unknown) => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const recorder = (
      controller as unknown as { record(...args: unknown[]): FakeMediaRecorder }
    ).record(
      sessionId,
      { id: "video", kind: "video", label: "Screen recording" },
      new FakeMediaStream(),
    );
    recorder.start();
    recorder.emit("dataavailable", new Blob(["piece"]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The piece itself may still be written, but no part backup is PUT while unsynced.
    const putCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/parts/"));
    expect(putCalls).toEqual([]);
    expect(controller.getState().backupWarning).toBeNull();
    await controller.dispose();
  });

  it("waits for final recorder data and writes before releasing ownership on dispose", async () => {
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await controller.start(DETAILS);
    const sessionId = controller.getState().sessionId!;
    const internals = controller as unknown as {
      recorders: FakeMediaRecorder[];
    };
    const recorder = internals.recorders[0]!;
    const originalStop = recorder.stop.bind(recorder);
    recorder.stop = () => {
      recorder.emit("dataavailable", new Blob(["final piece"]));
      originalStop();
    };
    recorder.emit("dataavailable", new Blob(["first piece"]));

    await controller.dispose();
    expect(recorder.state).toBe("inactive");
    const stored = await getRecording(sessionId);
    expect(stored?.state).toBe("stopped");
    expect(stored?.activeTabId).toBeNull();
    const pieces = await readPieces(sessionId, "video");
    expect(pieces.map((piece) => piece.size)).toEqual([11, 11]);
    const texts = await Promise.all(pieces.map((piece) => piece.text()));
    expect(texts).toEqual(["first piece", "final piece"]);
    // The recording stays local and queued for recovery, not discarded.
    expect((await listOutbox(sessionId)).some((item) => item.kind === "session.create")).toBe(true);
  });

  it("recreates a live AI pipeline after dispose (StrictMode-safe)", async () => {
    const controller = new RecorderController(() => undefined);
    const internals = controller as unknown as {
      getPipeline(): {
        dispose(): void;
        add(job: unknown): Promise<void>;
      };
    };
    const first = internals.getPipeline();
    first.dispose();
    await controller.dispose();
    const second = internals.getPipeline();
    expect(second).not.toBe(first);
    ai.checkMoment.mockResolvedValue({ ok: true });
    await second.add({
      sessionId: "11111111-2222-4333-8444-555555555555",
      kind: "picture",
      atMs: 1000,
      full: new Blob(["image"]),
      crop: null,
      cropRegion: null,
    });
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
  });

  it("keeps ownership and avoids concurrent scans when disposed while saving", async () => {
    finalise.finaliseRecording.mockReset();
    const gate = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    })();
    finalise.finaliseRecording.mockImplementation(async (sessionId: string) => {
      await gate.promise;
      await clearRecording(sessionId);
    });
    ai.summarise.mockResolvedValue({ ok: true });
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await controller.start(DETAILS);
    const sessionId = controller.getState().sessionId!;
    online = true;
    server.createSession.mockResolvedValue({ id: sessionId });

    const stopping = controller.stop();
    await vi.waitFor(() => expect(finalise.finaliseRecording).toHaveBeenCalledTimes(1));
    expect(await getLockLease(sessionLockName(sessionId))).toBeDefined();

    const disposing = controller.dispose();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(finalise.finaliseRecording).toHaveBeenCalledTimes(1);
    expect(await getLockLease(sessionLockName(sessionId))).toBeDefined();
    expect((await getRecording(sessionId))?.activeTabId).toBeTruthy();

    gate.resolve();
    await stopping;
    await disposing;
    expect(finalise.finaliseRecording).toHaveBeenCalledTimes(1);
    expect(await getLockLease(sessionLockName(sessionId))).toBeUndefined();
    expect((await getRecording(sessionId))?.activeTabId ?? null).toBeNull();
  });

  it("reports auth expiry when finishChecks cannot write the summary", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const expired = vi.fn();
    target.addEventListener(AUTH_EXPIRED_EVENT, expired);
    const controller = new RecorderController(() => undefined);
    const internals = controller as unknown as {
      state: RecorderState;
      finishChecks(sessionId: string): Promise<void>;
    };
    const sessionId = "11111111-2222-4333-8444-555555555555";
    internals.state = { ...controller.getState(), phase: "saving", sessionId };
    ai.summarise.mockRejectedValueOnce(new Error("Unauthorized"));
    await internals.finishChecks(sessionId);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(controller.getState().problem).toBe("auth");

    ai.summarise.mockResolvedValueOnce({ ok: false, problem: "auth" });
    await internals.finishChecks(sessionId);
    expect(expired).toHaveBeenCalledTimes(2);
    expect(controller.getState().problem).toBe("auth");
  });

  it("reports auth expiry when a piece backup receives 401", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const expired = vi.fn();
    target.addEventListener(AUTH_EXPIRED_EVENT, expired);
    const controller = new RecorderController(() => undefined);
    attachScreen(controller);
    await controller.start(DETAILS);
    const sessionId = controller.getState().sessionId!;
    await updateRecording(sessionId, (current) => ({ ...current, sessionCreated: true }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401 })),
    );
    const internals = controller as unknown as {
      backupPart(sessionId: string, path: string, data: Blob): Promise<void>;
    };
    await internals.backupPart(sessionId, `${sessionId}/parts/000000.webm`, new Blob(["part"]));
    expect(expired).toHaveBeenCalledTimes(1);
    expect(controller.getState().backupWarning).toContain("Sign in again");
    await controller.dispose();
  });
});
