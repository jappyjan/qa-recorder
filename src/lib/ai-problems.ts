/** Client/server-safe AI failure classification shared by server functions, guardAi and the job queue. */
import { errorStatus, isUnauthorizedError } from "./auth-errors";
import { isValidationErrorMessage, isZodLikeError } from "./validation-errors";

export type AiProblem = "key" | "balance" | "busy" | "failed" | "permanent" | "auth" | "owner";

export type RetryableAiProblem = "key" | "balance" | "busy" | "failed";

export interface AiFailure {
  ok: false;
  problem: AiProblem;
  detail?: string;
  /** A server/network outage or transient DB failure: stop the queue and retry later. */
  outage?: boolean;
}

export interface AiFailureInfo {
  problem: AiProblem;
  detail?: string;
  /** A thrown network/offline failure rather than an explicit server answer. */
  transport: boolean;
  /** An outage (5xx/408/429, transport or transient DB) that should pause the whole queue. */
  outage?: boolean;
}

const RETRYABLE: ReadonlySet<string> = new Set(["key", "balance", "busy", "failed"]);

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

export function isTransportErrorMessage(message: string): boolean {
  return /failed to fetch|networkerror|network request failed|load failed|offline|err_internet_disconnected|fetch failed/i.test(
    message,
  );
}

function safeValidationDetail(message: string): string {
  if (/too big|too large|8 ?mb|8388608|maximum size|exceeds/i.test(message)) {
    return "The file for this check is too large.";
  }
  return "This check has invalid data and cannot be sent.";
}

function permanentDetailFor(error: unknown, status: number | null): string {
  // Never repeat server-side ownership/not-found details: they could reveal another account's ids.
  if (status === 404) return "This recording or question is no longer available.";
  const message = messageOf(error).trim();
  if (isZodLikeError(error)) return safeValidationDetail(message);
  if (!message) return "This check cannot be processed.";
  if (/session not found|question not found|issue not found|not found/i.test(message)) {
    return "This recording or question is no longer available.";
  }
  if (/invalid (screenshot|media) path|invalid path/i.test(message)) {
    return "This check has an invalid file path.";
  }
  if (/no longer running/i.test(message)) {
    return "This check was already replaced or finished.";
  }
  return message.slice(0, 240);
}

export function classifyAiError(error: unknown): AiFailureInfo {
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      name?: unknown;
      problem?: unknown;
      permanent?: unknown;
      statusCode?: unknown;
      code?: unknown;
    };
    if (
      candidate.name === "DeepSeekError" &&
      typeof candidate.problem === "string" &&
      RETRYABLE.has(candidate.problem)
    ) {
      return {
        problem: candidate.problem as RetryableAiProblem,
        transport: false,
        ...(candidate.problem === "busy" ? { outage: true } : {}),
      };
    }
    if (candidate.permanent === true) {
      const status = typeof candidate.statusCode === "number" ? candidate.statusCode : null;
      return { problem: "permanent", detail: permanentDetailFor(error, status), transport: false };
    }
  }

  const status = errorStatus(error);
  if (status === 401 || status === 403 || isUnauthorizedError(error)) {
    return { problem: "auth", detail: "Sign in again to sync.", transport: false };
  }
  if (status === 408 || status === 429 || (status !== null && status >= 500)) {
    return { problem: "failed", transport: false, outage: true };
  }
  if (status !== null && status >= 400 && status < 500) {
    return { problem: "permanent", detail: permanentDetailFor(error, status), transport: false };
  }

  const message = messageOf(error);
  if (isZodLikeError(error) || isValidationErrorMessage(message)) {
    return { problem: "permanent", detail: safeValidationDetail(message), transport: false };
  }
  if (/^(unauthorized|not signed in)$/i.test(message.trim())) {
    return { problem: "auth", detail: "Sign in again to sync.", transport: false };
  }
  if (/session not found|question not found|issue not found|no longer running/i.test(message)) {
    return { problem: "permanent", detail: permanentDetailFor(error, null), transport: false };
  }
  if (error instanceof TypeError || isTransportErrorMessage(message) || isTransientDbError(error)) {
    return { problem: "failed", transport: true, outage: true };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { problem: "failed", transport: true, outage: true };
  }
  return { problem: "failed", transport: false };
}

/** SQLSTATE classes for connection, resource, transaction rollback and server shutdown errors. */
export function isTransientDbError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } | null };
  const code =
    typeof candidate.code === "string"
      ? candidate.code
      : typeof candidate.cause?.code === "string"
        ? candidate.cause.code
        : null;
  if (!code) return false;
  // 08 connection exception, 40 transaction rollback, 53 insufficient resources, 57 operator intervention
  return /^(08|40|53|57)/.test(code);
}

/** Server-side post-DeepSeek deterministic failures are marked permanent so they don't re-charge forever. */
export function permanentAiError(message: string, cause?: unknown): Error {
  const error = Object.assign(new Error(message), { permanent: true, statusCode: 422 });
  if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
  return error;
}

/** SQLSTATE classes that will not succeed by retrying the same statement. */
export function isDeterministicDbError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return false;
  // 22 data exception, 23 integrity constraint, 42 syntax/access rule, P0 raise exception
  return /^(22|23|42|P0)/.test(code);
}
