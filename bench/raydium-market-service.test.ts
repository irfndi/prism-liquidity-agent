import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as fc from "fast-check";
import {
  applyDexscreenerMetadata,
  clearRaydiumCacheForTest,
  getRaydiumPool,
  getRaydiumTopPools,
  parseDexscreenerPairsMetadata,
  parseRaydiumPool,
  parseRaydiumPoolIdsResponse,
  parseRaydiumPoolListResponse,
  setRaydiumDexRequestIntervalMsForTest,
  setRaydiumRequestIntervalMsForTest,
  toRaydiumPoolSnapshot,
  type FetchLike,
} from "../engine/raydium-market-service.js";
import {
  ANTHROPIC_SKYNET_CPMM_POOL,
  RBLX_SOL_CLMM_POOL,
  RBLX_SOL_DEX_PAIR,
  SOL_USDC_AMM_V4_POOL,
  SOL_USDC_DEX_PAIR,
  dexPairsEnvelope,
  raydiumIdsEnvelope,
  raydiumListEnvelope,
} from "./fixtures/raydium.js";

const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

type RouteHandler = (url: string) => Response | Promise<Response>;

function urlOf(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  return input;
}

function fetchByRoute(handler: RouteHandler): FetchLike {
  return (input) => Promise.resolve(handler(urlOf(input)));
}

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function raydiumOk(url: string): boolean {
  return url.includes("/pools/info/");
}

beforeEach(() => {
  clearRaydiumCacheForTest();
  setRaydiumRequestIntervalMsForTest(0);
  setRaydiumDexRequestIntervalMsForTest(0);
});

afterEach(() => {
  setRaydiumRequestIntervalMsForTest(1_000);
  setRaydiumDexRequestIntervalMsForTest(250);
  clearRaydiumCacheForTest();
  vi.restoreAllMocks();
});

