import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { StrategyLive } from "../engine/strategy-service.js";
import { program } from "../engine/program.js";
import { DbLive } from "../engine/db-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService } from "../engine/config-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  type AdapterApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import {
  defaultAppConfig,
  makePool,
  makeBinArray,
  makePosition,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

// ─── (iii) TVL-drop EXIT at the evaluatePool level ───────────────────────────

describe("evaluatePool TVL-drop EXIT (integration)", () => {
  const POOL = "PoolTvlDrop1111111111111111111111111111111111";

  function makeAdapter(): AdapterApi {
    return {
      hasWallet: () => false,
      getWalletAddress: () => null,
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () =>
        Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
      getNativeSolBalance: () => Effect.succeed(0n),
      getPoolState: () =>
        Effect.succeed(
          makePool({ address: POOL, tvlUsd: 60_000, currentPrice: 150, fees24hUsd: 300 }),
        ),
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
      enterPosition: (
        _poolAddress: string,
        _lowerBinId: number,
        _upperBinId: number,
        positionSizeUsd: number,
      ) =>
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
        Effect.succeed({
          skipped: true,
          skipReason: "no pending rewards",
          txSignatures: [],
          rewards: [],
        }),
      discoverPools: () => Effect.succeed([]),
      reportFeeCollection: () => Effect.void,
      swapUSDCForSOL: () => Effect.void,
      getTokenBalance: () => Effect.succeed(0n),
      getTokenPrices: () => Effect.succeed({}),
      getTokenDecimals: () => Effect.succeed(9),
      getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
      quoteSwapUSDCForToken: () => Effect.succeed({}),
      swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    };
  }

  function makeDatapi(): MeteoraDatapiApi {
    // Data API unavailable → heuristic fallback path; cycle must still complete.
    return { getPoolData: () => Effect.succeed(null) };
  }

  function datapiStats(tvlUsd: number): MeteoraPoolStats {
    return {
      address: POOL,
      name: "SOL-USDC",
      tvlUsd,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      apy: 60,
      currentPrice: 150,
      feeTvlRatio24h: null,
      feeTvlRatio12h: null,
      feeTvlRatio4h: null,
      feeTvlRatio2h: null,
      feeTvlRatio1h: null,
      feeTvlRatio30m: null,
      dynamicFeePct: null,
      baseFeePct: null,
      hasFarm: null,
      farmApr: null,
      farmApy: null,
      isBlacklisted: false,
      tokenXFreezeAuthorityDisabled: null,
      tokenYFreezeAuthorityDisabled: null,
      tokenXVerified: null,
      tokenYVerified: null,
      tokenXSymbol: null,
      tokenYSymbol: null,
      tokenXMint: null,
      tokenYMint: null,
      tokenXDecimals: null,
      tokenYDecimals: null,
      tokenXPriceUsd: null,
      tokenYPriceUsd: null,
    };
  }

  function makeTestLayer(
    adapter: AdapterApi = makeAdapter(),
    datapiOverride: MeteoraDatapiApi = makeDatapi(),
  ) {
    const config = defaultAppConfig({
      watchlistPools: [POOL],
      scanIntervalMs: 3_600_000,
      paperTrading: true,
      tvlDropExitPct: 0.3,
      agentHttpPort: 0,
    });
    const dbLayer = DbLive(":memory:");
    return Layer.mergeAll(
      Layer.succeed(ConfigService, config),
      Layer.succeed(AdapterService, adapter),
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
      Layer.succeed(MeteoraDatapiService, datapiOverride),
      Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
      Layer.succeed(AlertService, {
        sendAlert: () => Effect.void,
        recordFeeClaim: () => Effect.void,
      }),
    );
  }

  it("(iii) held position in a pool whose TVL dropped > TVL_DROP_EXIT_PCT exits", async () => {
    const layer = makeTestLayer(makeAdapter(), {
      getPoolData: () => Effect.succeed(datapiStats(60_000)),
    });
    const previousSnapshot: PoolSnapshot = {
      poolAddress: POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000, // → -40% vs current 60k (threshold 30%)
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      statsSource: "datapi",
      binArray: makeBinArray(),
    };

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: null,
          lowerBinId: 4980,
          upperBinId: 5020,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* db.saveSnapshot(previousSnapshot);
      // program loops forever on the scheduler; race it against a timer so the
      // first (immediate) scan cycle runs and then we interrupt it.
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<{ action: string; reasoning: string }>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    const tvlExit = decisions.find(
      (d) => d.action === "EXIT" && d.reasoning.includes("TVL dropped"),
    );
    expect(
      tvlExit,
      `expected a TVL-drop EXIT decision, got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning}`))}`,
    ).toBeDefined();
  }, 15_000);

  function previousTvlSnapshot(): PoolSnapshot {
    return {
      poolAddress: POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      statsSource: "datapi",
      binArray: makeBinArray(),
    };
  }

  function chainTvlAdapter(tvlUsd: number): AdapterApi {
    return {
      ...makeAdapter(),
      getPoolState: () =>
        Effect.succeed(makePool({ address: POOL, tvlUsd, currentPrice: 150, fees24hUsd: 300 })),
    };
  }

  async function runHeldTvlCycle(
    adapter: AdapterApi,
    datapi: MeteoraDatapiApi,
  ): Promise<ReadonlyArray<{ action: string; reasoning: string }>> {
    const layer = makeTestLayer(adapter, datapi);
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: null,
          lowerBinId: 4980,
          upperBinId: 5020,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* db.saveSnapshot(previousTvlSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    return Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<{ action: string; reasoning: string }>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
  }

  it("suppresses a Data API TVL drop contradicted by intact on-chain reserves", async () => {
    // Field 2026-12-17 (paper A/B): Data API reported $103.6k -> $57.6k ->
    // $103.6k with unchanged price/bins. The on-chain reserve TVL stayed
    // ~$100k, so the glitch must not force an EXIT.
    const datapi: MeteoraDatapiApi = {
      getPoolData: () => Effect.succeed(datapiStats(60_000)),
    };
    const decisions = await runHeldTvlCycle(chainTvlAdapter(100_000), datapi);
    expect(
      decisions.some((d) => d.action === "EXIT" && d.reasoning.includes("TVL dropped")),
      `on-chain-intact glitch must not trigger an EXIT, got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning}`))}`,
    ).toBe(false);
  }, 15_000);

  it("still exits a Data API TVL drop confirmed by on-chain reserves", async () => {
    const datapi: MeteoraDatapiApi = {
      getPoolData: () => Effect.succeed(datapiStats(60_000)),
    };
    const decisions = await runHeldTvlCycle(chainTvlAdapter(60_000), datapi);
    expect(
      decisions.some((d) => d.action === "EXIT" && d.reasoning.includes("TVL dropped")),
      "a real on-chain drain must still trigger the TVL-drop EXIT",
    ).toBe(true);
  }, 15_000);

  it("reuses the fresh cycle poolState for TVL-drop corroboration (no extra getPoolState call)", async () => {
    // The cycle already fetched getPoolState with a usable tvlUsd; the
    // corroboration guard must consume that read instead of issuing a second
    // adapter.getPoolState RPC for the same pool-cycle.
    let getPoolStateCalls = 0;
    const adapter: AdapterApi = {
      ...makeAdapter(),
      getPoolState: () => {
        getPoolStateCalls++;
        return Effect.succeed(
          makePool({ address: POOL, tvlUsd: 100_000, currentPrice: 150, fees24hUsd: 300 }),
        );
      },
    };
    const datapi: MeteoraDatapiApi = {
      getPoolData: () => Effect.succeed(datapiStats(60_000)),
    };
    const decisions = await runHeldTvlCycle(adapter, datapi);
    expect(
      decisions.some((d) => d.action === "EXIT" && d.reasoning.includes("TVL dropped")),
      "fresh on-chain TVL (100k) contradicts the Data API drop",
    ).toBe(false);
    expect(getPoolStateCalls).toBe(1);
  }, 15_000);

  it("still evaluates deterministic loss-cap EXITs when the entry-gate bin-array fetch fails", async () => {
    const adapter: AdapterApi = {
      ...makeAdapter(),
      getBinArray: () => Effect.fail(new Error("bin array RPC 503")),
      getPositionValueUsd: () => Effect.succeed(100),
    };
    const layer = makeTestLayer(adapter);
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "live-position-pubkey",
          lowerBinId: 4980,
          upperBinId: 5020,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          entryPriceUsd: 150,
          entryAmountXUsd: 1_000,
          entryAmountYUsd: 0,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<{ action: string; reasoning: string }>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    expect(
      decisions.some((d) => d.action === "EXIT" && d.reasoning.includes("[position-loss-cap]")),
      `expected a deterministic loss-cap EXIT during gate failure, got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning}`))}`,
    ).toBe(true);
    expect(
      decisions.some((d) => d.action === "ENTER" || d.action === "REBALANCE"),
      "degraded gate context must not enter or rebalance",
    ).toBe(false);
  }, 15_000);
});
