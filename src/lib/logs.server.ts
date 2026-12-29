import { createHash, randomBytes } from "node:crypto";
import { getSql, jsonValue, toNumber, toText } from "./db.server";
import { assertSessionOwned, getSession } from "./data.server";
import {
  buildMomentLogContext,
  buildSummaryLogContext,
  compareLogAiMomentRank,
  compareLogAiSummaryRank,
  emptyLogAiContext,
  LOG_AI_MOMENT_MAX_BYTES,
  LOG_AI_MOMENT_MAX_LINES,
  LOG_AI_MOMENT_WINDOW_MS,
  LOG_AI_SUMMARY_MAX_BYTES,
  LOG_AI_SUMMARY_MAX_LINES,
  type LogAiContext,
  type LogsAiPreview,
} from "./log-ai-context";
import { isValidSessionClock, parseClockPauses, type SessionClockData } from "./log-clock";
import { exportFilename, formatLogExcerpt, formatLogsExportBounded } from "./log-export";
import {
  compareLogEvents,
  compareLogSortKeys,
  compareLogTicks,
  decodeLogCursor,
  encodeLogCursor,
  logSortKey,
  matchesLogFilters,
  selectLogTicks,
  type LogCursor,
  type LogFilters,
  type LogTick,
  type LogTickResult,
  type LogViewEvent,
  type SessionLogExportResult,
  type SessionLogsPage,
  type SessionLogSummary,
  DEFAULT_LOG_PAGE_LIMIT,
  MAX_EXPORT_CHARS,
  MAX_EXPORT_EVENTS,
  MAX_LINK_EXCERPT_CHARS,
  MAX_LOG_PAGE_LIMIT,
  MAX_LOG_SCAN_CHUNKS,
  MAX_LOG_TICKS,
} from "./log-query";
import { readLogEventAtLine, scanLogChunks } from "./log-reader.server";
import {
  INGEST_TOKEN_PREFIX,
  type IngestTokenSummary,
  type LogChunkSummary,
  type LogIssueLink,
  type LogLevel,
  type LogSource,
} from "./log-schema";
import { logChunkPath } from "./storage.server";

type Raw = Record<string, unknown>;

const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : toText(value);

export function hashIngestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function mapIngestToken(row: Raw): IngestTokenSummary {
  return {
    id: toText(row["id"]),
    session_id: toText(row["session_id"]),
    label: toText(row["label"]),
    created_at: toText(row["created_at"]),
    last_used_at: nullableStr(row["last_used_at"]),
    revoked_at: nullableStr(row["revoked_at"]),
  };
}

function mapLogChunk(row: Raw): LogChunkSummary {
  return {
    id: toText(row["id"]),
    session_id: toText(row["session_id"]),
    source: toText(row["source"]) as LogSource,
    path: toText(row["path"]),
    received_at: toText(row["received_at"]),
    first_ts: nullableStr(row["first_ts"]),
    last_ts: nullableStr(row["last_ts"]),
    first_at_ms:
      row["first_at_ms"] === null || row["first_at_ms"] === undefined
        ? null
        : toNumber(row["first_at_ms"]),
    last_at_ms:
      row["last_at_ms"] === null || row["last_at_ms"] === undefined
        ? null
        : toNumber(row["last_at_ms"]),
    bytes: toNumber(row["bytes"]),
    event_count: toNumber(row["event_count"]),
    error_count: toNumber(row["error_count"]),
  };
}

/* ---------- ingest tokens ---------- */

export interface CreatedIngestToken {
  id: string;
  session_id: string;
  label: string;
  token: string;
  created_at: string;
}

