import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { estimatePaperRebalanceBenefit, executeLive, program } from "../engine/program.js";
import { AdapterError } from "../engine/errors.js";
import { DbLive } from "../engine/db-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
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
  type StrategyApi,
  type RevenueConfigApi,
  type EntryPrepApi,
  type DbApi,
  type MeteoraDatapiApi,
} from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  TEST_HARVEST_GATE,
  defaultAppConfig,
  makePool,
  makeBinArray,
  makePosition,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";
import { SOL_MINT } from "../engine/constants.js";
import { buildAtomicRebalancePlan } from "../engine/adapter-service.js";

describe("buildAtomicRebalancePlan amount validation", () => {
  const base = {
    activeBinId: 5000,
    binStep: 10,
    positionData: {
      totalXAmount: "0",
      totalYAmount: "0",
      lowerBinId: 4960,
      upperBinId: 5040,
    },
    newLowerBinId: 4990,
    newUpperBinId: 5010,
  };

  it("rejects an empty plan before simulation can be built", () => {
    expect(buildAtomicRebalancePlan(base)).toBeNull();
  });

  it("allows a positive one-sided deposit", () => {
    const plan = buildAtomicRebalancePlan({
      ...base,
      positionData: { ...base.positionData, totalXAmount: "1000" },
    });
    expect(plan).not.toBeNull();
    expect(plan?.deposits).toHaveLength(1);
  });

  it("rejects a negative final amount even when the other leg is positive", () => {
    expect(
      buildAtomicRebalancePlan({
        ...base,
        positionData: { ...base.positionData, totalXAmount: "-1", totalYAmount: "1000" },
      }),
    ).toBeNull();
  });

  it("preserved entry shape changes the redeposit distribution; default is Spot", () => {
    const funded = {
      ...base,
      positionData: { ...base.positionData, totalXAmount: "100000", totalYAmount: "100000" },
    };
    const spot = buildAtomicRebalancePlan(funded);
    const curve = buildAtomicRebalancePlan({ ...funded, strategySpec: "curve" });
    const bidask = buildAtomicRebalancePlan({ ...funded, strategySpec: "bidask" });
    expect(spot).not.toBeNull();
    expect(curve).not.toBeNull();
    expect(bidask).not.toBeNull();
    // Default (no shape) must equal explicit Spot — legacy callers unchanged.
    expect(buildAtomicRebalancePlan({ ...funded, strategySpec: "spot" })?.deposits).toEqual(
      spot?.deposits,
    );
    // Curve concentrates at the active bin and BidAsk at the edges: both
    // distributions differ from uniform Spot in their strategy parameters.
    expect(curve?.deposits[0]).not.toEqual(spot?.deposits[0]);
    expect(bidask?.deposits[0]).not.toEqual(spot?.deposits[0]);
  });
});

// ─── Paper heuristic (decision-layer estimate for simulated mode) ────────────

