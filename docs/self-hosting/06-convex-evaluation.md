# 06 — Convex evaluated against the ultra-simple baseline

Status: research note (2026-12-29). Read-only repo audit; sources checked on the web the same day.
Scope: the owner's question "Postgres alongside, or Convex?" under the stated constraint:
*single user, a handful of recordings, self-hosted on Coolify, no Supabase, don't overengineer.*

## Verdict (up front)

**No. Convex is not less code and not less ops than the simple baseline.**

The baseline — **app container + one small Postgres (or SQLite) + one persistent Docker volume for
recordings + thin OIDC sign-in** — is the smallest thing that runs this app, and every part of it is
standard. Convex replaces the database *and* your file volume with a second backend product you have
to run, deploy to, upgrade, back up and license, and it still does not give you the two things this
app leans on hardest: resumable multi-hundred-MB uploads and time-limited private file URLs. It is a
backend rewrite (all 54 query sites, 11 storage sites, auth) either way; Convex just makes the result
more dependent on one vendor's runtime and document model. The only features Convex would add that
this app does not use: reactive live queries and a schema-validated TypeScript function layer.

## What Convex would replace (grounded in this repo today)

| Area | Reality in repo | In Convex |
|---|---|---|
| Tables | 9 active tables, FKs, `CHECK` enums, unique constraints, `ON DELETE CASCADE`, `jsonb` | Convex schema + app-level checks; no FKs, no unique indexes, no cascades — enforced in each mutation |
| Query sites | **54** `.from()` calls (issues 16, sessions 9, questions 7, issue_exports 7, tracker_connections 5, issue_sightings 4, transcript_segments 3, media_files 2, markers 1) incl. embedded joins (`issues!inner(session_id)`, `sessions!inner(title)`, `sightings:issue_sightings(*)`), `issues(count)`, `.range()` paging, `.upsert(onConflict)` | each becomes a query/mutation; joins are manual `ctx.db.get`, counts are index scans, upserts are get-then-patch, unique conflicts are hand-coded |
| RPC | 1: `add_session_usage` (atomic increments) | a mutation (fine) |
| RLS | 13 policies (9 table + 4 storage), enforced by Postgres for browser and server calls | gone; ownership checks must be repeated in **every** public function (`ctx.auth.getUserIdentity()` → look up session owner → check). One missed function leaks another account's data |
| Storage | 11 call sites: TUS resumable upload (6 MB chunks), `info` size check, `list`, `remove`, `download`, `createSignedUrl` (1 h playback/download, 6 h screenshots) | Convex storage IDs/URLs + HTTP actions (limits below) |
| Auth | 7 `supabase.auth.*` calls; `custom:app-oidc` via GoTrue; server fns verify bearer JWT | browser talks to the OIDC IdP directly and passes the ID token to Convex (below) |

## 1. Can it be self-hosted in 2026? Yes — as a stack, not a container

