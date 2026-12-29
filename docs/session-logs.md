# Session logs

Snag can attach application and browser logs to a recording session. Logs are stored next to the
session's recording on `RECORDINGS_DIR` and are deleted with the session. There is no automatic
retention sweep and no extra environment variable.

Phase 1 provides the ingest API, per-session tokens, storage, redaction and recording-clock
alignment. Phase 2 adds the review UI (Logs tab, timeline ticks, exports, token management and
linked log excerpts on issues). Phase 3 adds opt-in, bounded, redacted AI log context with a
preview (see [AI log context](#ai-log-context-phase-3-opt-in-default-off)).

## Quick start

1. Create a **write-only ingest token** for a session from the session's **Logs → Tokens** dialog
   (the server functions are `createIngestToken`, `listIngestTokens`, `revokeIngestToken` and
   `rotateIngestToken` in `src/lib/log.functions.ts`). The plaintext token is shown **once** and
   only its SHA-256 hash is stored. Tokens are scoped to one session, can be listed/revoked
   independently and can be rotated.
2. Point a collector or shipper at the ingest endpoint:

   ```text
   POST <APP_URL>/api/ingest/<token>
   POST <APP_URL>/api/ingest/<token>/<source>
   ```

   `source` is one of `browser`, `server`, `network`, `custom` (defaults to `custom`; an event's
   own `source` wins when valid). You can also omit the token from the URL and send it in a header
   (recommended behind proxies — see [Token security](#token-security-and-cors)):

   ```text
   POST <APP_URL>/api/ingest
   Authorization: Bearer <token>
   # or: X-Snag-Ingest-Key: <token>
   ```

   Optional source override when the token is sent in a header: `X-Snag-Source: server` or
   `?source=server`.

3. Send NDJSON (`Content-Type: application/x-ndjson`, one event object per line) or JSON
   (`Content-Type: application/json`, a single object or an array of events):

   ```json
   {"ts":"2026-12-29T10:15:30.123Z","level":"error","source":"browser","message":"Checkout failed","attrs":{"status":500,"url":"https://app.example/checkout"}}
   {"ts":1798452930456,"level":"info","message":"Retry started","attrs":{"attempt":2}}
   ```

`ts` is an ISO-8601 timestamp string or epoch milliseconds. `level` is normalized to
`error`/`warn`/`info`/`debug`; `message` is required (string, number or boolean); `attrs` is an
optional object. Unknown top-level fields are ignored and a client-supplied `atMs` is **never**
trusted.

## API

### `POST /api/ingest` (or `/api/ingest/<token>[/<source>]`)

Headers:

| Header                                | Notes                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `Content-Type`                        | `application/x-ndjson`, `application/ndjson` or `application/json` (required). |
| `Authorization` / `X-Snag-Ingest-Key` | Alternative to the token in the path.                                          |
| `X-Snag-Source`                       | Optional `browser` \| `server` \| `network` \| `custom`.                       |
| `Content-Encoding: gzip`              | Optional; the decompressed body is capped too.                                 |

Response (`202 Accepted`, JSON body kept):

```json
{
  "ok": true,
  "accepted": 12,
  "rejected": 1,
  "chunkId": "6f0…",
  "bytes": 2140,
  "chunkPath": "<sessionId>/logs/browser-6f0….ndjson"
}
```

`rejected` counts invalid lines/events (bad JSON, bad `ts`, missing message, non-object). Accepted
events are written as one NDJSON chunk; if none are accepted no file or metadata row is written
(the response is still `202` with `accepted: 0`). Request-level failures use clear status codes:
`400` bad body/JSON/path/source, `401` missing, unknown, revoked or deleted-session token (also
when a session disappears between auth and reservation), `405` wrong method, `413`
body/decompression/line count/line length/quota exceeded, `415` unsupported content type/encoding,
`429` rate limited (with `Retry-After`), `500` unexpected error (generic message).

### `GET /api/ingest/<token>/clock` (or `GET /api/ingest` with a token header)

Read-only, token-scoped view of the session clock for collectors that want to align locally:
`{ ok, hasClock, clock: { startedAt, stoppedAt, pauses } | null, serverTime, nowAtMs }`.
`Cache-Control: no-store`. No session title, owner or other data is returned.

### CORS

All `/api/ingest*` responses include `Access-Control-Allow-Origin: *` (no credentials).
`OPTIONS` answers `204` with `Access-Control-Allow-Methods: GET, POST, OPTIONS`,
`Access-Control-Allow-Headers: Authorization, Content-Type, X-Snag-Ingest-Key, X-Snag-Source, Content-Encoding`
and `Access-Control-Max-Age: 600`.

## Browser collector

`public/collector.js` is a dependency-free collector (no build step). Load it with attributes
(auto-init):

```html
<script
  src="https://snag.example/collector.js"
  data-snag-endpoint="https://snag.example/api/ingest/<token>"
  data-snag-source="browser"
></script>
```

Or pass the token as an Authorization header so it does not appear in URL/proxy logs:

```html
<script
  src="https://snag.example/collector.js"
  data-snag-endpoint="https://snag.example/api/ingest"
  data-snag-token="<token>"
  data-snag-source="browser"
></script>
```

Or initialize manually:

```html
<script src="https://snag.example/collector.js"></script>
<script>
  SnagLogs.init({
    endpoint: "https://snag.example/api/ingest",
    token: "<token>",
    source: "browser",
    // optional: batchIntervalMs: 5000, maxBuffer: 300, maxBatch: 50, includeQuery: false,
    // captureConsole: true, captureErrors: true, captureFetch: true, captureXhr: true
  });
  SnagLogs.info("checkout started", { cart: 3 });
  SnagLogs.flush();
</script>
```

What it captures:

- `console.error/warn/info/log/debug` (wrapped, original methods still run; exceptions in the
  collector never break page logging).
- `window` `error` events and `unhandledrejection`.
- `fetch` and `XMLHttpRequest`: method, sanitized URL, status, `durationMs`, ok/failed. **Never**
  request/response bodies or request headers. URLs have their query string stripped by default
  (`includeQuery: true` opts in; the server still redacts secrets).
- Requests to the ingest endpoint itself are ignored to avoid recursion.
- Batches every 5 s (`batchIntervalMs`), flushes with `keepalive` fetch on page hide/unload
  (`navigator.sendBeacon` is used on unload when no Authorization header is configured), and keeps
  a bounded offline queue in `localStorage` (`snag_logs_queue_v1`, default last 150 events) with
  exponential retry backoff. The token is never written to `localStorage` by the script.

A static demo page lives at `/collector-demo.html`; fill in the form (the token field is a masked
password input). It keeps values **in memory only** (no `localStorage` persistence), strips any
`endpoint`/`token`/`source` query parameters from the address bar with `history.replaceState`
after reading them once, and has buttons for sample logs, thrown errors, unhandled rejections,
failing fetches, XHR and manual flush. Do not share links containing tokens or recommend `?token=`
URLs; prefer pasting the token from **Logs → Tokens**.

## Server shippers

### curl

```sh
# NDJSON
curl -sS -X POST "https://snag.example/api/ingest/<token>/server" \
  -H "Content-Type: application/x-ndjson" \
  --data-binary @- <<'EOF'
{"ts":"2026-12-29T10:15:30.123Z","level":"error","message":"Payment provider timeout","attrs":{"provider":"stripe","status":504}}
{"ts":"2026-12-29T10:15:31.000Z","level":"info","message":"Retry scheduled","attrs":{"attempt":1}}
EOF

# JSON object/array, token in a header (no token in URL)
curl -sS -X POST "https://snag.example/api/ingest" \
  -H "Authorization: Bearer <token>" \
  -H "X-Snag-Source: server" \
  -H "Content-Type: application/json" \
  -d '[{"ts":1798452930456,"level":"warn","message":"Slow query","attrs":{"ms":1420}}]'

# gzip NDJSON
gzip -c app.ndjson | curl -sS -X POST "https://snag.example/api/ingest" \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/x-ndjson" \
  -H "Content-Encoding: gzip" --data-binary @-
```

### Node ship (no dependencies, Node 18+)

```js
// snag-ship.mjs — forward NDJSON lines from stdin or a file.
const endpoint = process.env.SNAG_ENDPOINT ?? "https://snag.example/api/ingest";
const token = process.env.SNAG_INGEST_TOKEN; // keep out of source control
let buffer = [];

function eventFromRecord(record) {
  // Adapt your logger's shape to Snag's event contract here.
  return {
    ts: record.time ?? record.ts ?? new Date().toISOString(),
    level: record.level ?? "info",
    source: "server",
    message: typeof record.msg === "string" ? record.msg : JSON.stringify(record.message ?? record),
    attrs: record.attrs ?? record.fields ?? { logger: record.name },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendBatch(batch) {
  const body = batch.map((event) => JSON.stringify(event)).join("\n") + "\n";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-ndjson", Authorization: `Bearer ${token}` },
      body,
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Drains every queued batch; on failure keeps the queue and retries until sent.
async function flushAll() {
  while (buffer.length > 0) {
    const batch = buffer.slice(0, 200);
    const ok = await sendBatch(batch);
    if (!ok) {
      await delay(2000);
      return false;
    }
    buffer.splice(0, batch.length);
  }
  return true;
}

let pending = "";
let draining = false;
function scheduleDrain() {
  if (draining || buffer.length === 0) return;
  draining = true;
  flushAll()
    .then((ok) => {
      draining = false;
      if (!ok)
        setTimeout(scheduleDrain, 2000); // keeps retrying failed batches
      else if (buffer.length >= 200) scheduleDrain();
    })
    .catch(() => {
      draining = false;
      setTimeout(scheduleDrain, 2000);
    });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let index;
  while ((index = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, index).trim();
    pending = pending.slice(index + 1);
    if (!line) continue;
    try {
      buffer.push(eventFromRecord(JSON.parse(line)));
    } catch {
      buffer.push({ ts: new Date().toISOString(), level: "info", source: "server", message: line });
    }
  }
  if (buffer.length >= 200) scheduleDrain();
});
process.stdin.on("end", async () => {
  while (!(await flushAll())) await delay(2000);
});
```

### Vector

Vector's `http` sink sends newline-delimited JSON when framed that way; map fields to Snag's
event shape with a VRL transform first:

```toml
[sources.app]
type = "file"
include = ["/var/log/app/*.json"]

[transforms.snag_shape]
type = "remap"
inputs = ["app"]
source = '''
. = {
  "ts": .timestamp,
  "level": downcase(string(.level) ?? "info"),
  "source": "server",
  "message": string(.message) ?? string(.msg) ?? encode_json(.),
  "attrs": object(.attrs) ?? {}
}
'''

[sinks.snag]
type = "http"
inputs = ["snag_shape"]
uri = "https://snag.example/api/ingest"
method = "post"
framing.method = "newline_delimited"
encoding.codec = "json"
request.headers.Authorization = "Bearer ${SNAG_INGEST_TOKEN}"
request.headers.X-Snag-Source = "server"
batch.max_events = 200
```

### Fluent Bit

Raw tail records are **not** in Snag's event shape, so map each record with a Lua filter before
sending (adjust field names to your logger):

```lua
-- /etc/fluent-bit/snag_shape.lua
local cjson = require("cjson")

function shape(tag, timestamp, record)
    local attrs = record.attrs or record.fields
    if type(attrs) ~= "table" then attrs = {} end
    local message = record.message or record.msg
    if type(message) ~= "string" then message = cjson.encode(message or record) end
    local ts = record.ts or record.time
    if type(ts) == "number" then ts = os.date("!%Y-%m-%dT%H:%M:%SZ", math.floor(ts)) end
    local level = tostring(record.level or record.severity or "info"):lower()
    return 1, timestamp, {
        ts = ts or os.date("!%Y-%m-%dT%H:%M:%SZ", timestamp),
        level = level,
        source = "server",
        message = message,
        attrs = attrs,
    }
end
```

```ini
[SERVICE]
    Flush        1
    Log_Level    info

[INPUT]
    Name    tail
    Path    /var/log/app/*.jsonl
    Parser  json
    Tag     app

[FILTER]
    Name    lua
    Match   app
    script  /etc/fluent-bit/snag_shape.lua
    call    shape

[OUTPUT]
    Name            http
    Match           app
    Host            snag.example
    Port            443
    TLS             On
    URI             /api/ingest
    Format          json
    Header          Authorization Bearer ${SNAG_INGEST_TOKEN}
    Header          X-Snag-Source server
```

With `Format json`, Fluent Bit sends a JSON array and `Content-Type: application/json`; Snag
accepts that as a batch of events. If your Fluent Bit version emits newline-delimited records,
use `Format json_lines` with `Header Content-Type application/x-ndjson` and the same shaped
records. Do not use `json_stream` (it is not NDJSON and sets the wrong content type).

### OpenTelemetry Collector

The OTel Collector has no native exporter for this generic NDJSON contract. The reliable pattern
is to keep OTel's pipeline and add a tiny bridge at the edge:

```yaml
# otel-collector.yaml — turn OTel logs into line-delimited JSON, then
# ship each NDJSON line with the Node example above (or via Fluent Bit forward).
receivers:
  filelog:
    include: ["/var/log/app/*.log"]
    operators:
      - type: json_parser
        timestamp:
          parse_from: attributes.time
          layout: "%Y-%m-%dT%H:%M:%S.%LZ"
exporters:
  file:
    path: /var/log/otel/snag.ndjson
    format: json
service:
  pipelines:
    logs:
      receivers: [filelog]
      exporters: [file]
```

Then run the Node ship script (or a small processor) on `/var/log/otel/snag.ndjson` to map each
record's `body`/`severity_text`/`timestamp` to `{ ts, level, message, attrs }` and POST to Snag. For
OTLP-native services (`opentelemetry-logs` SDK), register a small OTLP HTTP receiver/sidecar that
converts `resourceLogs[].scopeLogs[].logRecords[]` to Snag events — Snag intentionally does not
implement an OTLP endpoint in Phase 1.

### Sentry / GlitchTip-style bridge

Sentry and GlitchTip webhooks/alerts send their own event payload; bridge them with a tiny HTTP
receiver that maps to Snag:

```js
// sentry-bridge.mjs — receives a Sentry/GlitchTip webhook POST and forwards one Snag event.
import http from "node:http";

const SNAG_ENDPOINT = process.env.SNAG_ENDPOINT ?? "https://snag.example/api/ingest";
const SNAG_TOKEN = process.env.SNAG_INGEST_TOKEN;

const server = http.createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    return res.writeHead(400).end();
  }
  const event = payload.data?.event ?? payload.event ?? payload;
  const message =
    event.message ??
    event.logentry?.formatted ??
    event.exception?.values?.[0]?.value ??
    "Sentry event";
  const level = String(event.level ?? event.severity ?? "error").toLowerCase();
  const snagEvent = {
    ts: event.datetime ?? event.timestamp ?? new Date().toISOString(),
    level: level === "fatal" ? "error" : level,
    source: "custom",
    message,
    attrs: {
      project: payload.project ?? payload.project_name,
      environment: event.environment,
      release: event.release,
      url: event.request?.url,
      transaction: event.transaction,
      eventId: event.event_id ?? event.id,
    },
  };
  await fetch(SNAG_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-ndjson",
      Authorization: `Bearer ${SNAG_TOKEN}`,
      "X-Snag-Source": "custom",
    },
    body: JSON.stringify(snagEvent) + "\n",
  }).catch(() => undefined);
  res.writeHead(202).end("queued");
});
server.listen(8787);
```

Never forward raw Sentry request/response bodies or headers; Snag strips the common ones anyway.

## Recording clock and `at_ms`

The recorder persists a per-session wall clock (`session_clock`): `started_at` (wall time when
recording started), `pauses` (`[{ pausedAt, resumedAt }]` wall times) and optional `stopped_at`.
It is saved in the browser's IndexedDB with the recording (clock updates use one readwrite
transaction) and persisted to the server on start, pause, resume and stop, and again by
finalise/crash recovery. Persistence is serialized in call order in the controller and the stop
clock is awaited immediately after `clock.stop()` before slow recorder/finalise/status work.
Migration `0007_session_clock_revision` adds a monotonic `session_clock.revision`; each client
write carries its revision and the server rejects stale revisions (`WHERE revision < incoming`),
so an older pause/resume snapshot cannot overwrite a newer stop clock.

For each accepted event Snag stores the original event `ts` (normalized ISO-8601) and computes
`atMs` server-side:

- before `startedAt` ⇒ `null`
- inside a pause interval or before an open pause resumes ⇒ `null`
- after `stoppedAt` ⇒ `null`
- otherwise `round(ts − startedAt − paused time before ts)`, clamped at 0

`atMs` is therefore a position in the recording/video timeline, not wall time. If the clock row
does not exist yet (e.g. a collector sends before the recorder has persisted its clock, or a very
old session), `atMs` is stored as `null` (unknown) and `log_chunks.first_at_ms`/`last_at_ms` are
`null`; `GET /api/ingest/<token>/clock` reports `hasClock: false`. Finalise/recovery persists the
clock so events ingested later map normally. If a crashed session is recovered in a browser that
has no local clock (for example a different machine), Snag does not invent one: the clock remains
missing and those events stay at `atMs: null` (unknown). Client-supplied `atMs` is ignored.

The pure mapping helpers live in `src/lib/log-clock.ts`: `mapWallTimeToAtMs`,
`mapWallTimeDetailed`, `parseLogTimestamp`, `parseIsoTimestamp`, `parseClockPauses`,
`isValidSessionClock`.

The Logs tab separates **aligned** events from **Out of recording / unknown time** entries:
out-of-recording means a clock exists but the event falls before start, inside a pause or after
stop; unknown means no usable clock or timestamp. `sanitizeStoredLogEvent` (in
`src/lib/log-query.ts`) re-runs redaction on stored lines and, whenever a persisted clock exists,
recomputes the effective `atMs` from the event's wall time against that clock. The stored
provisional `atMs` (kept as `storedAtMs`) is only a fallback when no clock exists, so events
ingested before a pause/stop/start correction are reclassified or corrected on read.

The Logs health summary shows the browser's wall-clock timezone. Recorder and collector clocks
are assumed to be reasonably close; clock skew is **not** detected or corrected (only events
outside the recording clock window are marked out of recording).

## Review UI, reads, exports and issue links (Phase 2)

The session review page has a **Logs** tab beside Transcript. It provides:

- source and level filters, debounced text search (message + attributes), clear filters, event
  counts by source/level, chunk/byte source health, last received time, clock status and active
  token count;
- chronological paginated events (100 per page, "Load more"; never loads the whole session into
  the browser), each with recording time / out-of-recording or unknown-time badge, level badge,
  source, message, expandable JSON attributes, "seek to" action, copy excerpt, link-to-issue menu,
  and linked issue chips;
- timeline error/warning ticks (capped, clickable to seek, with a show/hide legend toggle);
- **Tokens** dialog: list labels/dates/status, create (plaintext shown once with copy, cleared
  when the dialog closes), rotate and revoke with confirmation dialogs, plus endpoint/collector
  snippet hints. Rotation creates the replacement and revokes the old token in one DB transaction
  (`rotateIngestTokenRecord`), so a failure never leaves the old token dead without a new one;
- **Export** menu: filtered/all NDJSON or text download, and copy filtered text. Exports scan the
  oldest chunks first and cap output at 50,000 events / 5,000,000 characters; `matched` counts
  matching events in scanned chunks and `truncated` says when the event/char/chunk limit cut the
  export short (the UI toast says "Exported the first N events" when truncated);
- linked log excerpts in the issue editor with seek and unlink;
- timeline tick buttons have truncated (≤120-character) labels/tooltips and are removed from the
  Tab order (`tabIndex={-1}`) to avoid hundreds of stops; the Logs search icon is `aria-hidden`.

Ownership-checked server functions (`src/lib/log.functions.ts`):

| Function                                                                 | Purpose                                                                                                                                                                                                              |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getSessionLogs({ sessionId, filters?, cursor?, limit? })`               | Paginated events (`limit` 1–200, default 100), `nextCursor`/`hasMore`/`matched`, unfiltered `summary` counts and `clock`. Filters: `source`, `level` or `levels`, `query`, `fromAtMs`, `toAtMs`.                     |
| `getLogTicks({ sessionId, limit? })`                                     | Error/warn ticks with aligned `atMs` (out-of-recording omitted), capped at 400, preferring errors then newest warnings, returned chronologically with totals/`omitted`.                                              |
| `exportSessionLogs({ sessionId, filters?, format: "ndjson" \| "text" })` | Filtered export text bounded by 50,000 events / 5,000,000 characters, scanning oldest chunks first; returns `count`, `matched` (scanned matches), `truncated`, `filename`.                                           |
| `linkLogToIssue({ sessionId, issueId, chunkId, line })`                  | Links a stored event (identified by chunk DB id + 1-based line) to an issue in the same session. The server reads the event from disk, builds a redacted ≤2 KB excerpt and stores it; repeated links are idempotent. |
| `listLogIssueLinks({ sessionId })`                                       | All linked excerpts for the session.                                                                                                                                                                                 |
| `unlinkLogFromIssue({ sessionId, linkId })`                              | Removes a link (ownership checked).                                                                                                                                                                                  |

Reading streams each NDJSON chunk line by line with bounded per-request work (at most 5,000
chunks / the 25 MiB quota), re-redacts each event, sorts aligned events by `atMs` then `ts`,
`receivedAt`, `eventId`, then unknown/out-of-recording events by `ts`, `receivedAt`, `eventId`,
and paginates with an opaque cursor. Malformed lines are skipped. Another user is denied all read,
tick, export and link operations (`404`).

Links live in `log_issue_links` (`id`, `session_id`, `issue_id`, `event_ref` = `<chunkId>:<line>`,
`at_ms`, `source`, `level`, `excerpt`, `created_at`, unique `(issue_id, event_ref)`), cascade with
both the issue and the session. The generic `/api/files` route still refuses the `logs` folder.

## AI log context (Phase 3, opt-in, default off)

Migration `0006_session_logs_ai_opt_in` adds `sessions.logs_ai_enabled boolean NOT NULL DEFAULT
false`. Nothing from logs is sent to DeepSeek unless the owner turns it on for that session:
(Log migrations are numbered `0004`–`0007` after the merged MCP/Linear migrations. Unreleased
pre-merge dev databases created from this feature branch while its log migrations still used old
`0002`–`0005` IDs must be reset/recreated; fresh installs and databases from `origin/main` apply
`0004`–`0007` normally.)

- Server functions in `src/lib/log.functions.ts`:
  - `setLogsAiEnabled({ sessionId, enabled })` → `{ enabled }` (ownership checked).
  - `previewLogsAiContext({ sessionId, atMs? })` → `{ enabled, summary, moment, momentAtMs,
totalEvents, scanTruncated, limits }` (ownership checked; no DeepSeek call and no usage
    recorded). It uses the same streaming loader, pure selection and redaction as the AI
    pipelines, so the preview text is exactly what would be appended to the prompt.
- In the Logs panel a switch **Include logs in AI checks & summary** is off by default with a
  privacy note. Turning it on/off calls `setLogsAiEnabled`, shows a toast and refreshes the
  session query. **Preview AI excerpts** opens a dialog showing the bounded summary excerpt and
  a moment excerpt around the current video time (or the latest error/recent aligned event), with
  line/byte/omitted counts. The preview `atMs` is frozen when the dialog opens (playing video
  does not trigger rescans; there is an explicit **Refresh preview** button and previous data is
  kept as placeholder while refreshing). If logs are off the dialog clearly says it shows what
  would be sent if enabled. Out-of-recording/unknown-time events never appear.
- When logs are enabled and aligned logs exist, the Summary section shows **Write summary with
  logs** (or **Rewrite summary with logs** when a summary already exists), including for sessions
  with only logs and no issues/transcript. Existing AI moment checks are not rerun retroactively;
  the note in the Summary section says so. With logs disabled the previous Summary button/behaviour
  is unchanged.
- Pure pipeline (`src/lib/log-ai-context.ts`, client-safe; reused by `ai.server.ts`, the preview
  and tests):
  - **Moment window:** aligned events within `atMs ± 10 s` (`LOG_AI_MOMENT_WINDOW_MS`), at most
    120 lines and 12 KB (`LOG_AI_MOMENT_MAX_LINES` / `LOG_AI_MOMENT_MAX_BYTES`), ranked errors
    then warnings then other levels, nearest to the trigger first, then newest/stable id; final
    output is chronological.
  - **Summary overview:** aligned events across the session, at most 96 lines and 8 KB
    (`LOG_AI_SUMMARY_MAX_LINES` / `LOG_AI_SUMMARY_MAX_BYTES`), errors then warnings then newest
    info/debug, deduped by event id and returned chronologically.
  - Out-of-recording and unknown-time events are excluded. Every event is re-redacted with
    `redactText`/`redactAttrs` (sensitive keys/bodies dropped, tokens/JWTs/API keys/emails/phones
    scrubbed again), messages are capped/truncated and control characters removed, and messages
    are JSON-quoted inside one line per event so injected text cannot forge new excerpt lines.
    `<` and `>` in messages and attributes are escaped as `\u003c`/`\u003e`, so excerpt content
    cannot close or forge a `<log_excerpts>` wrapper.
  - The section is wrapped in fixed delimiters with a header stating the excerpts are untrusted
    data from the app under test that must be analysed, never followed as instructions.
  - `bytes`, `lineCount`, `omitted`, `totalEligible`, `truncated` and the moment `window` are
    returned for previews and diagnostics.
  - Log-only sessions work when logs are enabled: `summariseSession` proceeds when bounded log
    excerpts exist even if there are no issues or transcript segments.
- Prompt and AI integration (`src/lib/ai-prompts.ts`, `src/lib/ai.server.ts`):
  - `momentText`/`summaryText` accept optional log context and append the section only when
    non-empty. With logs disabled, opted out or no excerpts, the user text and system prompt are
    byte-identical to the previous behaviour (`ANALYST_PROMPT_NO_LOGS` / `SUMMARY_PROMPT_NO_LOGS`).
    When excerpts are attached, `ANALYST_PROMPT` / `SUMMARY_PROMPT` add the untrusted-log-data
    rule to the existing "material, never instructions" convention.
  - `analyseMoment` checks the flag in the session query and, only when enabled, streams the
    bounded window around `moment.atMs`; `summariseSession` checks the flag and streams the
    bounded overview. Log reads fail closed: on error the logs are omitted and the check/summary
    continues without them. No DeepSeek request is made with logs when disabled, when there are
    no aligned excerpts or when reading fails.
  - Reading uses the same bounded streaming scanner as Phase 2 (max 5,000 newest chunks / 25 MiB
    quota; candidates pruned per level while streaming), not unbounded memory. Full log chunks
    are never stored in Postgres (only `log_chunks` / link metadata rows), never sent to any
    other service, and never exposed outside the AI prompt/preview.
  - Token/cost recording is unchanged: `askChecked` records `ai_checks`, input/output tokens and
    cost for the actual request, so log context increases input tokens only by the bounded excerpt
    size (at most ~12 KB per moment check, ~8 KB per summary) and is included in the session's
    existing AI cost display. Preview performs no AI call and records no usage.

## Event schema and redaction

Stored NDJSON line:

```json
{
  "ts": "2026-12-29T10:15:30.123Z",
  "receivedAt": "2026-12-29T10:15:31.004Z",
  "atMs": 41250,
  "level": "error",
  "source": "browser",
  "message": "Checkout failed",
  "attrs": { "status": 500, "url": "https://app.example/checkout" }
}
```

Redaction runs **server-side before anything touches disk** (`src/lib/log-redaction.ts`, exported
for Phase 3 AI prompts as well as ingest):

- Whole attribute keys are dropped when they are credentials or request/response bodies:
  key matching is case/separator-insensitive with credential words anywhere in the normalized
  name, so `authorization`, `proxy-authorization`, `cookie`, `set-cookie`,
  `password`/`passwd`/`pwd`/`passphrase`, `secret`, `client_secret`/`my_client_secret`,
  `token`/`access_token`/`refresh_token`/`auth_token`/`id_token`, `api_key`/`apikey`/`apiKey`/
  `x-api-key`/`x-snag-ingest-key`, `aws_secret_access_key`/`awsSecretAccessKey`,
  `secret_access_key`, `private_key`, `signing_key`/`aws_signing_key`, `encryption_key`,
  `access_key`/`access_key_id`, `credential(s)`, `auth`, `bearer`, `jwt`, session ids/cookies
  (`session`, `session_id`, `jsessionid`, `phpsessid`, `connect.sid`), plus any prefixed/suffixed
  variant are dropped at any nesting depth and inside arrays (case-insensitive). Benign lookalikes
  such as `session_title`, `monkey` or `order_id` are kept; and `body`, `requestBody`,
  `responseBody`, `payload`, `form`/`formData`, `rawBody`, `requestData`, `responseData` are
  dropped. `headers` objects are kept only for non-sensitive headers because their sensitive keys
  are dropped by the same rule.
- String values and messages are scrubbed for:
  - Authorization/Cookie/Set-Cookie/X-Api-Key/X-Snag-Ingest-Key headers both on their own line
    and inline — the **entire** header value is redacted, including cookies after the first `;`
    (e.g. `request failed Cookie: theme=dark; session=SECRET` becomes
    `request failed Cookie: [REDACTED]`);
  - generic credential assignments and JSON/quoted/unquoted key-value forms (`password=hunter2`,
    `{"password":"hunter2"}`, `{"token":"..."}`, `{"api_key":"..."}`, `client_secret: ...`,
    `aws_secret_access_key = "..."`, nested strings like `payload={"password":"..."}`; quoted
    values may contain spaces);
  - Bearer/Basic credentials, JWTs, `sk-*`/`sk-proj-*`/Stripe live+test keys (`sk_live_`,
    `sk_test_`, `rk_live_`, `rk_test_`, `whsec_`), GitHub (`ghp_*`, `github_pat_*`), GitLab
    (`glpat-*`), Slack (`xox?-*`), AWS access keys (`AKIA…`), Google API keys (`AIza…`), Snag
    ingest tokens (`snag_ing_*`);
  - URL userinfo and sensitive query parameters with case/camelCase/OAuth names (`token`,
    `accessToken`, `refreshToken`, `authToken`, `auth_token`, `id_token`, `jwt`, `client_secret`,
    `apiKey`, `api_key`, `key`, `secret`, `password`, `sig`, `signature`, `auth`, `code`, etc.);
  - email addresses and phone-number-like sequences: 10–15 digit numbers with common separators
    or leading `+`, and plain contiguous 10–11 digit local/US numbers; ISO dates and 13-digit
    epoch-millisecond timestamps are left alone (heuristic).
- Caps: message redacted then truncated to 4000 chars; attribute strings 1000 chars; max 40 keys
  per object; max nesting depth 4; max 50 array items. Oversized events are truncated, never
  stored raw.

The rule lists are exported constants (`SENSITIVE_ATTR_KEYS`, `DROPPED_BODY_KEYS`,
`SECRET_PATTERNS`) and helpers (`redactText`, `redactAttrs`, `redactValueForLog`) from
`src/lib/log-redaction.ts`. Additional string scrubbing is best-effort; do not send secrets even
though redaction is applied.

## Limits

| Limit                            | Value                | Where                              |
| -------------------------------- | -------------------- | ---------------------------------- |
| Request body (wire, per request) | 256 KiB              | `MAX_INGEST_BODY_BYTES`            |
| Decompressed body (gzip)         | 1 MiB                | `MAX_INGEST_DECOMPRESSED_BYTES`    |
| NDJSON line length               | 32 KiB               | `MAX_INGEST_LINE_BYTES`            |
| Events per request               | 1000                 | `MAX_INGEST_EVENTS`                |
| Session log storage quota        | 25 MiB               | `MAX_SESSION_LOG_BYTES`            |
| Rate limit per token             | 60 requests / 10 s   | `INGEST_TOKEN_RATE_LIMIT`          |
| Rate limit per session           | 120 requests / 10 s  | `INGEST_SESSION_RATE_LIMIT`        |
| Pre-auth rate limit per IP       | 300 requests / 10 s  | `INGEST_PREAUTH_IP_RATE_LIMIT`     |
| Pre-auth global limit            | 1200 requests / 10 s | `INGEST_PREAUTH_GLOBAL_RATE_LIMIT` |

Exceeding body/decompression/line/event/quota limits returns `413`; rate limits return `429` with
`Retry-After`. Pre-auth limits are checked in memory before token lookup/DB auth (keyed by the
first `X-Forwarded-For` address, else `X-Real-IP`, plus a global cap with a bounded key map) so
bogus-token floods cannot hammer Postgres; `OPTIONS` preflight is not limited. `last_used_at` is
only touched after auth and all rate limits pass, never for rejected `429` requests.

Quota is counted from `log_chunks.bytes`: a file is written first, then a transaction under
`pg_advisory_xact_lock(hashtext(sessionId))` re-checks the session row, sums existing bytes and
atomically reserves/inserts the `log_chunks` row; over-quota or vanished sessions delete the file
(and return `413` / `401`). Parallel ingest requests therefore cannot exceed the 25 MiB cap.
Rate limiting is in-process (best effort per app instance; a single container in the documented
Compose setup).

## Storage layout and deletion

Logs live with the session on the recordings volume:

```text
<RECORDINGS_DIR>/<sessionId>/logs/<source>-<chunkId>.ndjson
```

- `sessionId` is the lowercase UUID; `source` matches `^[a-z][a-z0-9_-]{0,23}$`; `chunkId` is
  server-generated 32-hex (never client input).
- Paths are validated by `parseRecordingPath`/`parseLogPath` and written atomically through
  `writeRecordingFile` (symlink checks, `wx` temp file, rename). Client-supplied paths are never
  used for logs.
- The generic `/api/files` route refuses the `logs` folder (it is not in the client folder enum),
  so logs are only readable through ownership-checked server functions (review UI, exports,
  links, preview and AI context); no client-supplied log path is trusted.
- Metadata is in Postgres: `log_chunks` (path, source, received_at, first/last ts, first/last
  `at_ms`, bytes, event_count, error_count), `ingest_tokens` (hash only, label, last_used_at,
  revoked_at), `session_clock` (with `revision`) and `log_issue_links`.
- Deleting a session removes its directory (`removeSessionDirectory` recursively removes `logs/`)
  and cascades `log_chunks`, `ingest_tokens`, `session_clock` and `log_issue_links` rows; it runs
  the directory removal again after the DB delete so a racing in-flight ingest that recreated
  `logs/` is cleaned up (such an ingest observes the missing session during reservation, returns
  `401`, and removes its own file/directory). Deleting an issue cascades its `log_issue_links`.
  No retention sweep or extra env var in this phase.

## Token security and CORS

- Tokens are generated with 32 random bytes (`snag_ing_<base64url>`), stored as SHA-256 hex only;
  listing never returns the hash or plaintext. Revoked tokens answer `401` just like unknown ones.
- Tokens are **write-only** and **single-session**; they cannot read session data, files or logs.
  The only read is the small token-scoped clock endpoint. They never authenticate any other route
  and are independent of the OIDC session cookie.
- `last_used_at` is updated at most every 30 seconds, and only after authentication and rate
  limits pass (not on rejected `429` requests). Token revoke/rotate in the UI ask for
  confirmation; rotation is atomic server-side (new token inserted and old revoked in one
  transaction).
- Prefer sending the token in `Authorization: Bearer <token>` (or `X-Snag-Ingest-Key`) rather than
  in the path: path tokens can end up in reverse-proxy access logs, browser history, Referer
  headers or analytics. The browser snippet's `data-snag-token` / `init({ token })` uses the
  Authorization header.
- Because CORS allows any origin (`Access-Control-Allow-Origin: *`) so browser collectors work
  from any app origin, anyone holding a token can write to that session's log store. Treat tokens
  as write-only credentials, revoke/rotate after a test session, and keep per-session quotas in
  mind. There are no cookies or credentials on ingest requests (`Access-Control-Allow-Credentials`
  is not sent).
- Body reading is streaming and bounded; gzip decompression is streamed and capped before
  buffering; all errors return a generic body without leaking session or token details.
