/**
 * Read-only Base / BSC EVM CLMM pool discovery + ranking
 * (`engine/venues/evm-pool-discovery.ts`), exercised through the public
 * `fetchEvmPoolDiscovery` entry with injected fixture responses.
 *
 * Scenarios pinned:
 *  - GeckoTerminal parsing: executor-protocol + settlement-quoted pools only
 *    (v4, Slipstream, wrong quote and unpriced/missing liquidity/volume are
 *    dropped); `quoteIsToken0` follows token0 < token1 ordering both ways; the
 *    pool-name fee tier derives the protocol tick spacing;
 *  - DexScreener parsing: chain match, label `v3` (never `v4`), settlement leg,
 *    provider base/quote orientation flipped both ways;
 *  - filter discipline: protocol/address/threshold floors + duplicate collapse;
 *  - deterministic ranking: score, liquidity, volume, address tie-break;
 *  - fetch wrapper: Gecko primary/DexScreener secondary, recorded per-source
 *    failures, never throws, read-only.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import {
  EVM_DISCOVERY_DEFAULT_THRESHOLDS,
  fetchEvmPoolDiscovery,
  type EvmDiscoveryFetch,
  type EvmDiscoveryReport,
} from "../engine/venues/evm-pool-discovery.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH = "0x4200000000000000000000000000000000000006";
const HIGH_ADDRESS = "0xffffffffffffffffffffffffffffffffffffffff";
const USDT = "0x55d398326f99059ff775485246999027b3197955";

beforeEach(() => {
  setGeckoRequestIntervalMsForTest(0);
});

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.toString();
  return input;
}

function fixtureFetch<T>(body: T, urls?: string[]): EvmDiscoveryFetch {
  return async (input) => {
    urls?.push(requestUrl(input));
    return jsonResponse(body);
  };
}

function geckoRelationship(id: string) {
  return { data: { id, type: "token" } };
}

function geckoPool(input: {
  readonly pool: string;
  readonly dex: string;
  readonly base: string;
  readonly quote: string;
  readonly name: string;
  readonly basePriceUsd: string;
  readonly quotePriceUsd: string;
  readonly reserveUsd: string;
  readonly volume24h: string;
}) {
  return {
    id: `base_${input.pool}`,
    type: "pool",
    attributes: {
      address: input.pool,
      name: input.name,
      base_token_price_usd: input.basePriceUsd,
      quote_token_price_usd: input.quotePriceUsd,
      reserve_in_usd: input.reserveUsd,
      volume_usd: { h24: input.volume24h },
      price_change_percentage: { h24: "-1.25" },
    },
    relationships: {
      base_token: geckoRelationship(input.base),
      quote_token: geckoRelationship(input.quote),
      dex: { data: { id: input.dex, type: "dex" } },
    },
  };
}

function geckoEnvelope<T>(pools: ReadonlyArray<T>) {
  return { data: pools };
}

const LENIENT_THRESHOLDS = { minLiquidityUsd: 1, minVolume24hUsd: 0 };

function discoverFromGecko(
  raw: { readonly data: ReadonlyArray<ReturnType<typeof geckoPool>> },
  chain: "base" | "bsc" = "base",
  thresholds = LENIENT_THRESHOLDS,
): Promise<EvmDiscoveryReport> {
  return fetchEvmPoolDiscovery({
    chain,
    sources: ["geckoterminal"],
    fetchImpl: fixtureFetch(raw),
    thresholds,
  });
}

function discoverFromDex<T>(
  raw: T,
  chain: "base" | "bsc" = "base",
  thresholds = LENIENT_THRESHOLDS,
): Promise<EvmDiscoveryReport> {
  return fetchEvmPoolDiscovery({
    chain,
    sources: ["dexscreener"],
    fetchImpl: fixtureFetch(raw),
    thresholds,
  });
}

describe("GeckoTerminal EVM pool discovery", () => {
  const envelope = geckoEnvelope([
    // Uniswap V3 WETH/USDC: base WETH < USDC address → quote USDC is token1.
    geckoPool({
      pool: "0x1111111111111111111111111111111111111111",
      dex: "uniswap-v3-base",
      base: WETH,
      quote: USDC,
      name: "WETH / USDC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: "70000000",
      volume24h: "27000000",
    }),
    // High-sorting base token → settlement USDC is token0 (quoteIsToken0=true).
    geckoPool({
      pool: "0x2222222222222222222222222222222222222222",
      dex: "uniswap-v3-base",
      base: HIGH_ADDRESS,
      quote: USDC,
      name: "HIGH / USDC 0.30%",
      basePriceUsd: "0.5",
      quotePriceUsd: "1",
      reserveUsd: "500000",
      volume24h: "120000",
    }),
    // Uniswap V4 is not wired (no executor NPM): dropped.
    geckoPool({
      pool: "0x3333333333333333333333333333333333333333",
      dex: "uniswap-v4-base",
      base: WETH,
      quote: USDC,
      name: "WETH / USDC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: "9000000",
      volume24h: "9000000",
    }),
    // Aerodrome Slipstream has no executor NPM: dropped.
    geckoPool({
      pool: "0x4444444444444444444444444444444444444444",
      dex: "aero-slipstream-base",
      base: WETH,
      quote: USDC,
      name: "WETH / USDC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: "9000000",
      volume24h: "9000000",
    }),
    // Quote leg is not the chain settlement stablecoin: dropped.
    geckoPool({
      pool: "0x5555555555555555555555555555555555555555",
      dex: "uniswap-v3-base",
      base: WETH,
      quote: "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
      name: "WETH / USDbC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: "9000000",
      volume24h: "9000000",
    }),
  ]);

  it("keeps only executor-protocol settlement-quoted pools and derives both quote sides", async () => {
    const report = await discoverFromGecko(envelope);
    expect(report.sources).toEqual([
      { source: "geckoterminal", ok: true, candidateCount: 2, error: null },
    ]);
    expect(report.ranked.map((entry) => entry.poolAddress).sort()).toEqual([
      "0x1111111111111111111111111111111111111111",
      "0x2222222222222222222222222222222222222222",
    ]);
    const wethPool = report.ranked.find(
      (entry) => entry.poolAddress === "0x1111111111111111111111111111111111111111",
    );
    const highPool = report.ranked.find(
      (entry) => entry.poolAddress === "0x2222222222222222222222222222222222222222",
    );
    if (wethPool === undefined || highPool === undefined) throw new Error("missing candidates");

    expect(wethPool.protocol).toBe("uniswap-v3");
    expect(wethPool.base.address).toBe(WETH);
    expect(wethPool.quote.address).toBe(USDC);
    expect(wethPool.quoteIsToken0).toBe(false);
    expect(wethPool.basePriceSettlement).toBeCloseTo(2000, 9);
    expect(wethPool.feeTierPct).toBeCloseTo(0.05, 9);
    expect(wethPool.tickSpacing).toBe(10);
    // 27M volume on 70M liquidity outranks 120k on 500k.
    expect(wethPool.rank).toBe(1);

    expect(highPool.protocol).toBe("uniswap-v3");
    expect(highPool.base.address).toBe(HIGH_ADDRESS);
    expect(highPool.quote.address).toBe(USDC);
    expect(highPool.quoteIsToken0).toBe(true);
    expect(highPool.basePriceSettlement).toBeCloseTo(0.5, 9);
    expect(highPool.feeTierPct).toBeCloseTo(0.3, 9);
    expect(highPool.tickSpacing).toBe(60);
    expect(highPool.rank).toBe(2);
  });

  it("drops the BSC-only protocol on Base and resolves WETH/USDT on BSC via PancakeSwap V3", async () => {
    const bscEnvelope = geckoEnvelope([
      geckoPool({
        pool: "0x6666666666666666666666666666666666666666",
        dex: "pancakeswap-v3-bsc",
        base: WETH,
        quote: USDT,
        name: "WETH / USDT 0.25%",
        basePriceUsd: "2000",
        quotePriceUsd: "1",
        reserveUsd: "1000000",
        volume24h: "300000",
      }),
    ]);
    const bsc = await discoverFromGecko(bscEnvelope, "bsc");
    expect(bsc.ranked).toHaveLength(1);
    expect(bsc.ranked[0]?.protocol).toBe("pancakeswap-v3");
    expect(bsc.ranked[0]?.feeTierPct).toBeCloseTo(0.25, 9);
    expect(bsc.ranked[0]?.tickSpacing).toBe(50);
    const onBase = await discoverFromGecko(bscEnvelope, "base");
    expect(onBase.ranked).toHaveLength(0);
  });

  it("fails closed on malformed payloads", async () => {
    const badEnvelopes = [{ data: "nope" }, { data: [null, 1, "x"] }, { nope: true }];
    for (const raw of badEnvelopes) {
      const report = await fetchEvmPoolDiscovery({
        chain: "base",
        sources: ["geckoterminal"],
        fetchImpl: fixtureFetch(raw),
      });
      expect(report.ranked).toHaveLength(0);
      expect(report.sources[0]).toMatchObject({ ok: true, candidateCount: 0 });
    }
  });

  it("leaves tick spacing null for an unknown fee tier and never guesses it", async () => {
    const envelopeWithUnknownFee = geckoEnvelope([
      geckoPool({
        pool: "0x7777777777777777777777777777777777777777",
        dex: "uniswap-v3-base",
        base: WETH,
        quote: USDC,
        name: "WETH / USDC 0.07%",
        basePriceUsd: "2000",
        quotePriceUsd: "1",
        reserveUsd: "500000",
        volume24h: "100000",
      }),
    ]);
    const report = await discoverFromGecko(envelopeWithUnknownFee);
    expect(report.ranked).toHaveLength(1);
    expect(report.ranked[0]?.feeTierPct).toBeCloseTo(0.07, 9);
    expect(report.ranked[0]?.tickSpacing).toBeNull();
  });
});

describe("DexScreener EVM pair discovery", () => {
  const payload = {
    pairs: [
      {
        chainId: "base",
        dexId: "uniswap",
        labels: ["v3"],
        pairAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 50_000_000 },
        volume: { h24: 12_000_000 },
        priceChange: { h24: "2.5" },
      },
      {
        // Provider orientation flipped: provider base is settlement USDC, our
        // base is the provider quote (USDC < HIGH_ADDRESS → quoteIsToken0=true).
        chainId: "base",
        dexId: "uniswap",
        labels: ["v3"],
        pairAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        baseToken: { address: USDC, symbol: "USDC" },
        quoteToken: { address: HIGH_ADDRESS, symbol: "HIGH" },
        priceUsd: "1",
        priceNative: "2",
        liquidity: { usd: 200_000 },
        volume: { h24: 40_000 },
      },
      {
        // v4 label: dropped.
        chainId: "base",
        dexId: "uniswap",
        labels: ["v4"],
        pairAddress: "0xcccccccccccccccccccccccccccccccccccccccc",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 1_000_000 },
        volume: { h24: 1_000_000 },
      },
      {
        // v2 label: dropped.
        chainId: "base",
        dexId: "uniswap",
        labels: ["v2"],
        pairAddress: "0xdddddddddddddddddddddddddddddddddddddddd",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 1_000_000 },
        volume: { h24: 1_000_000 },
      },
      {
        // Wrong chain: dropped on Base.
        chainId: "bsc",
        dexId: "uniswap",
        labels: ["v3"],
        pairAddress: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 1_000_000 },
        volume: { h24: 1_000_000 },
      },
    ],
  };

  it("accepts only chain-matching v3 executor pairs and normalizes either orientation", async () => {
    const report = await discoverFromDex(payload);
    expect(report.ranked.map((candidate) => candidate.poolAddress)).toEqual([
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    const first = report.ranked[0];
    const second = report.ranked[1];
    if (first === undefined || second === undefined) throw new Error("missing pair");
    expect(first.protocol).toBe("uniswap-v3");
    expect(first.quoteIsToken0).toBe(false);
    expect(first.base.address).toBe(WETH);
    expect(first.basePriceSettlement).toBeCloseTo(2000, 9);
    expect(first.feeTierPct).toBeNull();
    expect(first.tickSpacing).toBeNull();

    expect(second.quoteIsToken0).toBe(true);
    expect(second.base.address).toBe(HIGH_ADDRESS);
    expect(second.basePriceSettlement).toBeCloseTo(0.5, 9);
    expect(second.basePriceUsd).toBeCloseTo(0.5, 9);
  });

  it("drops BSC pairs on Base and selects PancakeSwap V3 on BSC", async () => {
    const bscPayload = {
      pairs: [
        {
          chainId: "bsc",
          dexId: "pancakeswap",
          labels: ["v3"],
          pairAddress: "0x9999999999999999999999999999999999999999",
          baseToken: { address: WETH, symbol: "WETH" },
          quoteToken: { address: USDT, symbol: "USDT" },
          priceUsd: "600",
          priceNative: "600",
          liquidity: { usd: 3_000_000 },
          volume: { h24: 1_000_000 },
        },
      ],
    };
    expect((await discoverFromDex(bscPayload, "base")).ranked).toHaveLength(0);
    const bsc = await discoverFromDex(bscPayload, "bsc");
    expect(bsc.ranked).toHaveLength(1);
    expect(bsc.ranked[0]?.protocol).toBe("pancakeswap-v3");
  });
});

describe("discovery filter discipline + deterministic ranking", () => {
  function geckoFixture(input: {
    readonly pool: string;
    readonly liquidityUsd: string;
    readonly volume24h: string;
  }) {
    return geckoPool({
      pool: input.pool,
      dex: "uniswap-v3-base",
      base: WETH,
      quote: USDC,
      name: "WETH / USDC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: input.liquidityUsd,
      volume24h: input.volume24h,
    });
  }

  it("applies default floors on measured liquidity and 24h volume", async () => {
    const kept = geckoFixture({
      pool: "0x1111111111111111111111111111111111111111",
      liquidityUsd: String(EVM_DISCOVERY_DEFAULT_THRESHOLDS.minLiquidityUsd + 1),
      volume24h: String(EVM_DISCOVERY_DEFAULT_THRESHOLDS.minVolume24hUsd + 1),
    });
    const belowLiquidity = geckoFixture({
      pool: "0x2222222222222222222222222222222222222222",
      liquidityUsd: String(EVM_DISCOVERY_DEFAULT_THRESHOLDS.minLiquidityUsd - 1),
      volume24h: "1000000",
    });
    const belowVolume = geckoFixture({
      pool: "0x3333333333333333333333333333333333333333",
      liquidityUsd: "1000000",
      volume24h: String(EVM_DISCOVERY_DEFAULT_THRESHOLDS.minVolume24hUsd - 1),
    });
    const report = await fetchEvmPoolDiscovery({
      chain: "base",
      sources: ["geckoterminal"],
      fetchImpl: fixtureFetch(geckoEnvelope([kept, belowLiquidity, belowVolume])),
    });
    expect(report.ranked.map((entry) => entry.poolAddress)).toEqual([
      "0x1111111111111111111111111111111111111111",
    ]);
    expect(report.thresholds).toEqual(EVM_DISCOVERY_DEFAULT_THRESHOLDS);
  });

  it("ranks by the composite score with a deterministic address tie-break", async () => {
    const highTurnover = geckoFixture({
      pool: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      liquidityUsd: "100000",
      volume24h: "500000",
    });
    const deep = geckoFixture({
      pool: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      liquidityUsd: "2000000",
      volume24h: "2000000",
    });
    const tieA = geckoFixture({
      pool: "0xcccccccccccccccccccccccccccccccccccccccc",
      liquidityUsd: "300000",
      volume24h: "300000",
    });
    const tieB = geckoFixture({
      pool: "0xdddddddddddddddddddddddddddddddddddddddd",
      liquidityUsd: "300000",
      volume24h: "300000",
    });
    const report = await discoverFromGecko(geckoEnvelope([tieB, tieA, deep, highTurnover]));
    expect(report.ranked.map((entry) => entry.rank)).toEqual([1, 2, 3, 4]);
    expect(report.ranked[0]?.poolAddress).toBe(highTurnover.attributes.address);
    expect(report.ranked[1]?.poolAddress).toBe(deep.attributes.address);
    // Identical scores collapse to the address tie-break (0xcc.. before 0xdd..).
    expect(report.ranked[2]?.poolAddress).toBe(tieA.attributes.address);
    expect(report.ranked[3]?.poolAddress).toBe(tieB.attributes.address);
    expect(report.ranked.every((entry) => entry.score >= 0 && entry.score <= 1)).toBe(true);
  });
});

describe("fetchEvmPoolDiscovery — read-only with recorded source failures", () => {
  const geckoBody = geckoEnvelope([
    geckoPool({
      pool: "0x1111111111111111111111111111111111111111",
      dex: "uniswap-v3-base",
      base: WETH,
      quote: USDC,
      name: "WETH / USDC 0.05%",
      basePriceUsd: "2000",
      quotePriceUsd: "1",
      reserveUsd: "70000000",
      volume24h: "27000000",
    }),
  ]);
  const dexBody = {
    pairs: [
      {
        chainId: "base",
        dexId: "uniswap",
        labels: ["v3"],
        pairAddress: "0x1111111111111111111111111111111111111111",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 70_000_000 },
        volume: { h24: 27_000_000 },
      },
      {
        chainId: "base",
        dexId: "uniswap",
        labels: ["v3"],
        pairAddress: "0x2222222222222222222222222222222222222222",
        baseToken: { address: WETH, symbol: "WETH" },
        quoteToken: { address: USDC, symbol: "USDC" },
        priceUsd: "2000",
        priceNative: "2000",
        liquidity: { usd: 100_000 },
        volume: { h24: 60_000 },
      },
    ],
  };

  it("merges GeckoTerminal primary with DexScreener secondary and dedupes by pool", async () => {
    const urls: string[] = [];
    const fetchImpl: EvmDiscoveryFetch = async (input) => {
      const url = requestUrl(input);
      urls.push(url);
      if (url.includes("geckoterminal")) return jsonResponse(geckoBody);
      return jsonResponse(dexBody);
    };
    const report = await fetchEvmPoolDiscovery({
      chain: "base",
      fetchImpl,
      now: () => 1_700_000_000_000,
    });
    expect(report.fetchedAtMs).toBe(1_700_000_000_000);
    expect(report.sources.map((source) => [source.source, source.ok])).toEqual([
      ["geckoterminal", true],
      ["dexscreener", true],
    ]);
    // 0x1111 arrives from both providers; Gecko (primary) wins and is kept once.
    expect(report.ranked.map((entry) => entry.poolAddress)).toEqual([
      "0x1111111111111111111111111111111111111111",
      "0x2222222222222222222222222222222222222222",
    ]);
    expect(report.ranked[0]?.source).toBe("geckoterminal");
    expect(urls.some((url) => url.includes("/networks/base/pools?page=1"))).toBe(true);
    expect(urls.some((url) => url.includes("dexscreener") && url.includes("search?q="))).toBe(true);
  });

  it("records a failing secondary source and still returns GeckoTerminal candidates", async () => {
    const fetchImpl: EvmDiscoveryFetch = async (input) => {
      const url = requestUrl(input);
      if (url.includes("geckoterminal")) return jsonResponse(geckoBody);
      return new Response("rate limited", { status: 429 });
    };
    const report = await fetchEvmPoolDiscovery({
      chain: "base",
      sources: ["geckoterminal", "dexscreener"],
      fetchImpl,
    });
    expect(report.ranked).toHaveLength(1);
    expect(report.sources.find((source) => source.source === "dexscreener")).toMatchObject({
      ok: false,
      candidateCount: 0,
      error: "http 429",
    });
  });

  it("returns an empty ranking with errors (never throws) when every source fails", async () => {
    const failingFetch: EvmDiscoveryFetch = async () => {
      throw new Error("network down");
    };
    const report = await fetchEvmPoolDiscovery({
      chain: "bsc",
      fetchImpl: failingFetch,
      thresholds: { minLiquidityUsd: 10_000, minVolume24hUsd: 1_000 },
    });
    expect(report.ranked).toHaveLength(0);
    expect(report.sources).toHaveLength(2);
    expect(report.sources.every((source) => !source.ok && source.error === "network down")).toBe(
      true,
    );
    expect(report.thresholds).toEqual({ minLiquidityUsd: 10_000, minVolume24hUsd: 1_000 });
  });
});
