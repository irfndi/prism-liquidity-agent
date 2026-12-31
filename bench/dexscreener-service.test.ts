import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  parseDexscreenerPoolStats,
  parseDexscreenerPoolsStats,
  parseDexscreenerTokenPrices,
  getDexscreenerTokenPrices,
  getDexscreenerPoolStats,
  getDexscreenerPoolsStats,
  clearDexscreenerCacheForTest,
  setDexscreenerRequestIntervalMsForTest,
  type FetchLike,
} from "../engine/dexscreener-service.js";
import { enrichPoolFromGecko } from "../engine/gecko-terminal-service.js";
import { makePool } from "./helpers.js";
import type { JsonValue } from "../engine/types.js";

// Live-probed shape (XST/SOL Meteora DLMM pool, DexScreener keyless, 2026-08-11):
// `pairs` is an array; volume.h24 and liquidity.usd are NUMBERS; priceUsd is a
// STRING; there is NO fees field of any kind.
const LIVE_RESPONSE = {
  schemaVersion: "1.0.0",
  pairs: [
    {
      chainId: "solana",
      dexId: "meteora",
      pairAddress: "FXc1BVyNDmqwSKbYD8JwMGq5uqsUov4BCjqnATAeyARk",
      labels: ["DLMM"],
      baseToken: { address: "XSTuo1fV7HHMhs4BYiwtrWSLsMCJNrooH2AssWTYZqP", symbol: "XST" },
      quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
      priceUsd: "0.05429",
      priceNative: "0.00036",
      volume: { h24: 4204820.6, h6: 1587627.93 },
      liquidity: { usd: 52747.44, base: 42261, quote: 665.6066 },
    },
  ],
};

const BASE_FEE_RATE = 0.003;

/** A 200 with `pairs: null` is how DexScreener reports an unknown pair. */
const NOT_FOUND_RESPONSE = { schemaVersion: "1.0.0", pairs: null, pair: null };

function fetchReturning(body: JsonValue, status = 200): FetchLike {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status }));
}

function fetchRejecting(error: Error): FetchLike {
  return () => Promise.reject(error);
}

