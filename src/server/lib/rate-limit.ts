/**
 * Best-effort rate limiting: counts attempts per key in fixed windows, in memory, per process (per isolate on Workers).
 * Used for logins, sign-ups, password checks and invitations.
 */
export class RateLimiter {
  private attempts = new Map<string, { n: number; at: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** True when `key` already made `max` attempts in the current window. */
  limited(key: string, max: number): boolean {
    const a = this.attempts.get(key);
    return !!a && Date.now() - a.at < this.windowMs && a.n >= max;
  }

  /** Counts an attempt for `key`. */
  record(key: string) {
    const now = Date.now();
    const a = this.attempts.get(key);
    if (a && now - a.at < this.windowMs) {
      a.n++;
      return;
    }
    this.attempts.delete(key);
    this.attempts.set(key, { n: 1, at: now });
    if (this.attempts.size > this.maxKeys) {
      for (const [k, v] of this.attempts) if (now - v.at >= this.windowMs) this.attempts.delete(k);
      // Still full: drop the oldest windows (Map iterates in insertion order).
      for (const k of this.attempts.keys()) {
        if (this.attempts.size <= this.maxKeys) break;
        this.attempts.delete(k);
      }
    }
  }

  /** Gives back an attempt reserved with `record` (used when the attempt succeeds). */
  release(key: string) {
    const a = this.attempts.get(key);
    if (a && --a.n <= 0) this.attempts.delete(key);
  }
}
