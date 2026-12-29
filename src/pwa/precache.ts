/**
 * Precache manifest rules for the Snag service worker. These functions are pure
 * so they can be unit tested without running a production build.
 */

/**
 * Explicit allowlist of static files from `public/` that are safe to precache.
 * Deliberately excludes `report-*.ttf` (server-side PDF fonts, never needed in the
 * browser), source maps and anything private. The build plugin verifies each file
 * exists before emitting `sw.js`.
 */
export const STATIC_PRECACHE_PATHS = [
  "/manifest.webmanifest",
  "/favicon.svg",
  "/pcm-tap.js",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/fonts/hanken-grotesk-latin-wght-normal.woff2",
  "/fonts/dm-mono-latin-400-normal.woff2",
  "/fonts/dm-mono-latin-500-normal.woff2",
] as const;

export function normalizePublicPath(fileName: string): string {
  const trimmed = fileName
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\/*/, "");
  return `/${trimmed}`;
}

/** Only hashed client JS/CSS bundle output is precached; never maps, sw.js or report fonts. */
export function isPrecacheBundleFile(fileName: string): boolean {
  const path = normalizePublicPath(fileName);
  if (path === "/sw.js" || path.endsWith("/sw.js")) return false;
  if (path.endsWith(".map")) return false;
  if (path.toLowerCase().endsWith(".ttf")) return false;
  if (/(^|\/)report-[^/]+\.ttf$/i.test(path)) return false;
  return /\.(js|css)$/i.test(path);
}

/** 32-bit FNV-1a hash rendered as 8 lowercase hex chars. */
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Version cache names start with a UTC timestamp of the build so prefixes sort
 * chronologically (the activate handler keeps the current and the most recent
 * previous cache), and end with a content hash identifying the precached files.
 * Every build gets a fresh timestamp, so a redeploy (even with identical content)
 * creates a new version and activates its precache.
 */
export function createCacheVersion(urls: readonly string[], now: number): string {
  const date = new Date(now);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  const stamp =
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  return `${stamp}-${shortHash([...urls].sort().join("\n"))}`;
}

export interface PrecacheManifest {
  version: string;
  urls: string[];
}

export interface PrecacheManifestInput {
  bundleFileNames: readonly string[];
  staticFiles?: readonly string[];
  now?: number;
}

export function createPrecacheManifest(input: PrecacheManifestInput): PrecacheManifest {
  const bundle = input.bundleFileNames.map(normalizePublicPath).filter(isPrecacheBundleFile);
  const statics = (input.staticFiles ?? STATIC_PRECACHE_PATHS).map(normalizePublicPath);
  const urls = [...new Set([...bundle, ...statics])].sort();
  return {
    urls,
    version: createCacheVersion(urls, input.now ?? Date.now()),
  };
}

/** True when a precache list accidentally contains something that must stay private or heavy. */
export function findForbiddenPrecacheEntry(urls: readonly string[]): string | null {
  for (const raw of urls) {
    const path = normalizePublicPath(raw);
    if (path === "/sw.js") return raw;
    if (path.endsWith(".map")) return raw;
    if (path.toLowerCase().endsWith(".ttf")) return raw;
    if (
      path === "/api" ||
      path.startsWith("/api/") ||
      path === "/files" ||
      path.startsWith("/files/") ||
      path === "/_serverFn" ||
      path.startsWith("/_serverFn/") ||
      path === "/auth" ||
      path.startsWith("/auth/") ||
      path === "/healthz"
    ) {
      return raw;
    }
  }
  return null;
}