describe("parseRaydiumPool", () => {
  it("parses the live RBLX/SOL CLMM fixture into a normalized read-only observation", () => {
    const pool = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT);
    expect(pool).not.toBeNull();
    expect(pool).toMatchObject({
      protocol: "raydium",
      venue: "raydium-clmm",
      poolAddress: "7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ",
      poolType: "Concentrated",
      programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
      poolTypes: ["RWA", "Clmm"],
      pairName: "RBLX/WSOL",
      tvlUsd: 20831.87,
      volume24hUsd: 213202.05033261311,
      fees24hUsd: 503.3241920564201,
      feeAprPct: 881.89,
      aprPct: 881.89,
      rewardAprPct: 0,
      feeRate: 0.0015,
      tradeFeeRate: 1500,
      protocolFeeRate: 120000,
      fundFeeRate: 40000,
      tickSpacing: 10,
      configId: "J8u7HvA1g1p2CdhBFdsnTxDzGkekRpdw4GrL9MKU2D3U",
      hasDynamicFee: true,
      feeOn: "TokenB",
      marketId: null,
      priceNative: 1.262121604770368,
      tokenAPriceUsd: null,
      tokenBPriceUsd: null,
      poolCreatedAtMs: null,
      poolAgeHours: null,
      poolAgeSource: null,
      observedAt: FIXED_OBSERVED_AT,
      statsSource: "raydium-api-v3",
    });
    expect(pool!.tokenA).toEqual({
      mint: "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE",
      symbol: "RBLX",
      name: "Roblox - Backpack Securities",
      decimals: 6,
      tokenProgram: TOKEN_2022_PROGRAM_ID.toBase58(),
      tags: ["hasFreeze"],
    });
    expect(pool!.tokenB).toEqual({
      mint: "So11111111111111111111111111111111111111112",
      symbol: "WSOL",
      name: "Wrapped SOL",
      decimals: 9,
      tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
      tags: [],
    });
  });

  it("parses the live SOL/USDC Standard AMM v4 fixture (config null, absent tick spacing)", () => {
    const pool = parseRaydiumPool(SOL_USDC_AMM_V4_POOL, FIXED_OBSERVED_AT);
    expect(pool).not.toBeNull();
    expect(pool).toMatchObject({
      venue: "raydium-amm-v4",
      poolAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
      poolType: "Standard",
      programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
      pairName: "WSOL/USDC",
      tvlUsd: 9201506.09,
      volume24hUsd: 2439870.8090997348,
      fees24hUsd: 6099.677022749338,
      feeAprPct: 24.2,
      aprPct: 24.2,
      rewardAprPct: 0,
      feeRate: 0.0025,
      tradeFeeRate: null,
      protocolFeeRate: null,
      fundFeeRate: null,
      tickSpacing: null,
      configId: null,
      hasDynamicFee: false,
      feeOn: "Both",
      marketId: "8BnEgHoWFysVcuFFX7QztDmzuH8r5ZFvyP3sYwn1XTh6",
      poolCreatedAtMs: null,
    });
    expect(pool!.tokenA.decimals).toBe(9);
    expect(pool!.tokenB.decimals).toBe(6);
    expect(pool!.tokenB.tags).toEqual(["hasFreeze"]);
  });

  it("parses the live CPMM fixture and derives pool age from openTime seconds", () => {
    const pool = parseRaydiumPool(ANTHROPIC_SKYNET_CPMM_POOL, FIXED_OBSERVED_AT);
    expect(pool).not.toBeNull();
    const observedMs = 1_788_967_719_000;
    expect(pool).toMatchObject({
      venue: "raydium-cpmm",
      feeRate: 0.0125,
      tradeFeeRate: 2500,
      protocolFeeRate: 120000,
      fundFeeRate: 40000,
      tickSpacing: null,
      configId: "CRRS5ieQmBrZjWhcj99JuGrT5tyuWDaGAXLXLFjbAtjQ",
      poolCreatedAtMs: observedMs,
      poolAgeSource: "raydium-open-time",
      observedAt: FIXED_OBSERVED_AT,
    });
    expect(pool!.poolAgeHours).toBeCloseTo((FIXED_OBSERVED_AT - observedMs) / 3_600_000, 6);
  });

  it("falls back to a mint prefix when a token symbol is missing or blank", () => {
    const pool = parseRaydiumPool(
      {
        ...RBLX_SOL_CLMM_POOL,
        mintB: { ...RBLX_SOL_CLMM_POOL.mintB, symbol: "   " },
      },
      FIXED_OBSERVED_AT,
    );
    expect(pool).not.toBeNull();
    expect(pool!.tokenB.symbol).toBe("So11");
    expect(pool!.pairName).toBe("RBLX/So11");
  });

  it.each([
    ["non-object", null],
    ["array", []],
    ["missing id", { ...RBLX_SOL_CLMM_POOL, id: "" }],
    ["unknown program id", { ...RBLX_SOL_CLMM_POOL, programId: "UnknownProgram111" }],
    ["missing mint", { ...RBLX_SOL_CLMM_POOL, mintA: null }],
    [
      "invalid decimals",
      { ...RBLX_SOL_CLMM_POOL, mintA: { ...RBLX_SOL_CLMM_POOL.mintA, decimals: 1.5 } },
    ],
    [
      "negative decimals",
      { ...RBLX_SOL_CLMM_POOL, mintA: { ...RBLX_SOL_CLMM_POOL.mintA, decimals: -1 } },
    ],
    ["missing tvl", { ...RBLX_SOL_CLMM_POOL, tvl: undefined }],
    ["negative tvl", { ...RBLX_SOL_CLMM_POOL, tvl: -1 }],
    ["missing day", { ...RBLX_SOL_CLMM_POOL, day: null }],
    ["negative volume", { ...RBLX_SOL_CLMM_POOL, day: { ...RBLX_SOL_CLMM_POOL.day, volume: -5 } }],
    [
      "missing fee",
      { ...RBLX_SOL_CLMM_POOL, day: { ...RBLX_SOL_CLMM_POOL.day, volumeFee: "n/a" } },
    ],
  ])("rejects malformed pool payloads (%s)", (_label, payload) => {
    expect(parseRaydiumPool(payload, FIXED_OBSERVED_AT)).toBeNull();
  });

  it("tolerates a missing config/day rewardApr array by reporting nulls where unknown", () => {
    const pool = parseRaydiumPool(
      {
        ...RBLX_SOL_CLMM_POOL,
        config: null,
        day: {
          ...RBLX_SOL_CLMM_POOL.day,
          apr: undefined,
          feeApr: undefined,
          rewardApr: "not-an-array",
        },
      },
      FIXED_OBSERVED_AT,
    );
    expect(pool).not.toBeNull();
    // feeRate falls back to config.tradeFeeRate only when config exists; raw
    // feeRate is still present on the fixture.
    expect(pool!.feeRate).toBe(0.0015);
    expect(pool!.tradeFeeRate).toBeNull();
    expect(pool!.tickSpacing).toBeNull();
    expect(pool!.aprPct).toBeNull();
    expect(pool!.feeAprPct).toBeNull();
    expect(pool!.rewardAprPct).toBeNull();
  });

  it("derives feeRate from tradeFeeRate when raw feeRate is absent", () => {
    const { feeRate: _omitted, ...withoutFeeRate } = {
      ...RBLX_SOL_CLMM_POOL,
      feeRate: undefined,
    };
    const pool = parseRaydiumPool(withoutFeeRate, FIXED_OBSERVED_AT);
    expect(pool).not.toBeNull();
    expect(pool!.feeRate).toBeCloseTo(0.0015);
  });
});

