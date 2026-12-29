# 07 — Lakebed (lakebed.dev) evaluation

Status: **evaluation — No** (web research + repo audit, 2026-12-29).
Scope: should qa-recorder adopt Lakebed (lakebed.dev) as its database, auth, storage and/or runtime — self-hosted on the owner's Coolify host or as a hosted service — given the owner's constraint: *"don't overengineer… this tool will probably be just for me and a handful of recordings for a long time… so small db and persistent docker volume for files is good enough."*
Read-only audit; no app code or other agents' docs were changed.

**Source quality note (2026-12-29):** `lakebed.dev` and `docs.lakebed.dev` were **reachable** and extensively documented (224 KB of docs). Facts below come from those pages, the npm package metadata/tarball, and the GitHub org API. What is **undocumented / unverifiable**: the hosted server runtime's source and license (no public repo), hosting stack/region/encryption at rest/durability, any backup or recovery process, and whether self-hosting will ever be offered. No self-hosting documentation exists anywhere in the docs.

---

## 1. Verdict against the simplicity bar: **No** (no spike needed)

The baseline the owner described is: **one app container on Coolify + a small Postgres/SQLite + a persistent Docker volume for recordings served through the app + thin OIDC auth**, single user, a handful of recordings. Against that bar Lakebed is **not simpler and not a fit**:

- **It cannot run on the owner's Coolify host at all.** Lakebed has no self-hosting path (no Docker image, no server source, no docs). Adopting it means replacing the owner's stack with Ping Labs' free public-alpha hosted cloud on a `*.lakebed.app` subdomain, with no custom domain, no SLA, no backup guarantee and no published hosting terms. That is *more* dependency, not less — a third-party platform holding the owner's recordings.
- **It would still fail on the first recording.** Hosted storage is capped at **5 MiB per file and 100 MiB total per developer**. A single 60-minute recording (up to ~2 GB) exceeds the file cap ~400× and the entire account cap ~20×; even a 5–10 minute screen capture is typically 30–150 MB. There are **no resumable/multipart uploads, no presigned/signed URLs, no server-side storage API**. A Docker volume served by the app container beats this on every axis (size, resumability, private playback, backup).
- **It would not use the owner's OIDC IdP.** Auth is guest sessions + Lakebed's hosted Google sign-in only. There is no custom OIDC/SAML/SSO support; the docs say "Use auth through Lakebed APIs only." Thin OIDC on TanStack Start (Better Auth `genericOAuth` / `openid-client`) is less code and more control than anything Lakebed allows.
- **It is not a drop-in backend — it is a full rewrite.** You cannot adopt Lakebed's DB, storage or auth from the existing TanStack Start app; capsules are Preact UIs + `lakebed/server` handlers, with **no arbitrary npm packages and no Node built-ins** (no `pdf-lib`, `mediabunny`, `tus-js-client`, `zod`, Radix, recharts). All 21 Supabase-touching files, the routes, the AI server functions and the DB schema would be rewritten in a different framework — the opposite of "don't overengineer".
- **For a single user on self-hosted infra the baseline is strictly simpler:** fewer components than the current Supabase stack (no GoTrue/PostgREST/Storage/Envoy), no third-party account, no platform limits, plain `pg_dump` + volume backup via Coolify, and the app keeps its React/TanStack code. Lakebed's one genuine advantage — zero-ops deploy of a tiny app from the CLI — does not apply to an existing app that must stay on the owner's host and keep a 2 GB video pipeline.

**When Lakebed *would* be simpler:** a brand-new throwaway app by a coding agent, with no custom IdP, no existing code, < 5 MiB files, < 1 MiB DB, < 1,000 writes/day, and no requirement to self-host. qa-recorder is none of those.

---

## 2. What Lakebed is (facts, 2026-12-29)

