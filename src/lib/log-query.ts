/**
 * Log query contract for the review UI, exports and timeline ticks. Pure and
 * client-safe: filtering, sorting, cursor pagination and stored-event
 * sanitization (defensive re-redaction).
 */
import {
  mapWallTimeDetailed,
  parseLogTimestamp,
  type ClockMappingReason,
  type SessionClockData,
} from "./log-clock";
import {
  MAX_MESSAGE_CHARS,
  redactAttrs,
  redactText,
  truncateText,
  type LogAttrs,
} from "./log-redaction";
import { normalizeLogLevel, normalizeLogSource, type LogLevel, type LogSource } from "./log-schema";

export const DEFAULT_LOG_PAGE_LIMIT = 100;
export const MAX_LOG_PAGE_LIMIT = 200;
export const MAX_LOG_QUERY_CHARS = 200;
export const MAX_LOG_TICKS = 400;
export const MAX_EXPORT_EVENTS = 50_000;
export const MAX_EXPORT_CHARS = 5_000_000;
export const MAX_LINK_EXCERPT_CHARS = 2048;
export const MAX_LOG_LINES_PER_FILE = 20_000;
/** Bounded per-request chunk scan; the session byte quota limits total log size too. */
export const MAX_LOG_SCAN_CHUNKS = 5000;

export type LogTimeStatus = "aligned" | "out_of_recording" | "unknown";

export interface LogViewEvent {
  eventId: string;
  chunkId: string;
  line: number;
  ts: string;
  receivedAt: string;
  /** Effective recording position (stored at_ms, or mapped from ts when the clock is available now). */
  atMs: number | null;
  /** Value originally persisted in the NDJSON chunk (null when ingested before a clock existed). */
  storedAtMs: number | null;
  timeStatus: LogTimeStatus;
  timeReason: ClockMappingReason;
  level: LogLevel;
  source: LogSource;
  message: string;
  attrs?: LogAttrs;
}

export interface LogFilters {
  source?: LogSource;
  levels?: LogLevel[];
  query?: string;
  fromAtMs?: number;
  toAtMs?: number;
}

export interface RawLogFilters {
  source?: LogSource | null | undefined;
  level?: LogLevel | null | undefined;
  levels?: LogLevel[] | null | undefined;
  query?: string | null | undefined;
  fromAtMs?: number | null | undefined;
  toAtMs?: number | null | undefined;
}

export interface LogCursor {
  group: 0 | 1;
  atMs: number;
  tsMs: number;
  receivedAtMs: number;
  eventId: string;
}

export interface LogTick {
  eventId: string;
  chunkId: string;
  line: number;
  atMs: number;
  ts: string;
  level: "error" | "warn";
  source: LogSource;
  message: string;
}

export interface LogTickResult {
  ticks: LogTick[];
  totalErrors: number;
  totalWarns: number;
  omitted: number;
}

export interface LogTicksResponse extends LogTickResult {
  /** Aligned events of any level in the scanned session (used to enable log-only summaries). */
  totalAlignedEvents: number;
}

export interface SessionLogSummary {
  totalEvents: number;
  bySource: Record<LogSource, number>;
  byLevel: Record<LogLevel, number>;
  chunks: number;
  bytes: number;
  lastReceivedAt: string | null;
  scannedChunks: number;
  scanTruncated: boolean;
}

export interface SessionLogsPage {
  events: LogViewEvent[];
  nextCursor: string | null;
  hasMore: boolean;
  matched: number;
  summary: SessionLogSummary;
  clock: SessionClockData | null;
}

export interface SessionLogExportResult {
  filename: string;
  format: "ndjson" | "text";
  content: string;
  count: number;
  truncated: boolean;
  matched: number;
}

export interface StoredEventContext {
  chunkId: string;
  line: number;
  chunkReceivedAt: string;
  clock: SessionClockData | null;
}

