import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  MeteoraDatapiLive,
  datapiStatsFromDiscovered,
  datapiTokenMetadataHints,
  enrichPoolWithDatapi,
  parseMeteoraPoolStats,
  readTokenDecimals,
} from "../engine/meteora-datapi-service.js";
import { MeteoraDatapiService } from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig, makeDatapiStats, makePool, mockFetch } from "./helpers.js";

const SAMPLE_POOL_RESPONSE = {
  address: "PoolABC111",
  name: "SOL-USDC",
  token_x: {
    address: "So11111111111111111111111111111111111111112",
    symbol: "SOL",
    decimals: 9,
    price: 151.25,
    freeze_authority_disabled: true,
    is_verified: false,
  },
  token_y: {
    address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    symbol: "USDC",
    decimals: 6,
    price: 1,
    freeze_authority_disabled: false,
    is_verified: true,
  },
  pool_config: { bin_step: 10, base_fee_pct: 0.2, max_fee_pct: 0, protocol_fee_pct: 5 },
  dynamic_fee_pct: 0.05,
  tvl: 1_234_567.89,
  current_price: 151.25,
  apr: 0.0042,
  apy: 4.63,
  has_farm: true,
  farm_apr: 0,
  farm_apy: 0,
  volume: { "30m": 10, "1h": 20, "2h": 40, "4h": 80, "12h": 200, "24h": 456_789.12 },
  fees: { "30m": 1, "1h": 2, "2h": 4, "4h": 8, "12h": 20, "24h": 1_234.56 },
  fee_tvl_ratio: {
    "30m": 0.0001,
    "1h": 0.0002,
    "2h": 0.0004,
    "4h": 0.0008,
    "12h": 0.002,
    "24h": 0.001,
  },
  is_blacklisted: false,
  launchpad: "",
  tags: [],
};

function makeLayer() {
  return Layer.provide(MeteoraDatapiLive, Layer.succeed(ConfigService, defaultAppConfig()));
}

