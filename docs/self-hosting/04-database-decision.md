# 04 — Database, auth and file storage: the minimal self-hosted stack (no Supabase)

Status: **final architecture, approved by the owner** (research + repo audit, 2026-12-29). Deployment sections (§1, §3, §6, §7) are reconciled with the final env contract and `02-coolify.md`: no allowlist, and Postgres + app + volumes all live in one self-contained compose stack. Evaluation sections are kept as history.
Owner of this doc: database/architecture subagent; the Coolify/compose agent updated the deployment-facing parts.

**History / superseded recommendation.** v1 of this document recommended keeping Supabase, self-hosted on Coolify. The owner rejected that: *"i do not want to use supabase."* v2 then weighed plain Postgres + OIDC auth + S3 vs Convex vs Lakebed. The owner then narrowed the requirement to minimalism: *"dont overengineer... this tool will probably be just for me and a handful of recordings for a long time... so small db and persistent docker volume for files is good enough"*, and said they would be okay trying <https://lakebed.dev/>. This version is written for that bar. Companion docs: `02-coolify.md` (Coolify deploy), `03-deepseek.md` (AI), `05-self-hosting-audit.md` (repo-wide deployment blockers), `06-convex-evaluation.md` (Convex deep-dive) and `07-lakebed-evaluation.md` (Lakebed deep-dive) — both deep-dives independently reach the same "no" as §4 here.

---

## 1. Recommendation

**Run the existing TanStack Start app container + one small Postgres + one persistent Docker volume + thin OIDC sign-in. Nothing else.**

```
Browser ──https──► Coolify proxy ──► app container (TanStack Start on Node)
                                     ├─ /auth/login, /auth/callback   (openid-client, PKCE/state/nonce)
                                     ├─ server functions              (data + AI + trackers; session cookie auth)
                                     ├─ /files                        (TUS: @tus/server + @tus/file-store)
                                     ├─ /api/files/*                  (PUT shots/pieces, GET with Range, DELETE)
                                     ├─ db: Postgres 17 (compose service, internal only: sessions/issues/… metadata)
                                     └─ volume snag-data → /data/recordings (parts/, media/, shots/ — private files)
                                        ▲
              owner's OIDC IdP ◄────────┘ sign-in only
```

- **Database — fresh Postgres 17 as a `db` service in the same compose stack** (`docker-compose.yml`: `postgres:17-alpine`, internal network only, no published port, named volume `snag-db`, healthcheck, `app` waits for it). Keeping it in the stack means one Coolify resource provisions everything and `DATABASE_URL` is computed by compose from `POSTGRES_USER` / `SERVICE_PASSWORD_DB` / `POSTGRES_DB` — no separate Coolify database resource to wire up. The schema is fresh (no Supabase roles/RLS); the app's own migrations are embedded in `src/lib/migrations.server.ts` and applied at boot. The 9 active tables are tiny metadata (sessions, issues, transcripts, questions, markers, exports, tracker keys) — kilobytes to a few megabytes. **SQLite was considered** (one container total, DB file on the same volume, backup = volume snapshot) but the owner approved fresh Postgres. Backups are yours either way: schedule a `pg_dump` of the `db` container (compose volumes are not covered by Coolify's managed-database backups).
- **Auth — thin OIDC, no allowlist**: `openid-client` (current 6.9.1, certified OIDC relying party: discovery, authorization code + PKCE, state, nonce, ID-token validation) in server routes (`/auth/login`, `/auth/callback`, `/auth/logout`), a signed HttpOnly session cookie (`jose` HS256 with `SESSION_SECRET`, 30-day expiry), and no auth tables or session store. The redirect URI is `${APP_URL}/auth/callback` (optional `OIDC_REDIRECT_URI` override). **Final decision: no user allowlist** — any account the OIDC provider authenticates may sign in; the user identity is the OIDC `sub` and data is scoped per user server-side. Better Auth's `genericOAuth` plugin was the considered alternative; it is not used.
- **Per-user isolation — server-side scoping, no RLS.** The browser never talks to the database. Every query runs in a server function or file route behind auth middleware that verifies the session cookie and passes the signed-in user's id (OIDC `sub`) explicitly (`WHERE user_id = $1`, child tables joined through `sessions`). The fresh schema has no RLS policies and no `auth.uid()` defaults; `sessions.user_id` is the owner key of every row.
- **Files — persistent Docker volume, served through the app.** Mount the compose named volume `snag-data` at `/data`; recordings live at `/data/recordings/<sessionId>/{parts,media,shots}/…`. Resumable multi-GB uploads keep using the `tus-js-client` code already in `upload.ts` against an in-process TUS endpoint (`@tus/server` + `@tus/file-store`, mounted at `/files` via `handleWeb(Request)` inside a TanStack Start server route), authenticated by the session cookie. Small files (live piece backups, screenshots) use plain cookie-authed `PUT /api/files/*`. Playback/download/screenshots are served by `GET /api/files/*` (same-origin cookie, `Range` support, `Content-Disposition` for downloads). **No S3/MinIO/RustFS, no presigned URLs, no TUS sidecar, no Redis, no extra microservice.**
- **Lakebed and Convex are rejected against the simplicity bar** (§4): Lakebed cannot run on Coolify at all (hosted `npx lakebed deploy` only), caps files at **5 MiB each / 100 MiB total**, has **Google-only** sign-in, and is a different runtime (Preact "capsules", no npm/Node built-ins) — adopting it means rewriting the whole app into something that cannot hold one recording. Convex is a full backend rewrite plus another stateful service to operate, and its upload path (single POST, 2-minute timeout, no TUS, no expiring URLs, 100 MiB HTTP-action response cap) is worse for 2 GB recordings.

**What this costs:** one focused rewrite of the data/auth/storage plumbing — **~4–7 developer-days** (estimate below), zero new platforms, and the lightest ops the app can have short of moving to a hosted service the owner doesn't want.

---

## 2. How the app uses Supabase today (audit, unchanged)

Audited at repo state 2026-12-29 (other agents edited `src/lib/deepseek.server.ts` in parallel; no Supabase coupling changed). Numbers come from `grep`/`wc` over `src/`, `drizzle/`, `supabase/`.

