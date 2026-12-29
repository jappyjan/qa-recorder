# Project rules

Snag (qa-recorder) is a self-hosted QA recording tool: TanStack Start (SSR) + React + Postgres +
local file storage + DeepSeek, deployed on the owner's own Coolify host with Docker Compose. The
project is no longer connected to Lovable — no Lovable policies, connectors, gateway, Cloud or
Lovable-managed secrets apply.

## Architecture (current)

- **Hosting:** Coolify **Docker Compose** from `docker-compose.yml`: `app` (built from `Dockerfile`
  with Nitro `node-server`, listening on port 3000) + `db` (`postgres:17-alpine`, internal only) +
  named volumes `snag-data` (`/data`, recordings/screenshots) and `snag-db`. Coolify supplies the
  domain and generated secrets through `SERVICE_*` magic variables. Deploy guide:
  `docs/self-hosting/02-coolify.md`; implementation facts: `docs/self-hosting/08-rewrite-notes.md`.
- **Configuration:** runtime environment variables only, documented in `.env.example`:
  required `APP_URL`, `DATABASE_URL`, `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`,
  `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `DEEPSEEK_API_KEY`; optional `OIDC_REDIRECT_URI`,
  `OIDC_CLIENT_AUTH_METHOD` (`client_secret_post` default, or `client_secret_basic`),
  `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO`, `RECORDINGS_DIR`;
  `PORT`/`HOST`/`NODE_ENV` have image defaults. Compose computes `DATABASE_URL` for the bundled
  `db` (`postgresql://${POSTGRES_USER:-snag}:${SERVICE_PASSWORD_DB}@db:5432/${POSTGRES_DB:-snag}`)
  and sets `RECORDINGS_DIR=/data/recordings`; both can be overridden by setting them explicitly.
  Nothing is baked into the image: do not add build-time `VITE_*` variables for configuration or
  secrets. `.env.example` keeps secrets and `APP_URL` blank on purpose (in Coolify, Coolify's
  generated defaults apply when they are empty; never ship a known placeholder secret). Keep
  `.env.example` in sync whenever an env var is added or renamed.
- **Database:** Postgres only, accessed server-side through `DATABASE_URL` (`postgres` driver in
  `src/lib/db.server.ts`). Schema and migrations are embedded in `src/lib/migrations.server.ts` and
  applied at boot by `ensureSchema()` (advisory lock, `schema_migrations` table); change migrations
  in the same commit as schema changes. No Supabase, no PostgREST, no RLS, no `auth.uid()`, no ORM.
- **Auth:** sign-in runs only through the owner's self-hosted OIDC provider (`openid-client`,
  authorization code + PKCE, state and nonce) in `src/lib/auth.server.ts`. The session is a signed
  HttpOnly cookie (`jose` HS256 with `SESSION_SECRET`, 30 days). There is **no user allowlist**: any
  account the provider authenticates may use the app. Every session row, child row and file is
  scoped server-side to the signed-in user (`user_id` = OIDC `sub`). Require an authenticated viewer
  (`requireUser` in `src/lib/auth-middleware.ts`) on every server function and file route; never
  trust a user id, path or ownership from client input. Logout is POST-only and rejects cross-site
  requests.
- **Files:** recordings and screenshots live under `RECORDINGS_DIR` (code default
  `./data/recordings`, gitignored; compose sets `/data/recordings` on `snag-data`), laid out as
  `<sessionId>/(parts|media|shots)/<name>`; in-flight TUS uploads use `.tus/`. They are served only
  through the app's authenticated routes. `src/lib/storage.server.ts` validates paths strictly
  (UUID/folder/name regex, resolved path under `RECORDINGS_DIR`, `lstat` rejects symlinks) and
  every route checks session ownership before read, write or delete. Never commit recordings,
  database dumps or local `data/` directories.
- **Health:** `GET /healthz` is the readiness route (`src/server.ts`): it requires `DATABASE_URL`,
  awaits `ensureSchema()` + `SELECT 1`, and returns `200 {"ok":true}` or `503 {"ok":false}`. The
  Docker/compose healthcheck relies on it.
- **AI:** DeepSeek is called directly from server-side code with `DEEPSEEK_API_KEY`
  (`src/lib/deepseek.server.ts`). No gateway, connector or fallback key. Keep the key server-only;
  never expose it in browser code or a `VITE_*` variable.
- **GitHub and Linear:** called directly from the server with each account's own key, entered in
  the app's settings and stored encrypted with `APP_ENCRYPTION_KEY`. Never through Lovable connectors.
- **Secrets:** managed as env vars in Coolify (or a local gitignored `.env`). Never put secret values
  in the repo, docs or fixtures.

## Development

- Bun is the toolchain (`bun.lock`): `bun install`, `bun run dev` (schema applied on boot; local
  data in `./data/recordings` unless `RECORDINGS_DIR` is set), `bun run build`, `bun run start`
  (`node .output/server/index.mjs`), `bun run test`, `bun run test:integration`
  (`TEST_DATABASE_URL=postgresql://...`; needs a disposable Postgres, skipped without it),
  `bun run lint`.
- The self-hosted production build targets Nitro `node-server` (`vite.config.ts` defaults to it and
  honours `NITRO_PRESET`; the Dockerfile sets `NITRO_PRESET=node-server`) and starts
  `.output/server/index.mjs`; do not make the build depend on Cloudflare/Workers-only APIs.
- Do not edit a file whose header says it is automatically generated.
- Avoid rewriting published git history (force-pushing, or rebasing/amending/squashing commits that
  are already pushed). Keep the deployed branch in a working state: Coolify deploys from it.
- Update the docs under `docs/self-hosting/` when deployment, environment or auth behavior changes.