describe("MeteoraDatapiService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses a pool response into typed stats", async () => {
    const restore = mockFetch(() =>
      Promise.resolve(new Response(JSON.stringify(SAMPLE_POOL_RESPONSE), { status: 200 })),
    );
    try {
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolData("PoolABC111");
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(stats).not.toBeNull();
      expect(stats!.address).toBe("PoolABC111");
      expect(stats!.tvlUsd).toBeCloseTo(1_234_567.89);
      expect(stats!.volume24hUsd).toBeCloseTo(456_789.12);
      expect(stats!.fees24hUsd).toBeCloseTo(1_234.56);
      expect(stats!.feeTvlRatio24h).toBeCloseTo(0.001);
      expect(stats!.feeTvlRatio12h).toBeCloseTo(0.002);
      expect(stats!.feeTvlRatio1h).toBeCloseTo(0.0002);
      expect(stats!.dynamicFeePct).toBeCloseTo(0.05);
      expect(stats!.baseFeePct).toBeCloseTo(0.2);
      expect(stats!.hasFarm).toBe(true);
      expect(stats!.isBlacklisted).toBe(false);
      expect(stats!.tokenXFreezeAuthorityDisabled).toBe(true);
      expect(stats!.tokenYFreezeAuthorityDisabled).toBe(false);
      expect(stats!.tokenXVerified).toBe(false);
      expect(stats!.tokenYVerified).toBe(true);
      expect(stats!.tokenXPriceUsd).toBeCloseTo(151.25);
      expect(stats!.tokenYPriceUsd).toBe(1);
      expect(stats!.tokenXMint).toBe(SAMPLE_POOL_RESPONSE.token_x.address);
      expect(stats!.tokenYMint).toBe(SAMPLE_POOL_RESPONSE.token_y.address);
      expect(stats!.tokenXDecimals).toBe(9);
      expect(stats!.tokenYDecimals).toBe(6);
    } finally {
      restore();
    }
  });

  it.each([
    { name: "string value", value: "true" },
    { name: "missing value", value: undefined },
  ])("preserves an unknown blacklist flag for fail-closed screening ($name)", ({ value }) => {
    const raw = {
      ...SAMPLE_POOL_RESPONSE,
      is_blacklisted: value,
    };
    const stats = parseMeteoraPoolStats(raw);
    expect(stats).not.toBeNull();
    expect(stats?.isBlacklisted).toBeNull();
  });

  it.each([
    { name: "missing price", price: undefined },
    { name: "negative price", price: -5 },
    { name: "zero price", price: 0 },
    { name: "string price", price: "150" },
    { name: "NaN price", price: Number.NaN },
    { name: "infinite price", price: Infinity },
  ])("nulls an unusable token price without throwing ($name, #325)", ({ price }) => {
    const stats = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_y: { ...SAMPLE_POOL_RESPONSE.token_y, price },
    });
    expect(stats).not.toBeNull();
    expect(stats?.tokenYPriceUsd).toBeNull();
    // The other leg is unaffected.
    expect(stats?.tokenXPriceUsd).toBeCloseTo(151.25);
  });

  it("preserves an explicit true blacklist flag", () => {
    const stats = parseMeteoraPoolStats({ ...SAMPLE_POOL_RESPONSE, is_blacklisted: true });
    expect(stats?.isBlacklisted).toBe(true);
  });

  it("reports a cached print's fetch time and a fresh print as null (30s dedupe)", async () => {
    // Regression (review 6426055928): the per-pool 30s cache re-serves the SAME
    // Data API row across fast cycles. Without the print's fetch time every
    // re-read looked like a new observation, so one cached low fee ratio could
    // satisfy a multi-tick fee-death confirmation on a held position.
    const restore = mockFetch(() =>
      Promise.resolve(new Response(JSON.stringify(SAMPLE_POOL_RESPONSE), { status: 200 })),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          const first = yield* datapi.getPoolDataObservation!("PoolABC111");
          const second = yield* datapi.getPoolDataObservation!("PoolABC111");
          return { first, second };
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(result.first).not.toBeNull();
      // A fetch from the API this call is a NEW print.
      expect(result.first!.observedAtMs).toBeNull();
      expect(result.second).not.toBeNull();
      // The cache hit re-serves that print with its original fetch time.
      expect(result.second!.observedAtMs).toBeTypeOf("number");
      expect(result.second!.stats).toBe(result.first!.stats);
    } finally {
      restore();
    }
  });

  it("(v) fetch failure → null (fallback), warning logged, no throw", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(() => Promise.reject(new TypeError("fetch failed")));
    try {
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolData("PoolABC111");
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(stats).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("(v-b) non-OK HTTP status → null (fallback), warning logged", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(() => Promise.resolve(new Response("rate limited", { status: 429 })));
    try {
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolData("PoolABC111");
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(stats).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("malformed payload → null (fallback), never crashes", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(() =>
      Promise.resolve(new Response(JSON.stringify({ unexpected: true }), { status: 200 })),
    );
    try {
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolData("PoolABC111");
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(stats).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

describe("MeteoraDatapiService outage breaker (AX-PERF review M2)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // One gen per test: the layer (and its breaker state) is built once for
  // the whole program, like prod. Separate runPromise calls would rebuild
  // the layer and reset the breaker between calls.
  function fetchPools(pools: readonly string[]) {
    return Effect.gen(function* () {
      const datapi = yield* MeteoraDatapiService;
      const out: Array<unknown> = [];
      for (const pool of pools) out.push(yield* datapi.getPoolData(pool));
      return out;
    }).pipe(Effect.provide(makeLayer()));
  }

  it("opens after 3 consecutive failures — later calls fetch nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: string[] = [];
    const restore = mockFetch((input) => {
      seen.push(String(input));
      return Promise.reject(new TypeError("fetch failed"));
    });
    try {
      const results = await Effect.runPromise(
        fetchPools(["BreakerPool1", "BreakerPool2", "BreakerPool3", "BreakerPool4"]),
      );
      expect(results).toEqual([null, null, null, null]);
      // 3 logical failures (retries included) then the breaker opens: the
      // 4th pool never reaches fetch at all.
      expect(seen.some((u) => u.includes("BreakerPool1"))).toBe(true);
      expect(seen.some((u) => u.includes("BreakerPool3"))).toBe(true);
      expect(seen.some((u) => u.includes("BreakerPool4"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("per-pool 404s never trip the breaker", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: string[] = [];
    const restore = mockFetch((input) => {
      seen.push(String(input));
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    try {
      const pools = ["Missing1", "Missing2", "Missing3", "Missing4", "Missing5"];
      const results = await Effect.runPromise(fetchPools(pools));
      expect(results).toEqual([null, null, null, null, null]);
      // All 5 pools attempted — the breaker never opened on 404s.
      for (const pool of pools) {
        expect(seen.some((u) => u.includes(pool))).toBe(true);
      }
    } finally {
      restore();
    }
  });

  it("after expiry one failure reopens immediately; success resets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fetchCount = 0;
    let failing = true;
    const restore = mockFetch(() => {
      fetchCount++;
      return failing
        ? Promise.reject(new TypeError("fetch failed"))
        : Promise.resolve(new Response(JSON.stringify(SAMPLE_POOL_RESPONSE), { status: 200 }));
    });
    try {
      const program = Effect.gen(function* () {
        const datapi = yield* MeteoraDatapiService;
        const counts: number[] = [];
        for (const pool of ["TrialPool1", "TrialPool2", "TrialPool3"]) {
          yield* datapi.getPoolData(pool);
        }
        counts.push(fetchCount);
        yield* datapi.getPoolData("TrialPool4"); // breaker open: no fetch
        counts.push(fetchCount);
        yield* Effect.sync(() => vi.advanceTimersByTime(31_000));
        yield* datapi.getPoolData("TrialPool5"); // trial fetch, fails, reopens
        counts.push(fetchCount);
        yield* datapi.getPoolData("TrialPool6"); // reopened: no fetch
        counts.push(fetchCount);
        yield* Effect.sync(() => {
          vi.advanceTimersByTime(31_000);
          failing = false;
        });
        const stats = yield* datapi.getPoolData("PoolABC111"); // success closes
        return { counts, statsOk: stats !== null };
      }).pipe(Effect.provide(makeLayer()));
      const { counts, statsOk } = await Effect.runPromise(program);
      expect(counts[0]!).toBeGreaterThan(0);
      expect(counts[1]!).toBe(counts[0]!); // 4th logical call never fetched
      expect(counts[2]!).toBeGreaterThan(counts[1]!); // trial after expiry fetched
      expect(counts[3]!).toBe(counts[2]!); // single trial failure reopened
      expect(statsOk).toBe(true);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });
});

describe("enrichPoolWithDatapi", () => {
  it("replaces heuristic volume/fees/tvl with real Data API values", () => {
    const pool = makePool({ tvlUsd: 50_000, volume24hUsd: 15_000, fees24hUsd: 150 });
    const enriched = enrichPoolWithDatapi(pool, {
      address: pool.address,
      name: "SOL-USDC",
      tvlUsd: 1_000_000,
      volume24hUsd: 456_789.12,
      fees24hUsd: 1_234.56,
      apr: 0.0042,
      apy: 4.63,
      currentPrice: 151.25,
      feeTvlRatio24h: 0.001,
      feeTvlRatio12h: 0.002,
      feeTvlRatio4h: null,
      feeTvlRatio2h: null,
      feeTvlRatio1h: 0.0002,
      feeTvlRatio30m: null,
      dynamicFeePct: 0.05,
      baseFeePct: 0.2,
      hasFarm: true,
      farmApr: 0,
      farmApy: 0,
      isBlacklisted: false,
      tokenXFreezeAuthorityDisabled: true,
      tokenYFreezeAuthorityDisabled: false,
      tokenXVerified: false,
      tokenYVerified: true,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXMint: SAMPLE_POOL_RESPONSE.token_x.address,
      tokenYMint: SAMPLE_POOL_RESPONSE.token_y.address,
      tokenXDecimals: 9,
      tokenYDecimals: 6,
      tokenXPriceUsd: 151.25,
      tokenYPriceUsd: 1,
    });
    expect(enriched.tvlUsd).toBe(1_000_000);
    expect(enriched.volume24hUsd).toBeCloseTo(456_789.12);
    expect(enriched.fees24hUsd).toBeCloseTo(1_234.56);
    expect(enriched.statsSource).toBe("datapi");
    expect(enriched.tokenXPriceUsd).toBeCloseTo(151.25);
    expect(enriched.tokenYPriceUsd).toBe(1);
    // On-chain identity fields are preserved.
    expect(enriched.activeBinId).toBe(pool.activeBinId);
    expect(enriched.currentPrice).toBe(pool.currentPrice);
  });

  it("keeps an existing pool quote price when datapi omits it (datapi > secondary > null, #325)", () => {
    const pool = makePool({ tokenYPriceUsd: 42 });
    const stats = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_y: { address: SAMPLE_POOL_RESPONSE.token_y.address, symbol: "SOL" },
    });
    expect(stats?.tokenYPriceUsd).toBeNull();
    const enriched = enrichPoolWithDatapi(pool, stats!);
    expect(enriched.tokenYPriceUsd).toBe(42);
    // A negative injected price never lands on PoolState either.
    const bad = enrichPoolWithDatapi(makePool(), {
      ...stats!,
      tokenXPriceUsd: -1,
      tokenYPriceUsd: -2,
    });
    expect(bad.tokenXPriceUsd).toBeNull();
    expect(bad.tokenYPriceUsd).toBeNull();
  });

  it("upgrades mint-prefix symbols from Data API symbols (FAUCAT class)", () => {
    const FAUCAT_MINT = "AUNQGCVWy4kXuaYmrpx9qgNibc3Ze2fS5oPnUTQiDBEo";
    const stats = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_x: { address: FAUCAT_MINT, symbol: "FAUCAT" },
    });
    expect(stats?.tokenXSymbol).toBe("FAUCAT");

    // Adapter read lagged metadata and stored the mint prefix: upgraded.
    const prefixPool = makePool({
      tokenX: FAUCAT_MINT,
      tokenXSymbol: "AUNQ",
      tokenY: "So11111111111111111111111111111111111111112",
      tokenYSymbol: "SOL",
    });
    expect(enrichPoolWithDatapi(prefixPool, stats!).tokenXSymbol).toBe("FAUCAT");

    // Already-resolved symbols are never overwritten by the payload.
    const resolvedPool = makePool({
      tokenX: FAUCAT_MINT,
      tokenXSymbol: "FAUCAT",
      tokenY: "So11111111111111111111111111111111111111112",
      tokenYSymbol: "SOL",
    });
    expect(enrichPoolWithDatapi(resolvedPool, stats!).tokenXSymbol).toBe("FAUCAT");

    // Payload without a symbol leaves the prefix as-is (no fabrication).
    const noSymbol = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_x: { address: FAUCAT_MINT },
    });
    expect(enrichPoolWithDatapi(prefixPool, noSymbol!).tokenXSymbol).toBe("AUNQ");

    // Whitespace-only payload symbols never clobber the readable prefix
    // fallback (AX-V sweep F, #382 leftover): parser nulls them and the
    // enrichment guard trims before upgrading.
    const whitespace = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_x: { address: FAUCAT_MINT, symbol: "   " },
    });
    expect(whitespace?.tokenXSymbol).toBeNull();
    expect(enrichPoolWithDatapi(prefixPool, whitespace!).tokenXSymbol).toBe("AUNQ");
    const padded = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_x: { address: FAUCAT_MINT, symbol: "  FAUCAT " },
    });
    expect(padded?.tokenXSymbol).toBe("FAUCAT");
  });
});

describe("MeteoraDatapiService.getPoolsData batching (BR28)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const poolRow = (address: string) => ({ ...SAMPLE_POOL_RESPONSE, address });

  it("batches comma-delimited pool_address filters at 100 pools per call and warms the cache", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch((input) => {
      const url = String(input);
      requestedUrls.push(url);
      const match = /pool_address=\[([^\]]*)\]/.exec(url);
      const addresses = match === null ? [] : match[1]!.split(",");
      return Promise.resolve(
        new Response(JSON.stringify({ data: addresses.map(poolRow) }), { status: 200 }),
      );
    });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          const batch = yield* datapi.getPoolsData!(["PoolBatchA", "PoolBatchB"]);
          const single = yield* datapi.getPoolData("PoolBatchA");
          return {
            batchSize: batch.size,
            batchAddresses: [...batch.keys()],
            singleAddress: single?.address ?? null,
          };
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]).toContain("page=1&page_size=100");
      expect(requestedUrls[0]).toContain("filter_by=pool_address=[PoolBatchA,PoolBatchB]");
      expect(result.batchSize).toBe(2);
      expect(result.batchAddresses).toEqual(["PoolBatchA", "PoolBatchB"]);
      expect(result.singleAddress).toBe("PoolBatchA");
    } finally {
      restore();
    }
  });

  it("chunks more than 100 addresses into multiple batch requests", async () => {
    const requestedUrls: string[] = [];
    const addresses = Array.from({ length: 101 }, (_, index) => `ChunkPool${index}`);
    const restore = mockFetch((input) => {
      requestedUrls.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          yield* datapi.getPoolsData!(addresses);
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(requestedUrls).toHaveLength(2);
      const first = /pool_address=\[([^\]]*)\]/.exec(requestedUrls[0]!)![1]!.split(",");
      const second = /pool_address=\[([^\]]*)\]/.exec(requestedUrls[1]!)![1]!.split(",");
      expect(first).toHaveLength(100);
      expect(second).toEqual(["ChunkPool100"]);
    } finally {
      restore();
    }
  });

  it("never trips the breaker for addresses missing from a successful batch response", async () => {
    let calls = 0;
    const restore = mockFetch((input) => {
      const url = String(input);
      calls += 1;
      if (url.includes("/pools?")) {
        const data = url.includes("PoolABC111") ? [SAMPLE_POOL_RESPONSE] : [];
        return Promise.resolve(new Response(JSON.stringify({ data }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify(SAMPLE_POOL_RESPONSE), { status: 200 }));
    });
    try {
      const found = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          for (const address of ["Missing1", "Missing2", "Missing3", "Missing4"]) {
            yield* datapi.getPoolsData!([address]);
          }
          const batch = yield* datapi.getPoolsData!(["PoolABC111"]);
          return batch.get("PoolABC111") ?? null;
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(found?.address).toBe("PoolABC111");
      expect(calls).toBe(5);
    } finally {
      restore();
    }
  });

  it("falls back to single-pool fetches when a batch request fails", async () => {
    const urls: string[] = [];
    const restore = mockFetch((input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/pools?")) {
        return Promise.resolve(new Response("bad request", { status: 400 }));
      }
      const match = /\/pools\/([^/?]+)$/.exec(url);
      const address = match?.[1] ?? "PoolABC111";
      return Promise.resolve(
        new Response(JSON.stringify({ ...SAMPLE_POOL_RESPONSE, address }), { status: 200 }),
      );
    });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolsData!(["FallbackA", "FallbackB"]);
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(result.get("FallbackA")?.address).toBe("FallbackA");
      expect(result.get("FallbackB")?.address).toBe("FallbackB");
      expect(urls.some((url) => url.includes("/pools?"))).toBe(true);
      expect(urls.filter((url) => url.includes("/pools/Fallback"))).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("keeps the single-pool breaker closed when the batch endpoint rejects filters", async () => {
    const urls: string[] = [];
    const restore = mockFetch((input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/pools?")) {
        return Promise.resolve(new Response("bad filter", { status: 400 }));
      }
      const match = /\/pools\/([^/?]+)$/.exec(url);
      const address = match?.[1] ?? "PoolABC111";
      if (address.startsWith("Missing")) {
        return Promise.resolve(new Response("not found", { status: 404 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ...SAMPLE_POOL_RESPONSE, address }), { status: 200 }),
      );
    });
    try {
      const healthy = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          yield* datapi.getPoolsData!(["Missing1"]);
          yield* datapi.getPoolsData!(["Missing2"]);
          return yield* datapi.getPoolsData!(["HealthyPool"]);
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(healthy.get("HealthyPool")?.address).toBe("HealthyPool");
      expect(urls.some((url) => url.includes("/pools/HealthyPool"))).toBe(true);
      expect(urls.filter((url) => url.includes("/pools?")).length).toBeLessThanOrEqual(1);
    } finally {
      restore();
    }
  });

  it("stops issuing batch chunks after an earlier chunk rejects filters", async () => {
    const urls: string[] = [];
    const addresses = Array.from({ length: 101 }, (_, index) => `ChunkFallback${index}`);
    const restore = mockFetch((input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/pools?")) {
        return Promise.resolve(new Response("bad filter", { status: 400 }));
      }
      const match = /\/pools\/([^/?]+)$/.exec(url);
      const address = match?.[1] ?? "ChunkFallback0";
      return Promise.resolve(
        new Response(JSON.stringify({ ...SAMPLE_POOL_RESPONSE, address }), { status: 200 }),
      );
    });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const datapi = yield* MeteoraDatapiService;
          return yield* datapi.getPoolsData!(addresses);
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(result.size).toBe(101);
      expect(urls.filter((url) => url.includes("/pools?")).length).toBe(1);
      expect(urls.filter((url) => url.includes("/pools/ChunkFallback"))).toHaveLength(101);
    } finally {
      restore();
    }
  });
});

