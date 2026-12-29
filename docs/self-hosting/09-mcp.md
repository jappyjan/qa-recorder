# 09 — MCP server (read-only QA access via OAuth)

Snag exposes a small **read-only** Model Context Protocol (MCP) server so AI agents and MCP clients
can inspect your QA sessions, issues, transcripts, screenshots and media. Authentication is
**interactive OAuth** (MCP authorization spec, OAuth 2.1-style): there are no API tokens to copy.
Snag acts as the OAuth authorization server for its own MCP resource (`/mcp`) and delegates the
interactive sign-in step to its existing OIDC browser sign-in.

No new server environment variable is needed. The endpoint lives on the same origin as the app,
and `APP_URL` must equal that public origin (for OAuth metadata, redirects, the `/mcp` Origin check
and signed file URLs). Use HTTPS in production; redirect URIs may only use plain `http` on loopback
(`localhost`, `127.0.0.1`, `[::1]`).

## What it exposes

A Streamable HTTP endpoint at `https://<domain>/mcp` (POST only, stateless JSON responses) with
nine read-only tools:

| Tool | What it returns |
|---|---|
| `list_sessions` | Sessions with title, brief, status, surface, language, duration, summary, open/total issue counts and timestamps |
| `get_session` | One session's metadata, summary, AI usage (`ai_checks`, `ai_input_tokens`, `ai_output_tokens`, `ai_speech_ms`, `ai_cost_usd`) and counts of issues, open issues, sightings, questions, markers, transcript segments and media |
| `get_issues` | Issues (with nested sightings) including description, steps, expected, actual, notes, type, severity, source, status, merge link, confidence, `at_ms`, region, screenshot path and quote |
| `get_sightings` | Individual sightings (where/when an issue was again mentioned or seen) |
| `get_questions` | AI confirmation questions with candidate data, status, answer and linked issue |
| `get_markers` | Timeline markers (`at_ms`, note) for a session |
| `get_transcript` | Transcript segments, searchable and filterable by millisecond range |
| `get_media` | Media tracks with storage-relative `path` and a short-lived signed `url` under `/api/files/...` |
| `get_screenshot` | A small screenshot as MCP image content plus a short description |

The server never exposes write/delete/export/send tools. Tool results contain only data owned by
the signed-in Snag user who approved the connection (SQL is scoped through `sessions.user_id`),
never other users' data, `tracker_connections`, encrypted keys, environment variables, raw
filesystem paths or token hashes. Tool errors for missing and non-owned
sessions/issues/screenshots use the same safe `"Session not found"`, `"Issue not found"` or
`"Not found"` message.

IDs are UUIDs. Fields ending in `_ms` (`at_ms`, `duration_ms`, `start_ms`, `end_ms`, `ai_speech_ms`)
are milliseconds; `created_at`/`updated_at` are ISO 8601 strings.

## Connecting an MCP client (interactive OAuth)

Point an OAuth-capable MCP client at:

```
https://<domain>/mcp
```

On first use the client discovers Snag's OAuth metadata, registers itself, opens a browser to
Snag's consent page, and waits for the redirect back to its own callback. On that page:

1. If you are not signed in, Snag redirects to its normal OIDC sign-in and returns you to the
   consent page afterwards.
2. Review the client name, the redirect host and the read-only scope (`snag:read`), then click
   **Allow** (or **Deny**).
3. The client receives an access token and refresh token automatically; nothing needs to be copied.

The client keeps its own OAuth tokens. Snag stores only their SHA-256 hashes; access tokens last
1 hour, refresh tokens last 30 days and rotate on every refresh. You can see connected apps and
revoke them at any time in **Settings → MCP access** (see below).

### Remote Streamable HTTP clients

Clients that support remote Streamable HTTP with OAuth work directly against
`https://<domain>/mcp`, e.g. OpenCode (check your client's schema for exact key names):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "snag": {
      "type": "remote",
      "url": "https://snag.example.com/mcp"
    }
  }
}
```

### Stdio-only clients (Claude Desktop, etc.)

Clients that only speak MCP over stdio need an external OAuth-capable stdio bridge. Use
[`mcp-remote`](https://www.npmjs.com/package/mcp-remote) to connect them to Snag:

```sh
npx -y mcp-remote https://snag.example.com/mcp
```

Claude Desktop config (`claude_desktop_config.json` on macOS/Linux/Windows as appropriate):

```json
{
  "mcpServers": {
    "snag": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://snag.example.com/mcp"]
    }
  }
}
```

OpenCode local config using the same bridge:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "snag": {
      "type": "local",
      "command": ["npx", "-y", "mcp-remote", "https://snag.example.com/mcp"],
      "enabled": true
    }
  }
}
```

