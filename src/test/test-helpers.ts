import { SESSION_COOKIE, createSessionToken } from "@/lib/auth.server";

/** Builds a `Cookie` header value for an authenticated test request. */
export async function createSessionCookieForTest(userId: string, email: string) {
  const token = await createSessionToken({ userId, email });
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}`;
}
