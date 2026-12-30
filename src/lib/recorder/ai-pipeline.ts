import { checkMoment, transcribeSpeech, voiceAnswerQuestion } from "../ai.functions";
import { classifyAiError, type AiProblem } from "../ai-problems";
import { notifyAuthExpired } from "../auth-errors";
import { readCachedViewer } from "../viewer-cache";
import {
  countJobs,
  deleteJob,
  getRecording,
  hasPendingQuestionAnswers,
  hasPendingSessionCreate,
  listJobs,
  saveJob,
  type AiJob,
} from "./local-store";
import { aiLockName, withExclusiveLock } from "./locks";
import { isExplicitVoiceCorrection, parseVoiceAnswer, type VoiceVerdict } from "./voice-answer";

const isOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

/**
 * AI work waits until the session exists on the server, pending question answers
 * have been flushed (so a settled question is not overwritten/discarded) and, for a
 * stopped recording, until finalise has uploaded the media first.
 */
export async function aiJobsBlocked(sessionId: string): Promise<boolean> {
  try {
    const recording = await getRecording(sessionId);
    if (recording) {
      if (recording.sessionCreated === false) return true;
      if (
        recording.state !== "recording" &&
        recording.state !== "paused" &&
        recording.serverReady !== true
      ) {
        return true;
      }
    }
    if (await hasPendingSessionCreate(sessionId)) return true;
    if (await hasPendingQuestionAnswers(sessionId)) return true;
    return false;
  } catch {
    return false;
  }
}

export function jobOwnerMismatch(
  job: Pick<AiJob, "ownerId">,
  currentUserId: string | null = readCachedViewer()?.userId ?? null,
): boolean {
  return Boolean(job.ownerId && currentUserId && job.ownerId !== currentUserId);
}

export interface JobRunResult {
  problem: AiProblem | null;
  detail?: string;
  /** A thrown network/offline failure rather than an explicit server answer. */
  transport?: boolean;
  /** A server/network outage or transient DB failure: pause the queue. */
  outage?: boolean;
}

export interface AiPipelineHooks {
  /** Called when a clip aimed at a question did not contain a clear yes, no or skip. */
  onVoiceUnclear?: (questionId: string) => void;
  /** Called when a spoken answer settled, revised or confirmed a question. */
  onVoiceAnswered?: (answer: {
    questionId: string;
    verdict: VoiceVerdict;
    revised: boolean;
  }) => void;
  /** Called when a clip's target question was already answered elsewhere or is gone. */
  onVoiceAlreadyAnswered?: (questionId: string) => void;
}

