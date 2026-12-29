export interface AuthSearch {
  problem?: true;
  expired?: true;
  offline?: true;
}

/**
 * Short-lived, non-HttpOnly marker cookie set by the auth callback after a confirmed
 * sign-in. Only the browser can see it, and only under `/sessions`.
 */
export const SIGNED_IN_COOKIE = "snag_signed_in";
export const SIGNED_IN_COOKIE_PATH = "/sessions";
export const SIGNED_IN_MARKER_MAX_AGE = 60;

/** True only when the server-set signed-in marker cookie is present with its expected value. */
export function hasSignedInMarker(cookieHeader: string): boolean {
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== SIGNED_IN_COOKIE) continue;
    return part.slice(index + 1).trim() === "1";
  }
  return false;
}

/** Cookie string a page assigns to `document.cookie` to consume/expire the marker. */
export function clearSignedInMarkerCookie(secure = false): string {
  const parts = [
    `${SIGNED_IN_COOKIE}=`,
    `Path=${SIGNED_IN_COOKIE_PATH}`,
    "Max-Age=0",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

/** Accepts the different truthy shapes auth search flags can arrive in (e.g. 1, "1", "true"). */
export function normalizeAuthSearch(search: Record<string, unknown>): AuthSearch {
  const result: AuthSearch = {};
  if (truthy(search["problem"])) result.problem = true;
  if (truthy(search["expired"])) result.expired = true;
  if (truthy(search["offline"])) result.offline = true;
  return result;
}

/** Sign-in notice; the stale `?offline=true` flag is ignored once the browser is online. */
export function signInNotice(state: {
  online: boolean;
  expired?: boolean | undefined;
  offline?: boolean | undefined;
}): string | null {
  if (!state.online) return "You're offline. Connect to the internet to sign in.";
  if (state.expired) return "Your session ended. Sign in again to keep syncing.";
  return null;
}
