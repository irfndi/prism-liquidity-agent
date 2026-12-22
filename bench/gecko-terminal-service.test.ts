import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  parseGeckoPoolStats,
  parseGeckoPoolsStats,
  enrichPoolFromGecko,
  getGeckoPoolStats,
  getGeckoPoolsStats,
  clearGeckoCacheForTest,
  setGeckoRequestIntervalMsForTest,
  type FetchLike,
} from "../engine/gecko-terminal-service.js";
import { makePool } from "./helpers.js";
import type { JsonValue } from "../engine/types.js";

// Live-probed shape (pool 5rCf1DM8…, GeckoTerminal, 2026-07-22): numeric fields
// arrive as decimal STRINGS and pool_fee_percentage is null for CL pools.
const LIVE_RESPONSE = {
  data: {
    id: "solana_5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
    type: "pool",
    attributes: {
      base_token_price_usd: "77.597230959542796772209534429859017020595617284",
      quote_token_price_usd: "1.00166858397201897729759463448169660137218581327066171017749108",
      address: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
      name: "SOL / USDC",
      pool_fee_percentage: null,
      volume_usd: {
        h24: "23551730.4205602",
        h6: "5510857.90179431",
      },
      reserve_in_usd: "4947464.8465",
    },
  },
};

const BASE_FEE_RATE = 0.003;

function fetchReturning(body: JsonValue, status = 200): FetchLike {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status }));
}

function fetchRejecting(error: Error): FetchLike {
  return () => Promise.reject(error);
}