describe("Data API token metadata hydration (BR25b)", () => {
  it("extracts complete mint/symbol/decimals hints from detail stats", () => {
    const stats = parseMeteoraPoolStats(SAMPLE_POOL_RESPONSE);
    expect(stats).not.toBeNull();
    expect(datapiTokenMetadataHints(stats)).toEqual([
      {
        mint: SAMPLE_POOL_RESPONSE.token_x.address,
        symbol: "SOL",
        decimals: 9,
      },
      {
        mint: SAMPLE_POOL_RESPONSE.token_y.address,
        symbol: "USDC",
        decimals: 6,
      },
    ]);
  });

  it("drops partial or invalid hints instead of caching guessed metadata", () => {
    expect(datapiTokenMetadataHints(null)).toEqual([]);
    expect(datapiTokenMetadataHints(makeDatapiStats())).toEqual([]);
    const partial = parseMeteoraPoolStats({
      ...SAMPLE_POOL_RESPONSE,
      token_x: { ...SAMPLE_POOL_RESPONSE.token_x, symbol: "   " },
      token_y: { ...SAMPLE_POOL_RESPONSE.token_y, decimals: "6" },
    });
    expect(partial?.tokenYDecimals).toBeNull();
    expect(datapiTokenMetadataHints(partial)).toEqual([]);
  });

  it("carries decimals and mints from a discovered universe/launch row", () => {
    const stats = datapiStatsFromDiscovered({
      address: "PoolBR25b",
      tvlUsd: 250_000,
      volume24hUsd: 80_000,
      fees24hUsd: 400,
      apr: 58,
      binStep: 10,
      tokenX: "MintX",
      tokenY: "MintY",
      tokenXSymbol: "XTOK",
      tokenYSymbol: "YTOK",
      tokenXDecimals: 6,
      tokenYDecimals: 9,
      feeYieldWindows: { "24h": 0.16 },
      isBlacklisted: false,
    });
    expect(stats.tokenXMint).toBe("MintX");
    expect(stats.tokenYMint).toBe("MintY");
    expect(stats.tokenXDecimals).toBe(6);
    expect(stats.tokenYDecimals).toBe(9);
    expect(datapiTokenMetadataHints(stats)).toEqual([
      { mint: "MintX", symbol: "XTOK", decimals: 6 },
      { mint: "MintY", symbol: "YTOK", decimals: 9 },
    ]);
  });

  it("validates decimals bounds (0..255 integers only)", () => {
    expect(readTokenDecimals(0)).toBe(0);
    expect(readTokenDecimals(255)).toBe(255);
    expect(readTokenDecimals(-1)).toBeNull();
    expect(readTokenDecimals(256)).toBeNull();
    expect(readTokenDecimals(6.5)).toBeNull();
    expect(readTokenDecimals("6")).toBeNull();
    expect(readTokenDecimals(null)).toBeNull();
  });
});