/** Creates a single-session, write-only ingest token. The plaintext is returned once, never stored. */
export async function createIngestTokenRecord(
  userId: string,
  sessionId: string,
  label: string,
): Promise<CreatedIngestToken> {
  const sql = await getSql();
  const token = `${INGEST_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const tokenHash = hashIngestToken(token);
  const rows = await sql<Raw[]>`
    INSERT INTO ingest_tokens (session_id, user_id, label, token_hash)
    SELECT s.id, s.user_id, ${label}, ${tokenHash}
    FROM sessions s
    WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    RETURNING id, session_id, label, created_at
  `;
  const row = rows[0];
  if (!row) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
  return {
    id: toText(row["id"]),
    session_id: toText(row["session_id"]),
    label: toText(row["label"]),
    token,
    created_at: toText(row["created_at"]),
  };
}

/** Token metadata only — never the hash or plaintext. */
export async function listIngestTokensRecord(
  userId: string,
  sessionId: string,
): Promise<IngestTokenSummary[]> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT id, session_id, label, created_at, last_used_at, revoked_at
    FROM ingest_tokens
    WHERE session_id = ${sessionId}::uuid AND user_id = ${userId}
    ORDER BY created_at DESC, id
  `;
  return rows.map(mapIngestToken);
}

/** Revokes a token (idempotent); ownership is checked through the owning session. */
export async function revokeIngestTokenRecord(
  userId: string,
  sessionId: string,
  tokenId: string,
): Promise<void> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<{ id: string }[]>`
    UPDATE ingest_tokens
    SET revoked_at = COALESCE(revoked_at, now())
    WHERE id = ${tokenId}::uuid AND session_id = ${sessionId}::uuid AND user_id = ${userId}
    RETURNING id
  `;
  if (!rows[0]) throw Object.assign(new Error("Token not found"), { statusCode: 404 });
}

export interface IngestTokenAuth {
  tokenId: string;
  sessionId: string;
  userId: string;
}

/**
 * Verifies a bearer/path token against the stored hash. Unknown, revoked and
 * deleted-session tokens all return null (no distinction leaks to callers).
 */
export async function authenticateIngestToken(token: string): Promise<IngestTokenAuth | null> {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT t.id, t.session_id, t.user_id
    FROM ingest_tokens t
    JOIN sessions s ON s.id = t.session_id
    WHERE t.token_hash = ${hashIngestToken(trimmed)} AND t.revoked_at IS NULL
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  const auth: IngestTokenAuth = {
    tokenId: toText(row["id"]),
    sessionId: toText(row["session_id"]),
    userId: toText(row["user_id"]),
  };
  // Touch last_used_at at most every 30 seconds so every request does not write.
  await sql`
    UPDATE ingest_tokens SET last_used_at = now()
    WHERE id = ${auth.tokenId}::uuid
      AND (last_used_at IS NULL OR last_used_at < now() - interval '30 seconds')
  `;
  return auth;
}

/* ---------- session recording clock ---------- */

function mapSessionClock(row: Raw): SessionClockData {
  return {
    startedAt: toText(row["started_at"]),
    stoppedAt: nullableStr(row["stopped_at"]),
    pauses: parseClockPauses(jsonValue(row["pauses"])),
  };
}

export async function getSessionClockRecord(
  userId: string,
  sessionId: string,
): Promise<SessionClockData | null> {
  await assertSessionOwned(userId, sessionId);
  return getSessionClockBySessionId(sessionId);
}

