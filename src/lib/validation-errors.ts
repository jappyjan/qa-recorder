/**
 * Recognising validation errors after TanStack Start's server-function protocol has
 * serialized them: statusCode/name/issues are stripped, leaving only the message
 * (e.g. "Too small: expected string...", "Invalid UUID" or a JSON issue array).
 */

export function isSerializedZodArray(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    return parsed.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        ("code" in item || "path" in item) &&
        "message" in item,
    );
  } catch {
    return false;
  }
}

const VALIDATION_PATTERNS = [
  /\btoo (small|big): expected\b/i,
  /\binvalid uuid\b/i,
  /\binvalid[ _](format|input|enum|type|option|value|url|date|email)\b/i,
  /\bunrecognized key\b/i,
  /\bexpected one of\b/i,
  /\bexpected (string|number|boolean|object|array|blob|date|bigint|symbol|file)\b.*\breceived\b/i,
  /\bexpected .+ to have (>=|<=|>|<|at least|at most)\b/i,
];

/** True for Zod-style messages that reach the client without issues/name. */
export function isValidationErrorMessage(message: string): boolean {
  if (!message) return false;
  if (isSerializedZodArray(message)) return true;
  return VALIDATION_PATTERNS.some((pattern) => pattern.test(message));
}

export function isZodLikeError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { name?: unknown; issues?: unknown; message?: unknown };
  if (candidate.name === "ZodError" || Array.isArray(candidate.issues)) return true;
  return typeof candidate.message === "string" && isValidationErrorMessage(candidate.message);
}
