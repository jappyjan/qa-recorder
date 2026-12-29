# 08 — Supabase-free rewrite: implementation notes

Status: implemented in the working tree (2026-12-29, updated after security/parity review). This file
records what the app actually reads and serves so deployment and backup docs can be checked against it.

## Runtime environment actually read

| Variable                                                                              | Where / behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                                             | Public origin (no trailing slash recommended), e.g. `https://snag.example.com`. Used for `redirect_uri` derivation, same-origin checks and to decide `Secure` on cookies (`https://` ⇒ Secure). Required for sign-in. Also used as the OAuth issuer/resource base for metadata endpoints and `/mcp` Origin checks, and for short-lived signed file URLs returned by the MCP `get_media` and `get_screenshot` tools (falls back to the request origin if unset). |
| `OIDC_REDIRECT_URI`                                                                   | Optional override for the callback URL; otherwise `${APP_URL}/auth/callback`. Any pathname is supported: `src/server.ts` routes that pathname (with or without trailing slash) to the auth handler, and the callback URL/query is built from the override. Must not collide with `/auth/login` or `/auth/logout` (fails with 503 config error).                                                                                                                 |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`                             | OIDC discovery + authorization code flow with PKCE (S256), `state` and `nonce` (`openid-client`). Missing values make `/auth/login` answer 503.                                                                                                                                                                                                                                                                                                                 |
| `OIDC_CLIENT_AUTH_METHOD`                                                             | Optional: `client_secret_post` (default) or `client_secret_basic`. Anything else fails `/auth/login` with a clear 503 config error.                                                                                                                                                                                                                                                                                                                             |
| `SESSION_SECRET`                                                                      | HS256 key for the signed session cookie (`jose`), the OIDC state cookie and OAuth consent JWTs, and the HMAC-SHA256 key for short-lived signed file URLs. Must be at least **32 UTF-8 bytes**; shorter values fail sign-in with a 503 config error. No session table.                                                                                                                                                                                           |
| `DATABASE_URL`                                                                        | Postgres connection string (`postgres` driver, pool max 5). Required for any data access and for `/healthz`.                                                                                                                                                                                                                                                                                                                                                    |
| `APP_ENCRYPTION_KEY`                                                                  | Unchanged `secret-box.server.ts` (AES-256-GCM `v1.<iv>.<ciphertext>`, AAD `tracker:<userId>:<target>`).                                                                                                                                                                                                                                                                                                                                                         |
| `RECORDINGS_DIR`                                                                      | Code default `./data/recordings` (local-friendly; gitignored via `data/`); Docker/compose sets `/data/recordings`. Files live at `<RECORDINGS_DIR>/<sessionId>/{parts,media,shots,logs}/<name>`; in-flight TUS uploads at `<RECORDINGS_DIR>/.tus/`. Session logs are `logs/<source>-<chunkId>.ndjson` and are deleted with the session directory; no new env vars or retention sweep.                                                                           |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO` | Direct DeepSeek client (`src/lib/deepseek.server.ts`). **Only** `DEEPSEEK_API_KEY` is read (the old `UDC_DEEPSEEK_API_KEY` fallback was removed).                                                                                                                                                                                                                                                                                                               |
| `PORT`, `HOST`, `NODE_ENV`                                                            | Read by Nitro `node-server` (image defaults: 3000 / 0.0.0.0 / production).                                                                                                                                                                                                                                                                                                                                                                                      |

Nothing is read at build time (no `VITE_*`, no Supabase or Lovable env). There is **no allowlist**:
any account the OIDC provider authenticates gets a session, and all sessions, child rows and files
are scoped to the OIDC `sub` (`sessions.user_id` / `tracker_connections.user_id` are `text`).

## Schema and migrations

- Schema lives in `src/lib/migrations.server.ts` (18 app tables plus `schema_migrations`: the
  initial 9, `ai_requests` from `0002_offline_idempotency`, four OAuth tables in `0002_mcp_oauth`,
  and four log tables in `0004_session_logs`/`0005_log_issue_links`; the voice-answer migration
  only adds columns/index; no `app_owners`, no RLS, no `auth`/`storage` schemas, no
  `add_session_usage` RPC). `user_id` is `text`; the old `drizzle/` directory and Drizzle
  dependencies were removed.
