import {
  checkMoment,
  transcribeSpeech,
  voiceAnswerQuestion,
  type AiProblem,
} from "../ai.functions";
import { countJobs, deleteJob, listJobs, saveJob, type AiJob } from "./local-store";
import { isExplicitVoiceCorrection, parseVoiceAnswer, type VoiceVerdict } from "./voice-answer";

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
async function runJob(job: AiJob, hooks: AiPipelineHooks = {}): Promise<AiProblem | null> {
  try {
    let unclearQuestionId: string | undefined;
    if (job.kind === "speech") {
      if (!job.transcribed) {
        const form = new FormData();
        form.set("sessionId", job.sessionId);
        form.set("startMs", String(job.startMs));
        form.set("endMs", String(job.endMs));
        form.set("audio", job.audio, "speech.wav");
        const result = await transcribeSpeech({ data: form });
        if (!result.ok) return result.problem;
        job.transcribed = true;
        job.text = result.text;
      }
      // Older queued jobs may be transcribed without saved text; they keep the old path.
      if (typeof job.text === "string") {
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
              return "failed";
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
            return null;
          }
          if (!text) {
            if (job.answerQuestionId) hooks.onVoiceUnclear?.(job.answerQuestionId);
            return null;
          }
          if (job.answerQuestionId) unclearQuestionId = job.answerQuestionId;
        } else if (!text) return null;
      }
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
    const result = await checkMoment({ data: form });
    if (!result.ok) return result.problem;
    if (unclearQuestionId) hooks.onVoiceUnclear?.(unclearQuestionId);
    return null;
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
 * A check that fails is kept and tried again by itself.
 */
export class AiPipeline {
  private queue: Promise<void> = Promise.resolve();
  private failures = 0;
  private restUntil = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onDone: () => void,
    private readonly onProblem: (problem: AiProblem | null) => void,
    private readonly hooks: AiPipelineHooks = {},
  ) {}

  add(job: AiJob): Promise<void> {
    this.queue = this.queue.then(() => this.process(job)).catch(reportQueueError);
    return this.queue;
  }

  /** Finishes what is running and stops retrying; the caller takes over what is still waiting. */
  async finish(): Promise<void> {
    clearTimeout(this.retry);
    await this.queue;
    clearTimeout(this.retry);
  }

  private async process(job: AiJob): Promise<void> {
    if (Date.now() < this.restUntil) {
      await saveJob(job);
      return;
    }
    const problem = await runJob(job, this.hooks);
    if (problem) {
      await saveJob(job);
      this.rest(job.sessionId, problem);
    } else this.recovered();
    this.onDone();
  }

  private rest(sessionId: string, problem: AiProblem) {
    this.failures++;
    const delay = retryDelay(problem, this.failures);
    this.restUntil = Date.now() + delay;
    this.onProblem(problem);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.queue = this.queue.then(() => this.catchUp(sessionId)).catch(reportQueueError);
    }, delay);
  }

  private async catchUp(sessionId: string) {
    this.restUntil = 0;
    const { left, problem } = await runWaitingJobs(sessionId, this.onDone, this.hooks);
    if (problem && left > 0) this.rest(sessionId, problem);
    else this.recovered();
    this.onDone();
  }

  private recovered() {
    this.failures = 0;
    this.onProblem(null);
  }
}

const reportQueueError = (error: unknown) => console.error("An AI check could not be kept", error);

/** Retries checks that could not be done earlier and returns how many are still waiting. */
export async function runWaitingJobs(
  sessionId: string,
  onProgress: (left: number) => void = () => undefined,
  hooks: AiPipelineHooks = {},
): Promise<{ left: number; problem: AiProblem | null }> {
  const jobs = await listJobs(sessionId);
  let left = jobs.length;
  let lastProblem: AiProblem | null = null;
  for (const job of jobs) {
    onProgress(left);
    const problem = await runJob(job, hooks);
    if (!problem) {
      if (job.id !== undefined) await deleteJob(job.id);
      left--;
      continue;
    }
    // The transcript part may have succeeded; remembering that avoids doing it twice.
    await saveJob(job);
    lastProblem = problem;
    // A pending voice answer must be retried before later corrections can run, or a retry
    // of an earlier answer could flip the verdict the tester already corrected.
    const voiceAnswer = job.kind === "speech" && !!(job.answerQuestionId || job.reviseQuestionId);
    // One unusable answer must not hold up the checks behind it; an outage stops them all.
    if (voiceAnswer || problem !== "failed") break;
  }
  return { left: await countJobs(sessionId), problem: lastProblem };
}

/** Keeps trying for up to a minute, unless only the owner can solve the problem. */
export async function finishWaitingJobs(
  sessionId: string,
  onProgress?: (left: number) => void,
  hooks: AiPipelineHooks = {},
): Promise<{ left: number; problem: AiProblem | null }> {
  for (let failures = 1; ; failures++) {
    const result = await runWaitingJobs(sessionId, onProgress, hooks);
    const { problem, left } = result;
    if (!problem || left === 0 || problem === "key" || problem === "balance" || failures === 5) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelay(problem, failures)));
  }
}

export const PROBLEM_TEXT: Record<AiProblem, string> = {
  key: "DeepSeek refused the key. Recording continues; the checks can run later.",
  balance: "Your DeepSeek balance is used up. Recording continues; the checks can run later.",
  busy: "DeepSeek is busy. Recording continues and the checks are tried again shortly.",
  failed: "A check didn't go through. Recording continues and it is tried again shortly.",
};
