# Project rules

Snag is a self-hosted QA recording tool: TanStack Start (SSR) + React + Postgres +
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
  `<sessionId>/(parts|media|shots|logs)/<name>`; in-flight TUS uploads use `.tus/`. Session log
  chunks (`logs/<source>-<chunkId>.ndjson`) are written only through the token-authenticated raw
  ingest endpoint (`POST /api/ingest*`), never through `/api/files`, and are deleted with the
  session. They are served only through the app's authenticated routes. `src/lib/storage.server.ts` validates paths strictly
  (UUID/folder/name regex, resolved path under `RECORDINGS_DIR`, `lstat` rejects symlinks) and
  every route checks session ownership before read, write or delete. `/api/files/...` accepts the
  session cookie for all methods; an OAuth access token (`Authorization: Bearer <access token>`, or
  a short-lived signed URL `?expires=&sig=` issued by the MCP media/screenshot tools) is accepted
  only for `GET`/`HEAD` (read-only, scoped to the token's user, missing/non-owned → 404,
  invalid/revoked/expired → 401 with `WWW-Authenticate: Bearer resource_metadata=…`, token or signed
  URL on PUT/DELETE → 403). TUS `/files` is cookie-only. Never commit recordings, database dumps or
  local `data/` directories.
- **MCP:** raw HTTP endpoint `/mcp` (`src/lib/mcp.server.ts`, mounted in `src/server.ts` before
  SSR) implements stateless Streamable HTTP via the official `@modelcontextprotocol/sdk`
  (`McpServer` + `WebStandardStreamableHTTPServerTransport`, POST only, JSON responses). Auth is
  interactive **OAuth** for Snag's own resource, using the existing Snag OIDC session cookie as the
  login step: metadata at `/.well-known/oauth-protected-resource[/mcp]` and
  `/.well-known/oauth-authorization-server[/mcp]`, dynamic public client registration
  (`POST /oauth/register`, no client secrets), authorization + escaped HTML consent
  (`GET`/`POST /oauth/authorize`, signed consent JWT with `SESSION_SECRET`, unauthenticated
  redirects to `/auth/login?next=<safe /oauth/authorize path>`), token exchange/refresh rotation
  (`POST /oauth/token`, public clients + mandatory S256 PKCE, codes 5 min single-use, access tokens
  1 h, refresh tokens 30 d), and revocation (`POST /oauth/revoke`). All codes/tokens are opaque
  `snag_oa_*` values stored only as SHA-256 hashes in `oauth_clients`,
  `oauth_authorization_codes`, `oauth_access_tokens`, `oauth_refresh_tokens` (migration
  `0002_mcp_oauth`, plus `0003_drop_mcp_tokens` cleanup for old unmerged dev DBs); there are **no
  static personal MCP tokens** and no built-in stdio bridge (stdio-only clients use an external
  OAuth bridge such as `npx mcp-remote https://<domain>/mcp`). DCR is capped at 200 clients with
  unused-client pruning, `429 temporarily_unavailable` + `Retry-After`, and a boot+hourly
  `pruneOAuthData()` sweep (codes >1 day expired, tokens >30 days expired/revoked, unused clients
  >1 day without codes/tokens via NOT EXISTS). Token mutations/revocations serialize per
  `(user_id, client_id)` with an advisory lock; refresh rotation preserves `authorized_at`;
  replaying a revoked refresh token revokes the active token family; revoking a refresh token
  revokes the grant's access+refresh pair (access-only revokes one token); `resource` must equal
  `<base>/mcp` on authorize and token grants. Settings → MCP access lists users' clients with any
  active refresh or access token and idempotently revokes them via
  `src/lib/mcp-oauth.functions.ts` / `src/lib/oauth.server.ts` (never import server-only OAuth code
  into client code; UI query wrapper `src/lib/mcp-oauth.ts` is client-safe). Origin header must
  match `APP_URL` (or request origin), bodies are capped (1 MiB `/mcp`, 16 KiB DCR/authorize, 32 KiB
  token/revoke), 401s carry `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`,
  errors are safe (no stack/DB/secrets; never log tokens, consent JWTs or Authorization headers).
  All tools are read-only v1 (`list_sessions`, `get_session`, `get_issues`, `get_sightings`,
  `get_questions`, `get_markers`, `get_transcript`, `get_media`, `get_screenshot`), take the user
  id only from the OAuth access token (never from tool args; inputs never accept `user_id`), and
  scope every SQL query through `sessions.user_id`. Media/screenshot URLs are short-lived signed
  URLs (HMAC-SHA256 with `SESSION_SECRET`, 1 h), never raw filesystem paths. Never expose
  `tracker_connections`, encrypted keys, env vars, raw filesystem paths or token hashes. Docs:
  `docs/self-hosting/09-mcp.md`.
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
  (`TEST_DATABASE_URL=postgresql://...`; needs a disposable Postgres, runs
  `db.integration.test.ts` + `mcp.integration.test.ts`, skipped without it), `bun run lint`.
- The self-hosted production build targets Nitro `node-server` (`vite.config.ts` defaults to it and
  honours `NITRO_PRESET`; the Dockerfile sets `NITRO_PRESET=node-server`) and starts
  `.output/server/index.mjs`; do not make the build depend on Cloudflare/Workers-only APIs.
- Do not edit a file whose header says it is automatically generated.
- Avoid rewriting published git history (force-pushing, or rebasing/amending/squashing commits that
  are already pushed). Keep the deployed branch in a working state: Coolify deploys from it.
- Update the docs under `docs/self-hosting/` when deployment, environment or auth behavior changes.
