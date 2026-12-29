// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { errorStatus, isUnauthorizedError } from "@/lib/auth-errors";
import { SIGNED_IN_COOKIE, hasSignedInMarker } from "@/lib/auth-search";
import { shouldRetryQuery } from "@/lib/query-retry";
import { SIGN_OUT_STORAGE_KEY, announceSignOut, signOut, subscribeSignOut } from "@/lib/sign-out";
import {
  AUTH_EPOCH_KEY,
  LOGOUT_PENDING_KEY,
  VIEWER_CACHE_KEY,
  VIEWER_CACHE_TTL_MS,
  clearCachedViewer,
  clearPendingLogout,
  isLogoutPending,
  readAuthEpoch,
  readCachedViewer,
  setPendingLogout,
  writeCachedViewer,
} from "@/lib/viewer-cache";
import { flushPendingLogout, resolveViewer } from "@/lib/viewer-resolver";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  raw(key: string): string | null {
    return this.data.get(key) ?? null;
  }
}

const VIEWER = { userId: "user-1", email: "qa@example.com" };
const NOW = 1_800_000_000_000;
const online = () => true;
const offline = () => false;

function freshWith(cache?: { userId: string; email: string; cachedAt: number }) {
  const storage = new MemoryStorage();
  if (cache) storage.setItem(VIEWER_CACHE_KEY, JSON.stringify(cache));
  return storage;
}

describe("viewer cache", () => {
  it("round-trips only userId, email and cachedAt — never tokens or cookies", () => {
    const storage = new MemoryStorage();
    writeCachedViewer(
      { ...VIEWER, token: "secret", cookie: "snag_session=secret" } as typeof VIEWER,
      storage,
      NOW,
    );
    const raw = storage.raw(VIEWER_CACHE_KEY);
    expect(raw).toBeTruthy();
    expect(Object.keys(JSON.parse(raw!)).sort()).toEqual(["cachedAt", "email", "userId"]);
    expect(raw).not.toMatch(/token|secret|cookie|snag_session/i);
    expect(readCachedViewer(storage, NOW + 1000)).toEqual(VIEWER);
  });

  it("expires and removes entries older than the TTL", () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    expect(readCachedViewer(storage, NOW + VIEWER_CACHE_TTL_MS)).toEqual(VIEWER);
    expect(readCachedViewer(storage, NOW + VIEWER_CACHE_TTL_MS + 1)).toBeNull();
    expect(storage.raw(VIEWER_CACHE_KEY)).toBeNull();
  });

  it("rejects and removes malformed, incomplete or non-object cache entries", () => {
    for (const value of [
      "{not json",
      "null",
      "[]",
      JSON.stringify({ userId: "", email: "a@b.c", cachedAt: NOW }),
      JSON.stringify({ userId: "u", email: 12, cachedAt: NOW }),
      JSON.stringify({ userId: "u", email: "a@b.c", cachedAt: "now" }),
      JSON.stringify({ userId: "u", email: "a@b.c", cachedAt: -1 }),
      JSON.stringify({ userId: "u", email: "a@b.c" }),
    ]) {
      const storage = new MemoryStorage();
      storage.setItem(VIEWER_CACHE_KEY, value);
      expect(readCachedViewer(storage, NOW), value).toBeNull();
      expect(storage.raw(VIEWER_CACHE_KEY), value).toBeNull();
    }
  });

  it("clears the cached viewer and tracks a pending logout flag", () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    clearCachedViewer(storage);
    expect(readCachedViewer(storage, NOW)).toBeNull();
    expect(isLogoutPending(storage)).toBe(false);
    setPendingLogout(storage, NOW);
    expect(storage.raw(LOGOUT_PENDING_KEY)).toContain(String(NOW));
    expect(isLogoutPending(storage)).toBe(true);
    clearPendingLogout(storage);
    expect(isLogoutPending(storage)).toBe(false);
  });

  it("is a safe no-op without storage access", () => {
    expect(readCachedViewer(undefined, NOW)).toBeNull();
    expect(() => writeCachedViewer(VIEWER, undefined, NOW)).not.toThrow();
    expect(() => clearCachedViewer(undefined)).not.toThrow();
    expect(() => setPendingLogout(undefined, NOW)).not.toThrow();
    expect(isLogoutPending(undefined)).toBe(false);
  });
});

