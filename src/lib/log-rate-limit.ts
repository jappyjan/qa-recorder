/** Small in-process fixed-window rate limiter (per token/session/IP, best effort per instance). */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  private lastSweep = 0;
  private readonly maxKeys: number;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    maxKeys = 10_000,
  ) {
    this.maxKeys = Math.max(1, maxKeys);
  }

  /** Returns 0 if allowed, otherwise seconds to wait until the window resets. */
  hit(key: string, now: number): number {
    this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      if (!bucket && this.buckets.size >= this.maxKeys) {
        this.sweep(now, true);
        if (this.buckets.size >= this.maxKeys) {
          const oldest = this.buckets.keys().next().value;
          if (oldest !== undefined) this.buckets.delete(oldest);
        }
      }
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

  private sweep(now: number, force = false): void {
    if (!force && now - this.lastSweep < this.windowMs * 10) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) this.buckets.delete(key);
    }
  }
}
