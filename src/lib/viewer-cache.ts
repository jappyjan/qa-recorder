/**
 * Client-only cache of the last proven viewer identity.
 *
 * This is a UI convenience for rendering the authenticated shell while offline.
 * It is never used for authorization: every server function and file route still
 * verifies the signed HttpOnly session cookie server-side. Only `userId`, `email`
 * and `cachedAt` are stored here — never tokens, cookies or server data.
 */
import type { ViewerInfo } from "./auth.functions";

export const VIEWER_CACHE_KEY = "snag.viewer.v1";
export const LOGOUT_PENDING_KEY = "snag.logoutPending.v1";
/** Monotonic generation bumped on sign-out so stale in-flight resolutions cannot write cache. */
export const AUTH_EPOCH_KEY = "snag.authEpoch.v1";
/** Matches the 30-day session cookie lifetime. */
export const VIEWER_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface CachedViewerRecord {
  userId: string;
  email: string;
  cachedAt: number;
}

export function browserStorage(): Storage | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    return localStorage;
  } catch {
    return undefined;
  }
}

export function readCachedViewer(
  storage: Storage | undefined = browserStorage(),
  now: number = Date.now(),
): ViewerInfo | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(VIEWER_CACHE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearCachedViewer(storage);
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    clearCachedViewer(storage);
    return null;
  }
  const candidate = parsed as Partial<Record<keyof CachedViewerRecord, unknown>>;
  if (
    typeof candidate.userId !== "string" ||
    candidate.userId.length === 0 ||
    typeof candidate.email !== "string" ||
    typeof candidate.cachedAt !== "number" ||
    !Number.isFinite(candidate.cachedAt) ||
    candidate.cachedAt <= 0
  ) {
    clearCachedViewer(storage);
    return null;
  }
  if (now - candidate.cachedAt > VIEWER_CACHE_TTL_MS) {
    clearCachedViewer(storage);
    return null;
  }
  return { userId: candidate.userId, email: candidate.email };
}

export function writeCachedViewer(
  viewer: ViewerInfo,
  storage: Storage | undefined = browserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  const record: CachedViewerRecord = {
    userId: viewer.userId,
    email: viewer.email,
    cachedAt: now,
  };
  try {
    storage.setItem(VIEWER_CACHE_KEY, JSON.stringify(record));
  } catch {
    // Private mode or storage full: the server cookie still authorizes requests.
  }
}

export function clearCachedViewer(storage: Storage | undefined = browserStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(VIEWER_CACHE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/** Remembers that a sign-out could not reach the server yet and must be replayed online. */
export function setPendingLogout(
  storage: Storage | undefined = browserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(LOGOUT_PENDING_KEY, JSON.stringify({ at: now }));
  } catch {
    // Ignore storage failures.
  }
}

export function isLogoutPending(storage: Storage | undefined = browserStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(LOGOUT_PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

export function clearPendingLogout(storage: Storage | undefined = browserStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(LOGOUT_PENDING_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function readAuthEpoch(storage: Storage | undefined = browserStorage()): number {
  if (!storage) return 0;
  try {
    const parsed = Number(storage.getItem(AUTH_EPOCH_KEY));
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function bumpAuthEpoch(storage: Storage | undefined = browserStorage()): number {
  const next = readAuthEpoch(storage) + 1;
  if (!storage) return next;
  try {
    storage.setItem(AUTH_EPOCH_KEY, String(next));
  } catch {
    // Ignore storage failures.
  }
  return next;
}