describe("estimatePaperRebalanceBenefit", () => {
  it("estimates incremental position fees over the rebalance horizon (capped fallback)", () => {
    const est = estimatePaperRebalanceBenefit({
      fees24hUsd: 300,
      poolTvlUsd: 10_000,
      positionSizeUsd: 100,
      activeBinId: 5000,
      currentLowerBinId: 4950,
      currentUpperBinId: 5050,
      newLowerBinId: 4980,
      newUpperBinId: 5020,
      binStep: 10,
      holdingDays: 1,
      rebalanceCostUsd: 0.5,
    });
    expect(est.source).toBe("pool-heuristic");
    // Capped concentration (≤ 5×) saturates both narrow ranges at the same
    // share (100/10_000 × 5 = 0.05): 300 × 0.05 = $15/day each.
    expect(est.currentEstimatedFeesUsd).toBeCloseTo(15, 8);
    expect(est.estimatedFeesUsd).toBeCloseTo(15, 8);
    expect(est.estimatedCostUsd).toBeCloseTo(0.5, 8);
    expect(est.netBenefitUsd).toBeCloseTo(-0.5, 8);
    expect(est.holdingDays).toBe(1);
  });

  it("prices measured active-bin depth: a tighter range captures a larger share", () => {
    // Position per-bin liquidity vs the active bin's measured reserves.
    // Current 101 bins → 100/101 per bin; new 41 bins → 100/41 per bin;
    // active bin holds $10 → current share 0.99/10.99, new 2.439/12.439.
    const est = estimatePaperRebalanceBenefit({
      fees24hUsd: 300,
      poolTvlUsd: 10_000,
      positionSizeUsd: 100,
      activeBinId: 5000,
      currentLowerBinId: 4950,
      currentUpperBinId: 5050,
      newLowerBinId: 4980,
      newUpperBinId: 5020,
      binStep: 10,
      holdingDays: 1,
      rebalanceCostUsd: 0.5,
      valuedBins: [{ binId: 5000, usd: 10 }],
    });
    const currentShare = 100 / 101 / (100 / 101 + 10);
    const newShare = 100 / 41 / (100 / 41 + 10);
    expect(est.currentEstimatedFeesUsd).toBeCloseTo(300 * currentShare, 8);
    expect(est.estimatedFeesUsd).toBeCloseTo(300 * newShare, 8);
    expect(est.netBenefitUsd).toBeCloseTo(300 * (newShare - currentShare) - 0.5, 8);
    expect(est.estimatedFeesUsd).toBeGreaterThan(est.currentEstimatedFeesUsd);
  });

  it("caps the position share at the full pool", () => {
    const est = estimatePaperRebalanceBenefit({
      fees24hUsd: 300,
      poolTvlUsd: 100,
      positionSizeUsd: 100,
      activeBinId: 5000,
      currentLowerBinId: 4900,
      currentUpperBinId: 5100,
      newLowerBinId: 4900,
      newUpperBinId: 5100,
      binStep: 10,
      holdingDays: 1,
      rebalanceCostUsd: 0,
    });
    expect(est.estimatedFeesUsd).toBeCloseTo(300, 8);
  });
});

// ─── executeLive REBALANCE: identity preservation + accounting ──────────────

function makeLiveAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => true,
    getWalletAddress: () => "Wallet111",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
    getPoolState: () => Effect.fail(new Error("not used")),
    getBinArray: () => Effect.fail(new Error("not used")),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () => Effect.fail(new Error("not used")),
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "pos-1",
        txSignature: "tx-enter",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "tx-exit" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "pos-1", txSignatures: ["tx-atomic-1"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "tx-claim",
        feeX: 0,
        feeY: 25_000_000, // 25 USDC raw (6 decimals)
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 25_000_000,
        netFeesUsd: 25, // mint-based USD of the net claim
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
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    ...overrides,
  } as AdapterApi;
}

const liveStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("not used");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - 20,
    upperBinId: activeBinId + 20,
  }),
  passesPreFilter: () => true,
};

const liveRevenueConfig: RevenueConfigApi = {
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
};

const liveEntryPrep: EntryPrepApi = { prepareEntryTokens: () => Effect.succeed(undefined) };

const livePool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  currentPrice: 100,
};

function runDb<T, E>(effect: Effect.Effect<T, E, DbService>): Promise<T> {
  return Effect.runPromise(Effect.provide(effect, DbLive(":memory:")));
}

