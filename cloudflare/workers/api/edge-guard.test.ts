import { describe, it, expect } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker, { type Env } from "./index";
import {
  FixedWindowRateLimiter,
  TtlCache,
  nonNegativeIntFromEnv,
  positiveIntFromEnv,
} from "./lib/edge-guard";
import { buildRequest } from "./test-utils";

const testEnv = env as unknown as Env;

describe("FixedWindowRateLimiter", () => {
  it("allows up to the limit then denies until the window resets", () => {
    const limiter = new FixedWindowRateLimiter();
    const start = 1_000_000;
    const first = limiter.hit("ip:a", 2, 60_000, start);
    expect(first).toMatchObject({ allowed: true, limit: 2, remaining: 1, retryAfterSeconds: 0 });
    const second = limiter.hit("ip:a", 2, 60_000, start + 1_000);
    expect(second).toMatchObject({ allowed: true, limit: 2, remaining: 0 });
    const blocked = limiter.hit("ip:a", 2, 60_000, start + 2_000);
    expect(blocked).toMatchObject({ allowed: false, remaining: 0 });
    expect(blocked.retryAfterSeconds).toBe(58);
    const reset = limiter.hit("ip:a", 2, 60_000, start + 60_000);
    expect(reset).toMatchObject({ allowed: true, remaining: 1 });
  });

  it("tracks buckets independently per key", () => {
    const limiter = new FixedWindowRateLimiter();
    const start = 5_000;
    expect(limiter.hit("ip:a", 1, 60_000, start).allowed).toBe(true);
    expect(limiter.hit("ip:a", 1, 60_000, start).allowed).toBe(false);
    expect(limiter.hit("ip:b", 1, 60_000, start).allowed).toBe(true);
  });

  it("stays bounded by maxKeys and drops expired buckets first", () => {
    const limiter = new FixedWindowRateLimiter(2);
    limiter.hit("a", 5, 1000, 0);
    limiter.hit("b", 5, 1000, 100);
    limiter.hit("c", 5, 1000, 1000);
    expect(limiter.size).toBe(2);
    expect(limiter.hit("a", 5, 1000, 1000).allowed).toBe(true);
  });

  it("resets all buckets", () => {
    const limiter = new FixedWindowRateLimiter();
    limiter.hit("ip:a", 1, 60_000, 0);
    limiter.reset();
    expect(limiter.size).toBe(0);
    expect(limiter.hit("ip:a", 1, 60_000, 0).allowed).toBe(true);
  });
});

describe("TtlCache", () => {
  it("returns entries until the ttl expires", () => {
    const cache = new TtlCache<string>();
    cache.set("k", "v", 1_000, 100);
    expect(cache.get("k", 1099)).toBe("v");
    expect(cache.get("k", 1100)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("ignores non-positive ttls and evicts the oldest entry past capacity", () => {
    const cache = new TtlCache<string>(2);
    cache.set("zero", "v", 0, 0);
    expect(cache.get("zero", 0)).toBeUndefined();
    cache.set("a", "1", 10_000, 0);
    cache.set("b", "2", 10_000, 0);
    cache.set("c", "3", 10_000, 0);
    expect(cache.size).toBe(2);
    expect(cache.get("a", 0)).toBeUndefined();
    expect(cache.get("b", 0)).toBe("2");
    expect(cache.get("c", 0)).toBe("3");
  });

  it("clears all entries", () => {
    const cache = new TtlCache<string>();
    cache.set("a", "1", 10_000, 0);
    cache.clear();
    expect(cache.get("a", 0)).toBeUndefined();
  });
});

describe("env parsing helpers", () => {
  it("parses positive and non-negative integers with fallbacks", () => {
    expect(positiveIntFromEnv(undefined, 9)).toBe(9);
    expect(positiveIntFromEnv("", 9)).toBe(9);
    expect(positiveIntFromEnv("0", 9)).toBe(9);
    expect(positiveIntFromEnv("-5", 9)).toBe(9);
    expect(positiveIntFromEnv("not-a-number", 9)).toBe(9);
    expect(positiveIntFromEnv("42", 9)).toBe(42);
    expect(nonNegativeIntFromEnv(undefined, 9)).toBe(9);
    expect(nonNegativeIntFromEnv("0", 9)).toBe(0);
    expect(nonNegativeIntFromEnv("-1", 9)).toBe(9);
    expect(nonNegativeIntFromEnv("7", 9)).toBe(7);
  });
});

describe("edge guard routes", () => {
  it("answers a fast 429 with Retry-After before auth or D1", async () => {
    const limitedEnv = {
      ...testEnv,
      EDGE_RATE_LIMIT_MAX: "2",
      EDGE_RATE_LIMIT_WINDOW_MS: "60000",
    } as unknown as Env;
    const ip = { "CF-Connecting-IP": "203.0.113.51" };
    const first = await worker.fetch(
      buildRequest("GET", "/v1/whoami", undefined, ip),
      limitedEnv,
      createExecutionContext(),
    );
    expect(first.status).toBe(401);
    const second = await worker.fetch(
      buildRequest("GET", "/v1/whoami", undefined, ip),
      limitedEnv,
      createExecutionContext(),
    );
    expect(second.status).toBe(401);
    const third = await worker.fetch(
      buildRequest("GET", "/v1/whoami", undefined, ip),
      limitedEnv,
      createExecutionContext(),
    );
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(third.headers.get("X-RateLimit-Remaining")).toBe("0");
    const body = (await third.json()) as { error: string };
    expect(body.error).toContain("Rate limit exceeded");
  });

  it("does not bucket service-binding traffic without a client IP together", async () => {
    const limitedEnv = {
      ...testEnv,
      EDGE_RATE_LIMIT_MAX: "1",
      EDGE_RATE_LIMIT_WINDOW_MS: "60000",
    } as unknown as Env;
    for (let i = 0; i < 3; i += 1) {
      const response = await worker.fetch(
        buildRequest("GET", "/v1/whoami"),
        limitedEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(401);
    }
  });

  it("serves repeat public stats GETs from the hot-GET cache", async () => {
    const cachedEnv = {
      ...testEnv,
      EDGE_CACHE_TTL_MS: "60000",
    } as unknown as Env;
    const ip = { "CF-Connecting-IP": "203.0.113.52" };
    const first = await worker.fetch(
      buildRequest("GET", "/v1/stats/public", undefined, ip),
      cachedEnv,
      createExecutionContext(),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Prism-Cache")).toBe("MISS");
    expect(first.headers.get("Cache-Control")).toContain("max-age=300");
    const firstBody = (await first.json()) as { generatedAt: string };

    const second = await worker.fetch(
      buildRequest("GET", "/v1/stats/public", undefined, ip),
      cachedEnv,
      createExecutionContext(),
    );
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Prism-Cache")).toBe("HIT");
    const secondBody = (await second.json()) as { generatedAt: string };
    expect(secondBody).toEqual(firstBody);
  });
});