/** Runs one check and returns what went wrong, or null when it is done. */
async function runJob(job: AiJob, hooks: AiPipelineHooks = {}): Promise<JobRunResult> {
  try {
    let unclearQuestionId: string | undefined;
    if (job.kind === "speech" && !job.transcribed) {
      const form = new FormData();
      form.set("sessionId", job.sessionId);
      form.set("startMs", String(job.startMs));
      form.set("endMs", String(job.endMs));
      form.set("audio", job.audio, "speech.wav");
      if (job.jobId) form.set("clientKey", job.jobId);
      const result = await transcribeSpeech({ data: form });
      if (!result.ok) {
        if (result.problem === "auth") notifyAuthExpired();
        return {
          problem: result.problem,
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.outage ? { outage: true } : {}),
        };
      }
      job.transcribed = true;
      job.text = result.text;
      // Remember the transcript part right away so a retry does not transcribe it twice.
      if (job.id !== undefined) await saveJob(job);
    }
    if (job.kind === "speech" && typeof job.text === "string") {
      // Older queued jobs may be transcribed without saved text; they keep the old path.
      const text = job.text;
      if (job.answerQuestionId || job.reviseQuestionId) {
        const verdict = parseVoiceAnswer(text);
        if (verdict) {
          let target: string;
          if (!job.answerQuestionId) target = job.reviseQuestionId!;
          else if (job.reviseQuestionId && isExplicitVoiceCorrection(text)) {
            target = job.reviseQuestionId;
          } else target = job.answerQuestionId;
          let outcome: Awaited<ReturnType<typeof voiceAnswerQuestion>>["outcome"];
          try {
            ({ outcome } = await voiceAnswerQuestion({ data: { questionId: target, verdict } }));
          } catch (error) {
            console.error("A voice answer could not be saved", error);
            return { problem: "failed" };
          }
          if (outcome === "answered" || outcome === "revised" || outcome === "unchanged") {
            hooks.onVoiceAnswered?.({
              questionId: target,
              verdict,
              revised: outcome === "revised",
            });
          } else {
            hooks.onVoiceAlreadyAnswered?.(target);
          }
          // The utterance settled or revised the question; do not analyse the moment again.
          return { problem: null };
        }
        if (!text) {
          if (job.answerQuestionId) hooks.onVoiceUnclear?.(job.answerQuestionId);
          return { problem: null };
        }
        if (job.answerQuestionId) unclearQuestionId = job.answerQuestionId;
      } else if (!text) return { problem: null };
    }
    const form = new FormData();
    form.set("sessionId", job.sessionId);
    form.set("trigger", job.kind);
    form.set("atMs", String(job.kind === "speech" ? job.startMs : job.atMs));
    if (job.full) form.set("full", job.full, "screen.jpg");
    for (const [index, frame] of (job.history ?? []).entries()) {
      form.append("history", frame.full, `earlier-${index + 1}.jpg`);
      form.append("historyMs", String(Math.max(0, Math.round(frame.beforeMs))));
    }
    if (job.kind === "picture" && job.crop) {
      form.set("crop", job.crop, "detail.jpg");
      form.set("cropRegion", job.cropRegion ?? "");
    }
    if (job.jobId) form.set("clientKey", job.jobId);
    const result = await checkMoment({ data: form });
    if (!result.ok) {
      if (result.problem === "auth") notifyAuthExpired();
      return {
        problem: result.problem,
        ...(result.detail ? { detail: result.detail } : {}),
        ...(result.outage ? { outage: true } : {}),
      };
    }
    if (unclearQuestionId) hooks.onVoiceUnclear?.(unclearQuestionId);
    return { problem: null };
  } catch (error) {
    console.error("AI check could not be sent", error);
    const classified = classifyAiError(error);
    if (classified.problem === "auth") notifyAuthExpired();
    return {
      problem: classified.problem,
      ...(classified.detail ? { detail: classified.detail } : {}),
      transport: classified.transport,
      ...(classified.outage || classified.transport ? { outage: true } : {}),
    };
  }
}

