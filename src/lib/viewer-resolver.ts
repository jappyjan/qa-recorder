/**
 * Offline-tolerant viewer resolution. The server cookie remains the only authority;
 * a cached viewer only lets the authenticated shell render while offline or when
 * the network/server is temporarily unavailable. A definitive server `null` or a
 * 401/403 clears the cached viewer.
 */
import type { ViewerInfo } from "./auth.functions";
import { isUnauthorizedError } from "./auth-errors";
import {
  browserStorage,
  clearCachedViewer,
  clearPendingLogout,
  isLogoutPending,
  readAuthEpoch,
  readCachedViewer,
  writeCachedViewer,
} from "./viewer-cache";

export type ViewerResolution =
  | {
      status: "authenticated";
      viewer: ViewerInfo;
      source: "server" | "cache";
      offline: boolean;
    }
  | { status: "signed-out"; offline: boolean; expired: boolean }
  | { status: "offline-no-viewer" };

export interface ResolveViewerDeps {
  fetchViewer?: (() => Promise<ViewerInfo | null>) | undefined;
  isOnline?: (() => boolean) | undefined;
  now?: (() => number) | undefined;
  storage?: Storage | undefined;
  logout?: (() => Promise<Response>) | undefined;
}

export type LogoutFlushResult = "none" | "flushed" | "offline" | "failed";

function defaultIsOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

async function fetchViewerFromServer(): Promise<ViewerInfo | null> {
  // Lazy so unit tests can inject fetchViewer without loading the server-function runtime.
  const { getViewer } = await import("./auth.functions");
  return getViewer();
}

function defaultLogout(): Promise<Response> {
  return fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
}

/** Replays a sign-out that could not reach the server while offline. */
export async function flushPendingLogout(deps: ResolveViewerDeps = {}): Promise<LogoutFlushResult> {
  const storage = deps.storage ?? browserStorage();
  if (!isLogoutPending(storage)) return "none";
  const online = (deps.isOnline ?? defaultIsOnline)();
  if (!online) return "offline";
  try {
    const response = await (deps.logout ?? defaultLogout)();
    if (response && response.status >= 400) return "failed";
    clearPendingLogout(storage);
    clearCachedViewer(storage);
    return "flushed";
  } catch {
    return "failed";
  }
}

export async function resolveViewer(deps: ResolveViewerDeps = {}): Promise<ViewerResolution> {
  const storage = deps.storage ?? browserStorage();
  const online = (deps.isOnline ?? defaultIsOnline)();
  const now = (deps.now ?? Date.now)();
  const epoch = readAuthEpoch(storage);

  if (isLogoutPending(storage)) {
    const flushed = await flushPendingLogout({ ...deps, storage, isOnline: () => online });
    if (flushed === "offline") return { status: "offline-no-viewer" };
    if (flushed === "failed") return { status: "signed-out", offline: false, expired: false };
    // The logout reached the server and cleared the server cookie.
    return { status: "signed-out", offline: false, expired: false };
  }

  if (!online) {
    const cached = readCachedViewer(storage, now);
    if (cached) {
      return { status: "authenticated", viewer: cached, source: "cache", offline: true };
    }
    return { status: "offline-no-viewer" };
  }

  const hadCached = readCachedViewer(storage, now) !== null;
  const signedOutMeanwhile = () => readAuthEpoch(storage) !== epoch || isLogoutPending(storage);
  try {
    const viewer = await (deps.fetchViewer ?? fetchViewerFromServer)();
    if (signedOutMeanwhile()) {
      // A sign-out in this or another tab happened while the request was in flight.
      clearCachedViewer(storage);
      return { status: "signed-out", offline: false, expired: false };
    }
    if (viewer) {
      writeCachedViewer(viewer, storage, now);
      return { status: "authenticated", viewer, source: "server", offline: false };
    }
    clearCachedViewer(storage);
    return { status: "signed-out", offline: false, expired: hadCached };
  } catch (error) {
    if (isUnauthorizedError(error)) {
      clearCachedViewer(storage);
      return { status: "signed-out", offline: false, expired: hadCached };
    }
    if (signedOutMeanwhile()) {
      clearCachedViewer(storage);
      return { status: "signed-out", offline: false, expired: false };
    }
    // Network failure, offline fetch rejection or a 5xx: trust the short-lived cached identity.
    const cached = readCachedViewer(storage, now);
    if (cached) {
      return { status: "authenticated", viewer: cached, source: "cache", offline: true };
    }
    return { status: "offline-no-viewer" };
  }
}