export function normalizeLogFilters(input: RawLogFilters): LogFilters {
  const filters: LogFilters = {};
  if (input.source) filters.source = input.source;
  const levels = input.levels?.length
    ? [...new Set(input.levels)]
    : input.level
      ? [input.level]
      : [];
  if (levels.length > 0) filters.levels = levels;
  const query = input.query?.trim();
  if (query) filters.query = query;
  if (typeof input.fromAtMs === "number" && Number.isFinite(input.fromAtMs)) {
    filters.fromAtMs = Math.max(0, Math.trunc(input.fromAtMs));
  }
  if (typeof input.toAtMs === "number" && Number.isFinite(input.toAtMs)) {
    filters.toAtMs = Math.max(0, Math.trunc(input.toAtMs));
  }
  return filters;
}

function attrsSearchText(attrs: LogAttrs | undefined): string {
  if (!attrs) return "";
  try {
    return JSON.stringify(attrs) ?? "";
  } catch {
    return "";
  }
}

/** Filters an event by source, level(s), case-insensitive text (message + attrs) and recording window. */
export function matchesLogFilters(
  event: Pick<LogViewEvent, "source" | "level" | "message" | "attrs" | "atMs">,
  filters: LogFilters,
): boolean {
  if (filters.source && event.source !== filters.source) return false;
  if (filters.levels?.length && !filters.levels.includes(event.level)) return false;
  const query = filters.query?.trim().toLowerCase();
  if (query) {
    const haystack = `${event.message}\n${attrsSearchText(event.attrs)}`.toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  if (filters.fromAtMs !== undefined || filters.toAtMs !== undefined) {
    if (event.atMs === null) return false;
    const from = filters.fromAtMs ?? 0;
    const to = filters.toAtMs ?? Number.POSITIVE_INFINITY;
    if (from > to || event.atMs < from || event.atMs > to) return false;
  }
  return true;
}

function timeStatusFor(atMs: number | null, reason: ClockMappingReason): LogTimeStatus {
  if (atMs !== null) return "aligned";
  if (reason === "before_start" || reason === "paused" || reason === "after_stop") {
    return "out_of_recording";
  }
  return "unknown";
}

/**
 * Validates a stored NDJSON event defensively, re-runs redaction and resolves
 * its effective recording time and clock status. Returns null for unusable lines.
 */
export function sanitizeStoredLogEvent(
  raw: unknown,
  context: StoredEventContext,
): LogViewEvent | null {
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
  const receivedRaw = parseLogTimestamp(record["receivedAt"]);
  const receivedAt =
    receivedRaw === null ? context.chunkReceivedAt : new Date(receivedRaw).toISOString();
  const rawAtMs = record["atMs"];
  const storedAtMs =
    typeof rawAtMs === "number" && Number.isFinite(rawAtMs) && rawAtMs >= 0
      ? Math.trunc(rawAtMs)
      : null;

  let atMs: number | null;
  let reason: ClockMappingReason;
  if (context.clock) {
    // Recompute from the persisted clock so corrected pauses/stop/start also
    // fix events that were ingested with a provisional at_ms earlier.
    const mapping = mapWallTimeDetailed(context.clock, tsMs);
    if (mapping.reason === "invalid_clock" && storedAtMs !== null) {
      atMs = storedAtMs;
      reason = "ok";
    } else {
      atMs = mapping.atMs;
      reason = mapping.reason;
    }
  } else if (storedAtMs !== null) {
    // No persisted clock: the stored provisional value is the only fallback.
    atMs = storedAtMs;
    reason = "ok";
  } else {
    atMs = null;
    reason = "no_clock";
  }

  const event: LogViewEvent = {
    eventId: `${context.chunkId}:${context.line}`,
    chunkId: context.chunkId,
    line: context.line,
    ts,
    receivedAt,
    atMs,
    storedAtMs,
    timeStatus: timeStatusFor(atMs, reason),
    timeReason: reason,
    level: normalizeLogLevel(record["level"]),
    source: normalizeLogSource(record["source"]) ?? "custom",
    message: truncateText(redactText(message), MAX_MESSAGE_CHARS),
  };
  const attrs = redactAttrs(record["attrs"]);
  if (attrs) event.attrs = attrs;
  return event;
}

export function logSortKey(
  event: Pick<LogViewEvent, "atMs" | "ts" | "receivedAt" | "eventId">,
): LogCursor {
  const tsMs = parseLogTimestamp(event.ts) ?? 0;
  const receivedAtMs = parseLogTimestamp(event.receivedAt) ?? 0;
  return event.atMs !== null
    ? { group: 0, atMs: event.atMs, tsMs, receivedAtMs, eventId: event.eventId }
    : { group: 1, atMs: 0, tsMs, receivedAtMs, eventId: event.eventId };
}

export function compareLogSortKeys(a: LogCursor, b: LogCursor): number {
  if (a.group !== b.group) return a.group - b.group;
  if (a.group === 0 && a.atMs !== b.atMs) return a.atMs - b.atMs;
  if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
  if (a.receivedAtMs !== b.receivedAtMs) return a.receivedAtMs - b.receivedAtMs;
  if (a.eventId === b.eventId) return 0;
  return a.eventId < b.eventId ? -1 : 1;
}

export function compareLogEvents(
  a: Pick<LogViewEvent, "atMs" | "ts" | "receivedAt" | "eventId">,
  b: Pick<LogViewEvent, "atMs" | "ts" | "receivedAt" | "eventId">,
): number {
  return compareLogSortKeys(logSortKey(a), logSortKey(b));
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeLogCursor(cursor: LogCursor): string {
  return toBase64Url(
    JSON.stringify({
      g: cursor.group,
      a: cursor.atMs,
      t: cursor.tsMs,
      r: cursor.receivedAtMs,
      e: cursor.eventId,
    }),
  );
}

export function decodeLogCursor(value: string): LogCursor | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  const json = fromBase64Url(value);
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const group = record["g"];
  const atMs = record["a"];
  const tsMs = record["t"];
  const receivedAtMs = record["r"];
  const eventId = record["e"];
  if (group !== 0 && group !== 1) return null;
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) return null;
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs)) return null;
  if (typeof receivedAtMs !== "number" || !Number.isFinite(receivedAtMs)) return null;
  if (typeof eventId !== "string" || !eventId || eventId.length > 200) return null;
  return { group, atMs, tsMs, receivedAtMs, eventId };
}

