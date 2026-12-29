// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  formatExportEvent,
  formatLogExcerpt,
  formatLogsExportBounded,
  exportFilename,
} from "@/lib/log-export";
import {
  compareLogEvents,
  decodeLogCursor,
  encodeLogCursor,
  logSortKey,
  matchesLogFilters,
  normalizeLogFilters,
  sanitizeStoredLogEvent,
  selectLogTicks,
  type LogTick,
  type LogViewEvent,
} from "@/lib/log-query";

const CLOCK = {
  startedAt: "2026-12-29T10:00:00.000Z",
  stoppedAt: "2026-12-29T10:01:00.000Z",
  pauses: [{ pausedAt: "2026-12-29T10:00:10.000Z", resumedAt: "2026-12-29T10:00:20.000Z" }],
};

const context = {
  chunkId: "11111111-2222-4333-8444-555555555555",
  line: 1,
  chunkReceivedAt: "2026-12-29T10:02:00.000Z",
  clock: CLOCK,
};

function viewEvent(overrides: Partial<LogViewEvent> & { eventId: string }): LogViewEvent {
  return {
    eventId: overrides.eventId,
    chunkId: overrides.chunkId ?? context.chunkId,
    line: overrides.line ?? 1,
    ts: overrides.ts ?? "2026-12-29T10:00:30.000Z",
    receivedAt: overrides.receivedAt ?? "2026-12-29T10:00:31.000Z",
    atMs: overrides.atMs === undefined ? 10_000 : overrides.atMs,
    storedAtMs: overrides.storedAtMs ?? null,
    timeStatus: overrides.timeStatus ?? "aligned",
    timeReason: overrides.timeReason ?? "ok",
    level: overrides.level ?? "info",
    source: overrides.source ?? "browser",
    message: overrides.message ?? "hello",
    ...(overrides.attrs ? { attrs: overrides.attrs } : {}),
  };
}

describe("stored log event sanitization and clock status", () => {
  it("re-redacts message/attrs, caps sizes and recomputes effective at_ms from the clock", () => {
    const event = sanitizeStoredLogEvent(
      {
        ts: "2026-12-29T10:00:30.000Z",
        receivedAt: "2026-12-29T10:00:31.000Z",
        atMs: 5000,
        level: "WARNING",
        source: "network",
        message: "Authorization: Bearer secretsecret123456",
        attrs: { cookie: "a=b", email: "jane@example.com", ok: 1 },
        extra: "dropped",
      },
      { ...context, line: 3 },
    );
    expect(event).not.toBeNull();
    expect(event?.eventId).toBe(`${context.chunkId}:3`);
    // Clock is authoritative on read: 31s wall - 10s pause = 21s? ts is 10:00:30 => 20s.
    expect(event?.atMs).toBe(20_000);
    expect(event?.storedAtMs).toBe(5000);
    expect(event?.timeStatus).toBe("aligned");
    expect(event?.level).toBe("warn");
    expect(event?.source).toBe("network");
    expect(event?.message).not.toContain("secretsecret123456");
    expect(event?.attrs).toEqual({ email: "[REDACTED_EMAIL]", ok: 1 });
    expect(JSON.stringify(event)).not.toContain("extra");
  });

  it("recomputes clock corrections over provisional stored at_ms (pause/stop fallback)", () => {
    const paused = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:15.000Z", atMs: 15_000, message: "provisional in pause" },
      context,
    );
    expect(paused).toMatchObject({
      atMs: null,
      storedAtMs: 15_000,
      timeStatus: "out_of_recording",
      timeReason: "paused",
    });
    const afterStop = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:59.000Z", atMs: 30_000, message: "provisional after stop" },
      { ...context, clock: { ...CLOCK, stoppedAt: "2026-12-29T10:00:50.000Z" } },
    );
    expect(afterStop).toMatchObject({
      atMs: null,
      storedAtMs: 30_000,
      timeStatus: "out_of_recording",
      timeReason: "after_stop",
    });
    // Without any persisted clock, the stored provisional value remains the fallback.
    const noClock = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:15.000Z", atMs: 15_000, message: "no clock" },
      { ...context, clock: null },
    );
    expect(noClock).toMatchObject({ atMs: 15_000, storedAtMs: 15_000, timeStatus: "aligned" });
  });

  it("maps missing stored at_ms from the clock and marks out-of-recording vs unknown", () => {
    const mapped = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:30.000Z", atMs: null, message: "early ingest" },
      context,
    );
    expect(mapped?.atMs).toBe(20_000);
    expect(mapped?.storedAtMs).toBeNull();
    expect(mapped?.timeStatus).toBe("aligned");

    const paused = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:15.000Z", message: "paused" },
      context,
    );
    expect(paused?.atMs).toBeNull();
    expect(paused?.timeStatus).toBe("out_of_recording");
    expect(paused?.timeReason).toBe("paused");

    const after = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:59.000Z", message: "after stop" },
      { ...context, clock: { ...CLOCK, stoppedAt: "2026-12-29T10:00:50.000Z" } },
    );
    expect(after?.timeStatus).toBe("out_of_recording");

    const unknown = sanitizeStoredLogEvent(
      { ts: "2026-12-29T10:00:30.000Z", message: "no clock" },
      { ...context, clock: null },
    );
    expect(unknown?.atMs).toBeNull();
    expect(unknown?.timeStatus).toBe("unknown");
    expect(unknown?.timeReason).toBe("no_clock");

    expect(sanitizeStoredLogEvent({ ts: "bad", message: "x" }, context)).toBeNull();
    expect(sanitizeStoredLogEvent({ ts: "2026-12-29T10:00:30.000Z" }, context)).toBeNull();
  });
});

