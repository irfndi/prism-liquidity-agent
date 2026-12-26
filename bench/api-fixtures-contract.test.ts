import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { parseMeteoraPoolStats } from "../engine/meteora-datapi-service.js";
import {
  parseDexscreenerPoolStats,
  parseDexscreenerTokenPrices,
} from "../engine/dexscreener-service.js";
import { parseGeckoPoolStats } from "../engine/gecko-terminal-service.js";
import { fetchTokenRisks } from "../engine/token-risk-service.js";
import { parsePythPriceUpdate } from "../engine/pyth-price-service.js";
import {
  computeWalletTransactionDelta,
  fetchEnhancedTransactions,
} from "../engine/helius-transactions.js";
import {
  parseDexscreenerPairsMetadata,
  parseRaydiumPool,
  parseRaydiumPoolIdsResponse,
  parseRaydiumPoolListResponse,
} from "../engine/raydium-market-service.js";
import { parseOrcaPool, parseOrcaPoolListResponse } from "../engine/venues/orca-readonly.js";
import { orcaObservationFromSnapshot } from "../engine/orca-market-service.js";
import { EntryPrepLive } from "../engine/entry-prep-service.js";
import { ConfigService } from "../engine/config-service.js";
import {
  AdapterService,
  DbService,
  EntryPrepService,
  type AdapterApi,
  type DbApi,
} from "../engine/services.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { asOwner, defaultAppConfig } from "./helpers.js";

type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

type JsonRecord = { readonly [key: string]: JsonValue };

interface ExternalFixtures {
  readonly meteoraDatapi: JsonRecord;
  readonly dexscreener: {
    readonly pool: JsonRecord;
    readonly notFound: JsonRecord;
    readonly tokenPairs: ReadonlyArray<JsonRecord>;
  };
  readonly geckoTerminal: { readonly pool: JsonRecord };
  readonly jupiter: {
    readonly quote: JsonValue;
    readonly tokenRisk: ReadonlyArray<JsonRecord>;
  };
  readonly pyth: { readonly priceUpdate: JsonRecord };
  readonly helius: {
    readonly wallet: string;
    readonly transactions: ReadonlyArray<JsonRecord>;
  };
  readonly raydium: {
    readonly pool: JsonRecord;
    readonly dexPairs: JsonRecord;
  };
  readonly orca: { readonly pool: JsonRecord };
}

const fixtureSource = readFileSync(
  join(import.meta.dirname, "fixtures", "external-apis.json"),
  "utf8",
).replaceAll("__USDC_MINT__", USDC_MINT);

const fixtures = asOwner<ExternalFixtures>(JSON.parse(fixtureSource));

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const OBSERVED_AT = 1_787_000_000_000;

