// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ failList: true }));

vi.mock("@/lib/recorder/local-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recorder/local-store")>();
  return {
    ...actual,
    listRecordings: async () => {
      if (control.failList) throw new Error("Browser storage blocked");
      return actual.listRecordings();
    },
  };
});

import { closeLocalStore } from "@/lib/recorder/local-store";
import { getRecoveryState, recoveryNeedsRecheck, scanPending } from "@/lib/recorder/recovery";

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
  control.failList = true;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("blocked browser storage recovery", () => {
  it("surfaces the storage error, schedules a periodic recheck and clears on the next scan", async () => {
    await scanPending("visible");
    expect(getRecoveryState().storageError).toContain("Browser storage blocked");
    expect(recoveryNeedsRecheck()).toBe(true);

    control.failList = false;
    await scanPending("visible");
    expect(getRecoveryState().storageError).toBeNull();
    expect(recoveryNeedsRecheck()).toBe(false);
  });
});
