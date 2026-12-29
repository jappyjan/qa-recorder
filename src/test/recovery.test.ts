// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const finalise = vi.hoisted(() => ({ finaliseRecording: vi.fn() }));
vi.mock("@/lib/recorder/finalise", () => finalise);

import {
  claimLockLease,
  clearRecording,
  closeLocalStore,
  getRecording,
  releaseLockLease,
  saveRecording,
  type LocalRecording,
} from "@/lib/recorder/local-store";
import { sessionLockName } from "@/lib/recorder/locks";
import {
  getRecoveryState,
  retryRecording,
  runRecovery,
  scanPending,
} from "@/lib/recorder/recovery";

const A = "11111111-2222-4333-8444-555555555551";
const B = "11111111-2222-4333-8444-555555555552";
const C = "11111111-2222-4333-8444-555555555553";
const D = "11111111-2222-4333-8444-555555555554";
const E = "11111111-2222-4333-8444-555555555555";

function recording(sessionId: string, patch: Partial<LocalRecording> = {}): LocalRecording {
  return {
    sessionId,
    title: "Recording",
    startedAt: 100,
    tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
    details: {
      title: "Recording",
      brief: "",
      language: "en",
      surface: null,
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
    ...patch,
  };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 1000) {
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
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  finalise.finaliseRecording.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("recovery coordinator logic", () => {
  it("finalises a stale local recording and reports progress with the session lock", async () => {
    await saveRecording(recording(A, { activeTabId: "dead-tab", heartbeatAt: 1 }));
    const progress: string[] = [];
    finalise.finaliseRecording.mockImplementation(
      async (sessionId: string, onProgress: (p: { label: string; fraction: number }) => void) => {
        onProgress?.({ label: "Saving the recording", fraction: 0.5 });
        await clearRecording(sessionId);
      },
    );

    const outcome = await runRecovery(A, {
      manual: true,
      onProgress: (step) => progress.push(`${step.label}:${step.fraction}`),
    });
    expect(outcome).toEqual({ status: "done" });
    expect(finalise.finaliseRecording).toHaveBeenCalledWith(A, expect.any(Function));
    expect(progress).toEqual(["Saving the recording:0.5"]);
    expect(await getRecording(A)).toBeUndefined();
    expect(getRecoveryState().items.some((item) => item.sessionId === A)).toBe(false);
  });

  it("skips a recording owned by another live tab and shows it as in progress elsewhere", async () => {
    await saveRecording(
      recording(B, { state: "recording", activeTabId: "other-tab", heartbeatAt: Date.now() }),
    );
    await scanPending("visible");
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    const item = getRecoveryState().items.find((entry) => entry.sessionId === B);
    expect(item?.phase).toBe("owned");
    expect(item?.owner).toBe("other-tab");
    expect(item?.message).toContain("another tab");
  });

  it("does not automatically retry a quota-error recording and keeps its message", async () => {
    await saveRecording(recording(C, { state: "quota-error", lastError: "out of space" }));
    await scanPending("start");
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    const item = getRecoveryState().items.find((entry) => entry.sessionId === C);
    expect(item?.phase).toBe("failed");
    expect(item?.quotaError).toBe(true);
    expect(item?.message).toContain("out of space");
    expect(await getRecording(C)).toBeDefined();
  });

  it("is busy instead of double-finalising when another tab holds the session lock", async () => {
    await saveRecording(recording(D));
    expect(await claimLockLease(sessionLockName(D), "other-tab")).toBe(true);
    const outcome = await runRecovery(D, { manual: true });
    expect(outcome.status).toBe("busy");
    expect(finalise.finaliseRecording).not.toHaveBeenCalled();
    const item = getRecoveryState().items.find((entry) => entry.sessionId === D);
    expect(item?.phase).toBe("owned");
    await releaseLockLease(sessionLockName(D), "other-tab");
  });

  it("keeps local data after an offline failure and resumes automatically on reconnect", async () => {
    await saveRecording(recording(E));
    finalise.finaliseRecording.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const failed = await runRecovery(E, { manual: true });
    expect(failed.status).toBe("offline");
    expect(await getRecording(E)).toBeDefined();
    expect((await getRecording(E))?.state).toBe("stopped");
    const waiting = getRecoveryState().items.find((entry) => entry.sessionId === E);
    expect(waiting?.phase).toBe("local");
    expect(waiting?.message).toContain("connection");

    finalise.finaliseRecording.mockImplementation(
      async (sessionId: string, onProgress: (p: { label: string; fraction: number }) => void) => {
        onProgress?.({ label: "Saving the recording", fraction: 1 });
        await clearRecording(sessionId);
      },
    );
    await scanPending("online");
    await waitFor(
      async () =>
        (await getRecording(E)) === undefined &&
        !getRecoveryState().items.some((entry) => entry.sessionId === E),
    );
    expect(finalise.finaliseRecording).toHaveBeenCalledTimes(2);
  });

  it("allows a manual retry after a non-network failure", async () => {
    await saveRecording(recording("11111111-2222-4333-8444-555555555556"));
    const id = "11111111-2222-4333-8444-555555555556";
    finalise.finaliseRecording.mockRejectedValueOnce(new Error("The recording could not be read"));
    const failed = await runRecovery(id, { manual: true });
    expect(failed.status).toBe("failed");
    expect((await getRecording(id))?.state).toBe("failed");
    expect(getRecoveryState().items.find((entry) => entry.sessionId === id)?.phase).toBe("failed");

    finalise.finaliseRecording.mockImplementationOnce(
      async (sessionId: string, onProgress: (p: { label: string; fraction: number }) => void) => {
        onProgress?.({ label: "Saving the recording", fraction: 1 });
        await clearRecording(sessionId);
      },
    );
    const done = await retryRecording(id);
    expect(done.status).toBe("done");
    expect(await getRecording(id)).toBeUndefined();
  });
});
