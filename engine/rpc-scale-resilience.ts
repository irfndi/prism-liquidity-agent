/**
 * Scale-time provider resilience primitives (pure, no engine imports).
 *
 * The S5 canary soak showed the read path paying for duplicate work at scale:
 * concurrent identical reads within one tick each crossed the RPC pacer and
 * provider quotas, a persistently missing pool was re-fetched every cycle,
 * and repeated 429s rotated through endpoints without honouring the provider's
 * own Retry-After. These primitives keep the cross-cutting policy small and
 * testable:
 *
 *  - `ReadCoalescer` joins concurrent identical in-flight reads into one
 *    dispatch (single-flight), with bounded key tracking.
 *  - `NegativeTtlCache` is a bounded, status-aware negative cache for
 *    persistent 403/404 pool/account lookups.
 *  - `jitteredBackoffDelayMs` is the jittered exponential backoff shared with
 *    the RPC retry loop, floored by a provider Retry-After when present.
 */

export interface ReadCoalescerMetrics {
  readonly dispatches: number;
  readonly coalesced: number;
  readonly inFlight: number;
}

const DEFAULT_MAX_COALESCED_KEYS = 256;

/** Single-flight dedup for concurrent identical reads within a tick. */
export class ReadCoalescer {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private dispatches = 0;
  private coalesced = 0;

  constructor(private readonly maxKeys: number = DEFAULT_MAX_COALESCED_KEYS) {}

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      this.coalesced += 1;
      // SAFETY: the map key includes the generic work contract; only the
      // matching caller type can have inserted this promise.
      return existing as Promise<T>;
    }
    this.dispatches += 1;
    const pending = Promise.resolve()
      .then(work)
      .finally(() => {
        if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
      });
    // Never grow unbounded: an oversized burst simply stops coalescing new
    // keys until the map drains instead of tracking them forever.
    if (this.inFlight.size < this.maxKeys) this.inFlight.set(key, pending);
    return pending;
  }

  metrics(): ReadCoalescerMetrics {
    return {
      dispatches: this.dispatches,
      coalesced: this.coalesced,
      inFlight: this.inFlight.size,
    };
  }

  clear(): void {
    this.inFlight.clear();
    this.dispatches = 0;
    this.coalesced = 0;
  }
}

const NOT_FOUND_TTL_MS = 5 * 60_000;
const FORBIDDEN_TTL_MS = 60_000;
const DEFAULT_MAX_NEGATIVE_ENTRIES = 512;

interface NegativeEntry {
  readonly expiresAtMs: number;
  readonly status: number;
}

/**
 * Bounded negative cache for persistent provider 403/404 lookups. Only a
 * genuine not-found (404/410) or forbidden (403) response is remembered —
 * transient 429/5xx answers stay on the provider breaker/backoff path.
 */
export class NegativeTtlCache {
  private readonly entries = new Map<string, NegativeEntry>();

  constructor(private readonly maxEntries: number = DEFAULT_MAX_NEGATIVE_ENTRIES) {}

  remember(key: string, status: number, nowMs: number = Date.now()): boolean {
    const ttlMs = statusTtlMs(status);
    if (ttlMs === null) return false;
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { expiresAtMs: nowMs + ttlMs, status });
    return true;
  }

  statusFor(key: string, nowMs: number = Date.now()): number | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.status;
  }

  isBlocked(key: string, nowMs: number = Date.now()): boolean {
    return this.statusFor(key, nowMs) !== null;
  }

  prune(nowMs: number = Date.now()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

function statusTtlMs(status: number): number | null {
  if (status === 404 || status === 410) return NOT_FOUND_TTL_MS;
  if (status === 403) return FORBIDDEN_TTL_MS;
  return null;
}

export interface JitteredBackoffInput {
  readonly attempt: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryAfterMs?: number | undefined;
  readonly random?: (() => number) | undefined;
}

/**
 * Exponential backoff with jitter, floored by a provider Retry-After when one
 * is present. `attempt` is zero-based (attempt 0 → baseDelayMs).
 */
export function jitteredBackoffDelayMs(input: JitteredBackoffInput): number {
  const random = input.random ?? Math.random;
  const exponential = Math.min(input.maxDelayMs, input.baseDelayMs * 2 ** input.attempt);
  const jitter = random() * exponential * 0.5;
  return Math.max(Math.floor(exponential + jitter), input.retryAfterMs ?? 0);
}

export interface CircuitBreakerMetrics {
  readonly state: "CLOSED" | "OPEN" | "HALF_OPEN";
  readonly consecutiveFailures: number;
  readonly failures: number;
  readonly successes: number;
  readonly opens: number;
  readonly rejected: number;
  readonly lastOpenedAtMs: number | null;
}

export interface RpcEndpointMetrics {
  readonly url: string;
  readonly tier: "primary" | "fallback" | "send";
  readonly supportsBatch: boolean;
  readonly reads: number;
  readonly successes: number;
  readonly rateLimit429s: number;
  readonly authQuotaErrors: number;
  readonly networkFailures: number;
  readonly rotations: number;
  readonly batchRejections: number;
  readonly rateLimitCooling: boolean;
  readonly rateLimitCooldownMs: number;
  readonly breaker: CircuitBreakerMetrics;
}