describe("Raydium response-envelope parsers", () => {
  it("parses /pools/info/ids success envelopes and skips invalid rows", () => {
    const pools = parseRaydiumPoolIdsResponse(
      raydiumIdsEnvelope([RBLX_SOL_CLMM_POOL, { id: "broken" }, SOL_USDC_AMM_V4_POOL]),
      FIXED_OBSERVED_AT,
    );
    expect(pools?.map((pool) => pool.poolAddress)).toEqual([
      RBLX_SOL_CLMM_POOL.id,
      SOL_USDC_AMM_V4_POOL.id,
    ]);
  });

  it("returns null for a failed/malformed ids envelope and [] for a valid empty list", () => {
    expect(
      parseRaydiumPoolIdsResponse({ success: false, msg: "query ids value error" }),
    ).toBeNull();
    expect(parseRaydiumPoolIdsResponse({ success: true, data: "nope" })).toBeNull();
    expect(parseRaydiumPoolIdsResponse(null)).toBeNull();
    expect(parseRaydiumPoolIdsResponse(raydiumIdsEnvelope([]))).toEqual([]);
  });

  it("parses /pools/info/list and list-v2 cursor envelopes", () => {
    const list = parseRaydiumPoolListResponse(
      raydiumListEnvelope([RBLX_SOL_CLMM_POOL, SOL_USDC_AMM_V4_POOL]),
      FIXED_OBSERVED_AT,
    );
    expect(list).toHaveLength(2);
    const cursor = parseRaydiumPoolListResponse(
      { success: true, data: { data: [RBLX_SOL_CLMM_POOL], nextPageId: "next" } },
      FIXED_OBSERVED_AT,
    );
    expect(cursor).toHaveLength(1);
    expect(parseRaydiumPoolListResponse({ success: true, data: null })).toBeNull();
    expect(parseRaydiumPoolListResponse({ success: true, data: {} })).toBeNull();
  });
});

