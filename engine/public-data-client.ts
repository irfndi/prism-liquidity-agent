interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

/** Bounded in-memory TTL cache with single-flight deduplication. */
export class BoundedTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private generation = 0;

  constructor(private readonly maxEntries: number) {}

  get(key: string, nowMs: number = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number, nowMs: number = Date.now()): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: nowMs + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  getOrFetch(
    key: string,
    ttlMs: number,
    fetchValue: () => Promise<T>,
    nowMs: number = Date.now(),
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<T> {
    const cached = this.get(key, nowMs);
    if (cached !== undefined) return Promise.resolve(cached);
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;
    const generation = this.generation;
    const pending = fetchValue()
      .then((value) => {
        if (this.generation === generation && shouldCache(value)) this.set(key, value, ttlMs);
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
      });
    this.inFlight.set(key, pending);
    return pending;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.generation += 1;
  }
}

/** Process-wide request pacer. Slot reservation is synchronous before await. */
export class RequestPacer {
  private nextAt = 0;

  constructor(public intervalMs: number) {}

  async wait(): Promise<void> {
    const now = Date.now();
    const delayMs = Math.max(0, this.nextAt - now);
    this.nextAt = Math.max(now, this.nextAt) + this.intervalMs;
    if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }

  reset(): void {
    this.nextAt = 0;
  }
}

/**
 * Outcome of a request-cache fetch. `cacheable: false` marks a breaker denial
 * (not a provider result): it must never be written to the request cache, or a
 * cooldown that another request just closed would still serve the stale denial
 * for the cache TTL. Real provider outcomes — including failures — stay
 * cacheable so negative caching and pacing behavior are unchanged.
 */
export interface CacheableResult<T> {
  readonly value: T;
  readonly cacheable: boolean;
}

/** Default bound for a claimed half-open trial before it may be re-claimed. */
const DEFAULT_HALF_OPEN_TRIAL_TIMEOUT_MS = 30_000;

/** Fail-fast provider breaker; one trial is allowed after the cooldown. */
export class PublicProviderBreaker {
  private consecutiveFailures = 0;
  private openUntil = 0;
  private halfOpenTrialStartedAt: number | null = null;
  private readonly halfOpenTrialTimeoutMs: number;

  constructor(
    private readonly failureThreshold: number,
    private readonly cooldownMs: number,
    halfOpenTrialTimeoutMs: number = DEFAULT_HALF_OPEN_TRIAL_TIMEOUT_MS,
  ) {
    this.halfOpenTrialTimeoutMs =
      Number.isFinite(halfOpenTrialTimeoutMs) && halfOpenTrialTimeoutMs > 0
        ? halfOpenTrialTimeoutMs
        : DEFAULT_HALF_OPEN_TRIAL_TIMEOUT_MS;
  }

  canTry(nowMs: number = Date.now()): boolean {
    if (this.openUntil === 0) return true;
    if (nowMs < this.openUntil) return false;
    if (this.halfOpenTrialStartedAt !== null) {
      // A claimed trial that never recorded an outcome (caller returned or
      // threw between canTry and recording) must not wedge the breaker
      // forever: once the trial bound elapses, a fresh trial may be claimed.
      if (nowMs - this.halfOpenTrialStartedAt < this.halfOpenTrialTimeoutMs) return false;
    }
    this.halfOpenTrialStartedAt = nowMs;
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenTrialStartedAt = null;
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.consecutiveFailures += 1;
    if (this.openUntil !== 0 || this.consecutiveFailures >= this.failureThreshold) {
      this.openUntil = nowMs + this.cooldownMs;
    }
    this.halfOpenTrialStartedAt = null;
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenTrialStartedAt = null;
  }
}