describe("resolveViewer", () => {
  it("returns a fresh server viewer and caches its identity", async () => {
    const storage = new MemoryStorage();
    const result = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer: async () => VIEWER,
    });
    expect(result).toEqual({
      status: "authenticated",
      viewer: VIEWER,
      source: "server",
      offline: false,
    });
    expect(readCachedViewer(storage, NOW)).toEqual(VIEWER);
  });

  it("treats a definitive server null as signed out, clears the cache and flags expiry", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const result = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer: async () => null,
    });
    expect(result).toEqual({ status: "signed-out", offline: false, expired: true });
    expect(readCachedViewer(storage, NOW)).toBeNull();

    const fresh = new MemoryStorage();
    await expect(
      resolveViewer({ storage: fresh, isOnline: online, fetchViewer: async () => null }),
    ).resolves.toEqual({ status: "signed-out", offline: false, expired: false });
  });

  it("uses the cached viewer when the network fetch fails, including 5xx errors", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const network = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(network).toEqual({
      status: "authenticated",
      viewer: VIEWER,
      source: "cache",
      offline: true,
    });
    expect(readCachedViewer(storage, NOW)).toEqual(VIEWER);

    const serverError = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer: async () => {
        throw Object.assign(new Error("Server error"), { statusCode: 503 });
      },
    });
    expect(serverError.status).toBe("authenticated");
    if (serverError.status === "authenticated") expect(serverError.source).toBe("cache");
  });

  it("returns offline-no-viewer when fetch fails and no valid cache exists", async () => {
    const storage = new MemoryStorage();
    await expect(
      resolveViewer({
        storage,
        isOnline: online,
        fetchViewer: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    ).resolves.toEqual({ status: "offline-no-viewer" });
    // Expired cache is not trusted either.
    const expired = freshWith({ ...VIEWER, cachedAt: NOW - VIEWER_CACHE_TTL_MS - 1 });
    await expect(
      resolveViewer({
        storage: expired,
        isOnline: online,
        now: () => NOW,
        fetchViewer: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    ).resolves.toEqual({ status: "offline-no-viewer" });
  });

  it("clears the cache on a thrown 401/403 instead of trusting it", async () => {
    for (const error of [
      new Response("Unauthorized", { status: 401 }),
      Object.assign(new Error("Forbidden"), { statusCode: 403 }),
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    ]) {
      const storage = freshWith({ ...VIEWER, cachedAt: NOW });
      const fetchViewer = vi.fn(async () => {
        throw error;
      });
      const result = await resolveViewer({
        storage,
        isOnline: online,
        now: () => NOW,
        fetchViewer,
      });
      expect(errorStatus(error)).toBeGreaterThanOrEqual(401);
      expect(isUnauthorizedError(error)).toBe(true);
      expect(result).toEqual({ status: "signed-out", offline: false, expired: true });
      expect(readCachedViewer(storage, NOW)).toBeNull();
    }
  });

  it("never calls the network while offline and serves the cached viewer or offline-no-viewer", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const fetchViewer = vi.fn(async () => VIEWER);
    const cached = await resolveViewer({
      storage,
      isOnline: offline,
      now: () => NOW,
      fetchViewer,
    });
    expect(cached).toEqual({
      status: "authenticated",
      viewer: VIEWER,
      source: "cache",
      offline: true,
    });
    expect(fetchViewer).not.toHaveBeenCalled();

    await expect(
      resolveViewer({ storage: new MemoryStorage(), isOnline: offline, fetchViewer }),
    ).resolves.toEqual({ status: "offline-no-viewer" });
    expect(fetchViewer).not.toHaveBeenCalled();
  });

  it("does not write a stale in-flight viewer after a sign-out bumped the auth epoch", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    let resolveViewerCall!: (value: typeof VIEWER | null) => void;
    const fetchViewer = vi.fn(
      () =>
        new Promise<typeof VIEWER | null>((resolve) => {
          resolveViewerCall = resolve;
        }),
    );
    const pending = resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer,
    });
    await vi.waitFor(() => expect(fetchViewer).toHaveBeenCalledTimes(1));
    await signOut(new QueryClient(), {
      storage,
      isOnline: online,
      logout: async () => new Response(null, { status: 204 }),
    });
    expect(readCachedViewer(storage, NOW)).toBeNull();
    resolveViewerCall(VIEWER);
    await expect(pending).resolves.toEqual({
      status: "signed-out",
      offline: false,
      expired: false,
    });
    expect(readCachedViewer(storage, NOW)).toBeNull();
    expect(storage.raw(VIEWER_CACHE_KEY)).toBeNull();
  });

  it("replays a pending logout online before resolving the viewer", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    setPendingLogout(storage, NOW);
    const logout = vi.fn(async () => new Response(null, { status: 204 }));
    const fetchViewer = vi.fn(async () => VIEWER);
    const result = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      logout,
      fetchViewer,
    });
    expect(logout).toHaveBeenCalledTimes(1);
    expect(fetchViewer).not.toHaveBeenCalled();
    expect(result).toEqual({ status: "signed-out", offline: false, expired: false });
    expect(isLogoutPending(storage)).toBe(false);
    expect(readCachedViewer(storage, NOW)).toBeNull();
  });

  it("keeps the pending logout on a failed sign-in and clears it only after the server marker cookie", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    setPendingLogout(storage, NOW);
    // A cancelled/denied provider flow lands on /auth?problem=true without the marker.
    expect(hasSignedInMarker("")).toBe(false);
    // A forged query flag or lookalike cookie cannot clear the pending logout.
    expect(hasSignedInMarker("signedIn=1")).toBe(false);
    expect(hasSignedInMarker(`${SIGNED_IN_COOKIE}=0`)).toBe(false);
    expect(isLogoutPending(storage)).toBe(true);
    const failedLogout = vi.fn(async () => new Response(null, { status: 500 }));
    const fetchViewer = vi.fn(async () => VIEWER);
    await expect(
      resolveViewer({ storage, isOnline: online, logout: failedLogout, fetchViewer }),
    ).resolves.toEqual({ status: "signed-out", offline: false, expired: false });
    expect(fetchViewer).not.toHaveBeenCalled();
    expect(isLogoutPending(storage)).toBe(true);

    // The server-set marker cookie clears the marker before resolving the new session cookie.
    expect(hasSignedInMarker(`${SIGNED_IN_COOKIE}=1`)).toBe(true);
    clearPendingLogout(storage);
    expect(isLogoutPending(storage)).toBe(false);
    await expect(resolveViewer({ storage, isOnline: online, fetchViewer })).resolves.toEqual({
      status: "authenticated",
      viewer: VIEWER,
      source: "server",
      offline: false,
    });
    expect(fetchViewer).toHaveBeenCalledTimes(1);
  });

  it("keeps the pending logout while offline and on network failure", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    setPendingLogout(storage, NOW);
    const logout = vi.fn(async (): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      resolveViewer({
        storage,
        isOnline: offline,
        logout,
        fetchViewer: async () => {
          throw new Error("should not run");
        },
      }),
    ).resolves.toEqual({ status: "offline-no-viewer" });
    expect(logout).not.toHaveBeenCalled();
    expect(isLogoutPending(storage)).toBe(true);

    await expect(
      resolveViewer({
        storage,
        isOnline: online,
        logout,
        fetchViewer: async () => {
          throw new Error("should not run");
        },
      }),
    ).resolves.toEqual({ status: "signed-out", offline: false, expired: false });
    expect(logout).toHaveBeenCalledTimes(1);
    expect(isLogoutPending(storage)).toBe(true);

    await expect(flushPendingLogout({ storage, isOnline: offline, logout })).resolves.toBe(
      "offline",
    );
    await expect(flushPendingLogout({ storage, isOnline: online, logout })).resolves.toBe("failed");
    logout.mockImplementation(async (): Promise<Response> => new Response(null, { status: 204 }));
    await expect(flushPendingLogout({ storage, isOnline: online, logout })).resolves.toBe(
      "flushed",
    );
    expect(isLogoutPending(storage)).toBe(false);
    await expect(flushPendingLogout({ storage, isOnline: online, logout })).resolves.toBe("none");
  });
});

