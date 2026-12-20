import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consultSystemOneJudgments, SYSTEMONE_DISABLED } from "../engine/systemone-service.js";
import type { SystemOnePoolState } from "../engine/systemone-contract.js";
import { asFetch, isolateSystemOneEnv } from "./helpers.js";
import {
  checkSystemOneCallBudget,
  hydrateSystemOneBudgetFromRecords,
  isSystemOneBreakerOpen,
  parseSystemOneBreakerState,
  persistedSystemOneBreakerOpen,
  recordSystemOneCall,
  recordSystemOneFailure,
  recordSystemOneSpend,
  recordSystemOneSuccess,
  releaseSystemOneBudgetReservation,
  resetSystemOneBudgetForTest,
  restoreSystemOneBreakerState,
  serializeSystemOneBreakerState,
  setSystemOneGateForTest,
  systemOneBreakerState,
  systemOneCacheKey,
  systemOneCachedVerdict,
  systemOneFetch,
  systemOneGateStats,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneStoreVerdict,
  systemOneVerdictCacheSizeForTest,
  SystemOneLocalRefusalError,
} from "../engine/systemone-gate.js";

const TEST_POOL: SystemOnePoolState = {
  poolAddress: "PoolGate111111111111111111111111111111111111",
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  tvlUsd: 100_000,
  volume24hUsd: 50_000,
  fees24hUsd: 100,
  statsSource: "datapi",
  volumeAuthenticityKnown: true,
  feeIlRatioKnown: true,
  binUtilizationKnown: true,
  feeIlRatio: 2,
  volumeAuthenticity: 0.9,
  binUtilization: 0.5,
  volatilityStddev: 1.5,
  netDriftBins: 2,
  binStep: 20,
};

const TEST_CONFIG = {
  systemOneEnabled: true,
  systemOneProvider: "cloudflare-workers-ai",
  systemOneModel: "clef-2",
  cloudflareAccountId: "acct",
  cloudflareApiToken: "tok",
} as const;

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

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
});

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

  it("does not fetch when the caller aborts during the pacing wait", async () => {
    setSystemOneGateForTest({ intervalMs: 50 });
    let fetchCount = 0;
    mockFetchOnce(() => {
      fetchCount += 1;
      return okResponse();
    });
    const url = "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2";
    await systemOneFetch(url, { method: "POST" });
    const controller = new AbortController();
    const second = systemOneFetch(url, { method: "POST", signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchCount).toBe(1);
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
    // The HTTP layer no longer updates the breaker: the service owns terminal
    // accounting. Simulate that single failure record.
    recordSystemOneFailure("rate_limited");
    expect(systemOneBreakerState().failures).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    let refusal: Error | null = null;
    try {
      await systemOneFetch(
        "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
        { method: "POST" },
      );
    } catch (error) {
      refusal = error instanceof Error ? error : new Error(String(error));
    }
    expect(refusal).toBeInstanceOf(SystemOneLocalRefusalError);
    expect(fetchCount).toBe(1);
  });

  it("does not trust a provider response header as a local refusal", async () => {
    setSystemOneGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
    const spoofed = new Response(JSON.stringify({ code: 429 }), {
      status: 429,
      headers: { "x-systemone-local-refusal": "breaker" },
    });
    const out = await consultSystemOneJudgments(TEST_POOL, TEST_CONFIG, {
      fetchImpl: async () => spoofed,
    });
    expect(out.failure).toBe("rate_limited");
    expect(out.providerAttempted).toBe(true);
    expect(systemOneBreakerState().failures).toBe(1);
  });

  it("service owns terminal breaker accounting: real 429 counts once, malformed 200 escalates, local refusals do not", async () => {
    setSystemOneGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
    let mode: "429" | "invalid" = "429";
    mockFetchOnce(() =>
      mode === "429"
        ? rateLimitedResponse()
        : new Response(JSON.stringify({ answers: {} }), { status: 200 }),
    );
    const first = await consultSystemOneJudgments(TEST_POOL, TEST_CONFIG);
    expect(first.failure).toBe("rate_limited");
    expect(first.providerAttempted).toBe(true);
    expect(systemOneBreakerState().failures).toBe(1);
    expect(isSystemOneBreakerOpen()).toBe(true);

    // Local breaker refusal is not a provider response and must not extend the streak.
    const refused = await consultSystemOneJudgments(TEST_POOL, TEST_CONFIG);
    expect(refused.failure).toBe("rate_limited");
    expect(refused.providerAttempted).toBe(false);
    expect(refused.estimatedCostUsd).toBeNull();
    expect(systemOneBreakerState().failures).toBe(1);

    await vi.advanceTimersByTimeAsync(60_001);
    expect(isSystemOneBreakerOpen()).toBe(false);
    mode = "invalid";
    const malformed = await consultSystemOneJudgments(TEST_POOL, TEST_CONFIG);
    expect(malformed.failure).toBe("invalid");
    expect(malformed.providerAttempted).toBe(true);
    expect(malformed.estimatedCostUsd).not.toBeNull();
    // A 200 with malformed answers must not clear then re-arm the streak;
    // one more failure advances the escalation tier (2 instead of 1).
    expect(systemOneBreakerState().failures).toBe(2);
  });
});

