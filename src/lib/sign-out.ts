import type { QueryClient } from "@tanstack/react-query";
import { browserStorage, clearCachedViewer, setPendingLogout } from "./viewer-cache";

export const SIGN_OUT_CHANNEL = "snag-auth";
export const SIGN_OUT_STORAGE_KEY = "snag.signedOut.v1";

export interface SignOutOptions {
  storage?: Storage;
  isOnline?: () => boolean;
  logout?: () => Promise<Response>;
}

function defaultLogout(): Promise<Response> {
  return fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
}

/** Tells other tabs to drop in-memory private data and show sign-in (IndexedDB stays). */
export function announceSignOut(
  storage: Storage | undefined = browserStorage(),
  now = Date.now(),
): void {
  try {
    storage?.setItem(SIGN_OUT_STORAGE_KEY, JSON.stringify({ at: now }));
  } catch {
    // Storage may be unavailable; the broadcast below still reaches open tabs.
  }
  try {
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
      channel.postMessage({ type: "signed-out", at: now });
      channel.close?.();
    }
  } catch {
    // Another tab not hearing us only delays its route to sign-in.
  }
}

export function subscribeSignOut(
  handler: () => void,
  storage: Storage | undefined = browserStorage(),
): () => void {
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown } | null;
    if (data && data.type === "signed-out") handler();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === SIGN_OUT_STORAGE_KEY && event.newValue) handler();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    try {
      channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
      channel.addEventListener("message", onMessage);
    } catch {
      channel = null;
    }
  }
  void storage;
  return () => {
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
    try {
      channel?.removeEventListener("message", onMessage);
      channel?.close();
    } catch {
      // Already closed.
    }
  };
}

/**
 * Signs out locally first and tells the server best-effort. Offline (or when the
 * request fails) a pending-logout flag is stored and replayed on the next online
 * check. Other tabs are told to clear their in-memory state too. Recordings,
 * pieces, AI jobs and queued changes in IndexedDB are never cleared here: they
 * stay in this browser and sync after signing back in as the same account.
 */
export async function signOut(
  queryClient: QueryClient,
  options: SignOutOptions = {},
): Promise<{ pendingLogout: boolean }> {
  await queryClient.cancelQueries();
  queryClient.clear();
  const storage = options.storage ?? browserStorage();
  clearCachedViewer(storage);
  announceSignOut(storage);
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
