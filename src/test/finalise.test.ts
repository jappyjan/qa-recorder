// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  getSessionMedia: vi.fn(),
  markSessionReady: vi.fn(),
  upsertMediaFile: vi.fn(),
}));
const upload = vi.hoisted(() => ({
  listFiles: vi.fn(),
  removeFiles: vi.fn(),
  uploadResumable: vi.fn(),
}));

vi.mock("@/lib/session.functions", () => server);
vi.mock("@/lib/recorder/upload", () => upload);

import { AUTH_EXPIRED_EVENT } from "@/lib/auth-errors";
import { finaliseRecording } from "@/lib/recorder/finalise";
import {
  clearRecording,
  closeLocalStore,
  getRecording,
  saveRecording,
} from "@/lib/recorder/local-store";

const SESSION = "11111111-2222-4333-8444-555555555555";

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("BroadcastChannel", undefined);
  server.getSessionMedia.mockReset();
  server.markSessionReady.mockReset();
  server.upsertMediaFile.mockReset();
  upload.listFiles.mockReset();
  upload.removeFiles.mockReset();
  upload.uploadResumable.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await clearRecording(SESSION).catch(() => undefined);
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("finalise cleanup", () => {
  it("marks the recording server-ready and reports auth when cleanup gets 401", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const expired = vi.fn();
    target.addEventListener(AUTH_EXPIRED_EVENT, expired);
    await saveRecording({
      sessionId: SESSION,
      title: "Cleanup pending",
      startedAt: 1,
      tracks: [{ id: "video", kind: "video", label: "Screen recording" }],
      details: {
        title: "Cleanup pending",
        brief: "",
        language: "en",
        surface: null,
        spokenQuestions: false,
      },
      state: "uploading",
      durationMs: 1000,
      updatedAt: 1,
      activeTabId: null,
      heartbeatAt: null,
      lastSeq: {},
      lastError: null,
      progress: null,
      backupFailures: 0,
      sessionCreated: true,
    });
    server.getSessionMedia.mockResolvedValue([{ track: "video", duration_ms: 1000 }]);
    server.markSessionReady.mockResolvedValue(undefined);
    upload.listFiles.mockResolvedValue([`${SESSION}/parts/000000.webm`]);
    upload.removeFiles.mockRejectedValue(
      Object.assign(new Error("Unauthorized"), { statusCode: 401 }),
    );

    await finaliseRecording(SESSION, () => undefined);
    expect(server.markSessionReady).toHaveBeenCalledWith({
      data: { sessionId: SESSION, durationMs: 1000 },
    });
    expect(expired).toHaveBeenCalledTimes(1);
    expect(await getRecording(SESSION)).toMatchObject({
      state: "uploading",
      serverReady: true,
    });
  });
});