- `0002_offline_idempotency` adds the `client_key` idempotency columns/indexes and `ai_requests`
  with `claim_token`; `0003_ai_request_claim_token` adds `claim_token` idempotently for databases
  that already applied the earlier `0002_offline_idempotency`. These keep origin/main's IDs and
  are idempotent (`IF NOT EXISTS`) for fresh and upgraded databases.
- `0002_linear_settings` adds `tracker_connections.linear_settings` (JSONB, default `{}`): the
  per-user Linear AI-suggestion toggle and per-team Linear field defaults
  (project/labels/assignee/state/priority policy), normalized when read and preserved when a key is
  replaced.
- `0002_mcp_oauth`: `oauth_clients` (public dynamic clients: `client_id` `snag_oauth_…`,
  `client_name`, `redirect_uris` jsonb), `oauth_authorization_codes` (SHA-256 `code_hash`, client,
  user, redirect URI, PKCE challenge, scope, resource, `expires_at`, `used_at`),
  `oauth_access_tokens` (`token_hash`, client, user, scope, `expires_at`, `revoked_at`,
  `last_used_at`) and `oauth_refresh_tokens` (`token_hash`, client, user, scope, `expires_at`,
  `revoked_at`, `authorized_at` preserved across refresh rotations). All codes/tokens are stored
  only as SHA-256 hex hashes; no FK to a users table (OIDC `sub`). `0003_drop_mcp_tokens` runs
  `DROP TABLE IF EXISTS mcp_tokens` so dev DBs that applied the earlier unmerged migration clean up
  (fresh DBs no-op).
- `0004_session_logs` (renumbered after the MCP/Linear migrations) adds `ingest_tokens`,
  `log_chunks` and `session_clock`; `0005_log_issue_links` adds `log_issue_links` (cascades from
  `sessions` and `issues`); `0006_session_logs_ai_opt_in` adds
  `sessions.logs_ai_enabled boolean NOT NULL DEFAULT false` (per-session AI log opt-in, off by
  default); `0007_session_clock_revision` adds `session_clock.revision integer NOT NULL DEFAULT 0`
  for monotonic clock writes.
- `0008_voice_answer_revisions` (renumbered after the log migrations; columns/index use
  `IF NOT EXISTS` so databases that applied origin/main's earlier `0004_voice_answer_revisions`
  upgrade cleanly) adds `questions.answered_by`, `questions.issue_created` and
  `issue_sightings.question_id` for reversible voice answers.
- Dev-DB note: the log migrations were renumbered from `0002`–`0005` to `0004`–`0007` when the
  MCP/Linear migrations were merged, and the voice migration moved to `0008`. Unreleased pre-merge
  dev databases from this feature branch that recorded the old log IDs in `schema_migrations` must
  be reset/recreated. Fresh databases and databases upgraded from `origin/main` apply the new IDs
  normally (no old-ID cleanup migration is added).
- `src/lib/db.server.ts` (`ensureSchema()`) applies pending migrations inside one transaction under
  `pg_advisory_xact_lock`, tracked in `schema_migrations`. The server calls it on boot (first
  request) and every query awaits the same idempotent promise, so a briefly unavailable DB at boot
  is retried on the next query. No separate migrate command is needed. The DB role needs DDL
  (`CREATE TABLE/INDEX/TRIGGER/FUNCTION`) in `public` on first boot.
- If boot migration fails the error is logged; `/healthz` reports 503 until the DB is reachable and
  the schema is applied.

## Auth routes and cookie

- `GET /auth/login` → discovery, sets `snag_oidc` state cookie (10 min, Path `/auth`), 302 to IdP.
  Accepts optional `next` only when it is a safe same-origin relative path to `/oauth/authorize`
  (`safeAuthNext`; no `//`, backslash/control chars, length cap), stored in the signed OIDC state
  JWT; anything else is ignored. `client_secret_post` is the default client auth method; set
  `OIDC_CLIENT_AUTH_METHOD=client_secret_basic` for providers that require HTTP Basic.
