# 02 — Deploying Snag on Coolify

Minimal self-hosted shape: **one app container** (TanStack Start SSR, built by Coolify from
`Dockerfile`) + **one named Docker volume** for recordings/screenshots + a **small database**
(a Coolify Postgres resource, or the optional `db` service, or SQLite on the same volume).
Coolify's Traefik proxy terminates HTTPS and routes the public domain to container port 3000.
No S3/MinIO, Redis, queue, self-hosted Supabase or separate worker: DeepSeek is called from the
app's own server functions.

> **Pending:** the non-Supabase data layer (plain Postgres + OIDC auth + local file storage, or
> SQLite) is still being decided in code. Variables marked *provisional* below are the expected
> names and may be renamed when that lands. Today's source still reads the `VITE_SUPABASE_*` /
> `SUPABASE_*` placeholders for auth/data — a deploy works, but sign-in and data need the new
> data layer (or those values temporarily pointed at a compatible backend).

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | Multi-stage build: Bun installs and builds with `NITRO_PRESET=node-server`; runtime is `node:24-alpine` with only `.output/`, non-root `node` user, healthcheck, port 3000. |
| `.dockerignore` | Keeps `.env*`, `node_modules`, build output, git metadata and docs out of the build context. |
| `docker-compose.yml` | One `app` service: build, Coolify magic variables, env passthrough, named volume `snag-data:/data`, healthcheck. No `ports:` (Traefik handles ingress). |
| `.env.example` | Every env var with safe placeholders and comments. Copy to `.env` locally or paste into Coolify. |

Why `NITRO_PRESET=node-server`: the Lovable Vite wrapper defaults Nitro to `cloudflare-module`,
which cannot run in a plain container. The Dockerfile sets `NITRO_PRESET=node-server` for the build
only, so the output is a self-contained Node server at `.output/server/index.mjs`, started by
`node .output/server/index.mjs`. Normal Lovable/Cloudflare builds are unaffected.

## Deploy steps in Coolify

1. **Push** the repository to a Git provider Coolify can read (GitHub App, deploy key, or public repo).
2. **Create the resource:** Project → environment → **+ New** → **Docker Compose**
   (Git-based Docker Compose application; requires Coolify v4.7.7+ for current compose features).
   Pick the repo/branch and set:
   - **Base Directory:** `/`
   - **Docker Compose Location:** `/docker-compose.yml`
3. **Environment variables:** open **Environment Variables → Developer view** and paste the
   variables from `.env.example` with real values (secrets never go in the repo). Minimum for a
   working AI-enabled app: `DEEPSEEK_API_KEY` (and optionally `DEEPSEEK_BASE_URL`,
   `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO`). Leave `APP_ENCRYPTION_KEY` and `SESSION_SECRET`
   empty to let Coolify generate them, or set your own. Set the *provisional* data-layer values
   listed below.
   - Build-time values (Vite `VITE_*`, and `VITE_SUPABASE_*` today) are passed as Docker build args.
     Coolify keeps them **Available during build** by default; changing them needs a **new
     deployment** (rebuild), not just **Restart**.
   - Runtime-only values can be changed and applied with **Restart**. Secrets such as
     `DEEPSEEK_API_KEY` and `OIDC_CLIENT_SECRET` can be set to *Not available during build*.
4. **Domain:** `SERVICE_FQDN_APP_3000` in the compose file makes Coolify create the domain and
   proxy route automatically (with a wildcard DNS/domain configured on the server). For a custom
   hostname add it on the resource's **Domains** page for service `app`, including the internal
   port: `https://snag.example.com:3000`. The app must be served at the **root of an HTTPS
   hostname**, not a subpath (`/fonts`, `/pcm-tap.js`, `/favicon.svg`, tracker links and browser
   screen-capture all assume it).
5. **Deploy.** Watch **Deployment Logs**, then **Runtime Logs**. The container becomes `healthy`
   when `GET /` returns 200 (the SSR landing page; it does not call the database or DeepSeek).
6. **Verify:** open `https://<domain>/`, sign in through OIDC, record a short clip, run one
   picture check and one summary. Check that the volume received files:
   `docker run --rm -v <project>_snag-data:/data alpine ls -R /data | head`.

## Environment variables