describe("executeLive REBALANCE (atomic)", () => {
  it("preserves the position pubkey and entry accounting; claims fees exactly once", async () => {
    const trackedPositions = new Map<string, PositionRecord>();
    const deps = {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      harvestGate: TEST_HARVEST_GATE,
      adapter: makeLiveAdapter(),
      strategy: liveStrategy,
      db: asOwner<DbApi>(null),
      revenueConfigSvc: liveRevenueConfig,
      trackedPositions,
      entryPrep: liveEntryPrep,
      solPriceUsd: 150,
      entryStrategySpec: "spot" as const,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        deps.db = db;

        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          livePool,
        );
        expect(enter.executed).toBe(true);

        const rebalance = yield* executeLive(
          deps,
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "re-range",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          livePool,
        );
        expect(rebalance.executed).toBe(true);

        const events = yield* db.getPositionEvents("pool1");
        return { tracked: trackedPositions.get("pos-1"), events };
      }),
    );

    const tracked = outcome.tracked!;
    // Atomic rebalance keeps the same position account — W4 entry accounting
    // and cumulative fee state survive untouched.
    expect(tracked.positionPubKey).toBe("pos-1");
    expect(tracked.lowerBinId).toBe(4990);
    expect(tracked.upperBinId).toBe(5030);
    expect(tracked.entryPriceUsd).toBe(100);
    expect(tracked.entryAmountXUsd).toBeCloseTo(500, 8);
    expect(tracked.entryAmountYUsd).toBeCloseTo(500, 8);
    expect(tracked.cumulativeFeesClaimedUsd).toBeCloseTo(25, 8);

    expect(outcome.events.map((e) => e.event)).toEqual(["ENTER", "CLAIM", "REBALANCE"]);
    const claimEvents = outcome.events.filter((e) => e.event === "CLAIM");
    expect(claimEvents).toHaveLength(1);
    expect(claimEvents[0]!.feesUsd).toBeCloseTo(25, 8);
    const rebalanceEvent = outcome.events[2]!;
    expect(rebalanceEvent.positionPubKey).toBe("pos-1");
    expect(rebalanceEvent.metadata).toContain("4990");
    expect(rebalanceEvent.metadata).toContain("tx-atomic-1");
  });

  it("flags the pool for reconcile and leaves state intact when the atomic rebalance fails", async () => {
    const trackedPositions = new Map<string, PositionRecord>();
    const reconcileRequestedPools = new Set<string>();
    const deps = {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      harvestGate: TEST_HARVEST_GATE,
      adapter: makeLiveAdapter({
        claimFees: () =>
          Effect.succeed({
            txSignature: "",
            feeX: 0,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 0,
            netFeeY: 0,
          }),
        rebalancePosition: () =>
          Effect.fail(new AdapterError({ message: "atomic simulation reverted" })),
      }),
      strategy: liveStrategy,
      db: asOwner<DbApi>(null),
      revenueConfigSvc: liveRevenueConfig,
      trackedPositions,
      entryPrep: liveEntryPrep,
      solPriceUsd: 150,
      entryStrategySpec: "spot" as const,
      reconcileRequestedPools,
    };

    const outcome = await runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        deps.db = db;

        const enter = yield* executeLive(
          deps,
          {
            action: "ENTER",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 1000,
          },
          livePool,
        );
        expect(enter.executed).toBe(true);

        const rebalance = yield* executeLive(
          deps,
          {
            action: "REBALANCE",
            poolAddress: "pool1",
            confidence: 0.8,
            reasoning: "re-range",
            rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
          },
          livePool,
        );
        const events = yield* db.getPositionEvents("pool1");
        return { rebalance, tracked: trackedPositions.get("pos-1"), events };
      }),
    );

    expect(outcome.rebalance.executed).toBe(false);
    expect(outcome.rebalance.error).toContain("atomic simulation reverted");
    // Flagged for the next reconcile sweep.
    expect([...reconcileRequestedPools]).toEqual(["pool1"]);
    // No half-updated state: record, range, identity and accounting intact.
    const tracked = outcome.tracked!;
    expect(tracked.positionPubKey).toBe("pos-1");
    expect(tracked.lowerBinId).toBe(4980);
    expect(tracked.upperBinId).toBe(5020);
    expect(tracked.entryPriceUsd).toBe(100);
    expect(tracked.cumulativeFeesClaimedUsd).toBe(0);
    // No REBALANCE event row was written.
    expect(outcome.events.map((e) => e.event)).toEqual(["ENTER"]);
  });
});

// ─── Full-loop gate: simulation output drives the rebalance decision ────────

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };
const NO_AUTHORITIES: MintAuthorities = { mintAuthority: null, freezeAuthority: null };

function makeLoopAdapter(opts: {
  pools: Record<string, ReturnType<typeof makePool>>;
  onChainPositions: Array<{
    poolAddress: string;
    positionPubKey: string;
    lowerBinId: number;
    upperBinId: number;
  }>;
  simulateRebalance: AdapterApi["simulateRebalance"];
  rebalancePosition?: AdapterApi["rebalancePosition"];
}): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => true,
    getWalletAddress: () => "Wallet111",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
    getPoolState: (addr: string) => {
      const pool = opts.pools[addr];
      return pool ? Effect.succeed(pool) : Effect.fail(new Error(`unknown pool ${addr}`));
    },
    getBinArray: () => Effect.succeed(makeBinArray()),
    getPositions: (poolAddress: string) =>
      Effect.succeed(
        opts.onChainPositions
          .filter((p) => p.poolAddress === poolAddress)
          .map((p) => ({
            id: p.positionPubKey,
            poolAddress: p.poolAddress,
            poolName: "SOL/USDC",
            lowerBinId: p.lowerBinId,
            upperBinId: p.upperBinId,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          })),
      ),
    getAllWalletPositions: () => Effect.succeed(opts.onChainPositions),
    simulateRebalance: opts.simulateRebalance,
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "pos-1",
        txSignature: "tx-enter",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "tx-exit" }),
    rebalancePosition:
      opts.rebalancePosition ??
      (() => Effect.succeed({ positionPubKey: "pos-1", txSignatures: ["tx-atomic"] })),
    claimFees: () =>
      Effect.succeed({
        txSignature: "",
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
    // Dynamic provider print: the gas gate values rebalance gas at the live
    // cycle SOL price (no static fallback anymore).
    getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed(NO_AUTHORITIES),
  } as AdapterApi;
}