describe("parseGeckoPoolStats", () => {
  it("parses the live shape: real volume + reserve; fees = volume × baseFeeRate when pool_fee_percentage is null", () => {
    const stats = parseGeckoPoolStats(LIVE_RESPONSE, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(23_551_730.4205602);
    expect(stats!.tvlUsd).toBeCloseTo(4_947_464.8465);
    // pool_fee_percentage is null (live-confirmed for every CL pool) → the
    // binStep-derived baseFeeRate prices the REAL volume into fees.
    expect(stats!.fees24hUsd).toBeCloseTo(23_551_730.4205602 * BASE_FEE_RATE);
    expect(stats!.basePriceUsd).toBeCloseTo(77.5972309595428);
    expect(stats!.quotePriceUsd).toBeCloseTo(1.001668583972019);
  });

  it("uses GeckoTerminal's own pool_fee_percentage (a percentage) when populated, ahead of baseFeeRate", () => {
    const withFee = {
      data: {
        attributes: {
          volume_usd: { h24: "1000000" },
          reserve_in_usd: "5000000",
          // 0.25 means 0.25% → fraction 0.0025, NOT the 0.003 baseFeeRate.
          pool_fee_percentage: 0.25,
        },
      },
    };
    const stats = parseGeckoPoolStats(withFee, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.fees24hUsd).toBeCloseTo(1_000_000 * 0.0025);
  });

  it("returns null when the payload is not a usable pool object", () => {
    expect(parseGeckoPoolStats(null, BASE_FEE_RATE)).toBeNull();
    expect(parseGeckoPoolStats({ unexpected: true }, BASE_FEE_RATE)).toBeNull();
    expect(parseGeckoPoolStats({ data: { attributes: {} } }, BASE_FEE_RATE)).toBeNull();
  });

  it("returns null when 24h volume is missing or non-numeric", () => {
    const noVolume = { data: { attributes: { reserve_in_usd: "5000000" } } };
    const badVolume = {
      data: { attributes: { volume_usd: { h24: "n/a" }, reserve_in_usd: "5000000" } },
    };
    expect(parseGeckoPoolStats(noVolume, BASE_FEE_RATE)).toBeNull();
    expect(parseGeckoPoolStats(badVolume, BASE_FEE_RATE)).toBeNull();
  });

  it("returns null for non-positive 24h volume (malformed data must not be marked measured)", () => {
    const zeroVol = {
      data: { attributes: { volume_usd: { h24: "0" }, reserve_in_usd: "5000000" } },
    };
    const negativeVol = {
      data: { attributes: { volume_usd: { h24: "-123.45" }, reserve_in_usd: "5000000" } },
    };
    expect(parseGeckoPoolStats(zeroVol, BASE_FEE_RATE)).toBeNull();
    expect(parseGeckoPoolStats(negativeVol, BASE_FEE_RATE)).toBeNull();
  });

  it("reports null tvl (not a failure) when the reserve is missing", () => {
    const noReserve = { data: { attributes: { volume_usd: { h24: "1000000" } } } };
    const stats = parseGeckoPoolStats(noReserve, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(1_000_000);
  });

  it("nulls tvl for a negative reserve (malformed) so the caller rejects the stats", () => {
    const negativeReserve = {
      data: { attributes: { volume_usd: { h24: "1000000" }, reserve_in_usd: "-42.5" } },
    };
    const stats = parseGeckoPoolStats(negativeReserve, BASE_FEE_RATE);
    // Parsed (volume is usable) but tvlUsd nulled — getGeckoPoolStats then
    // returns null for a null tvl, rejecting the stats entirely.
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeNull();
  });

  it("nulls tvl for a ZERO reserve with positive volume (dead/wash data must not be measured)", () => {
    const zeroReserve = {
      data: { attributes: { volume_usd: { h24: "23551730.42" }, reserve_in_usd: "0" } },
    };
    const stats = parseGeckoPoolStats(zeroReserve, BASE_FEE_RATE);
    // Volume is usable so the payload parses, but tvlUsd is nulled so
    // getGeckoPoolStats rejects the stats and the pipeline falls through to the
    // heuristic — the pool is never tagged "geckoterminal" on a fallback TVL.
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeNull();
  });

  it("accepts the smallest strictly-positive reserve (boundary: > 0 is usable)", () => {
    const tinyReserve = {
      data: { attributes: { volume_usd: { h24: "1000000" }, reserve_in_usd: "0.000001" } },
    };
    const stats = parseGeckoPoolStats(tinyReserve, BASE_FEE_RATE);
    expect(stats).not.toBeNull();
    expect(stats!.tvlUsd).toBeCloseTo(0.000001);
  });
});

describe("getGeckoPoolStats", () => {
  // The production pacing (2.1s/request toward the 30 req/min limit) would
  // stall these fast unit tests; disable it per test and restore the
  // production default afterwards.
  beforeEach(() => {
    setGeckoRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    setGeckoRequestIntervalMsForTest(2_100);
    vi.restoreAllMocks();
  });

  it("returns parsed stats for a 200 response", async () => {
    const stats = await getGeckoPoolStats("5rCf1DM8", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(LIVE_RESPONSE),
    });
    expect(stats).not.toBeNull();
    expect(stats!.volume24hUsd).toBeCloseTo(23_551_730.4205602);
    expect(stats!.tvlUsd).toBeCloseTo(4_947_464.8465);
  });

  it("BR5: caches successes for 5 min — second call never fetches", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify(LIVE_RESPONSE), { status: 200 })),
    );
    const first = await getGeckoPoolStats("CacheTestPoolBR5", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    const second = await getGeckoPoolStats("CacheTestPoolBR5", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("AX-PERF: failures negative-cache 60s — an immediate retry does not refetch (no pacing slot paid)", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("{}", { status: 429 })));
    const first = await getGeckoPoolStats("CacheMissPoolBR5", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    const second = await getGeckoPoolStats("CacheMissPoolBR5", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([404, 429, 500, 503])("returns null on HTTP %i (fail-through)", async (status) => {
    const stats = await getGeckoPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(
        { errors: [{ status: String(status), title: "Not Found" }] },
        status,
      ),
    });
    expect(stats).toBeNull();
  });

  it("returns null on timeout / network rejection (fail-through, no throw)", async () => {
    const stats = await getGeckoPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchRejecting(new Error("The operation was aborted due to timeout")),
    });
    expect(stats).toBeNull();
  });

  it("returns null when the body cannot be parsed as pool stats", async () => {
    const stats = await getGeckoPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning({ unexpected: true }),
    });
    expect(stats).toBeNull();
  });

  it("returns null when the pool has no usable reserve (treat as unavailable)", async () => {
    const noReserve = { data: { attributes: { volume_usd: { h24: "1000000" } } } };
    const stats = await getGeckoPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(noReserve),
    });
    expect(stats).toBeNull();
  });

  it("returns null when the pool reports a negative reserve (malformed → unavailable)", async () => {
    const negativeReserve = {
      data: { attributes: { volume_usd: { h24: "1000000" }, reserve_in_usd: "-42.5" } },
    };
    const stats = await getGeckoPoolStats("SomePool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl: fetchReturning(negativeReserve),
    });
    expect(stats).toBeNull();
  });
});