describe("System One budget + persisted breaker state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
  });

  it("checks projected spend and reserves synchronously with admission release", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    recordSystemOneCall(nowMs);
    recordSystemOneSpend(4.999, nowMs);
    const blocked = checkSystemOneCallBudget({
      dailyBudgetUsd: 5,
      nowMs,
      estimatedCostUsd: 0.002,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("daily_budget");

    releaseSystemOneBudgetReservation({ nowMs, estimatedCostUsd: 4.999 });
    expect(systemOneGateStats(nowMs).callsThisHour).toBe(0);
    expect(systemOneGateStats(nowMs).spendTodayUsd).toBe(0);
  });

  it("hydrates rolling-hour calls and today's spend from attempted persisted records only", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    hydrateSystemOneBudgetFromRecords(
      [
        {
          timestamp: nowMs - 10 * 60_000,
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 2,
        },
        {
          timestamp: nowMs - 5 * 60_000,
          fromCache: true,
          providerAttempted: true,
          estimatedCostUsd: 2,
        },
        {
          timestamp: nowMs - 4 * 60_000,
          fromCache: false,
          providerAttempted: false,
          estimatedCostUsd: null,
        },
        {
          timestamp: nowMs - 2 * 60 * 60_000,
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 1,
        },
      ],
      nowMs,
    );
    const stats = systemOneGateStats(nowMs);
    expect(stats.callsThisHour).toBe(1);
    expect(stats.spendTodayUsd).toBeCloseTo(3, 10);
    expect(checkSystemOneCallBudget({ maxCallsPerHour: 1, dailyBudgetUsd: 5, nowMs }).allowed).toBe(
      false,
    );
  });

  it("restores calls/spend from reservation timestamps and counts one batch request once", () => {
    const nowMs = Date.parse("2026-12-20T00:30:00.000Z");
    hydrateSystemOneBudgetFromRecords(
      [
        {
          timestamp: nowMs - 1_000,
          budgetReservedAtMs: nowMs - 10 * 60_000,
          requestId: "batch-1",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.002,
        },
        {
          timestamp: nowMs - 1_000,
          budgetReservedAtMs: nowMs - 10 * 60_000,
          requestId: "batch-1",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.003,
        },
        {
          // Reserved before UTC midnight: charged to yesterday, not today.
          timestamp: nowMs - 10_000,
          budgetReservedAtMs: nowMs - 45 * 60_000,
          requestId: "batch-yesterday",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 4,
        },
      ],
      nowMs,
    );
    const stats = systemOneGateStats(nowMs);
    expect(stats.callsThisHour).toBe(2);
    expect(stats.spendTodayUsd).toBeCloseTo(0.005, 10);
  });

  it("publishes breaker state and reports unknown when persisted state is absent", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    expect(persistedSystemOneBreakerOpen(null, nowMs)).toBeNull();
    expect(persistedSystemOneBreakerOpen("not-json", nowMs)).toBeNull();
    expect(parseSystemOneBreakerState(null)).toBeNull();
    expect(persistedSystemOneBreakerOpen(serializeSystemOneBreakerState(), nowMs)).toBe(false);
    vi.setSystemTime(nowMs);
    recordSystemOneFailure("rate_limited");
    const serialized = serializeSystemOneBreakerState();
    expect(persistedSystemOneBreakerOpen(serialized, nowMs + 1_000)).toBe(true);
    expect(isSystemOneBreakerOpen(nowMs + 61_000)).toBe(false);
    // The persisted SNAPSHOT (not just the live breaker) must read closed
    // after the deadline; a failure count alone must never mean open.
    expect(persistedSystemOneBreakerOpen(serialized, nowMs + 61_000)).toBe(false);
  });

  it("restores the failure streak after cooldown expiry and clears it on success", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    restoreSystemOneBreakerState({ cooldownUntil: nowMs - 1, failures: 3 }, nowMs);
    expect(systemOneBreakerState()).toEqual({ cooldownUntil: 0, failures: 3 });
    restoreSystemOneBreakerState({ cooldownUntil: nowMs + 1_000, failures: 1 }, nowMs);
    recordSystemOneSuccess();
    expect(systemOneBreakerState()).toEqual({ cooldownUntil: 0, failures: 0 });
  });

  it("counts a full durable reservation once instead of its per-pool shares", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    hydrateSystemOneBudgetFromRecords(
      [
        {
          timestamp: nowMs,
          budgetReservedAtMs: nowMs,
          requestId: "batch-reserved",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.005,
          budgetReservation: true,
        },
        {
          timestamp: nowMs,
          budgetReservedAtMs: nowMs,
          requestId: "batch-reserved",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.002,
        },
        {
          timestamp: nowMs,
          budgetReservedAtMs: nowMs,
          requestId: "batch-reserved",
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.003,
        },
      ],
      nowMs,
    );
    const stats = systemOneGateStats(nowMs);
    expect(stats.callsThisHour).toBe(1);
    expect(stats.spendTodayUsd).toBeCloseTo(0.005, 10);
  });
});

