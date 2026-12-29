# Production image for Snag (qa-recorder) — TanStack Start + Nitro.
#
# Stage 1 builds the app with Bun. vite.config.ts configures Nitro for a Node
# server (preset node-server by default; NITRO_PRESET overrides it), and this
# Dockerfile sets NITRO_PRESET=node-server so the build emits a self-contained
# Node HTTP server in .output/.
#
# Stage 2 is a minimal Node runtime with .output/ (plus any SQL migration files
# if present — the schema itself is embedded in src/lib/migrations.server.ts).
# No configuration is baked into the image: everything comes from runtime
# environment variables. Recordings live on a volume at /data.

FROM oven/bun:1 AS build
WORKDIR /app

# Node server target for Nitro (one process serves SSR, server functions, OIDC
# routes, /files and /api/*).
ENV NITRO_PRESET=node-server

# Install dependencies first so this layer is cached across source changes.
# (NODE_ENV is intentionally not "production" here, or devDependencies would be skipped.)
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build && test -f .output/server/index.mjs

# The app currently embeds its schema in src/lib/migrations.server.ts and applies it
# at boot, so no files are required. As a safety net, any SQL migration/schema
# directories present in the repo are copied into the runtime image at the same
# relative path under /app. .dockerignore keeps them in the build context.
RUN mkdir -p /app/runtime-files \
 && if [ -d drizzle ]; then cp -a drizzle /app/runtime-files/drizzle; fi \
 && if [ -d migrations ]; then cp -a migrations /app/runtime-files/migrations; fi \
 && if [ -d db ]; then cp -a db /app/runtime-files/db; fi \
 && if [ -d sql ]; then cp -a sql /app/runtime-files/sql; fi \
 && for f in *.sql; do [ -f "$f" ] && cp -a "$f" /app/runtime-files/; done; \
    touch /app/runtime-files/.keep

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    RECORDINGS_DIR=/data/recordings

COPY --from=build --chown=node:node /app/.output ./.output
COPY --from=build --chown=node:node /app/runtime-files/ ./

# Recordings/screenshots persist on the `snag-data` volume mounted at /data. Create
# the directory as `node` so a fresh empty named volume inherits that ownership
# and the non-root process can write to it.
RUN mkdir -p /data/recordings && chown -R node:node /data

USER node
EXPOSE 3000

# Health: the app's readiness route is GET /healthz (200 {"ok":true}). If an older
# build does not serve it (404), fall back to GET / and accept any non-5xx answer,
# because / may redirect to /auth. The probe never needs external network access.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const b='http://127.0.0.1:'+(process.env.PORT||3000);fetch(b+'/healthz',{redirect:'manual'}).then(r=>r.status!==404?process.exit(r.ok?0:1):fetch(b+'/',{redirect:'manual'}).then(x=>process.exit(x.status<500?0:1))).catch(()=>process.exit(1))"]

CMD ["node", ".output/server/index.mjs"]