describe("canonical external API fixtures through real parsers", () => {
  it("Meteora Data API fixture parses measured stats and safety flags", () => {
    const stats = parseMeteoraPoolStats(fixtures.meteoraDatapi);
    expect(stats).not.toBeNull();
    expect(stats).toMatchObject({
      address: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
      tvlUsd: 1_234_567.89,
      volume24hUsd: 456_789.12,
      fees24hUsd: 1_234.56,
      hasFarm: true,
      isBlacklisted: false,
      tokenXFreezeAuthorityDisabled: true,
      tokenYFreezeAuthorityDisabled: false,
      tokenXVerified: false,
      tokenYVerified: true,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
    });
    expect(stats?.feeTvlRatio24h).toBeCloseTo(0.001, 12);
    expect(stats?.dynamicFeePct).toBeCloseTo(0.05, 12);
    expect(stats?.baseFeePct).toBeCloseTo(0.2, 12);
    expect(stats?.tokenXPriceUsd).toBeCloseTo(151.25, 12);
    expect(stats?.tokenYPriceUsd).toBeCloseTo(1, 12);
  });

  it("DexScreener fixture parses pool stats, not-found, and batch token prices", () => {
    const stats = parseDexscreenerPoolStats(fixtures.dexscreener.pool, 0.003);
    expect(stats).not.toBeNull();
    expect(stats?.volume24hUsd).toBeCloseTo(4_204_820.6, 4);
    expect(stats?.tvlUsd).toBeCloseTo(52_747.44, 4);
    expect(stats?.fees24hUsd).toBeCloseTo(4_204_820.6 * 0.003, 4);
    expect(stats?.basePriceUsd).toBeCloseTo(0.05429, 12);
    expect(stats?.quotePriceUsd).toBeCloseTo(0.05429 / 0.00036, 6);
    expect(parseDexscreenerPoolStats(fixtures.dexscreener.notFound, 0.003)).toBeNull();

    const prices = parseDexscreenerTokenPrices(fixtures.dexscreener.tokenPairs, [
      "XSTuo1fV7HHMhs4BYiwtrWSLsMCJNrooH2AssWTYZqP",
      SOL_MINT,
    ]);
    expect(prices.get("XSTuo1fV7HHMhs4BYiwtrWSLsMCJNrooH2AssWTYZqP")).toBeCloseTo(0.05429, 12);
    expect(prices.get(SOL_MINT)).toBeCloseTo(0.05429 / 0.00036, 6);
  });

  it("GeckoTerminal fixture parses measured volume/reserve with base-rate modeled fees", () => {
    const stats = parseGeckoPoolStats(fixtures.geckoTerminal.pool, 0.003);
    expect(stats).not.toBeNull();
    expect(stats?.volume24hUsd).toBeCloseTo(23_551_730.4205602, 4);
    expect(stats?.tvlUsd).toBeCloseTo(4_947_464.8465, 4);
    expect(stats?.fees24hUsd).toBeCloseTo(23_551_730.4205602 * 0.003, 2);
    expect(stats?.basePriceUsd).toBeCloseTo(77.5972309595428, 6);
    expect(stats?.quotePriceUsd).toBeCloseTo(1.001668583972019, 6);
  });

  it("Jupiter token-risk fixture parses verification, authorities, organic score and isSus", async () => {
    const signals = await fetchTokenRisks(
      [USDC_MINT, "XSTuo1fV7HHMhs4BYiwtrWSLsMCJNrooH2AssWTYZqP"],
      {
        fetchImpl: async () =>
          new Response(JSON.stringify(fixtures.jupiter.tokenRisk), { status: 200 }),
      },
    );
    const usdc = signals.get(USDC_MINT);
    expect(usdc).toBeDefined();
    expect(usdc).toMatchObject({
      isVerified: true,
      organicScore: 100,
      organicScoreLabel: "high",
      isSus: false,
      mintAuthorityPresent: false,
      freezeAuthorityPresent: true,
    });
    const xst = signals.get("XSTuo1fV7HHMhs4BYiwtrWSLsMCJNrooH2AssWTYZqP");
    expect(xst).toBeDefined();
    expect(xst).toMatchObject({
      isVerified: false,
      organicScore: 10,
      organicScoreLabel: "low",
      isSus: true,
      mintAuthorityPresent: true,
      freezeAuthorityPresent: false,
    });
  });

  it("Jupiter quote fixture is accepted by entry-prep deficit preflight and swap execution", async () => {
    const balances: Record<string, bigint> = {};
    const swaps: string[] = [];
    const adapter = asOwner<AdapterApi>({
      hasWallet: () => true,
      getWalletAddress: () => "fixture-wallet",
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
      getPoolState: () =>
        Effect.succeed({
          address: USDC_MINT,
          tokenX: SOL_MINT,
          tokenY: JUP_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "JUP",
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          activeBinId: 5000,
          binStep: 10,
          currentPrice: 150,
          timestamp: OBSERVED_AT,
        }),
      getBinArray: () => Effect.fail(new Error("not used")),
      getPositions: () => Effect.succeed([]),
      getAllWalletPositions: () => Effect.succeed([]),
      simulateRebalance: () => Effect.fail(new Error("not used")),
      enterPosition: () => Effect.fail(new Error("not used")),
      exitPosition: () => Effect.fail(new Error("not used")),
      rebalancePosition: () => Effect.fail(new Error("not used")),
      claimFees: () => Effect.fail(new Error("not used")),
      claimRewards: () => Effect.fail(new Error("not used")),
      discoverPools: () => Effect.succeed([]),
      reportFeeCollection: () => Effect.void,
      swapUSDCForSOL: () => Effect.void,
      getTokenBalance: (mint: string) =>
        Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (balances[mint] ?? 0n)),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [JUP_MINT]: 1 }),
      getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
      getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
      quoteSwapUSDCForToken: () => Effect.succeed(fixtures.jupiter.quote),
      swapUSDCForToken: (mint: string) =>
        Effect.sync(() => {
          swaps.push(mint);
          balances[mint] = 1_000_000_000n;
          return "fixture-swap-tx";
        }),
    });
    const layer = Layer.provide(
      EntryPrepLive,
      Layer.mergeAll(
        Layer.succeed(AdapterService, adapter),
        Layer.succeed(ConfigService, defaultAppConfig({ autoSwapEntry: true })),
        Layer.succeed(DbService, asOwner<DbApi>({ listSettlementJobs: () => Effect.succeed([]) })),
      ),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(USDC_MINT, 1_000);
      }).pipe(Effect.provide(layer)),
    );
    expect(swaps).toEqual([JUP_MINT]);
    expect(result?.receipts).toHaveLength(1);
    expect(result?.receipts[0]?.outputMint).toBe(JUP_MINT);
  });

  it("Pyth fixture parses the Hermes latest-price shape and rejects it once stale", () => {
    const publishMs = 1_787_000_000 * 1000;
    const fresh = parsePythPriceUpdate(fixtures.pyth.priceUpdate, 60_000, publishMs + 1_000);
    expect(fresh.kind).toBe("ok");
    if (fresh.kind !== "ok") return;
    expect(fresh.point.priceUsd).toBeCloseTo(151.25, 8);
    expect(fresh.point.feedId).toBe(
      "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    );
    expect(fresh.point.publishTimeMs).toBe(publishMs);
    expect(parsePythPriceUpdate(fixtures.pyth.priceUpdate, 60_000, publishMs + 120_000).kind).toBe(
      "stale",
    );
  });

  it("Helius fixture decodes enhanced transfers and computes wallet native/token deltas", async () => {
    const signature =
      "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "fixture-key",
      signatures: [signature],
      fetchImpl: async () =>
        new Response(JSON.stringify(fixtures.helius.transactions), { status: 200 }),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signature).toBe(signature);
    expect(rows[0]?.feeLamports).toBe(5_000n);
    expect(rows[0]?.timestampMs).toBe(1_787_000_000_000);

    const delta = computeWalletTransactionDelta(rows[0]!, fixtures.helius.wallet);
    expect(delta.complete).toBe(true);
    expect(delta.reasons).toEqual([]);
    expect(delta.nativeDeltaLamports).toBe(-500_005_000n);
    expect(delta.tokenDeltas).toEqual([
      { mint: USDC_MINT, amountAtomic: -1_750_000n, decimals: 6 },
    ]);
  });

  it("Raydium v3 fixture parses pool, ids/list envelopes, and DexScreener metadata", () => {
    const pool = parseRaydiumPool(fixtures.raydium.pool, OBSERVED_AT);
    expect(pool).not.toBeNull();
    expect(pool).toMatchObject({
      venue: "raydium-clmm",
      poolAddress: "7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ",
      pairName: "RBLX/WSOL",
      tickSpacing: 10,
      feeRate: 0.0015,
      hasDynamicFee: true,
      feeOn: "TokenB",
      poolCreatedAtMs: null,
      poolAgeHours: null,
      statsSource: "raydium-api-v3",
    });
    expect(pool?.tvlUsd).toBeCloseTo(20_831.87, 4);
    expect(pool?.volume24hUsd).toBeCloseTo(213_202.05033261311, 4);
    expect(pool?.fees24hUsd).toBeCloseTo(503.3241920564201, 4);
    expect(pool?.feeAprPct).toBeCloseTo(881.89, 4);

    const ids = parseRaydiumPoolIdsResponse(
      { success: true, data: [fixtures.raydium.pool] },
      OBSERVED_AT,
    );
    expect(ids).toHaveLength(1);
    const list = parseRaydiumPoolListResponse(
      { success: true, data: { data: [fixtures.raydium.pool] } },
      OBSERVED_AT,
    );
    expect(list).toHaveLength(1);

    const metadata = parseDexscreenerPairsMetadata(fixtures.raydium.dexPairs);
    const pair = metadata.get("7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ");
    expect(pair).toEqual({
      poolAddress: "7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ",
      pairCreatedAtMs: 1_788_982_442_000,
      priceUsd: 69.91,
      priceNative: 1.2629,
      baseMint: "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE",
      quoteMint: SOL_MINT,
    });
  });

  it("Orca v2 fixture parses ticks/liquidity/stats and list envelope", () => {
    const snapshot = parseOrcaPool(fixtures.orca.pool);
    expect(snapshot).not.toBeNull();
    expect(snapshot).toMatchObject({
      venue: "orca-whirlpool",
      poolAddress: "Czfq3xZZDmsdGdUyrNLtRhGnm1nVRnSfZf4ZrF7G6LkS",
      tvlUsd: 100_000,
      volume24hUsd: 50_000,
      fees24hUsd: 500,
      feeRatePpm: 3000,
      aprPct: 182.5,
      liquidity: {
        kind: "ticks",
        currentTick: 100,
        tickSpacing: 64,
        sqrtPriceX64: "18446744073709551616",
        activeLiquidity: "1000000000",
        feeTierPpm: 3000,
        adaptiveFee: false,
      },
      safety: {
        hasWarning: false,
      },
    });
    expect(snapshot?.tokenX).toMatchObject({ mint: SOL_MINT, symbol: "SOL", decimals: 9 });
    expect(snapshot?.tokenY).toMatchObject({ mint: USDC_MINT, symbol: "USDC", decimals: 6 });
    expect(snapshot?.warnings).toEqual([]);

    const list = parseOrcaPoolListResponse({ data: [fixtures.orca.pool] });
    expect(list).toHaveLength(1);
    const observation = orcaObservationFromSnapshot(snapshot!);
    expect(observation).not.toBeNull();
    expect(observation?.venue).toBe("orca-whirlpool");
    expect(observation?.tickSpacing).toBe(64);
  });
});
