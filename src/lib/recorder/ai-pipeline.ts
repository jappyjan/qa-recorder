import { checkMoment, transcribeSpeech, type AiProblem } from "../ai.functions";
import {
  countJobs,
  deleteJob,
  getRecording,
  hasPendingSessionCreate,
  listJobs,
  saveJob,
  type AiJob,
} from "./local-store";
import { aiLockName, withExclusiveLock } from "./locks";

/**
 * AI work waits until the session exists on the server and, for a stopped
 * recording, until finalise has uploaded the media first.
 */
export async function aiJobsBlocked(sessionId: string): Promise<boolean> {
  try {
    const recording = await getRecording(sessionId);
    if (recording) {
      if (recording.sessionCreated === false) return true;
      if (recording.state !== "recording" && recording.state !== "paused") return true;
    }
    return await hasPendingSessionCreate(sessionId);
  } catch {
    return false;
  }
}

/** Runs one check and returns what went wrong, or null when it is done. */
async function runJob(job: AiJob): Promise<AiProblem | null> {
  try {
    if (await aiJobsBlocked(job.sessionId)) return "failed";
    if (job.kind === "speech" && !job.transcribed) {
      const form = new FormData();
      form.set("sessionId", job.sessionId);
      form.set("startMs", String(job.startMs));
      form.set("endMs", String(job.endMs));
      form.set("audio", job.audio, "speech.wav");
      if (job.jobId) form.set("clientKey", job.jobId);
      const result = await transcribeSpeech({ data: form });
      if (!result.ok) return result.problem;
      job.transcribed = true;
      // Remember the transcript part right away so a retry does not transcribe it twice.
      if (job.id !== undefined) await saveJob(job);
      if (!result.text) return null;
    }
    const form = new FormData();
    form.set("sessionId", job.sessionId);
    form.set("trigger", job.kind);
    form.set("atMs", String(job.kind === "speech" ? job.startMs : job.atMs));
    if (job.full) form.set("full", job.full, "screen.jpg");
    if (job.kind === "picture" && job.crop) {
      form.set("crop", job.crop, "detail.jpg");
      form.set("cropRegion", job.cropRegion ?? "");
    }
    if (job.jobId) form.set("clientKey", job.jobId);
    const result = await checkMoment({ data: form });
    return result.ok ? null : result.problem;
  } catch (error) {
    console.error("AI check could not be sent", error);
    return "failed";
  }
}

/** How long to wait before trying again after `failures` problems in a row. */
export function retryDelay(problem: AiProblem, failures: number): number {
  if (problem === "key" || problem === "balance") return 60_000;
  return Math.min(30_000, 3000 * 2 ** (failures - 1));
}

/**
 * Checks one moment at a time, so each check knows what the one before it found.
 * Every job is stored before it runs and removed only once it succeeded.
 */
