/**
 * In-isolate edge guard primitives for the API worker: a bounded fixed-window
 * rate limiter that answers fast 429s before any D1/KV/auth work, and a
 * bounded TTL cache for hot GET responses.
 *
 * Both live only in worker memory: they exist to shed runaway retry loops and
 * absorb repeated hot-GET traffic at zero storage cost (designed for Workers
 * Free), not as a durable cross-isolate limiter.
 */

export const DEFAULT_EDGE_RATE_LIMIT_MAX = 120;
export const DEFAULT_EDGE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_EDGE_CACHE_TTL_MS = 60_000;

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
  readonly resetAtMs: number;
}

interface RateLimitBucket {
  readonly windowStartMs: number;
  count: number;
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();
  private readonly maxKeys: number;

  constructor(maxKeys = 4096) {
    this.maxKeys = Math.max(1, maxKeys);
  }

  hit(key: string, limit: number, windowMs: number, nowMs = Date.now()): RateLimitDecision {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1, Math.floor(windowMs));
    let bucket = this.buckets.get(key);
    if (bucket === undefined || nowMs - bucket.windowStartMs >= safeWindow) {
      bucket = { windowStartMs: nowMs, count: 0 };
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    const resetAtMs = bucket.windowStartMs + safeWindow;
    if (bucket.count >= safeLimit) {
      return {
        allowed: false,
        limit: safeLimit,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        resetAtMs,
      };
    }
    bucket.count += 1;
    this.prune(nowMs, safeWindow);
    return {
      allowed: true,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - bucket.count),
      retryAfterSeconds: 0,
      resetAtMs,
    };
  }

  reset(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }

  private prune(nowMs: number, windowMs: number): void {
    if (this.buckets.size <= this.maxKeys) return;
    for (const [key, bucket] of this.buckets) {
      if (this.buckets.size <= this.maxKeys) break;
      if (nowMs - bucket.windowStartMs >= windowMs) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}

interface TtlEntry<T> {
  readonly value: T;
  readonly expiresAtMs: number;
}

export class TtlCache<T> {
  private readonly entries = new Map<string, TtlEntry<T>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string, nowMs = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number, nowMs = Date.now()): void {
    if (ttlMs <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAtMs: nowMs + ttlMs });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function nonNegativeIntFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