describe("DexScreener metadata enrichment", () => {
  it("parses batch pair rows and skips other chains/malformed entries", () => {
    const meta = parseDexscreenerPairsMetadata(
      dexPairsEnvelope([
        RBLX_SOL_DEX_PAIR,
        SOL_USDC_DEX_PAIR,
        { ...RBLX_SOL_DEX_PAIR, chainId: "ethereum" },
        { ...RBLX_SOL_DEX_PAIR, pairAddress: "" },
      ]),
    );
    expect(meta.size).toBe(2);
    expect(parseDexscreenerPairsMetadata({ pairs: [null, "garbage", 42] }).size).toBe(0);
    expect(meta.get(RBLX_SOL_CLMM_POOL.id)).toMatchObject({
      pairCreatedAtMs: 1788982442000,
      priceUsd: 69.91,
      priceNative: 1.2629,
      baseMint: RBLX_SOL_CLMM_POOL.mintA.address,
      quoteMint: RBLX_SOL_CLMM_POOL.mintB.address,
    });
    expect(parseDexscreenerPairsMetadata({ pairs: null }).size).toBe(0);
    expect(parseDexscreenerPairsMetadata(null).size).toBe(0);
  });

  it("fills missing CLMM pool age and token USD prices from DexScreener", () => {
    const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const meta = parseDexscreenerPairsMetadata(dexPairsEnvelope([RBLX_SOL_DEX_PAIR])).get(
      RBLX_SOL_CLMM_POOL.id,
    )!;
    const enriched = applyDexscreenerMetadata(base, meta);
    expect(enriched.poolCreatedAtMs).toBe(1788982442000);
    expect(enriched.poolAgeSource).toBe("dexscreener-pair-created-at");
    expect(enriched.poolAgeHours).toBeCloseTo((FIXED_OBSERVED_AT - 1788982442000) / 3_600_000, 6);
    expect(enriched.tokenAPriceUsd).toBeCloseTo(69.91);
    expect(enriched.tokenBPriceUsd).toBeCloseTo(69.91 / 1.2629);
  });

  it("keeps Raydium openTime ahead of DexScreener age but still fills USD prices", () => {
    const base = parseRaydiumPool(ANTHROPIC_SKYNET_CPMM_POOL, FIXED_OBSERVED_AT)!;
    const meta = parseDexscreenerPairsMetadata(
      dexPairsEnvelope([
        {
          ...RBLX_SOL_DEX_PAIR,
          pairAddress: ANTHROPIC_SKYNET_CPMM_POOL.id,
          baseToken: { address: ANTHROPIC_SKYNET_CPMM_POOL.mintB.address },
          quoteToken: { address: ANTHROPIC_SKYNET_CPMM_POOL.mintA.address },
          priceUsd: "10",
          priceNative: "2",
          pairCreatedAt: 1_700_000_000_000,
        },
      ]),
    ).get(ANTHROPIC_SKYNET_CPMM_POOL.id)!;
    const enriched = applyDexscreenerMetadata(base, meta);
    expect(enriched.poolCreatedAtMs).toBe(1_788_967_719_000);
    expect(enriched.poolAgeSource).toBe("raydium-open-time");
    // base = tokenB ($10), quote = tokenA (1 tokenB = 2 tokenA) → tokenA = $5.
    expect(enriched.tokenBPriceUsd).toBeCloseTo(10);
    expect(enriched.tokenAPriceUsd).toBeCloseTo(5);
  });

  it("does not fill prices when DexScreener token mints do not match the Raydium pair", () => {
    const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const meta = parseDexscreenerPairsMetadata(
      dexPairsEnvelope([
        {
          ...RBLX_SOL_DEX_PAIR,
          baseToken: { address: "SomeOtherMint" },
          quoteToken: { address: "AnotherMint" },
        },
      ]),
    ).get(RBLX_SOL_CLMM_POOL.id)!;
    const enriched = applyDexscreenerMetadata(base, meta);
    expect(enriched.poolCreatedAtMs).toBe(1788982442000);
    expect(enriched.tokenAPriceUsd).toBeNull();
    expect(enriched.tokenBPriceUsd).toBeNull();
  });

  it("requires both base and quote mints to match before assigning USD prices", () => {
    const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const meta = parseDexscreenerPairsMetadata(
      dexPairsEnvelope([
        {
          ...RBLX_SOL_DEX_PAIR,
          baseToken: { address: RBLX_SOL_CLMM_POOL.mintA.address },
          quoteToken: { address: "SomeOtherQuoteMint" },
          priceUsd: "10",
          priceNative: "2",
        },
      ]),
    ).get(RBLX_SOL_CLMM_POOL.id)!;
    const enriched = applyDexscreenerMetadata(base, meta);
    expect(enriched.tokenAPriceUsd).toBeNull();
    expect(enriched.tokenBPriceUsd).toBeNull();

    const reverseMismatch = applyDexscreenerMetadata(base, {
      ...meta,
      baseMint: RBLX_SOL_CLMM_POOL.mintB.address,
      quoteMint: "SomeOtherQuoteMint",
    });
    expect(reverseMismatch.tokenAPriceUsd).toBeNull();
    expect(reverseMismatch.tokenBPriceUsd).toBeNull();
  });

  it("maps an observation to the flat persisted snapshot shape", () => {
    const pool = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
    const snapshot = toRaydiumPoolSnapshot(pool);
    expect(snapshot).toMatchObject({
      poolAddress: pool.poolAddress,
      timestamp: FIXED_OBSERVED_AT,
      protocol: "raydium",
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tokenA: { mint: pool.tokenA.mint, symbol: "RBLX", decimals: 6 },
      tokenB: { mint: pool.tokenB.mint, symbol: "WSOL", decimals: 9 },
      tvlUsd: 20831.87,
      volume24hUsd: 213202.05033261311,
      fees24hUsd: 503.3241920564201,
      feeAprPct: 881.89,
      tickSpacing: 10,
      feeRate: 0.0015,
      statsSource: "raydium-api-v3",
    });
  });
});