The bridge opens the browser for Snag sign-in/consent the first time and stores its OAuth tokens
locally. There is no Snag token environment variable and no `stdio` script in this repository.

### Raw HTTP

The `/mcp` endpoint is stateless Streamable HTTP: no session ID is issued and every POST is
authenticated with `Authorization: Bearer <oauth access token>`. It answers with JSON
(`enableJsonResponse`), not an SSE stream. Raw POSTs must send `Content-Type: application/json` and
`Accept: application/json, text/event-stream` (the official SDK Streamable HTTP client sends both;
missing them gets `406` for `Accept` or `415` for `Content-Type`).

`/mcp` POSTs without a valid access token return `401` with:

```
WWW-Authenticate: Bearer resource_metadata="https://<domain>/.well-known/oauth-protected-resource"
```

## OAuth endpoints and metadata

All OAuth/metadata routes are handled in `src/server.ts` before SSR, return `Cache-Control: no-store`
(token responses also `Pragma: no-cache`), and need no Snag session cookie except `/oauth/authorize`.

| Endpoint | Behaviour |
|---|---|
| `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` | Protected resource metadata: `resource` = `<base>/mcp`, `authorization_servers` = `[<base>]`, `scopes_supported` = `["snag:read"]`, `bearer_methods_supported` = `["header"]`, `resource_name` = `"Snag"` |
| `GET /.well-known/oauth-authorization-server` and `GET /.well-known/oauth-authorization-server/mcp` | Authorization server metadata: issuer, `authorization_endpoint` `/oauth/authorize`, `token_endpoint` `/oauth/token`, `registration_endpoint` `/oauth/register`, `revocation_endpoint` `/oauth/revoke`, response/grant types, `token_endpoint_auth_methods_supported: ["none"]`, `code_challenge_methods_supported: ["S256"]`, `scopes_supported: ["snag:read"]` |
| `POST /oauth/register` | Dynamic client registration (RFC 7591) for **public** clients: JSON body ≤ 16 KiB, 1–5 absolute `redirect_uris` (https anywhere, http only on loopback; no fragments or credentials), optional `client_name` (trimmed, fallback `MCP client`, max 100 chars). Always public PKCE: returns `client_id` (`snag_oauth_…`), `client_id_issued_at`, `client_name`, `redirect_uris`, `grant_types: ["authorization_code","refresh_token"]`, `response_types: ["code"]`, `token_endpoint_auth_method: "none"`. No client secrets are accepted, stored or returned. Registration prunes unused clients older than 1 hour, caps the table at 200 clients, and returns `429` `{ "error": "temporarily_unavailable", ... }` with `Retry-After` when full. |
| `GET /oauth/authorize` | Validates client + exact registered `redirect_uri` first (unknown client/unregistered redirect → 400 HTML error page, never redirects). Then validates `response_type=code`, mandatory `code_challenge` + `code_challenge_method=S256`, `scope` (`snag:read` only), optional `resource` (must equal `<base>/mcp`), optional `state`. Invalid post-validation params redirect back with OAuth `error`. Requires the Snag session cookie; otherwise 302 to `/auth/login?next=<encoded authorize URL>`. Renders the escaped HTML consent page with Allow/Deny and a signed consent token (HS256, `SESSION_SECRET`, 10 min). |
| `POST /oauth/authorize` | Form (`application/x-www-form-urlencoded`, ≤ 16 KiB) with `consent_token` + `decision=allow|deny`. Requires the matching signed-in user. `allow` issues a single-use authorization code and redirects to the registered redirect URI with `code` + `state`; `deny` redirects with `error=access_denied` + `state`. |
| `POST /oauth/token` | Form ≤ 32 KiB, public `client_id` in the body. `grant_type=authorization_code` requires `code`, exact `redirect_uri` and `code_verifier` (PKCE S256, verifier 43–128 unreserved chars); codes are single-use, 5 min. `grant_type=refresh_token` requires `refresh_token`; rotates the refresh token (old one is revoked and rejected) and issues a new access + refresh pair; optional `scope` must stay `snag:read`. If `resource` is present on either grant it must equal `<base>/mcp` (RFC 8707), otherwise `400 invalid_target`. Presenting an already-revoked refresh token revokes the whole active token family for that user + client and returns `invalid_grant`. |
| `POST /oauth/revoke` | RFC 7009 form `token`, optional `token_type_hint` / `client_id`. Revoking a **refresh** token revokes all active access + refresh tokens for that user + client (grant-wide, RFC 7009 §2.1 style); revoking an **access** token revokes only that token hash (scoped by `client_id` when given). Unknown tokens or a mismatched `client_id` are a `200 {}` no-op (never leaks existence); missing `token` is `400`. |

