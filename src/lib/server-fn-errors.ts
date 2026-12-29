/**
 * Server-function error boundary: unexpected errors (DB connections, config, bugs) are
 * logged in full on the server and replaced by a generic 500 so raw details (hosts, ports,
 * schema/config messages) are never serialized to the browser. Deliberate user-facing
 * errors pass through: statusCode-bearing errors, validation errors and AI/tracker errors.
 */
export function toPublicServerFnError(error: unknown): unknown {
  if (error instanceof Response) return error;
  if (error && typeof error === "object") {
    const candidate = error as {
      statusCode?: unknown;
      name?: unknown;
      issues?: unknown;
      problem?: unknown;
    };
    if (typeof candidate.statusCode === "number") return error;
    if (Array.isArray(candidate.issues) || candidate.name === "ZodError") return error;
    if (
      candidate.name === "DeepSeekError" ||
      candidate.name === "TrackerError" ||
      typeof candidate.problem === "string"
    ) {
      return error;
    }
  }
  console.error("[server-fn] unexpected error", error);
  return Object.assign(new Error("Something went wrong. Please try again."), { statusCode: 500 });
}