- `GET <callback>` (default `/auth/callback`, path from `OIDC_REDIRECT_URI`) → checks state cookie,
  exchanges code (PKCE + expected state/nonce, ID token required), sets session cookie and a
  short-lived non-HttpOnly sign-in marker cookie (`snag_signed_in=1; Path=/sessions; Max-Age=60;
  SameSite=Lax`, plus `Secure` on https), and 302s to the safe OAuth `next` target when present or
  `/sessions`. The protected route checks for that marker cookie before resolving the viewer; when
  present it clears any pending-logout marker and expires the cookie (a forged `?signedIn=1` query
  flag or lookalike cookie has no effect). Any failure (bad/missing state, IdP error) → 302
  **`/auth?problem=true`** (the `/auth` page accepts `problem=true`, `problem=1`, numeric 1), sets
  no marker and keeps any pending-logout marker.
- `POST /auth/logout` only → same-origin check (`Origin`, else `Sec-Fetch-Site: same-origin`, else
  `Referer`; cross-site or header-less requests get 403), clears `snag_session`, `snag_oidc` and
  the `snag_signed_in` marker cookie (Path `/sessions`), 303 to `/auth`. `GET /auth/logout` → 405.
  `src/lib/sign-out.ts` uses POST.
- Session cookie: `snag_session`, HS256 JWT signed with `SESSION_SECRET`,
  `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` (30 days), plus `Secure` whenever
  `APP_URL` starts with `https://`.
- Server functions use the `requireUser` function middleware (`src/lib/auth-middleware.ts`) and
  take the user id from the verified cookie only. `getViewer` is the route guard helper.
- MCP access uses interactive OAuth 2.1-style authorization (`src/lib/oauth.server.ts`,
  `src/lib/oauth-http.server.ts`): Snag is the authorization server for its own `/mcp` resource and
  uses the Snag session cookie (OIDC sign-in) for the interactive step. Metadata endpoints
  (`/.well-known/oauth-protected-resource[/mcp]`, `/.well-known/oauth-authorization-server[/mcp]`),
  dynamic public client registration (`POST /oauth/register`, no client secrets), consent page
  (`GET`/`POST /oauth/authorize`, signed HS256 consent JWT using `SESSION_SECRET`),
  authorization-code + S256 PKCE token exchange and refresh rotation (`POST /oauth/token`) and
  revocation (`POST /oauth/revoke`). Access tokens last 1 h, refresh tokens 30 d, codes 5 min; all
  raw values (`snag_oa_at_…` / `snag_oa_rt_…` / `snag_oa_code_…`) are returned once and stored only
  as SHA-256 hashes. Unauthenticated `/oauth/authorize` redirects to `/auth/login?next=…`; consent
  never redirects to unvalidated client/redirect URIs. The `resource` parameter (authorize and
  token endpoints, both grants) must equal `<base>/mcp` (`invalid_target`). Token state mutations
  and revocations serialize per `(user_id, client_id)` with a transaction advisory lock; refresh
  rotation preserves `authorized_at`; replaying a revoked refresh token revokes the whole active
  token family; revoking a refresh token revokes its access+refresh pair, while revoking an access
  token only revokes that token. Dynamic clients are capped at 200 with unused-client pruning
  (>1 h at registration, >1 day in the hourly `pruneOAuthData()` sweep, which also removes codes
  expired >1 day and tokens expired/revoked >30 days; referenced tokens are never cascade-deleted)
  and return `429 temporarily_unavailable` + `Retry-After` at the cap. Settings → MCP access lists
  app connections with any active refresh or access token (idempotent owner revoke via
  `src/lib/mcp-oauth.functions.ts`). There are no static personal tokens and no built-in stdio
  bridge; stdio-only clients use an external OAuth bridge such as
  `npx mcp-remote https://<domain>/mcp`. See `09-mcp.md`.
- Server-function error boundary (`src/lib/server-fn-errors.ts`, registered globally in
  `src/start.ts`): unexpected errors (DB/network/config/bugs) are logged server-side and replaced
  by a generic `500` error, so raw messages never reach the client. Deliberate errors with a numeric
  `statusCode` (e.g. 401 Unauthorized, 404 not found, 400 validation), Zod validation errors and
  `DeepSeekError` / `TrackerError` pass through unchanged.
- Local/dev OIDC issuers on plain `http:` are accepted (`allowInsecureRequests`); HTTPS issuers are
  validated normally (standard openid-client discovery/JWKS/ID-token validation). Not tested against
  a live provider in this environment; the mock-IdP test covers discovery, token exchange, PKCE,
  state/nonce and signature validation.