/** How long to wait before trying again after `failures` problems in a row. */
export function retryDelay(problem: AiProblem, failures: number): number {
  if (problem === "key" || problem === "balance") return 60_000;
  if (problem === "permanent" || problem === "auth" || problem === "owner") return 60_000;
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
  private hardStop = false;
  private readonly online = () => this.retryNow();
  private readonly visible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") this.retryNow();
  };

  constructor(
    private readonly onDone: () => void,
    private readonly onProblem: (problem: AiProblem | null) => void,
    private readonly hooks: AiPipelineHooks = {},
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

  /** Resumes waiting work immediately (e.g. after a pending answer was flushed). */
  resume(): void {
    this.retryNow(true);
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

  private retryNow(force = false) {
    if (this.stopped) return;
    if (this.hardStop && !force) return;
    this.hardStop = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.restUntil = 0;
    this.failures = 0;
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.queue = this.queue.then(() => this.catchUp(sessionId)).catch(reportQueueError);
  }

  private stopHard(problem: AiProblem) {
    this.problem = problem;
    this.hardStop = true;
    this.restUntil = Number.POSITIVE_INFINITY;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.onProblem(problem);
  }

  private async process(job: AiJob): Promise<void> {
    if (this.stopped || this.hardStop) return;
    if (Date.now() < this.restUntil) return; // Already persisted; catchUp will pick it up.
    if (jobOwnerMismatch(job)) {
      this.stopHard("owner");
      this.onDone();
      return;
    }
    if (await aiJobsBlocked(job.sessionId)) {
      this.rest(job.sessionId, null);
      this.onDone();
      return;
    }
    const outcome = await withExclusiveLock(aiLockName(job.sessionId), async () => {
      const result = await runJob(job, this.hooks);
      if (result.problem) {
        const attempts = (job.attempts ?? 0) + 1;
        await saveJob({
          ...job,
          attempts,
          lastProblem: result.problem,
          lastError: result.detail ?? null,
          ...(result.problem === "permanent" ? { permanent: true } : {}),
        });
      } else if (job.id !== undefined) {
        await deleteJob(job.id);
      }
      return result;
    });
    if (!outcome.acquired) {
      // Another tab is running checks for this session; the job stays stored for later.
      this.rest(job.sessionId, null);
      this.onDone();
      return;
    }
    const result = outcome.value;
    if (result.problem === "permanent") {
      this.stopHard("permanent");
      this.onDone();
      return;
    }
    if (result.problem === "auth") {
      this.stopHard("auth");
      this.onDone();
      return;
    }
    if (result.problem) this.rest(job.sessionId, result.problem);
    else this.recovered();
    this.onDone();
  }

  private rest(sessionId: string, problem: AiProblem | null) {
    if (this.stopped || this.hardStop) return;
    this.failures++;
    if (problem) this.problem = problem;
    const delay = retryDelay(problem ?? "failed", this.failures);
    this.restUntil = Date.now() + delay;
    if (problem) this.onProblem(problem);
    clearTimeout(this.retry);
    if (!isOnline()) return; // The online listener resumes; never loop while offline.
    this.retry = setTimeout(() => {
      if (this.stopped || this.hardStop) return;
      this.queue = this.queue.then(() => this.catchUp(sessionId)).catch(reportQueueError);
    }, delay);
  }

  private async catchUp(sessionId: string) {
    if (this.stopped || this.hardStop) return;
    this.restUntil = 0;
    const result = await runWaitingJobs(sessionId, this.onDone, this.hooks);
    if (this.stopped || this.hardStop) {
      this.onDone();
      return;
    }
    if (result.left === 0) this.recovered();
    else if (result.problem === "permanent" || result.problem === "auth") {
      this.stopHard(result.problem);
    } else if (result.owner) {
      this.stopHard("owner");
    } else if (result.offline) {
      clearTimeout(this.retry);
    } else if (result.problem) this.rest(sessionId, result.problem);
    else if (result.busy || result.waiting) this.rest(sessionId, null);
    else if ((result.retryable ?? 0) > 0) this.rest(sessionId, null);
    else this.recovered();
    this.onDone();
  }

  private recovered() {
    this.failures = 0;
    this.problem = null;
    this.restUntil = 0;
    this.hardStop = false;
    this.onProblem(null);
  }
}

const reportQueueError = (error: unknown) => console.error("An AI check could not be kept", error);

export interface WaitingJobsResult {
  left: number;
  problem: AiProblem | null;
  detail?: string;
  busy?: boolean;
  waiting?: boolean;
  offline?: boolean;
  owner?: boolean;
  auth?: boolean;
  /** Remaining jobs that are eligible for automatic retry. */
  retryable?: number;
  /** Remaining jobs marked permanently failed. */
  permanent?: number;
}

/**
 * Retries stored checks once and returns how many are still waiting.
 * Guarded by a per-session lock so two tabs never run the same job.
 */
export async function runWaitingJobs(
  sessionId: string,
  onProgress: (left: number) => void = () => undefined,
  hooks: AiPipelineHooks = {},
): Promise<WaitingJobsResult> {
  if (!isOnline()) {
    return {
      left: await countJobs(sessionId).catch(() => 0),
      problem: null,
      offline: true,
      retryable: 0,
    };
  }
  if (await aiJobsBlocked(sessionId)) {
    const left = await countJobs(sessionId).catch(() => 0);
    return {
      left,
      problem: null,
      busy: false,
      waiting: true,
      retryable: left,
    };
  }
  const locked = await withExclusiveLock(aiLockName(sessionId), async () => {
    const jobs = await listJobs(sessionId);
    let lastProblem: AiProblem | null = null;
    let detail: string | undefined;
    let offline = false;
    let owner = false;
    let auth = false;
    const deletedIds = new Set<number>();
    for (const job of jobs) {
      onProgress(await countJobs(sessionId));
      if (jobOwnerMismatch(job)) {
        owner = true;
        continue;
      }
      if (job.permanent) {
        if (!lastProblem) {
          lastProblem = "permanent";
          detail = job.lastError ?? undefined;
        }
        continue;
      }
      if (!isOnline()) {
        offline = true;
        break;
      }
      const result = await runJob(job, hooks);
      if (!result.problem) {
        if (job.id !== undefined) {
          await deleteJob(job.id);
          deletedIds.add(job.id);
        }
        continue;
      }
      const attempts = (job.attempts ?? 0) + 1;
      const voiceAnswer = job.kind === "speech" && !!(job.answerQuestionId || job.reviseQuestionId);
      if (result.problem === "permanent") {
        await saveJob({
          ...job,
          attempts,
          lastProblem: "permanent",
          lastError: result.detail ?? null,
          permanent: true,
        });
        lastProblem = "permanent";
        detail = result.detail ?? detail;
        // A bad job must not hold up the checks behind it.
        continue;
      }
      if (result.problem === "auth") {
        await saveJob({
          ...job,
          attempts,
          lastProblem: "auth",
          lastError: result.detail ?? null,
        });
        lastProblem = "auth";
        detail = result.detail ?? detail;
        auth = true;
        break;
      }
      if (result.transport || result.outage) {
        await saveJob({
          ...job,
          attempts,
          lastProblem: result.problem,
          ...(result.detail ? { lastError: result.detail } : {}),
        });
        lastProblem = result.problem;
        detail = result.detail ?? detail;
        // An outage stops the queue: later jobs keep their ordering and attempts.
        break;
      }
      await saveJob({
        ...job,
        attempts,
        lastProblem: result.problem,
        lastError: result.detail ?? null,
      });
      lastProblem = result.problem;
      detail = result.detail ?? detail;
      // A pending voice answer must be retried before later corrections can run, or a retry
      // of an earlier answer could flip the verdict the tester already corrected.
      // One unusable answer ("failed") must not hold up other checks; other problems
      // (busy/key/balance) affect every job, so stop the queue.
      if (voiceAnswer || result.problem !== "failed") break;
    }
    const remaining = (await listJobs(sessionId)).filter(
      (job) => !(job.id !== undefined && deletedIds.has(job.id)),
    );
    const permanent = remaining.filter((job) => job.permanent).length;
    return {
      left: remaining.length,
      problem: lastProblem,
      ...(detail ? { detail } : {}),
      ...(offline ? { offline: true, retryable: 0 } : {}),
      ...(owner ? { owner: true, retryable: 0 } : {}),
      ...(auth ? { auth: true } : {}),
      ...(permanent > 0 ? { permanent } : {}),
    };
  });
  if (!locked.acquired) {
    return {
      left: await countJobs(sessionId).catch(() => 0),
      problem: null,
      busy: true,
      retryable: 0,
    };
  }
  return locked.value;
}

/** Resets permanent/auth failure markers so a manual retry reuses the same job key. */
export async function resetAiJobsForRetry(sessionId: string): Promise<void> {
  for (const job of await listJobs(sessionId)) {
    if (!job.permanent && !job.lastProblem) continue;
    await saveJob({
      ...job,
      permanent: false,
      lastProblem: undefined,
      lastError: null,
      attempts: 0,
    });
  }
}

/** Keeps trying for up to a minute, unless only the owner can solve the problem. */
export async function finishWaitingJobs(
  sessionId: string,
  onProgress?: (left: number) => void,
  hooks: AiPipelineHooks = {},
): Promise<WaitingJobsResult> {
  for (let failures = 1; ; failures++) {
    const result = await runWaitingJobs(sessionId, onProgress, hooks);
    const { problem, left } = result;
    if (
      !problem ||
      left === 0 ||
      problem === "key" ||
      problem === "balance" ||
      problem === "permanent" ||
      problem === "auth" ||
      problem === "owner" ||
      failures === 5
    ) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelay(problem, failures)));
  }
}