export function compareLogTicks(a: LogTick, b: LogTick): number {
  if (a.atMs !== b.atMs) return a.atMs - b.atMs;
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.eventId === b.eventId) return 0;
  return a.eventId < b.eventId ? -1 : 1;
}

/**
 * Caps timeline ticks to `maxTicks`, preferring errors then the newest
 * warnings; returns the selected ticks in chronological order.
 */
export function selectLogTicks(
  candidates: LogTick[],
  maxTicks: number = MAX_LOG_TICKS,
  totals?: { errors: number; warns: number },
): LogTickResult {
  const valid = candidates.filter(
    (tick) =>
      (tick.level === "error" || tick.level === "warn") &&
      Number.isFinite(tick.atMs) &&
      tick.atMs >= 0,
  );
  const errors = valid.filter((tick) => tick.level === "error").sort(compareLogTicks);
  const warns = valid.filter((tick) => tick.level === "warn").sort(compareLogTicks);
  const totalErrors = totals?.errors ?? errors.length;
  const totalWarns = totals?.warns ?? warns.length;
  const cap = Math.max(0, Math.trunc(maxTicks));
  let selected: LogTick[];
  if (cap === 0) {
    selected = [];
  } else if (errors.length >= cap) {
    selected = errors.slice(-cap);
  } else {
    const room = cap - errors.length;
    selected = [...errors, ...warns.slice(-room)];
  }
  selected.sort(compareLogTicks);
  return {
    ticks: selected,
    totalErrors,
    totalWarns,
    omitted: Math.max(0, totalErrors + totalWarns - selected.length),
  };
}
