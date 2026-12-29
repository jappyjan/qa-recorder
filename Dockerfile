# Production image for Snag (qa-recorder) — TanStack Start + Nitro.
#
# Stage 1 builds the app with Bun. NITRO_PRESET=node-server makes Nitro emit a
# self-contained Node HTTP server in .output/ (the Lovable dev sandbox builds
# for Cloudflare Workers, which cannot run here).
#
# Stage 2 is a minimal Node runtime that only contains the built .output/.
# No database or persistent volume is needed: all state lives in Supabase.

FROM oven/bun:1 AS build
WORKDIR /app

# Vite inlines VITE_* values into the browser bundle at build time. They are
# public client values, never secrets. Declared before the dependency install so
# a changed value invalidates the cache.
#
# PENDING (non-Supabase data layer): the two ARG names below are what the current
# source reads (src/integrations/supabase/client.ts, src/lib/recorder/upload.ts).
# Keep them in sync with docker-compose.yml `build.args` and .env.example; rename
# or add ARGs when the chosen backend's build-time variables change.
ARG VITE_SUPABASE_URL=""
ARG VITE_SUPABASE_PUBLISHABLE_KEY=""
ENV VITE_SUPABASE_URL=${VITE_SUPABASE_URL} \
    VITE_SUPABASE_PUBLISHABLE_KEY=${VITE_SUPABASE_PUBLISHABLE_KEY} \
    NITRO_PRESET=node-server

# Install dependencies first so this layer is cached across source changes.
# (NODE_ENV is intentionally not "production" here, or devDependencies would be skipped.)
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build && test -f .output/server/index.mjs

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

COPY --from=build --chown=node:node /app/.output ./.output

# Recordings/screenshots (and an optional SQLite file) persist on a volume mounted
# at /data. Create the directory as `node` so a fresh empty named volume inherits
# that ownership and the non-root process can write to it.
RUN mkdir -p /data/recordings && chown -R node:node /data

USER node
EXPOSE 3000

# The SSR landing page returns 200 without touching the database or DeepSeek, so
# this checks the whole Node server rather than just a static file.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", ".output/server/index.mjs"]