describe("filtering, sorting and cursor pagination", () => {
  const events = [
    viewEvent({ eventId: "a", atMs: 5000, ts: "2026-12-29T10:00:15.000Z", message: "click save" }),
    viewEvent({
      eventId: "b",
      atMs: 5000,
      ts: "2026-12-29T10:00:15.000Z",
      receivedAt: "2026-12-29T10:00:32.000Z",
      message: "second at 5s",
    }),
    viewEvent({
      eventId: "c",
      atMs: null,
      timeStatus: "out_of_recording",
      timeReason: "paused",
      ts: "2026-12-29T10:00:12.000Z",
      message: "paused event",
    }),
    viewEvent({
      eventId: "d",
      atMs: null,
      timeStatus: "unknown",
      timeReason: "no_clock",
      ts: "2026-12-29T09:00:00.000Z",
      message: "unknown clock",
    }),
    viewEvent({
      eventId: "e",
      atMs: 1000,
      ts: "2026-12-29T10:00:11.000Z",
      message: "error checkout",
      level: "error",
      source: "server",
      attrs: { url: "https://app.example/pay" },
    }),
  ];
  const sorted = [...events].sort(compareLogEvents);

  it("orders aligned events by at_ms/ts/receivedAt/eventId, then unknown group by ts", () => {
    expect(sorted.map((event) => event.eventId)).toEqual(["e", "a", "b", "d", "c"]);
  });

  it("normalizes and applies source/level/text/time-window filters", () => {
    const filters = normalizeLogFilters({ source: "server", level: "error", query: "  checkout " });
    expect(filters).toEqual({ source: "server", levels: ["error"], query: "checkout" });
    expect(
      sorted.filter((event) => matchesLogFilters(event, filters)).map((e) => e.eventId),
    ).toEqual(["e"]);
    expect(
      sorted
        .filter((event) =>
          matchesLogFilters(event, { levels: ["error", "info"], source: "browser" }),
        )
        .map((e) => e.eventId),
    ).toEqual(["a", "b", "d", "c"]);
    expect(
      sorted
        .filter((event) => matchesLogFilters(event, { query: "app.example" }))
        .map((e) => e.eventId),
    ).toEqual(["e"]);
    expect(
      sorted
        .filter((event) => matchesLogFilters(event, { fromAtMs: 1000, toAtMs: 5000 }))
        .map((e) => e.eventId),
    ).toEqual(["e", "a", "b"]);
    expect(matchesLogFilters(events[2]!, { fromAtMs: 0 })).toBe(false);
    expect(normalizeLogFilters({ levels: ["error", "error", "warn"] }).levels).toEqual([
      "error",
      "warn",
    ]);
  });

  it("round-trips cursor keys and rejects malformed cursors", () => {
    const cursor = logSortKey(sorted[1]!);
    const encoded = encodeLogCursor(cursor);
    expect(decodeLogCursor(encoded)).toEqual(cursor);
    expect(decodeLogCursor("not-a-cursor")).toBeNull();
    expect(decodeLogCursor("")).toBeNull();
    expect(decodeLogCursor(`${encoded}!`)).toBeNull();
  });
});

