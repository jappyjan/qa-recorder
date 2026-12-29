import { createHash, randomBytes } from "node:crypto";
import { getSql, jsonValue, toNumber, toText } from "./db.server";
import { assertSessionOwned } from "./data.server";
import { isValidSessionClock, parseClockPauses, type SessionClockData } from "./log-clock";
import {
  INGEST_TOKEN_PREFIX,
  type IngestTokenSummary,
  type LogChunkSummary,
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
