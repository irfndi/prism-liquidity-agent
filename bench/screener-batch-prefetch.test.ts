import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Keypair } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { program } from "../engine/program.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { DbLive } from "../engine/db-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  DexScreenerService,
  AlertService,
  type AdapterApi,
  type GeckoPoolStats,
  type DexscreenerPoolStats,
} from "../engine/services.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-terminal-service.js";
import type { PoolMetrics } from "../engine/types.js";
import { defaultAppConfig, makePool, makeBinArray, asOwner, runProgramCycle } from "./helpers.js";

const POOLS = Array.from(
  { length: 30 },
  (_, index) => `PoolBatchPrefetch${String(index).padStart(3, "0")}1111111111111111`,
);

const DEX_STATS: DexscreenerPoolStats = {
  tvlUsd: 123_456,
  volume24hUsd: 456_789,
  fees24hUsd: 1_600,
  basePriceUsd: 150,
  quotePriceUsd: 1,
};
const GECKO_STATS: GeckoPoolStats = {
  tvlUsd: 100_000,
  volume24hUsd: 1_000,
  fees24hUsd: 3.5,
  basePriceUsd: 150,
  quotePriceUsd: 1,
};

type DecisionRow = {
  poolAddress: string;
  metrics?: PoolMetrics | undefined;
};

function makeAdapter(
  pools: Record<string, ReturnType<typeof makePool>>,
  mintPrefetchCalls: string[][] = [],
): AdapterApi {
  // SAFETY: test double implements the full AdapterApi surface exercised by the cycle.
  return {
    prefetchMintAuthorities: (mints: readonly string[]) =>
      Effect.sync(() => {
        mintPrefetchCalls.push([...mints]);
      }),
    hasWallet: () => false,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(0n),
    getPoolState: (addr) => {
      const pool = pools[addr];
      if (!pool) return Effect.fail(new Error(`unknown pool ${addr}`));
      return Effect.succeed({ ...pool, statsSource: pool.statsSource ?? "heuristic" });
    },
    getBinArray: () => Effect.succeed(makeBinArray()),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (_poolAddress, _lowerBinId, _upperBinId, positionSizeUsd) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "mock-tx",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
      }),
    claimRewards: () =>
      Effect.succeed({ skipped: true, skipReason: "none", txSignatures: [], rewards: [] }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
  } as AdapterApi;
}

interface BatchCallCounts {
  readonly dexSingle: string[];
  readonly dexBatch: string[][];
  readonly geckoSingle: string[];
  readonly geckoBatch: string[][];
}

