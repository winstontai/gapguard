/** Counts attempts per key in fixed windows. Kept in memory: a restart forgets them, and there is only one process. */
export class RateLimit {
  private readonly windows = new Map<string, { count: number; ends: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** Counts one attempt. False once there have been too many. */
  allow(key: string): boolean {
    const now = this.now();
    const current = this.windows.get(key);
    if (current && current.ends > now) return ++current.count <= this.max;
    if (this.windows.size > 10_000) for (const [k, w] of this.windows) if (w.ends <= now) this.windows.delete(k);
    this.windows.set(key, { count: 1, ends: now + this.windowMs });
    return true;
  }

  reset(key: string): void {
    this.windows.delete(key);
  }
}

/** Lets each key do only so many things at once. */
export class AtOnce {
  private readonly running = new Map<string, number>();

  constructor(private readonly max: number) {}

  /** Runs `fn`, or answers 429 if this key already has too much going on. */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const count = this.running.get(key) ?? 0;
    if (count >= this.max) throw new RequestError("Too many tries at once. Wait a moment and try again.", 429);
    this.running.set(key, count + 1);
    try {
      return await fn();
    } finally {
      const left = this.running.get(key)! - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
    }
  }
}

/** A refusal with its own HTTP status, and `extra` for the page to act on. */
export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}
