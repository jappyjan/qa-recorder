# 05 — Self-hosting audit: what blocks or complicates leaving Lovable

Read-only audit of the repository on 2026-12-29, focused on running the app on the owner's own
infrastructure (Coolify) with self-hosted Supabase and a self-hosted OIDC provider. No application
code was changed for this report.

**Scope notes**

- DeepSeek detachment and the database-engine decision are covered in more detail by the companion
  documents in this folder. `03-deepseek.md` covers the AI detachment (the source was already
  switched to direct DeepSeek API calls during this audit; that work is not re-audited here), and
  the database/DB-choice document covers the storage-engine decision. This report records only what
  the wider app inventory needs from those areas.
- Secret **names** and locations are reported; no secret values, old project refs, URLs, or personal
  email addresses are reproduced below.
- Severity: **Blocker** = cannot boot/use the app self-hosted until fixed; **Required** = a core
  flow or security boundary breaks without it; **Recommended** = hardening, cleanup, or
  maintainability.

## Executive summary

### Top blockers

1. **The production build targets Cloudflare Workers, not a Node server.** `vite.config.ts` uses
   `@lovable.dev/vite-tanstack-config`, whose build defaults to Nitro preset `cloudflare-module`.
   The current build output (`.output/nitro.json`) confirms `preset: "cloudflare-module"`, with
   Wrangler preview/deploy commands. There is no `start` script, no Dockerfile, no Node engine pin,
   and no Coolify health endpoint. Coolify needs an explicit Node/Nitro target and a runnable
   artifact.
