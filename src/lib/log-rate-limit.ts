/** Small in-process fixed-window rate limiter (per token/session, best effort per instance). */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  private lastSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Returns 0 if allowed, otherwise seconds to wait until the window resets. */
  hit(key: string, now: number): number {
    this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      return 0;
    }
    if (bucket.count >= this.limit) {
      return Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000));
    }
    bucket.count += 1;
    return 0;
  }

  reset(): void {
    this.buckets.clear();
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs * 10) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) this.buckets.delete(key);
    }
  }
}
