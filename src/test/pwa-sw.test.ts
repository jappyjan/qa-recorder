// @vitest-environment node
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { serviceWorkerSource } from "@/pwa/service-worker-template";

const ORIGIN = "https://snag.test";
const VERSION = "20261229170000-abc12345";
const PRECACHE_URLS = [
  "/assets/app-abc.js",
  "/assets/style-abc.css",
  "/manifest.webmanifest",
  "/pcm-tap.js",
  "/fonts/dm-mono-latin-400-normal.woff2",
];
const SHELL_HTML = "<!doctype html><html><body>snag shell</body></html>";

class FakeCache {
  readonly entries = new Map<string, Response>();
  async put(request: string | Request, response: Response): Promise<void> {
    const url = typeof request === "string" ? request : request.url;
    this.entries.set(url, response.clone());
  }
  async match(request: string | Request): Promise<Response | undefined> {
    const url = typeof request === "string" ? request : request.url;
    const hit = this.entries.get(url);
    return hit ? hit.clone() : undefined;
  }
  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

class FakeCaches {
  readonly map = new Map<string, FakeCache>();
  async open(name: string): Promise<FakeCache> {
    let cache = this.map.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.map.set(name, cache);
    }
    return cache;
  }
  async keys(): Promise<string[]> {
    return [...this.map.keys()];
  }
  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }
}

type Listener = (event: Record<string, unknown>) => void;

interface HarnessOptions {
  fetchImpl?: (request: Request) => Promise<Response> | Response;
  windowClients?: { postMessage(message: unknown): void }[];
}