/** Ingest-side clock lookup; the caller has already authenticated the session's token. */
export async function getSessionClockBySessionId(
  sessionId: string,
): Promise<SessionClockData | null> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT started_at, stopped_at, pauses FROM session_clock WHERE session_id = ${sessionId}::uuid LIMIT 1
  `;
  return rows[0] ? mapSessionClock(rows[0]) : null;
}

export async function saveSessionClockRecord(
  userId: string,
  sessionId: string,
  clock: SessionClockData,
): Promise<void> {
  if (!isValidSessionClock(clock)) {
    throw Object.assign(new Error("Invalid session clock"), { statusCode: 400 });
  }
  const sql = await getSql();
  const rows = await sql<{ session_id: string }[]>`
    INSERT INTO session_clock (session_id, started_at, stopped_at, pauses)
    SELECT s.id, ${clock.startedAt}::timestamptz, ${clock.stoppedAt}::timestamptz, ${sql.json(clock.pauses)}
    FROM sessions s
    WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    ON CONFLICT (session_id) DO UPDATE SET
      started_at = EXCLUDED.started_at,
      stopped_at = EXCLUDED.stopped_at,
      pauses = EXCLUDED.pauses
    RETURNING session_id
  `;
  if (!rows[0]) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
}

/* ---------- log chunks ---------- */

export async function sessionLogBytes(sessionId: string): Promise<number> {
  const sql = await getSql();
  const rows = await sql<{ total: unknown }[]>`
    SELECT COALESCE(SUM(bytes), 0)::bigint AS total FROM log_chunks WHERE session_id = ${sessionId}::uuid
  `;
  return toNumber(rows[0]?.total);
}

export interface LogChunkInput {
  sessionId: string;
  source: LogSource;
  chunkId: string;
  firstTs: string | null;
  lastTs: string | null;
  firstAtMs: number | null;
  lastAtMs: number | null;
  bytes: number;
  eventCount: number;
  errorCount: number;
}

export async function insertLogChunkRecord(
  input: LogChunkInput,
): Promise<{ id: string; path: string; receivedAt: string }> {
  const sql = await getSql();
  const path = logChunkPath(input.sessionId, input.source, input.chunkId);
  const rows = await sql<Raw[]>`
    INSERT INTO log_chunks (
      session_id, source, path, first_ts, last_ts, first_at_ms, last_at_ms, bytes, event_count, error_count
    )
    SELECT s.id, ${input.source}, ${path}, ${input.firstTs}::timestamptz, ${input.lastTs}::timestamptz,
      ${input.firstAtMs}, ${input.lastAtMs}, ${input.bytes}, ${input.eventCount}, ${input.errorCount}
    FROM sessions s
    WHERE s.id = ${input.sessionId}::uuid
    RETURNING id, received_at
  `;
  const row = rows[0];
  if (!row) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
  return { id: toText(row["id"]), path, receivedAt: toText(row["received_at"]) };
}

/** Chunk metadata for a session, newest first (Phase 2 log viewer can use this). */
export async function listLogChunksRecord(
  userId: string,
  sessionId: string,
): Promise<LogChunkSummary[]> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT c.* FROM log_chunks c
    JOIN sessions s ON s.id = c.session_id
    WHERE c.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
    ORDER BY c.received_at DESC, c.id DESC
    LIMIT 5000
  `;
  return rows.map(mapLogChunk);
}

function emptyLevelCounts(): Record<LogLevel, number> {
  return { error: 0, warn: 0, info: 0, debug: 0 };
}

function emptySourceCounts(): Record<LogSource, number> {
  return { browser: 0, server: 0, network: 0, custom: 0 };
}

interface ScanChunks {
  chunks: LogChunkSummary[];
  truncated: boolean;
  stats: { chunks: number; bytes: number; lastReceivedAt: string | null };
}

async function logChunksForScan(sessionId: string): Promise<ScanChunks> {
  const sql = await getSql();
  const [rows, statsRows] = await Promise.all([
    sql<Raw[]>`
      SELECT * FROM log_chunks
      WHERE session_id = ${sessionId}::uuid
      ORDER BY received_at DESC, id DESC
      LIMIT ${MAX_LOG_SCAN_CHUNKS + 1}
    `,
    sql<Raw[]>`
      SELECT count(*)::int AS chunks, COALESCE(SUM(bytes), 0)::bigint AS bytes,
        MAX(received_at) AS last_received_at
      FROM log_chunks WHERE session_id = ${sessionId}::uuid
    `,
  ]);
  const stat = statsRows[0];
  const truncated = rows.length > MAX_LOG_SCAN_CHUNKS;
  return {
    chunks: rows.slice(0, MAX_LOG_SCAN_CHUNKS).map(mapLogChunk),
    truncated,
    stats: {
      chunks: toNumber(stat?.["chunks"]),
      bytes: toNumber(stat?.["bytes"]),
      lastReceivedAt: nullableStr(stat?.["last_received_at"]),
    },
  };
}

