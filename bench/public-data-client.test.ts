import { describe, expect, it, vi } from "vitest";
import {
  BoundedTtlCache,
  PublicProviderBreaker,
  RequestPacer,
  type CacheableResult,
} from "../engine/public-data-client.js";

describe("BoundedTtlCache", () => {
  it("deduplicates concurrent identical fetches", async () => {
    const cache = new BoundedTtlCache<number>(10);
    let release: ((value: number) => void) | undefined;
    const fetchValue = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    );
    const first = cache.getOrFetch("key", 1_000, fetchValue);
    const second = cache.getOrFetch("key", 1_000, fetchValue);
    expect(fetchValue).toHaveBeenCalledTimes(1);
    release?.(42);
    await expect(first).resolves.toBe(42);
    await expect(second).resolves.toBe(42);
  });

  it("expires values and bounds storage", () => {
    const cache = new BoundedTtlCache<number>(2);
    cache.set("a", 1, 1_000, 0);
    cache.set("b", 2, 1_000, 0);
    cache.set("c", 3, 1_000, 0);
    expect(cache.get("a", 1)).toBeUndefined();
    expect(cache.get("b", 1)).toBe(2);
    expect(cache.get("b", 1_001)).toBeUndefined();
  });

  it("does not repopulate or evict after clear while a fetch is in flight", async () => {
    const cache = new BoundedTtlCache<string>(10);
    let releaseOld: ((value: string) => void) | undefined;
    let releaseNew: ((value: string) => void) | undefined;
    const oldFetch = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseOld = resolve;
        }),
    );
    const newFetch = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseNew = resolve;
        }),
    );
    const oldPending = cache.getOrFetch("key", 1_000, oldFetch);
    cache.clear();
    const newPending = cache.getOrFetch("key", 1_000, newFetch);
    releaseOld?.("stale");
    await expect(oldPending).resolves.toBe("stale");
    expect(cache.get("key", 1)).toBeUndefined();
    // The stale finally must not drop the newer in-flight promise.
    expect(cache.getOrFetch("key", 1_000, newFetch)).toBe(newPending);
    expect(newFetch).toHaveBeenCalledTimes(1);
    releaseNew?.("fresh");
    await expect(newPending).resolves.toBe("fresh");
    expect(cache.get("key", 1)).toBe("fresh");
  });
});

describe("BoundedTtlCache shouldCache predicate", () => {
  it("serves cacheable:false outcomes without storing them, so the next call refetches", async () => {
    const cache = new BoundedTtlCache<CacheableResult<number | null>>(10);
    let calls = 0;
    const fetchValue = vi.fn(async (): Promise<CacheableResult<number | null>> => {
      calls += 1;
      return calls === 1 ? { value: null, cacheable: false } : { value: 7, cacheable: true };
    });
    const first = await cache.getOrFetch("key", 10_000, fetchValue, 1_000, (r) => r.cacheable);
    expect(first.value).toBeNull();
    const second = await cache.getOrFetch("key", 10_000, fetchValue, 1_001, (r) => r.cacheable);
    expect(second.value).toBe(7);
    expect(fetchValue).toHaveBeenCalledTimes(2);
    // The cacheable success is stored and served without another fetch.
    const third = await cache.getOrFetch("key", 10_000, fetchValue, 1_002, (r) => r.cacheable);
    expect(third.value).toBe(7);
    expect(fetchValue).toHaveBeenCalledTimes(2);
  });
});

describe("PublicProviderBreaker", () => {
  it("opens after consecutive failures and allows one trial after cooldown", () => {
    const breaker = new PublicProviderBreaker(3, 1_000);
    breaker.recordFailure(0);
    breaker.recordFailure(0);
    expect(breaker.canTry(0)).toBe(true);
    breaker.recordFailure(0);
    expect(breaker.canTry(999)).toBe(false);
    expect(breaker.canTry(1_000)).toBe(true);
    // The first post-cooldown call reserves the half-open probe.
    expect(breaker.canTry(1_000)).toBe(false);
    breaker.recordSuccess();
    expect(breaker.canTry(1_001)).toBe(true);
  });

  it("reopens the cooldown when the half-open trial fails", () => {
    const breaker = new PublicProviderBreaker(1, 1_000);
    breaker.recordFailure(0);
    expect(breaker.canTry(1_000)).toBe(true);
    breaker.recordFailure(1_000);
    expect(breaker.canTry(1_500)).toBe(false);
    expect(breaker.canTry(2_000)).toBe(true);
  });

  it("does not wedge when a half-open trial is abandoned before recording an outcome", () => {
    const breaker = new PublicProviderBreaker(1, 1_000, 500);
    breaker.recordFailure(0);
    // First post-cooldown call claims the trial; no outcome is recorded.
    expect(breaker.canTry(1_000)).toBe(true);
    // Still claimed inside the trial bound: no concurrent trial.
    expect(breaker.canTry(1_400)).toBe(false);
    // After the bound the abandoned trial may be re-claimed (liveness), and
    // the fresh claim again admits exactly one trial.
    expect(breaker.canTry(1_500)).toBe(true);
    expect(breaker.canTry(1_500)).toBe(false);
    expect(breaker.canTry(1_999)).toBe(false);
    expect(breaker.canTry(2_000)).toBe(true);
    breaker.recordSuccess();
    expect(breaker.canTry(2_001)).toBe(true);
  });

  it("falls back to the default trial bound for a non-positive timeout", () => {
    const breaker = new PublicProviderBreaker(1, 1_000, 0);
    breaker.recordFailure(0);
    expect(breaker.canTry(1_000)).toBe(true);
    // Default bound is 30s: an immediate second claim is still refused.
    expect(breaker.canTry(2_000)).toBe(false);
    expect(breaker.canTry(1_000 + 30_000)).toBe(true);
  });

  it("re-claims after an abandoned trial and closes on the fresh trial outcome", () => {
    const breaker = new PublicProviderBreaker(1, 1_000, 500);
    breaker.recordFailure(0);
    expect(breaker.canTry(1_000)).toBe(true);
    // Abandoned: caller never recorded an outcome.
    expect(breaker.canTry(1_600)).toBe(true);
    breaker.recordFailure(1_600);
    expect(breaker.canTry(2_000)).toBe(false);
    expect(breaker.canTry(2_600)).toBe(true);
  });
});

describe("RequestPacer", () => {
  it("spaces callers by the configured interval", async () => {
    const pacer = new RequestPacer(10);
    const started = Date.now();
    await pacer.wait();
    await pacer.wait();
    expect(Date.now() - started).toBeGreaterThanOrEqual(5);
  });
});