| Variable | Required | When | Notes |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | for AI features | runtime | Server-only. Empty = AI steps return a "key" problem; rest of app works. Never prefix with `VITE_`. |
| `DEEPSEEK_BASE_URL` | no | runtime | Default `https://api.deepseek.com` (trailing `/` and `/v1` stripped). |
| `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO` | no | runtime | Override the model names sent for the app's two logical models. |
| `APP_ENCRYPTION_KEY` | yes* | runtime | Encrypts users' GitHub/Linear keys. *Coolify generates it via magic var if empty. **Never rotate** after tracker keys are saved. |
| `RECORDINGS_DIR` | yes | runtime | Default `/data/recordings` on the `snag-data` volume. |
| `SESSION_SECRET` *(provisional)* | yes* | runtime | Signs session cookies. *Coolify generates it via magic var if empty. |
| `DATABASE_URL` *(provisional)* | yes for Postgres | runtime | Postgres connection string, e.g. a Coolify Postgres database resource's internal URL. |
| `DB_PATH` *(provisional)* | only for SQLite | runtime | Alternative to `DATABASE_URL`: `/data/snag.sqlite` on the same volume (commented in compose). |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` *(provisional)* | yes for sign-in | runtime | Owner's OIDC provider. Register `https://<domain>/<callback-path>` at the provider once the auth layer is wired. |
| `ALLOWED_EMAIL` *(provisional)* | no | runtime | Comma-separated email allow-list for a private single-user tool; empty = any account the IdP admits. |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` *(provisional, current source)* | build-time | build + runtime | Current source bakes these into the browser bundle. Passed as build args; must be set **before** deploying. Remove with the non-Supabase move. |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` *(provisional, current source)* | runtime | runtime | Current source's runtime values; remove with the non-Supabase move. |
| `NODE_ENV`, `HOST`, `PORT` | no | runtime | Already set by the image (`production`, `0.0.0.0`, `3000`). |

### Coolify magic variables used

| Magic variable | Effect |
| --- | --- |
| `SERVICE_FQDN_APP_3000` | Assigns a generated `https://<domain>` to the `app` service, routed to container port 3000. |
| `SERVICE_BASE64_64_APPENCRYPTIONKEY` | Random 64-char value, used as the default for `APP_ENCRYPTION_KEY` when that variable is empty. Generated once and kept in Coolify's env store. |
| `SERVICE_BASE64_64_SESSIONSECRET` | Random 64-char value, used as the default for `SESSION_SECRET` when that variable is empty. |
| `SERVICE_PASSWORD_DB` *(only in the commented optional `db` service)* | Random Postgres password. |

Coolify detects every `${VAR}` in the compose file and shows it as an editable variable; empty
defaults (`${VAR:-}`) stay empty until you fill them in. Nested defaults
(`${APP_ENCRYPTION_KEY:-${SERVICE_BASE64_64_APPENCRYPTIONKEY}}`) resolve to the generated value.

## Database and persistent data (provisional)

The data/auth/file layer is intentionally not wired into this compose. The simple target shape:

- **Recordings and screenshots:** named volume `snag-data` mounted at `/data`
  (`RECORDINGS_DIR=/data/recordings`). Created with `node` ownership in the image so the non-root
  process can write to a fresh volume. It survives redeploys; back it up (and the database) —
  Coolify shows compose volumes read-only under **Persistent Storage**; use a host-level backup
  or copy job for `/var/lib/docker/volumes/<project>_snag-data`.
- **Postgres (expected default):** create a **Postgres database resource** in the same Coolify
  project/environment (e.g. `snag-db`). Put its internal connection URL into `DATABASE_URL`, e.g.
  `postgresql://snag:<password>@<internal-host>:5432/snag`. The app reaches it over the private
  Docker network; no public port is needed. Coolify's scheduled Postgres backups cover it.
  - *All-in-one alternative:* uncomment the optional `db` service at the bottom of
    `docker-compose.yml`, add `depends_on: [db]` to `app`, and use
    `DATABASE_URL=postgresql://snag:<POSTGRES_PASSWORD>@db:5432/snag`.
- **SQLite (if chosen):** leave `DATABASE_URL` empty, uncomment `DB_PATH=/data/snag.sqlite` in
  compose; the file lives on the same `snag-data` volume, so the volume is then the entire backup.

Schema migrations (`drizzle/migrations/`) belong to the DB decision; no migration job is bundled in
this compose yet. Do not add one until the non-Supabase schema is final.

