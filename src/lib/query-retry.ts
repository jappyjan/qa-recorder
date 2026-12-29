import { errorStatus } from "./auth-errors";

/**
 * Retry transient errors while online, but fail fast when the browser is offline,
 * unauthorized or given a client error so offline panels appear immediately.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 3) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  const status = errorStatus(error);
  if (status === null) return true;
  if (status === 401 || status === 403) return false;
  return status >= 500 || status === 408 || status === 429;
}