| Area | Reality in this repo | Coupling |
|---|---|---|
| Backend | Lovable Cloud Supabase (project `yuocitsjjdjlufpjragz`, URL in `.env`) | env only |
| Schema source | `drizzle/migrations/0000`–`0003` (4 SQL files); `drizzle/schema.ts` blank; `drizzle.config.ts` reads `LOVABLE_DB_MIGRATION_URL`. No edge functions, no `supabase/migrations/` | SQL is portable Postgres |
| Tables | 10 created, **9 active**: `sessions`, `media_files`, `transcript_segments`, `issues`, `issue_sightings`, `questions`, `markers`, `issue_exports`, `tracker_connections`; `app_owners` is marked DEPRECATED in `0002` | relational, FKs + cascade, `CHECK` enums, `jsonb` (`region`, `candidate`) |
| Ownership model | `sessions.user_id uuid NOT NULL DEFAULT auth.uid()`; children scoped via `session_id IN (SELECT id FROM sessions WHERE user_id = auth.uid())`; `tracker_connections` keyed `(user_id, target)` | per-user isolation lives in Postgres RLS today |
| RLS | **9 active table policies + 4 storage policies** on `storage.objects` keyed by `(storage.foldername(name))[1]`. Old email allow-list `is_owner()` was dropped in `0002`. RLS enabled on all 10 tables | policies use `auth.uid()` (25× in `0002`+`0003`) and `storage.foldername` (5×) |
| Roles / functions | `authenticated`, `service_role`, `anon`; 1 RPC `public.add_session_usage(...)` (`ai.server.ts:35`); triggers `touch_updated_at()` on 3 tables | Supabase roles + 1 RPC |
| Storage | 1 private bucket **`recordings`** (`BUCKET` in `domain.ts`): `<sessionId>/parts/NNNNNN.webm` (live backups, deleted after finalise), `<sessionId>/media/<track>.webm` (final, up to 60 min — `LIMIT_MS = 60 * 60_000` in `controller.ts`), `<sessionId>/shots/<uuid>.jpg` | **11 Supabase Storage call sites in 6 files** |
| Storage operations | `createSignedUrl` (6 h shots in `shot-image.tsx`; 1 h download in `sessions.$sessionId.tsx`), `upload` (shots, pieces, AI screenshots), `download` (PDF export, piece fallback in `finalise.ts`), `info` (size check), `list` (paged 500), `remove` (batched 200), **tus-js-client** resumable upload (6 MB chunks) to `${VITE_SUPABASE_URL}/storage/v1/upload/resumable` (`upload.ts`) | storage REST + TUS |
| Auth | `supabase.auth.signInWithOAuth({ provider: "custom:app-oidc", options: { redirectTo: window.location.origin } })` in `src/routes/auth.tsx` | **7 `supabase.auth.*` calls in 6 files** |
| Session handling | supabase-js holds the session in localStorage (`previewAuthStorage.ts` brokers it only inside Lovable preview iframes); `attachSupabaseAuth` (`start.ts`) puts the access token on server-fn RPCs; `requireSupabaseAuth` (`auth-middleware.ts`) builds a per-request supabase-js client and validates via `auth.getClaims(token)` | TanStack Start middleware |
| Server-side access | Browser → PostgREST with user JWT (RLS); server fns (`ai.functions.ts`, `trackers.functions.ts`) use `context.supabase` (user JWT). **`supabaseAdmin` (service role) and `supabasePublic` are imported nowhere**; `cron-auth.ts` unused | no service key at runtime |
| Realtime / edge functions / cron | **0 / 0 / 0** | not used |
| PostgREST features used | embedded resources + inner-join filters (`issues!inner(session_id)`, `sessions!inner(title)`, `sightings:issue_sightings(*)`), aggregate `issues(count)` + `count: "exact"`, `range()` pagination, upsert `onConflict`, unique violation `23505` | standard SQL |
| Generated code | `src/integrations/supabase/types.ts` (635 lines), 6 generated files (~1,171 lines); `src/integrations/lovable/index.ts` (`@lovable.dev/cloud-auth-js`) is **dead code — imported nowhere** | to delete |

**Quantified surface**

| Measure | Count |
|---|---|
| Files importing `@/integrations/supabase` (excl. generated) | **21** (3,522 lines in those files; ~156 lines directly touching Supabase) |
| `.from("<table>")` calls | **54** — `issues` 16, `sessions` 9, `questions` 7, `issue_exports` 7, `tracker_connections` 5, `issue_sightings` 4, `transcript_segments` 3, `media_files` 2, `markers` 1 |
| Supabase Storage call sites | **11 lines / 6 files** (+ 1 tus-js-client upload) |
| `.rpc()` calls | **1** (`add_session_usage`) |
| `supabase.auth.*` calls | **7** in 6 files |
| Tables / active tables | 10 / 9 |
| Active RLS policies | 13 (9 table + 4 storage) |
| Realtime / edge functions / cron routes | 0 / 0 / 0 |

**Env vars that matter today**

