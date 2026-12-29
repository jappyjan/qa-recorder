// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  createSession: vi.fn(),
  addMarker: vi.fn(),
}));
const ai = vi.hoisted(() => ({ answerQuestion: vi.fn() }));
const finalise = vi.hoisted(() => ({ finaliseRecording: vi.fn() }));
vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/ai.functions", () => ai);
vi.mock("@/lib/recorder/finalise", () => finalise);

import { OWNER_MISMATCH_ERROR, flushOutbox, nextOutboxAttemptAt } from "@/lib/recorder/outbox";
import {
  closeLocalStore,
  enqueueOutbox,
  getRecording,
  listOutbox,
  saveRecording,
  type LocalRecording,
} from "@/lib/recorder/local-store";
import { getRecoveryState, isOwnerBlocked, runRecovery } from "@/lib/recorder/recovery";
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

const recording = (ownerId: string | null): LocalRecording => ({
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
  ownerId,
});

let storage: MemoryStorage;

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  server.createSession.mockReset();
  server.addMarker.mockReset();
  finalise.finaliseRecording.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("local work ownership", () => {
  it("shares the owner-blocked predicate across coordinator, sessions list and review panel", () => {
    expect(isOwnerBlocked({ problem: "owner", message: "" })).toBe(true);
    expect(isOwnerBlocked({ problem: null, message: OWNER_MISMATCH_ERROR })).toBe(true);
    expect(isOwnerBlocked({ problem: null, message: "Waiting to retry" })).toBe(false);
    expect(isOwnerBlocked({ problem: "failed", message: "" })).toBe(false);
  });

  it("pauses queued changes saved under another account until that account signs in", async () => {
    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    await enqueueOutbox({ sessionId: SESSION, kind: "marker.add", payload: { atMs: 250 } });
    await enqueueOutbox({
      sessionId: SESSION,
      kind: "question.answer",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
      payload: { questionId: "44444444-4444-4444-8444-444444444444", verdict: "yes" },
    });
    const queued = await listOutbox(SESSION);
    expect(queued).toHaveLength(3);
    expect(queued.every((item) => item.ownerId === "user-a")).toBe(true);

    server.createSession.mockResolvedValue({ id: SESSION });
    writeCachedViewer({ userId: "user-b", email: "b@example.com" }, storage, Date.now());
    await flushOutbox();
    expect(server.createSession).not.toHaveBeenCalled();
    const paused = await listOutbox(SESSION);
    // Every item in the session is annotated as owner-paused, not just the first.
    expect(paused).toHaveLength(3);
    for (const item of paused) {
      expect(item).toMatchObject({
        state: "pending",
        errorKind: "owner",
        lastError: OWNER_MISMATCH_ERROR,
        ownerId: "user-a",
      });
    }
    expect(paused.every((item) => nextOutboxAttemptAt(paused) === null)).toBe(true);

    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    await flushOutbox();
    expect(server.createSession).toHaveBeenCalledTimes(1);
    expect(await listOutbox(SESSION)).toEqual([]);
  });

  it("does not finalise a local recording while another account is signed in", async () => {
    writeCachedViewer({ userId: "user-a", email: "a@example.com" }, storage, Date.now());
    await saveRecording(recording("user-a"));
    const queued = await enqueueOutbox({
      sessionId: SESSION,
      kind: "session.create",
      payload: { title: "Offline recording" },
    });
    expect(queued.ownerId).toBe("user-a");

    writeCachedViewer({ userId: "user-b", email: "b@example.com" }, storage, Date.now());
    const outcome = await runRecovery(SESSION, { manual: true });
    expect(outcome).toEqual({ status: "failed", error: OWNER_MISMATCH_ERROR });
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    expect(await getRecording(SESSION)).toBeDefined();
    expect(getRecoveryState().items.find((item) => item.sessionId === SESSION)?.message).toBe(
      OWNER_MISMATCH_ERROR,
    );
  });
});