describe("timeline ticks selection", () => {
  const tick = (eventId: string, atMs: number, level: "error" | "warn"): LogTick => ({
    eventId,
    chunkId: "c",
    line: 1,
    atMs,
    ts: new Date(1_800_000_000_000 + atMs).toISOString(),
    level,
    source: "browser",
    message: eventId,
  });

  it("prefers errors and keeps chronological order under a cap", () => {
    const candidates = [
      tick("w1", 100, "warn"),
      tick("e1", 200, "error"),
      tick("w2", 300, "warn"),
      tick("e2", 400, "error"),
    ];
    const all = selectLogTicks(candidates, 10);
    expect(all.ticks.map((t) => t.eventId)).toEqual(["w1", "e1", "w2", "e2"]);
    expect(all).toMatchObject({ totalErrors: 2, totalWarns: 2, omitted: 0 });

    const capped = selectLogTicks(candidates, 2);
    expect(capped.ticks.map((t) => t.eventId)).toEqual(["e1", "e2"]);
    expect(capped.omitted).toBe(2);

    const three = selectLogTicks(candidates, 3);
    expect(three.ticks.map((t) => t.eventId)).toEqual(["e1", "w2", "e2"]);

    const newestErrors = selectLogTicks(
      [
        tick("e1", 1, "error"),
        tick("e2", 2, "error"),
        tick("e3", 3, "error"),
        tick("w1", 4, "warn"),
      ],
      2,
    );
    expect(newestErrors.ticks.map((t) => t.eventId)).toEqual(["e2", "e3"]);
    expect(newestErrors.omitted).toBe(2);
  });
});

describe("export formatting", () => {
  const event = viewEvent({
    eventId: "c:12",
    chunkId: "c",
    line: 12,
    atMs: 65_000,
    level: "error",
    source: "server",
    message: "boom",
    attrs: { ok: false },
  });
  const unknown = viewEvent({
    eventId: "c:13",
    atMs: null,
    storedAtMs: null,
    timeStatus: "out_of_recording",
    timeReason: "after_stop",
    level: "info",
    message: "late event",
  });

  it("formats excerpts and marks unknown/out-of-recording time", () => {
    expect(formatLogExcerpt(event)).toBe('[01:05] ERROR server: boom {"ok":false}');
    expect(formatLogExcerpt(unknown)).toBe("[out-of-recording] INFO browser: late event");
    expect(formatLogExcerpt(event, 12).length).toBe(12);
    expect(formatLogExcerpt(event, 12).endsWith("…")).toBe(true);
    expect(formatLogExcerpt({ ...event, message: "token sk-1234567890abcdefghij" })).toContain(
      "[REDACTED]",
    );
  });

  it("formats NDJSON/text bounded exports and filenames", () => {
    expect(formatExportEvent(event, "ndjson")).toBe(
      JSON.stringify({
        eventId: "c:12",
        ts: event.ts,
        receivedAt: event.receivedAt,
        atMs: 65_000,
        timeStatus: "aligned",
        level: "error",
        source: "server",
        message: "boom",
        attrs: { ok: false },
      }),
    );
    const ndjson = formatLogsExportBounded([event, unknown], "ndjson");
    expect(ndjson.count).toBe(2);
    expect(ndjson.truncated).toBe(false);
    expect(ndjson.content.trim().split("\n")).toHaveLength(2);
    expect(JSON.parse(ndjson.content.split("\n")[0]!).eventId).toBe("c:12");

    const text = formatLogsExportBounded([event, unknown], "text");
    expect(text.content).toContain("[01:05] ERROR server: boom");
    expect(text.content).toContain("[out-of-recording] INFO browser: late event");

    const capped = formatLogsExportBounded([event, unknown], "ndjson", 20);
    expect(capped.truncated).toBe(true);
    expect(capped.content.length).toBeLessThanOrEqual(20);

    expect(exportFilename("12345678-aaaa-4bbb-8ccc-dddddddddddd", "ndjson")).toBe(
      "snag-logs-12345678.ndjson",
    );
    expect(exportFilename("12345678-aaaa-4bbb-8ccc-dddddddddddd", "text")).toBe(
      "snag-logs-12345678.txt",
    );
  });
});