export class AiPipeline {
  private queue: Promise<void> = Promise.resolve();
  private failures = 0;
  private restUntil = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private sessionId: string | null = null;
  private problem: AiProblem | null = null;
  private stopped = false;
  private readonly online = () => this.retryNow();
  private readonly visible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") this.retryNow();
  };

  constructor(
    private readonly onDone: () => void,
    private readonly onProblem: (problem: AiProblem | null) => void,
  ) {
    if (typeof window !== "undefined") window.addEventListener("online", this.online);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.visible);
    }
  }

  add(job: AiJob): Promise<void> {
    // Start storing right away, but keep processing in the order jobs were added.
    const saving = saveJob(job);
    void saving.catch(() => undefined);
    const step = this.queue
      .then(() => saving)
      .then((saved) => {
        this.sessionId = saved.sessionId;
        return this.process(saved);
      })
      .catch(reportQueueError);
    this.queue = step;
    return step;
  }

  /** Finishes what is running and stops retrying; the caller takes over what is still waiting. */
  async finish(): Promise<void> {
    this.stopped = true;
    this.removeListeners();
    clearTimeout(this.retry);
    await this.queue;
    clearTimeout(this.retry);
  }

  /** Stops background retries without waiting for the current check. */
  dispose(): void {
    this.stopped = true;
    this.removeListeners();
    clearTimeout(this.retry);
  }

  private removeListeners() {
    if (typeof window !== "undefined") window.removeEventListener("online", this.online);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visible);
    }
  }

  private retryNow() {
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.restUntil = 0;
    this.failures = 0;
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.queue = this.queue.then(() => this.catchUp(sessionId)).catch(reportQueueError);
  }

  private async process(job: AiJob): Promise<void> {
    if (Date.now() < this.restUntil) return; // Already persisted; catchUp will pick it up.
    if (await aiJobsBlocked(job.sessionId)) {
      this.rest(job.sessionId, null);
      this.onDone();
      return;
    }
    const outcome = await withExclusiveLock(aiLockName(job.sessionId), async () => {
      const problem = await runJob(job);
      if (problem) {
        await saveJob({
          ...job,
          attempts: (job.attempts ?? 0) + 1,
          lastProblem: problem,
        });
      } else if (job.id !== undefined) {
        await deleteJob(job.id);
      }
      return problem;
    });
    if (!outcome.acquired) {
      // Another tab is running checks for this session; the job stays stored for later.
      this.rest(job.sessionId, null);
      this.onDone();
      return;
    }
    if (outcome.value) this.rest(job.sessionId, outcome.value);
    else this.recovered();
    this.onDone();
  }

  private rest(sessionId: string, problem: AiProblem | null) {
    if (this.stopped) return;
    this.failures++;
    if (problem) this.problem = problem;
    const delay = retryDelay(problem ?? "failed", this.failures);
    this.restUntil = Date.now() + delay;
    if (problem) this.onProblem(problem);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      if (this.stopped) return;
      this.queue = this.queue.then(() => this.catchUp(sessionId)).catch(reportQueueError);
    }, delay);
  }

  private async catchUp(sessionId: string) {
    if (this.stopped) return;
    this.restUntil = 0;
    const { left, problem, busy, waiting } = await runWaitingJobs(sessionId, this.onDone);
    if (left === 0) this.recovered();
    else if (problem) this.rest(sessionId, problem);
    else if (busy || waiting) this.rest(sessionId, null);
    else this.recovered();
    this.onDone();
  }

  private recovered() {
    this.failures = 0;
    this.problem = null;
    this.restUntil = 0;
    this.onProblem(null);
  }
}

const reportQueueError = (error: unknown) => console.error("An AI check could not be kept", error);

/**
 * Retries stored checks once and returns how many are still waiting.
 * Guarded by a per-session lock so two tabs never run the same job.
 */
export async function runWaitingJobs(
  sessionId: string,
  onProgress: (left: number) => void = () => undefined,
): Promise<{ left: number; problem: AiProblem | null; busy?: boolean; waiting?: boolean }> {
  if (await aiJobsBlocked(sessionId)) {
    return {
      left: await countJobs(sessionId).catch(() => 0),
      problem: null,
      busy: false,
      waiting: true,
    };
  }
  const locked = await withExclusiveLock(aiLockName(sessionId), async () => {
    const jobs = await listJobs(sessionId);
    let lastProblem: AiProblem | null = null;
    for (const job of jobs) {
      onProgress(await countJobs(sessionId));
      const problem = await runJob(job);
      if (!problem) {
        if (job.id !== undefined) await deleteJob(job.id);
        continue;
      }
      await saveJob({
        ...job,
        attempts: (job.attempts ?? 0) + 1,
        lastProblem: problem,
      });
      lastProblem = problem;
      // One unusable answer must not hold up the checks behind it; an outage stops them all.
      if (problem !== "failed") break;
    }
    return { left: await countJobs(sessionId), problem: lastProblem };
  });
  if (!locked.acquired) {
    return { left: await countJobs(sessionId).catch(() => 0), problem: null, busy: true };
  }
  return locked.value;
}

export const PROBLEM_TEXT: Record<AiProblem, string> = {
  key: "DeepSeek refused the key. Recording continues; the checks can run later.",
  balance: "Your DeepSeek balance is used up. Recording continues; the checks can run later.",
  busy: "DeepSeek is busy. Recording continues and the checks are tried again shortly.",
  failed: "A check didn't go through. Recording continues and it is tried again shortly.",
};
