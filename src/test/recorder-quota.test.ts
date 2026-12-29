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
const pieceControl = vi.hoisted(() => ({
  calls: 0,
  failFrom: Number.POSITIVE_INFINITY,
  stored: 0,
  error: null as unknown,
}));

vi.mock("@/lib/ai.functions", () => ai);
vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/recorder/finalise", () => finalise);
vi.mock("@/lib/recorder/local-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recorder/local-store")>();
  return {
    ...actual,
    savePiece: vi.fn(async (piece: Parameters<typeof actual.savePiece>[0]) => {
      pieceControl.calls++;
      if (pieceControl.calls >= pieceControl.failFrom) {
        throw (
          pieceControl.error ??
          new DOMException("The quota has been exceeded.", "QuotaExceededError")
        );
      }
      pieceControl.stored++;
      return actual.savePiece(piece);
    }),
  };
});

import {
  RecorderController,
  isQuotaExceededError,
  type RecorderState,
} from "@/lib/recorder/controller";
import {
  closeLocalStore,
  getRecording,
  readPieces,
  saveRecording,
} from "@/lib/recorder/local-store";
import { clearRecording } from "@/lib/recorder/local-store";

const SESSION = "11111111-2222-4333-8444-555555555555";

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

interface Internals {
  state: RecorderState;
  recorders: FakeMediaRecorder[];
  clock: { start(now: number): void };
  record(
    sessionId: string,
    info: { id: string; kind: "video"; label: string },
    stream: unknown,
  ): FakeMediaRecorder;
}

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200 })),
  );
  pieceControl.calls = 0;
  pieceControl.failFrom = Number.POSITIVE_INFINITY;
  pieceControl.stored = 0;
  pieceControl.error = null;
  server.setSessionStatus.mockClear();
  finalise.finaliseRecording.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await clearRecording(SESSION).catch(() => undefined);
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("quota-aware recording stop", () => {
  it("recognises quota errors", () => {
    expect(isQuotaExceededError(new DOMException("full", "QuotaExceededError"))).toBe(true);
    expect(
      isQuotaExceededError(Object.assign(new Error("x"), { name: "QuotaExceededError" })),
    ).toBe(true);
    expect(isQuotaExceededError(new Error("other"))).toBe(false);
  });

  it("stops recording, keeps written pieces and blocks on a quota error", async () => {
    await saveRecording({
      sessionId: SESSION,
      title: "Quota test",
      startedAt: 1,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
      details: {
        title: "Quota test",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
      state: "recording",
      durationMs: 0,
      updatedAt: 1,
      activeTabId: "tab-test",
      heartbeatAt: Date.now(),
      lastSeq: {},
      lastError: null,
      progress: null,
      backupFailures: 0,
    });
    const problems: string[] = [];
    const controller = new RecorderController((message) => problems.push(message));
    const internals = controller as unknown as Internals;
    internals.clock.start(performance.now());
    internals.state = { ...controller.getState(), phase: "recording", sessionId: SESSION };
    const recorder = internals.record(
      SESSION,
      { id: "video", kind: "video", label: "Screen recording" },
      {},
    );
    internals.recorders = [recorder];

    // First piece is written, second one hits the storage quota.
    pieceControl.failFrom = 2;
    recorder.start();
    recorder.emit("dataavailable", new Blob(["first piece"]));
    recorder.emit("dataavailable", new Blob(["second piece"]));
    // A second stop attempt must not overwrite the blocked state.
    await controller.stop();

    await vi.waitFor(() => expect(controller.getState().phase).toBe("storage-full"));
    await vi.waitFor(() => expect(problems).toHaveLength(1));

    expect(controller.getState().storageError).toContain("out of storage space");
    expect(controller.isActive()).toBe(false);
    expect(recorder.state).toBe("inactive");
    expect(pieceControl.stored).toBe(1);
    expect(pieceControl.calls).toBe(2);
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    expect(server.setSessionStatus).toHaveBeenCalledWith({
      data: { sessionId: SESSION, status: "processing", durationMs: expect.any(Number) },
    });

    const pieces = await readPieces(SESSION, "video");
    expect(pieces).toHaveLength(1);
    expect(await pieces[0]?.text()).toBe("first piece");
    const stored = await getRecording(SESSION);
    expect(stored?.state).toBe("quota-error");
    expect(stored?.lastError).toContain("out of storage space");

    // Calling stop again after it stopped is harmless and does not clear pieces.
    await controller.stop();
    expect(controller.getState().phase).toBe("storage-full");
    expect(await readPieces(SESSION, "video")).toHaveLength(1);
  });

  it.each([
    {
      label: "quota",
      error: new DOMException("The quota has been exceeded.", "QuotaExceededError"),
      kind: "quota",
      state: "quota-error",
    },
    {
      label: "storage",
      error: new Error("Storage write refused"),
      kind: "storage",
      state: "failed",
    },
  ])(
    "classifies a final flush failure during normal stop as $label",
    async ({ error, kind, state }) => {
      await saveRecording({
        sessionId: SESSION,
        title: "Final flush test",
        startedAt: 1,
        tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
        details: {
          title: "Final flush test",
          brief: "",
          language: "en",
          surface: null,
          spokenQuestions: false,
        },
        state: "recording",
        durationMs: 0,
        updatedAt: 1,
        activeTabId: "tab-test",
        heartbeatAt: Date.now(),
        lastSeq: {},
        lastError: null,
        progress: null,
        backupFailures: 0,
      });
      const controller = new RecorderController(() => undefined);
      const internals = controller as unknown as Internals;
      internals.clock.start(performance.now());
      internals.state = { ...controller.getState(), phase: "recording", sessionId: SESSION };
      const recorder = internals.record(
        SESSION,
        { id: "video", kind: "video", label: "Screen recording" },
        {},
      );
      internals.recorders = [recorder];
      recorder.start();
      const originalStop = recorder.stop.bind(recorder);
      recorder.stop = () => {
        recorder.emit("dataavailable", new Blob(["final piece"]));
        originalStop();
      };
      pieceControl.error = error;
      pieceControl.failFrom = 1;

      await controller.stop();
      expect(controller.getState().phase).toBe("storage-full");
      expect(controller.getState().storageKind).toBe(kind);
      expect((await getRecording(SESSION))?.state).toBe(state);
      expect(controller.getState().storageError).toContain(
        kind === "quota" ? "out of storage space" : "could not be saved",
      );
    },
  );

  it("distinguishes a non-quota piece failure from a full browser", async () => {
    await saveRecording({
      sessionId: SESSION,
      title: "Storage test",
      startedAt: 1,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
      details: {
        title: "Storage test",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
      state: "recording",
      durationMs: 0,
      updatedAt: 1,
      activeTabId: "tab-test",
      heartbeatAt: Date.now(),
      lastSeq: {},
      lastError: null,
      progress: null,
      backupFailures: 0,
    });
    const problems: string[] = [];
    const controller = new RecorderController((message) => problems.push(message));
    const internals = controller as unknown as Internals;
    internals.clock.start(performance.now());
    internals.state = { ...controller.getState(), phase: "recording", sessionId: SESSION };
    const recorder = internals.record(
      SESSION,
      { id: "video", kind: "video", label: "Screen recording" },
      {},
    );
    internals.recorders = [recorder];
    pieceControl.error = new Error("Storage write refused");
    pieceControl.failFrom = 1;
    recorder.start();
    recorder.emit("dataavailable", new Blob(["piece"]));

    await vi.waitFor(() => expect(controller.getState().phase).toBe("storage-full"));
    expect(controller.getState().storageKind).toBe("storage");
    expect(controller.getState().storageError).not.toContain("out of storage space");
    expect((await getRecording(SESSION))?.state).toBe("failed");
    await controller.dispose();
  });

  it("keeps the quota failure kind when a manual retry of a quota-error recording fails", async () => {
    await saveRecording({
      sessionId: SESSION,
      title: "Quota retry",
      startedAt: 1,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
      details: {
        title: "Quota retry",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
      state: "quota-error",
      durationMs: 1000,
      updatedAt: 1,
      activeTabId: null,
      heartbeatAt: null,
      lastSeq: {},
      lastError:
        "This browser ran out of storage space. The recording was stopped and what was saved is kept in this browser.",
      progress: null,
      backupFailures: 0,
    });
    finalise.finaliseRecording.mockRejectedValueOnce(new Error("The recording could not be read"));
    const controller = new RecorderController(() => undefined);
    const internals = controller as unknown as Internals;
    internals.state = { ...controller.getState(), phase: "storage-full", sessionId: SESSION };
    (controller as unknown as { quotaFailed: boolean }).quotaFailed = true;
    await controller.save();
    expect(controller.getState().phase).toBe("storage-full");
    expect(controller.getState().storageKind).toBe("quota");
    expect(controller.getState().storageError).toMatch(/out of (storage )?space/);
    expect((await getRecording(SESSION))?.state).toBe("quota-error");
    await controller.dispose();
  });
});