## PWA, offline shell and tolerant auth (Phase 3)

- **Manifest and icons:** `public/manifest.webmanifest` (`id`/`start_url`/`scope` `/`, `display:
standalone`, 192/512 `any` icons and a 512 `maskable` icon) plus `public/icons/*.png` (including a
  180 `apple-touch-icon`). `src/routes/__root.tsx` links the manifest, icon, apple touch icon and
  `theme-color` meta. Installation and service workers require HTTPS (or localhost).
- **Self-hosted fonts:** Hanken Grotesk (variable 400–700) and DM Mono (400/500) are WOFF2 files
  under `public/fonts/` declared with `@font-face` in `src/styles.css`; there are no external font
  requests. Server-only PDF fonts `public/fonts/report-*.ttf` are untouched and excluded from the
  offline precache.
- **Build and precache:** `src/pwa/vite-plugin.ts` (registered in `vite.config.ts`) runs during the
  client build and emits `.output/public/sw.js` using `src/pwa/service-worker-template.ts`. The
  precache list (`src/pwa/precache.ts`) is every hashed client `.js`/`.css` chunk plus an explicit
  static allowlist (manifest, favicon, `pcm-tap.js`, icons, WOFF2 fonts). Source maps, `sw.js`,
  `report-*.ttf` and any API/file/auth/server-fn/healthz paths are rejected (the build fails on a
  forbidden entry). No PWA package or new dependency was added.
- **Service worker caching:** caches are versioned (`snag-precache-<UTC timestamp>-<hash>` and
  `snag-shell-<...>`). Install precaches allowlisted assets with `credentials: "omit"` and
  `cache: "reload"`, then fetch-runs a generic **unauthenticated** HTML shell from `/` (never stored
  if it sets a cookie or is not HTML). Activate prunes old `snag-*` caches, keeping the current plus
  the most recent previous version. The worker never calls `skipWaiting` on its own; the page shows
  “A new version of Snag is ready” with a manual **Reload to update** button that sends
  `SKIP_WAITING` and reloads after `controllerchange` (never auto-reloading while recording).
- **Fetch policy:** same-origin `GET` only. Always bypassed (network-only, never cached):
  `/api`/`/api/*`, `/files`/`/files/*` (TUS), `/auth/*` raw login/logout/callback endpoints (`/auth`
  itself is the SPA page and is allowed), `/_serverFn`/`/_serverFn/*`, `/healthz` and `/sw.js`.
  Navigations are **network-first and never cached**; offline they fall back to the cached generic
  shell, then a minimal inline offline page. Allowlisted static paths are cache-first with a
  previous-version fallback. Everything else is network-only — no API, file, server-function or
  private HTML response is ever stored. Navigation responses with `Set-Cookie` are never cached
  because no navigation response is cached at all.
- **Registration and headers:** `src/pwa/register.ts` registers `/sw.js` with scope `/` and
  `updateViaCache: "none"` only in production builds; development unregisters a leftover worker.
  Nitro `routeRules` in `vite.config.ts` send `Cache-Control: no-cache, no-store, must-revalidate`
  for `/sw.js`, and `no-cache` + `Content-Type: application/manifest+json` for
  `/manifest.webmanifest`; hashed `/assets/**` stays immutable.
- **Offline-tolerant viewer:** `src/lib/viewer-cache.ts` stores only `{userId, email, cachedAt}` in
  `localStorage["snag.viewer.v1"]` (30-day TTL matching the session cookie; never tokens or
  cookies). `src/lib/viewer-resolver.ts` calls `getViewer()`: a non-null viewer refreshes the cache
  and authenticates online; server `null` clears the cache and is a definitive sign-out (marks
  `expired` if a cached viewer existed); thrown 401/403 clears the cache; network failure, offline
  or 5xx falls back to a valid cached viewer (`source: "cache"`, offline) or `offline-no-viewer`.
  The signed HttpOnly cookie remains the **sole authorization** for server functions and files.
