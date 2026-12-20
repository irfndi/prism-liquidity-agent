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

const DEFAULT_HALF_OPEN_TRIAL_LEASE_MS = 30_000;

/**
 * Fail-fast provider breaker; one trial is allowed after the cooldown.
 *
 * A claimed half-open trial carries a lease: if the caller never records an
 * outcome (throws, returns early, or is abandoned), the lease expires and the
 * next `canTry()` reclaims the trial instead of wedging the breaker forever.
 * The reclaiming call records a late outcome through the ordinary
 * `recordSuccess()`/`recordFailure()` paths, exactly as the abandoned trial
 * would have.
 */
export class PublicProviderBreaker {
  private consecutiveFailures = 0;
  private openUntil = 0;
  private halfOpenTrialInFlight = false;
  private halfOpenTrialStartedAt = 0;

  constructor(
    private readonly failureThreshold: number,
    private readonly cooldownMs: number,
    private readonly halfOpenTrialLeaseMs: number = DEFAULT_HALF_OPEN_TRIAL_LEASE_MS,
  ) {}

  canTry(nowMs: number = Date.now()): boolean {
    if (this.openUntil === 0) return true;
    if (nowMs < this.openUntil) return false;
    if (this.halfOpenTrialInFlight && nowMs - this.halfOpenTrialStartedAt < this.leaseMs()) {
      return false;
    }
    // Claim — or reclaim an abandoned, lease-expired — the half-open trial.
    this.halfOpenTrialInFlight = true;
    this.halfOpenTrialStartedAt = nowMs;
    return true;
  }

  /**
   * Release a claimed half-open trial without recording an outcome (the
   * caller abandoned it). The cooldown is unchanged, so the next `canTry()`
   * at or after `openUntil` claims a fresh trial immediately. No-op when no
   * trial is claimed.
   */
  releaseTrial(): void {
    this.halfOpenTrialInFlight = false;
    this.halfOpenTrialStartedAt = 0;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenTrialInFlight = false;
    this.halfOpenTrialStartedAt = 0;
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.consecutiveFailures += 1;
    if (this.openUntil !== 0 || this.consecutiveFailures >= this.failureThreshold) {
      this.openUntil = nowMs + this.cooldownMs;
    }
    this.halfOpenTrialInFlight = false;
    this.halfOpenTrialStartedAt = 0;
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenTrialInFlight = false;
    this.halfOpenTrialStartedAt = 0;
  }

  private leaseMs(): number {
    return Number.isFinite(this.halfOpenTrialLeaseMs) && this.halfOpenTrialLeaseMs > 0
      ? this.halfOpenTrialLeaseMs
      : DEFAULT_HALF_OPEN_TRIAL_LEASE_MS;
  }
}