export interface SessionLogsQuery {
  filters: LogFilters;
  cursor: string | null;
  limit: number;
}

/** Ownership-checked paginated log read: streams NDJSON chunks, sorts chronologically, caps work. */
export async function readSessionLogsRecord(
  userId: string,
  sessionId: string,
  query: SessionLogsQuery,
): Promise<SessionLogsPage> {
  await assertSessionOwned(userId, sessionId);
  let cursor: LogCursor | null = null;
  if (query.cursor) {
    cursor = decodeLogCursor(query.cursor);
    if (!cursor) throw Object.assign(new Error("Invalid cursor"), { statusCode: 400 });
  }
  const limit = Math.max(
    1,
    Math.min(MAX_LOG_PAGE_LIMIT, Math.trunc(query.limit || DEFAULT_LOG_PAGE_LIMIT)),
  );
  const [clock, scan] = await Promise.all([
    getSessionClockBySessionId(sessionId),
    logChunksForScan(sessionId),
  ]);
  const summary: SessionLogSummary = {
    totalEvents: 0,
    bySource: emptySourceCounts(),
    byLevel: emptyLevelCounts(),
    chunks: scan.stats.chunks,
    bytes: scan.stats.bytes,
    lastReceivedAt: scan.stats.lastReceivedAt,
    scannedChunks: 0,
    scanTruncated: scan.truncated,
  };
  let matched = 0;
  const best: LogViewEvent[] = [];

  const scanResult = await scanLogChunks(sessionId, {
    chunks: scan.chunks,
    clock,
    onEvent(event) {
      summary.totalEvents += 1;
      summary.bySource[event.source] += 1;
      summary.byLevel[event.level] += 1;
      if (!matchesLogFilters(event, query.filters)) return;
      matched += 1;
      if (cursor && compareLogSortKeys(logSortKey(event), cursor) <= 0) return;
      let low = 0;
      let high = best.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (compareLogEvents(best[mid]!, event) <= 0) low = mid + 1;
        else high = mid;
      }
      best.splice(low, 0, event);
      if (best.length > limit + 1) best.pop();
    },
  });
  summary.scannedChunks = scanResult.scannedChunks;
  summary.scanTruncated = summary.scanTruncated || scanResult.truncated;
  const hasMore = best.length > limit;
  const events = best.slice(0, limit);
  const nextCursor =
    hasMore && events.length > 0 ? encodeLogCursor(logSortKey(events[events.length - 1]!)) : null;
  return { events, nextCursor, hasMore, matched, summary, clock };
}

function insertNewestTick(list: LogTick[], tick: LogTick, max: number): void {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (compareLogTicks(list[mid]!, tick) <= 0) low = mid + 1;
    else high = mid;
  }
  list.splice(low, 0, tick);
  if (list.length > max) list.shift();
}

/** Error/warn timeline ticks with recording positions; out-of-recording events are omitted. */
export async function readSessionLogTicksRecord(
  userId: string,
  sessionId: string,
  maxTicks: number = MAX_LOG_TICKS,
): Promise<LogTickResult> {
  await assertSessionOwned(userId, sessionId);
  const cap = Math.max(1, Math.min(MAX_LOG_TICKS, Math.trunc(maxTicks || MAX_LOG_TICKS)));
  const [clock, scan] = await Promise.all([
    getSessionClockBySessionId(sessionId),
    logChunksForScan(sessionId),
  ]);
  let totalErrors = 0;
  let totalWarns = 0;
  const errors: LogTick[] = [];
  const warns: LogTick[] = [];
  await scanLogChunks(sessionId, {
    chunks: scan.chunks,
    clock,
    onEvent(event) {
      if (event.atMs === null) return;
      if (event.level !== "error" && event.level !== "warn") return;
      const tick: LogTick = {
        eventId: event.eventId,
        chunkId: event.chunkId,
        line: event.line,
        atMs: event.atMs,
        ts: event.ts,
        level: event.level,
        source: event.source,
        message: event.message.slice(0, 300),
      };
      if (tick.level === "error") {
        totalErrors += 1;
        insertNewestTick(errors, tick, cap);
      } else {
        totalWarns += 1;
        insertNewestTick(warns, tick, cap);
      }
    },
  });
  return selectLogTicks([...errors, ...warns], cap, {
    errors: totalErrors,
    warns: totalWarns,
  });
}