## Ingress requirements (Coolify/Traefik)

- **Request body ≥ 24 MB.** `checkMoment` sends up to two `< 8 MB` images and `transcribeSpeech`
  up to `8 MB` audio as multipart to `/_serverFn/`. Coolify's Traefik imposes no body limit by
  default, so nothing to change there; if you add a Traefik `buffering` middleware or put
  Cloudflare/another proxy or WAF in front, raise its body limit to at least 24 MB (e.g.
  `maxRequestBodyBytes: 26214400`). Large recordings do **not** go through the app proxy (they are
  uploaded directly to the file store), so no gigabyte limits are needed here.
- **Timeouts ~120 s.** AI checks and especially `summarise` call DeepSeek synchronously inside one
  request (with retries). Keep proxy read/send timeouts ≥ 120 s; a CDN with a 100 s origin timeout
  (e.g. Cloudflare's default) can cut off summaries.
- **HTTPS, root path, forwarded headers.** Screen/mic capture requires a secure context. Traefik
  in front of Coolify passes `Host`/`X-Forwarded-*`; links in GitHub/Linear issues use the
  browser origin, so don't rewrite `Host`.
- **No double compression.** The app deliberately does not compress responses; let Coolify/Traefik
  handle compression at one layer only.
- **Healthcheck path.** There is no `/healthz` route in the app; the Dockerfile and compose hit
  `GET /`, which returns 200 without touching the database or DeepSeek. If a dedicated health
  route is added later, point both healthchecks at it.

## Local check without Coolify

```sh
cp .env.example .env          # fill in values (AI key etc.)
docker compose config         # validates the compose file and shows resolved values
docker compose up --build     # builds + starts; Coolify-style, nothing is published on the host
```

The compose file intentionally publishes no host port (Coolify's proxy reaches port 3000 over the
Docker network). For a quick local browser test, add a throwaway `compose.override.yml`:

```yaml
services:
  app:
    ports: ["3000:3000"]
```

then `docker compose up --build` and open `http://localhost:3000`.

Build-only verification (no Coolify needed):

```sh
docker build -t snag:test \
  --build-arg VITE_SUPABASE_URL=https://placeholder.example.com \
  --build-arg VITE_SUPABASE_PUBLISHABLE_KEY=replace-with-public-client-key .
docker run --rm -p 3000:3000 -e DEEPSEEK_API_KEY=sk-dummy snag:test
# GET / -> 200, GET /auth -> 200, GET /favicon.svg -> 200
```

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Log shows `Listening on http://localhost:3000` and healthcheck passes, but domain shows *No available server* | Domain missing the internal port (`https://host:3000`) or the service isn't on the proxy network; keep `SERVICE_FQDN_APP_3000` and no `ports:`. |
| Browser shows "Missing ... environment variable(s)" or blank page after sign-in | The build-time `VITE_*` values were empty or changed without a rebuild. Set them in Coolify and run a new **Deploy** (not Restart). |
| 413 on a picture/speech check | A proxy/CDN in front enforces a smaller body limit; raise to ≥ 24 MB (or remove its buffering middleware). |
| AI steps fail with `busy` / timeout on summaries | Proxy timeout below ~120 s, or DeepSeek key out of balance (`balance` problem). |
| `APP_ENCRYPTION_KEY` / `SESSION_SECRET` missing | Generated magic values were deleted from Coolify's env store; set an explicit value (re-encrypting existing tracker keys is required if `APP_ENCRYPTION_KEY` changed). |
| Recordings fail to save / permission denied under `/data` | A pre-existing volume is root-owned; `chown -R 1000:1000` the volume or recreate it so it inherits the image's `node` ownership. |

## Still pending (reconcile with the DB/auth decision)

- Final data-layer env var names (`DATABASE_URL` or `DB_PATH`, `SESSION_SECRET`, OIDC vars,
  `ALLOWED_EMAIL`) — currently placeholders in compose/`.env.example`, not read by source.
- The server source's runtime `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` and build-time
  `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` placeholders: remove them (and their
  Dockerfile `ARG`s + compose entries) once the data layer no longer uses Supabase.
- Database choice: Postgres via a Coolify database resource (recommended) vs all-in-one `db`
  service vs SQLite; schema migrations for the chosen store.
- OIDC callback path and whether `ALLOWED_EMAIL` is needed.
