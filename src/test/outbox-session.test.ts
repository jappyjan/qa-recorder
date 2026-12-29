// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  createSession: vi.fn(),
  addMarker: vi.fn(),
}));
const ai = vi.hoisted(() => ({ answerQuestion: vi.fn() }));
const storeControl = vi.hoisted(() => ({ failSessionCreatedWrite: false }));

vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/ai.functions", () => ai);
vi.mock("@/lib/recorder/local-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recorder/local-store")>();
  return {
    ...actual,
    updateRecording: async (
      sessionId: string,
      update: Parameters<typeof actual.updateRecording>[1],
    ) => {
      if (storeControl.failSessionCreatedWrite) {
        const current = await actual.getRecording(sessionId);
        if (
          current &&
          current.sessionCreated === false &&
          update(current).sessionCreated === true
        ) {
          throw new Error("Browser storage failed");
        }
      }
      return actual.updateRecording(sessionId, update);
    },
  };
});

import { ensureSessionCreated, flushOutbox, markOutboxForRetry } from "@/lib/recorder/outbox";
import {
  closeLocalStore,
  enqueueOutbox,
  getRecording,
  listOutbox,
  saveRecording,
} from "@/lib/recorder/local-store";

const A = "11111111-1111-4111-8111-111111111111";

const recording = () => ({
  sessionId: A,
  title: "Offline recording",
  startedAt: 1,
  tracks: [{ id: "video", kind: "video" as const, label: "Screen recording" }],
  details: {
    title: "Offline recording",
    brief: "brief",
    language: "en",
    surface: "window",
    spokenQuestions: false,
  },
  state: "stopped" as const,
  durationMs: 1000,
  updatedAt: 1,
  activeTabId: null,
  heartbeatAt: null,
  lastSeq: {},
  lastError: null,
  progress: null,
  backupFailures: 0,
  sessionCreated: false,
});

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
  storeControl.failSessionCreatedWrite = false;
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

describe("session created bookkeeping", () => {
  it("keeps the outbox item when recording sessionCreated write fails and retries idempotently", async () => {
    await saveRecording(recording());
    const create = await enqueueOutbox({
      sessionId: A,
      kind: "session.create",
      payload: { title: "Offline recording", brief: "brief", language: "en", surface: "window" },
    });
    server.createSession.mockResolvedValue({ id: A });
    storeControl.failSessionCreatedWrite = true;

    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(1);
    const queued = await listOutbox(A);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ seq: create.seq, state: "pending", errorKind: "retryable" });
    expect((await getRecording(A))?.sessionCreated).toBe(false);

    storeControl.failSessionCreatedWrite = false;
    await markOutboxForRetry(create.seq!);
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(2);
    expect(server.createSession).toHaveBeenLastCalledWith({
      data: {
        id: A,
        title: "Offline recording",
        brief: "brief",
        language: "en",
        surface: "window",
      },
    });
    expect(await listOutbox(A)).toEqual([]);
    expect((await getRecording(A))?.sessionCreated).toBe(true);
  });

  it("reconciles a recording marked not created when its outbox item is already gone", async () => {
    await saveRecording(recording());
    server.createSession.mockResolvedValue({ id: A });

    expect(await ensureSessionCreated(A)).toEqual({ status: "created" });
    expect(server.createSession).toHaveBeenCalledWith({
      data: {
        id: A,
        title: "Offline recording",
        brief: "brief",
        language: "en",
        surface: "window",
      },
    });
    expect((await getRecording(A))?.sessionCreated).toBe(true);
  });
});
