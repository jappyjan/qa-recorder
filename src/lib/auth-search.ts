export interface AuthSearch {
  problem?: true;
  expired?: true;
  offline?: true;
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
