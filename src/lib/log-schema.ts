/**
 * Log event contract, normalization and request-level limits. Pure and
 * client-safe. Ingest, the collector examples and Phase 2/3 read the same
 * shape from here.
 */
import { mapWallTimeToAtMs, parseLogTimestamp, type SessionClockData } from "./log-clock";
import {
  MAX_MESSAGE_CHARS,
  redactAttrs,
  redactText,
  truncateText,
  type LogAttrs,
} from "./log-redaction";

export type { LogAttrs, LogAttrValue } from "./log-redaction";
export type { SessionClockData, ClockPause } from "./log-clock";

export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_SOURCES = ["browser", "server", "network", "custom"] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** Source names are also used in log chunk filenames. */
export const LOG_SOURCE_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/;

/** Limits enforced by the ingest endpoint (all requests, per token/session). */
export const MAX_INGEST_BODY_BYTES = 256 * 1024;
export const MAX_INGEST_DECOMPRESSED_BYTES = 1024 * 1024;
export const MAX_INGEST_LINE_BYTES = 32 * 1024;
export const MAX_INGEST_EVENTS = 1000;
export const MAX_SESSION_LOG_BYTES = 25 * 1024 * 1024;
export const INGEST_RATE_WINDOW_MS = 10_000;
export const INGEST_TOKEN_RATE_LIMIT = 60;
export const INGEST_SESSION_RATE_LIMIT = 120;
/** Cheap in-memory limits applied before token auth/DB lookup (per process). */
export const INGEST_PREAUTH_IP_RATE_LIMIT = 300;
export const INGEST_PREAUTH_GLOBAL_RATE_LIMIT = 1200;
export const INGEST_TOKEN_PREFIX = "snag_ing_";

export type IngestTokenSummary = {
  id: string;
  session_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

export type LogIssueLink = {
  id: string;
  session_id: string;
  issue_id: string;
  event_ref: string;
  at_ms: number | null;
  source: LogSource;
  level: LogLevel;
  excerpt: string;
  created_at: string;
};

export type LogChunkSummary = {
  id: string;
  session_id: string;
  source: LogSource;
  path: string;
  received_at: string;
  first_ts: string | null;
  last_ts: string | null;
  first_at_ms: number | null;
  last_at_ms: number | null;
  bytes: number;
  event_count: number;
  error_count: number;
};

/** Event accepted by the ingest API (before normalization). */
export interface LogEventInput {
  ts: string | number;
  level?: string;
  source?: string;
  message: string;
  attrs?: Record<string, unknown>;
}

/** Event stored on disk, one JSON object per line. */
export interface StoredLogEvent {
  ts: string;
  receivedAt: string;
  atMs: number | null;
  level: LogLevel;
  source: LogSource;
  message: string;
  attrs?: LogAttrs;
}

export interface LogNormalizeContext {
  receivedAt: string;
  clock: SessionClockData | null;
  defaultSource: LogSource;
}

export interface ParsedLogBatch {
  events: StoredLogEvent[];
  rejected: number;
  firstTs: string | null;
  lastTs: string | null;
  firstAtMs: number | null;
  lastAtMs: number | null;
}

/** Error thrown for request-level payload violations (HTTP status included). */
export class LogPayloadError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "LogPayloadError";
  }
}

export function isLogSource(value: unknown): value is LogSource {
  return typeof value === "string" && (LOG_SOURCES as readonly string[]).includes(value);
}

export function normalizeLogSource(value: unknown): LogSource | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return isLogSource(normalized) ? normalized : null;
}

export function normalizeLogLevel(value: unknown): LogLevel {
  if (typeof value !== "string") return "info";
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "error" ||
    normalized === "err" ||
    normalized === "fatal" ||
    normalized === "critical"
  ) {
    return "error";
  }
  if (normalized === "warn" || normalized === "warning") return "warn";
  if (normalized === "debug" || normalized === "trace" || normalized === "verbose") return "debug";
  return "info";
}

/**
 * Validates and normalizes one event: redacts message and attrs, caps sizes,
 * and computes `atMs` from the persisted session clock. `atMs` from the client
 * is always ignored. Returns null for unusable events.
 */
export function normalizeLogEvent(
  raw: unknown,
  context: LogNormalizeContext,
): StoredLogEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const tsMs = parseLogTimestamp(record["ts"]);
  if (tsMs === null) return null;
  const rawMessage = record["message"];
  let message: string;
  if (typeof rawMessage === "string") message = rawMessage;
  else if (typeof rawMessage === "number" || typeof rawMessage === "boolean")
    message = String(rawMessage);
  else return null;
  const ts = new Date(tsMs).toISOString();
  const level = normalizeLogLevel(record["level"]);
  const source = normalizeLogSource(record["source"]) ?? context.defaultSource;
  const attrs = redactAttrs(record["attrs"]);
  const safeMessage = truncateText(redactText(message), MAX_MESSAGE_CHARS);
  const event: StoredLogEvent = {
    ts,
    receivedAt: context.receivedAt,
    atMs: mapWallTimeToAtMs(context.clock, tsMs),
    level,
    source,
    message: safeMessage,
  };
  if (attrs) event.attrs = attrs;
  return event;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Parses a JSON body (single object or array) or an NDJSON body into stored events. */
export function parseLogPayload(
  body: string,
  format: "ndjson" | "json",
  context: LogNormalizeContext,
): ParsedLogBatch {
  const events: StoredLogEvent[] = [];
  let rejected = 0;
  const collect = (raw: unknown) => {
    const event = normalizeLogEvent(raw, context);
    if (event) events.push(event);
    else rejected += 1;
  };

  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new LogPayloadError("Invalid JSON body", 400, "invalid_json");
    }
    if (Array.isArray(parsed)) {
      if (parsed.length > MAX_INGEST_EVENTS) {
        throw new LogPayloadError("Too many events in one request", 413, "too_many_events");
      }
      for (const item of parsed) collect(item);
    } else if (parsed && typeof parsed === "object") {
      collect(parsed);
    } else {
      throw new LogPayloadError("Expected a JSON object or array", 400, "invalid_body");
    }
  } else {
    const nonEmpty = body.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (nonEmpty.length > MAX_INGEST_EVENTS) {
      throw new LogPayloadError("Too many events in one request", 413, "too_many_events");
    }
    for (const line of nonEmpty) {
      if (byteLength(line) > MAX_INGEST_LINE_BYTES) {
        throw new LogPayloadError("Log line is too long", 413, "line_too_long");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        rejected += 1;
        continue;
      }
      collect(parsed);
    }
  }

  let firstIndex = -1;
  let lastIndex = -1;
  let firstMs = Infinity;
  let lastMs = -Infinity;
  for (let index = 0; index < events.length; index++) {
    const tsMs = parseLogTimestamp(events[index]!.ts);
    if (tsMs === null) continue;
    if (tsMs < firstMs) {
      firstMs = tsMs;
      firstIndex = index;
    }
    if (tsMs > lastMs) {
      lastMs = tsMs;
      lastIndex = index;
    }
  }
  const first = firstIndex >= 0 ? events[firstIndex] : undefined;
  const last = lastIndex >= 0 ? events[lastIndex] : undefined;

  return {
    events,
    rejected,
    firstTs: first?.ts ?? null,
    lastTs: last?.ts ?? null,
    firstAtMs: first?.atMs ?? null,
    lastAtMs: last?.atMs ?? null,
  };
}

/** Serializes stored events as NDJSON (one object per line, trailing newline). */
export function serializeLogEvents(events: StoredLogEvent[]): string {
  if (events.length === 0) return "";
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}