describe("signOut and auth error helpers", () => {
  it("clears cached viewer and query cache immediately, and replays logout when offline", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const queryClient = new QueryClient();
    queryClient.setQueryData(["sessions", 1], { sessions: [{ id: "local-data" }] });
    const logout = vi.fn(async () => new Response(null, { status: 204 }));
    const result = await signOut(queryClient, { storage, isOnline: offline, logout });
    expect(result).toEqual({ pendingLogout: true });
    expect(queryClient.getQueryData(["sessions", 1])).toBeUndefined();
    expect(readCachedViewer(storage, NOW)).toBeNull();
    expect(isLogoutPending(storage)).toBe(true);
    expect(logout).not.toHaveBeenCalled();
  });

  it("marks the shared pending logout before announcing and awaiting the server logout", async () => {
    const channels: FakeChannel[] = [];
    class FakeChannel {
      private listeners: ((event: { data: unknown }) => void)[] = [];
      constructor(public name: string) {
        channels.push(this);
      }
      addEventListener(_type: string, listener: (event: { data: unknown }) => void) {
        this.listeners.push(listener);
      }
      removeEventListener(_type: string, listener: (event: { data: unknown }) => void) {
        this.listeners = this.listeners.filter((item) => item !== listener);
      }
      postMessage(data: unknown) {
        for (const channel of channels) {
          if (channel === this) continue;
          for (const listener of channel.listeners) listener({ data });
        }
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const events: string[] = [];
    let releaseLogout!: () => void;
    const logoutGate = new Promise<Response>((resolve) => {
      releaseLogout = () => resolve(new Response(null, { status: 204 }));
    });
    const unsubscribe = subscribeSignOut(() => {
      events.push("announced");
      expect(isLogoutPending(storage)).toBe(true);
      expect(storage.raw(LOGOUT_PENDING_KEY)).toBeTruthy();
      expect(readCachedViewer(storage, NOW)).toBeNull();
      expect(readAuthEpoch(storage)).toBe(1);
    }, storage);
    const signingOut = signOut(new QueryClient(), {
      storage,
      isOnline: online,
      logout: () => {
        events.push("logout-requested");
        return logoutGate;
      },
    });
    await vi.waitFor(() => expect(events).toContain("announced"));
    expect(isLogoutPending(storage)).toBe(true);
    expect(readAuthEpoch(storage)).toBe(1);
    expect(storage.getItem(SIGN_OUT_STORAGE_KEY)).toBeTruthy();
    // While the logout request is in flight, other tabs resolve signed-out without
    // querying the still-valid server viewer.
    const fetchViewer = vi.fn(async () => VIEWER);
    let flushes = 0;
    const resolution = await resolveViewer({
      storage,
      isOnline: online,
      now: () => NOW,
      fetchViewer,
      logout: async () => {
        flushes++;
        return new Response(null, { status: 204 });
      },
    });
    expect(flushes).toBe(1);
    expect(fetchViewer).not.toHaveBeenCalled();
    expect(resolution).toEqual({ status: "signed-out", offline: false, expired: false });
    expect(isLogoutPending(storage)).toBe(false);
    expect(storage.raw(AUTH_EPOCH_KEY)).toBe("1");
    releaseLogout();
    await expect(signingOut).resolves.toEqual({ pendingLogout: false });
    expect(events[0]).toBe("announced");
    expect(events).toContain("logout-requested");
    expect(isLogoutPending(storage)).toBe(false);
    unsubscribe();
    vi.unstubAllGlobals();
  });

  it("sets the pending logout flag when the online POST fails, and clears nothing else", async () => {
    const storage = freshWith({ ...VIEWER, cachedAt: NOW });
    const queryClient = new QueryClient();
    const result = await signOut(queryClient, {
      storage,
      isOnline: online,
      logout: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(result).toEqual({ pendingLogout: true });
    expect(isLogoutPending(storage)).toBe(true);

    const ok = await signOut(new QueryClient(), {
      storage: freshWith({ ...VIEWER, cachedAt: NOW }),
      isOnline: online,
      logout: async () => new Response(null, { status: 303 }),
    });
    expect(ok).toEqual({ pendingLogout: false });
  });

  it("propagates sign-out to other tabs through storage and BroadcastChannel without touching IndexedDB", async () => {
    const channels: FakeChannel[] = [];
    class FakeChannel {
      private listeners: ((event: { data: unknown }) => void)[] = [];
      constructor(public name: string) {
        channels.push(this);
      }
      addEventListener(_type: string, listener: (event: { data: unknown }) => void) {
        this.listeners.push(listener);
      }
      removeEventListener(_type: string, listener: (event: { data: unknown }) => void) {
        this.listeners = this.listeners.filter((item) => item !== listener);
      }
      postMessage(data: unknown) {
        for (const channel of channels) {
          if (channel === this) continue;
          for (const listener of channel.listeners) listener({ data });
        }
      }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const storage = new MemoryStorage();
    const listener = vi.fn();
    const unsubscribe = subscribeSignOut(listener, storage);
    const queryClient = new QueryClient();
    queryClient.setQueryData(["private"], "data");
    await signOut(queryClient, {
      storage,
      isOnline: offline,
      logout: async () => new Response(null, { status: 204 }),
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(storage.getItem(SIGN_OUT_STORAGE_KEY)).toBeTruthy();
    expect(queryClient.getQueryData(["private"])).toBeUndefined();

    // A storage event from another tab also notifies.
    target.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: SIGN_OUT_STORAGE_KEY,
        newValue: JSON.stringify({ at: 1 }),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    announceSignOut(storage, 2);
    expect(listener).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("recognizes 401/403 errors across Response and server-function shapes", () => {
    expect(isUnauthorizedError(new Response("no", { status: 401 }))).toBe(true);
    expect(isUnauthorizedError({ status: 403 })).toBe(true);
    expect(isUnauthorizedError({ statusCode: 401 })).toBe(true);
    expect(isUnauthorizedError({ response: { status: 401 } })).toBe(true);
    expect(isUnauthorizedError({ originalResponse: { getStatus: () => 401 } })).toBe(true);
    // Server functions serialize plain errors with only their message.
    expect(isUnauthorizedError(new Error("Unauthorized"))).toBe(true);
    expect(isUnauthorizedError(new Error("not signed in"))).toBe(true);
    expect(isUnauthorizedError(new Error("Failed to fetch"))).toBe(false);
    expect(isUnauthorizedError(new Error("DeepSeek Unauthorized request"))).toBe(false);
    expect(errorStatus(null)).toBeNull();
  });

  it("fails fast on offline/4xx and retries transient online errors", () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(shouldRetryQuery(0, new TypeError("Failed to fetch"))).toBe(false);
    vi.stubGlobal("navigator", { onLine: true });
    expect(shouldRetryQuery(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(shouldRetryQuery(3, new TypeError("Failed to fetch"))).toBe(false);
    expect(shouldRetryQuery(0, new Response("no", { status: 401 }))).toBe(false);
    expect(shouldRetryQuery(0, new Response("bad", { status: 400 }))).toBe(false);
    expect(shouldRetryQuery(0, new Response("err", { status: 503 }))).toBe(true);
    vi.unstubAllGlobals();
  });
});