describe("getGeckoPoolStats request pacing", () => {
  it("waits until the minimum inter-request interval elapses between fetches", async () => {
    setGeckoRequestIntervalMsForTest(80);
    try {
      const fetchTimes: number[] = [];
      const fetchImpl: FetchLike = () => {
        fetchTimes.push(Date.now());
        return Promise.resolve(new Response(JSON.stringify(LIVE_RESPONSE), { status: 200 }));
      };
      await getGeckoPoolStats("PoolA", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
      await getGeckoPoolStats("PoolB", { baseFeeRate: BASE_FEE_RATE, fetchImpl });
      const elapsedMs = fetchTimes[1]! - fetchTimes[0]!;
      expect(
        elapsedMs,
        "the second request must wait out the paced interval",
      ).toBeGreaterThanOrEqual(70);
    } finally {
      setGeckoRequestIntervalMsForTest(2_100);
    }
  });
});

describe("GeckoTerminal multi-pool batch + ETag revalidation (BR28)", () => {
  beforeEach(() => {
    clearGeckoCacheForTest();
    setGeckoRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    setGeckoRequestIntervalMsForTest(2_100);
    vi.restoreAllMocks();
  });

  function multiPool(address: string, volume: string) {
    return {
      id: `solana_${address}`,
      type: "pool",
      attributes: {
        volume_usd: { h24: volume },
        reserve_in_usd: "100000",
        pool_fee_percentage: null,
        base_token_price_usd: "2",
        quote_token_price_usd: "1",
      },
    };
  }

  it("chunks 31 pools into 30+1 requests and maps by solana_<pool> id", async () => {
    const addresses = Array.from({ length: 31 }, (_, index) => `MultiPool${index}`);
    const urls: string[] = [];
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      const chunk = decodeURIComponent(url.split("/pools/multi/")[1]!).split(",");
      const data = [...chunk]
        .reverse()
        .map((address) =>
          multiPool(address, String(Number(address.replace("MultiPool", "")) + 100)),
        );
      return Promise.resolve(new Response(JSON.stringify({ data }), { status: 200 }));
    });
    const result = await getGeckoPoolsStats(addresses, {
      baseFeeRates: { MultiPool0: 0.01 },
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(urls[0]).toContain("/networks/solana/pools/multi/MultiPool0,MultiPool1,");
    expect(result.size).toBe(31);
    expect(result.get("MultiPool0")?.volume24hUsd).toBe(100);
    expect(result.get("MultiPool0")?.fees24hUsd).toBeCloseTo(1);
    expect(result.get("MultiPool1")?.fees24hUsd).toBeCloseTo(101 * 0.0025);
  });

  it("skips addresses that cannot be URI-encoded and preserves valid peers", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = (input) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      const chunk = decodeURIComponent(url.split("/pools/multi/")[1]!).split(",");
      const data = chunk.map((address) => multiPool(address, "1000"));
      return Promise.resolve(new Response(JSON.stringify({ data }), { status: 200 }));
    };
    const result = await getGeckoPoolsStats(["GoodPoolA", "\uD800", "GoodPoolB"], { fetchImpl });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/pools/multi/GoodPoolA,GoodPoolB");
    expect([...result.keys()]).toEqual(["GoodPoolA", "GoodPoolB"]);
  });

  it("does not let a superseded 304 overwrite newer cached stats", async () => {
    let nowMs = 4_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let call = 0;
    let resolveStale: ((response: Response) => void) | null = null;
    const fetchImpl: FetchLike = () => {
      call += 1;
      if (call === 1) {
        return Promise.resolve(
          new Response(JSON.stringify(LIVE_RESPONSE), {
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
        new Response(
          JSON.stringify({
            data: {
              attributes: {
                ...LIVE_RESPONSE.data.attributes,
                volume_usd: { h24: "999" },
              },
            },
          }),
          { status: 200, headers: { ETag: '"v2"' } },
        ),
      );
    };
    const first = await getGeckoPoolStats("OverlapPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(first?.volume24hUsd).toBeCloseTo(23_551_730.4205602);
    nowMs += 300_001;
    const stalePromise = getGeckoPoolStats("OverlapPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const superseding = await getGeckoPoolStats("OverlapPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(superseding?.volume24hUsd).toBe(999);
    resolveStale!(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    const stale = await stalePromise;
    expect(stale?.volume24hUsd).toBe(999);
    const after = await getGeckoPoolStats("OverlapPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(after?.volume24hUsd).toBe(999);
  });

  it("ignores non-solana/unrequested ids and pools without usable reserve", () => {
    const parsed = parseGeckoPoolsStats(
      {
        data: [
          multiPool("PoolA", "1000"),
          { id: "eth_0xabc", attributes: multiPool("PoolA", "1000").attributes },
          multiPool("PoolNoReserve", "1000"),
        ].map((row) =>
          row.id === "solana_PoolNoReserve"
            ? { ...row, attributes: { ...row.attributes, reserve_in_usd: "0" } }
            : row,
        ),
      },
      { PoolA: 0.5 },
    );
    expect([...parsed.keys()]).toEqual(["PoolA"]);
    expect(parsed.get("PoolA")?.fees24hUsd).toBeCloseTo(500);
  });

  it("revalidates with If-None-Match and serves cached stats on HTTP 304", async () => {
    let nowMs = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl: FetchLike = (_input, init) => {
      inits.push(init);
      if (inits.length === 1) {
        return Promise.resolve(
          new Response(JSON.stringify(LIVE_RESPONSE), {
            status: 200,
            headers: { ETag: '"gecko-v1"' },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 304, headers: { ETag: '"gecko-v1"' } }));
    };
    const first = await getGeckoPoolStats("GeckoEtagPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    nowMs += 300_001;
    const second = await getGeckoPoolStats("GeckoEtagPool", {
      baseFeeRate: BASE_FEE_RATE,
      fetchImpl,
    });
    expect(inits).toHaveLength(2);
    expect(new Headers(inits[1]?.headers).get("if-none-match")).toBe('"gecko-v1"');
    expect(second).toEqual(first);
  });

  it("serves cached multi-pool stats on a 304 after TTL expiry", async () => {
    let nowMs = 3_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const urls: string[] = [];
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl: FetchLike = (input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      urls.push(url);
      inits.push(init);
      if (urls.length === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [multiPool("MultiEtag", "5000")] }), {
            status: 200,
            headers: { ETag: '"gecko-multi-v1"' },
          }),
        );
      }
      return Promise.resolve(
        new Response(null, { status: 304, headers: { ETag: '"gecko-multi-v1"' } }),
      );
    };
    const first = await getGeckoPoolsStats(["MultiEtag"], { fetchImpl });
    nowMs += 300_001;
    const second = await getGeckoPoolsStats(["MultiEtag"], { fetchImpl });
    expect(urls).toHaveLength(2);
    expect(new Headers(inits[1]?.headers).get("if-none-match")).toBe('"gecko-multi-v1"');
    expect(first.get("MultiEtag")?.volume24hUsd).toBe(5_000);
    expect(second.get("MultiEtag")?.volume24hUsd).toBe(5_000);
  });
});

describe("enrichPoolFromGecko", () => {
  it("replaces heuristic tvl/volume/fees with gecko values, tags geckoterminal, nulls farm signals", () => {
    const pool = makePool({ tvlUsd: 50_000, volume24hUsd: 15_000, fees24hUsd: 150, hasFarm: true });
    const enriched = enrichPoolFromGecko(pool, {
      tvlUsd: 4_947_464.8465,
      volume24hUsd: 23_551_730.4205602,
      fees24hUsd: 23_551_730.4205602 * BASE_FEE_RATE,
      basePriceUsd: 77.59,
      quotePriceUsd: 1.0,
    });
    expect(enriched.tvlUsd).toBeCloseTo(4_947_464.8465);
    expect(enriched.volume24hUsd).toBeCloseTo(23_551_730.4205602);
    expect(enriched.fees24hUsd).toBeCloseTo(23_551_730.4205602 * BASE_FEE_RATE);
    expect(enriched.statsSource).toBe("geckoterminal");
    // #325: secondary base/quote prices land on the pool token legs.
    expect(enriched.tokenXPriceUsd).toBeCloseTo(77.59);
    expect(enriched.tokenYPriceUsd).toBeCloseTo(1.0);
    // Data-API-exclusive signals are never sourced from gecko.
    expect(enriched.hasFarm).toBeNull();
    expect(enriched.farmAprPct).toBeNull();
    // On-chain identity fields are preserved.
    expect(enriched.activeBinId).toBe(pool.activeBinId);
    expect(enriched.currentPrice).toBe(pool.currentPrice);
    // APR is recomputed (annualized) from real fees/TVL.
    expect(enriched.apr).toBeCloseTo(
      ((23_551_730.4205602 * BASE_FEE_RATE * 365) / 4_947_464.8465) * 100,
    );
  });
});