function makeTestLayer(opts: {
  adapter: AdapterApi;
  dexBatch: (addresses: readonly string[]) => ReadonlyMap<string, DexscreenerPoolStats>;
  geckoBatch?: (addresses: readonly string[]) => ReadonlyMap<string, GeckoPoolStats>;
  configOverrides?: Partial<AppConfig>;
}) {
  const counts: BatchCallCounts = {
    dexSingle: [],
    dexBatch: [],
    geckoSingle: [],
    geckoBatch: [],
  };
  const config = defaultAppConfig({
    scanIntervalMs: 3_600_000,
    paperTrading: true,
    agentHttpPort: 0,
    geckoTerminalEnabled: true,
    dexscreenerEnabled: true,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  const layer = Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, {
      getPoolData: () => Effect.succeed(null),
      peekPoolData: () => null,
    }),
    Layer.succeed(GeckoTerminalService, {
      getPoolStats: (address: string) =>
        Effect.sync(() => {
          counts.geckoSingle.push(address);
          return GECKO_STATS;
        }),
      getPoolsStats: (addresses: readonly string[], rates?: Readonly<Record<string, number>>) =>
        Effect.sync(() => {
          counts.geckoBatch.push([...addresses]);
          const map = new Map<string, GeckoPoolStats>();
          if (opts.geckoBatch === undefined) return map;
          const batch = opts.geckoBatch(addresses);
          for (const address of addresses) {
            const stats = batch.get(address);
            if (stats === undefined) continue;
            // Mirror the real multi-pool parser: fees are volume × the supplied
            // rate unless the provider returned an explicit fee percentage.
            map.set(address, {
              ...stats,
              fees24hUsd: stats.volume24hUsd * (rates?.[address] ?? 0),
            });
          }
          return map;
        }),
    }),
    Layer.succeed(DexScreenerService, {
      getPoolStats: (address: string) =>
        Effect.sync(() => {
          counts.dexSingle.push(address);
          return DEX_STATS;
        }),
      getPoolsStats: (addresses: readonly string[]) =>
        Effect.sync(() => {
          counts.dexBatch.push([...addresses]);
          return opts.dexBatch(addresses);
        }),
    }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
  return { layer, counts };
}

function runCycle(
  layer: ReturnType<typeof makeTestLayer>["layer"],
): Promise<ReadonlyArray<DecisionRow>> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    const rows: ReadonlyArray<DecisionRow> = yield* audit.getRecentDecisions(200);
    return rows;
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

function metricsByPool(rows: ReadonlyArray<DecisionRow>): Map<string, PoolMetrics> {
  const map = new Map<string, PoolMetrics>();
  for (const row of rows) {
    if (row.metrics !== undefined) map.set(row.poolAddress, row.metrics);
  }
  return map;
}

beforeEach(() => {
  setGeckoRequestIntervalMsForTest(0);
});
afterEach(() => {
  setGeckoRequestIntervalMsForTest(2_100);
});

describe("cycle-top secondary stats batching", () => {
  it("batches 30 Data-API-miss pools into one DexScreener multi request with zero per-pool GETs", async () => {
    const pools = Object.fromEntries(POOLS.map((address) => [address, makePool({ address })]));
    const dexMap = new Map(POOLS.map((address) => [address, DEX_STATS]));
    const { layer, counts } = makeTestLayer({
      adapter: makeAdapter(pools),
      dexBatch: () => dexMap,
      configOverrides: { watchlistPools: POOLS },
    });
    const rows = await runCycle(layer);
    expect(counts.dexBatch).toHaveLength(1);
    expect(counts.dexBatch[0]).toEqual(POOLS);
    expect(counts.dexSingle).toHaveLength(0);
    expect(counts.geckoBatch).toHaveLength(0);
    expect(counts.geckoSingle).toHaveLength(0);
    const metrics = metricsByPool(rows);
    expect(metrics.size).toBe(POOLS.length);
    for (const pool of POOLS) {
      expect(metrics.get(pool)?.pool.statsSource).toBe("geckoterminal");
      expect(metrics.get(pool)?.pool.statsProvider).toBe("dexscreener");
      expect(metrics.get(pool)?.pool.tvlUsd).toBe(DEX_STATS.tvlUsd);
    }
  }, 20_000);

  it("falls through to one batched GeckoTerminal multi request when the DexScreener batch misses", async () => {
    const pools = Object.fromEntries(POOLS.map((address) => [address, makePool({ address })]));
    const geckoMap = new Map(POOLS.map((address) => [address, GECKO_STATS]));
    const { layer, counts } = makeTestLayer({
      adapter: makeAdapter(pools),
      dexBatch: () => new Map(),
      geckoBatch: () => geckoMap,
      configOverrides: { watchlistPools: POOLS },
    });
    const rows = await runCycle(layer);
    expect(counts.dexBatch).toHaveLength(1);
    expect(counts.dexSingle).toHaveLength(0);
    expect(counts.geckoBatch).toHaveLength(1);
    expect(counts.geckoBatch[0]).toEqual(POOLS);
    expect(counts.geckoSingle).toHaveLength(0);
    const metrics = metricsByPool(rows);
    for (const pool of POOLS) {
      expect(metrics.get(pool)?.pool.statsSource).toBe("geckoterminal");
      expect(metrics.get(pool)?.pool.statsProvider).toBe("geckoterminal");
    }
  }, 20_000);

  it("keeps fail-open null semantics on batch outage: no per-pool retry storm, heuristic fallback", async () => {
    const pools = Object.fromEntries(POOLS.map((address) => [address, makePool({ address })]));
    const { layer, counts } = makeTestLayer({
      adapter: makeAdapter(pools),
      dexBatch: () => new Map(),
      geckoBatch: () => new Map(),
      configOverrides: { watchlistPools: POOLS },
    });
    const rows = await runCycle(layer);
    expect(counts.dexBatch).toHaveLength(1);
    expect(counts.geckoBatch).toHaveLength(1);
    expect(counts.dexSingle).toHaveLength(0);
    expect(counts.geckoSingle).toHaveLength(0);
    const metrics = metricsByPool(rows);
    expect(metrics.size).toBe(POOLS.length);
    for (const pool of POOLS) {
      expect(metrics.get(pool)?.pool.statsSource).toBe("heuristic");
    }
  }, 20_000);

  it("cycle-top mint-authority prefetch batches all known scan-set mints into one call", async () => {
    const mints = Array.from({ length: POOLS.length }, () => {
      const tokenX = Keypair.generate().publicKey.toBase58();
      const tokenY = Keypair.generate().publicKey.toBase58();
      return { tokenX, tokenY };
    });
    const pools = Object.fromEntries(
      POOLS.map((address, index) => [
        address,
        makePool({ address, tokenX: mints[index]!.tokenX, tokenY: mints[index]!.tokenY }),
      ]),
    );
    const dexMap = new Map(POOLS.map((address) => [address, DEX_STATS]));
    const mintPrefetchCalls: string[][] = [];
    const { layer } = makeTestLayer({
      adapter: makeAdapter(pools, mintPrefetchCalls),
      dexBatch: () => dexMap,
      configOverrides: { watchlistPools: POOLS, scanIntervalMs: 50 },
    });
    // Cycle 1 resolves pool states (mints become known); cycle 2's cycle-top
    // prefetch batches every scan-set mint in one call.
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            yield* runProgramCycle(program, { cycles: 2 });
          }),
          layer,
        ),
      ),
    );
    expect(mintPrefetchCalls.length).toBeGreaterThanOrEqual(1);
    const expectedMints = [...new Set(mints.flatMap((pair) => [pair.tokenX, pair.tokenY]))];
    expect(mintPrefetchCalls[0]).toEqual(expectedMints);
  }, 20_000);
});
