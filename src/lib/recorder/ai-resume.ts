import type { AiProblem } from "../ai.functions";
import { retryDelay, runWaitingJobs } from "./ai-pipeline";
import { countJobs } from "./local-store";

export interface AiResumeState {
  left: number;
  problem: AiProblem | null;
  busy: boolean;
  waiting?: boolean;
  nextRetryAt: number | null;
}

export interface AiResumeHandlers {
  onProgress?: (left: number) => void;
  onState?: (state: AiResumeState) => void;
  /** Called once when the queue goes from non-empty to empty. */
  onFinished?: () => Promise<void> | void;
}

export interface AiJobResumer {
  sessionId: string;
  /** Runs queued jobs once; safe to call often (single-flight per instance, locked per session). */
  kick(): Promise<AiResumeState>;
  stop(): void;
}

/**
 * Resumes stored AI jobs with exponential backoff and on online/visibility changes,
 * instead of a fixed in-memory retry loop. Every actual run is guarded by the
 * per-session AI lock, so only one tab executes a given job.
 */
export function createAiJobResumer(
  sessionId: string,
  handlers: AiResumeHandlers = {},
): AiJobResumer {
  let stopped = false;
  let running: Promise<AiResumeState> | null = null;
  let again = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = (delay: number, state: Omit<AiResumeState, "nextRetryAt">) => {
    clearTimer();
    const nextRetryAt = Date.now() + delay;
    timer = setTimeout(() => {
      timer = undefined;
      void once();
    }, delay);
    handlers.onState?.({ ...state, nextRetryAt });
  };

  async function once(): Promise<AiResumeState> {
    if (stopped) return { left: 0, problem: null, busy: false, nextRetryAt: null };
    if (running) {
      again = true;
      return running;
    }
    clearTimer();
    running = (async (): Promise<AiResumeState> => {
      let state: Omit<AiResumeState, "nextRetryAt">;
      try {
        const result = await runWaitingJobs(sessionId, handlers.onProgress);
        state = {
          left: result.left,
          problem: result.problem,
          busy: result.busy ?? false,
          waiting: result.waiting ?? false,
        };
      } catch (error) {
        console.error("Waiting AI checks could not run", error);
        state = {
          left: await countJobs(sessionId).catch(() => 0),
          problem: "failed",
          busy: false,
        };
      }
      if (stopped) return { ...state, nextRetryAt: null };
      if (state.left === 0) {
        failures = 0;
        handlers.onState?.({ ...state, nextRetryAt: null });
        await handlers.onFinished?.();
        return { ...state, nextRetryAt: null };
      }
      const delay =
        state.busy || state.waiting
          ? retryDelay("failed", 1)
          : retryDelay(state.problem ?? "failed", ++failures);
      schedule(delay, state);
      return { ...state, nextRetryAt: Date.now() + delay };
    })().finally(() => {
      running = null;
      if (again && !stopped) {
        again = false;
        void once();
      }
    });
    return running;
  }

  const retryNow = () => {
    if (stopped) return;
    clearTimer();
    failures = 0;
    void once();
  };
  const visible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") retryNow();
  };
  if (typeof window !== "undefined") window.addEventListener("online", retryNow);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);

  return {
    sessionId,
    kick: () => {
      failures = 0;
      return once();
    },
    stop: () => {
      stopped = true;
      clearTimer();
      if (typeof window !== "undefined") window.removeEventListener("online", retryNow);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", visible);
    },
  };
}
