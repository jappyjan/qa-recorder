// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  isValidSessionClock,
  mapWallTimeDetailed,
  mapWallTimeToAtMs,
  parseClockPauses,
  parseIsoTimestamp,
  parseLogTimestamp,
  type SessionClockData,
} from "@/lib/log-clock";
import { RecordingClock } from "@/lib/recorder/clock";

const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

const clock: SessionClockData = {
  startedAt: iso(0),
  stoppedAt: iso(60_000),
  pauses: [
    { pausedAt: iso(20_000), resumedAt: iso(30_000) },
    { pausedAt: iso(45_000), resumedAt: iso(50_000) },
  ],
};

describe("wall clock to recording at_ms mapping", () => {
  it("maps before start, recording time, pauses and after resume/stop", () => {
    expect(mapWallTimeToAtMs(clock, T0 - 1000)).toBeNull();
    expect(mapWallTimeDetailed(clock, T0 - 1000)).toEqual({ atMs: null, reason: "before_start" });
    expect(mapWallTimeToAtMs(clock, T0)).toBe(0);
    expect(mapWallTimeToAtMs(clock, T0 + 10_000)).toBe(10_000);
    expect(mapWallTimeToAtMs(clock, T0 + 20_000)).toBe(20_000);
    expect(mapWallTimeToAtMs(clock, T0 + 25_000)).toBeNull();
    expect(mapWallTimeDetailed(clock, T0 + 25_000)).toEqual({ atMs: null, reason: "paused" });
    expect(mapWallTimeToAtMs(clock, T0 + 30_000)).toBe(20_000);
    expect(mapWallTimeToAtMs(clock, T0 + 32_000)).toBe(22_000);
    expect(mapWallTimeToAtMs(clock, T0 + 47_000)).toBeNull();
    expect(mapWallTimeToAtMs(clock, T0 + 50_000)).toBe(35_000);
    expect(mapWallTimeToAtMs(clock, T0 + 60_000)).toBe(45_000);
    expect(mapWallTimeToAtMs(clock, T0 + 60_001)).toBeNull();
    expect(mapWallTimeDetailed(clock, T0 + 60_001)).toEqual({ atMs: null, reason: "after_stop" });
  });

  it("treats an open pause and missing stop correctly", () => {
    const openPause: SessionClockData = {
      startedAt: iso(0),
      stoppedAt: null,
      pauses: [{ pausedAt: iso(10_000), resumedAt: null }],
    };
    expect(mapWallTimeToAtMs(openPause, T0 + 9000)).toBe(9000);
    expect(mapWallTimeToAtMs(openPause, T0 + 15_000)).toBeNull();
    expect(mapWallTimeToAtMs(openPause, T0 + 999_999)).toBeNull();

    const stoppedWhilePaused: SessionClockData = {
      startedAt: iso(0),
      stoppedAt: iso(20_000),
      pauses: [{ pausedAt: iso(10_000), resumedAt: null }],
    };
    expect(mapWallTimeToAtMs(stoppedWhilePaused, T0 + 5000)).toBe(5000);
    expect(mapWallTimeToAtMs(stoppedWhilePaused, T0 + 15_000)).toBeNull();
    expect(mapWallTimeToAtMs(stoppedWhilePaused, T0 + 20_000)).toBe(10_000);
    expect(mapWallTimeToAtMs(stoppedWhilePaused, T0 + 20_001)).toBeNull();
  });

  it("handles a session with no clock, invalid clock timestamps and invalid event timestamps", () => {
    expect(mapWallTimeToAtMs(null, T0)).toBeNull();
    expect(mapWallTimeToAtMs(undefined, T0)).toBeNull();
    expect(mapWallTimeDetailed(null, T0)).toEqual({ atMs: null, reason: "no_clock" });
    expect(mapWallTimeToAtMs({ startedAt: "bad", stoppedAt: null, pauses: [] }, T0)).toBeNull();
    expect(mapWallTimeToAtMs(clock, Number.NaN)).toBeNull();
    expect(mapWallTimeDetailed(clock, Number.NaN)).toEqual({ atMs: null, reason: "invalid_ts" });
    expect(parseLogTimestamp("not-a-date")).toBeNull();
    expect(parseLogTimestamp("")).toBeNull();
    expect(parseLogTimestamp(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseLogTimestamp(1234.9)).toBe(1234);
    expect(parseLogTimestamp("2026-12-29T10:00:00Z")).toBe(T0);
    expect(parseIsoTimestamp("2026-12-29T10:00:00+00:00")).toBe(T0);
  });

  it("validates and sanitizes stored clock data", () => {
    expect(isValidSessionClock(clock)).toBe(true);
    expect(isValidSessionClock({ startedAt: iso(0), stoppedAt: iso(-1), pauses: [] })).toBe(false);
    expect(
      isValidSessionClock({
        startedAt: iso(0),
        stoppedAt: null,
        pauses: [{ pausedAt: iso(10_000), resumedAt: iso(5000) }],
      }),
    ).toBe(false);
    expect(
      parseClockPauses([
        { pausedAt: iso(1000), resumedAt: iso(2000) },
        { pausedAt: "bad", resumedAt: null },
        { pausedAt: iso(3000), resumedAt: null },
      ]),
    ).toEqual([
      { pausedAt: iso(1000), resumedAt: iso(2000) },
      { pausedAt: iso(3000), resumedAt: null },
    ]);
    expect(parseClockPauses('{"not":"array"}')).toEqual([]);
  });
});

describe("RecordingClock wall-clock snapshot", () => {
  it("tracks start, pause, resume and stop intervals", () => {
    const recorderClock = new RecordingClock();
    expect(recorderClock.snapshot()).toBeNull();
    expect(recorderClock.clockRevision()).toBe(0);
    recorderClock.start(0, T0);
    expect(recorderClock.clockRevision()).toBe(1);
    expect(recorderClock.snapshot()).toEqual({ startedAt: iso(0), stoppedAt: null, pauses: [] });
    recorderClock.pause(10_000, T0 + 10_000);
    expect(recorderClock.clockRevision()).toBe(2);
    expect(recorderClock.snapshot()).toEqual({
      startedAt: iso(0),
      stoppedAt: null,
      pauses: [{ pausedAt: iso(10_000), resumedAt: null }],
    });
    // pausing twice is a no-op
    recorderClock.pause(12_000, T0 + 12_000);
    expect(recorderClock.snapshot()?.pauses).toHaveLength(1);
    expect(recorderClock.clockRevision()).toBe(2);
    recorderClock.resume(20_000, T0 + 20_000);
    expect(recorderClock.clockRevision()).toBe(3);
    expect(recorderClock.snapshot()?.pauses).toEqual([
      { pausedAt: iso(10_000), resumedAt: iso(20_000) },
    ]);
    // resuming while running is a no-op
    recorderClock.resume(22_000, T0 + 22_000);
    expect(recorderClock.snapshot()?.pauses).toHaveLength(1);
    expect(recorderClock.clockRevision()).toBe(3);
    expect(recorderClock.position(24_000)).toBe(14_000);
    recorderClock.stop(30_000, T0 + 30_000);
    expect(recorderClock.clockRevision()).toBe(4);
    const stopped = recorderClock.snapshot();
    expect(stopped).toEqual({
      startedAt: iso(0),
      stoppedAt: iso(30_000),
      pauses: [{ pausedAt: iso(10_000), resumedAt: iso(20_000) }],
    });
    expect(recorderClock.position(90_000)).toBe(20_000);
    expect(mapWallTimeToAtMs(stopped, T0 + 25_000)).toBe(15_000);
    expect(mapWallTimeToAtMs(stopped, T0 + 35_000)).toBeNull();
    // Stopping again is a no-op and does not bump the revision.
    recorderClock.stop(31_000, T0 + 31_000);
    expect(recorderClock.clockRevision()).toBe(4);
  });

  it("handles stopping while paused", () => {
    const recorderClock = new RecordingClock();
    recorderClock.start(0, T0);
    recorderClock.pause(5000, T0 + 5000);
    recorderClock.stop(6000, T0 + 9000);
    const stopped = recorderClock.snapshot();
    expect(stopped).toEqual({
      startedAt: iso(0),
      stoppedAt: iso(9000),
      pauses: [{ pausedAt: iso(5000), resumedAt: null }],
    });
    expect(recorderClock.position(50_000)).toBe(5000);
    expect(mapWallTimeToAtMs(stopped, T0 + 4000)).toBe(4000);
    expect(mapWallTimeToAtMs(stopped, T0 + 7000)).toBeNull();
    expect(mapWallTimeToAtMs(stopped, T0 + 9000)).toBe(5000);
  });
});