/** Ownership-checked filtered export; bounded by event and character caps. */
export async function exportSessionLogsRecord(
  userId: string,
  sessionId: string,
  options: { filters: LogFilters; format: "ndjson" | "text" },
): Promise<SessionLogExportResult> {
  await assertSessionOwned(userId, sessionId);
  const [clock, scan] = await Promise.all([
    getSessionClockBySessionId(sessionId),
    logChunksForScan(sessionId),
  ]);
  const selected: LogViewEvent[] = [];
  let matched = 0;
  let truncated = false;
  const scanResult = await scanLogChunks(sessionId, {
    chunks: scan.chunks,
    clock,
    onEvent(event) {
      if (!matchesLogFilters(event, options.filters)) return true;
      matched += 1;
      if (selected.length >= MAX_EXPORT_EVENTS) {
        truncated = true;
        return false;
      }
      selected.push(event);
      return true;
    },
  });
  selected.sort(compareLogEvents);
  const formatted = formatLogsExportBounded(selected, options.format, MAX_EXPORT_CHARS);
  if (formatted.truncated || scanResult.truncated || scan.truncated) truncated = true;
  return {
    filename: exportFilename(sessionId, options.format),
    format: options.format,
    content: formatted.content,
    count: formatted.count,
    truncated,
    matched,
  };
}

/* ---------- log ↔ issue links ---------- */

function mapLogIssueLink(row: Raw): LogIssueLink {
  return {
    id: toText(row["id"]),
    session_id: toText(row["session_id"]),
    issue_id: toText(row["issue_id"]),
    event_ref: toText(row["event_ref"]),
    at_ms: row["at_ms"] === null || row["at_ms"] === undefined ? null : toNumber(row["at_ms"]),
    source: toText(row["source"]) as LogSource,
    level: toText(row["level"]) as LogLevel,
    excerpt: toText(row["excerpt"]),
    created_at: toText(row["created_at"]),
  };
}

async function findLogChunk(sessionId: string, chunkId: string): Promise<LogChunkSummary | null> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT * FROM log_chunks
    WHERE id = ${chunkId}::uuid AND session_id = ${sessionId}::uuid
    LIMIT 1
  `;
  return rows[0] ? mapLogChunk(rows[0]) : null;
}

/**
 * Links a stored log event (identified by chunk id + 1-based line, never
 * client text) to an issue in the same session. Excerpt is built server-side
 * from the stored event, redacted and capped; repeated links are idempotent.
 */
export async function createLogIssueLinkRecord(
  userId: string,
  sessionId: string,
  issueId: string,
  chunkId: string,
  line: number,
): Promise<LogIssueLink> {
  await assertSessionOwned(userId, sessionId);
  const chunk = await findLogChunk(sessionId, chunkId);
  if (!chunk) throw Object.assign(new Error("Log chunk not found"), { statusCode: 404 });
  const clock = await getSessionClockBySessionId(sessionId);
  const event = await readLogEventAtLine(sessionId, chunk, line, clock);
  if (!event) throw Object.assign(new Error("Log event not found"), { statusCode: 404 });
  const excerpt = formatLogExcerpt(event, MAX_LINK_EXCERPT_CHARS);
  const sql = await getSql();
  const inserted = await sql<Raw[]>`
    INSERT INTO log_issue_links (session_id, issue_id, event_ref, at_ms, source, level, excerpt)
    SELECT s.id, i.id, ${event.eventId}, ${event.atMs}, ${event.source}, ${event.level}, ${excerpt}
    FROM sessions s
    JOIN issues i ON i.session_id = s.id
    WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId} AND i.id = ${issueId}::uuid
    ON CONFLICT (issue_id, event_ref) DO NOTHING
    RETURNING *
  `;
  if (inserted[0]) return mapLogIssueLink(inserted[0]);
  const existing = await sql<Raw[]>`
    SELECT l.* FROM log_issue_links l
    JOIN sessions s ON s.id = l.session_id
    WHERE l.session_id = ${sessionId}::uuid AND l.issue_id = ${issueId}::uuid
      AND l.event_ref = ${event.eventId} AND s.user_id = ${userId}
    LIMIT 1
  `;
  if (existing[0]) return mapLogIssueLink(existing[0]);
  throw Object.assign(new Error("Issue not found"), { statusCode: 404 });
}

export async function listLogIssueLinksRecord(
  userId: string,
  sessionId: string,
): Promise<LogIssueLink[]> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT l.* FROM log_issue_links l
    JOIN sessions s ON s.id = l.session_id
    WHERE l.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
    ORDER BY l.created_at ASC, l.id ASC
    LIMIT 2000
  `;
  return rows.map(mapLogIssueLink);
}