function defaultFetch(request: Request): Response {
  const url = new URL(request.url);
  if (url.pathname === "/") {
    return new Response(SHELL_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  return new Response(`asset:${url.pathname}`, {
    headers: {
      "content-type": url.pathname.endsWith(".css") ? "text/css" : "text/javascript",
    },
  });
}

function createHarness(options: HarnessOptions = {}) {
  const listeners = new Map<string, Listener[]>();
  const caches = new FakeCaches();
  const fetchLog: { url: string; credentials: string; cache: string; mode: string }[] = [];
  const state = {
    skipWaiting: 0,
    claim: 0,
    posted: [] as unknown[],
  };
  const clients = {
    claim: async () => {
      state.claim++;
    },
    matchAll: async () => options.windowClients ?? [],
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener(type: string, listener: Listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    skipWaiting() {
      state.skipWaiting++;
      return Promise.resolve();
    },
    clients,
  };
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      typeof Request !== "undefined" && input instanceof Request
        ? input
        : new Request(String(input), init);
    fetchLog.push({
      url: request.url,
      credentials: request.credentials,
      cache: request.cache,
      mode: request.mode,
    });
    return (options.fetchImpl ?? defaultFetch)(request);
  };
  const source = serviceWorkerSource({ version: VERSION, precacheUrls: PRECACHE_URLS });
  runInNewContext(source, {
    self,
    caches,
    fetch: fetchMock,
    Request,
    Response,
    Headers,
    URL,
    console,
  });

  async function dispatch(
    type: string,
    init: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const waits: Promise<unknown>[] = [];
    const event: Record<string, unknown> = {
      ...init,
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      },
      respondWith(promise: Response | Promise<Response>) {
        event["response"] = promise;
      },
    };
    for (const listener of listeners.get(type) ?? []) listener(event);
    await Promise.all(waits);
    return event;
  }

  async function request(path: string, init: RequestInit = {}): Promise<Request> {
    return new Request(`${ORIGIN}${path}`, init);
  }

  return { caches, fetchLog, state, dispatch, request };
}

async function install(h: ReturnType<typeof createHarness>) {
  await h.dispatch("install");
}

describe("generated service worker", () => {
  it("precaches the allowlist credentials-omit and caches the unauthenticated shell without skipWaiting", async () => {
    const h = createHarness();
    await install(h);
    const precache = h.caches.map.get(`snag-precache-${VERSION}`);
    expect(precache).toBeDefined();
    expect([...precache!.entries.keys()].sort()).toEqual(
      PRECACHE_URLS.map((path) => `${ORIGIN}${path}`).sort(),
    );
    const shell = h.caches.map.get(`snag-shell-${VERSION}`);
    expect(await shell?.match(`${ORIGIN}/__snag_shell__`)).toBeDefined();
    expect(h.state.skipWaiting).toBe(0);
    const shellFetch = h.fetchLog.find((entry) => entry.url === `${ORIGIN}/`);
    expect(shellFetch?.credentials).toBe("omit");
    expect(shellFetch?.cache).toBe("reload");
    const assetFetch = h.fetchLog.find((entry) => entry.url === `${ORIGIN}/assets/app-abc.js`);
    expect(assetFetch?.credentials).toBe("omit");
  });

  it("does not cache a shell response that sets a cookie or is not HTML", async () => {
    const withCookie = createHarness({
      fetchImpl: (request) => {
        if (new URL(request.url).pathname === "/") {
          return new Response(SHELL_HTML, {
            headers: {
              "content-type": "text/html",
              "set-cookie": "snag_session=secret; HttpOnly",
            },
          });
        }
        return defaultFetch(request);
      },
    });
    await install(withCookie);
    expect(withCookie.caches.map.get(`snag-shell-${VERSION}`)).toBeUndefined();

    const notHtml = createHarness({
      fetchImpl: (request) => {
        if (new URL(request.url).pathname === "/") {
          return new Response("{}", { headers: { "content-type": "application/json" } });
        }
        return defaultFetch(request);
      },
    });
    await install(notHtml);
    expect(notHtml.caches.map.get(`snag-shell-${VERSION}`)).toBeUndefined();
  });

  it("rejects install when a precache asset cannot be fetched", async () => {
    const h = createHarness({
      fetchImpl: (request) => {
        if (new URL(request.url).pathname === "/assets/app-abc.js") {
          return new Response("missing", { status: 404 });
        }
        return defaultFetch(request);
      },
    });
    await expect(install(h)).rejects.toThrow(/Snag precache failed/);
  });

  it("never intercepts bypassed paths, non-GET or cross-origin requests", async () => {
    const h = createHarness();
    await install(h);
    const fetchesAfterInstall = h.fetchLog.length;
    for (const path of [
      "/api/files/abc/media/a.webm",
      "/files/upload-1",
      "/auth/login",
      "/auth/logout",
      "/auth/callback?code=x",
      "/_serverFn/getViewer",
      "/healthz",
      "/sw.js",
    ]) {
      const event = await h.dispatch("fetch", { request: await h.request(path) });
      expect(event["response"], path).toBeUndefined();
    }
    const post = await h.dispatch("fetch", {
      request: await h.request("/assets/app-abc.js", { method: "POST" }),
    });
    expect(post["response"]).toBeUndefined();
    const crossOrigin = await h.dispatch("fetch", {
      request: new Request("https://other.test/assets/app-abc.js"),
    });
    expect(crossOrigin["response"]).toBeUndefined();
    const unknown = await h.dispatch("fetch", { request: await h.request("/sessions.json") });
    expect(unknown["response"]).toBeUndefined();
    expect(h.fetchLog.length).toBe(fetchesAfterInstall);
  });

  it("serves allowlisted static files cache-first and can fall back to the previous version cache", async () => {
    const h = createHarness();
    await install(h);
    const fetchesAfterInstall = h.fetchLog.length;
    const cached = await h.dispatch("fetch", {
      request: await h.request("/assets/app-abc.js"),
    });
    const response = await (cached["response"] as Promise<Response>);
    expect(await response.text()).toBe("asset:/assets/app-abc.js");
    expect(h.fetchLog.length).toBe(fetchesAfterInstall);

    // Remove the current entry, put it in a previous version cache: still served offline.
    const current = h.caches.map.get(`snag-precache-${VERSION}`)!;
    current.entries.delete(`${ORIGIN}/assets/app-abc.js`);
    const previous = await h.caches.open("snag-precache-20260101000000-older");
    await previous.put(`${ORIGIN}/assets/app-abc.js`, new Response("old-version-asset"));
    const fallback = await h.dispatch("fetch", {
      request: await h.request("/assets/app-abc.js"),
    });
    expect(await (await (fallback["response"] as Promise<Response>)).text()).toBe(
      "old-version-asset",
    );
    expect(h.fetchLog.length).toBe(fetchesAfterInstall);

    // Re-fetching a cache miss from the network populates the current cache if safe.
    const miss = await h.dispatch("fetch", {
      request: await h.request("/manifest.webmanifest"),
    });
    expect(await (await (miss["response"] as Promise<Response>)).text()).toBe(
      "asset:/manifest.webmanifest",
    );
  });

  it("handles navigations network-first without caching HTML, and falls back to the cached shell offline", async () => {
    let offline = false;
    const h = createHarness({
      fetchImpl: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/") return defaultFetch(request);
        if (path !== "/record") return defaultFetch(request);
        if (offline) return Promise.reject(new TypeError("Failed to fetch"));
        return new Response("<!doctype html><html><body>private page</body></html>", {
          headers: { "content-type": "text/html", "set-cookie": "snag_session=1" },
        });
      },
    });
    await install(h);
    const online = await h.dispatch("fetch", {
      request: await h.request("/record", { headers: { accept: "text/html" } }),
    });
    expect(await (await (online["response"] as Promise<Response>)).text()).toContain(
      "private page",
    );
    // Navigation HTML is never stored in the shell cache.
    const shell = h.caches.map.get(`snag-shell-${VERSION}`)!;
    expect([...shell.entries.keys()]).toEqual([`${ORIGIN}/__snag_shell__`]);
    const cachedShell = await shell.match(`${ORIGIN}/__snag_shell__`);
    expect(cachedShell).toBeDefined();
    expect(await cachedShell!.text()).toBe(SHELL_HTML);

    offline = true;
    const offlineNav = await h.dispatch("fetch", {
      request: await h.request("/record", { headers: { accept: "text/html" } }),
    });
    const fallback = await (offlineNav["response"] as Promise<Response>);
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toBe(SHELL_HTML);
  });

  it("returns the minimal offline page when no shell was cached", async () => {
    let offline = false;
    const h = createHarness({
      fetchImpl: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/") {
          return new Response(SHELL_HTML, { headers: { "content-type": "text/html" } });
        }
        if (offline && path === "/sessions")
          return Promise.reject(new TypeError("Failed to fetch"));
        return defaultFetch(request);
      },
    });
    await install(h);
    offline = true;
    await h.caches.delete(`snag-shell-${VERSION}`);
    const nav = await h.dispatch("fetch", {
      request: await h.request("/sessions", { headers: { accept: "text/html" } }),
    });
    const response = await (nav["response"] as Promise<Response>);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("Snag is offline");
  });

  it("prunes old caches on activate, keeping the current and one previous version", async () => {
    const h = createHarness();
    await h.caches.open("snag-precache-20250101000000-old");
    await h.caches.open("snag-precache-20260101000000-older");
    await h.caches.open("snag-shell-20250101000000-old");
    await h.caches.open("snag-shell-20260101000000-older");
    await h.caches.open("unrelated-cache");
    await install(h);
    await h.dispatch("activate");
    const names = (await h.caches.keys()).sort();
    expect(names).toEqual(
      [
        "snag-precache-20260101000000-older",
        `snag-precache-${VERSION}`,
        "snag-shell-20260101000000-older",
        `snag-shell-${VERSION}`,
        "unrelated-cache",
      ].sort(),
    );
    expect(h.state.claim).toBe(1);
  });

  it("only activates a waiting worker when the page posts SKIP_WAITING", async () => {
    const h = createHarness();
    await install(h);
    expect(h.state.skipWaiting).toBe(0);
    await h.dispatch("message", { data: { type: "other" } });
    expect(h.state.skipWaiting).toBe(0);
    await h.dispatch("message", { data: { type: "SKIP_WAITING" } });
    expect(h.state.skipWaiting).toBe(1);
  });

  it("wakes open window clients on the snag-sync Background Sync tag", async () => {
    const posted: unknown[] = [];
    const wakeClients = [{ postMessage: (message: unknown) => posted.push(message) }];
    const h = createHarness({ windowClients: wakeClients });
    await install(h);
    await h.dispatch("sync", { tag: "other-tag" });
    expect(posted).toEqual([]);
    await h.dispatch("sync", { tag: "snag-sync" });
    expect(posted).toEqual([{ type: "snag:sync", reason: "background-sync" }]);
  });
});