- Self-hosting is supported and documented: `convex-backend` repo ships `self-hosted/docker/docker-compose.yml`
  with two services — **backend** (`:3210` API, `:3211` HTTP actions, `ghcr.io/convex/convex-backend`) and
  **dashboard** (`:6791`, `ghcr.io/convex/convex-dashboard`) — plus your frontend app. State defaults to SQLite
  on a Docker volume, or Postgres/MySQL via `POSTGRES_URL`/`MYSQL_URL`; files can stay on a volume or go to S3
  (5 buckets needed). (<https://github.com/get-convex/convex-backend/blob/main/self-hosted/README.md>,
  <https://raw.githubusercontent.com/get-convex/convex-backend/main/self-hosted/docker/docker-compose.yml>)
- **Coolify** has a service guide for Convex (generate admin key via `./generate_admin_key.sh`), so it is
  deployable there (<https://coolify.io/docs/services/convex>). A detailed community Coolify recipe shows the
  real shape: **three HTTPS hostnames** (backend `:3210`, site `:3211` on the same container, dashboard `:6791`),
  Coolify often forgets the `3211` domain, URLs must have no trailing slash or the CLI retries forever, plus
  Postgres and an S3 store (RustFS) if you want them, plus a backup sidecar
  (<https://github.com/flyingwebie/convex-backup-console/blob/main/docs/convex-on-coolify.md>).
- **License**: FSL Apache 2.0 — usable for your own app, not for reselling a competing hosted Convex; each file
  becomes Apache-2.0 two years after creation (<https://docs.convex.dev/self-hosting>).
- **Limitations**: "Self-hosted Convex supports all the free-tier features of the cloud-hosted product"; it is
  single-node by default (scaling means editing the Rust backend); self-hosting has no support plan
  (<https://stack.convex.dev/self-hosted-develop-and-deploy>).
- **Deploy & upgrades**: code is pushed from a dev machine/CI with the CLI (`npx convex deploy` with
  `CONVEX_SELF_HOSTED_URL` + `CONVEX_SELF_HOSTED_ADMIN_KEY`). Backend upgrades are either in-place SQL
  migrations or `npx convex export` → bump image → `npx convex import --replace-all` with downtime; only
  rolling forward (<https://raw.githubusercontent.com/get-convex/convex-backend/main/self-hosted/advanced/upgrading.md>).
  Backups are CLI exports (`npx convex export --include-file-storage`) — there is no built-in scheduled backup,
  so you add a sidecar/cron and off-site target (community recipe above).
- **Resources**: Convex publishes no official number; third-party guides say 2 GB RAM minimum, 4 GB
  recommended with Postgres (<https://www.bitdoze.com/convex-self-host/>, <https://www.ramnode.com/guides/convex>).
  Compare the baseline: one small Postgres/SQLite container on the same Coolify host.

## 2. Auth: works with your OIDC IdP, but you write the OIDC client yourself

- Convex accepts a **Custom OIDC Provider** in `convex/auth.config.ts` (`domain` = exact `iss`,
  `applicationID` = exact `aud` of the **ID token**; it fetches `${domain}/.well-known/jwks.json`), or a
  **Custom JWT** provider (`issuer`, `jwks`, `algorithm` RS256/ES256/ES384, optional `applicationID`).
  (<https://docs.convex.dev/auth/advanced/custom-auth>, <https://docs.convex.dev/auth/advanced/custom-jwt>)
- That means GoTrue disappears, and with it the `custom:app-oidc` provider indirection. The **browser must now
  run the OIDC Authorization Code + PKCE flow against the IdP itself**, store/refresh the ID token, and feed it
  to `ConvexProviderWithAuth` (`useAuth` → `fetchAccessToken`). The existing `supabase.auth.signInWithOAuth`
  button, `getSession`/`getUser`/`onAuthStateChange` (7 calls) and `attachSupabaseAuth` are replaced by that
  client code plus a callback route. IdP redirect URI changes to the app origin. Server functions would verify
  the same ID token via `ConvexHttpClient` with `setAuth(token)`.
- Identity changes shape: `ctx.auth.getUserIdentity()` returns `subject`, `issuer`, `tokenIdentifier`
  (`issuer|subject`) and whatever claims the IdP sends (<https://docs.convex.dev/auth/functions-auth>).
  That is **not** the old GoTrue `auth.users.id` UUID. Keeping existing rows requires mapping old UUID →
  IdP `sub`; `tracker_connections.encrypted_key` is sealed with AAD `tracker:<userId>:<target>`, so saved
  GitHub/Linear keys must be re-entered (or re-sealed server-side) when the user id changes.
- **Convex Auth is not the answer here**: v1's setup CLI "does not support self-hosted deployments yet"
  (README), v2 ships password/passkeys/Apple/Google/GitHub/Discord OAuth rather than generic OIDC
  (<https://docs.convex.dev/auth/convex-auth>), and v1 had a December 2026 account-takeover advisory
  (CVE-2026-159417, fixed in `@convex-dev/auth@0.0.99`) — another reason to stay on your own IdP.
- Under the baseline you also write one thin OIDC flow (e.g. Better Auth `genericOAuth` on TanStack Start,
  already assessed as 0.5–1 day of the 4–8-day estimate in `04-database-decision.md`). Convex saves none of it.

## 3. Storage for recordings: the weakest fit

Current flow: every 5 s webcam piece is backed up to storage, then `finalise.ts` rewrites the recording into
one seekable WebM and uploads it via **TUS resumable upload** (6 MB chunks, resume after lost connection),
checks size with `info()`, plays/downloads via 1 h signed URLs, screenshots via 6 h signed URLs. Files are
~1.1 GB for a 60-min recording, limit set to 2 GB (`.lovable/plan/qa-recorder-with-live-ai-2026-12-29.md:84`).

Convex file storage today:

- **Upload URLs**: a mutation calls `storage.generateUploadUrl()` (expires in 1 h), the client POSTs the whole
  file in **one request**, with a **2-minute POST timeout**; file size itself is not limited, but there is
  **no resumable/TUS protocol** — a dropped 1 GB upload restarts from zero. ([upload-files](https://docs.convex.dev/file-storage/upload-files))
  1 GB in 120 s needs ~72 Mbps sustained upstream; 2 GB needs ~140 Mbps.
- **Serving**: `storage.getUrl()` URLs are **bearer URLs** — anyone with the link can read the file, they do
  **not expire**, and the only revocation is deleting the file. HTTP actions can check auth per request but
  responses are capped at **100 MiB** (and the Convex runtime has 64 MiB memory), so they cannot stream a
  1 GB recording; expiring URLs require adding the Cloudflare R2 component or similar. ([overview](https://docs.convex.dev/file-storage/overview), [serve-files](https://docs.convex.dev/file-storage/serve-files), [limits](https://docs.convex.dev/production/state/limits))
- **Workarounds** (own S3/R2 via the R2/S3 components, UploadThing, or a separate `tusd`) all mean you are
  running object storage next to Convex anyway — at which point Convex is only the database, and the simple
  baseline already puts files on a Docker volume or S3.

For "a handful of recordings for me", the baseline's **persistent volume + direct download** (or any S3
compatible store with presigned URLs, or just `tusd` on a volume) is simpler and more private than
non-expiring bearer URLs.

## 4. Data migration effort

Not a blocker technically — Convex functions can express every query — but it is a full data-layer rewrite:
9 tables → schema + indexes, 54 query sites → queries/mutations (joins, counts, upserts, unique conflicts,
triggers and cascades re-implemented), 13 RLS policies → ownership checks in ~30 public functions, 11 storage
sites + TUS upload → Convex storage or a separate S3, 7 auth calls + middleware → OIDC client +
`ConvexProviderWithAuth`, plus an export/remap of existing rows and tracker keys. **Estimate 5–10+ developer-days**
plus a security review of every function's ownership check and a regression pass on the recorder.

The simple baseline is the same order of rewrite (04 estimates **4–8 dev-days**: thin OIDC + server functions
over plain SQL/Drizzle + volume/S3 files) but produces ordinary SQL, a `pg_dump`, and files on disk.

## 5. Cost, lock-in, exit

- **Self-hosted**: infra only, no fee (FSL). Cloud (only if you did not self-host): Free/Starter pay-as-you-go,
  Professional $25/developer/month; US file storage $0.033/GB-month over 1 GB (Starter) / $0.03 over 100 GB
  (Pro), egress $0.132/GB (Starter) / $0.12 (Pro), DB storage $0.20–0.22/GB. (<https://www.convex.dev/pricing>)
  For a handful of 1 GB recordings this is cents — cost is not the deciding factor, complexity is.
- **Lock-in / exit**: Convex backend is open source and `npx convex export` gives JSONL + files, importable
  into any Convex instance; but leaving Convex for Postgres means another schema/data rewrite from the
  document model. Self-hosted also ties you to the Convex CLI for deploys and to its upgrade cadence.
- **Ops surface vs baseline**:

| | Simple baseline | Self-hosted Convex |
|---|---|---|
| Containers | app + Postgres (or SQLite file) | app + backend + dashboard + Postgres/SQLite (+ optional S3, + backup sidecar) |
| Hostnames | app (+ optional files) | app + backend API + site (HTTP actions) + dashboard = **3-4** |
| Secrets | DB URL, OIDC client secret, `APP_ENCRYPTION_KEY` | DB URL, `INSTANCE_SECRET`, admin key, OIDC/IdP config, S3 keys |
| Deploy | git push / Coolify build | `npx convex deploy` from CI/dev machine + Coolify redeploy of app |
| Backups | `pg_dump` (Coolify built-in) + volume snapshot | `npx convex export --include-file-storage` via cron + DB volume backup |
| Upgrades | Postgres minor, app redeploy | backend image upgrades with in-place migrations or export/import downtime |
| License | none (Postgres/MIT libs) | FSL Apache 2.0 (fine for own use) |

## 6. Verdict against the ultra-simple baseline

For a single owner with a handful of recordings on Coolify, **Convex is more moving parts and more code than
app + small Postgres/SQLite + persistent volume + thin OIDC**. It does not remove the OIDC work; it replaces
your IdP-to-app flow with an IdP-to-browser flow you maintain. It does not simplify large private files; it
trades TUS + expiring signed URLs for single-shot uploads and non-expiring bearer URLs. And it adds a
second backend product with its own deploy CLI, three hostnames, admin keys, license and manual upgrades.

Pick the baseline. Consider Convex only if the owner specifically wants Convex's reactive live UI
(issues and questions appearing as the AI writes them mid-recording) and accepts the rewrite and the
storage workarounds — neither is needed for "me and a handful of recordings".

## Sources

- Convex self-hosting docs: <https://docs.convex.dev/self-hosting>
- Self-hosted README: <https://github.com/get-convex/convex-backend/blob/main/self-hosted/README.md>
- Docker compose: <https://github.com/get-convex/convex-backend/blob/main/self-hosted/docker/docker-compose.yml>
- Own-infra routing: <https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/hosting_on_own_infra.md>
- Upgrading: <https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/upgrading.md>
- S3 storage: <https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/s3_storage.md>
- Stack post (pros/cons, versioning, scaling): <https://stack.convex.dev/self-hosted-develop-and-deploy>
- Coolify guide: <https://coolify.io/docs/services/convex>
- Coolify production recipe (3 domains, backups): <https://github.com/flyingwebie/convex-backup-console/blob/main/docs/convex-on-coolify.md>
- OIDC / Custom JWT auth: <https://docs.convex.dev/auth/advanced/custom-auth>, <https://docs.convex.dev/auth/advanced/custom-jwt>
- Auth in functions: <https://docs.convex.dev/auth/functions-auth>
- Convex Auth v2 docs: <https://docs.convex.dev/auth/convex-auth>
- File uploads: <https://docs.convex.dev/file-storage/upload-files>
- File storage security model: <https://docs.convex.dev/file-storage/overview>
- Serving files: <https://docs.convex.dev/file-storage/serve-files>
- HTTP actions (100 MiB response): <https://docs.convex.dev/functions/http-actions>
- Limits: <https://docs.convex.dev/production/state/limits>
- Pricing: <https://www.convex.dev/pricing>
- TanStack Start quickstart: <https://docs.convex.dev/quickstart/tanstack-start>
- Convex Auth advisory: <https://nvd.nist.gov/vuln/detail/CVE-2026-159417>
- Third-party resource guidance: <https://www.bitdoze.com/convex-self-host/>, <https://www.ramnode.com/guides/convex>