export async function unlinkLogIssueRecord(
  userId: string,
  sessionId: string,
  linkId: string,
): Promise<void> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<{ id: string }[]>`
    DELETE FROM log_issue_links l
    USING sessions s
    WHERE l.id = ${linkId}::uuid AND l.session_id = ${sessionId}::uuid
      AND s.id = l.session_id AND s.user_id = ${userId}
    RETURNING l.id
  `;
  if (!rows[0]) throw Object.assign(new Error("Log link not found"), { statusCode: 404 });
}

/* ---------- AI log context (opt-in, bounded, streamed) ---------- */

function insertRankedEvent(
  list: LogViewEvent[],
  event: LogViewEvent,
  max: number,
  compare: (a: LogViewEvent, b: LogViewEvent) => number,
): void {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (compare(list[mid]!, event) <= 0) low = mid + 1;
    else high = mid;
  }
  list.splice(low, 0, event);
  if (list.length > max) list.pop();
}

function emptyAiBuckets(): Record<LogLevel, LogViewEvent[]> {
  return { error: [], warn: [], info: [], debug: [] };
}

function alignedAiEvent(event: LogViewEvent): event is LogViewEvent & { atMs: number } {
  return event.atMs !== null && event.timeStatus === "aligned";
}

export interface LogAiSourceEvents {
  events: LogViewEvent[];
  totalEligible: number;
  scanTruncated: boolean;
}

/** Streams logs and keeps only the best summary candidates (errors, warns, newest info/debug). */
export async function loadLogAiSummaryEventsRecord(
  userId: string,
  sessionId: string,
): Promise<
  LogAiSourceEvents & { latestErrorAtMs: number | null; latestAlignedAtMs: number | null }
> {
  await assertSessionOwned(userId, sessionId);
  const [clock, scan] = await Promise.all([
    getSessionClockBySessionId(sessionId),
    logChunksForScan(sessionId),
  ]);
  const buckets = emptyAiBuckets();
  let totalEligible = 0;
  let latestErrorAtMs: number | null = null;
  let latestAlignedAtMs: number | null = null;
  const scanResult = await scanLogChunks(sessionId, {
    chunks: scan.chunks,
    clock,
    onEvent(event) {
      if (!alignedAiEvent(event)) return true;
      totalEligible += 1;
      if (latestAlignedAtMs === null || event.atMs > latestAlignedAtMs) {
        latestAlignedAtMs = event.atMs;
      }
      if (event.level === "error" && (latestErrorAtMs === null || event.atMs > latestErrorAtMs)) {
        latestErrorAtMs = event.atMs;
      }
      insertRankedEvent(
        buckets[event.level],
        event,
        LOG_AI_SUMMARY_MAX_LINES,
        compareLogAiSummaryRank,
      );
      return true;
    },
  });
  return {
    events: [...buckets.error, ...buckets.warn, ...buckets.info, ...buckets.debug],
    totalEligible,
    scanTruncated: scanResult.truncated || scan.truncated,
    latestErrorAtMs,
    latestAlignedAtMs,
  };
}

