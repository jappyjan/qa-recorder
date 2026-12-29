# Snag — QA recorder

Record any app, website or your desktop, say what's wrong, and get a tidy list of issues tied to
each moment. Self-hosted on your own Coolify host: TanStack Start + Postgres + a local recordings
volume + DeepSeek.

## Stack

- TanStack Start (React 19, SSR) on Node — Nitro `node-server` output
- Postgres (`postgres` driver; schema and migrations live in `src/lib/migrations.server.ts` and are
  applied automatically at boot)
- Recordings, screenshots and session logs on local disk under `RECORDINGS_DIR` (`./data/recordings`
  by default when running the app directly; `/data/recordings` on the `snag-data` volume in Docker
  Compose)
- Per-session write-only log ingest tokens + an `POST /api/ingest` raw endpoint (browser collector,
  NDJSON/JSON/gzip, server shippers) — see [`docs/session-logs.md`](docs/session-logs.md)
- OIDC sign-in through your own provider (`openid-client`, PKCE), with a signed session cookie
- DeepSeek for picture/speech checks, transcripts, summaries and text-to-speech
- GitHub / Linear connections using each user's own key, stored encrypted with `APP_ENCRYPTION_KEY`
- Linear issue defaults per team (project, labels, assignee, workflow state, priority policy) with
  per-issue overrides and optional AI suggestions in the send dialog
- Read-only MCP server (`/mcp`, Streamable HTTP) for AI agents with interactive OAuth (Snag's OIDC
  sign-in + consent page, no API tokens to copy); connected apps are revoked in Settings → MCP
  access (`docs/self-hosting/09-mcp.md`)

## Run locally

Requires [Bun](https://bun.sh) (the lockfile is `bun.lock`) and a Postgres database.

```sh
bun install
cp .env.example .env
```

`.env.example` keeps secret values blank on purpose. For local dev, fill in `.env`:

```sh
APP_URL=http://localhost:3000
OIDC_ISSUER_URL=https://idp.example.com
OIDC_CLIENT_ID=snag
OIDC_CLIENT_SECRET=<your client secret>
DEEPSEEK_API_KEY=<your DeepSeek key>          # optional; AI features stay off without it
SESSION_SECRET=$(openssl rand -hex 32)
APP_ENCRYPTION_KEY=$(openssl rand -hex 32)
DATABASE_URL=postgresql://snag:<password>@localhost:5432/snag   # your local Postgres
# RECORDINGS_DIR=./data/recordings            # optional; this is the code's default (gitignored)
```

Then:

```sh
bun run dev        # http://localhost:3000; the schema is created/migrated on boot
```

- Register `http://localhost:3000/auth/callback` (or your `OIDC_REDIRECT_URI`) at your OIDC
  provider.
- If your IdP requires HTTP Basic at the token endpoint instead of `client_secret_post` in the form
  body, set `OIDC_CLIENT_AUTH_METHOD=client_secret_basic`.
- Local recordings/screenshots are written to `./data/recordings/<sessionId>/{parts,media,shots}/`
  and logs to `./data/recordings/<sessionId>/logs/` by default (and in-flight uploads to
  `./data/recordings/.tus/`); `data/` is gitignored. Set `RECORDINGS_DIR` if you want another
  directory.

## Tests and build

```sh
bun run test                                     # unit tests (integration files are skipped without TEST_DATABASE_URL)
TEST_DATABASE_URL=postgresql://user:pw@localhost:5432/snag_test bun run test:integration
                                                 # opt-in DB/TUS/file-scoping/OAuth-MCP integration tests; needs a disposable Postgres
bun run lint
bun run build                                    # Nitro node-server build into .output/
bun run start                                    # node .output/server/index.mjs
```

## Self-hosted deployment

One Docker Compose stack (`docker-compose.yml`): the `app` container built from `Dockerfile`, a
small `db` (`postgres:17-alpine`) service, and named volumes for the database (`snag-db`) and
recordings (`snag-data`, mounted at `/data`, with `RECORDINGS_DIR=/data/recordings`). All
configuration is runtime environment variables; the compose file computes `DATABASE_URL` for the
bundled `db` (an explicit `DATABASE_URL` overrides it) and Coolify generates the DB password and app
secrets from `SERVICE_*` magic variables.

- Deployment guide (Coolify): [`docs/self-hosting/02-coolify.md`](docs/self-hosting/02-coolify.md)
- DeepSeek integration: [`docs/self-hosting/03-deepseek.md`](docs/self-hosting/03-deepseek.md)
- Architecture and data decision: [`docs/self-hosting/04-database-decision.md`](docs/self-hosting/04-database-decision.md)
- Supabase-free rewrite notes: [`docs/self-hosting/08-rewrite-notes.md`](docs/self-hosting/08-rewrite-notes.md)
- Session logs (ingest API, collector, shippers, redaction, clock): [`docs/session-logs.md`](docs/session-logs.md)
- MCP server (read-only QA access for AI agents): [`docs/self-hosting/09-mcp.md`](docs/self-hosting/09-mcp.md)

Local container run: `cp .env.example .env`, fill in the blank values, generate
`SESSION_SECRET` / `APP_ENCRYPTION_KEY` with `openssl rand -hex 32`, set `SERVICE_PASSWORD_DB` to a
local password, leave `DATABASE_URL` and `RECORDINGS_DIR` unset (compose provides them), add a
throwaway `compose.override.yml` with `ports: ["3000:3000"]`, then `docker compose up --build`.

## Built with

TanStack Start, TypeScript, React, Tailwind CSS, Postgres, openid-client, @tus/server, DeepSeek,
@modelcontextprotocol/sdk.
