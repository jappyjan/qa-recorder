import type { AiProblem } from "../ai-problems";
import { AUTH_RESTORED_EVENT } from "../auth-state";
import { retryDelay, runWaitingJobs } from "./ai-pipeline";
import { countJobs } from "./local-store";

export interface AiResumeState {
  left: number;
  problem: AiProblem | null;
  detail?: string | null;
  busy: boolean;
  waiting?: boolean;
  offline?: boolean;
  owner?: boolean;
  auth?: boolean;
  retryable?: number;
  permanent?: number;
  nextRetryAt: number | null;
}

export interface AiResumeHandlers {
  onProgress?: (left: number) => void;
  onState?: (state: AiResumeState) => void;
  /** Called once when the queue goes from non-empty to empty (or only permanent jobs remain). */
  onFinished?: () => Promise<void> | void;
}

export interface AiJobResumer {
  sessionId: string;
  /** Runs queued jobs once; safe to call often (single-flight per instance, locked per session). */
  kick(): Promise<AiResumeState>;
  /** Whether a retry timer is scheduled or a run is in flight. */
  hasPendingWork(): boolean;
  stop(): void;
}

/**
 * Resumes stored AI jobs with exponential backoff and on online/visibility changes,
 * instead of a fixed in-memory retry loop. Every actual run is guarded by the
 * per-session AI lock, so only one tab executes a given job. Permanent failures,
 * wrong-account jobs and auth/outage pauses are never auto-looped.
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
    if (delay <= 0) {
      handlers.onState?.({ ...state, nextRetryAt: null });
      return;
    }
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
      let threw = false;
      try {
        const result = await runWaitingJobs(sessionId, handlers.onProgress);
        state = {
          left: result.left,
          problem: result.problem,
          detail: result.detail ?? null,
          busy: result.busy ?? false,
          waiting: result.waiting ?? false,
          offline: result.offline ?? false,
          owner: result.owner ?? false,
          auth: result.auth ?? false,
          retryable:
            result.retryable ??
            (result.problem === "permanent"
              ? Math.max(0, result.left - (result.permanent ?? 0))
              : result.left),
          permanent: result.permanent ?? 0,
        };
      } catch (error) {
        threw = true;
        console.error("Waiting AI checks could not run", error);
        const counted = await countJobs(sessionId).catch(() => null);
        // Unknown or zero queue size after a throw stays non-zero so the coordinator
        // keeps the resumer alive and schedules the retry instead of treating it as empty.
        const left = counted !== null && counted > 0 ? counted : 1;
        state = {
          left,
          problem: "failed",
          detail: null,
          busy: false,
          waiting: false,
          offline: false,
          owner: false,
          auth: false,
          retryable: left,
          permanent: 0,
        };
      }
      if (stopped) return { ...state, nextRetryAt: null };
      if (!threw && state.left === 0) {
        failures = 0;
        handlers.onState?.({ ...state, nextRetryAt: null });
        await handlers.onFinished?.();
        return { ...state, nextRetryAt: null };
      }
      const retryable = state.retryable ?? state.left;
      const onlyPermanent =
        state.problem === "permanent" &&
        (state.permanent ?? 0) > 0 &&
        retryable === 0 &&
        !state.busy &&
        !state.waiting &&
        !state.offline &&
        !state.owner &&
        !state.auth;
      if (onlyPermanent) {
        handlers.onState?.({ ...state, nextRetryAt: null });
        await handlers.onFinished?.();
        return { ...state, nextRetryAt: null };
      }
      const paused = state.offline || state.owner || state.auth;
      const delay = paused
        ? 0
        : state.busy || state.waiting
          ? retryDelay("failed", 1)
          : retryDelay(state.problem ?? "failed", ++failures);
      schedule(delay, state);
      return { ...state, nextRetryAt: delay > 0 ? Date.now() + delay : null };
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
  if (typeof window !== "undefined") {
    window.addEventListener("online", retryNow);
    window.addEventListener(AUTH_RESTORED_EVENT, retryNow);
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);

  return {
    sessionId,
    kick: () => {
      failures = 0;
      return once();
    },
    hasPendingWork: () => timer !== undefined || running !== null,
    stop: () => {
      stopped = true;
      clearTimer();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", retryNow);
        window.removeEventListener(AUTH_RESTORED_EVENT, retryNow);
      }
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", visible);
    },
  };
}