describe("parseDexscreenerPoolStats", () => {
  it("parses the live shape: real volume + liquidity; fees = volume × baseFeeRate (no fee field)", () => {
    const stats = parseDexscreenerPoolStats(LIVE_RESPONSE, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(4_204_820.6);
    expect(stats!.tvlUsd).toBeCloseTo(52_747.44);
    // DexScreener has NO fee field → the binStep-derived baseFeeRate always
    // prices the REAL volume into fees.
    expect(stats!.fees24hUsd).toBeCloseTo(4_204_820.6 * BASE_FEE_RATE);
    expect(stats!.basePriceUsd).toBeCloseTo(0.05429);
    // #325: quote USD derived as base USD / priceNative (SOL ≈ $150.8 here).
    expect(stats!.quotePriceUsd).toBeCloseTo(0.05429 / 0.00036);
  });

  it("nulls the derived quote price when priceNative is missing/invalid (#325)", () => {
    const noNative = {
      pairs: [{ ...LIVE_RESPONSE.pairs[0], priceNative: undefined }],
    };
    const stats = parseDexscreenerPoolStats(noNative, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.quotePriceUsd).toBeNull();
    expect(stats!.basePriceUsd).toBeCloseTo(0.05429);
  });

  it("returns null when pairs is null (the live not-found shape)", () => {
    expect(parseDexscreenerPoolStats(NOT_FOUND_RESPONSE, BASE_FEE_RATE)).toBeNull();
  });

  it("returns null when the payload is not a usable pool object", () => {
    expect(parseDexscreenerPoolStats(null, BASE_FEE_RATE)).toBeNull();
    expect(parseDexscreenerPoolStats({ unexpected: true }, BASE_FEE_RATE)).toBeNull();
    expect(parseDexscreenerPoolStats({ pairs: [] }, BASE_FEE_RATE)).toBeNull();
  });

  it("returns null when 24h volume is missing or non-numeric", () => {
    const noVolume = { pairs: [{ liquidity: { usd: 5000000 } }] };
    const badVolume = { pairs: [{ volume: { h24: "n/a" }, liquidity: { usd: 5000000 } }] };
    expect(parseDexscreenerPoolStats(noVolume, BASE_FEE_RATE)).toBeNull();
    expect(parseDexscreenerPoolStats(badVolume, BASE_FEE_RATE)).toBeNull();
  });

  it("returns null for non-positive 24h volume (malformed data must not be marked measured)", () => {
    const zeroVol = { pairs: [{ volume: { h24: 0 }, liquidity: { usd: 5000000 } }] };
    const negativeVol = { pairs: [{ volume: { h24: -123.45 }, liquidity: { usd: 5000000 } }] };
    expect(parseDexscreenerPoolStats(zeroVol, BASE_FEE_RATE)).toBeNull();
    expect(parseDexscreenerPoolStats(negativeVol, BASE_FEE_RATE)).toBeNull();
  });

  it("reports null tvl (not a failure) when liquidity is missing", () => {
    const noLiquidity = { pairs: [{ volume: { h24: 1000000 } }] };
    const stats = parseDexscreenerPoolStats(noLiquidity, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(1_000_000);
  });

  it("nulls tvl for a ZERO liquidity with positive volume (dead/wash data must not be measured)", () => {
    const zeroLiq = { pairs: [{ volume: { h24: 23551730.42 }, liquidity: { usd: 0 } }] };
    const stats = parseDexscreenerPoolStats(zeroLiq, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeNull();
  });

  it("accepts the smallest strictly-positive liquidity (boundary: > 0 is usable)", () => {
    const tinyLiq = { pairs: [{ volume: { h24: 1000000 }, liquidity: { usd: 0.000001 } }] };
    const stats = parseDexscreenerPoolStats(tinyLiq, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeCloseTo(0.000001);
  });
});

describe("parseDexscreenerPoolStats order-flow and price-change telemetry", () => {
  interface PairTelemetryOverrides {
    readonly txns?: unknown;
    readonly priceChange?: unknown;
  }

  function pairWithTelemetry(extra: PairTelemetryOverrides = {}) {
    return {
      pairs: [
        {
          volume: { h24: 1_000_000 },
          liquidity: { usd: 100_000 },
          priceUsd: "1",
          priceNative: "1",
          txns: { h24: { buys: 1_200, sells: 800 } },
          priceChange: { m5: 1.25, h1: -3.5 },
          ...extra,
        },
      ],
    };
  }

  it("parses txns.h24 counts and priceChange.{m5,h1} percent points from the same pair JSON", () => {
    const stats = parseDexscreenerPoolStats(pairWithTelemetry(), BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.txns24hBuys).toBe(1_200);
    expect(stats!.txns24hSells).toBe(800);
    expect(stats!.priceChange5mPct).toBe(1.25);
    expect(stats!.priceChange1hPct).toBe(-3.5);
    // Existing measured fields stay untouched.
    expect(stats!.volume24hUsd).toBe(1_000_000);
    expect(stats!.tvlUsd).toBe(100_000);
  });

  it("keeps absent/unparseable telemetry null instead of fabricating values", () => {
    const absent = parseDexscreenerPoolStats(
      pairWithTelemetry({ txns: undefined, priceChange: undefined }),
      BASE_FEE_RATE,
    );
    expect(absent).not.toBeNull();
    expect(absent!.txns24hBuys).toBeNull();
    expect(absent!.txns24hSells).toBeNull();
    expect(absent!.priceChange5mPct).toBeNull();
    expect(absent!.priceChange1hPct).toBeNull();

    const malformed = parseDexscreenerPoolStats(
      pairWithTelemetry({
        txns: { h24: { buys: -1, sells: 1.5 } },
        priceChange: { m5: "n/a", h1: null },
      }),
      BASE_FEE_RATE,
    );
    expect(malformed!.txns24hBuys).toBeNull();
    expect(malformed!.txns24hSells).toBeNull();
    expect(malformed!.priceChange5mPct).toBeNull();
    expect(malformed!.priceChange1hPct).toBeNull();

    const nonFinite = parseDexscreenerPoolStats(
      pairWithTelemetry({
        txns: { h24: { buys: Number.NaN, sells: Number.POSITIVE_INFINITY } },
        priceChange: { m5: Number.NaN, h1: Number.NEGATIVE_INFINITY },
      }),
      BASE_FEE_RATE,
    );
    expect(nonFinite!.txns24hBuys).toBeNull();
    expect(nonFinite!.txns24hSells).toBeNull();
    expect(nonFinite!.priceChange5mPct).toBeNull();
    expect(nonFinite!.priceChange1hPct).toBeNull();
  });

  it("accepts zero transaction counts as valid non-negative integers", () => {
    const stats = parseDexscreenerPoolStats(
      pairWithTelemetry({ txns: { h24: { buys: 0, sells: 0 } } }),
      BASE_FEE_RATE,
    );
    expect(stats!.txns24hBuys).toBe(0);
    expect(stats!.txns24hSells).toBe(0);
  });

  it("carries telemetry through multi-pair batch parsing", () => {
    const parsed = parseDexscreenerPoolsStats(
      {
        pairs: [
          {
            pairAddress: "PoolTelemetry111",
            volume: { h24: 1_000_000 },
            liquidity: { usd: 100_000 },
            priceUsd: "1",
            priceNative: "1",
            txns: { h24: { buys: 300, sells: 200 } },
            priceChange: { m5: -2.5, h1: 7.5 },
          },
        ],
      },
      {},
    );
    const stats = parsed.get("PoolTelemetry111");
    expect(stats).toBeDefined();
    expect(stats!.txns24hBuys).toBe(300);
    expect(stats!.txns24hSells).toBe(200);
    expect(stats!.priceChange5mPct).toBe(-2.5);
    expect(stats!.priceChange1hPct).toBe(7.5);
  });
});

describe("getDexscreenerPoolStats", () => {
  beforeEach(() => {
    clearDexscreenerCacheForTest();
    setDexscreenerRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    setDexscreenerRequestIntervalMsForTest(250);
    vi.restoreAllMocks();
  });

  it("returns parsed stats for a 200 response", async () => {
    const stats = await getDexscreenerPoolStats("FXc1BVyN", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(LIVE_RESPONSE),
    });
    expect(stats).not.toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(4_204_820.6);
    expect(stats!.tvlUsd).toBeCloseTo(52_747.44);
  });

  it("returns null when the pool is unknown (200 with pairs:null)", async () => {
    const stats = await getDexscreenerPoolStats("UnknownPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(NOT_FOUND_RESPONSE),
    });
    expect(stats).toBeNull();
  });

  it.each([429, 500, 503])("returns null on HTTP %i (fail-through)", async (status) => {
    const stats = await getDexscreenerPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning({}, status),
    });
    expect(stats).toBeNull();
  });

  it("skips network traffic while the provider breaker is open", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("{}", { status: 429 })));
    for (let index = 0; index < 3; index += 1) {
      await getDexscreenerPoolStats(`RateLimited${index}`, {
        baseFeeRate: BASE_FEE_RATE,
        fetchImpl,
      });
    }
    await getDexscreenerPoolStats("RateLimitedAfterOpen", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("returns null on timeout / network rejection (fail-through, no throw)", async () => {
    const stats = await getDexscreenerPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchRejecting(new Error("The operation was aborted due to timeout")),
    });
    expect(stats).toBeNull();
  });

  it("returns null when the pool has no usable liquidity (treat as unavailable)", async () => {
    const noLiquidity = { pairs: [{ volume: { h24: 1000000 } }] };
    const stats = await getDexscreenerPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(noLiquidity),
    });
    expect(stats).toBeNull();
  });

  it("coalesces concurrent identical pool lookups into one request", async () => {
    const fetchImpl = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify(LIVE_RESPONSE), { status: 200 });
    });
    const [first, second] = await Promise.all([
      getDexscreenerPoolStats("ConcurrentPool", { baseFeeRate: BASE_FEE_RATE, fetchImpl }),
      getDexscreenerPoolStats("ConcurrentPool", { baseFeeRate: BASE_FEE_RATE, fetchImpl }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(first?.tvlUsd).toBe(52_747.44);
    expect(second?.tvlUsd).toBe(52_747.44);
  });

  it("serves a repeated pool lookup from the 30s normalized cache", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify(LIVE_RESPONSE), { status: 200 })),
    );
    await getDexscreenerPoolStats("CachedPool", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
    await getDexscreenerPoolStats("CachedPool", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps normalized cache entries isolated per baseUrl endpoint", async () => {
    const responseWith = (volume: number, tvl: number, priceUsd: string) =>
      new Response(
        JSON.stringify({
          pairs: [{ volume: { h24: volume }, liquidity: { usd: tvl }, priceUsd, priceNative: "1" }],
        }),
        { status: 200 },
      );
    const fetchA = vi.fn(() => Promise.resolve(responseWith(1_000, 100_000, "1.0")));
    const fetchB = vi.fn(() => Promise.resolve(responseWith(2_000, 200_000, "2.0")));
    const first = await getDexscreenerPoolStats("EndpointPool", {
      baseFeeRate: BASE_FEE_RATE,
      baseUrl: "https://endpoint-a.example",
      fetchImpl: fetchA,
    });
    const second = await getDexscreenerPoolStats("EndpointPool", {
      baseFeeRate: BASE_FEE_RATE,
      baseUrl: "https://endpoint-b.example",
      fetchImpl: fetchB,
    });
    expect(first?.volume24hUsd).toBe(1_000);
    expect(second?.volume24hUsd).toBe(2_000);
    expect(second?.tvlUsd).toBe(200_000);
    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(1);
  });

  it("reads pair telemetry from the same single HTTP response (zero extra requests)", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            pairs: [
              {
                volume: { h24: 1_000_000 },
                liquidity: { usd: 100_000 },
                priceUsd: "1",
                priceNative: "1",
                txns: { h24: { buys: 900, sells: 600 } },
                priceChange: { m5: 0.5, h1: 4.25 },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    const stats = await getDexscreenerPoolStats("TelemetryPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(stats).not.toBeNull();
    expect(stats!.txns24hBuys).toBe(900);
    expect(stats!.txns24hSells).toBe(600);
    expect(stats!.priceChange5mPct).toBe(0.5);
    expect(stats!.priceChange1hPct).toBe(4.25);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("DexScreener multi-pair batch + ETag revalidation (BR28)", () => {
  beforeEach(() => {
    clearDexscreenerCacheForTest();
    setDexscreenerRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    setDexscreenerRequestIntervalMsForTest(250);
    vi.restoreAllMocks();
  });

  function pairFor(address: string, volume = 10_000) {
    return {
      chainId: "solana",
      pairAddress: address,
      baseToken: { address: "BaseMint", symbol: "BASE" },
      quoteToken: { address: "QuoteMint", symbol: "SOL" },
      priceUsd: "1.5",
      priceNative: "0.01",
      volume: { h24: volume },
      liquidity: { usd: 50_000 },
    };
  }

  it("chunks 31 pools into 30+1 requests and maps by pairAddress (not response order)", async () => {
    const addresses = Array.from({ length: 31 }, (_, index) => `BatchPool${index}`);
    const urls: string[] = [];
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      const chunk = decodeURIComponent(url.split("/pairs/solana/")[1]!).split(",");
      const pairs = [...chunk]
        .reverse()
        .map((address) => pairFor(address, Number(address.replace("BatchPool", "")) + 100));
      return Promise.resolve(new Response(JSON.stringify({ pairs }), { status: 200 }));
    });
    const result = await getDexscreenerPoolsStats(addresses, {
      baseFeeRates: { BatchPool0: 0.01 },
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(urls[0]).toContain("/pairs/solana/BatchPool0,BatchPool1,");
    expect(result.size).toBe(31);
    expect(result.get("BatchPool0")?.volume24hUsd).toBe(100);
    expect(result.get("BatchPool0")?.fees24hUsd).toBeCloseTo(100 * 0.01);
    expect(result.get("BatchPool1")?.fees24hUsd).toBeCloseTo(101 * 0.0025);
    expect(result.get("BatchPool30")?.tvlUsd).toBe(50_000);
  });

  it("skips addresses that cannot be URI-encoded without dropping earlier chunks or valid peers", async () => {
    const valid = Array.from({ length: 30 }, (_, index) => `ValidPool${index}`);
    const urls: string[] = [];
    const fetchImpl: FetchLike = (input) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      const chunk = decodeURIComponent(url.split("/pairs/solana/")[1]!).split(",");
      return Promise.resolve(
        new Response(JSON.stringify({ pairs: chunk.map((address) => pairFor(address, 100)) }), {
          status: 200,
        }),
      );
    };
    const result = await getDexscreenerPoolsStats([...valid, "\uD800", "PeerPool"], {
      fetchImpl,
    });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("/pairs/solana/PeerPool");
    expect(result.size).toBe(31);
    expect(result.get("ValidPool0")?.volume24hUsd).toBe(100);
    expect(result.get("PeerPool")?.volume24hUsd).toBe(100);
  });

  it("uses the request-time cached body for a batch 304 even if superseded", async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let call = 0;
    let resolveStale: ((response: Response) => void) | null = null;
    const fetchImpl: FetchLike = () => {
      call += 1;
      if (call === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ pairs: [pairFor("StalePool", 500)] }), {
            status: 200,
            headers: { ETag: '"v1"' },
          }),
        );
      }
      if (call === 2) {
        return new Promise<Response>((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ pairs: [] }), {
          status: 200,
          headers: { ETag: '"v2"' },
        }),
      );
    };
    const first = await getDexscreenerPoolsStats(["StalePool"], {
      baseFeeRates: { StalePool: 0.01 },
      fetchImpl,
    });
    expect(first.get("StalePool")?.volume24hUsd).toBe(500);
    const stalePromise = getDexscreenerPoolsStats(["StalePool"], {
      baseFeeRates: { StalePool: 0.02 },
      fetchImpl,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const superseding = await getDexscreenerPoolsStats(["StalePool"], {
      baseFeeRates: { StalePool: 0.03 },
      fetchImpl,
    });
    expect(superseding.size).toBe(0);
    resolveStale!(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    const stale = await stalePromise;
    expect(stale.get("StalePool")?.volume24hUsd).toBe(500);
    expect(stale.get("StalePool")?.fees24hUsd).toBeCloseTo(500 * 0.02);
  });

  it("parses multi-pair responses into pairAddress keys and skips unusable rows", () => {
    const parsed = parseDexscreenerPoolsStats(
      {
        pairs: [
          pairFor("PoolB", 500),
          { ...pairFor("PoolNoLiquidity", 500), liquidity: { usd: 0 } },
          { ...pairFor("PoolNoVolume", 0) },
          { volume: { h24: 10 }, liquidity: { usd: 1 } },
        ],
      },
      { PoolB: 0.02 },
    );
    expect([...parsed.keys()]).toEqual(["PoolB"]);
    expect(parsed.get("PoolB")?.fees24hUsd).toBeCloseTo(10);
  });

  it("revalidates with If-None-Match and returns cached stats on HTTP 304", async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const requestInits: Array<RequestInit | undefined> = [];
    const fetchImpl: FetchLike = (_input, init) => {
      requestInits.push(init);
      if (requestInits.length === 1) {
        return Promise.resolve(
          new Response(JSON.stringify(LIVE_RESPONSE), {
            status: 200,
            headers: { ETag: '"dex-v1"' },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 304, headers: { ETag: '"dex-v1"' } }));
    };
    const first = await getDexscreenerPoolStats("EtagPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    nowMs += 30_001;
    const second = await getDexscreenerPoolStats("EtagPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(requestInits).toHaveLength(2);
    expect(new Headers(requestInits[1]?.headers).get("if-none-match")).toBe('"dex-v1"');
    expect(second).toEqual(first);
    expect(second?.tvlUsd).toBeCloseTo(52_747.44);
  });

  it("serves the cached multi-pair map on a 304 refresh", async () => {
    const urls: string[] = [];
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl: FetchLike = (input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      inits.push(init);
      if (urls.length === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ pairs: [pairFor("PoolEtagA", 1_000)] }), {
            status: 200,
            headers: { ETag: '"multi-v1"' },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 304, headers: { ETag: '"multi-v1"' } }));
    };
    const first = await getDexscreenerPoolsStats(["PoolEtagA"], { fetchImpl });
    const second = await getDexscreenerPoolsStats(["PoolEtagA"], { fetchImpl });
    expect(urls).toHaveLength(2);
    expect(new Headers(inits[1]?.headers).get("if-none-match")).toBe('"multi-v1"');
    expect(second.get("PoolEtagA")?.volume24hUsd).toBe(1_000);
    expect(first.get("PoolEtagA")?.tvlUsd).toBe(50_000);
  });
});