Lifetimes and storage:

- Authorization codes: 5 minutes, single-use, stored as SHA-256 hash.
- Access tokens: 1 hour (`expires_in: 3600`), prefix `snag_oa_at_`, stored as SHA-256 hash; `last_used_at` updated on successful auth.
- Refresh tokens: 30 days, prefix `snag_oa_rt_`, stored as SHA-256 hash; rotated on every refresh. Rotation preserves the original authorization time (`authorized_at`), so Settings does not reset the authorized date when a token refreshes.
- Every issued code/token is opaque `snag_oa_*` + 32 random bytes base64url and returned to the client once; no raw value is ever stored in Postgres or logged.
- Expiry and revocation are checked in SQL (`revoked_at IS NULL AND expires_at > now()`). All token-state mutations and revocations for a user + client are serialized inside one transaction with a per-grant advisory lock.
- **Refresh reuse detection:** replaying an already-revoked refresh token returns `invalid_grant` and revokes all currently active access + refresh tokens for that user + client. The client must start a fresh authorization.
- **Maintenance / cleanup:** an hourly sweep (`pruneOAuthData()`, also run once at boot) deletes authorization codes expired more than 1 day ago, access tokens expired more than 30 days ago, refresh tokens expired or revoked more than 30 days ago, and unused clients older than 1 day that have no codes/tokens (reference checks before deleting; referenced tokens are never cascade-deleted). Clients are capped at 200; registration also prunes unused clients older than 1 hour before counting.

## Managing connected apps

**Settings → MCP access** lists each OAuth application with any active (non-revoked, unexpired)
refresh token **or** active access token for your account: client name, when you authorized it
(preserved across refresh rotations), last use, and the latest refresh-token expiry (`null` if only
an access token is still active). No token values or hashes are shown.

**Revoke** removes that connection immediately: all active access + refresh tokens for your account
and that client are revoked, and any unused authorization codes for it are invalidated. Revoking an
already-revoked own connection still returns success (idempotent) while rows remain; another user's
connection is never affected (`false`). The client can reconnect later by starting the OAuth flow
again.

## Tool inputs and outputs

All tools accept only the arguments listed below. There is no `user_id` argument: the user identity
always comes from the OAuth access token. Unknown arguments are ignored.

### `list_sessions`

- Input: `{ query?: string, status?: "recording" | "processing" | "ready", limit?: 1..50 (default 20), offset?: >=0 (default 0), order?: "newest" | "oldest" (default "newest") }`
- `query` is a literal text search over title, brief and summary (wildcards `%`/`_` are matched
  literally).
- Output: `{ total, sessions: [{ id, title, brief, status, surface, language, duration_ms, summary, open_issues, issue_count, created_at, updated_at }] }`

### `get_session`

- Input: `{ session_id: uuid }`
- Output: `{ id, title, brief, status, surface, language, duration_ms, summary, ai_checks, ai_input_tokens, ai_output_tokens, ai_speech_ms, ai_cost_usd, created_at, updated_at, counts: { issues, open_issues, sightings, questions, markers, transcript_segments, media } }`
- Non-owned or missing session → tool error `Session not found`.

### `get_issues`

