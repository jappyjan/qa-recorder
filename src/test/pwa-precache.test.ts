// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  STATIC_PRECACHE_PATHS,
  createCacheVersion,
  createPrecacheManifest,
  findForbiddenPrecacheEntry,
  isPrecacheBundleFile,
} from "@/pwa/precache";
import { serviceWorkerSource } from "@/pwa/service-worker-template";
import { isSwBypassPath, isSwNavigation } from "@/pwa/sw-policy";

describe("PWA precache manifest rules", () => {
  const now = Date.UTC(2026, 11, 29, 17, 0, 0);

  it("includes hashed JS/CSS bundle files and the explicit static allowlist", () => {
    const manifest = createPrecacheManifest({
      bundleFileNames: [
        "assets/index-abc123.js",
        "assets/styles-def456.css",
        "assets/lazy-chunk.js",
      ],
      now,
    });
    expect(manifest.urls).toContain("/assets/index-abc123.js");
    expect(manifest.urls).toContain("/assets/styles-def456.css");
    expect(manifest.urls).toContain("/assets/lazy-chunk.js");
    for (const path of STATIC_PRECACHE_PATHS) expect(manifest.urls).toContain(path);
    expect(manifest.urls).toContain("/manifest.webmanifest");
    expect(manifest.urls).toContain("/pcm-tap.js");
    expect(manifest.urls).toContain("/icons/icon-192.png");
    expect(manifest.urls).toContain("/icons/icon-maskable-512.png");
    expect(manifest.urls).toContain("/fonts/hanken-grotesk-latin-wght-normal.woff2");
    expect(manifest.urls).toEqual([...manifest.urls].sort());
  });

  it("excludes source maps, sw.js, TTF report fonts and non-JS/CSS files", () => {
    const manifest = createPrecacheManifest({
      bundleFileNames: [
        "assets/index-abc123.js",
        "assets/index-abc123.js.map",
        "assets/styles-def456.css",
        "sw.js",
        "fonts/report-Bold.ttf",
        "fonts/report-Regular.ttf",
        "assets/font.woff2",
        "assets/logo.png",
      ],
      now,
    });
    expect(manifest.urls).not.toContain("/assets/index-abc123.js.map");
    expect(manifest.urls).not.toContain("/sw.js");
    expect(manifest.urls).not.toContain("/fonts/report-Bold.ttf");
    expect(manifest.urls).not.toContain("/fonts/report-Regular.ttf");
    expect(manifest.urls).not.toContain("/assets/font.woff2");
    expect(manifest.urls).not.toContain("/assets/logo.png");
    expect(isPrecacheBundleFile("assets/app.js")).toBe(true);
    expect(isPrecacheBundleFile("assets/app.css")).toBe(true);
    expect(isPrecacheBundleFile("assets/app.js.map")).toBe(false);
    expect(isPrecacheBundleFile("sw.js")).toBe(false);
    expect(isPrecacheBundleFile("fonts/report-Bold.ttf")).toBe(false);
  });

  it("creates chronological versioned cache names based on the content hash", () => {
    const urls = ["/assets/a.js", "/manifest.webmanifest"];
    const first = createCacheVersion(urls, now);
    expect(first).toMatch(/^20261229170000-[0-9a-f]{8}$/);
    expect(createCacheVersion(urls, now + 60_000)).toMatch(/^20261229170100-/);
    expect(createCacheVersion([...urls].reverse(), now)).toBe(first);
    expect(createCacheVersion(["/assets/b.js"], now)).not.toBe(first);
  });

  it("flags forbidden precache entries", () => {
    expect(findForbiddenPrecacheEntry(["/assets/a.js", "/manifest.webmanifest"])).toBeNull();
    expect(findForbiddenPrecacheEntry(["/assets/a.js.map"])).toBe("/assets/a.js.map");
    expect(findForbiddenPrecacheEntry(["/sw.js"])).toBe("/sw.js");
    expect(findForbiddenPrecacheEntry(["/fonts/report-Bold.ttf"])).toBe("/fonts/report-Bold.ttf");
    expect(findForbiddenPrecacheEntry(["/api/files/x"])).toBe("/api/files/x");
    expect(findForbiddenPrecacheEntry(["/files"])).toBe("/files");
    expect(findForbiddenPrecacheEntry(["/_serverFn/getViewer"])).toBe("/_serverFn/getViewer");
    expect(findForbiddenPrecacheEntry(["/auth/login"])).toBe("/auth/login");
    expect(findForbiddenPrecacheEntry(["/auth"])).toBe("/auth");
    expect(findForbiddenPrecacheEntry(["/healthz"])).toBe("/healthz");
  });

  it("bypasses API, files, raw auth endpoints, server functions, healthz and the worker itself", () => {
    for (const path of [
      "/api",
      "/api/files/session/media/a.webm",
      "/files",
      "/files/upload-id",
      "/auth/login",
      "/auth/logout",
      "/auth/callback",
      "/_serverFn",
      "/_serverFn/abc123",
      "/healthz",
      "/healthz/",
      "/sw.js",
    ]) {
      expect(isSwBypassPath(path), path).toBe(true);
    }
    for (const path of ["/auth", "/", "/sessions", "/record", "/assets/app.js", "/fonts/x.woff2"]) {
      expect(isSwBypassPath(path), path).toBe(false);
    }
    expect(isSwBypassPath("/files-extra")).toBe(false);
    expect(isSwBypassPath("/auth-extra")).toBe(false);
  });

  it("classifies navigations by mode or HTML accept header", () => {
    expect(isSwNavigation({ mode: "navigate" })).toBe(true);
    expect(
      isSwNavigation({ mode: "cors", headers: new Headers({ accept: "text/html,*/*" }) }),
    ).toBe(true);
    expect(isSwNavigation({ mode: "cors", headers: new Headers({ accept: "*/*" }) })).toBe(false);
  });

  it("emits a worker with versioned caches, bypass lists and no skipWaiting in install", () => {
    const manifest = createPrecacheManifest({
      bundleFileNames: ["assets/index-abc123.js"],
      now,
    });
    const source = serviceWorkerSource({
      version: manifest.version,
      precacheUrls: manifest.urls,
    });
    expect(source).toContain(`"version": "${manifest.version}"`);
    expect(source).toContain(`"snag-precache-" + VERSION`);
    expect(source).toContain(`"snag-shell-" + VERSION`);
    expect(source).toContain("/assets/index-abc123.js");
    expect(source).toContain('"/auth/"');
    expect(source).toContain('"/_serverFn/"');
    expect(source).toContain('"/api/"');
    expect(source).toContain('"/files/"');
    expect(source).not.toContain("report-Bold.ttf");
    expect(source).toContain("SKIP_WAITING");
    expect(source).toContain("snag-sync");
    // skipWaiting is only invoked from the message handler, never during install.
    const installBlock = source.slice(
      source.indexOf('addEventListener("install"'),
      source.indexOf('addEventListener("activate"'),
    );
    expect(installBlock).not.toMatch(/skipWaiting\s*\(/);
  });
});
