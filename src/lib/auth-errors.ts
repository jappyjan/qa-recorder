/** Shared helpers for recognizing auth failures from server-function errors. */

export const AUTH_EXPIRED_EVENT = "snag:auth-expired";

/** Extracts an HTTP-like status from a thrown Response or server-function error shape. */
export function errorStatus(error: unknown): number | null {
  if (typeof Response !== "undefined" && error instanceof Response) return error.status;
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown } | null;
    originalResponse?: { getStatus?: () => number } | null;
  };
  if (typeof candidate.status === "number") return candidate.status;
  if (typeof candidate.statusCode === "number") return candidate.statusCode;
  if (typeof candidate.response?.status === "number") return candidate.response.status;
  const original = candidate.originalResponse?.getStatus?.();
  return typeof original === "number" ? original : null;
}

export function isUnauthorizedError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 401 || status === 403) return true;
  // TanStack Start's server-function protocol serializes only the message for plain
  // Errors, so the `requireUser` 401 arrives as Error("Unauthorized") without statusCode.
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message?: unknown }).message ?? "").trim()
      : "";
  return /^(unauthorized|not signed in|sign in again.*)$/i.test(message);
}

/** Tells the app-wide auth watcher that the server rejected the current session. */
export function notifyAuthExpired(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  }
}
