/** Position in the recording. Time spent paused is not part of the recording. */
export class RecordingClock {
  private startedAt: number | null = null;
  private recorded = 0;

  start(now: number) {
    this.startedAt = now;
    this.recorded = 0;
  }

  pause(now: number) {
    if (this.startedAt === null) return;
    this.recorded += now - this.startedAt;
    this.startedAt = null;
  }

  resume(now: number) {
    this.startedAt ??= now;
  }

  position(now: number): number {
    return Math.round(this.recorded + (this.startedAt === null ? 0 : now - this.startedAt));
  }
}
