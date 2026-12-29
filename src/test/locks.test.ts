// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const leaseControl = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/recorder/local-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recorder/local-store")>();
  return {
    ...actual,
    takeRecordingLease: async (sessionId: string, tabId: string) => {
      if (leaseControl.fail) throw new Error("Browser storage failed");
      return actual.takeRecordingLease(sessionId, tabId);
    },
  };
});

import {
  claimLockLease,
  closeLocalStore,
  getRecording,
  releaseLockLease,
  saveRecording,
  type LocalRecording,
} from "@/lib/recorder/local-store";
import { isLockHeld, takeSessionOwnership, withExclusiveLock } from "@/lib/recorder/locks";

const SESSION = "11111111-2222-4333-8444-555555555555";

const recording = (): LocalRecording => ({
  sessionId: SESSION,
  title: "Test",
  startedAt: 1,
  tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
  details: { title: "Test", brief: "", language: "en", surface: null, spokenQuestions: false },
  state: "stopped",
  durationMs: 0,
  updatedAt: 1,
  activeTabId: null,
  heartbeatAt: null,
  lastSeq: {},
  lastError: null,
  progress: null,
  backupFailures: 0,
});

function fakeWebLocks() {
  const held = new Map<string, boolean>();
  return {
    request: vi.fn(
      async (
        name: string,
        options: { ifAvailable?: boolean },
        callback: (lock: { name: string } | null) => Promise<unknown>,
      ) => {
        if (held.get(name)) {
          if (options.ifAvailable) return callback(null);
          return callback(null);
        }
        held.set(name, true);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    ),
    query: vi.fn(async () => ({
      held: [...held.keys()].map((name) => ({ name })),
      pending: [],
    })),
  };
}

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {});
  leaseControl.fail = false;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  leaseControl.fail = false;
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("single-flight locks", () => {
  it("allows only one holder at a time through the IndexedDB lease fallback", async () => {
    const first = await withExclusiveLock("snag:test", async () => {
      const second = await withExclusiveLock("snag:test", async () => "second");
      expect(second.acquired).toBe(false);
      return "first";
    });
    expect(first).toEqual({ acquired: true, value: "first" });
    const after = await withExclusiveLock("snag:test", async () => "third");
    expect(after).toEqual({ acquired: true, value: "third" });
  });

  it("uses Web Locks when available and reports held locks", async () => {
    const locks = fakeWebLocks();
    vi.stubGlobal("navigator", { locks });
    const first = await withExclusiveLock("snag:test", async () => {
      expect(await isLockHeld("snag:test")).toBe(true);
      const second = await withExclusiveLock("snag:test", async () => "second");
      expect(second.acquired).toBe(false);
      return "first";
    });
    expect(first).toEqual({ acquired: true, value: "first" });
    expect(await isLockHeld("snag:test")).toBe(false);
    expect(locks.request).toHaveBeenCalledTimes(2);
  });

  it("takes session ownership once across tabs and keeps the heartbeat lease", async () => {
    const locks = fakeWebLocks();
    vi.stubGlobal("navigator", { locks });
    await saveRecording(recording());

    const owner = await takeSessionOwnership(SESSION);
    expect(owner).not.toBeNull();
    expect((await getRecording(SESSION))?.activeTabId).toBeTruthy();
    expect((await getRecording(SESSION))?.heartbeatAt).toBeTypeOf("number");

    const second = await takeSessionOwnership(SESSION);
    expect(second).toBeNull();
    expect(await isLockHeld(`snag:session:${SESSION}`)).toBe(true);

    await owner!.release();
    expect((await getRecording(SESSION))?.activeTabId).toBeNull();
    expect(await isLockHeld(`snag:session:${SESSION}`)).toBe(false);

    const again = await takeSessionOwnership(SESSION);
    expect(again).not.toBeNull();
    await again!.release();
  });

  it("falls back to the recording lease when Web Locks is unavailable", async () => {
    await saveRecording(recording());
    const owner = await takeSessionOwnership(SESSION);
    expect(owner).not.toBeNull();
    const second = await takeSessionOwnership(SESSION);
    expect(second).toBeNull();
    await owner!.release();
    const again = await takeSessionOwnership(SESSION);
    expect(again).not.toBeNull();
    await again!.release();
  });

  it("releases a granted Web Lock when writing the recording lease fails", async () => {
    const locks = fakeWebLocks();
    vi.stubGlobal("navigator", { locks });
    await saveRecording(recording());
    leaseControl.fail = true;
    await expect(takeSessionOwnership(SESSION)).rejects.toThrow("Browser storage failed");
    expect(await isLockHeld(`snag:session:${SESSION}`)).toBe(false);

    leaseControl.fail = false;
    const owner = await takeSessionOwnership(SESSION);
    expect(owner).not.toBeNull();
    await owner!.release();
  });

  it("releases the fallback lock lease when writing the recording lease fails", async () => {
    vi.stubGlobal("navigator", {});
    await saveRecording(recording());
    leaseControl.fail = true;
    await expect(takeSessionOwnership(SESSION)).rejects.toThrow("Browser storage failed");
    leaseControl.fail = false;
    // The lock is free: another tab can claim it (and release it for the next test).
    expect(await claimLockLease(`snag:session:${SESSION}`, "other-tab")).toBe(true);
    await releaseLockLease(`snag:session:${SESSION}`, "other-tab");
  });
});
