import type { ClockPause, SessionClockData } from "../log-clock";

/**
 * Position in the recording. Time spent paused is not part of the recording.
 * Also tracks the wall-clock start, stop and pause intervals so logs collected
 * with wall timestamps can be mapped onto the recording later.
 */
export class RecordingClock {
  private startedAt: number | null = null;
  private recorded = 0;
  private wallStartedAt: number | null = null;
  private wallStoppedAt: number | null = null;
  private wallPauses: { pausedAt: number; resumedAt: number | null }[] = [];
  private revision = 0;

  start(now: number, wallNow: number = Date.now()) {
    this.startedAt = now;
    this.recorded = 0;
    this.wallStartedAt = wallNow;
    this.wallStoppedAt = null;
    this.wallPauses = [];
    this.revision = 1;
  }

  pause(now: number, wallNow: number = Date.now()) {
    if (this.startedAt === null) return;
    this.recorded += now - this.startedAt;
    this.startedAt = null;
    this.wallPauses.push({ pausedAt: wallNow, resumedAt: null });
    this.revision += 1;
  }

  resume(now: number, wallNow: number = Date.now()) {
    if (this.startedAt !== null) return;
    this.startedAt = now;
    const open = this.wallPauses[this.wallPauses.length - 1];
    if (open && open.resumedAt === null) open.resumedAt = wallNow;
    this.revision += 1;
  }

  /** Stops the clock at the given moment; an open pause stays open at stop time. */
  stop(now: number, wallNow: number = Date.now()) {
    if (this.wallStartedAt === null) return;
    if (this.startedAt !== null) {
      this.recorded += now - this.startedAt;
      this.startedAt = null;
    }
    if (this.wallStoppedAt === null) {
      this.wallStoppedAt = wallNow;
      this.revision += 1;
    }
  }

  /** Monotonic version of this clock state (used to reject stale server writes). */
  clockRevision(): number {
    return this.revision;
  }

  position(now: number): number {
    return Math.round(this.recorded + (this.startedAt === null ? 0 : now - this.startedAt));
  }

  /** Wall-clock view for persistence/ingest; null before the recording has started. */
  snapshot(): SessionClockData | null {
    if (this.wallStartedAt === null) return null;
    const pauses: ClockPause[] = this.wallPauses.map((pause) => ({
      pausedAt: new Date(pause.pausedAt).toISOString(),
      resumedAt: pause.resumedAt === null ? null : new Date(pause.resumedAt).toISOString(),
    }));
    return {
      startedAt: new Date(this.wallStartedAt).toISOString(),
      stoppedAt: this.wallStoppedAt === null ? null : new Date(this.wallStoppedAt).toISOString(),
      pauses,
    };
  }
}