2. **The browser (and SSR) bundle is currently built with Lovable Cloud Supabase credentials from
   `.env`.** `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are baked in at Vite build
   time, and the resumable uploader reads them directly. A local build confirmed the old Lovable
   Cloud URL/key are embedded in `.output/public` and `.output/server` chunks. Setting Coolify
   runtime variables alone will not move the browser off Lovable; a rebuild with the self-hosted
   public URL/key is mandatory.
3. **Self-hosted Supabase is not provisioned for the app's core flows.**
   - Sign-in calls `provider: "custom:app-oidc"`; the repo contains no OIDC provider configuration,
     no callback/redirect allow-list, and only the old project ID in `supabase/config.toml`.
   - The database schema, RLS policies, and RPC live in `drizzle/migrations/*.sql` only; there is no
     automatic migration step, and `AGENTS.md` explicitly forbids changing migrations.
   - The private `recordings` storage bucket is assumed to exist, but no migration creates it or
     sets its 2 GB size limit.

### Required changes (beyond the blockers)

- Provision runtime server env, especially a persistent `APP_ENCRYPTION_KEY` (GitHub/Linear keys
  cannot be stored or read without it).
- Configure storage for direct browser uploads: public storage URL, CORS, TUS resumable upload
  endpoint, 2 GB file limit, and a persistent volume or S3 backend. Signed media/screenshot URLs
  depend on the same public storage host.
- Configure the Coolify reverse proxy for AI check bodies (up to roughly 16 MB across two images,
  plus overhead), 8 MB speech clips, long synchronous DeepSeek requests, and HTTPS (required for
  screen capture, microphone, and Web Crypto).
- Plan migration of existing data carefully: if the user's auth UUID changes, stored GitHub/Linear
  keys become undecryptable because their encryption binds the user ID; they must be re-entered.
- Keep the app on its own hostname at the **root path**; `/fonts`, `/pcm-tap.js`, and generated
  session links assume origin-root hosting.
- Rewrite the Lovable policy block in `AGENTS.md` (it currently forbids owning migrations and tells
  agents to keep the Lovable AI gateway/connectors).

### Decisions needed from the user

See [Decisions needed](#decisions-needed-from-the-user) at the end. The main ones: full self-hosted
Supabase stack and its public/internal URLs, OIDC provider client details and access policy, public
app hostname, migrate existing data vs start clean, storage backend (local volume vs S3), reverse
proxy limits, and who owns/backs up `APP_ENCRYPTION_KEY` and the generated DeepSeek key.

---

## 1. Must fix to boot / deploy

### SH-01 — Blocker — Build output is a Cloudflare Worker bundle, with no production server entry for Coolify

**Evidence**

- `vite.config.ts:1-10` imports `defineConfig` from `@lovable.dev/vite-tanstack-config`; the file's
  own header says Nitro is configured with Cloudflare as the default target (line 4).
- `package.json:6-15` has `dev`, `build`, `build:dev`, `preview` only; no `start`/`serve` script,
  no `engines`, no `packageManager`.
- `package.json:83` and `:99` pin `@lovable.dev/vite-tanstack-config` and beta `nitro`.
- `src/server.ts:47-63` is written as a Worker-style `fetch(request, env, ctx)` default export;
  comments refer to Workers and edge compression.
- Build output present during the audit: `.output/nitro.json` says `"preset": "cloudflare-module"`,
  server entry `server/index.mjs`, and `commands.deploy` is `npx wrangler ... deploy`. `.output`
  is ignored and not part of the repo.
- There is no `Dockerfile`, `docker-compose*`, `nixpacks.toml`, `coolify.json`, `.nvmrc`, or
  `.node-version` at the repo root.
- `package.json:2` still uses the template name `tanstack_start_ts`.

**Why it matters self-hosted**

Coolify cannot serve a Cloudflare module Worker as a normal long-running Node app. Without a Node
build target and start command, deployment either fails or produces no listening HTTP server.
Nitro's Node adapter is also needed for normal `PORT`/`HOST` binding, request body handling for
server functions, and health checks.

**Proposed fix / decision**

- Preferred: add an explicit Node target in `vite.config.ts`, e.g. `nitro: { preset: "node-server" }`
  (the Lovable wrapper supports a `nitro: { preset: ... }` option, or replace the wrapper with a
  plain TanStack Start + Nitro Vite config to remove the Lovable package entirely).
- Add a `start` script such as `node .output/server/index.mjs`; Nitro's Node output honours
  `PORT`/`HOST` (or `NITRO_PORT`/`NITRO_HOST`).
- Add a multi-stage Dockerfile for Coolify (Bun for install/build because only `bun.lock` is
  committed, Node 22 runtime), pin Node 22 in `.node-version`/`engines`, expose the chosen port, and
  verify `build` + `start` smoke test. Pin the Supabase client/runtime stack consistently.
- Decision: Dockerfile (recommended) vs Nixpacks in Coolify; internal container port; whether to
  keep the Lovable Vite wrapper with an override or remove it.

### SH-02 — Blocker — Client build is pinned to Lovable Cloud Supabase; Vite env is baked at build time

**Evidence**

- `.env:1-6` (ignored and untracked; present in the working tree) contains Lovable Cloud Supabase
  project/URL/publishable-key variables, including the old `VITE_*` copies. No server secrets are in
  it, but it is enough for a build to bake in Lovable Cloud.
- `src/integrations/supabase/client.ts:50-53` reads `import.meta.env['VITE_SUPABASE_URL']` and
  `import.meta.env['VITE_SUPABASE_PUBLISHABLE_KEY']` first, falling back to `process.env` for SSR.
- `src/lib/recorder/upload.ts:14,20` reads `import.meta.env["VITE_SUPABASE_URL"]` and
  `import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"]` directly for the TUS endpoint and `apikey`
  header.
- Error messages in `client.ts:55-62`, `client.server.ts:37-44`, and `auth-middleware.ts:40-47`
  still say “Connect Supabase in Lovable Cloud.”
- A local build made during the audit contains the old Lovable Cloud values in
  `.output/public/assets/*` and in `.output/server/_ssr/*` (values intentionally not reproduced).

**Why it matters self-hosted**

Even with correct Coolify runtime env, the browser bundle would still call the old Lovable Cloud
backend for auth, database queries, storage uploads, and signed URLs. Because the SSR client also
prefers the baked `VITE_*` value, stale build env can leak into server-side client calls too.

**Proposed fix / decision**

- Rebuild with `VITE_SUPABASE_URL` = **public HTTPS URL of the self-hosted Supabase API** and
  `VITE_SUPABASE_PUBLISHABLE_KEY` = its publishable/anon key. These are build-time inputs, not
  runtime-only secrets.
- Keep the publishable key public; never put `SUPABASE_SERVICE_ROLE_KEY` or `APP_ENCRYPTION_KEY`
  under a `VITE_*` name.
- Remove/replace the working-tree `.env` with a documented `.env.example`; build from CI/Coolify
  build variables. The current `.gitignore:34-37` correctly ignores `.env` and allows
  `.env.example`.
- Verify after build that no `.output` chunk contains the old Lovable host.
- Decision: public Supabase API hostname; whether the app server also gets an internal
  `SUPABASE_URL` (supported, see SH-06/SH-11).

---

## 2. Must fix for core flows (auth / data / AI / files)

### SH-03 — Blocker — Self-hosted OIDC auth provider and redirect configuration are absent from the repo

**Evidence**

- `src/routes/auth.tsx:39-42` calls
  `supabase.auth.signInWithOAuth({ provider: "custom:app-oidc", options: { redirectTo: window.location.origin } })`.
- `AGENTS.md:34` documents that sign-in runs only through the owner's self-hosted OIDC provider and
  that the `lovable` auth module does not carry it.
- `supabase/config.toml:1` contains only the old Lovable project ID; there is no
  `[auth.external.*]` provider block, Site URL, redirect allow-list, or OIDC issuer configuration.
- `src/routes/index.tsx:17-25` treats `error` in the hash or query on `/` as a failed sign-in and
  routes to `/auth`; `src/routes/_authenticated/route.tsx:6-9` gates all app routes with
  `supabase.auth.getUser()`.
- Server functions are protected by `requireSupabaseAuth` (`src/integrations/supabase/auth-middleware.ts:34-110`),
  which verifies the bearer JWT with `supabase.auth.getClaims(token)` using runtime
  `SUPABASE_URL` + `SUPABASE_PUBLISHABLE_KEY`. The client attaches that bearer token via
  `attachSupabaseAuth` (`src/integrations/supabase/auth-attacher.ts:7-15`, registered at
  `src/start.ts:34-37`).

**Why it matters self-hosted**

On self-hosted Supabase/GoTrue, `custom:app-oidc` does not exist until an external OIDC provider
with that identifier is configured. Without:

- the provider’s issuer/discovery URL, client ID/secret, and scopes;
- the callback URL registered at the OIDC provider
  (`https://<supabase-public-host>/auth/v1/callback`);
- Supabase Auth Site URL = the app public origin, and the app origin in the redirect allow-list
  (the app sends `redirectTo: window.location.origin`);
- the OIDC provider releasing a stable subject/email claim consistent with the owner’s policy;

sign-in fails before the app can be used, and every protected server function returns Unauthorized.
`AGENTS.md:35` also states that any account at the provider may use the app, so provider-side access
control is the real admission boundary.

**Proposed fix / decision**

- Document and configure the self-hosted Supabase auth provider for identifier `app-oidc`, with
  secrets injected via Coolify/Supabase env (not committed). Add the callback URL to the OIDC
  client and add the app origin to Supabase redirect URLs.
- Set HTTPS on both the app and Supabase public hosts; test the full login → `/` → `/sessions`,
  logout, and refresh flow.
- Ensure the app server can reach `SUPABASE_URL` over HTTPS and can verify tokens with
  `getClaims`; verify the self-hosted JWT signing keys/JWKS are stable across restarts.
- Decision: OIDC issuer/discovery URL, client ID/secret owner, scopes/claims, and whether all
  provider accounts are allowed or an allow-list is required (the app currently assumes any
  provider account is allowed; sessions are isolated by `user_id` RLS).

### SH-04 — Blocker — Database migrations, RLS, and Supabase-specific schema need an owned, repeatable apply path

**Evidence**

- Schema changes exist only as four SQL files in `drizzle/migrations/`
  (`0000_create_qa_sessions.sql` … `0003_create_tracker_connections.sql`), plus metadata snapshots.
- `drizzle/schema.ts:1` is intentionally blank/auto-generated; `drizzle.config.ts:8` reads
  `LOVABLE_DB_MIGRATION_URL`; there is no migration script in `package.json:6-15`, and no Supabase
  CLI dependency/script.
- `AGENTS.md:18-19` says: “Do not add or edit `supabase/migrations/` or `drizzle/`. Ask Lovable to
  change the schema.”
- The SQL depends directly on Supabase primitives: `auth.users`, `auth.uid()`, `auth.users.email`,
  roles `anon`, `authenticated`, `service_role`, `storage.objects`, `storage.foldername()`, and
  the `auth`/`storage` schemas (`drizzle/migrations/0000_create_qa_sessions.sql:1-18,131-170`,
  `0001_combine_issue_sightings.sql:20-23`, `0002_migration.sql:2-56`,
  `0003_create_tracker_connections.sql:13-17`).
- RLS is the **only** row-level isolation for browser-side queries and writes: `sessions` own-row
  policies and child-table policies via `session_id IN (...)` are in `0002_migration.sql:20-42`;
  storage object policies are in `0002_migration.sql:44-53`; tracker connections are in
  `0003_create_tracker_connections.sql:15-17`. The browser queries/mutations use those policies
  directly (`src/lib/session-queries.ts:20-81`, `src/lib/trackers.ts:20-29`,
  `src/routes/_authenticated/settings.tsx:109-122`, `src/routes/_authenticated/sessions.index.tsx:44`,
  `src/routes/_authenticated/sessions.$sessionId.tsx:176-211,325`, `src/lib/session-actions.ts`).
- `src/integrations/supabase/types.ts:9-512` is generated against this schema; `0000` creates
  `app_owners` and inserts a personal email (`:6`), and `0002:3` hard-codes another email for a
  data backfill. Neither is relevant to a fresh self-hosted install, but both are PII/owner
  assumptions in history.
- The function `add_session_usage` RPC is called by `src/lib/ai.server.ts:30-43`.

**Why it matters self-hosted**

An empty self-hosted database has no tables or policies until these migrations are applied in
order. Applying only some loses RLS or the usage RPC. If the DB engine is not full Supabase, these
migrations do not run at all: `auth.uid()`/`auth.users`, Storage object policies, and the roles are
Postgres/Supabase-specific. Replacing Supabase then means replacing the auth/authorization layer,
not just pointing the app at another Postgres URL. Also, the current repo policy forbids the very
migration changes self-hosting will need.

**Proposed fix / decision**

- Take ownership of migrations: remove/replace the Lovable block in `AGENTS.md`, add a versioned
  migration runner (Supabase CLI migrations or a simple ordered SQL runner) and a CI/deploy step
  that applies migrations before starting the app.
- Fresh install: apply `0000`–`0003` in order to a self-hosted Supabase Postgres (with `auth` and
  `storage` schemas present); verify RLS is enabled on every app table and test cross-user access
  returns no rows. Do not insert or rely on `app_owners`; consider a follow-up cleanup migration
  rather than editing already-applied files.
- Keep `auth.users`/`auth.uid()` and Storage if staying on self-hosted Supabase; if moving to plain
  Postgres + another auth/object store, budget for rewriting all RLS authorization and storage
  access (companion DB-choice document).
- Decision: full self-hosted Supabase vs alternative DB/auth/storage; if full Supabase, who applies
  migrations and whether the old Lovable Cloud DB is restored or rebuilt.

### SH-05 — Blocker — Private `recordings` storage bucket is assumed but never created or sized

**Evidence**

- `src/lib/domain.ts:16` defines `BUCKET = "recordings"`; every upload, download, signed URL, and
  delete uses it (`src/lib/recorder/upload.ts:24,48,58,68`, `src/lib/recorder/finalise.ts:46,86,89`,
  `src/lib/recorder/controller.ts:433`, `src/lib/ai.server.ts:389-391`,
  `src/components/shot-image.tsx:8-11`, `src/routes/_authenticated/sessions.$sessionId.tsx:176-179,512,535-539`).
- Migrations only create `storage.objects` RLS **policies** for `bucket_id = 'recordings'`
  (`0002_migration.sql:44-53`); there is no `INSERT INTO storage.buckets`, no bucket privacy flag,
  and no allowed-MIME/size configuration anywhere.
- `.lovable/plan/qa-recorder-with-live-ai-2026-12-29.md:82-84` says recordings up to ~1.1 GB/hour
  and that the storage file limit “is set to 2 GB”; that limit was a Lovable Cloud setting, not
  repo infrastructure.
- All reads use private signed URLs or authenticated downloads; no public URL is used
  (`src/components/shot-image.tsx:8-11`, `sessions.$sessionId.tsx:535-539`).

**Why it matters self-hosted**

On a fresh self-hosted Supabase, uploads fail with “bucket not found,” and even if created via the
dashboard, a default small file limit breaks long recordings (the app backs up 5-second parts and
then uploads the finished WebM). A public bucket would expose private QA recordings and screenshots.

**Proposed fix / decision**

- Add an owned migration (new file, not an edit to historical migrations) that upserts the bucket:
  `id = 'recordings'`, `public = false`, `file_size_limit` at least 2 GiB (2,147,483,648), and an
  explicit MIME allow-list if desired. Also set the Storage service global file size limit
  (`STORAGE_FILE_SIZE_LIMIT` or equivalent self-hosted Supabase setting) high enough.
- Keep the existing object policies; verify a second auth user cannot read another user's
  session-folder objects.
- Decision: storage backend — Coolify persistent volume on local disk (simple, single node, must
  back up) vs S3-compatible bucket (better for redeploys/backups). Confirm 2 GB limit is acceptable.

### SH-06 — Required — Resumable uploads and signed URLs need specific self-hosted Storage/proxy plumbing

**Evidence**

- `src/lib/recorder/upload.ts:13-33` uses `tus-js-client` against
  `${VITE_SUPABASE_URL}/storage/v1/upload/resumable` with `apikey`, `x-upsert`, `Authorization`
  refreshed per request, 6 MiB chunks, and metadata `bucketName`/`objectName`.
- `src/lib/recorder/upload.ts:48-50` calls `supabase.storage.from(BUCKET).info(path)` to verify
  stored size after upload; dependency version is `@supabase/supabase-js` `^2`
  (`package.json:51`, resolved in `bun.lock` to 2.121.x).
- During recording, every 5-second video piece is also uploaded as a direct object backup
  (`src/lib/recorder/controller.ts:431-435`); on crash recovery, finalisation downloads those
  parts and re-uploads the finished seekable file (`src/lib/recorder/finalise.ts:43-50,81-102`).
- Media/screenshots are served via `createSignedUrl` (`src/components/shot-image.tsx:8-11`,
  `src/routes/_authenticated/sessions.$sessionId.tsx:111-116,535-539`).
- Storage is accessed directly from the browser, not through the app server (except AI screenshot
  storage, which uses the server-side user-scoped client in `src/lib/ai.server.ts:386-395`).

**Why it matters self-hosted**

- The TUS endpoint must be enabled and reachable at the **public** Supabase URL; the browser cannot
  reach an internal container hostname.
- Storage must accept large uploads and long-running resumable chunks; reverse proxies in front of
  Storage need appropriate body-size/timeouts and CORS for `apikey`, `Authorization`, `x-upsert`, and
  TUS headers.
- `.info(path)` and resumable upload depend on a current self-hosted Supabase Storage image; pin
  and verify compatible versions rather than an arbitrary old stack.
- Signed URLs are generated by the browser client against the public URL; if the public/internal
  URL split is misconfigured, playback/download links break. Persist Supabase JWT/signing secrets so
  existing sessions and signed URLs remain valid across restarts.
- There is no public bucket fallback; do not “fix” upload failures by making the bucket public.

**Proposed fix / decision**

- Configure TUS/resumable uploads in self-hosted Storage, the 2 GB limit, public Storage URL, CORS,
  and a persistent volume/S3 backend; test a multi-minute recording and crash-recovery resume.
- Confirm reverse-proxy limits on the Storage ingress separately from the app ingress.
- Decision: public Storage hostname and whether it shares a domain with Supabase Auth/REST (single
  `SUPABASE_URL` is simplest; `VITE_SUPABASE_URL` must point at it).

### SH-07 — Required — Runtime secrets are incomplete; `APP_ENCRYPTION_KEY` is mandatory and must persist

**Evidence**

- `src/lib/secret-box.server.ts:6-18` reads `process.env["APP_ENCRYPTION_KEY"]` at call time and
  derives an AES-256-GCM key via SHA-256; it throws `APP_ENCRYPTION_KEY is not set` if missing.
- `src/lib/trackers.functions.ts:33-46` seals the GitHub/Linear key with `seal(key, keyPurpose(userId,target))`
  before upserting `tracker_connections`; `src/lib/trackers.server.ts:27-48` unseals it on use.
- `src/integrations/supabase/client.server.ts:33-35,82-88` describes optional server clients:
  `supabasePublic` uses `SUPABASE_PUBLISHABLE_KEY`; `supabaseAdmin` uses
  `SUPABASE_SERVICE_ROLE_KEY`. Neither is imported anywhere in `src` today, so the service-role key
  is not currently required.
- `src/lib/ai.functions.ts` server functions run with the **user-scoped** `context.supabase`, not
  service role; RLS remains in force. `addUsage` calls the `add_session_usage` RPC.
- `src/integrations/supabase/cron-auth.ts:5-6` reads `LOVABLE_CRON_SECRET` and
  `LOVABLE_CRON_SECRET_PREVIOUS`, but `authenticateCronRequest` is never imported or mounted; there
  are no cron routes in the app.
- `drizzle.config.ts:8` reads `LOVABLE_DB_MIGRATION_URL` only for Drizzle tooling; no app code uses it.
- Current working-tree `.env` has only Supabase project/URL/publishable key variables — no
  `APP_ENCRYPTION_KEY`, no DeepSeek key, no service-role key.

**Why it matters self-hosted**

Missing `APP_ENCRYPTION_KEY` lets the app boot and record, but “Connect GitHub/Linear” fails at save
time with a generic “could not be saved” error; existing encrypted connections also fail to
decrypt. The key is not managed by Lovable anymore, so losing/changing it permanently breaks stored
tracker credentials. Using the service-role key anywhere would bypass RLS and must remain a
server-only secret.

**Proposed fix / decision**

- Generate a high-entropy `APP_ENCRYPTION_KEY`, store it as a Coolify runtime secret, and back it up
  outside the host. Keep it identical across app instances. Changing it requires disconnecting and
  re-entering GitHub/Linear keys.
- Provide runtime `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`; add `SUPABASE_SERVICE_ROLE_KEY`
  only if a future server feature actually imports `supabaseAdmin`, and never expose it to Vite.
- Remove dead `cron-auth.ts` and `LOVABLE_CRON_SECRET*` usage, and rename the migration env in
  `drizzle.config.ts` if Drizzle tooling is retained.
- Decision: owner/custodian of `APP_ENCRYPTION_KEY` and backup; confirm no service-role use is
  intended for now. DeepSeek key ownership is in `03-deepseek.md`.

#### Environment variable inventory

| Variable                                                                  | Phase / side                         | Where used                                                                | Self-host status                                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `VITE_SUPABASE_URL`                                                       | Build-time, browser (+ SSR fallback) | `src/integrations/supabase/client.ts:52`, `src/lib/recorder/upload.ts:14` | **Must rebuild** with public HTTPS self-hosted Supabase URL; baked into client                             |
| `VITE_SUPABASE_PUBLISHABLE_KEY`                                           | Build-time, browser (+ SSR fallback) | `src/integrations/supabase/client.ts:53`, `src/lib/recorder/upload.ts:20` | **Must rebuild** with public publishable/anon key; public by design                                        |
| `SUPABASE_URL`                                                            | Runtime, server                      | `auth-middleware.ts:37`, `client.server.ts:34`, `client.ts:13,52`         | **Required**; server-reachable Supabase URL (may differ from public URL if keys match)                     |
| `SUPABASE_PUBLISHABLE_KEY`                                                | Runtime, server                      | `auth-middleware.ts:38`, `client.server.ts:82`, `client.ts:14,53`         | **Required**; same publishable/anon key as the build’s VITE value for server URL rewrite                   |
| `SUPABASE_SERVICE_ROLE_KEY`                                               | Runtime, server                      | `client.server.ts:88` (`supabaseAdmin`, unused)                           | Optional today; secret-only if ever used; never `VITE_*`                                                   |
| `APP_ENCRYPTION_KEY`                                                      | Runtime, server                      | `src/lib/secret-box.server.ts:7`                                          | **Required** for tracker save/read; persistent and backed up                                               |
| `DEEPSEEK_API_KEY` (and optional `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_*`) | Runtime, server                      | `src/lib/deepseek.server.ts` (detached; see `03-deepseek.md`)             | Required for AI features; server-only; legacy `UDC_DEEPSEEK_API_KEY` fallback can be removed after cutover |
| `LOVABLE_DB_MIGRATION_URL`                                                | Migration CLI only                   | `drizzle.config.ts:8`                                                     | Replace with self-hosted DB connection variable if Drizzle is kept                                         |
| `SUPABASE_PROJECT_ID`, `VITE_SUPABASE_PROJECT_ID`                         | —                                    | `.env` only; no references in `src`                                       | Unused by app; drop from runtime config                                                                    |
| `LOVABLE_CRON_SECRET`, `LOVABLE_CRON_SECRET_PREVIOUS`                     | Runtime, server (dead code)          | `src/integrations/supabase/cron-auth.ts:5-6`                              | Unused; remove with dead file                                                                              |

No server-only secret names appear in browser bundles by design; keep it that way (do not prefix
server secrets with `VITE_`). Server env is read via `process.env` inside request/handler paths, so
a Node runtime needs these set at **runtime**, not only at image build time.

### SH-08 — Required — Migrating existing data can invalidate tracker credentials and requires user-ID mapping

**Evidence**

- `sessions.user_id` is `NOT NULL` and there are no auth-user bootstrap records in migrations;
  ownership is by `auth.uid()` (`drizzle/migrations/0002_migration.sql:2-5,20-42`).
- `tracker_connections` keys are encrypted with AES-GCM additional data
  `tracker:<userId>:<target>` (`src/lib/secret-box.server.ts:13-18`,
  `src/lib/trackers.server.ts:27,44`); ciphertext is `v1.<iv>.<ciphertext>`.
- `0002_migration.sql:3` backfills sessions by a hard-coded old email; that user does not exist on
  a fresh self-hosted auth instance.
- Storage object paths are keyed by session ID, not user ID (`{sessionId}/media/...`,
  `{sessionId}/shots/...`, `{sessionId}/parts/...`; see `src/lib/recorder/finalise.ts:85`,
  `src/ai.server.ts:388`, `src/lib/recorder/controller.ts:431`).

**Why it matters self-hosted**

If existing sessions are migrated from Lovable Cloud to a fresh self-hosted auth instance, the new
`auth.users` row will normally have a different UUID. Sessions then need `user_id` remapped, and any
stored GitHub/Linear connection ciphertext fails to decrypt (both because of the changed user ID in
the AAD and if `APP_ENCRYPTION_KEY` changes). By contrast, recording objects stay valid if session
IDs are preserved.

**Proposed fix / decision**

- Decide: migrate existing Lovable Cloud data (sessions, media, issues, transcripts, tracker rows)
  or start with a clean self-hosted database. If migrating, preserve session UUIDs and owned
  storage paths; map old `user_id` values to the new OIDC user UUID(s).
- If user UUIDs (or `APP_ENCRYPTION_KEY`) cannot be preserved exactly, plan for the owner to
  reconnect GitHub and Linear once after cutover; `tracker_connections.encrypted_key` cannot be
  salvaged.
- Test cross-account RLS after migration. Use a maintenance window or freeze writes during the DB
  dump/restore to avoid split-brain sessions.

### SH-09 — Required (tracked in `03-deepseek.md`) — DeepSeek/AI detachment and residual runtime setup

The Lovable connector gateway call in `src/lib/deepseek.server.ts` has been replaced during this
audit with direct DeepSeek API calls; see `docs/self-hosting/03-deepseek.md` for the full before/after
and environment contract. From the wider self-hosting inventory, the residual items are:

- Set `DEEPSEEK_API_KEY` (server-only) in Coolify runtime secrets; verify the legacy
  `UDC_DEEPSEEK_API_KEY` fallback is removed after cutover.
- All AI work is triggered synchronously by authenticated server functions
  (`src/lib/ai.functions.ts`), with client-side retry queues in browser IndexedDB
  (`src/lib/recorder/ai-pipeline.ts`, `local-store.ts:44-56`); there is no server-side job queue and
  no cron dependency. This affects reverse-proxy timeouts/body limits (SH-10) rather than a new
  worker service.
- No Lovable edge functions, AI SDK, or gateway calls remain elsewhere.

---

## 3. Operational hardening

### SH-10 — Required — Reverse proxy body size and timeout limits for AI server functions

**Evidence**

- `checkMoment` accepts up to two images, each `< 8,000,000` bytes (`src/lib/ai.functions.ts:14,70-97`),
  posted as multipart `FormData` from the browser (`src/lib/recorder/ai-pipeline.ts:18-27`).
- `transcribeSpeech` accepts audio up to `8 * 1024 * 1024` bytes (`src/lib/ai.functions.ts:36-47`).
- Handlers call DeepSeek synchronously inside one server-function request; `askForJson` retries busy
  responses (800 ms + 2.5 s) and `askChecked` may retry an invalid answer once
  (`src/lib/deepseek.server.ts`, `src/lib/ai.server.ts:46-67`). `summarise` is one longer request.
- Server function RPC path is `/_serverFn/` (seen in built output) — same origin as the app.

**Why it matters self-hosted**

A default reverse proxy body limit (often 1 MB) rejects screenshot checks with 413; short proxy
read timeouts cut off long DeepSeek calls and surface as AI failures. A 16 MB image payload plus
multipart overhead needs headroom above 16 MB (use ≥ 24 MB at app ingress). Large recordings do not
pass through the app server (direct-to-Storage), so the app proxy does not need gigabyte limits.

**Proposed fix / decision**

- Configure Coolify/Traefik (or chosen proxy) for the app ingress: request body limit at least
  24 MB, read/send timeout at least ~120 s (or disable buffering/timeouts for the RPC path), and
  correct client IP/forwarded headers. Confirm the proxy does not buffer streaming/multipart bodies
  unexpectedly.
- Set separate, larger limits/timeouts on the Supabase Storage ingress for TUS and direct uploads.
- Smoke-test one picture check, one speech check, a summary, and a long (20+ minute) recording.
- Decision: proxy limits/timeouts accepted; whether direct-to-Storage is allowed on the network.

### SH-11 — Required — TLS, CORS, public/internal Supabase URLs, root-path hosting, and trusted public origin

**Evidence**

- Capture requires `navigator.mediaDevices.getDisplayMedia` / `getUserMedia`
  (`src/lib/recorder/controller.ts:66-70,123-138,164-179`) and `AudioWorklet`
  (`controller.ts:479-490`, `/pcm-tap.js`); both need a secure context (HTTPS, `localhost` excepted).
- `crypto.subtle` in `secret-box.server.ts:9-10` also requires a secure context where browser APIs
  are involved; OIDC redirects and session storage should run on HTTPS.
- The Supabase client supports a public browser URL and a separate server URL: on the server it
  rewrites requests from the public URL to runtime `SUPABASE_URL` when
  `SUPABASE_PUBLISHABLE_KEY` equals the client key (`src/integrations/supabase/client.ts:10-45`).
- The TUS uploader and signed URL generation use the browser-baked `VITE_SUPABASE_URL` directly
  (`upload.ts:14`, `shot-image.tsx:9`).
- App assets and links assume origin-root hosting: `/fonts/...` (`src/lib/report/pdf.ts:40`),
  `/pcm-tap.js` (`controller.ts:483`), `/favicon.svg` (`__root.tsx:112`), and generated tracker /
  Markdown links `${origin}/sessions/<id>?t=...` (`src/lib/report/issue-text.ts:3-5,83-101`).
- Tracker links use `window.location.origin` supplied by the browser
  (`src/components/review/send-dialog.tsx:60-67`; `sessions.$sessionId.tsx:529`).

**Why it matters self-hosted**

- HTTP on a LAN IP breaks recording and authentication; use HTTPS with a trusted certificate on the
  app host and OIDC/Supabase hosts.
- The browser must reach the **public** Supabase URL; an internal Docker/Coolify hostname in
  `VITE_SUPABASE_URL` will fail in the browser. Conversely, SSR/server functions need to reach
  `SUPABASE_URL`; keeping both values available is supported, but `SUPABASE_PUBLISHABLE_KEY` must
  match the baked `VITE_SUPABASE_PUBLISHABLE_KEY` or the server rewrite silently does nothing.
- Supabase's public ingress must allow CORS from the app origin for Auth, REST, Storage, and TUS
  preflights (headers such as `apikey`, `Authorization`, `x-upsert`, `Upload-Offset`,
  `Upload-Length`, `Tus-Resumable`). Misconfigured CORS appears as opaque browser failures.
- Serving under a subpath (e.g. `https://host/qa`) breaks `/fonts`, `/pcm-tap.js`, and generated
  links. Use a dedicated hostname or root path.
- If a proxy rewrites `Host`/`X-Forwarded-*` incorrectly, links in GitHub/Linear issues and
  Markdown exports point at the wrong origin.

**Proposed fix / decision**

- Deploy at a dedicated HTTPS hostname root with correct forwarded host/proto; keep the app origin
  and Supabase public origin on HTTPS.
- Document and test public vs internal Supabase URLs and CORS. Verify the 2-key equality condition
  for the server rewrite.
- Decision: app hostname, Supabase public hostname (and whether an internal server URL is used),
  certificate/DNS ownership in Coolify.

### SH-12 — Recommended — Health endpoint, direct-URL routing, and compression behavior

**Evidence**

- No `/healthz`/readiness route exists; app routes are only `/`, `/auth`, `/sessions`, `/record`,
  `/settings` (`src/routeTree.gen.ts:33-41`; `src/routes/`).
- Most routes set `ssr: false` (`index.tsx:7`, `auth.tsx:9`, `_authenticated/route.tsx:5`), but the
  app is a TanStack Start **server** app with Nitro output, not a static SPA; direct loads such as
  `/sessions/<uuid>` rely on the Node server handling the request. Built output includes a server
  entry and SSR chunks.
- `src/server.ts:47-49`, `vite.config.ts:3-8`, and `src/start.ts:21-26` mention edge compression and
  CSRF middleware; no app-level compression or custom health handler exists.

**Why it matters self-hosted**

- Coolify needs a reliable health check. Hitting `/` can trigger client redirect logic and may be
  affected by auth/network state; a tiny unauthenticated `/healthz` (200, no Supabase/DeepSeek
  dependency) is cleaner and does not mask a running-but-disconnected container.
- Direct URL reloads must work through the Node server; if a static host is ever placed in front,
  a fallback to `index.html` is required, but the intended deployment is Node SSR.
- If compression is added at the app server and also at the proxy, responses can be double-encoded
  and garble. The app deliberately does not compress; enable compression at one layer only (or
  leave uncompressed) and verify.
- CSRF middleware (`src/start.ts:24-26`) must see same-origin POSTs; preserve `Origin`/`Host` at the
  proxy.

**Proposed fix / decision**

- Add a minimal unauthenticated health route (or at minimum configure Coolify health check against
  `/auth` and verify it returns 200 without external calls). Add a startup smoke test for
  `/`, `/auth`, `/sessions`, `/settings`, `/sessions/<uuid>` direct loads, and `/_serverFn/` CSRF
  rejection.
- Enable gzip/brotli at Coolify/Traefik (or leave off) and confirm no double `Content-Encoding`.
- Decision: internal listening port and health-check path.

### SH-13 — Recommended — Security headers, CSP, and framing

**Evidence**

- No security headers or CSP are set in app code (`src/server.ts`, `src/start.ts`,
  `vite.config.ts`; no `_headers` in repo except generated build output under `.output/public`).
- Auth and recording already refuse embedded frames client-side by showing “Open in a new tab”
  (`src/routes/auth.tsx:30,69-79`; `src/routes/_authenticated/record.tsx:154-176`), which is UX,
  not a header boundary.
- `src/lib/error-page.ts:9-26` embeds inline `<style>` and an inline `onclick="location.reload()"`.
- External resources: Google Fonts stylesheet/preconnect in `src/routes/__root.tsx:106-111`;
  Supabase public origin for API/Storage; `data:audio/wav;base64,...` playback in
  `src/lib/recorder/controller.ts:552`; blob downloads from PDF/Markdown export.

**Why it matters self-hosted**

A private QA tool should send HSTS, `X-Content-Type-Options: nosniff`, a referrer policy, and a CSP
restricting scripts/frames/connections. A strict proxy-level CSP can break the inline error page
styles/`onclick` or block Supabase/Storage/font requests if not scoped.

**Proposed fix / decision**

- At the reverse proxy add HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and
  `Content-Security-Policy` (and/or `frame-ancestors 'none'`) after testing. Allow:
  `connect-src 'self' <public-supabase-url>`; `img-src 'self' data: blob: <public-supabase-url>`;
  `media-src 'self' blob: data: <public-supabase-url>`; self-hosted fonts (or Google Fonts if kept).
  Remove/replace the inline `onclick` in `error-page.ts` or add a nonce/hash if CSP blocks it.
- Decision: whether embedding is ever needed (recommended: deny framing).

### SH-14 — Required — Persistence and backups for DB, object storage, and secrets

**Evidence**

- Recordings and screenshots live in Supabase Storage (`src/lib/domain.ts:16`; upload/download sites
  above); metadata and encrypted tracker keys live in Postgres (`drizzle/migrations/0003...:1-17`).
- Tracker ciphertext is decryptable only with `APP_ENCRYPTION_KEY` and the owning user ID
  (`secret-box.server.ts:6-18`, `trackers.server.ts:27,44`).
- Supabase auth sessions and signed URLs depend on stable Supabase signing/JWT secrets and service
  keys; rotating them invalidates sessions/signed URLs and may break server verification.
- No backup scripts or volume configuration exist in the repo.

**Why it matters self-hosted**

A Coolify redeploy that recreates a container without a persistent volume loses locally stored
recordings/screenshots; losing `APP_ENCRYPTION_KEY` loses tracker keys permanently; restoring only
the DB without object storage produces metadata pointing at missing media; changing Supabase JWT
secrets logs users out and invalidates signed links.

**Proposed fix / decision**

- Use a named persistent volume or S3 backend for Storage, back up Postgres + object storage on a
  schedule, and back up Coolify secrets separately (especially `APP_ENCRYPTION_KEY` and Supabase
  JWT/anon/service secrets). Document a restore procedure and test it once.
- Decision: local volume vs S3 and backup retention; who owns backups.

### SH-15 — Recommended — Privacy/crawler hygiene: `robots.txt` allows indexing and Google Fonts loads remotely

**Evidence**

- `public/robots.txt:1-14` allows Googlebot, Bingbot, Twitterbot, Facebook and all user agents.
  Root metadata sets `robots: noindex` (`src/routes/__root.tsx:99`), but `robots.txt` invites
  crawling of routes/assets and contradicts the private-tool intent.
- `src/routes/__root.tsx` previously preconnected to and loaded Google Fonts from external hosts;
  that was removed in Phase 3 and both font families are now self-hosted under `public/fonts/`.
  No analytics or other third-party trackers were found in source.
- `src/lib/report/pdf.ts:39-42` loads PDF fonts locally from `/fonts/...`; those are self-hosted.

**Why it matters self-hosted**

Private QA sessions and hostnames can be discovered/indexed if exposed without auth; the app is
already `noindex` in HTML but `robots.txt` still says “allow”. Google Fonts makes every page view
contact a third party, which may matter for a private QA tool handling internal product screens.

**Proposed fix / decision**

- Change `public/robots.txt` to `User-agent: *` / `Disallow: /` (unless public marketing exposure
  is wanted). Keep `noindex` meta.
- Self-host the two display fonts or ask whether Google Fonts is acceptable; if self-hosted, remove
  the Google preconnects/stylesheet from `__root.tsx`. **Done in Phase 3:** both font families are
  now self-hosted under `public/fonts/` and declared with `@font-face` in `src/styles.css`; the
  Google Fonts preconnects/stylesheet are gone.

### SH-16 — Recommended — Toolchain, scripts, and tests

**Evidence**

- Only `bun.lock` is committed; `README.md:15-22` tells contributors to use Node.js and `npm i` /
  `npm run dev`. There is no `packageManager` field, no `engines`, no CI config.
- `package.json` scripts: `test` is `vitest run` (`src/test/`), `lint` is `eslint .`, `build` is
  `vite build`. No migration/start/healthcheck scripts.
- Tests are portable and do not call Supabase/DeepSeek network: `src/test/rules.test.ts` tests pure
  rules; `src/test/app-routing.test.tsx` matches routes without loaders; `src/test/trackers.test.ts`
  stubs `APP_ENCRYPTION_KEY` with `vi.stubEnv` and stubs `fetch`; AI detachment added
  `src/test/deepseek.test.ts` (outside this audit’s scope). No test requires Lovable env.
- Lint config ignores build output and is standard ESLint/Prettier; build currently depends on the
  Lovable Vite wrapper (SH-01).
- `bunfig.toml:7` excludes seven Lovable packages from the 24h minimum-release-age guard; most are
  not dependencies, and `@lovable.dev/vite-tanstack-config` is pinned to a version.

**Why it matters self-hosted**

Coolify builds will be non-reproducible if they choose npm without a lockfile, or if Node version
is unpinned. A simple CI pipeline and a `start`/migration/healthcheck script set make the self-hosted
deployment repeatable. Tests themselves are not blocked by self-hosting.

**Proposed fix / decision**

- Pick Bun (consistent with `bun.lock`) for install/build in Dockerfile/CI, or generate and commit a
  `package-lock.json` if using npm. Pin Node 22 LTS (supabase-js warns Node ≤20 is deprecated;
  `@types/node` is 22.x; Vite 8 needs a modern Node). Update README to match the chosen toolchain.
- Add `start`, `db:migrate` (or document Supabase CLI), and healthcheck commands; add CI running
  `test`, `lint`, `build` on the self-hosted Node target.
- Decision: Bun vs npm in Coolify; whether to add CI now.

---

## 4. Cosmetic / docs

### SH-17 — Required — `AGENTS.md` still enforces Lovable ownership and contradicts self-hosting

**Evidence**

- `AGENTS.md:1-30` is the Lovable block: says the project is connected to Lovable, do not rewrite
  published git history, database changes must be made through Lovable, AI model calls must stay on
  Lovable’s gateway, connectors go through Lovable, and secrets are managed by Lovable.
- The same file’s own rules at `AGENTS.md:18-19` (“Do not add or edit `supabase/migrations/` or
  `drizzle/`”) directly block the required migration/bucket changes in SH-04/SH-05; `:22-23` tells
  agents to keep `LOVABLE_API_KEY` gateway usage; `:34-36` already documents the owner’s actual
  non-Lovable decisions (OIDC sign-in, per-user RLS, direct GitHub/Linear with
  `APP_ENCRYPTION_KEY`).

**Why it matters self-hosted**

This file is loaded as repository instructions by agents and contributors. Leaving it in place
creates an explicit policy conflict with self-hosting work and could cause future changes to be
blocked or routed back through Lovable.

**Proposed fix**

- Rewrite `AGENTS.md`: remove the Lovable block, state the self-hosted deployment contract (where
  env lives, migrations are owned in-repo, DeepSeek is direct, no Lovable gateway/connectors), and
  keep the three valid technical decisions at lines 34-36.

### SH-18 — Recommended — README, `.lovable/` metadata and plan are stale

**Evidence**

- `README.md:1-11` is Lovable onboarding (“Open your project in the Lovable editor”, sync to
  GitHub); `:15-22` uses npm while the repo uses Bun; it has no self-hosting/env/migrations/OIDC
  instructions.
- `.lovable/project.json` is Lovable template metadata (`tanstack_start_ts_current` revision).
- `.lovable/plan/qa-recorder-with-live-ai-2026-12-29.md` is a stale plan:
  - `:71` says “Lovable Cloud for database, private file storage and sign-in”;
  - `:84` states the 2 GB storage limit as an existing setting;
  - `:96` says DeepSeek key is “stored through a custom connection or secret” (the code now uses
    direct API env via `03-deepseek.md`);
  - `:106` describes owner-only access (the app now allows any OIDC-provider account and isolates
    per `user_id`, per `AGENTS.md:35` and migration `0002`).
- `src/integrations/supabase` error strings still tell operators to “Connect Supabase in Lovable
  Cloud” (`client.ts:60`, `client.server.ts:42`, `auth-middleware.ts:45`).
- Stale comments: `src/routes/index.tsx:4-5` (“serve-time hosting can inject… og:image”),
  `src/start.ts:30-33` (“Enabling Lovable Cloud adds…”), `src/server.ts:47-49` (“Hosting compresses
  every response at the edge”), `vite.config.ts:1-8`.

**Why it matters self-hosted**

Operators will look at README and the plan for deployment/auth/storage guidance and get wrong or
outdated information. Stale plan statements also misstate the security model (owner-only vs
per-user isolation).

**Proposed fix**

- Replace README with self-host quickstart: required env (names only, point to `.env.example`),
  build/start commands, migration apply step, OIDC config, storage bucket/limits, healthcheck, and
  link to `docs/self-hosting/`.
- Remove or archive `.lovable/` metadata/plan (or move the plan to docs as historical only) and add
  an `.env.example` with empty placeholders and comments.
- Update user-facing error messages and stale comments to say “Supabase configuration missing” and
  describe self-hosted hosting.

### SH-19 — Recommended — Unused/dead Lovable auth, telemetry, preview-storage, and cron code

**Evidence**

- `package.json:23` includes `@lovable.dev/cloud-auth-js`; `src/integrations/lovable/index.ts:1-38`
  wraps it and calls `supabase.auth.setSession`, but nothing imports `integrations/lovable`
  (verified by grep; `AGENTS.md:34` confirms the `lovable` auth module does not carry the OIDC
  provider). The dependency and file are dead weight.
- `src/integrations/supabase/previewAuthStorage.ts` is imported by `client.ts:4,70` as
  `auth.storage`. On the self-hosted hostname it falls through to `localStorage`
  (`previewAuthStorage.ts:53-70`), but the bundle still carries Lovable preview host detection,
  `postMessage` session brokering, and editor origins (`:56,72-108`). Under the production build,
  this code and strings are shipped to the browser.
- `src/lib/lovable-error-reporting.ts` only calls optional `window.__lovableEvents` /
  `window.__lovableReportRuntimeError` hooks present in the Lovable editor preview (`:27-50`);
  `src/routes/__root.tsx:17,45` calls it. Outside the editor these are no-ops; no third-party
  analytics endpoint is called.
- `src/integrations/supabase/cron-auth.ts:1-35` is auto-generated and unused; it reads
  `LOVABLE_CRON_SECRET*` and imports `node:crypto`, but no route calls it.
- `src/integrations/supabase/client.server.ts:33-88` exports unused `supabasePublic`/`supabaseAdmin`;
  `src/start.ts:35` does use `attachSupabaseAuth` (keep that).
- `bunfig.toml:7` excludes Lovable packages that are not installed (AI gateway, email, webhooks,
  workflows, etc.) from the release-age guard.

**Why it matters self-hosted**

Dead preview/editor code adds unnecessary attack surface and confusing auth behavior in the client
bundle, keeps an unused package in the lockfile, and leaves misleading env references (`cron-auth`)
that operators may think are required. None of these are runtime blockers on a non-Lovable host,
but they should be removed as part of detachment.

**Proposed fix**

- Delete `src/integrations/lovable/index.ts` and remove `@lovable.dev/cloud-auth-js` from
  `package.json`/lockfile.
- Simplify `client.ts` auth storage to `localStorage` (via a small safe wrapper) and delete
  `previewAuthStorage.ts`; remove `lovable-error-reporting.ts` and its call from `__root.tsx`
  (use `console.error` only, or add a host-appropriate error reporter later).
- Delete `cron-auth.ts`; remove or keep `client.server.ts` only if used (if kept, leave
  `supabaseAdmin` lazy and document `SUPABASE_SERVICE_ROLE_KEY` as optional).
- Clean `bunfig.toml` exclusions once `@lovable.dev/vite-tanstack-config` is removed.
- Decision: no replacement telemetry/error reporting is required unless the owner wants an
  external service; container logs currently capture `console.error`.

---

## 5. Checked and not blocking (inventory notes)

These were checked because they commonly complicate self-hosting; none require app changes beyond
the notes above.

- **No Supabase Edge Functions** in source: no `supabase/functions/`, no `functions.invoke`, no
  `/functions/v1` calls. Server logic is TanStack Start server functions on the app's own Node
  server.
- **No Supabase Realtime subscriptions/channels** in source (only the transitive
  `@supabase/realtime-js` dependency; no `channel(`/`subscribe(` calls). No websocket requirement on
  the reverse proxy.
- **No email sending, inbound webhooks, or scheduled jobs** in app code. `cron-auth.ts` is dead
  code (SH-19). AI retries run in the browser, not on a schedule.
- **No analytics SDK** (PostHog, Plausible, Segment, Sentry, etc.) in `package.json` or source.
  Error reporting hooks are the Lovable-editor no-ops noted in SH-19.
- **Historical audit note (updated after Phases 1–3):** at audit time there was no service worker /
  PWA cache and no cookie-based auth. Since then the self-hosted rewrite uses signed HttpOnly cookie
  sessions (`src/lib/auth.server.ts`), and Phase 3 adds an offline shell/service worker (cached
  static assets and generic unauthenticated shell only; API/files/server functions are never
  cached) plus IndexedDB-backed offline recordings/outbox/AI jobs. The signed cookie remains the
  sole authorization. Supabase JS preview storage is removed; recording preferences still live in
  `localStorage`, recordings/pieces/jobs/outbox in IndexedDB (`local-store.ts`), and temporary WebM
  seek work uses the origin-private File System API (`finalise.ts`); these are browser-side only
  and require HTTPS.
- **No hard-coded application domain** in app code. Links use `window.location.origin`
  (`send-dialog.tsx:66`, `sessions.$sessionId.tsx:529`, `issue-text.ts:3-5`). The only Lovable hosts
  are in `.env` (ignored/untracked), `supabase/config.toml`, `previewAuthStorage.ts`, `README.md`,
  `AGENTS.md`, `.lovable/plan/`, and `bunfig.toml`; DeepSeek gateway code was already detached.
- **No leaked server secrets** in the working tree. `.env` exists, is ignored (`git check-ignore`
  confirms `.gitignore:35`) and untracked (`git ls-files` shows not tracked); it contains only
  Lovable Cloud project/URL/publishable-key entries at audit time, no service-role key or
  `APP_ENCRYPTION_KEY`. Publishable/anon keys are designed to be public, but `.env` must not be
  copied into deployment artifacts with old values (SH-02).
- **Storage object access is private by default in code**: all media/screenshot URLs go through
  `createSignedUrl` (6 h screenshots/video, 1 h downloads) or authenticated `download()`
  (`shot-image.tsx:8-11`, `sessions.$sessionId.tsx:111-116,512-539`, `finalise.ts:45-48`). Creating
  the bucket as private in SH-05 preserves this.
- **PDF/Markdown export is client-side** and fonts are served from `public/fonts` through the app
  server (`report/pdf.ts:39-42,45-160`); no external PDF service. `public/robots.txt` and Google
  Fonts are the only notable public/third-party web-facing details (SH-15).
- **Background AI work is browser-driven**, not a server daemon: `AiPipeline` and IndexedDB job
  storage (`src/lib/recorder/ai-pipeline.ts`, `controller.ts:330-337`, `local-store.ts:23-42,108-119`)
  resume on the review page (`sessions.$sessionId.tsx:421-463`). There is no Redis/queue/worker
  service to deploy, but closing the browser before checks finish means the AI checks run later from
  that browser’s IndexedDB; the server still needs long request limits (SH-10).

---

## Decisions needed from the user

1. **Supabase topology and URLs**: self-host the full Supabase stack (Postgres + GoTrue + Storage +
   PostgREST + gateway) on Coolify? What is the public HTTPS Supabase hostname, and does the app
   server use that same URL or a separate internal URL? (DB engine choice is in the companion DB
   document.)
2. **OIDC provider**: discovery/issuer URL, client ID/secret custodian, scopes/claims, and whether
   any account at the provider may use the app or an allow-list is needed. Who registers the
   Supabase callback URL and app redirect URL?
3. **Public app hostname and path**: which domain/subdomain (must be hosted at root, not a
   subpath), and is a dedicated hostname acceptable so tracker/Markdown links are stable?
4. **Existing data**: migrate Lovable Cloud sessions/media/issues or start clean? If migrating, can
   the OIDC user UUID be preserved? Otherwise, is reconnecting GitHub/Linear after migration
   acceptable (stored keys cannot be decrypted with a different user ID)?
5. **Storage**: local persistent volume vs S3-compatible backend, backup retention, and confirm the
   private `recordings` bucket with a ≥2 GiB limit.
6. **Secrets/backups**: who generates and backs up `APP_ENCRYPTION_KEY` and Supabase JWT/service
   secrets; where the direct DeepSeek key lives (per `03-deepseek.md`); confirm no service-role key
   is needed today.
7. **Coolify build/runtime**: Dockerfile (recommended) vs Nixpacks; Bun for install/build and Node 22
   runtime; listening port and health-check path.
8. **Proxy limits/privacy**: accept ≥24 MB body limit and ~120 s AI request timeout on the app
   ingress; self-host Google Fonts or keep Google Fonts; deny framing; disallow crawlers in
   `robots.txt`.
