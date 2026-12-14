import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYSTEMONE_DISABLED } from "../engine/systemone-service.js";
import { asFetch } from "./helpers.js";
import {
  systemOneCacheKey,
  systemOneCachedVerdict,
  systemOneFetch,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneStoreVerdict,
  setSystemOneGateForTest,
} from "../engine/systemone-gate.js";

function mockFetchOnce(
  impl: (url: string | URL | Request, init?: RequestInit) => Response | Promise<Response>,
): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(asFetch(impl));
}

function okResponse(): Response {
  return new Response(JSON.stringify({ model: "systemOne-1.13.0", answers: {} }), { status: 200 });
}

function rateLimitedResponse(): Response {
  return new Response(JSON.stringify({ code: 429, message: "Too many requests" }), {
    status: 429,
    headers: { "Content-Type": "application/json" },
  });
}

describe("systemOneFetch traffic gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSystemOneGateForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetSystemOneGateForTest();
  });

  it("passes traffic through when idle", async () => {
    setSystemOneGateForTest({ intervalMs: 0 });
    let fetchCount = 0;
    mockFetchOnce(() => {
      fetchCount += 1;
      return okResponse();
    });
    const res = await systemOneFetch(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    expect(fetchCount).toBe(1);
  });

  it("paces requests to the configured interval", async () => {
    setSystemOneGateForTest({ intervalMs: 50 });
    let fetchCount = 0;
    mockFetchOnce(() => {
      fetchCount += 1;
      return okResponse();
    });

    const first = systemOneFetch(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
      { method: "POST" },
    );
    await vi.advanceTimersByTimeAsync(0);
    await first;

    const second = systemOneFetch(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
      { method: "POST" },
    );
    await vi.advanceTimersByTimeAsync(25);
    expect(fetchCount).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    await second;
    expect(fetchCount).toBe(2);
  });

  it("fails fast with a synthetic 429 while the breaker cooldown is open", async () => {
    setSystemOneGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
    let fetchCount = 0;
    mockFetchOnce(() => {
      fetchCount += 1;
      return rateLimitedResponse();
    });

    const first = await systemOneFetch(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
      { method: "POST" },
    );
    expect(first.status).toBe(429);
    expect(fetchCount).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const second = await systemOneFetch(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
      { method: "POST" },
    );
    expect(second.status).toBe(429);
    expect(fetchCount).toBe(1);
  });
});

describe("systemOne verdict cache", () => {
  beforeEach(() => {
    resetSystemOneVerdictCacheForTest();
  });

  afterEach(() => {
    resetSystemOneVerdictCacheForTest();
  });

  it("misses empty, hits stored, expires past TTL", () => {
    const key = systemOneCacheKey("poolA", "datapi", 7, 5000);
    expect(systemOneCachedVerdict(key, 1_000)).toBeNull();
    systemOneStoreVerdict(key, SYSTEMONE_DISABLED, 1_000);
    expect(systemOneCachedVerdict(key, 1_000 + 44 * 60_000)).toBe(SYSTEMONE_DISABLED);
    expect(systemOneCachedVerdict(key, 1_000 + 46 * 60_000)).toBeNull();
  });

  it("buckets regimes: drift/active-bin/source moves re-consult", () => {
    const base = systemOneCacheKey("poolA", "datapi", 7, 5000);
    expect(systemOneCacheKey("poolA", "datapi", 9, 5000)).toBe(base);
    expect(systemOneCacheKey("poolA", "datapi", 13, 5000)).not.toBe(base);
    expect(systemOneCacheKey("poolA", "datapi", 7, 5001)).not.toBe(base);
    expect(systemOneCacheKey("poolA", "geckoterminal", 7, 5000)).not.toBe(base);
    expect(systemOneCacheKey("poolA", "datapi", null, 5000)).not.toBe(base);
    expect(systemOneCacheKey("poolB", "datapi", 7, 5000)).not.toBe(base);
  });
});