- **Product:** "an agent-native CLI and runtime for building small full-stack TypeScript apps called capsules" — CLI/dev tool, hosted deploy, database, auth broker, object storage and file hosting in one, by Theo Browne / Ping Labs (ping.gg). (<https://docs.lakebed.dev/llms.txt>, <https://lakebed.dev/>, <https://docs.lakebed.dev/support/index.md>)
- **Stage:** "The public alpha is not production-ready." First npm release `lakebed@0.0.1` on **2026-05-20**; latest stable `0.0.44` on **2026-12-25**; 289 versions incl. staging tags; npm license **MIT** (CLI + local tooling only — tarball contains `dist/cli`, `dist/client`, `dist/_core`, `dist/database`, `dist/compiler`); ~6.4k weekly downloads. No public repo for the hosted server/cloud; the `pingdotgg` GitHub org has no Lakebed repo. (`npm view lakebed`, <https://www.npmjs.com/package/lakebed>, <https://api.github.com/orgs/pingdotgg/repos?per_page=100&sort=updated>)
- **Pricing:** **free-only**; "Claiming does not raise limits. No paid upgrade is available." Custom domains: default limit **0**. No pricing page (`/pricing` → 404). (<https://docs.lakebed.dev/limits/index.md>)
- **Architecture:**
  - Fixed app shape: `server/index.ts` (schema, queries, mutations, actions, endpoints via `lakebed/server`), `client/index.tsx` (Preact via `lakebed/client`), `shared/`. No arbitrary npm, no Node built-ins, no streams/`Buffer`/`FormData`/`Request`; server handlers limited to web APIs. (<https://docs.lakebed.dev/reference/index.md>, <https://docs.lakebed.dev/capsule-api/index.md>)
  - **Database:** proprietary table API — fields `string/boolean/number/id("table")/userId()`, `.optional()/.default()`, declared indexes; queries only `withIndex(...).order(...).collect()/take()/first()/paginate()/count()` plus `get/insert/update/delete`. **No SQL, no joins, no unique constraints** ("Indexes do not enforce uniqueness"), no jsonb/enums/arrays/`null`. Described as Postgres-backed on hosted deploys, but no connection string or external access. Local dev DB and files are **in-memory and reset on restart**. (<https://docs.lakebed.dev/database/index.md>, <https://www.npmjs.com/package/lakebed>)
  - **Auth:** built-in guest sessions (30 days) + **Google sign-in via Lakebed Auth only**. `ctx.auth.requireIdentity()` / `requireSignedIn()`. No custom OIDC/SSO. Authorization is **application code in every handler** ("The auth guard identifies the caller. It does not authorize access to every row"); `userId()` is only a guest-upgrade reference, not access control. No DB RLS. (<https://docs.lakebed.dev/auth/index.md>)
  - **Storage:** `client.storage.upload(file, {public?})` POSTs the whole file to `/storage`; returns `public/<id>` or `private/<id>`. Private URLs need an authenticated request from a signed-in user (no URL-expiring signatures; "The SDK does not provide a private object download method"). **"Not included: No server-side `ctx.storage` API. No presigned URLs. No multipart, resumable, or streaming uploads. No public listing API. No image transforms."** Hosted uploads/deletes need a claimed deploy + signed-in Google account with verified email when in-app; CLI can list/get/delete. (<https://docs.lakebed.dev/storage/index.md>)
  - **Compute:** `query` (read-only), `mutation` (read-write; every handler is one transaction, writes serialized per deploy), `action` (read-only, 60 s total / 5 s own code, 16 KiB args, 48 KiB result), `endpoint` HTTP routes (2 MiB body, 8 MiB result). Outbound `fetch` only after claiming; request body 128 KiB, response 1 MiB, no private IPs. **No scheduler or durable queue.** (<https://docs.lakebed.dev/capsule-api/index.md>, <https://docs.lakebed.dev/limits/index.md>)
  - **Hosting:** `npx lakebed deploy` → `*.lakebed.app`. Unclaimed deploys expire and are deleted ~a week later; claimed deploys persist. Custom domain commands exist but only for pre-existing account exceptions. (<https://docs.lakebed.dev/reference/index.md>, <https://docs.lakebed.dev/limits/index.md>)
- **Self-hosting:** **not available.** Zero matches for self-host/Docker/Kubernetes/on-prem in the full docs. The CLI's `--api <url>` flag points at a custom API origin but no self-hostable server is published or documented. A community tool (<https://github.com/Mcrich23/lakebed-proxy>) merely relays traffic through hosted `https://api.lakebed.app` deploys.

### 2.1 Hard limits (same for anonymous and claimed)

| Resource | Limit |
|---|---|
| Requests / mutations+actions per deploy per day | 10,000 / 1,000 |
| Live connections | 64 per deploy, 8 per IP |
| Rows returned / read per handler | 1,000 / 5,000 (4 MiB read, 100 index scans) |
| **Rows stored / DB bytes stored per deploy** | **16,384 / 1 MiB** |
| Bytes per field value | 64 KiB |
| Transaction / statement | 5,000 ms / 4,500 ms |
| Action args / result / time | 16 KiB / 48 KiB / 5 s own, 60 s total |
| Outbound `fetch` (claimed) | request 128 KiB, response 1 MiB |
| **Stored file size / total per developer** | **5 MiB / 100 MiB** |
| Custom domains | 0 |
| Artifact (server+client bundle) | 1 MiB |

Source: <https://docs.lakebed.dev/limits/index.md>. Docs call these "current default limits" (alpha), so they may change — nothing suggests orders-of-magnitude increases, and claiming does not raise them.

---

## 3. Lakebed vs the ultra-simple baseline (single user, handful of recordings, Coolify)

| Dimension | Baseline: Coolify app container + small Postgres/SQLite + Docker volume + thin OIDC | Lakebed (hosted alpha) | Simpler? |
|---|---|---|---|
| Runs on owner's Coolify | Yes — one app container + one DB resource (or SQLite file) | **No** — hosted cloud only; self-host undocumented/absent | Baseline |
| Auth with owner's OIDC IdP | Better Auth `genericOAuth` / `openid-client` on existing TanStack Start (~a day), cookie session | **No custom OIDC**; only guests + Lakebed Google sign-in. Home-rolled OIDC via custom endpoints/cookies is unsupported and more code than the baseline | Baseline |
| "For me" (single user) authorization | Server-function session check + `user_id` column; no RLS port needed | Per-handler ownership checks in a new framework; no RLS | Baseline |
| Small DB | Postgres resource or SQLite file; SQL joins/unique indexes available; Coolify scheduled `pg_dump` | 1 MiB / 16,384 rows per deploy; no SQL, no joins, no uniqueness; JSON export only (not point-in-time, no restore command) | Baseline |
| Recordings on a persistent volume, served by the app | Volume mounted into app container; app route streams files behind session auth (HTTP Range for playback); size limited only by disk | **5 MiB/file, 100 MiB/account**; no resumable upload, no signed URLs, no server-side storage API, no streaming; private files only via authenticated fetch | Baseline, decisively |
| Backups | Coolify scheduled DB dump + volume snapshot to offsite; tested restore | "Alpha does not provide a published backup or recovery guarantee"; no restore command | Baseline |
| App code | Keep React 19/TanStack Start and all npm deps; delete Supabase client calls → server functions / SQL | Full rewrite as Preact capsule; no npm packages (lose `pdf-lib`, `mediabunny`, `tus-js-client`, `zod`, Radix, recharts); AI server calls blocked by payload caps (see §4) | Baseline |
| Ops / dependencies | 2–3 Coolify resources, all on owner's host, no third-party account | Zero ops, but a new third-party alpha account, no custom domain, no SLA, AUP lets Lakebed remove an app at any time, hosting terms/privacy not published | Neither strictly simpler; Lakebed trades control for an alpha dependency |
| "Don't overengineer" | Fewer moving parts than today's Supabase stack; familiar stack | Replaces a simple self-hosted setup with a platform rewrite that still cannot store one recording | **No** |

**What would need to change in the app for the baseline (much less than for Lakebed):** 54 `.from()` calls → server functions (or thin REST handlers) using the existing `postgres` devDependency; 13 RLS policies become one session check (single user — or keep RLS if multi-user later); 11 storage call sites → app upload/download routes writing to `/data/recordings` on a mounted volume (resumable chunking can be as simple as sequential chunk POSTs; Range GET for playback); 7 auth calls → Better Auth OIDC; `ai.functions.ts`/`trackers.functions.ts` stay TanStack server functions calling DeepSeek/GitHub/Linear directly; `APP_ENCRYPTION_KEY` unchanged.

---

## 4. Why Lakebed also fails the app's hard requirements (for the record)

Repo reality (from `04-database-decision.md` §2): 21 files touch Supabase, 54 `.from()` calls, 1 RPC, 13 RLS policies, 11 Storage call sites + `tus-js-client` resumable upload, 7 `supabase.auth.*` calls with `custom:app-oidc`, DeepSeek server functions (`checkMoment` sends up to ~16 MB of base64 screenshots; `transcribeSpeech` sends up to 8 MB WAV), client-side `mediabunny` finalisation, `pdf-lib` PDF export.

- **Recordings:** 60-min screen capture up to ~2 GB vs 5 MiB/file and 100 MiB/account; no resumable uploads; no signed URLs; no server-side storage API. Blocker.
- **AI features:** actions cap args at 16 KiB / results at 48 KiB; endpoints at 2 MiB; outbound `fetch` request at 128 KiB / response at 1 MiB; stored files at 5 MiB. Multi-MB screenshots and audio cannot reach DeepSeek; `Buffer`/`FormData`/streams unavailable. Blocker.
- **Libraries:** `pdf-lib`, `mediabunny`, `tus-js-client`, `zod`, React/Radix/recharts are all arbitrary npm — disallowed. PDF export and client WebM processing have no path. Blocker.
- **Data volume:** 1 MiB DB / 16,384 rows per deploy vs many `transcript_segments` rows per 60-min session — fills after a modest number of sessions; writes then fail with 429 until rows are deleted. Blocker.
- **Daily quotas:** 10k requests / 1k mutations+actions; live part backups every few seconds during a 60-min session plus segment/issue writes would exhaust the mutation quota in one session. Blocker.
- **Migration effort:** not a migration — a rewrite of the whole app (Preact UI, `lakebed/server` handlers, per-handler ownership checks) that still cannot reach parity. Alpha churn is real (database API v1 already replaced the synchronous API; "1.0 compatibility window is not active"); leaving later means another rewrite (JSON export only).

---

## 5. Should the owner spike it anyway?

**Verdict: No — do not adopt, and no spike is required for this app.** The decisive facts are published limits and capabilities, not performance guesses: 5 MiB/file, 100 MiB/account, no resumable/signed URLs, no OIDC, no self-hosting. None of those is answered by trying it.

If the owner wants first-hand proof anyway (1–2 hours, zero risk, outside the repo): `npx --yes lakebed new lakebed-spike` in an empty temp dir, `npx lakebed dev`, then (1) upload a 6 MiB file → 413 `too_large`; (2) look for OIDC in `capsule()`/`lakebed/client` → none; (3) insert >16,384 rows or >1 MiB → 429 `state_rows`/`state_bytes`; (4) pass a >16 KiB action arg → error; (5) `npx lakebed deploy` → `*.lakebed.app` only, `npx lakebed domains add` → limit 0; (6) grep docs for self-host/Docker → none. Record results, then terminate the deploy.

**Recommended path instead (baseline):** keep the existing TanStack Start app, add thin OIDC (Better Auth `genericOAuth` on the owner's IdP), swap the 54 Supabase queries for server functions on a plain Postgres resource (or SQLite), serve recordings from an app upload/download route backed by a persistent Docker volume on Coolify, and back up DB + volume on a Coolify schedule. That is the smallest change consistent with self-hosting, works for one user or a handful of accounts, has no third-party platform limits, and keeps the door open for RLS later (see `04-database-decision.md` Option B; its "4–8 dev-days" estimate was for full RLS + S3 multipart — the single-user volume baseline is smaller).

---

## 6. Unverifiable / watch items

- Hosted server runtime source/license, hosting stack, region, encryption at rest, durability — undocumented; no public repo.
- Whether alpha limits (5 MiB/100 MiB storage, 1 MiB DB, 10k/1k quotas) will change; docs currently say free-only and claiming does not raise limits.
- Whether custom OIDC or self-hosting will ever be supported; today docs say auth goes through Lakebed APIs only and no self-host path exists.
- Long-term viability of a free alpha with no pricing page, no SLA and unpublished hosting terms.
- Secondary sources (<https://verifiedhandles.org/lakebed>, updated 2026-12-18; <https://daily.dev/posts/it-s-time-to-go-bigger-neinqhkzl>, 2026-06-20; <https://layerbase.com/blog/lakebed-database-hosting>, 2026-06-25 — vendor blog, partly stale) were used only for context, not for decisive facts.

---

## 7. Sources (fetched 2026-12-29)

- Lakebed agent instructions / homepage: <https://lakebed.dev/>
- Docs index & full docs: <https://docs.lakebed.dev/llms.txt>, <https://docs.lakebed.dev/index.md>, <https://docs.lakebed.dev/llms-full.txt>
- Support contract (alpha status, offer, backup/persistence disclaimers): <https://docs.lakebed.dev/support/index.md>
- Limits: <https://docs.lakebed.dev/limits/index.md>
- Object storage (incl. "Not included", 5 MiB/100 MiB): <https://docs.lakebed.dev/storage/index.md>
- Identity/authentication (guests + Google only): <https://docs.lakebed.dev/auth/index.md>
- Capsule database (indexes, field types, no joins/uniqueness): <https://docs.lakebed.dev/database/index.md>
- Capsule API (handlers, fetch limits, web APIs, types): <https://docs.lakebed.dev/capsule-api/index.md>
- Reference (capsule keys, CLI, deploy, domains, source recovery): <https://docs.lakebed.dev/reference/index.md>
- Acceptable use policy: <https://lakebed.dev/acceptable-use>
- npm `lakebed@0.0.44` (dates, MIT, README, tarball): <https://www.npmjs.com/package/lakebed>, `npm view lakebed`, `npm pack lakebed@0.0.44`
- GitHub org repos (no Lakebed server repo): <https://api.github.com/orgs/pingdotgg/repos?per_page=100&sort=updated>
- Community tool showing hosted API origin: <https://github.com/Mcrich23/lakebed-proxy>
- Repo grounding: `docs/self-hosting/04-database-decision.md`, `05-self-hosting-audit.md`, `src/lib/ai.functions.ts`, `src/lib/ai.server.ts`, `src/lib/recorder/upload.ts`, `src/lib/recorder/finalise.ts`, `src/lib/report/pdf.ts`, `src/routes/auth.tsx`, `package.json`