- Input: `{ session_id?: uuid, status?: "open" | "dismissed" | "merged", type?: "visual" | "functional" | "content" | "performance" | "sound" | "frustration" | "suggestion" | "other", severity?: "critical" | "high" | "medium" | "low", query?: string, limit?: 1..100 (default 50), offset?: >=0 (default 0) }`
- `query` searches title, description, steps, expected, actual, notes and quote literally.
- Output: `{ total, issues: [{ id, session_id, session_title, title, description, steps, expected, actual, notes, type, severity, source, status, merged_into, confidence, at_ms, region, screenshot_path, quote, created_at, updated_at, sightings: [...] }] }`
- When `session_id` is supplied and not owned → tool error `Session not found`.

### `get_sightings`

- Input: `{ session_id?: uuid, issue_id?: uuid, source?: "user" | "speech" | "picture", limit?: 1..200 (default 100), offset?: >=0 (default 0) }`
- Output: `{ total, sightings: [{ id, session_id, issue_id, source, at_ms, quote, note, region, screenshot_path, created_at }] }`
- Non-owned `session_id`/`issue_id` → `Session not found` / `Issue not found`.

### `get_questions`

- Input: `{ session_id: uuid, status?: "open" | "skipped" | "yes" | "no", limit?: 1..200 (default 100), offset?: >=0 (default 0) }`
- Output: `{ total, questions: [{ id, session_id, question, candidate, at_ms, region, screenshot_path, status, answer, issue_id, created_at }] }`

### `get_markers`

- Input: `{ session_id: uuid, limit?: 1..200 (default 200), offset?: >=0 (default 0) }`
- Output: `{ total, markers: [{ id, session_id, at_ms, note, created_at }] }`

### `get_transcript`

- Input: `{ session_id: uuid, query?: string, start_ms?: >=0, end_ms?: >=0, limit?: 1..500 (default 200), offset?: >=0 (default 0) }`
- `query` is a literal search over segment text. `start_ms`/`end_ms` select segments overlapping
  that millisecond range.
- Output: `{ total, segments: [{ id, session_id, start_ms, end_ms, text, created_at }], truncated }`
  where `truncated` is `true` when more segments exist after this page.

### `get_media`

- Input: `{ session_id: uuid }`
- Output: `{ media: [{ id, track, kind, label, path, url, mime_type, size_bytes, duration_ms, created_at }] }`
- `path` is storage-relative only (`<sessionId>/media/<name>`); `url` is a **short-lived signed**
  absolute URL (`<APP_URL>/api/files/<path>?expires=<epoch>&sig=<hmac>`, valid for 1 hour, falling
  back to the request origin if `APP_URL` is unset). The HMAC-SHA256 signature is bound to that exact
  path and expiry using `SESSION_SECRET`.
- Recordings are never inlined by the tool. Fetch the signed `url` with `GET`/`HEAD` without any
  extra header while it is valid; the OAuth Bearer token is also accepted on `/api/files/...`.
- A signed URL is issued only after the ownership check, so a non-owned session returns a safe tool
  error and no URL.

### `get_screenshot`

- Input: `{ path: string }` where `path` is `<sessionId>/shots/<filename>` (take it from an issue,
  sighting or question `screenshot_path`).
- Output on success: MCP `image` content (`{ type: "image", data: <base64>, mimeType }`) plus a
  short text description (filename, session id, type, size).
- The folder must be `shots`, the session must belong to the connected user and the file must not be
  a symlink. Missing/non-owned/non-shot paths all return tool error `Not found`.
- Inline limit is 4 MiB. Larger images (or non-image files such as a PDF) are not inlined; the tool
  returns a message with a **short-lived signed** `/api/files/...?expires=...&sig=...` URL (valid
  1 hour, same `<APP_URL>` fallback as `get_media`) to fetch directly.

## Fetching files

The normal browser file API at `/api/files/<sessionId>/(parts|media|shots)/<name>` continues to
work with the session cookie exactly as before. Without a valid cookie it also accepts:

- **Short-lived signed URL** (`?expires=<epoch>&sig=<signature>`, issued by `get_media` /
  `get_screenshot`): `GET`/`HEAD` only, valid 1 hour for that exact path. Tampered paths, altered
  signatures or expired links return `401`. `PUT`/`DELETE` with a signed URL returns `403`.
