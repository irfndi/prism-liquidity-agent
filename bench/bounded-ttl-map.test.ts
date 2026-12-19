import { describe, expect, it } from "vitest";
import { BoundedTtlMap } from "../engine/bounded-ttl-map.js";

interface TestClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
}

function makeClock(start = 1_000): TestClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe("BoundedTtlMap", () => {
  it("evicts the least-recently-used entry when the bound is exceeded", () => {
    const cache = new BoundedTtlMap<string, number>({
      maxEntries: 2,
      ttlMs: 1_000,
      now: () => 0,
    });
    cache.set("a", 1);
    cache.set("b", 2);
    // Touch "a" so "b" becomes the eviction candidate.
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);

    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("deletes expired entries on read and reports them stale to hasFresh", () => {
    const clock = makeClock();
    const cache = new BoundedTtlMap<string, string>({
      maxEntries: 8,
      ttlMs: 100,
      now: clock.now,
    });
    cache.set("pool", "client");
    clock.advance(101);

    expect(cache.hasFresh("pool")).toBe(false);
    expect(cache.get("pool")).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("refreshes recency and age when an existing key is replaced", () => {
    const clock = makeClock();
    const cache = new BoundedTtlMap<string, string>({
      maxEntries: 2,
      ttlMs: 100,
      now: clock.now,
    });
    cache.set("a", "old");
    cache.set("b", "other");
    clock.advance(80);
    cache.set("a", "new");
    cache.set("c", "third");

    expect(cache.get("a")).toBe("new");
    expect(cache.get("b")).toBeNull();
    expect(cache.get("c")).toBe("third");
  });

  it("stores nothing when the bound is zero (disabled cache)", () => {
    const cache = new BoundedTtlMap<string, number>({
      maxEntries: 0,
      ttlMs: 1_000,
      now: () => 0,
    });
    cache.set("a", 1);
    expect(cache.size).toBe(0);
    expect(cache.get("a")).toBeNull();
  });

  it("rejects invalid bounds instead of silently retaining values", () => {
    expect(() => new BoundedTtlMap({ maxEntries: -1, ttlMs: 1 })).toThrow(/maxEntries/);
    expect(() => new BoundedTtlMap({ maxEntries: 1, ttlMs: Number.NaN })).toThrow(/ttlMs/);
  });
});