/** Discards permanently failed checks so they no longer wait for or block summarising. */
export async function discardFailedAiJobs(sessionId: string): Promise<number> {
  let discarded = 0;
  for (const job of await listJobs(sessionId)) {
    if (!job.permanent) continue;
    if (job.id !== undefined) await deleteJob(job.id);
    discarded++;
  }
  return discarded;
}

export async function jobStatus(sessionId: string): Promise<{
  total: number;
  permanent: number;
  detail: string | null;
  owner: boolean;
  auth: boolean;
}> {
  const jobs = await listJobs(sessionId);
  const current = readCachedViewer()?.userId ?? null;
  return {
    total: jobs.length,
    permanent: jobs.filter((job) => job.permanent).length,
    detail: jobs.find((job) => job.permanent && job.lastError)?.lastError ?? null,
    owner: jobs.some((job) => jobOwnerMismatch(job, current)),
    auth: jobs.some((job) => !job.permanent && job.lastProblem === "auth"),
  };
}

export const PROBLEM_TEXT: Record<AiProblem, string> = {
  key: "DeepSeek refused the key. Recording continues; the checks can run later.",
  balance: "Your DeepSeek balance is used up. Recording continues; the checks can run later.",
  busy: "DeepSeek is busy. Recording continues and the checks are tried again shortly.",
  failed: "A check didn't go through. Recording continues and it is tried again shortly.",
  permanent: "A check can't be processed and won't retry automatically. Retry it or discard it.",
  auth: "Sign in again to sync the AI checks. Everything recorded stays in this browser.",
  owner:
    "Saved under another account. Sign in with the account that saved this to run these AI checks.",
};