| Variable | Where | Used? |
|---|---|---|
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` | inlined at Vite build time (`client.ts`; `upload.ts` TUS endpoint + apikey) | yes — build-time (goes away with this plan) |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | server (`client.ts` SSR fallback, `client.server.ts`, `auth-middleware.ts`) | yes — runtime (goes away) |
| `SUPABASE_SERVICE_ROLE_KEY` | only generated `client.server.ts` (`supabaseAdmin`) | unused by the app |
| `SUPABASE_PROJECT_ID`, `VITE_SUPABASE_PROJECT_ID`, `LOVABLE_CRON_SECRET(_PREVIOUS)` | `.env` / generated `cron-auth.ts` | unused |

Non-Supabase vars for the stack: `APP_ENCRYPTION_KEY` (`secret-box.server.ts`; seals GitHub/Linear keys with AAD `tracker:<userId>:<target>`) and `DEEPSEEK_API_KEY` (see `03-deepseek.md`).

**Migration facts worth keeping**

- `0000` creates `is_owner()` reading `auth.users.email_confirmed_at`, policies on `storage.objects`, and needs roles `anon`/`authenticated`/`service_role` and `auth`/`storage` schemas. It also inserts the owner email into `app_owners` and `0002` backfills `sessions.user_id` from a hard-coded email. On a **fresh plain Postgres** those Supabase-specific statements must be stripped; the easiest path is to run the migrations once against a Postgres that has stub `auth`/`storage` schemas and roles, or to generate a clean baseline schema from a `pg_dump --schema-only` of the restored database (recommended, see §6 Phase 2).
- For an existing database, **restore a dump** rather than replaying migrations; then apply one new migration to remove RLS/defaults.
- `tracker_connections.encrypted_key` is sealed with AAD `tracker:${userId}:${target}`. The v2 draft kept the old `auth.users.id` as `OWNER_USER_ID`; **superseded** — the fresh schema keys rows by the OIDC `sub`, so any legacy tracker rows imported under a different user id cannot be decrypted and their keys must be re-entered.

---

## 3. Target design (minimal)

### 3.1 Components

| Component | What it is | Why it stays minimal |
|---|---|---|
| **App container** | Today's TanStack Start app on Node (Nitro `node-server` target, built by the repo `Dockerfile`; see `02-coolify.md`) | One process hosts SSR, server functions, OIDC routes, TUS and file serving. No sidecars. |
| **Postgres** | `db` service in the same `docker-compose.yml` (`postgres:17-alpine`), private compose network, named volume `snag-db`, healthcheck, no published port | ~100–200 MB RAM; one internal `DATABASE_URL` computed by compose; fresh schema migrated at boot; back up with `pg_dump` from the container. |
| **Volume `/data`** | Named compose volume `snag-data` mounted at `/data` on the app container; `RECORDINGS_DIR=/data/recordings` (matches `02-coolify.md`) | Recording bytes live here; one backup job covers them. 2 GB per 60-min video × a handful of recordings = tens of GB. |
| **OIDC IdP** | The owner's existing provider | Only sign-in; app stores no identities and has no allowlist — the OIDC `sub` is the user id. |

Not provisioned: S3/MinIO/RustFS, Redis, Supabase, Convex, PocketBase, a TUS sidecar, a separate auth service. (Coolify already removed MinIO from its one-click catalog and has RustFS temporarily disabled; we need neither — <https://coolify.io/docs/services/minio>, <https://coolify.io/docs/services/rustfs>.)

### 3.2 Auth — thin OIDC (no allowlist)

New module `src/lib/auth.server.ts` plus three small server routes:

| Route | Behaviour |
|---|---|
| `GET /auth/login` | Discover IdP metadata (cached), generate `code_verifier`, `state`, `nonce`; keep them in a short-lived signed HttpOnly cookie (10 min); 302 to the IdP authorization endpoint (PKCE S256, scopes `openid email profile`). |
| `GET /auth/callback` | Verify state cookie; exchange the code with `openid-client` (client secret + PKCE, validates ID-token signature/iss/aud/exp/nonce). **No allowlist:** any successfully authenticated account is accepted (`sub` is required and becomes the user id). Set the session cookie — signed JWT `{ sub, email, purpose, exp: now + 30d }` (HS256 via `jose` with `SESSION_SECRET`), `HttpOnly; SameSite=Lax; Path=/`, plus `Secure` when `APP_URL` is https. Redirect to `/sessions`. |
| `POST /auth/logout` | **POST only** (other methods → 405) and same-origin only (checks `Origin`, `Sec-Fetch-Site` or `Referer` against `APP_URL`; cross-site → 403). Clears the session cookie and the OIDC state cookie and answers `303` to `/auth`. |

- OIDC client authentication at the token endpoint: `client_secret_post` by default; set the optional `OIDC_CLIENT_AUTH_METHOD=client_secret_basic` when the IdP requires HTTP Basic (any other value is a config error on `/auth/login`).
- Auth middleware — TanStack Start server middleware for server functions (`requireUser` in `src/lib/auth-middleware.ts`, replacing `requireSupabaseAuth`): reads the session cookie, verifies the JWT, injects the user (`userId` = OIDC `sub`, `email`); throws 401 otherwise. Server routes (`/files`, `/api/files/*`) call the same viewer helper. No allowlist check anywhere.
- Guards: `src/routes/_authenticated/route.tsx` `beforeLoad` calls a `getViewer` server fn (returns `{ userId, email }` or `null`); `/` and `/auth` do the same check and redirect. `src/routes/auth.tsx` becomes a single "Sign in" button linking to `/auth/login`. `__root.tsx` drops `onAuthStateChange`; `sign-out.ts` posts to `/auth/logout` and clears the query cache. `/auth?problem=1` can still be triggered by a `?error=` in the callback redirect.
- TanStack Start already exposes `getCookie`/`setCookie`/`deleteCookie`/`getRequestHeaders` in `@tanstack/react-start/server` (present in installed `@tanstack/start-server-core` 1.168.61), so no extra session library is needed.
- No auth tables, no refresh-token storage: the app never calls IdP APIs after sign-in, only its own local session. Re-login after 30 days (or rotate `SESSION_SECRET` to force sign-out everywhere).
- **Alternative:** Better Auth 1.7.x with `genericOAuth` + `tanstackStartCookies` (documented TanStack Start integration) gives the same flow with library-managed sessions at the cost of 4 tables (`user`, `session`, `account`, `verification`) and `npx auth migrate`. Either is fine; the doc recommends `openid-client` because it keeps the session layer trivial and table-free (no auth tables, no allowlist).

### 3.3 Data — Postgres, server-only, explicit scoping

- Driver: `postgres` 4.4.0 only, via a single `src/lib/db.server.ts` (`postgres(DATABASE_URL, { max: 5 })`, tagged SQL). The Drizzle dependencies and `drizzle.config.ts` were removed in the final tree — there is no ORM/query builder layer.
- All 54 `.from()` sites move from browser code into TanStack Start server functions (files `src/lib/session.functions.ts`, `src/lib/recorder.functions.ts`, `src/lib/trackers.functions.ts`, existing `src/lib/ai.functions.ts`, plus `settings` queries). The browser only calls server fns; there is no database credential in the client bundle at all.
- Every server fn requires an authenticated viewer (session cookie verified by auth middleware). Queries take `userId` (the OIDC `sub`) as a mandatory argument and filter explicitly:
  - `sessions`: `WHERE id = $1 AND user_id = $2`; lists `WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT/OFFSET`.
  - children (`media_files`, `transcript_segments`, `issues`, `issue_sightings`, `questions`, `markers`, `issue_exports`): `JOIN sessions s ON s.id = t.session_id WHERE t.session_id = $1 AND s.user_id = $2` (or an `EXISTS` sub-select for writes).
  - `tracker_connections`: `WHERE user_id = $1`.
- Multi-statement operations become single transactions via `sql.begin(...)`: `mergeIssues` (move sightings, update dropped, update kept), `separateSighting` (insert + delete, rollback on failure), `deleteSession` (delete owned storage folder + `DELETE FROM sessions` cascading metadata), `finalise` (upsert `media_files` + update `sessions`).
- `add_session_usage` RPC → `UPDATE sessions SET ai_checks = ai_checks + $1, … WHERE id = $N AND user_id = $M` inside the AI server fn.
- Replace PostgREST embeds/counts with straightforward SQL: `sessions` list with open-issue count (`LEFT JOIN LATERAL (SELECT count(*) …)` or a grouped subquery + `count(*) OVER ()` for the exact total), session bundle in 2–3 queries inside a read transaction, `tracker` issue lookup with `json_agg` for sightings or a second query.
- **Schema (final implementation — fresh start):** the app owns its schema in `src/lib/migrations.server.ts` and applies it at boot (`ensureSchema()` in `src/lib/db.server.ts`, guarded by an advisory lock). It creates the tables directly, without Supabase roles, RLS policies, `auth.uid()` defaults, `auth`/`storage` schemas or the old `drizzle/migrations/0000`–`0003` files. `sessions.user_id` is `text` and holds the signed-in user's id (OIDC `sub`), always set server-side; `tracker_connections` is keyed by `(user_id, target)`. No data import is needed for this deployment.
- **If a legacy Lovable/Supabase database is ever reused** (not part of the approved deployment), a cleanup migration would be needed; the draft was:
  ```sql
  DROP POLICY IF EXISTS "Own sessions" ON public.sessions;          -- …one per policy
  ALTER TABLE public.sessions ALTER COLUMN user_id DROP DEFAULT;     -- was auth.uid()
  ALTER TABLE public.tracker_connections ALTER COLUMN user_id DROP DEFAULT;
  ALTER TABLE public.sessions DISABLE ROW LEVEL SECURITY;            -- …and the other 9 tables
  DROP FUNCTION IF EXISTS public.is_owner();
  DROP TABLE IF EXISTS public.app_owners;
  ```
  Imported `sessions.user_id` / `tracker_connections.user_id` values would then have to be mapped to the account that should own them (the user id derived from that account's OIDC `sub`); sealed tracker keys from a different user id cannot be decrypted and must be re-entered.
- **Postgres vs SQLite:** SQLite was considered as a one-container alternative (DB file on `/data`), but the owner approved fresh Postgres in the compose stack; SQLite is no longer the plan.

### 3.4 Files — persistent volume + in-process TUS

Layout under `RECORDINGS_DIR` (default `/data/recordings`), mirroring today's bucket paths so existing `media_files.path` / `screenshot_path` values stay valid:

```
/data/recordings/<sessionId>/parts/000001.webm     # live piece backups (deleted after finalise)
/data/recordings/<sessionId>/media/video.webm      # final seekable recording, up to ~2 GB
/data/recordings/<sessionId>/media/<track>.webm
/data/recordings/<sessionId>/shots/<uuid>.jpg      # screenshots
```

| Need today (Supabase) | Minimal replacement |
|---|---|
| TUS resumable upload of the final file (`upload.ts`, 6 MB chunks, resume fingerprint, progress, retry) | `@tus/server` + `@tus/file-store`, mounted in-process in a TanStack Start server route matching `/files` and `/files/*` (`POST/HEAD/PATCH/OPTIONS/DELETE` → `tusServer.handleWeb(request)`; the client POSTs to `/files` and then PATCH/HEADs the upload URL returned in `Location`). `tus-js-client` stays; change only `endpoint` to `${window.location.origin}/files` and drop the `apikey` header. `onIncomingRequest(req, uploadId)` verifies the session cookie and that the target `objectName` matches `^<uuid>/(media|parts)/…$` for an owned session; `namingFunction` maps metadata `objectName` to the path; `maxSize` ≈ 2.5 GB. Cookies are sent automatically same-origin. Supported by `@tus/server`'s web `Request`/`Response` handler designed for meta-frameworks (<https://github.com/tus/tus-node-server>). |
| Live piece backup (`controller.ts` `storage.upload(path, data, {upsert:true})`) | `PUT /api/files/<sessionId>/parts/<seq>.webm` — cookie-authed server route, validates owner + path regex, streams body to disk (`fs.createWriteStream`/`writeFile`). Each piece is small; no resumability needed. |
| Screenshot upload (`sessions.$sessionId.tsx`, `ai.server.ts`) | Same `PUT /api/files/<sessionId>/shots/<uuid>.jpg` from the browser; `ai.server.ts` writes directly with `fs.writeFile` to the same directory. |
| `createSignedUrl` for shots (6 h) and media download (1 h) | `GET /api/files/<path>?download=<name>` — cookie-authed route; validates path regex + that the session belongs to the owner; streams with `Content-Type`, `Content-Length`, `Accept-Ranges: bytes`, `Range`/`206` support so `<video>` seeking works, `Content-Disposition: attachment` only when `download` is set. `ShotImage` uses `/api/files/<path>` directly (no expiry, no signed-URL query). |
| `storage.download(path)` for PDF export (`sessions.$sessionId.tsx`) | Browser `fetch('/api/files/<path>')` with the session cookie (or a `readShot` server fn); `pdfReport`'s loader already accepts an async `(path) => ArrayBuffer`. |
| `storage.info(path)` size check (`upload.ts`) | `HEAD /api/files/<path>` (or a `statFile` server fn returning `size`). |
| `storage.list(folder)` / `storage.remove(paths)` (`upload.ts`, `finalise.ts`, `sessions.index.tsx`) | Small server functions using `fs.readdir` / `fs.rm` under `RECORDINGS_DIR` (or `GET`/`DELETE /api/files/<sessionId>/<folder>` routes). Path validation always: `<uuid>/(parts|media|shots)/[A-Za-z0-9._-]+`. |
| `ai.server.ts` screenshot upload | `fs.writeFile` to `/data/recordings/<sessionId>/shots/<uuid>.jpg` (validate `sessionId` is a UUID). |

- Security: the volume is never exposed by the proxy; only the app reads it. Every route checks the signed cookie first, then the owner id against `sessions.user_id`, then a strict path allow-list (`<uuid>/(parts|media|shots)/[A-Za-z0-9][A-Za-z0-9._-]*`, resolved under `RECORDINGS_DIR` with a prefix check; `..` and encoded separators are rejected before any DB lookup). `src/lib/storage.server.ts` also rejects any existing symlink in the path below `RECORDINGS_DIR` (`lstat` on each existing component, including the target file). `GET /api/files/*` streams with `fs.createReadStream` and rejects non-files. TUS `onIncomingRequest` throws `{ status_code: 401/403 }` on any failure.
- Body size / proxy: TUS chunks are 6 MB and piece PUTs are a few MB, so Coolify's default proxy body limits are fine; no `client_max_body_size 2g` needed. `maxSize` guards the final upload.
- Disk sizing: next to the DB, the volume holds all recordings; 60 min of screen video is typically several hundred MB to ~2 GB. Start with 50–100 GB and monitor. Old sessions delete their folder with the row.
- Backups: a scheduled job (restic/rclone container or host cron) copies `/data/recordings` to offsite object storage/S3, alongside Coolify's `pg_dump` schedule. Restore = restore DB dump + restore volume.

### 3.5 Code removed from the app

- Delete `src/integrations/supabase/*` (client, client.server, auth-attacher, auth-middleware, cron-auth, previewAuthStorage, types), `src/integrations/lovable/index.ts` (dead), `.lovable/` references if desired.
- Remove deps `@supabase/supabase-js`, `@lovable.dev/cloud-auth-js`; move `postgres` to `dependencies`; add `openid-client`, `jose`, `@tus/server`, `@tus/file-store`. Keep `tus-js-client`.
- `src/start.ts`: remove `attachSupabaseAuth` from `functionMiddleware`; keep `createCsrfMiddleware` and the error middleware.
- `src/lib/domain.ts`: derive row types from local TS types or `drizzle/schema.ts` instead of `Database["public"]…`. `BUCKET` constant disappears (paths already start with `<sessionId>/…`).
- No `VITE_*` Supabase vars are inlined into the browser bundle any more, which also fixes the build-time secret/URL pinning blocker (`05-self-hosting-audit.md` SH-02).

---

## 4. Options re-checked against the simplicity bar

| Option | New containers/services | App code rewrite | Fits "just me, handful of recordings, persistent volume"? | Verdict |
|---|---|---|---|---|
| **App + Postgres + volume + thin OIDC (recommended)** | 1 app + 1 small Postgres + 1 volume | Data layer + auth + file plumbing (~4–7 dev-days) | Yes: 60-min/2 GB files on volume; owner OIDC; one SQL database; nothing else to run | **Choose** |
| **SQLite variant** (one app container + one volume; DB file on volume) | 1 app + 1 volume | Same, plus DDL/type/SQL dialect rewrite | Yes at runtime; extra schema rewrite; loses automated `pg_dump` | Fallback only if one container total is wanted |
| **App + Postgres + S3-compatible store (RustFS/MinIO/R2) + auth library** | + object store container (RustFS template disabled in Coolify; MinIO removed) and either TUS sidecar or presigned-multipart code | More than minimal (S3 SDK + presigned URLs or TUS container) | Over-engineered for one user and one host; S3 only pays off with many recordings / multiple hosts | Rejected as over-engineering |
| **Lakebed** (hosted capsule platform) | None on Coolify — **cannot be self-hosted** | Whole app rewritten (different runtime: Preact, capsule schema/handlers, no npm/Node built-ins) | No: 5 MiB/file, 100 MiB total, Google-only auth, 1 MiB DB, 1,000 mutations/day, no backup guarantee, alpha | Rejected (see §4.1) |
| **Convex** (self-hosted or cloud) | Self-hosted: backend + dashboard + SQLite/Postgres/S3; cloud: hosted by Convex | Whole backend rewritten (schema, functions, auth checks, storage, server fns) | No: more services + more code; upload is single POST with 2-min timeout, no TUS; no expiring URLs | Rejected (see §4.2) |
| **PocketBase / Appwrite** | Another service to run | Whole client/data layer rewritten to its SDK/rules engine; PocketBase default file cap ~5 MB (adjustable; single multipart POST, not resumable) | No simpler than server functions on the Postgres we already have | Rejected briefly |

### 4.1 Lakebed (<https://lakebed.dev/>) — checked 2026-12-29

*(Fuller write-up by the parallel evaluation: `07-lakebed-evaluation.md`; it reaches the same verdict — not adoptable for this app, no spike required.)*

What it is: an **alpha-stage, hosted** "agent-native CLI and runtime for building small full-stack TypeScript apps called capsules" (<https://docs.lakebed.dev/llms.txt>). Each capsule is `server/index.ts` (Lakebed's own `capsule()`, `query`, `mutation`, `action`, `endpoint` handlers) + `client/index.tsx` (Preact) + `shared/`, deployed with `npx lakebed deploy` to a `*.lakebed.app` subdomain. App code **cannot import arbitrary npm packages or Node built-ins**; fields are only `string()`, `boolean()`, `number()`, `id()`, `userId()` (<https://lakebed.dev/agents.md>, <https://docs.lakebed.dev/reference/index.md>).

Can it be self-hosted on Coolify? **No.** The docs describe only `npx lakebed dev` (local, in-memory, resets on restart) and `npx lakebed deploy` to Lakebed's hosted service. Custom domains are **not included** (default limit 0, no paid upgrade), only `*.lakebed.app` subdomains (<https://docs.lakebed.dev/limits/index.md>, <https://docs.lakebed.dev/reference/index.md#custom-domains>). There is no container, compose file or self-host option in the docs.

Other facts against this app:
- **Storage:** 5 MiB per file, **100 MiB stored per developer across all deploys**, and "No presigned URLs. No multipart, resumable, or streaming uploads" (<https://docs.lakebed.dev/storage/index.md>). A single 60-minute recording (hundreds of MB to ~2 GB) cannot be stored, let alone uploaded resumably. Uploads also require a claimed deploy and a signed-in Google account.
- **Auth:** built-in guest sessions + **Google sign-in only**; "Restricted access … cannot be turned on in the alpha" (<https://docs.lakebed.dev/auth/index.md>). No custom OIDC / owner IdP.
- **Limits:** 1 MiB stored database bytes per deploy, 16,384 rows, 64 KiB per field, 10,000 requests/day, 1,000 mutations/day, 5 s transaction, 8 MiB result, 64 KiB action arguments, 5 s action code time, 1 MiB artifact / 8 MiB raw source archive (<https://docs.lakebed.dev/limits/index.md>).
- **Maturity / persistence:** "Lakebed is a public alpha. It is not production-ready." Free-only, no paid plan, "The alpha does not provide a published backup or recovery guarantee", DB export is not a point-in-time backup, no published retention/hosting terms (<https://docs.lakebed.dev/support/index.md>).

**Verdict:** Lakebed is not a candidate for this app's database/auth/storage layer and is **less** suitable than app + Postgres + volume by every measure that matters here (self-hosting, owner OIDC, large resumable files, persistence guarantees, existing code). It fails the simplicity bar too: adopting it means rewriting the whole QA recorder into a different, smaller runtime that still cannot hold the recordings. If the owner simply wants to *try* Lakebed out of curiosity, the only low-risk way is a bounded toy spike: a throwaway capsule (local `npx lakebed dev`, optionally one claimed deploy) built separately from this repo, with no data migration and no change to the plan below. Do not move the QA recorder to it.

### 4.2 Convex — checked 2026-12-29

*(Fuller write-up by the parallel evaluation: `06-convex-evaluation.md`; same conclusion.)*

- Self-hosting is real: the open-source backend (FSL Apache 2.0, Apache-2.0 after two years) and dashboard run from `convex-backend`'s `docker-compose.yml` (backend :3210, HTTP actions :3211, dashboard :6791); SQLite by default, Postgres/MySQL and S3 optional; self-hosted supports the cloud free-tier features; the Convex Auth CLI does not support self-hosted yet (<https://docs.convex.dev/self-hosting>, <https://github.com/get-convex/convex-backend/blob/main/self-hosted/README.md>).
- Auth: OIDC works via third-party integrations or a custom OIDC provider in `convex/auth.config.ts` (`domain` = `iss`, `applicationID` = `aud` of the IdP ID token) with `ConvexProviderWithAuth` (<https://docs.convex.dev/auth/overview>, <https://docs.convex.dev/auth/advanced/custom-auth>). Authorization is code in each function (`getAuthUserId`), no RLS.
- Files: upload URLs are single `POST`s; file size is unlimited but **the upload POST times out after 2 minutes**, and there is **no resumable/TUS upload** (<https://docs.convex.dev/file-storage/upload-files>). `storage.getUrl()` URLs are bearer URLs with no expiry (revocation only by deleting the file); authenticated serving via HTTP actions is capped at **100 MiB** per response (<https://docs.convex.dev/file-storage/serve-files>, <https://docs.convex.dev/production/state/limits#functions>). That is a poor fit for 2 GB recordings over an unreliable connection and private signed downloads.
- Pricing if cloud: Free/Starter pay-as-you-go, Professional $25/dev/month, US file storage $0.033/GB-month over 1 GB, egress $0.132/GB over 1 GB (<https://www.convex.dev/pricing>). For one owner, self-hosted cost is just the container(s), but the rewrite cost dominates.
- **Verdict:** Convex replaces Postgres + server functions with a new database/function runtime, adds backend + dashboard containers to operate, requires re-implementing all 9 tables, 54 query sites (joins, `count`, upserts), 13 ownership checks, server functions and upload flow (~5–10+ dev-days), and its storage model is worse for this app's largest files. It is **more** code and **more** ops than the recommended stack — a trap for a single-user tool that uses no reactive features.

### 4.3 PocketBase / Appwrite (brief)

PocketBase is a single Go binary with SQLite, auth collections (incl. OAuth2 providers), API rules, and file storage on disk or S3 (<https://pocketbase.io/docs/authentication/>, <https://pocketbase.io/docs/files-handling/>). File fields default to ~5 MB and uploads are a single `multipart/form-data` request (adjustable size "could degrade performance"; not resumable), protected files use a ~2-minute file token. Appwrite is a larger multi-container platform with its own SDK. Both mean rewriting the data layer into their SDK/rules model and still leave non-resumable large uploads; neither is less work or less code than ~20 server functions on Postgres we already have. Not pursued.

---

## 5. Minimal code rewrite required (file by file)

**Final implementation files** (superseding the sketch below where they differ; details in `08-rewrite-notes.md`): `src/lib/auth.server.ts` (openid-client + cookie JWT + `/auth/*` handlers + viewer helpers), `src/lib/auth-middleware.ts` (`requireUser`), `src/lib/auth.functions.ts` (`getViewer` etc.), `src/lib/db.server.ts` (`getSql`, `ensureSchema`), `src/lib/migrations.server.ts` (embedded schema), `src/lib/data.server.ts`, `src/lib/session.functions.ts`, `src/lib/storage.server.ts` (path safety, fs helpers), `src/lib/files.server.ts` (`/files` TUS + `/api/files/*`), `src/lib/server-fn-errors.ts`. Raw routes (`/healthz`, `/auth/*`, `/files*`, `/api/files/*`) are dispatched in `src/server.ts` — the earlier idea of separate `src/routes/auth.login.ts` / `auth.callback.ts` / `api.health.ts` route files and a `0004` Drizzle migration was not used (schema lives in `migrations.server.ts`).

| Existing file | Today | Change |
|---|---|---|
| `src/integrations/supabase/*` (6 files), `src/integrations/lovable/index.ts` | clients, middleware, preview storage, generated types | **delete** |
| `src/lib/session-queries.ts` (3 sites) | sessions list w/ open-issue count; session bundle (6 child reads + exports) | server fns `listSessions(page)`, `getSessionBundle(id)` (SQL count + join; read transaction) |
| `src/lib/session-actions.ts` (7 sites) | addSightings, separateSighting, mergeIssues | one/two server fns; multi-row work in `sql.begin` transaction |
| `src/lib/ai.functions.ts` (2 sites) + `src/lib/ai.server.ts` (17 sites, 1 RPC, 1 storage upload) | takes `SupabaseClient`; `add_session_usage`; screenshot `storage.upload` | pass `{ db, userId }` instead of the Supabase client; RPC → `UPDATE … WHERE id = … AND user_id = …`; screenshot → `fs.writeFile`; all queries scoped by owning session |
| `src/lib/recorder/controller.ts` (5 table sites, 1 storage) | creates session, markers, status, issues, questions; backs up pieces to Storage | server fns + `PUT /api/files/<sessionId>/parts/<seq>.webm` |
| `src/lib/recorder/finalise.ts` (3 table sites, 2 storage) | media list/upsert, session update; downloads backup pieces | TUS upload via `upload.ts`; `statFile`, `listFiles`, `removeFiles` server fns; media upsert + session update server fns |
| `src/lib/recorder/upload.ts` | TUS to Supabase endpoint with Bearer/apikey; `info`, `list`, `remove` | TUS endpoint `/files`, cookie auth, no apikey; size check `HEAD /api/files/…`; list/remove via server fns |
| `src/lib/trackers.functions.ts` (7 sites), `src/lib/trackers.server.ts` (1), `src/lib/trackers.ts` (1) | tracker_connections + issue_exports + issue lookup via `context.supabase` | use `{ db, userId }` context; settings queries become server fns (connection rows never include `encrypted_key`) |
| `src/routes/auth.tsx` (2 auth calls) | signInWithOAuth `custom:app-oidc` | static sign-in page linking to `/auth/login`; error state from `?error=` |
| `src/routes/index.tsx`, `_authenticated/route.tsx` (1), `__root.tsx` (1), `src/lib/sign-out.ts` (1) | `getSession`/`getUser`/`onAuthStateChange`/`signOut` | `getViewer` server fn in `beforeLoad`; drop auth listener and query invalidation; sign-out → `POST /auth/logout` + `queryClient.clear()` |
| `src/routes/_authenticated/sessions.index.tsx` (1 site) | delete session + storage folders in browser | `deleteSession(id)` server fn (checks ownership, removes `/data/recordings/<id>`, deletes row with cascade) |
| `src/routes/_authenticated/sessions.$sessionId.tsx` (5 table, 3 storage sites) | issue insert/update, shot upload, quote lookup, exports; PDF shot download; signed download URL; video signed URL | server fns for issue/quote/export reads & writes; shot upload `PUT /api/files/…`; file URLs `/api/files/<path>`; `fetch` for PDF screenshot bytes |
| `src/routes/_authenticated/settings.tsx` (2 sites) | select/update/delete `tracker_connections` from browser | server fns `getTrackerConnections`, `setDefaultDestination`, `disconnectTracker` (already has `connectTracker`/`getDestinations`/`sendIssue` server fns) |
| `src/components/shot-image.tsx` (1 site) | `signedUrl` query | `<img src={fileUrl(path)}>` (same-origin cookie); drop the query |
| `src/lib/domain.ts` | types from generated Supabase `Database`, `BUCKET` | local row types (or inferred from `drizzle/schema.ts`); remove `BUCKET` |
| `src/start.ts` | `functionMiddleware: [attachSupabaseAuth]` | remove it; keep CSRF + error middleware |
| `drizzle/migrations/` | 4 Supabase-coupled migrations | **final implementation:** `drizzle/` and Drizzle dependencies were removed; the fresh schema is embedded in `src/lib/migrations.server.ts` and applied at boot (`ensureSchema()`, tracked in `schema_migrations`). The earlier "keep files + add `0004`" plan was not used. |
| `package.json` | `postgres`, `drizzle-*` in devDeps; Supabase + Lovable auth deps | **final implementation:** `postgres` moved to deps; added `openid-client`, `jose`, `@tus/server`, `@tus/file-store`; removed `@supabase/supabase-js`, `@lovable.dev/cloud-auth-js`, Drizzle and the Lovable Vite wrapper; added `start` script (`node .output/server/index.mjs`); `tus-js-client` stays |

**Rough size:** 54 `.from()` sites become ~20–24 server functions/repository methods; 1 RPC becomes 1 `UPDATE`; 11 storage sites become 2 file routes + 1 TUS route + 3 fs helpers; 7 auth calls become 3 auth routes + 1 middleware + 1 `getViewer`. The AI prompts/DeepSeek client, PDF/Markdown report code, recorder frame rules, domain rules and existing tests are untouched except for the data-access swap.

---

## 6. Phased implementation plan

**Approved deployment = fresh start:** the compose stack stands up an empty Postgres and an empty recordings volume; the old Lovable data is not migrated. Phases 0–2 below keep the export/import instructions as an **optional** path for carrying old data over, and Phase 1 describes the final self-contained Coolify stack.

### Phase 0 — (optional) Export from the old stack (2–3 h)
1. Record counts: every public table, plus object counts/sizes for `recordings/{media,shots,parts}/`.
2. `pg_dump --format=custom` of the old database if its data is wanted. Keep the dump off-repo.
3. Download the `recordings` bucket to a staging directory, preserving `<sessionId>/…` paths (skip `parts/` if you like; it is transient).
4. Collect IdP values for the app's client: issuer URL, client id/secret (rotate the secret if it was only in the old host).

### Phase 1 — Provision the stack in Coolify (1–2 h)
1. **One Docker Compose resource** from the repo (`Base Directory: /`, `Docker Compose Location: /docker-compose.yml`): it brings up `app` (built from `Dockerfile`, Nitro `node-server`, port 3000, health `/healthz` with fallback `/`), `db` (`postgres:17-alpine`, internal only, no published port, named volume `snag-db`) and the recordings volume `snag-data` at `/data`. Coolify assigns the domain via `SERVICE_FQDN_APP_3000` and generates `SERVICE_PASSWORD_DB`, `SESSION_SECRET` and `APP_ENCRYPTION_KEY` (env table and magic-variable details: `02-coolify.md`).
2. **Env**: set `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `DEEPSEEK_API_KEY`. `DATABASE_URL` is computed by compose (`postgresql://${POSTGRES_USER}:${SERVICE_PASSWORD_DB}@db:5432/${POSTGRES_DB}`), `APP_URL` defaults to Coolify's generated base `SERVICE_URL_APP` (set `APP_URL=https://<domain>` explicitly for a custom domain or if it is blank), `SESSION_SECRET`/`APP_ENCRYPTION_KEY` may stay empty to use Coolify's generated values.
3. **IdP**: add redirect URI `https://<app-domain>/auth/callback` to the existing client.
4. **Smoke**: both containers healthy; Postgres reachable from `app`; `/data` writable by the `node` user.
5. **Backups**: schedule `pg_dump` of the `db` container and a copy of the `snag-data` volume off-host (compose volumes are not covered by Coolify's managed-database backups).

### Phase 2 — (optional) Data import into the fresh Postgres (2–3 h)
1. **Default: nothing to do** — the app creates its own schema at boot on the empty `db` database.
2. If old data is wanted: restore the dump's `public` part into the new database, drop any Supabase-specific defaults/policies it carries, then import rows; map `sessions.user_id` and `tracker_connections.user_id` to the account that should own them (the user id derived from that account's OIDC `sub`). Sealed tracker keys from a different user id must be re-entered.
3. Compare row counts against Phase 0 if importing.
4. Copy recordings into `/data/recordings/` preserving `<sessionId>/{parts,media,shots}/…` paths, `chown` them to the app container user, and verify a file count/size checksum.

### Phase 3 — Code rewrite on a branch (3–5 dev-days)
Suggested order so each step is testable:
1. `auth.server.ts` + auth routes + auth middleware + `getViewer`; replace route guards and sign-out; verify real IdP sign-in, session cookie/expiry, logout, and that a second account is scoped to its own data.
2. `db.server.ts` + `session.functions.ts`; switch sessions list, session view, issue add/edit, merge/separate, delete.
3. `files.server.ts` + `/api/files/*` + `/files` TUS route; switch `upload.ts`, `finalise.ts`, `controller.ts` piece backup, `shot-image.tsx`, PDF screenshot fetch, media download, AI screenshot write.
4. Recorder server fns + `ai.server.ts`/`trackers.server.ts` data swaps; replace `add_session_usage`; settings tracker fns.
5. Delete Supabase integration, generated files, Lovable dead auth; prune env/deps; add `/healthz` (implemented in `src/server.ts`); add/adjust unit tests for path validation, cookie verification, auth middleware and ownership queries.
6. Run `bun run test`, `bunx tsc --noEmit`, and a local end-to-end pass with `DATABASE_URL` + local `RECORDINGS_DIR` (code default `./data/recordings`) + the real IdP (or a dev client). Optional DB/TUS/file-scoping integration tests run against a disposable Postgres: `TEST_DATABASE_URL=postgresql://... bun run test:integration` (runs `src/test/db.integration.test.ts`; skipped when `TEST_DATABASE_URL` is unset).

### Phase 4 — Cutover and verification (½–1 day)
1. Deploy with env from §7. Put the Lovable app read-only/frozen for the window (new writes after the dump would otherwise be lost).
2. Smoke checklist: sign-in round-trip; a second provider account sees only its own (empty) data; sessions list/pagination; add issue with screenshot; record 2+ min → stop → finalise (TUS upload, size check, parts cleaned) → playback/download; PDF and Markdown export; GitHub/Linear connect + send; delete session (row + folder gone); sign-out; refresh in a private window redirects to `/auth`.
3. Rollback: old Lovable stack stays untouched for a week; any writes made after cutover would have to be re-entered if rolling back — hence the freeze.

### Phase 5 — Backups, operations, cleanup (ongoing)
1. **DB backup**: scheduled `pg_dump` of the `db` compose container (e.g. `docker exec <db> pg_dump -U snag -Fc snag`) to offsite; keep 7–30 days; test a restore.
2. **Volume backup**: nightly `restic`/`rclone`/`tar` job of the `snag-data` volume (`/data/recordings`) to offsite storage; test restoring one recording. (The DB dump does not contain recordings.)
3. **Upgrades**: bump the app image when convenient (no platform cadence); Postgres minor upgrades by changing the `postgres:17-alpine` tag; nothing else to patch.
4. **Monitoring**: the app's `/healthz` is a real readiness check — `200 {"ok":true}` only when `DATABASE_URL` is set, Postgres answers `SELECT 1` and the boot schema migration (`ensureSchema()`) has completed; `503 {"ok":false}` (logged as `[healthz] not ready`) when the database is unreachable or the migration fails, and the compose healthcheck marks `app` unhealthy accordingly. It does not check OIDC, DeepSeek or the volume, so also watch `db`'s `pg_isready` healthcheck, the `[db] schema ready` boot log line, disk space on `/data`, and backup failure alerts.
5. **Cleanup already done in the rewrite**: `.lovable/` metadata and plan, `src/lib/lovable-error-reporting.ts`, `src/integrations/lovable/`, the Lovable Vite wrapper and the `LOVABLE_*` rules in `AGENTS.md` were removed or rewritten during detachment (see `08-rewrite-notes.md`); nothing is left to remove here.

### Effort and risks

| Work item | Estimate |
|---|---|
| Auth module + routes + guards + logout | 0.5–1 day |
| Data layer: ~20–24 server fns/repo methods + migration + tests | 2.5–4 days |
| Files: TUS route, `/api/files/*`, fs helpers, recorder/upload/shot/PDF swaps | 1–1.5 days |
| Infra, data import, cutover, backups, verification | 1–1.5 days |
| **Total** | **~4–7 developer-days** (single careful pass; more if unfamiliar with TUS/openid-client) |

| Risk | Mitigation |
|---|---|
| Data loss or mismatch in export/import | Counts + checksums in Phase 0/2; keep Lovable stack intact during verification; freeze writes during cutover. |
| Tracker keys stop decrypting | Imported rows must keep the same user id (OIDC `sub`) and the same `APP_ENCRYPTION_KEY`; otherwise re-enter keys. |
| Session cookie flaws | `HttpOnly; SameSite=Lax` (+ `Secure` on https), HS256 with 32+ byte `SESSION_SECRET` (Coolify generates 64 chars), 30-day exp, every server fn and file route requires a valid session and checks ownership, rotate secret to revoke; CSRF middleware already on server fns; logout is POST-only and rejected cross-site (403) by the same-origin check. |
| Path traversal / IDOR in file routes | `src/lib/storage.server.ts` helpers: strict regex `<uuid>/(parts|media|shots)/[A-Za-z0-9][A-Za-z0-9._-]*`, resolved path must stay under `RECORDINGS_DIR`, `lstat` rejects any existing symlink in the path (session, folder or file), owner check on `sessions`, used by every route/TUS hook. |
| Recording upload interrupted / server restarted mid-upload | TUS resumes from the file-store offset by design; pieces stay in browser IndexedDB too. |
| Single host disk fills | Disk alert; delete old sessions removes their folder; volume size chosen for expected recordings. |
| Volume or DB lost (one host) | Offsite DB dump + offsite volume backup, with a restore drill. |
| TUS in-process under Nitro | `@tus/server` explicitly supports web `Request`/`Response` via `handleWeb` for meta-frameworks; verify with a 1 GB+ test upload through the Coolify proxy before cutover. Fallback: a tiny standalone `@tus/server` + `@tus/file-store` container (still just the one volume). |
| OIDC client details (PKCE, refresh, logout) | `openid-client` is a certified OIDC RP implementation; no refresh needed for a local session cookie; IdP logout optional. |

---

## 7. Handoff for the Coolify / compose agent — reconciled with the approved stack

*(Deploy steps, env table and magic-variable verification live in `02-coolify.md`. Final state approved by the owner: fresh Postgres + app + volumes in one self-contained compose stack, thin OIDC sign-in with **no allowlist**, no Supabase, all configuration through runtime env vars.)*

- **One Coolify resource:** a Git-based **Docker Compose** resource from `docker-compose.yml` (base dir `/`). It provisions:
  - `app` — built from `Dockerfile` (Bun build with `NITRO_PRESET=node-server`, Node 24 runtime, non-root `node`, port 3000, healthcheck `/healthz` falling back to `/`), volume `snag-data:/data` (`RECORDINGS_DIR=/data/recordings`), `depends_on: db (service_healthy)`.
  - `db` — `postgres:17-alpine`, internal only (no published port), volume `snag-db:/var/lib/postgresql/data`, `pg_isready` healthcheck, `POSTGRES_USER`/`POSTGRES_DB` default `snag`.
  - `DATABASE_URL` is computed by compose: `postgresql://${POSTGRES_USER:-snag}:${SERVICE_PASSWORD_DB}@db:5432/${POSTGRES_DB:-snag}`; setting `DATABASE_URL` explicitly (`${DATABASE_URL:-...}`) overrides it, e.g. to use another Postgres.
- **Coolify magic variables:** `SERVICE_FQDN_APP_3000` (domain → port 3000; Coolify also generates the base pair `SERVICE_URL_APP` / `SERVICE_FQDN_APP`), `SERVICE_PASSWORD_DB`, `SERVICE_BASE64_64_SESSIONSECRET`, `SERVICE_BASE64_64_APPENCRYPTIONKEY`. `APP_URL` defaults to `${SERVICE_URL_APP}` (https://host, no port); if Coolify ever leaves it blank, set `APP_URL=https://<domain>` explicitly.
- **App env (final contract):**
  - required: `APP_URL`, `DATABASE_URL` (computed by compose, explicitly overridable), `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `DEEPSEEK_API_KEY`
  - optional: `OIDC_REDIRECT_URI` (empty → `${APP_URL}/auth/callback`), `OIDC_CLIENT_AUTH_METHOD` (`client_secret_post` default, or `client_secret_basic`), `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_FLASH`, `DEEPSEEK_MODEL_PRO`, `RECORDINGS_DIR` (compose sets `/data/recordings`; the code's own default outside compose is `./data/recordings`), `PORT`/`HOST`/`NODE_ENV` (image defaults), `POSTGRES_USER`/`POSTGRES_DB` (compose defaults `snag`)
  - removed / never needed: `SUPABASE_*`, `VITE_SUPABASE_*`, `LOVABLE_*`, `OWNER_EMAIL`, `OWNER_OIDC_SUB`, `OWNER_USER_ID`, anything allowlist-related, and any build-time `VITE_*` variable. No configuration is baked into the image.
- **IdP:** redirect URI `https://<app-domain>/auth/callback` on the existing client. No allowlist env vars.
- **Ingress:** allow ≥ 24 MB request bodies and ~120 s timeouts at any proxy in front (AI checks post up to ~16 MB to `/_serverFn/` and call DeepSeek synchronously; `05-self-hosting-audit.md` SH-10); TUS recording uploads are 6 MB chunks; HTTPS at a root hostname (no subpath).
- **Backups:** `pg_dump` from the `db` container + copy of the `snag-data` volume off-host; keep `APP_ENCRYPTION_KEY` / `SESSION_SECRET` in a secret backup.
- **Fresh start:** no data import or migration job required; recordings are not migrated unless copied into `/data/recordings` later.
- **Do not:** provision object storage, a separate database resource, an auth platform, or expose Postgres publicly.

---

## 8. Sources (checked 2026-12-29)

**Lakebed**
- Agent guide / runtime constraints, no npm or Node built-ins: <https://lakebed.dev/agents.md>
- Docs index ("alpha-stage agent-native CLI and runtime for building small full-stack TypeScript apps called capsules"): <https://docs.lakebed.dev/llms.txt>
- Limits (5 MiB file, 100 MiB stored per developer, 1 MiB state bytes, 16,384 rows, request/mutation quotas, alpha/free-only): <https://docs.lakebed.dev/limits/index.md>
- Auth (guest + Google sign-in only, restricted apps not configurable): <https://docs.lakebed.dev/auth/index.md>
- Storage (no presigned URLs, no multipart/resumable/streaming uploads, 5 MiB / 100 MiB): <https://docs.lakebed.dev/storage/index.md>
- Reference (capsule shape, Preact client, schema field types, deploy/CLI, custom domains limit 0): <https://docs.lakebed.dev/reference/index.md>
- Support contract ("public alpha … not production-ready", free-only, no published backup/recovery guarantee): <https://docs.lakebed.dev/support/index.md>

**Convex**
- Self-hosting overview + FSL Apache 2.0 license: <https://docs.convex.dev/self-hosting>
- Self-hosted README (backend + dashboard containers, SQLite default / Postgres/MySQL / S3 options, free-tier parity, Convex Auth CLI limitation): <https://github.com/get-convex/convex-backend/blob/main/self-hosted/README.md>
- Auth overview (OIDC, authorization in functions, no RLS): <https://docs.convex.dev/auth/overview>
- Custom OIDC provider (`convex/auth.config.ts`, `ConvexProviderWithAuth`): <https://docs.convex.dev/auth/advanced/custom-auth>
- Upload files (single POST upload URL, 2-minute timeout, no resumable upload): <https://docs.convex.dev/file-storage/upload-files>
- Serve files (bearer URLs, no expiry; HTTP actions capped at 100 MiB): <https://docs.convex.dev/file-storage/serve-files>
- Limits (HTTP action response 100 MiB; file storage/egress pricing): <https://docs.convex.dev/production/state/limits>
- Pricing: <https://www.convex.dev/pricing>

**Recommended stack**
- Coolify PostgreSQL resource (internal URL, scheduled custom-format `pg_dump`, backups/restore, keep owners/privileges): <https://coolify.io/docs/databases/postgresql>
- Coolify MinIO removed from catalog; RustFS service temporarily disabled: <https://coolify.io/docs/services/minio>, <https://coolify.io/docs/services/rustfs>
- openid-client (current 6.9.1; certified OIDC RP; discovery, authorization code flow, PKCE, state/nonce): <https://github.com/panva/openid-client>
- Better Auth PostgreSQL adapter + generic OAuth/OIDC plugin + TanStack Start integration (alternative): <https://www.better-auth.com/docs/adapters/postgresql>, <https://www.better-auth.com/docs/plugins/generic-oauth>, <https://www.better-auth.com/docs/integrations/tanstack>, <https://www.better-auth.com/docs/concepts/database>
- tus-node-server `@tus/server` (`handleWeb(Request)` for meta-frameworks, `onIncomingRequest`, `namingFunction`, `maxSize`) and `@tus/file-store` (disk store): <https://github.com/tus/tus-node-server>, <https://github.com/tus/tus-node-server/blob/main/packages/file-store/README.md>
- TanStack Start server helpers (`getCookie`, `setCookie`, `deleteCookie`, `getRequestHeaders`) — installed `@tanstack/start-server-core` 1.168.61 type definitions

**Other alternatives (brief)**
- PocketBase auth (OAuth2, stateless tokens, v0.44.0) and files (default ~5 MB file cap, protected-file token ~2 min, local or S3 storage): <https://pocketbase.io/docs/authentication/>, <https://pocketbase.io/docs/files-handling/>

### Repo evidence index

*(Audit of the pre-rewrite tree. The final implementation lives in `src/lib/migrations.server.ts`, `src/lib/db.server.ts`, `src/lib/auth.server.ts`, `src/lib/auth-middleware.ts`, `src/lib/storage.server.ts`, `src/lib/files.server.ts`, `src/lib/session.functions.ts`, `src/lib/data.server.ts`; `drizzle/`, `supabase/` and `src/integrations/*` are deleted — see `08-rewrite-notes.md`.)*

- Schema/RLS/storage policies (removed): `drizzle/migrations/0000_create_qa_sessions.sql`, `0001_combine_issue_sightings.sql`, `0002_migration.sql`, `0003_create_tracker_connections.sql`
- Supabase plumbing to remove: `src/integrations/supabase/{client.ts,client.server.ts,auth-attacher.ts,auth-middleware.ts,cron-auth.ts,previewAuthStorage.ts,types.ts}`, `src/integrations/lovable/index.ts`, `src/start.ts`
- Auth UI/guards: `src/routes/auth.tsx`, `src/routes/_authenticated/route.tsx`, `src/routes/index.tsx`, `src/routes/__root.tsx`, `src/lib/sign-out.ts`
- Data access: `src/lib/session-queries.ts`, `session-actions.ts`, `ai.functions.ts`, `ai.server.ts`, `trackers.functions.ts`, `trackers.server.ts`, `trackers.ts`, `src/lib/recorder/{controller,finalise,upload}.ts`, `src/routes/_authenticated/{sessions.index.tsx,sessions.$sessionId.tsx,settings.tsx}`, `src/components/shot-image.tsx`, `src/lib/domain.ts` (`BUCKET`)
- Config then: `.env`, `drizzle.config.ts` (removed), `package.json` (`postgres` 4.4.0 and `tus-js-client` remain; Drizzle, Supabase and Lovable packages were removed), `supabase/config.toml` (removed), `vite.config.ts` (now plain Vite + TanStack Start + Nitro)
