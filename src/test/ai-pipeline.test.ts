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

vi.mock("@/lib/ai.functions", () => ai);

import { AiPipeline, retryDelay, runWaitingJobs } from "@/lib/recorder/ai-pipeline";
import { createAiJobResumer, type AiResumeState } from "@/lib/recorder/ai-resume";
import {
  claimLockLease,
  closeLocalStore,
  countJobs,
  listJobs,
  releaseLockLease,
  saveJob,
} from "@/lib/recorder/local-store";
import { aiLockName } from "@/lib/recorder/locks";

const SESSION = "11111111-2222-4333-8444-555555555555";

const pictureJob = () => ({
  sessionId: SESSION,
  kind: "picture" as const,
  atMs: 1000,
  full: new Blob(["image"]),
  crop: null,
  cropRegion: null,
});

let windowTarget: EventTarget;

beforeEach(async () => {
  await closeLocalStore();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {});
  windowTarget = new EventTarget();
  vi.stubGlobal("window", {
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
  });
  ai.checkMoment.mockReset();
  ai.transcribeSpeech.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await closeLocalStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AI job persistence and resume", () => {
  it("stores a job before running it and deletes it after success", async () => {
    let duringRun = 0;
    let jobKey: string | undefined;
    let jobSeq: number | undefined;
    ai.checkMoment.mockImplementation(async () => {
      const jobs = await listJobs(SESSION);
      duringRun = jobs.length;
      jobKey = jobs[0]?.jobId;
      jobSeq = jobs[0]?.seq;
      return { ok: true };
    });
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    await pipeline.add(pictureJob());
    pipeline.dispose();

    expect(duringRun).toBe(1);
    expect(jobKey).toBeTruthy();
    expect(jobSeq).toBe(1);
    expect(await countJobs(SESSION)).toBe(0);
  });

  it("keeps a failed job with its idempotency metadata so a reload can resume it", async () => {
    ai.checkMoment.mockRejectedValueOnce(new Error("offline"));
    const pipeline = new AiPipeline(
      () => undefined,
      () => undefined,
    );
    await pipeline.add(pictureJob());
    pipeline.dispose();

    const stored = await listJobs(SESSION);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ attempts: 1, lastProblem: "failed" });
    const originalKey = stored[0]?.jobId;
    expect(originalKey).toBeTruthy();

    ai.checkMoment.mockResolvedValue({ ok: true });
    const resumer = createAiJobResumer(SESSION);
    const result = await resumer.kick();
    resumer.stop();
    expect(result.left).toBe(0);
    expect(await countJobs(SESSION)).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
  });

  it("remembers a finished transcript across retries", async () => {
    ai.transcribeSpeech.mockResolvedValue({ ok: true, text: "the button does nothing" });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "failed" });
    const job = await saveJob({
      sessionId: SESSION,
      kind: "speech",
      startMs: 100,
      endMs: 900,
      audio: new Blob(["wav"]),
      full: null,
      transcribed: false,
    });
    expect(job.kind === "speech" && job.transcribed).toBe(false);

    const first = await runWaitingJobs(SESSION);
    expect(first.left).toBe(1);
    expect(ai.transcribeSpeech).toHaveBeenCalledTimes(1);
    const stored = await listJobs(SESSION);
    expect(stored[0]?.kind === "speech" && stored[0].transcribed).toBe(true);
    expect(stored[0]?.attempts).toBe(1);

    ai.checkMoment.mockResolvedValue({ ok: true });
    const second = await runWaitingJobs(SESSION);
    expect(second.left).toBe(0);
    expect(ai.transcribeSpeech).toHaveBeenCalledTimes(1);
    expect(ai.checkMoment).toHaveBeenCalledTimes(2);
  });

  it("does not run the same queued job in two tabs at once", async () => {
    ai.checkMoment.mockResolvedValue({ ok: true });
    await saveJob(pictureJob());
    expect(await claimLockLease(aiLockName(SESSION), "other-tab")).toBe(true);

    const busy = await runWaitingJobs(SESSION);
    expect(busy.busy).toBe(true);
    expect(busy.left).toBe(1);
    expect(ai.checkMoment).not.toHaveBeenCalled();

    await releaseLockLease(aiLockName(SESSION), "other-tab");
    const done = await runWaitingJobs(SESSION);
    expect(done.left).toBe(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
  });

  it("retries queued jobs when the browser comes back online instead of looping in memory", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ai.checkMoment.mockResolvedValue({ ok: false, problem: "failed" });
    const states: AiResumeState[] = [];
    const resumer = createAiJobResumer(SESSION, { onState: (state) => states.push(state) });
    await saveJob(pictureJob());

    const first = await resumer.kick();
    expect(first.left).toBe(1);
    expect(first.problem).toBe("failed");
    expect(first.nextRetryAt).toBeGreaterThan(0);
    expect(ai.checkMoment).toHaveBeenCalledTimes(1);
    expect(retryDelay("failed", 1)).toBe(3000);
    expect(retryDelay("failed", 3)).toBe(12_000);
    expect(retryDelay("failed", 10)).toBe(30_000);

    ai.checkMoment.mockResolvedValue({ ok: true });
    windowTarget.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(states.at(-1)?.left).toBe(0));
    expect(await countJobs(SESSION)).toBe(0);
    resumer.stop();
  });
});
