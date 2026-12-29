/**
 * Session recording clock: maps wall-clock timestamps to positions in the
 * recording (`at_ms`). Pure and client-safe so the recorder, ingest and Phase 3
 * AI helpers can all share it.
 */

export interface ClockPause {
  /** Wall time at which the recording was paused (ISO-8601). */
  pausedAt: string;
  /** Wall time at which it resumed, or null if it was still paused at stop. */
  resumedAt: string | null;
}

export interface SessionClockData {
  startedAt: string;
  stoppedAt: string | null;
  pauses: ClockPause[];
}

export type ClockMappingReason =
  "ok" | "no_clock" | "invalid_clock" | "invalid_ts" | "before_start" | "after_stop" | "paused";

export interface ClockMapping {
  atMs: number | null;
  reason: ClockMappingReason;
}

const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Parses an ISO-8601 timestamp string into epoch milliseconds, or null. */
export function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || !ISO_DATE.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}

/** Parses a log event timestamp: ISO string or epoch milliseconds. */
export function parseLogTimestamp(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return null;
    return Math.trunc(value);
  }
  return parseIsoTimestamp(value);
}

/** Reads persisted pauses defensively (jsonb can be stale or hand-edited). */
export function parseClockPauses(value: unknown): ClockPause[] {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const pauses: ClockPause[] = [];
  for (const item of raw.slice(0, 10_000)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const pausedAt = parseIsoTimestamp(record["pausedAt"]);
    if (pausedAt === null) continue;
    const resumedRaw = record["resumedAt"];
    const resumedAt =
      resumedRaw === null || resumedRaw === undefined ? null : parseIsoTimestamp(resumedRaw);
    if (resumedRaw !== null && resumedRaw !== undefined && resumedAt === null) continue;
    pauses.push({
      pausedAt: new Date(pausedAt).toISOString(),
      resumedAt: resumedAt === null ? null : new Date(resumedAt).toISOString(),
    });
  }
  return pauses;
}

export function isValidSessionClock(clock: SessionClockData): boolean {
  const start = parseIsoTimestamp(clock.startedAt);
  if (start === null) return false;
  if (clock.stoppedAt !== null) {
    const stop = parseIsoTimestamp(clock.stoppedAt);
    if (stop === null || stop < start) return false;
  }
  let previous = start;
  for (const pause of clock.pauses) {
    const pausedAt = parseIsoTimestamp(pause.pausedAt);
    if (pausedAt === null || pausedAt < previous) return false;
    previous = pausedAt;
    if (pause.resumedAt !== null) {
      const resumedAt = parseIsoTimestamp(pause.resumedAt);
      if (resumedAt === null || resumedAt < pausedAt) return false;
      previous = resumedAt;
    }
  }
  return true;
}

/**
 * Detailed mapping of a wall-clock instant onto recording time. Time spent
 * paused or outside [startedAt, stoppedAt] maps to null, with a reason.
 */
export function mapWallTimeDetailed(
  clock: SessionClockData | null | undefined,
  wallMs: number,
): ClockMapping {
  if (!clock) return { atMs: null, reason: "no_clock" };
  if (typeof wallMs !== "number" || !Number.isFinite(wallMs)) {
    return { atMs: null, reason: "invalid_ts" };
  }
  const start = parseIsoTimestamp(clock.startedAt);
  const stop = clock.stoppedAt === null ? null : parseIsoTimestamp(clock.stoppedAt);
  if (start === null || (clock.stoppedAt !== null && stop === null)) {
    return { atMs: null, reason: "invalid_clock" };
  }
  if (wallMs < start) return { atMs: null, reason: "before_start" };
  if (stop !== null && wallMs > stop) return { atMs: null, reason: "after_stop" };

  let pausedMs = 0;
  for (const pause of clock.pauses) {
    const pausedAt = parseIsoTimestamp(pause.pausedAt);
    if (pausedAt === null) continue;
    const resumedAt = pause.resumedAt === null ? null : parseIsoTimestamp(pause.resumedAt);
    if (pause.resumedAt !== null && resumedAt === null) continue;
    const pauseEnd = resumedAt ?? stop ?? Infinity;
    if (wallMs > pausedAt && wallMs < pauseEnd) return { atMs: null, reason: "paused" };
    const from = Math.max(pausedAt, start);
    const to = Math.min(wallMs, pauseEnd, stop ?? Infinity);
    if (to > from) pausedMs += to - from;
  }
  const elapsed = Math.max(0, wallMs - start - pausedMs);
  return { atMs: Math.round(elapsed), reason: "ok" };
}

/** Maps a wall-clock instant (epoch ms) to recording `at_ms`, or null if unknown/paused/outside. */
export function mapWallTimeToAtMs(
  clock: SessionClockData | null | undefined,
  wallMs: number,
): number | null {
  return mapWallTimeDetailed(clock, wallMs).atMs;
}
