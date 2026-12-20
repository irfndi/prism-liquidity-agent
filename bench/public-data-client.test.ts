import { describe, expect, it, vi } from "vitest";
import {
  BoundedTtlCache,
  PublicProviderBreaker,
  RequestPacer,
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

  it("reclaims an abandoned half-open trial after its lease expires", () => {
    const breaker = new PublicProviderBreaker(1, 1_000, 2_000);
    breaker.recordFailure(0);
    expect(breaker.canTry(1_000)).toBe(true);
    // Still leased: a concurrent probe is refused.
    expect(breaker.canTry(2_999)).toBe(false);
    // Lease expired with no recorded outcome: the trial is reclaimed
    // instead of wedging the breaker until restart.
    expect(breaker.canTry(3_000)).toBe(true);
    expect(breaker.canTry(3_000)).toBe(false);
    breaker.recordSuccess();
    expect(breaker.canTry(3_001)).toBe(true);
  });

  it("releaseTrial frees a claimed trial immediately without recording an outcome", () => {
    const breaker = new PublicProviderBreaker(1, 1_000, 60_000);
    breaker.recordFailure(0);
    expect(breaker.canTry(1_000)).toBe(true);
    breaker.releaseTrial();
    // The cooldown is unchanged, so a fresh trial may claim right away.
    expect(breaker.canTry(1_000)).toBe(true);
    breaker.recordFailure(1_000);
    expect(breaker.canTry(1_999)).toBe(false);
    expect(breaker.canTry(2_000)).toBe(true);
  });

  it("releaseTrial is a no-op when no trial is claimed and does not close an open breaker", () => {
    const breaker = new PublicProviderBreaker(1, 1_000);
    breaker.releaseTrial();
    expect(breaker.canTry(0)).toBe(true);
    breaker.recordFailure(0);
    breaker.releaseTrial();
    expect(breaker.canTry(999)).toBe(false);
    expect(breaker.canTry(1_000)).toBe(true);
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