describe("getRaydiumTopPools / getRaydiumPool (paced, cached, fail-open)", () => {
  it("fetches top pools with the requested Raydium filters and enriches from DexScreener", async () => {
    const urls: string[] = [];
    const fetchImpl = fetchByRoute((url) => {
      urls.push(url);
      if (raydiumOk(url)) return jsonResponse(raydiumListEnvelope([RBLX_SOL_CLMM_POOL]));
      return jsonResponse(dexPairsEnvelope([RBLX_SOL_DEX_PAIR]));
    });
    const pools = await getRaydiumTopPools(5, {
      poolType: "concentrated",
      sortField: "volume24h",
      fetchImpl,
      baseUrl: "https://ray.example.test/",
      dexBaseUrl: "https://dex.example.test/",
      observedAtMs: FIXED_OBSERVED_AT,
    });
    expect(pools).toHaveLength(1);
    expect(pools[0]!.venue).toBe("raydium-clmm");
    expect(pools[0]!.poolAgeSource).toBe("dexscreener-pair-created-at");
    expect(pools[0]!.tokenAPriceUsd).toBeCloseTo(69.91);
    expect(urls[0]).toBe(
      "https://ray.example.test/pools/info/list?poolType=concentrated&poolSortField=volume24h&sortType=desc&pageSize=5&page=1",
    );
    expect(urls[1]).toBe(
      `https://dex.example.test/pairs/solana/${encodeURIComponent(RBLX_SOL_CLMM_POOL.id)}`,
    );
  });

  it("coalesces concurrent identical top-list reads and serves a cached repeat", async () => {
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = urlOf(input);
      return Promise.resolve(
        jsonResponse(
          raydiumOk(url)
            ? raydiumListEnvelope([RBLX_SOL_CLMM_POOL])
            : dexPairsEnvelope([RBLX_SOL_DEX_PAIR]),
        ),
      );
    });
    const [first, second] = await Promise.all([
      getRaydiumTopPools(3, { fetchImpl, observedAtMs: FIXED_OBSERVED_AT }),
      getRaydiumTopPools(3, { fetchImpl, observedAtMs: FIXED_OBSERVED_AT }),
    ]);
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    // One Raydium request + one DexScreener metadata batch for both callers.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const third = await getRaydiumTopPools(3, { fetchImpl, observedAtMs: FIXED_OBSERVED_AT });
    expect(third).toEqual(first);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fetches a single pool by address and caches the enriched observation", async () => {
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = urlOf(input);
      return Promise.resolve(
        jsonResponse(
          raydiumOk(url)
            ? raydiumIdsEnvelope([RBLX_SOL_CLMM_POOL])
            : dexPairsEnvelope([RBLX_SOL_DEX_PAIR]),
        ),
      );
    });
    const first = await getRaydiumPool(RBLX_SOL_CLMM_POOL.id, {
      fetchImpl,
      observedAtMs: FIXED_OBSERVED_AT,
    });
    const second = await getRaydiumPool(RBLX_SOL_CLMM_POOL.id, {
      fetchImpl,
      observedAtMs: FIXED_OBSERVED_AT,
    });
    expect(first).not.toBeNull();
    expect(first!.tokenAPriceUsd).toBeCloseTo(69.91);
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(urlOf(fetchImpl.mock.calls[0]![0])).toContain(
      `/pools/info/ids?ids=${encodeURIComponent(RBLX_SOL_CLMM_POOL.id)}`,
    );
  });

  it("returns null/[] fail-open on HTTP failures, failed envelopes, network rejections, and malformed JSON", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = fetchByRoute(() =>
      jsonResponse({ success: false, msg: "query ids value error" }),
    );
    expect(await getRaydiumPool("UnknownPool", { fetchImpl: failed })).toBeNull();
    expect(await getRaydiumTopPools(2, { fetchImpl: failed })).toEqual([]);

    const serverError = fetchByRoute(() => new Response("down", { status: 503 }));
    expect(await getRaydiumPool("Pool500", { fetchImpl: serverError })).toBeNull();
    expect(await getRaydiumTopPools(2, { fetchImpl: serverError })).toEqual([]);

    const rejected: FetchLike = () => Promise.reject(new Error("timeout"));
    expect(await getRaydiumPool("PoolTimeout", { fetchImpl: rejected })).toBeNull();
    expect(await getRaydiumTopPools(2, { fetchImpl: rejected })).toEqual([]);

    const invalidJson = fetchByRoute(() => new Response("{not-json", { status: 200 }));
    expect(await getRaydiumPool("PoolBadJson", { fetchImpl: invalidJson })).toBeNull();
    expect(await getRaydiumTopPools(2, { fetchImpl: invalidJson })).toEqual([]);
  });

  it("still returns Raydium observations when DexScreener age enrichment fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = fetchByRoute((url) => {
      if (raydiumOk(url)) return jsonResponse(raydiumListEnvelope([RBLX_SOL_CLMM_POOL]));
      return new Response("rate limited", { status: 429 });
    });
    const pools = await getRaydiumTopPools(2, { fetchImpl, observedAtMs: FIXED_OBSERVED_AT });
    expect(pools).toHaveLength(1);
    expect(pools[0]!.tvlUsd).toBe(20831.87);
    expect(pools[0]!.poolAgeSource).toBeNull();
    expect(pools[0]!.tokenAPriceUsd).toBeNull();
  });

  it("negative-caches a failed pool fetch for the request-cache window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("down", { status: 500 })));
    expect(await getRaydiumPool("NegPool", { fetchImpl })).toBeNull();
    expect(await getRaydiumPool("NegPool", { fetchImpl })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("opens the breaker after three consecutive failures and skips the next fetch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("down", { status: 500 })));
    for (const address of ["BreakerPool1", "BreakerPool2", "BreakerPool3"]) {
      expect(await getRaydiumPool(address, { fetchImpl })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await getRaydiumPool("BreakerPool4", { fetchImpl })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not cache a breaker denial: the same pool fetches again once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
      let mode: "fail" | "ok" = "fail";
      const fetchImpl = vi.fn((input: string | URL | Request) => {
        const url = urlOf(input);
        if (!raydiumOk(url)) return Promise.resolve(jsonResponse({ pairs: null }));
        if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
        return Promise.resolve(jsonResponse(raydiumIdsEnvelope([RBLX_SOL_CLMM_POOL])));
      });
      for (const address of ["DenyPool1", "DenyPool2", "DenyPool3"]) {
        expect(await getRaydiumPool(address, { fetchImpl })).toBeNull();
      }
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      // 1ms before cooldown ends: a denial for DenyPool4. It must not be
      // written to the 10s request cache.
      vi.setSystemTime(Date.now() + 29_999);
      expect(await getRaydiumPool("DenyPool4", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      // Cooldown elapsed only 2ms later — still deep inside any 10s denial
      // TTL. The retry must fetch (ids + dex enrichment), not serve a denial.
      mode = "ok";
      vi.setSystemTime(Date.now() + 2);
      const pool = await getRaydiumPool("DenyPool4", { fetchImpl });
      expect(pool).not.toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cache a top-pools breaker denial: the list retries once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
      let mode: "fail" | "ok" = "fail";
      const fetchImpl = vi.fn((input: string | URL | Request) => {
        const url = urlOf(input);
        if (!raydiumOk(url)) return Promise.resolve(jsonResponse({ pairs: null }));
        if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
        return Promise.resolve(jsonResponse(raydiumListEnvelope([RBLX_SOL_CLMM_POOL])));
      });
      for (const address of ["TopDenyPool1", "TopDenyPool2", "TopDenyPool3"]) {
        expect(await getRaydiumPool(address, { fetchImpl })).toBeNull();
      }
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + 29_999);
      expect(await getRaydiumTopPools(2, { fetchImpl })).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      mode = "ok";
      vi.setSystemTime(Date.now() + 2);
      const pools = await getRaydiumTopPools(2, { fetchImpl });
      expect(pools).toHaveLength(1);
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records logical envelope failures toward the 30s breaker and resets on a valid empty array", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
      let mode: "fail" | "empty" = "fail";
      const fetchImpl = vi.fn(() =>
        Promise.resolve(
          jsonResponse(mode === "empty" ? raydiumIdsEnvelope([]) : { success: false, msg: "bad" }),
        ),
      );
      for (const address of ["EnvPool1", "EnvPool2"]) {
        expect(await getRaydiumPool(address, { fetchImpl })).toBeNull();
      }
      mode = "empty";
      expect(await getRaydiumPool("EnvPoolEmpty", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      mode = "fail";
      expect(await getRaydiumPool("EnvPool3", { fetchImpl })).toBeNull();
      expect(await getRaydiumPool("EnvPool4", { fetchImpl })).toBeNull();
      expect(await getRaydiumPool("EnvPool5", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(6);
      expect(await getRaydiumPool("EnvPool6", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(6);
      vi.setSystemTime(Date.now() + 29_999);
      expect(await getRaydiumPool("EnvPool7", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(6);
      vi.setSystemTime(Date.now() + 2);
      expect(await getRaydiumPool("EnvPool8", { fetchImpl })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts provider URL credentials and exception URLs from warnings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const username = ["al", "ice"].join("");
    const password = ["s3", "cret"].join("");
    const secretUrl = `https://${username}:${password}@example.invalid`;
    const fetchImpl: FetchLike = (input) =>
      Promise.reject(new Error(`connect failed for ${urlOf(input)}`));
    expect(await getRaydiumPool("CredentialPool", { baseUrl: secretUrl, fetchImpl })).toBeNull();
    const logged = warn.mock.calls
      .flat()
      .map((part) =>
        Object.prototype.toString.call(part) === "[object String]" ? part : JSON.stringify(part),
      )
      .join("\n");
    expect(logged).toContain("https://example.invalid");
    expect(logged).not.toContain(username);
    expect(logged).not.toContain(password);
  });

  it("paces consecutive Raydium requests", async () => {
    setRaydiumRequestIntervalMsForTest(60);
    const callTimes: number[] = [];
    const fetchImpl = fetchByRoute((url) => {
      if (raydiumOk(url)) {
        callTimes.push(Date.now());
        return jsonResponse(raydiumIdsEnvelope([RBLX_SOL_CLMM_POOL]));
      }
      return jsonResponse(dexPairsEnvelope([RBLX_SOL_DEX_PAIR]));
    });
    await getRaydiumPool("PacePoolA", { fetchImpl });
    await getRaydiumPool("PacePoolB", { fetchImpl });
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(50);
  });
});

describe("deterministic parser fuzz", () => {
  it("parseRaydiumPool never throws and preserves normalized invariants on arbitrary JSON-like input", async () => {
    await fc.assert(
      fc.property(fc.anything(), (value) => {
        const parsed = parseRaydiumPool(value, FIXED_OBSERVED_AT);
        if (parsed === null) return;
        expect(["raydium-amm-v4", "raydium-clmm", "raydium-cpmm"]).toContain(parsed.venue);
        expect(Number.isFinite(parsed.tvlUsd)).toBe(true);
        expect(parsed.tvlUsd).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(parsed.volume24hUsd)).toBe(true);
        expect(parsed.volume24hUsd).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(parsed.fees24hUsd)).toBe(true);
        expect(parsed.fees24hUsd).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(parsed.tokenA.decimals)).toBe(true);
        expect(parsed.tokenA.decimals).toBeGreaterThanOrEqual(0);
        expect(parsed.tokenA.decimals).toBeLessThanOrEqual(255);
        expect(parsed.tokenA.mint.length).toBeGreaterThan(0);
        expect(parsed.tokenB.mint.length).toBeGreaterThan(0);
        expect(parsed.observedAt).toBe(FIXED_OBSERVED_AT);
        if (parsed.poolAgeHours !== null) expect(parsed.poolAgeHours).toBeGreaterThanOrEqual(0);
        if (parsed.feeRate !== null) {
          expect(Number.isFinite(parsed.feeRate)).toBe(true);
          expect(parsed.feeRate).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 200, seed: 42 },
    );
  });

  it("response/metadata parsers never throw on arbitrary values", async () => {
    await fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(parseRaydiumPoolListResponse(value, FIXED_OBSERVED_AT)).toSatisfy(
          (result: ReadonlyArray<object> | null) => result === null || Array.isArray(result),
        );
        expect(parseDexscreenerPairsMetadata(value)).toBeInstanceOf(Map);
      }),
      { numRuns: 200, seed: 43 },
    );
  });
});
