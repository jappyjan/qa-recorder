import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsconfigPaths from "vite-tsconfig-paths";
import { nitro } from "nitro/vite";
import { snagPwaPlugin } from "./src/pwa/vite-plugin";

export default defineConfig(({ command }) => ({
  plugins: [
    tailwindcss(),
    tsconfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart({
      // Redirect TanStack Start's bundled server entry to src/server.ts (raw auth/file/TUS routes + SSR).
      server: { entry: "server" },
      importProtection: {
        behavior: "error",
        client: {
          files: ["**/server/**"],
          specifiers: ["server-only"],
        },
      },
    }),
    snagPwaPlugin(),
    // The self-hosted build is a long-running Node server; no Cloudflare/Workers target.
    ...(command === "build"
      ? [
          nitro({
            preset: process.env["NITRO_PRESET"]?.trim() || "node-server",
            routeRules: {
              // The worker script must be revalidated so a deploy is noticed promptly.
              "/sw.js": {
                headers: { "cache-control": "no-cache, no-store, must-revalidate" },
              },
              "/manifest.webmanifest": {
                headers: {
                  "content-type": "application/manifest+json; charset=utf-8",
                  "cache-control": "no-cache",
                },
              },
            },
          }),
        ]
      : []),
    viteReact(),
  ],
  css: { transformer: "lightningcss" },
  resolve: {
    alias: { "@": `${process.cwd()}/src` },
    dedupe: [
      "react",
      "react-dom",
      "@tanstack/react-router",
      "@tanstack/react-query",
      "@tanstack/react-start",
    ],
  },
}));