describe("DexScreener batch token prices", () => {
  it("prices base mints directly and quote mints from USD/native, choosing the deepest pair", () => {
    const base = "BaseMint111111111111111111111111111111111";
    const quote = "QuoteMint11111111111111111111111111111111";
    const prices = parseDexscreenerTokenPrices(
      [
        {
          baseToken: { address: base },
          quoteToken: { address: quote },
          priceUsd: "2",
          priceNative: "4",
          liquidity: { usd: 100 },
        },
        {
          baseToken: { address: base },
          quoteToken: { address: quote },
          priceUsd: "3",
          priceNative: "6",
          liquidity: { usd: 500 },
        },
      ],
      [base, quote],
    );
    expect(prices.get(base)).toBe(3);
    expect(prices.get(quote)).toBeCloseTo(0.5);
  });

  it("returns an empty record for a non-array payload", () => {
    expect(parseDexscreenerTokenPrices({ pairs: null }, ["mint"]).size).toBe(0);
  });

  it("batches up to 30 mints into one request", async () => {
    setDexscreenerRequestIntervalMsForTest(0);
    const mints = Array.from({ length: 31 }, (_, index) => `Mint${index}`);
    const urls: string[] = [];
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      urls.push(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
      return Promise.resolve(new Response("[]", { status: 200 }));
    });
    await getDexscreenerTokenPrices(mints, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(urls[0]).toContain(mints.slice(0, 30).join(","));
  });

  it("falls back to the default endpoint when DEXSCREENER_TOKEN_API_URL is empty", async () => {
    setDexscreenerRequestIntervalMsForTest(0);
    const previous = process.env.DEXSCREENER_TOKEN_API_URL;
    process.env.DEXSCREENER_TOKEN_API_URL = "";
    try {
      const urls: string[] = [];
      const fetchImpl = vi.fn((input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
        return Promise.resolve(new Response("[]", { status: 200 }));
      });
      await getDexscreenerTokenPrices(["MintA"], { fetchImpl });
      expect(urls).toEqual(["https://api.dexscreener.com/tokens/v1/solana/MintA"]);
    } finally {
      if (previous === undefined) delete process.env.DEXSCREENER_TOKEN_API_URL;
      else process.env.DEXSCREENER_TOKEN_API_URL = previous;
    }
  });
});