- **Route guards and auth watcher:** pure decisions in `src/lib/auth-routing.ts` are used by `/`,
  `/auth` and `_authenticated`. `/` and protected routes redirect to `/auth` (`?expired=true` or
  `?offline=true`) when no viewer exists; `/auth` accepts `problem`, `expired` and `offline` truthy
  flags (`src/lib/auth-search.ts`), shows an offline/connect-to-sign-in notice, and never redirects
  back for the same unauthenticated state (no loop). `src/components/offline/auth-watcher.tsx`
  (mounted in `__root.tsx`) re-resolves the viewer on mount, `online`/`offline`, visibility and the
  `snag:auth-expired` event. QueryCache/MutationCache `onError` dispatch that event for 401/403
  (including serialized `Error("Unauthorized")`), and outbox auth failures do too. On definitive
  sign-out it clears cached viewer + in-memory React Query data and routes to `/auth`; IndexedDB
  recordings, pieces, AI jobs and outbox are never cleared.
- **Sign-out:** `src/lib/sign-out.ts` bumps `snag.authEpoch.v1`, writes
  `snag.logoutPending.v1` and clears the cached viewer/cache **before** announcing to other tabs
  and posting `/auth/logout` best-effort. A pending marker prevents other tabs from querying or
  caching the still-valid server viewer; in-flight `resolveViewer` results from before the epoch
  bump are discarded. The marker is cleared only after a successful logout response or a
  server-confirmed fresh sign-in (the callback's short-lived `snag_signed_in` marker cookie,
  cleared on `/sessions` and on logout; also cleared on sign-out); clicking Sign in does
  not clear it, so a cancelled or failed provider sign-in keeps the marker and the old cookie cannot
  bounce back to `/sessions`. Offline or failed POSTs replay on the next online resolution
  (`flushPendingLogout`). Local data stays in the browser and syncs after signing back in as the same account: new local
  recordings/outbox items store the owner's OIDC `sub` (`ownerId`) and are paused
  (`errorKind: "owner"`) while another account is signed in. Local data is not encrypted and is
  tied to this browser profile.
- **Online-only review and status UI:** `/sessions` and `/sessions/$sessionId` remain online-only
  and show route error panels when offline/network requests fail (Try again + New recording / All
  sessions), keeping not-found distinct. Queries use `networkMode: "always"` with fail-fast retry so
  panels appear immediately offline. The app-wide recovery band shows offline state, pending counts,
  syncing/uploading/waiting-AI/local-only phases, **Sync now** when online, and a sign-in-required
  prompt if the session ends.
- **Background Sync (best-effort, wake-only):** `src/pwa/background-sync.ts` and
  `src/components/offline/sync-bridge.tsx` register tag `snag-sync` when pending recordings,
  outbox changes or AI checks exist (unsupported browsers / permission errors are swallowed). The
  worker's `sync` handler only messages open window clients with `{type: "snag:sync"}`; the page
  calls the existing Phase 1/2 `syncNow()` coordinator (locks/single leader unchanged). No SW-driven
  uploads, AI calls or mutations. Fallback triggers remain app open, `online`, visibility, the
  coordinator's 30 s check and manual **Sync now** (Safari/Firefox/others). Periodic Sync is not
  implemented; nothing syncs while all tabs are closed.
- **No new environment variables or Docker/compose changes; Phase 3 adds no schema migrations**
  (Phase 2 adds `0002_offline_idempotency` plus follow-up `0003_ai_request_claim_token`, including
  the AI claim token) — the build output already ships `manifest.webmanifest`, icons, fonts and
  `sw.js` inside `.output/public`.

## File routes

