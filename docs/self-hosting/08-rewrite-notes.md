# 08 — Supabase-free rewrite: implementation notes

Status: implemented in the working tree (2026-12-29, updated after security/parity review). This file
records what the app actually reads and serves so deployment and backup docs can be checked against it.

## Runtime environment actually read

| Variable                                                                              | Where / behaviour                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                                             | Public origin (no trailing slash recommended), e.g. `https://snag.example.com`. Used for `redirect_uri` derivation, same-origin checks and to decide `Secure` on cookies (`https://` ⇒ Secure). Required for sign-in.                                                                                                                                                                           |
| `OIDC_REDIRECT_URI`                                                                   | Optional override for the callback URL; otherwise `${APP_URL}/auth/callback`. Any pathname is supported: `src/server.ts` routes that pathname (with or without trailing slash) to the auth handler, and the callback URL/query is built from the override. Must not collide with `/auth/login` or `/auth/logout` (fails with 503 config error).                                                 |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`                             | OIDC discovery + authorization code flow with PKCE (S256), `state` and `nonce` (`openid-client`). Missing values make `/auth/login` answer 503.                                                                                                                                                                                                                                                 |
| `OIDC_CLIENT_AUTH_METHOD`                                                             | Optional: `client_secret_post` (default) or `client_secret_basic`. Anything else fails `/auth/login` with a clear 503 config error.                                                                                                                                                                                                                                                             |
| `SESSION_SECRET`                                                                      | HS256 key for the signed session cookie (`jose`) and the OIDC state cookie. Must be at least **32 UTF-8 bytes**; shorter values fail sign-in with a 503 config error. No session table.                                                                                                                                                                                                         |
| `DATABASE_URL`                                                                        | Postgres connection string (`postgres` driver, pool max 5). Required for any data access and for `/healthz`.                                                                                                                                                                                                                                                                                    |
| `APP_ENCRYPTION_KEY`                                                                  | Unchanged `secret-box.server.ts` (AES-256-GCM `v1.<iv>.<ciphertext>`, AAD `tracker:<userId>:<target>`).                                                                                                                                                                                                                                                                                         |
| `RECORDINGS_DIR`                                                                      | Code default `./data/recordings` (local-friendly; gitignored via `data/`); Docker/compose sets `/data/recordings`. Files live at `<RECORDINGS_DIR>/<sessionId>/{parts,media,shots,logs}/<name>`; in-flight TUS uploads at `<RECORDINGS_DIR>/.tus/`. Session logs (Phase 1) are `logs/<source>-<chunkId>.ndjson` and are deleted with the session directory; no new env vars or retention sweep. |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO` | Direct DeepSeek client (`src/lib/deepseek.server.ts`). **Only** `DEEPSEEK_API_KEY` is read (the old `UDC_DEEPSEEK_API_KEY` fallback was removed).                                                                                                                                                                                                                                               |
| `PORT`, `HOST`, `NODE_ENV`                                                            | Read by Nitro `node-server` (image defaults: 3000 / 0.0.0.0 / production).                                                                                                                                                                                                                                                                                                                      |

Nothing is read at build time (no `VITE_*`, no Supabase or Lovable env). There is **no allowlist**:
any account the OIDC provider authenticates gets a session, and all sessions, child rows and files
are scoped to the OIDC `sub` (`sessions.user_id` / `tracker_connections.user_id` are `text`).

## Schema and migrations

- Schema lives in `src/lib/migrations.server.ts` (`0001_initial_schema`,
  `0002_linear_settings`, `0002_session_logs`, `0003_log_issue_links`,
  `0004_session_logs_ai_opt_in` and `0005_session_clock_revision`, 13 app tables plus
  `schema_migrations`; no `app_owners`, no RLS, no `auth`/`storage` schemas, no
  `add_session_usage` RPC). `0002_linear_settings` adds `tracker_connections.linear_settings`
  (JSONB, default `{}`): the per-user Linear AI-suggestion toggle and per-team Linear field
  defaults (project/labels/assignee/state/priority policy), normalized when read and preserved
  when a key is replaced. `0002_session_logs` adds `ingest_tokens`, `log_chunks` and
  `session_clock`; `0003` adds `log_issue_links` (cascades from `sessions` and `issues`); `0004`
  adds `sessions.logs_ai_enabled boolean NOT NULL DEFAULT false` (per-session AI log opt-in, off
  by default); `0005` adds `session_clock.revision integer NOT NULL DEFAULT 0` for monotonic
  clock writes. `user_id` is `text`; the old `drizzle/` directory and Drizzle dependencies were
  removed.
