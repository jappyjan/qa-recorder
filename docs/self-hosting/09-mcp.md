# 09 — MCP server (read-only QA access)

Snag exposes a small **read-only** Model Context Protocol (MCP) server so AI agents and MCP
clients can inspect your QA sessions, issues, transcripts, screenshots and media. No server
environment variable is needed: the endpoint is `/mcp` on the same domain as the app, and access is
controlled by per-user tokens created in the app.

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
| `get_media` | Media tracks with storage-relative `path` and an authenticated absolute `url` under `/api/files/...` |
| `get_screenshot` | A small screenshot as MCP image content plus a short description |

The server never exposes write/delete/export/send tools. Tool results contain only data owned by
the token's user (SQL is scoped through `sessions.user_id`), never `tracker_connections`,
encrypted keys, environment variables, raw filesystem paths or token hashes. Tool errors for
missing and non-owned sessions/issues/screenshots use the same safe `"Session not found"`,
`"Issue not found"` or `"Not found"` message.

IDs are UUIDs. Fields ending in `_ms` (`at_ms`, `duration_ms`, `start_ms`, `end_ms`, `ai_speech_ms`)
are milliseconds; `created_at`/`updated_at` are ISO 8601 strings.

## Creating and revoking tokens

1. Sign in to Snag and open **Settings → MCP access**.
2. Give the token a name (up to 100 characters), optionally choose an expiry — Settings offers
   30 days, 90 days (default), 1 year (365 days) or never; the server accepts any whole number of
   days from 1 to 365 — and create it.
3. Copy the token (`snag_mcp_…`) immediately. It is shown **only once**; only its SHA-256 hash and
   a short non-secret hint (for example `snag_mcp_ab12…`) are stored in `mcp_tokens`.
4. Revoke a token from the same section at any time. Revocation takes effect immediately for both
   `/mcp` and `/api/files`.

Tokens are read-only and least-privilege: a token can only read the data of the user who created
it. A user may have up to 20 active (non-revoked, unexpired) tokens; expired tokens do not count
toward the cap, but revoke unused ones before creating another. `last_used_at` is updated on
successful authentication. Expired or revoked tokens are rejected.

## Connecting an MCP client

### Option A — Streamable HTTP (direct)

If your client supports remote Streamable HTTP MCP servers, point it at:

```
https://<domain>/mcp
```

with the header:

```
Authorization: Bearer snag_mcp_...
```

The server is stateless: no session ID is issued and every POST is authenticated on its own. It
answers with JSON (`enableJsonResponse`), not an SSE stream. Raw POSTs must send
`Content-Type: application/json` and `Accept: application/json, text/event-stream` (the official SDK
Streamable HTTP client sends both; missing them gets `406` for `Accept` or `415` for `Content-Type`).
For example, a raw initialize with curl:

```sh
curl -sS https://snag.example.com/mcp \
  -H "Authorization: Bearer $SNAG_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```

Example OpenCode config matching the remote transport (check your client's schema for the exact key
names):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "snag": {
      "type": "remote",
      "url": "https://snag.example.com/mcp",
      "headers": {
        "Authorization": "Bearer snag_mcp_..."
      }
    }
  }
}
```

### Option B — stdio bridge (Claude Desktop, OpenCode local, etc.)

Many local clients only speak MCP over stdio. Snag ships a tiny Node bridge at
`src/mcp/stdio.mjs` (no extra dependencies) that reads newline-delimited JSON-RPC from stdin and
POSTs each message to Snag with your bearer token, writing JSON responses back as JSON lines.

Environment used by the bridge (local to the client process only):

| Variable | Meaning |
|---|---|
| `SNAG_MCP_URL` | Snag MCP endpoint, default `http://localhost:3000/mcp` |
| `SNAG_MCP_TOKEN` | The `snag_mcp_…` token created in Settings |

Run it manually from a Snag checkout (or point the client at the absolute path of `stdio.mjs`):

```sh
SNAG_MCP_URL=https://snag.example.com/mcp \
SNAG_MCP_TOKEN=snag_mcp_... \
node src/mcp/stdio.mjs
```

or from the repository:

```sh
SNAG_MCP_URL=https://snag.example.com/mcp SNAG_MCP_TOKEN=snag_mcp_... bun run mcp:stdio
```

The bridge forwards notifications and ignores `202`/empty responses, handles `text/event-stream`
responses if a proxy wraps them, returns a JSON-RPC error with the matching `id` on HTTP/network
failure, never prints the token or headers, and exits cleanly on stdin EOF.

Claude Desktop config (`claude_desktop_config.json` on macOS/Linux/Windows as appropriate):

```json
{
  "mcpServers": {
    "snag": {
      "command": "node",
      "args": ["/absolute/path/to/snag/src/mcp/stdio.mjs"],
      "env": {
        "SNAG_MCP_URL": "https://snag.example.com/mcp",
        "SNAG_MCP_TOKEN": "snag_mcp_..."
      }
    }
  }
}
```