describe("getDexscreenerPoolStats request pacing", () => {
  it("waits until the minimum inter-request interval elapses between fetches", async () => {
    setDexscreenerRequestIntervalMsForTest(80);
    try {
      const fetchTimes: number[] = [];
      const fetchImpl: FetchLike = () => {
        fetchTimes.push(Date.now());
        return Promise.resolve(new Response(JSON.stringify(LIVE_RESPONSE), { status: 200 }));
      };
      await getDexscreenerPoolStats("PoolA", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
      await getDexscreenerPoolStats("PoolB", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
      const elapsedMs = fetchTimes[1]! - fetchTimes[0]!;
      expect(
        elapsedMs,
        "the second request must wait out the paced interval",
      ).toBeGreaterThanOrEqual(70);
    } finally {
      setDexscreenerRequestIntervalMsForTest(250);
    }
  });
});

describe("DexScreener enrich path (delegates to enrichPoolFromGecko)", () => {
  it("replaces heuristic tvl/volume/fees, tags geckoterminal, nulls farm signals", () => {
    const pool = makePool({ tvlUsd: 50_000, volume24hUsd: 15_000, fees24hUsd: 150, hasFarm: true });
    const enriched = enrichPoolFromGecko(pool, {
      tvlUsd: 52_747.44,
      volume24hUsd: 4_204_820.6,
      fees24hUsd: 4_204_820.6 * BASE_FEE_RATE,
      basePriceUsd: 0.05429,
      quotePriceUsd: null,
    });
    expect(enriched.tvlUsd).toBeCloseTo(52_747.44);
    expect(enriched.volume24hUsd).toBeCloseTo(4_204_820.6);
    expect(enriched.fees24hUsd).toBeCloseTo(4_204_820.6 * BASE_FEE_RATE);
    // DexScreener enriches through the gecko trust path → statsSource is
    // "geckoterminal" (measured volume/TVL, modeled fees, no safety signals).
    expect(enriched.statsSource).toBe("geckoterminal");
    expect(enriched.hasFarm).toBeNull();
    expect(enriched.farmAprPct).toBeNull();
    // #325: base price lands on token X; a null quote price stays unknown.
    expect(enriched.tokenXPriceUsd).toBeCloseTo(0.05429);
    expect(enriched.tokenYPriceUsd ?? null).toBeNull();
    expect(enriched.activeBinId).toBe(pool.activeBinId);
  });
});