- **TUS resumable upload** (final recording, `tus-js-client`): endpoint `/files` (POST/HEAD/PATCH/
  OPTIONS/DELETE via `@tus/server` + `@tus/file-store`). `Upload-Metadata` must contain
  `objectName=<sessionId>/media/<name>` or `<sessionId>/parts/<name>`. Every request requires the
  session cookie and verifies the session belongs to that user (`onIncomingRequest` /
  `onUploadCreate`). On completion the file is moved from `.tus/<id>` to
  `<RECORDINGS_DIR>/<objectName>` and the TUS metadata JSON is removed. Max upload size 2.5 GiB.
  `Location` uses `APP_URL` when set.
  - **Abandoned uploads** expire after 24 h (`TUS_EXPIRATION_MS`); a sweep runs at boot and hourly
    (unref'd timer, no external job). Deleting a session also deletes its `.tus` uploads.
  - **Retry/idempotency**: the browser checks `HEAD /api/files/<path>` before starting a TUS upload;
    if the finished file already exists with the exact size (lost final response / failed metadata
    save / retried finalise), it skips re-uploading. TUS resume still works for partial `.tus` files.
- **Log ingest API**: `POST /api/ingest[/<token>[/<source>]]` (raw route in `src/server.ts`,
  `src/lib/ingest.server.ts`). Per-session write-only token via path, `Authorization: Bearer` or
  `X-Snag-Ingest-Key` (SHA-256 hash stored in `ingest_tokens`; never an OIDC cookie); accepts
  NDJSON/JSON (optional gzip), applies caps, streaming decompression, pre-auth in-memory rate
  limits (IP/global before DB auth), token/session rate limits, atomic per-session quota
  reservation (`pg_advisory_xact_lock(hashtext(sessionId))` around `log_chunks` sum + insert) and
  server-side redaction, writes `<sessionId>/logs/<source>-<chunkId>.ndjson` plus a `log_chunks`
  metadata row, and computes `at_ms` from `session_clock` (recording wall start, pause intervals,
  stop; atomic reservation rejects over-quota with `413` and vanished sessions with `401`).
  Successful ingest answers `202`; `GET /api/ingest/<token>/clock` returns only the token-scoped
  clock for collectors. Clock writes are serialized by the controller, stop is awaited before
  slow work, and `session_clock.revision` rejects stale writes; reads recompute effective `at_ms`
  against the persisted clock whenever one exists. CORS `*` preflight (`OPTIONS 204`). Phase 2
  reads/exports/ticks and log↔issue links
  are ownership-checked server functions (`getSessionLogs`, `getLogTicks`, `exportSessionLogs`,
  `linkLogToIssue`, `listLogIssueLinks`, `unlinkLogFromIssue`, `setLogsAiEnabled`,
  `previewLogsAiContext` in `src/lib/log.functions.ts`) that stream chunk files line by line; the
  review page shows them in a Logs tab with timeline ticks, token management and linked excerpts
  on issues. Phase 3 AI log context is opt-in per session (`sessions.logs_ai_enabled`, default
  false): only when enabled do `analyseMoment` (moment window ±10 s, max 120 lines / 12 KB) and
  `summariseSession` (overview max 96 lines / 8 KB) stream bounded aligned events, re-redact them
  with the shared redaction rules, wrap them as untrusted data and append them to the prompt;
  disabled/empty leaves prompts byte-identical to before and logs are never sent; `>`/`<` are
  escaped so excerpts cannot forge the `<log_excerpts>` wrapper. The bounded preview server
  function uses the same pure pipeline without calling DeepSeek or recording usage; summary
  rewrite with logs is available from the Summary section, including logs-only sessions. Docs:
  `docs/session-logs.md`.
- **Plain file API**: `/api/files/<sessionId>/(parts|media|shots)/<name>` (the `logs` folder is
  validated internally but rejected here so logs are only read through ownership-checked server
  functions — review, exports, links, preview and AI context).
  - `GET`/`HEAD`: cookie-auth + ownership, `Range`/`206`/`416` support (empty files answer 416 to
    any Range), `Accept-Ranges: bytes`, `Cache-Control: private, max-age=3600`.
    `?download=<filename>` adds `Content-Disposition: attachment`. Used for video playback,
    screenshots, PDF shot loading and downloads. When there is no valid cookie, `GET`/`HEAD` also
    accept an OAuth access token (`Authorization: Bearer <access token>`), scoped to that token's
    user (non-owned files still 404; invalid/revoked/expired tokens 401 with
    `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`), or
    a short-lived signed URL (`?expires=<epoch>&sig=<hmac>`, HMAC-SHA256 with `SESSION_SECRET` over
    `${path}\n${expires}`, 1 hour, issued by MCP `get_media` / `get_screenshot`; tampered/expired →
    401). Signed URLs never need a header.
  - `PUT` (shots and parts only): cookie-auth only; streams the body to disk atomically, 256 MiB
    cap. Used for live piece backups and issue screenshots. An OAuth bearer token or signed URL gets 403.
  - `DELETE`: cookie-auth only; removes one owned file. An OAuth bearer token or signed URL gets 403.
  - TUS `/files` uploads remain cookie-only (never accept OAuth tokens or signed URLs).
  - The `logs` folder is validated internally (`parseRecordingPath` allows it and `parseLogPath`
    enforces `<source>-<32-hex-chunkId>.ndjson`) but `/api/files/...` rejects it (400) for all auth
    types, so logs are only readable through ownership-checked server functions (review, exports,
    links, preview and AI context).
- Paths are strictly lowercase `<uuid>/(parts|media|shots|logs)/[A-Za-z0-9][A-Za-z0-9._-]*` and
  resolved under `RECORDINGS_DIR`; traversal/encoded separators/uppercase session ids are rejected
  before any DB lookup. Existing symlinks in the path below `RECORDINGS_DIR` are rejected (`lstat`)
  for reads,
  writes and listings; temp files are created with `wx`.
- Audio input track ids are derived from a hash (`input-<8 hex>`) and legacy ids are sanitised
  before becoming media file names, so arbitrary browser `deviceId` strings cannot break storage.
- Deleting a session removes its directory, its leftover `.tus` uploads and the DB row (cascade).

## Data-layer details

- `issues.type` / `issues.severity` and the screenshot `region` are validated server-side with Zod
  enums/bounds matching the Postgres CHECK constraints (`src/lib/issue-schema.ts`).
- Question→issue links, issue export updates, sightings, merges, usage updates and tracker keys are
  all scoped in SQL to the owning `user_id` (and the same session for question links).
- AI confirmations call `settleQuestion` once with the confirmation moment; when the question and
  its confirmation are the same moment only one sighting is written (a later confirmation moment is
  still recorded once in addition to the original question moment).
- Tracker destinations reject `.` / `..` segments (`owner/repo` or team id only).

## Misc

- `GET /healthz` is the readiness route: requires `DATABASE_URL`, awaits `ensureSchema()` and runs
  `SELECT 1`; returns `200 {"ok":true}` when ready and `503 {"ok":false}` when the DB/migrations are
  unavailable or not configured. No OIDC/DeepSeek dependency.
- `src/lib/mcp.server.ts` implements the raw `/mcp` Streamable HTTP MCP endpoint (POST only,
  stateless JSON responses, `@modelcontextprotocol/sdk` `McpServer` + web-standard transport,
  OAuth access-token bearer auth with `WWW-Authenticate: Bearer resource_metadata=…` on 401, Origin
  check, 1 MiB body cap, read-only tools scoped to the token's user via SQL joins on
  `sessions.user_id`). `src/lib/mcp-data.server.ts` holds the read queries and signs 1-hour media/
  screenshot URLs with `buildSignedFileUrl`. Tool errors are safe fixed messages; internal errors
  are logged server-side and never returned with stack/DB detail. MCP tools never expose tracker
  connections, encrypted keys, env vars, raw filesystem paths or token hashes.
- `src/server.ts` handles `/healthz`, auth routes (including an `OIDC_REDIRECT_URI` override path),
  the OAuth metadata and `/oauth/*` routes, `/files*`, `/api/files/*`, `/api/ingest*` and `/mcp`
  before SSR. TanStack Start SSR/server functions handle everything else.
- `vite.config.ts` uses TanStack Start + React + Tailwind + `vite-tsconfig-paths` + Nitro directly
  (`preset: node-server` by default; `NITRO_PRESET` can override). No Lovable wrapper.
- Tests: `bun run test` (unit: auth/OIDC mock IdP flows for post+basic and callback override,
  cookie/logout/secret checks, storage/Range/symlink/TUS expiry, server-fn error boundary, upload
  retry pre-check, issue validation, track ids, tracker encryption, DeepSeek, rules, routing, log
  redaction/clock/payload/ingest helpers/collector/UI, and OAuth helper/PKCE/DCR/consent-JWT/
  signed-URL/tool-schema and database-free OAuth/MCP HTTP checks). It prints a visible warning when
  integration tests are skipped. DB/TUS/file-scoping, log ingest/token/clock/AI-token and OAuth MCP
  server integration tests: `TEST_DATABASE_URL=postgresql://... bun run test:integration`
  (fresh/disposable Postgres; runs `db.integration.test.ts` and `mcp.integration.test.ts`).