OpenCode local config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "snag": {
      "type": "local",
      "command": ["node", "/absolute/path/to/snag/src/mcp/stdio.mjs"],
      "environment": {
        "SNAG_MCP_URL": "https://snag.example.com/mcp",
        "SNAG_MCP_TOKEN": "snag_mcp_..."
      },
      "enabled": true
    }
  }
}
```

Keep `SNAG_MCP_TOKEN` in the client's own configuration (or your secrets store); it is the same
kind of secret as the token shown in Snag Settings.

## Tool inputs and outputs

All tools accept only the arguments listed below. There is no `user_id` argument: the user identity
always comes from the authenticated Bearer token. Unknown arguments are ignored.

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
- `path` is storage-relative only (`<sessionId>/media/<name>`); `url` is the authenticated absolute
  URL (`<APP_URL>/api/files/<path>`, falling back to the request origin if `APP_URL` is unset).
- Recordings are never inlined by the tool. Fetch the `url` with the same Bearer token (see below).

### `get_screenshot`

- Input: `{ path: string }` where `path` is `<sessionId>/shots/<filename>` (take it from an issue,
  sighting or question `screenshot_path`).
- Output on success: MCP `image` content (`{ type: "image", data: <base64>, mimeType }`) plus a
  short text description (filename, session id, type, size).
- The folder must be `shots`, the session must belong to the token's user and the file must not be a
  symlink. Missing/non-owned/non-shot paths all return tool error `Not found`.
- Inline limit is 4 MiB. Larger images (or non-image files such as a PDF) are not inlined; the
  tool returns a message with the authenticated `/api/files/...` URL to fetch with the Bearer token.
  That URL is `<APP_URL>/api/files/<path>`, falling back to the request origin when `APP_URL` is
  unset (the same base used by `get_media`).

## Fetching files with a token

The normal browser file API at `/api/files/<sessionId>/(parts|media|shots)/<name>` continues to
work with the session cookie exactly as before. In addition, when there is no valid cookie,
`GET` and `HEAD` accept `Authorization: Bearer <mcp token>`:

```sh
curl -H "Authorization: Bearer $SNAG_MCP_TOKEN" \
  "https://snag.example.com/api/files/<sessionId>/media/video.webm"
```

- Only files in sessions belonging to the token's user are served; others return `404`.
- A valid token on `PUT`/`DELETE` returns `403` (tokens are read-only), and the file is not changed.
- Missing, invalid, expired or revoked tokens return `401`.
- TUS uploads at `/files` remain cookie-only and never accept MCP tokens.
- `Range` requests work as with cookies (video seeking).

## Security and limits

- **Auth:** every `/mcp` POST requires `Authorization: Bearer <token>`. Missing, malformed,
  expired, revoked or unknown tokens get `401` with `WWW-Authenticate: Bearer` and a generic JSON
  error body (no reason detail). Tokens are compared by SHA-256 hash in the database; raw tokens
  are never stored or logged.
- **Origin / DNS rebinding:** if an `Origin` header is present it must match the origin of
  `APP_URL` (or the request origin when `APP_URL` is unset); otherwise the request gets `403`.
  Requests without an `Origin` header (typical CLI/stdio clients) are allowed and still require the
  bearer token.
- **Methods:** `/mcp` is `POST` only; `GET`, `DELETE` and other methods return `405` with
  `Allow: POST`.
- **Body size and parse errors:** bodies over 1 MiB get `413`; malformed JSON gets `400` with a
  JSON-RPC parse error (`-32700`). Responses carry `Cache-Control: no-store`.
- **No secret leakage:** internal errors are logged server-side in short form (never with tokens or
  `Authorization` headers) and returned as a generic JSON-RPC internal error. MCP tools never read
  or return tracker connections, encrypted keys, environment variables, token hashes or raw
  filesystem paths. `DEEPSEEK_API_KEY` and `APP_ENCRYPTION_KEY` are not used by the MCP read path.
- **Least privilege:** only read-only tools exist in v1. Revoke tokens from Settings to cut off a
  client immediately.

## Tests

- Unit tests (`src/test/mcp.test.ts`, run by `bun run test`, no database): token format/hash/hint,
  bearer header parsing, origin checks, tool schema names/validation (no `user_id` input),
  HTTP 405/403/401 safety without DB, and the stdio bridge against a local HTTP server.
- Integration tests (`src/test/mcp.integration.test.ts`, run by
  `TEST_DATABASE_URL=postgresql://... bun run test:integration` alongside the data-layer tests):
  token lifecycle and hashing at rest, revoked/expired rejection, real Streamable HTTP
  initialize/tools/list/tools/call, per-user isolation across every tool, screenshot image content
  and size cap, media URLs, `/api/files` bearer read-only behavior, and secret-leak checks.
