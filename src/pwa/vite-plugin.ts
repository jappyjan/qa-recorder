import { existsSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import {
  STATIC_PRECACHE_PATHS,
  createPrecacheManifest,
  findForbiddenPrecacheEntry,
} from "./precache";
import { serviceWorkerSource } from "./service-worker-template";

export interface SnagPwaPluginOptions {
  /** Override the build clock in tests. */
  now?: () => number;
}

/**
 * Emits `sw.js` into the client build output (`.output/public/sw.js`) with the
 * precache manifest of all hashed client JS/CSS chunks plus the static allowlist.
 * Runs in the client environment's generateBundle, before Nitro copies public
 * assets and builds its static asset list, so `/sw.js` is served like any other
 * public file.
 */
export function snagPwaPlugin(options: SnagPwaPluginOptions = {}): Plugin {
  let publicDir = "";
  return {
    name: "snag-precache-service-worker",
    apply: "build",
    configResolved(config) {
      publicDir = config.publicDir || path.resolve(config.root, "public");
    },
    generateBundle(_outputOptions, bundle) {
      // Only the browser (client) build: the SSR/nitro environments have their own bundles.
      if (this.environment && this.environment.name !== "client") return;
      const missing = STATIC_PRECACHE_PATHS.filter(
        (publicPath) => !existsSync(path.join(publicDir, publicPath.replace(/^\//, ""))),
      );
      if (missing.length > 0) {
        this.error(`PWA precache files are missing from public/: ${missing.join(", ")}`);
      }
      const manifest = createPrecacheManifest({
        bundleFileNames: Object.keys(bundle),
        now: options.now?.() ?? Date.now(),
      });
      const forbidden = findForbiddenPrecacheEntry(manifest.urls);
      if (forbidden) {
        this.error(`Refusing to precache a private or unsupported file: ${forbidden}`);
      }
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: serviceWorkerSource({
          version: manifest.version,
          precacheUrls: manifest.urls,
        }),
      });
    },
  };
}
