/**
 * Pure route-guard decisions for `/`, `/auth` and `_authenticated`.
 * Keeping them pure makes it easy to verify that offline/cached resolutions
 * can never bounce between `/auth` and a protected route.
 */
import type { AuthSearch } from "./auth-search";
import type { ViewerResolution } from "./viewer-resolver";

export type IndexDecision = { to: "/sessions" } | { to: "/auth"; search: AuthSearch };
export type AuthDecision = { redirect: true; to: "/sessions" } | { redirect: false };
export type AuthenticatedDecision = { allow: true } | { allow: false; search: AuthSearch };

export function decideIndexRoute(
  resolution: ViewerResolution,
  options: { problem?: boolean } = {},
): IndexDecision {
  if (resolution.status === "authenticated") return { to: "/sessions" };
  if (resolution.status === "offline-no-viewer") return { to: "/auth", search: { offline: true } };
  const search: AuthSearch = {};
  if (options.problem) search.problem = true;
  else if (resolution.expired) search.expired = true;
  return { to: "/auth", search };
}

export function decideAuthRoute(resolution: ViewerResolution): AuthDecision {
  if (resolution.status === "authenticated") return { redirect: true, to: "/sessions" };
  return { redirect: false };
}

export function decideAuthenticatedRoute(resolution: ViewerResolution): AuthenticatedDecision {
  if (resolution.status === "authenticated") return { allow: true };
  if (resolution.status === "offline-no-viewer") {
    return { allow: false, search: { offline: true } };
  }
  return { allow: false, search: resolution.expired ? { expired: true } : {} };
}