/** Streams logs and keeps only the best candidates within ±windowMs of a recording moment. */
export async function loadLogAiMomentEventsRecord(
  userId: string,
  sessionId: string,
  atMs: number,
  windowMs: number = LOG_AI_MOMENT_WINDOW_MS,
): Promise<LogAiSourceEvents> {
  await assertSessionOwned(userId, sessionId);
  if (!Number.isFinite(atMs) || atMs < 0) {
    return { events: [], totalEligible: 0, scanTruncated: false };
  }
  const fromMs = Math.max(0, atMs - windowMs);
  const toMs = atMs + windowMs;
  const [clock, scan] = await Promise.all([
    getSessionClockBySessionId(sessionId),
    logChunksForScan(sessionId),
  ]);
  const buckets = emptyAiBuckets();
  let totalEligible = 0;
  const compare = (a: LogViewEvent, b: LogViewEvent) => compareLogAiMomentRank(a, b, atMs);
  const scanResult = await scanLogChunks(sessionId, {
    chunks: scan.chunks,
    clock,
    onEvent(event) {
      if (!alignedAiEvent(event)) return true;
      if (event.atMs < fromMs || event.atMs > toMs) return true;
      totalEligible += 1;
      insertRankedEvent(buckets[event.level], event, LOG_AI_MOMENT_MAX_LINES, compare);
      return true;
    },
  });
  return {
    events: [...buckets.error, ...buckets.warn, ...buckets.info, ...buckets.debug],
    totalEligible,
    scanTruncated: scanResult.truncated || scan.truncated,
  };
}

/** Ownership-checked preview that uses the exact same selection/redaction as the AI pipelines. */
export async function previewLogsAiContextRecord(
  userId: string,
  sessionId: string,
  atMs?: number,
): Promise<LogsAiPreview> {
  await assertSessionOwned(userId, sessionId);
  const session = await getSession(userId, sessionId);
  if (!session) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
  const summaryLoad = await loadLogAiSummaryEventsRecord(userId, sessionId);
  const summary: LogAiContext = buildSummaryLogContext(summaryLoad.events, {
    totalEligible: summaryLoad.totalEligible,
  });
  const momentAtMs =
    atMs !== undefined
      ? Math.max(0, Math.trunc(atMs))
      : (summaryLoad.latestErrorAtMs ?? summaryLoad.latestAlignedAtMs ?? null);
  let moment: LogAiContext | null = null;
  let scanTruncated = summaryLoad.scanTruncated;
  if (momentAtMs !== null) {
    const momentLoad = await loadLogAiMomentEventsRecord(userId, sessionId, momentAtMs);
    moment =
      momentLoad.totalEligible > 0
        ? buildMomentLogContext(momentLoad.events, momentAtMs, {
            totalEligible: momentLoad.totalEligible,
          })
        : buildMomentLogContext([], momentAtMs, { totalEligible: 0 });
    scanTruncated = scanTruncated || momentLoad.scanTruncated;
  } else if (atMs !== undefined) {
    moment = emptyLogAiContext();
  }
  return {
    enabled: session.logs_ai_enabled,
    summary,
    moment,
    momentAtMs,
    totalEvents: summaryLoad.totalEligible,
    scanTruncated,
    limits: {
      momentWindowMs: LOG_AI_MOMENT_WINDOW_MS,
      momentMaxLines: LOG_AI_MOMENT_MAX_LINES,
      momentMaxBytes: LOG_AI_MOMENT_MAX_BYTES,
      summaryMaxLines: LOG_AI_SUMMARY_MAX_LINES,
      summaryMaxBytes: LOG_AI_SUMMARY_MAX_BYTES,
    },
  };
}
