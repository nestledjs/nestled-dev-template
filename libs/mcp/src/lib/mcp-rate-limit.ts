/** One window of a fixed-window limiter. */
interface Window {
  startedAt: number
  count: number
}

const DEFAULT_WINDOW_MS = 60_000
const MAX_KEYS = 10_000

/**
 * A fixed window per key (a caller's user id, a client IP, a client_id), held in this process: each
 * API instance counts its own requests, so behind N instances a caller can make up to N times the
 * limit. It bounds a runaway client; it is not a quota.
 */
export class McpRateLimiter {
  private readonly windows = new Map<string, Window>()

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
    private readonly windowMs: number = DEFAULT_WINDOW_MS,
  ) {}

  /**
   * Count a request for `key`. Returns 0 when it is allowed, or the seconds until the key's window
   * ends (the `Retry-After`) when the limit is already reached.
   */
  take(key: string): number {
    const now = this.now()
    const current = this.windows.get(key)
    if (!current || now - current.startedAt >= this.windowMs) {
      // Re-inserted, so the map stays ordered oldest window first for the prune below.
      this.windows.delete(key)
      this.windows.set(key, { startedAt: now, count: 1 })
      this.prune(now)
      return 0
    }
    if (current.count >= this.limit) {
      return Math.max(1, Math.ceil((current.startedAt + this.windowMs - now) / 1000))
    }
    current.count += 1
    return 0
  }

  /** Forget ended windows, and the oldest past {@link MAX_KEYS}, so the map stays bounded. */
  private prune(now: number): void {
    if (this.windows.size <= MAX_KEYS) return
    for (const [key, window] of this.windows) {
      if (now - window.startedAt >= this.windowMs) this.windows.delete(key)
    }
    for (const key of this.windows.keys()) {
      if (this.windows.size <= MAX_KEYS) break
      this.windows.delete(key)
    }
  }

  /** Keys currently tracked. */
  get size(): number {
    return this.windows.size
  }
}