- **OAuth bearer token** (`Authorization: Bearer <access token>`): `GET`/`HEAD` only, scoped to the
  token's user. Non-owned files return `404`; missing, invalid, expired or revoked tokens return
  `401` with `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`.
  A valid token on `PUT`/`DELETE` returns `403` and never mutates the file.
- **TUS uploads** at `/files` remain cookie-only and never accept OAuth tokens or signed URLs.
- `Range` requests work as with cookies (video seeking).

## Security and limits

- **Auth:** `/mcp` and `/api/files` bearer access require an OAuth access token issued through the
  interactive authorization-code + PKCE flow. Tokens are compared by SHA-256 hash in Postgres; raw
  values are never stored or logged.
- **PKCE / redirects:** S256 mandatory for every authorization request and token exchange. Client
  redirect URIs are registered exactly and validated (https anywhere, http only on loopback, no
  fragments or credentials, at most 5). Unknown clients or unregistered redirect URIs get a 400 HTML
  error page and are never redirected to. Dynamic registration is capped at 200 clients with
  pruning and `429 temporarily_unavailable` + `Retry-After` at the cap; the authorization and token
  endpoints validate the RFC 8707 `resource` parameter against `<base>/mcp` (`invalid_target`).
- **Consent & sign-in:** `/oauth/authorize` requires the Snag session cookie (OIDC sign-in). The
  post-login `next` target only accepts a same-origin relative path to `/oauth/authorize` (no open
  redirect). Consent POSTs verify the signed consent JWT (10 min expiry), the signed-in user matches
  the token's user, the client/redirect are still registered, and (when present) the Origin matches
  the app origin. Consent pages are HTML-escaped, `Cache-Control: no-store`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, with a restrictive CSP that
  allows inline styles only and no scripts.
- **Origin / DNS rebinding:** if an `Origin` header is present on `/mcp`, it must match the origin of
  `APP_URL` (or the request origin when unset); otherwise `403`. Requests without an `Origin` header
  (typical CLI/stdio clients) are allowed and still require the Bearer token.
- **Methods & body limits:** `/mcp` is `POST` only (`GET`/`DELETE` → `405`, `Allow: POST`), bodies
  over 1 MiB → `413`, malformed JSON → `400` JSON-RPC parse error. DCR body ≤ 16 KiB; authorize
  form ≤ 16 KiB; token/revoke form ≤ 32 KiB. Responses carry `Cache-Control: no-store`.
- **No secret leakage:** internal errors are logged server-side in short form (never with tokens,
  consent JWTs or `Authorization` headers) and returned as generic errors. MCP tools never read or
  return tracker connections, encrypted keys, environment variables, token hashes or raw filesystem
  paths. `DEEPSEEK_API_KEY` and `APP_ENCRYPTION_KEY` are not used by the MCP read path.
- **Least privilege:** only read-only tools exist in v1 and only the `snag:read` scope is issued.
  Revoking a connection in Settings invalidates its access and refresh tokens immediately.

## Tests

- Unit tests (`src/test/mcp.test.ts`, run by `bun run test`, no database): OAuth primitives and
  hashing, PKCE S256, redirect URI + DCR validation, safe post-login `next`, consent JWT
  sign/verify, HTML escaping, bearer parsing, metadata shape, signed file URL sign/verify/expiry/
  tamper, plus database-free OAuth/MCP HTTP error safety.
- Integration tests (`src/test/mcp.integration.test.ts`, run by
  `TEST_DATABASE_URL=postgresql://... bun run test:integration` alongside the data-layer tests):
  metadata endpoints, DCR validation/registration, authorize redirect/consent escaping/deny,
  PKCE code exchange + replay rejection, hashed-at-rest tokens, refresh rotation and reuse
  rejection, expiry/revocation, refresh-reuse family revocation, concurrent revoke/refresh
  serialization, `/oauth/revoke` semantics, dynamic-registration cap/pruning and `pruneOAuthData()`,
  RFC 8707 `resource` validation, real Streamable HTTP MCP client tools/list and tools/call,
  per-user isolation across every tool, signed media/screenshot URLs and tamper/expiry rejection,
  `/api/files` read-only OAuth + signed URL behavior, Settings connections list/revoke scoping
  (including access-only connections and idempotent owner revoke), and secret-leak checks.
