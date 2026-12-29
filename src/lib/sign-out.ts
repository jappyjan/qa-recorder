import type { QueryClient } from "@tanstack/react-query";
import { browserStorage, clearCachedViewer, setPendingLogout } from "./viewer-cache";

export interface SignOutOptions {
  storage?: Storage;
  isOnline?: () => boolean;
  logout?: () => Promise<Response>;
}

function defaultLogout(): Promise<Response> {
  return fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
}

/**
 * Signs out locally first and tells the server best-effort. Offline (or when the
 * request fails) a pending-logout flag is stored and replayed on the next online
 * check. Recordings, pieces, AI jobs and queued changes in IndexedDB are never
 * cleared here: they stay in this browser and sync after signing back in as the
 * same account.
 */
export async function signOut(
  queryClient: QueryClient,
  options: SignOutOptions = {},
): Promise<{ pendingLogout: boolean }> {
  await queryClient.cancelQueries();
  queryClient.clear();
  const storage = options.storage ?? browserStorage();
  clearCachedViewer(storage);
  const online = (
    options.isOnline ??
    (() => (typeof navigator === "undefined" ? true : navigator.onLine !== false))
  )();
  if (!online) {
    setPendingLogout(storage);
    return { pendingLogout: true };
  }
  let ok = false;
  try {
    const response = await (options.logout ?? defaultLogout)();
    ok = response.status < 400;
  } catch {
    ok = false;
  }
  if (!ok) setPendingLogout(storage);
  return { pendingLogout: !ok };
}