- `src/lib/db.server.ts` (`ensureSchema()`) applies pending migrations inside one transaction under
  `pg_advisory_xact_lock`, tracked in `schema_migrations`. The server calls it on boot (first
  request) and every query awaits the same idempotent promise, so a briefly unavailable DB at boot
  is retried on the next query. No separate migrate command is needed. The DB role needs DDL
  (`CREATE TABLE/INDEX/TRIGGER/FUNCTION`) in `public` on first boot.
- If boot migration fails the error is logged; `/healthz` reports 503 until the DB is reachable and
  the schema is applied.

## Auth routes and cookie

- `GET /auth/login` → discovery, sets `snag_oidc` state cookie (10 min, Path `/auth`), 302 to IdP.
  `client_secret_post` is the default client auth method; set `OIDC_CLIENT_AUTH_METHOD=client_secret_basic`
  for providers that require HTTP Basic.
- `GET <callback>` (default `/auth/callback`, path from `OIDC_REDIRECT_URI`) → checks state cookie,
  exchanges code (PKCE + expected state/nonce, ID token required), sets session cookie, 302 to
  `/sessions`. Any failure (bad/missing state, IdP error) → 302 **`/auth?problem=true`**
  (the `/auth` page accepts `problem=true`, `problem=1`, numeric 1).
- `POST /auth/logout` only → same-origin check (`Origin`, else `Sec-Fetch-Site: same-origin`, else
  `Referer`; cross-site or header-less requests get 403), clears both `snag_session` and
  `snag_oidc` cookies, 303 to `/auth`. `GET /auth/logout` → 405. `src/lib/sign-out.ts` uses POST.
- Session cookie: `snag_session`, HS256 JWT signed with `SESSION_SECRET`, `HttpOnly; SameSite=Lax;
Path=/; Max-Age=2592000` (30 days), plus `Secure` whenever `APP_URL` starts with `https://`.
- Server functions use the `requireUser` function middleware (`src/lib/auth-middleware.ts`) and
  take the user id from the verified cookie only. `getViewer` is the route guard helper.
- Server-function error boundary (`src/lib/server-fn-errors.ts`, registered globally in
  `src/start.ts`): unexpected errors (DB/network/config/bugs) are logged server-side and replaced
  by a generic `500` error, so raw messages never reach the client. Deliberate errors with a numeric
  `statusCode` (e.g. 401 Unauthorized, 404 not found, 400 validation), Zod validation errors and
  `DeepSeekError` / `TrackerError` pass through unchanged.
- Local/dev OIDC issuers on plain `http:` are accepted (`allowInsecureRequests`); HTTPS issuers are
  validated normally (standard openid-client discovery/JWKS/ID-token validation). Not tested against
  a live provider in this environment; the mock-IdP test covers discovery, token exchange, PKCE,
  state/nonce and signature validation.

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
    screenshots, PDF shot loading and downloads.
  - `PUT` (shots and parts only): streams the body to disk atomically, 256 MiB cap. Used for live
    piece backups and issue screenshots.
  - `DELETE`: removes one owned file.
- Paths are strictly lowercase `<uuid>/(parts|media|shots|logs)/[A-Za-z0-9][A-Za-z0-9._-]*` and
  resolved under `RECORDINGS_DIR`; traversal/encoded separators/uppercase session ids are rejected
  before any DB lookup. Log chunk names additionally must match
  `<source>-<32-hex-chunkId>.ndjson` (`parseLogPath`). Existing symlinks in the path below `RECORDINGS_DIR` are rejected (`lstat`) for reads,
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
- `src/server.ts` handles `/healthz`, auth routes (including an `OIDC_REDIRECT_URI` override path),
  `/files*`, `/api/files/*` and `/api/ingest*` before SSR. TanStack Start SSR/server functions
  handle everything else.
- `vite.config.ts` uses TanStack Start + React + Tailwind + `vite-tsconfig-paths` + Nitro directly
  (`preset: node-server` by default; `NITRO_PRESET` can override). No Lovable wrapper.
- Tests: `bun run test` (unit: auth/OIDC mock IdP flows for post+basic and callback override,
  cookie/logout/secret checks, storage/Range/symlink/TUS expiry, server-fn error boundary, upload
  retry pre-check, issue validation, track ids, tracker encryption, DeepSeek, rules, routing, log
  redaction/clock/payload/ingest helpers). It prints a visible warning when integration tests are
  skipped. DB/TUS/file-scoping + log ingest/token/clock integration tests:
  `TEST_DATABASE_URL=postgresql://... bun run test:integration` (fresh/disposable Postgres).
