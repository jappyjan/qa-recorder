/**
 * Request routing policy shared by the generated service worker and its tests.
 * The worker is plain JavaScript emitted into `.output/public/sw.js`; its template
 * embeds these same lists so server-worker code and unit tests cannot drift apart.
 */
export const SW_BYPASS_EXACT = ["/api", "/files", "/_serverFn", "/healthz", "/sw.js"] as const;
export const SW_BYPASS_PREFIXES = [
  "/api/",
  "/files/",
  "/auth/",
  "/_serverFn/",
  "/healthz/",
] as const;

/** Cache key for the generic (unauthenticated) HTML app shell inside a shell cache. */
export const SW_SHELL_PATH = "/__snag_shell__";

/**
 * Raw auth endpoints (`/auth/login`, `/auth/logout`, OIDC callbacks under `/auth/`),
 * TUS and plain file routes, server functions and readiness must never be intercepted
 * or cached. `/auth` itself is a client-rendered page and is allowed through navigation
 * handling, where it still gets network-first (never cached) behaviour.
 */
export function isSwBypassPath(pathname: string): boolean {
  if (pathname === "/auth") return false;
  if ((SW_BYPASS_EXACT as readonly string[]).includes(pathname)) return true;
  return SW_BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Navigation requests are network-first and never stored in the Cache API. */
export function isSwNavigation(request: {
  mode?: string;
  headers?: { get(name: string): string | null };
}): boolean {
  if (request.mode === "navigate") return true;
  const accept = request.headers?.get("accept") ?? "";
  return accept.includes("text/html");
}
