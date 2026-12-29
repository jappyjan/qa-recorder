import type { AiProblem } from "../ai-problems";
import type { AiResumeState } from "./ai-resume";
import { PROBLEM_TEXT } from "./ai-pipeline";
import { OWNER_MISMATCH_ERROR } from "./outbox";

export interface WaitingChecksView {
  problem: AiProblem | null;
  detail: string | null;
  permanent: number;
  retryable: number;
  busy: boolean;
  scheduled: boolean;
  left: number | null;
  ownerBlocked: boolean;
}

/** Maps the resumer's owner signal to the visible "owner" problem even when problem is null. */
export function waitingChecksView(state: AiResumeState): WaitingChecksView {
  const ownerBlocked = state.owner === true || state.problem === "owner";
  return {
    problem: ownerBlocked ? "owner" : state.problem,
    detail: state.detail ?? null,
    permanent: state.permanent ?? 0,
    retryable: state.retryable ?? 0,
    busy: state.busy === true,
    scheduled: state.nextRetryAt !== null,
    left: state.left > 0 ? state.left : null,
    ownerBlocked,
  };
}

export function waitingChecksCanRetry(
  view: Pick<WaitingChecksView, "left" | "permanent" | "busy" | "retryable" | "ownerBlocked">,
): boolean {
  if (view.ownerBlocked) return false;
  const waiting = view.left === null;
  return waiting || view.permanent > 0 || view.busy || view.retryable > 0;
}

export function waitingChecksMessage(input: {
  online: boolean;
  problem: AiProblem | null;
  detail: string | null;
  busy: boolean;
  scheduled: boolean;
  waiting: boolean;
  ownerBlocked: boolean;
}): string {
  if (!input.online) {
    return "Waiting for a connection. The checks resume automatically when you are back online.";
  }
  if (input.ownerBlocked) return OWNER_MISMATCH_ERROR;
  if (input.problem)
    return `${PROBLEM_TEXT[input.problem]}${input.detail ? ` ${input.detail}` : ""}`;
  if (input.busy) {
    return input.scheduled
      ? "AI checks are running in another tab. They are tried again shortly."
      : "AI checks are running in another tab. Try again to continue.";
  }
  return input.waiting || input.scheduled
    ? "This will try again on its own."
    : "The checks did not continue automatically. Try again.";
}