function makeLoopLayer(opts: {
  adapter: AdapterApi;
  configOverrides?: Partial<AppConfig>;
  datapi?: MeteoraDatapiApi;
}) {
  const config = defaultAppConfig({
    scanIntervalMs: 3_600_000,
    paperTrading: false,
    agentHttpPort: 0,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      // Relaxed for these fixtures: the engine's value heuristic writes any
      // OOR position down 50%, which would trip the default stop-loss before
      // the rebalance gate being tested here.
      stopLossPct: 0.6,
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
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

type DecisionRow = {
  poolAddress: string;
  action: string;
  reasoning: string;
  executed: boolean;
  riskResult: { approved: boolean; reason: string };
};

const GATE_POOL = "PoolAtomicGate11111111111111111111111111111";
const GATE_POS = "pos-gate-1";

const gateConfigOverrides: Partial<AppConfig> = {
  watchlistPools: [GATE_POOL],
  minRebalanceIntervalMs: 0,
  // Isolate the net-benefit gate: never hold for recovery, never force.
  oorRecoveryHoldThreshold: 1.1,
  oorRecoveryForceRebalanceThreshold: -1,
  rebalanceGasCostSol: 0.000001, // gas gate always approves
  minRebalanceNetBenefitUsd: 10,
  // The value heuristic writes a deeply-OOR position down ~50%; keep the
  // trailing stop from preempting the rebalance decision under test.
  trailingStopPct: 0.6,
};

function seedGatePosition(): PositionRecord {
  // Deeply out-of-range position: active bin 5000, range [4900, 4920].
  // (helpers.makePosition hardcodes the range, so override it afterwards.)
  return {
    ...makePosition({
      poolAddress: GATE_POOL,
      positionPubKey: GATE_POS,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
    }),
    lowerBinId: 4900,
    upperBinId: 4920,
  };
}

/** One measured ~1h price anchor for the upward-rebalance overextension gate. */
function savePriceAnchor(db: DbApi, price: number, timestamp: number) {
  return db.saveSnapshot({
    poolAddress: GATE_POOL,
    timestamp,
    activeBinId: 5_000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 30,
    currentPrice: price,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: { lowerBinId: 4_980, upperBinId: 5_020, bins: [], activeBinId: 5_000 },
    statsSource: "datapi",
  });
}

describe("rebalance gate consumes the SDK simulation (live loop)", () => {
  it("executes an atomic REBALANCE when simulated net benefit clears the threshold", async () => {
    const simCalls: Array<{
      poolAddress: string;
      positionPubKey: string;
      newLowerBinId: number;
      newUpperBinId: number;
    }> = [];
    const rebalanceCalls: Array<{
      poolAddress: string;
      positionPubKey: string;
      newLowerBinId: number;
      newUpperBinId: number;
    }> = [];
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({ address: GATE_POOL, activeBinId: 5000, fees24hUsd: 2_000 }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: (poolAddress, positionPubKey, newLowerBinId, newUpperBinId) => {
        simCalls.push({ poolAddress, positionPubKey, newLowerBinId, newUpperBinId });
        return Effect.succeed({
          estimatedFeesUsd: 50,
          estimatedCostUsd: 5,
          netBenefitUsd: 45,
          source: "sdk-simulation" as const,
        });
      },
      rebalancePosition: (poolAddress, positionPubKey, newLowerBinId, newUpperBinId) => {
        rebalanceCalls.push({ poolAddress, positionPubKey, newLowerBinId, newUpperBinId });
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({ adapter, configOverrides: gateConfigOverrides });

    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            positions: ReadonlyArray<PositionRecord>;
            events: ReadonlyArray<{ event: string; positionPubKey: string | null }>;
          },
          Error,
          never
        >
      >(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            yield* runProgramCycle(program);
            const audit = yield* AuditService;
            const decisions = yield* audit.getRecentDecisions(50);
            const positions = yield* db.getAllPositions();
            const events = yield* db.getPositionEvents(GATE_POOL);
            return { decisions, positions, events };
          }),
          layer,
        ),
      ),
    );

    // The simulation ran against the tracked position's real pubkey.
    expect(simCalls.length).toBeGreaterThan(0);
    expect(simCalls[0]!.poolAddress).toBe(GATE_POOL);
    expect(simCalls[0]!.positionPubKey).toBe(GATE_POS);

    const rebalances = outcome.decisions.filter(
      (d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE",
    );
    expect(
      rebalances.length,
      `expected an executed REBALANCE decision: ${stringifySafe(outcome.decisions)}`,
    ).toBeGreaterThan(0);
    expect(rebalances[0]!.executed).toBe(true);

    // Atomic execution against the same position identity and the simulated range.
    expect(rebalanceCalls).toHaveLength(1);
    expect(rebalanceCalls[0]!.positionPubKey).toBe(GATE_POS);
    expect(rebalanceCalls[0]!.newLowerBinId).toBe(simCalls[0]!.newLowerBinId);
    expect(rebalanceCalls[0]!.newUpperBinId).toBe(simCalls[0]!.newUpperBinId);

    // Position record: range updated, identity + entry accounting preserved.
    const pos = outcome.positions.find((p) => p.poolAddress === GATE_POOL)!;
    expect(pos.positionPubKey).toBe(GATE_POS);
    expect(pos.lowerBinId).toBe(simCalls[0]!.newLowerBinId);
    expect(pos.upperBinId).toBe(simCalls[0]!.newUpperBinId);
    expect(pos.entryPriceUsd).toBe(150);
    expect(pos.entryAmountXUsd).toBe(500);
    expect(pos.entryAmountYUsd).toBe(500);

    const rebalanceEvents = outcome.events.filter((e) => e.event === "REBALANCE");
    expect(rebalanceEvents).toHaveLength(1);
    expect(rebalanceEvents[0]!.positionPubKey).toBe(GATE_POS);
  }, 15_000);

  it("skips the rebalance when simulated net benefit is below the threshold", async () => {
    let simCalled = 0;
    let rebalanceCalled = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({ address: GATE_POOL, activeBinId: 5000, fees24hUsd: 2_000 }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: () => {
        simCalled++;
        return Effect.succeed({
          estimatedFeesUsd: 8,
          estimatedCostUsd: 5,
          netBenefitUsd: 3,
          source: "sdk-simulation" as const,
        });
      },
      rebalancePosition: () => {
        rebalanceCalled++;
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({ adapter, configOverrides: gateConfigOverrides });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            yield* runProgramCycle(program);
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    // The simulation ran and fed the gate...
    expect(simCalled).toBeGreaterThan(0);
    // ...but the below-threshold result held the rebalance.
    expect(rebalanceCalled).toBe(0);
    const rebalances = decisions.filter(
      (d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE",
    );
    expect(
      rebalances,
      `no REBALANCE expected below the net-benefit threshold: ${stringifySafe(decisions)}`,
    ).toHaveLength(0);
  }, 15_000);

  it("withholds force-rebalance when forward carry is non-positive despite pending fees", async () => {
    let rebalanceCalled = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({ address: GATE_POOL, activeBinId: 5000, fees24hUsd: 2_000 }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 500, // large past pending fees — telemetry only
          forwardFeesUsd: 0,
          estimatedCostUsd: 5,
          netBenefitUsd: -5,
          source: "sdk-simulation" as const,
        }),
      rebalancePosition: () => {
        rebalanceCalled++;
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({
      adapter,
      configOverrides: {
        ...gateConfigOverrides,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: 0.9,
        minRebalanceNetBenefitUsd: 10,
      },
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            yield* runProgramCycle(program);
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    expect(rebalanceCalled).toBe(0);
    expect(
      decisions.some((d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE"),
      `force-rebalance must be withheld on non-positive forward carry: ${stringifySafe(decisions)}`,
    ).toBe(false);
    const withheld = decisions.find(
      (d) => d.poolAddress === GATE_POOL && d.reasoning.includes("force-rebalance withheld"),
    );
    expect(withheld, stringifySafe(decisions)).toBeDefined();
    expect(withheld!.action).toBe("HOLD");
    // The Blood rebalance-force kernel saturates negative carry at zero cents;
    // the audit row reports that clamped non-negative carry.
    expect(withheld!.reasoning).toContain("forward carry $0.00");
    expect(withheld!.reasoning).toContain("negative-EV recenter skipped");
  }, 15_000);

  it("force-rebalances on strictly positive forward carry even below the min floor", async () => {
    let rebalanceCalled = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({ address: GATE_POOL, activeBinId: 5000, fees24hUsd: 2_000 }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 0,
          forwardFeesUsd: 6,
          estimatedCostUsd: 5,
          netBenefitUsd: 1, // positive, but below the $10 normal floor
          source: "sdk-simulation" as const,
        }),
      rebalancePosition: () => {
        rebalanceCalled++;
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({
      adapter,
      configOverrides: {
        ...gateConfigOverrides,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: 0.9,
        minRebalanceNetBenefitUsd: 10,
      },
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            yield* runProgramCycle(program);
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    expect(rebalanceCalled).toBe(1);
    const forced = decisions.find((d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE");
    expect(forced, stringifySafe(decisions)).toBeDefined();
    expect(forced!.reasoning).toContain("force-rebalance");
    expect(forced!.reasoning).toContain("Forward carry $1.00");
  }, 15_000);

  it("threshold 0 never force-rebalances even at recovery probability 0", async () => {
    let rebalanceCalled = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({ address: GATE_POOL, activeBinId: 5000, fees24hUsd: 2_000 }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 0,
          forwardFeesUsd: 6,
          estimatedCostUsd: 5,
          netBenefitUsd: 1, // positive, but below the $10 normal floor
          source: "sdk-simulation" as const,
        }),
      rebalancePosition: () => {
        rebalanceCalled++;
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({
      adapter,
      configOverrides: {
        ...gateConfigOverrides,
        scanIntervalMs: 200,
        oorGracePeriodCycles: 1,
        rebalanceGraceFloorMs: 0,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: 0,
        minRebalanceNetBenefitUsd: 10,
      },
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            // Two cycles give the flat bin ring `recoveryProb = 0`; the old
            // `0 <= 0` compare force-rebalanced on cycle 2.
            yield* runProgramCycle(program, { cycles: 2, fallbackMs: 10_000 });
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    expect(rebalanceCalled).toBe(0);
    expect(
      decisions.some((d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE"),
      `threshold 0 must never force: ${stringifySafe(decisions)}`,
    ).toBe(false);
    expect(
      decisions.some((d) => d.reasoning.includes("force-rebalance")),
      `disabled force path must not emit withhold telemetry: ${stringifySafe(decisions)}`,
    ).toBe(false);
  }, 20_000);

  it("withholds an upward rebalance after a >ENTRY_MAX_1H_PUMP_PCT measured pump", async () => {
    let simCalls = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({
          address: GATE_POOL,
          activeBinId: 5000,
          currentPrice: 112,
          fees24hUsd: 2_000,
        }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
      ],
      simulateRebalance: () => {
        simCalls++;
        return Effect.succeed({
          estimatedFeesUsd: 50,
          estimatedCostUsd: 5,
          netBenefitUsd: 45,
          source: "sdk-simulation" as const,
        });
      },
      rebalancePosition: () =>
        Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] }),
    });
    const layer = makeLoopLayer({
      adapter,
      configOverrides: {
        ...gateConfigOverrides,
        scanIntervalMs: 200,
        oorGracePeriodCycles: 1,
        rebalanceGraceFloorMs: 0,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: -1,
        minRebalanceNetBenefitUsd: 10,
        entryMax1hPumpPct: 8,
      },
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(seedGatePosition());
            yield* savePriceAnchor(db, 100, Date.now() - 65 * 60_000);
            yield* runProgramCycle(program, { cycles: 1, fallbackMs: 8_000 });
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    // The gate runs BEFORE the SDK simulation, so no simulation/gas is spent.
    expect(simCalls).toBe(0);
    expect(decisions.some((d) => d.poolAddress === GATE_POOL && d.action === "REBALANCE")).toBe(
      false,
    );
    const blocked = decisions.find(
      (d) =>
        d.poolAddress === GATE_POOL &&
        d.action === "HOLD" &&
        d.reasoning.includes("[overextension-gate] upward rebalance blocked"),
    );
    expect(blocked, stringifySafe(decisions)).toBeDefined();
    expect(blocked!.reasoning).toContain("+12.0%");
    expect(blocked!.reasoning).toContain("+8.0%");
    expect(blocked!.riskResult.approved).toBe(false);
  }, 20_000);

  it("does not block a DOWNWARD rebalance on the same 1h pump", async () => {
    let rebalanceCalled = 0;
    const adapter = makeLoopAdapter({
      pools: {
        [GATE_POOL]: makePool({
          address: GATE_POOL,
          activeBinId: 5000,
          currentPrice: 112,
          fees24hUsd: 2_000,
        }),
      },
      onChainPositions: [
        { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 5040, upperBinId: 5060 },
      ],
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 50,
          estimatedCostUsd: 5,
          netBenefitUsd: 45,
          source: "sdk-simulation" as const,
        }),
      rebalancePosition: () => {
        rebalanceCalled++;
        return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
      },
    });
    const layer = makeLoopLayer({
      adapter,
      configOverrides: {
        ...gateConfigOverrides,
        scanIntervalMs: 200,
        oorGracePeriodCycles: 1,
        rebalanceGraceFloorMs: 0,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: -1,
        minRebalanceNetBenefitUsd: 10,
        entryMax1hPumpPct: 8,
      },
    });

    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition({
              ...seedGatePosition(),
              lowerBinId: 5040,
              upperBinId: 5060,
            });
            yield* savePriceAnchor(db, 100, Date.now() - 65 * 60_000);
            yield* runProgramCycle(program, { cycles: 1, fallbackMs: 8_000 });
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );

    expect(rebalanceCalled).toBe(1);
    expect(
      decisions.some((d) => d.reasoning.includes("[overextension-gate] upward rebalance blocked")),
      `downward moves must not be blocked: ${stringifySafe(decisions)}`,
    ).toBe(false);
  }, 20_000);

  it("fails open on cold 1h history and stays inert with the 0 default", async () => {
    const run = async (args: { max1hPumpPct: number; anchor: number | null }) => {
      let rebalanceCalled = 0;
      const adapter = makeLoopAdapter({
        pools: {
          [GATE_POOL]: makePool({
            address: GATE_POOL,
            activeBinId: 5000,
            currentPrice: 112,
            fees24hUsd: 2_000,
          }),
        },
        onChainPositions: [
          { poolAddress: GATE_POOL, positionPubKey: GATE_POS, lowerBinId: 4900, upperBinId: 4920 },
        ],
        simulateRebalance: () =>
          Effect.succeed({
            estimatedFeesUsd: 50,
            estimatedCostUsd: 5,
            netBenefitUsd: 45,
            source: "sdk-simulation" as const,
          }),
        rebalancePosition: () => {
          rebalanceCalled++;
          return Effect.succeed({ positionPubKey: GATE_POS, txSignatures: ["tx-atomic"] });
        },
      });
      const layer = makeLoopLayer({
        adapter,
        configOverrides: {
          ...gateConfigOverrides,
          scanIntervalMs: 200,
          oorGracePeriodCycles: 1,
          rebalanceGraceFloorMs: 0,
          oorRecoveryHoldThreshold: 1.1,
          oorRecoveryForceRebalanceThreshold: -1,
          minRebalanceNetBenefitUsd: 10,
          entryMax1hPumpPct: args.max1hPumpPct,
        },
      });
      const decisions = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const db = yield* DbService;
              yield* db.savePosition(seedGatePosition());
              if (args.anchor !== null) {
                yield* savePriceAnchor(db, args.anchor, Date.now() - 65 * 60_000);
              }
              yield* runProgramCycle(program, { cycles: 1, fallbackMs: 8_000 });
              const audit = yield* AuditService;
              return yield* audit.getRecentDecisions(50);
            }),
            layer,
          ),
        ),
      );
      return { rebalanceCalled, decisions };
    };

    const cold = await run({ max1hPumpPct: 8, anchor: null });
    expect(cold.rebalanceCalled).toBe(1);
    expect(
      cold.decisions.some((d) =>
        d.reasoning.includes("[overextension-gate] upward rebalance blocked"),
      ),
    ).toBe(false);

    const inert = await run({ max1hPumpPct: 0, anchor: 100 });
    expect(inert.rebalanceCalled).toBe(1);
    expect(
      inert.decisions.some((d) =>
        d.reasoning.includes("[overextension-gate] upward rebalance blocked"),
      ),
    ).toBe(false);
  }, 30_000);
});