describe("systemOne verdict cache", () => {
  beforeEach(() => {
    resetSystemOneVerdictCacheForTest();
    resetSystemOneGateForTest();
  });

  afterEach(() => {
    resetSystemOneVerdictCacheForTest();
    resetSystemOneGateForTest();
  });

  const okJudgments = {
    ...SYSTEMONE_DISABLED,
    ok: true,
    failure: null,
    regimeStressNoul: 0.2,
  };

  it("misses empty, hits stored ok:true, expires past TTL", () => {
    const key = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolA",
      statsSource: "datapi",
      netDriftBins: 7,
    });
    expect(systemOneCachedVerdict(key, 1_000)).toBeNull();
    systemOneStoreVerdict(key, okJudgments, 1_000);
    expect(systemOneCachedVerdict(key, 1_000 + 44 * 60_000)).toEqual(okJudgments);
    expect(systemOneCachedVerdict(key, 1_000 + 46 * 60_000)).toBeNull();
  });

  it("negative-caches failures with a short TTL and never as ok:true", () => {
    const key = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolFail",
      statsSource: "datapi",
      netDriftBins: 1,
    });
    const failed = { ...SYSTEMONE_DISABLED, failure: "invalid", ok: false };
    systemOneStoreVerdict(key, failed, 1_000);
    expect(systemOneCachedVerdict(key, 1_000 + 30_000)).toEqual(failed);
    expect(systemOneCachedVerdict(key, 1_000 + 30_000)?.ok).toBe(false);
    expect(systemOneCachedVerdict(key, 1_000 + 3 * 60_000)).toBeNull();
  });

  it("key is provider:model:contractVersion:pool:coarseFingerprint; 1-bin ticks survive", () => {
    const base = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "v2",
      poolAddress: "poolA",
      statsSource: "datapi",
      netDriftBins: 7,
      volatilityStddev: 1.5,
      binUtilizationKnown: true,
      feeIlRatioKnown: true,
      volumeAuthenticityKnown: true,
    });
    expect(base.startsWith("cloudflare-workers-ai:clef-2:v2:poolA:")).toBe(true);
    // Same regime bucket (bin tick / small drift jitter stays cached).
    expect(
      systemOneCacheKey({
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "v2",
        poolAddress: "poolA",
        statsSource: "datapi",
        netDriftBins: 6,
        volatilityStddev: 1.5,
        binUtilizationKnown: true,
        feeIlRatioKnown: true,
        volumeAuthenticityKnown: true,
      }),
    ).toBe(base);
    expect(
      systemOneCacheKey({
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "v2",
        poolAddress: "poolA",
        statsSource: "datapi",
        netDriftBins: 13,
        volatilityStddev: 1.5,
        binUtilizationKnown: true,
        feeIlRatioKnown: true,
        volumeAuthenticityKnown: true,
      }),
    ).not.toBe(base);
    expect(
      systemOneCacheKey({
        provider: "gemini-decisions",
        model: "gemini-decision-2",
        contractVersion: "v2",
        poolAddress: "poolA",
        statsSource: "datapi",
        netDriftBins: 7,
      }),
    ).not.toBe(base);
    expect(
      systemOneCacheKey({
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        contractVersion: "v2",
        poolAddress: "poolA",
        statsSource: "geckoterminal",
        netDriftBins: 7,
      }),
    ).not.toBe(base);
  });

  it("bounds the cache LRU instead of clearing the whole map at 1000", () => {
    setSystemOneGateForTest({ maxCacheEntries: 2 });
    systemOneStoreVerdict("k1", okJudgments, 1_000);
    systemOneStoreVerdict("k2", okJudgments, 1_000);
    // Touch k1 so k2 becomes the oldest.
    expect(systemOneCachedVerdict("k1", 2_000)).toEqual(okJudgments);
    systemOneStoreVerdict("k3", okJudgments, 2_000);
    expect(systemOneVerdictCacheSizeForTest()).toBe(2);
    expect(systemOneCachedVerdict("k1", 2_000)).toEqual(okJudgments);
    expect(systemOneCachedVerdict("k2", 2_000)).toBeNull();
  });
});
