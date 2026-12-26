/**
 * Issue #595: event-time per-flow SOL valuation on fee/reward claims and
 * exits. Pins:
 *  - dynamic live SOL prices (never the SOL_PRICE_USD=150 config fallback)
 *    value each claim/reward/exit flow in SOL and persist per-flow fields;
 *  - `realized_pnl_sol` and the cycle PnL audit use exact per-flow SOL
 *    components when present and keep an explicit legacy fallback;
 *  - `engine/lp-score.ts` SOL fees/rewards/liquidityPnl consume exact SOL;
 *  - legacy rows / unavailable dynamic price stay NULL (never zero-filled).
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { createDatabase } from "../engine/db.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import {
  DbService,
  type AdapterApi,
  type DbApi,
  type EntryPrepApi,
  type RevenueConfigApi,
  type StrategyApi,
} from "../engine/services.js";
import { executeLive, executePaper, program } from "../engine/program.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { computeRealizedPnlSol } from "../engine/pnl.js";
import { accumulateSolFlow, debitSolFlow, solFlowValue } from "../engine/sol-flows.js";
import { buildReportLpScore } from "../engine/lp-score.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  TEST_HARVEST_GATE,
  TEST_ZERO_HARVEST_GATE,
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL = "PoolPerFlowSol595111111111111111111111111111";
const POS_ID = "pos-per-flow-595";
const WALLET = "WalletPerFlowSol595111111111111111111111111";
const MEME_MINT = "MemePerFlowSol5951111111111111111111111111111";
const ENTRY_SOL = 100;
const CONFIG_SOL = 150;

interface EventRow {
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly valueSol?: number | null;
  readonly feesSol?: number | null;
  readonly solPriceUsd?: number | null;
  readonly metadata: string | null;
}

function livePool() {
  return makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: USDC_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
    currentPrice: 150,
  });
}

function datapi() {
  return {
    getPoolData: () =>
      Effect.succeed(
        makeDatapiStats({
          address: POOL,
          tvlUsd: 100_000,
          fees24hUsd: 5_000,
          volume24hUsd: 500_000,
          tokenXFreezeAuthorityDisabled: true,
          tokenYFreezeAuthorityDisabled: true,
          tokenXPriceUsd: 150,
          tokenYPriceUsd: 1,
        }),
      ),
  };
}

/** Live claim loop adapter: wallet present, dynamic SOL price controlled per test. */
function claimLoopAdapter(options: {
  readonly solPrice: number | null;
  readonly claimFeesUsd?: number;
  readonly rewardUsd?: number | null;
}): AdapterApi {
  const claimFeesUsd = options.claimFeesUsd;
  const claimFees =
    claimFeesUsd === undefined
      ? undefined
      : () =>
          Effect.succeed({
            txSignature: "tx-fee-claim",
            feeX: 1_000_000,
            feeY: 20_000_000,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 1_000_000,
            netFeeY: 20_000_000,
            netFeesUsd: claimFeesUsd,
          });
  return makeAdapter(
    { [POOL]: livePool() },
    {
      hasWallet: () => true,
      getWalletAddress: () => WALLET,
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
      getAllWalletPositions: () =>
        Effect.succeed([
          { positionPubKey: POS_ID, poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 },
        ]),
      getPositions: () =>
        Effect.succeed([
          {
            id: POS_ID,
            poolAddress: POOL,
            poolName: "SOL/USDC",
            lowerBinId: 4980,
            upperBinId: 5020,
            liquidityShares: 0n,
            depositedUsd: 100,
            currentValueUsd: 100,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ]),
      getPositionValueUsd: () => Effect.succeed(100),
      getTokenPrices: () =>
        Effect.succeed(options.solPrice === null ? {} : { [SOL_MINT]: options.solPrice }),
      ...(claimFees !== undefined ? { claimFees } : undefined),
      claimRewards: () =>
        Effect.succeed(
          options.rewardUsd === undefined || options.rewardUsd === null
            ? {
                skipped: true,
                skipReason: "no pending rewards",
                txSignatures: [],
                rewards: [],
              }
            : {
                skipped: false,
                skipReason: null,
                txSignatures: ["tx-reward-claim"],
                rewards: [
                  {
                    mint: "RewardMint595111111111111111111111111111111",
                    amountAtomic: 1,
                    amountUsd: options.rewardUsd,
                  },
                ],
              },
        ),
    },
  );
}

function claimLoopConfig() {
  return defaultAppConfig({
    watchlistPools: [POOL],
    paperTrading: false,
    paperPortfolioUsd: 10_000,
    autoUpdate: false,
    scanIntervalMs: 200,
    feeClaimIntervalMs: 10_000,
    autoCompoundFees: false,
    feeDestination: "accumulate-quote",
    harvestMinNetUsd: 0,
    harvestMaxCostPct: 10,
    harvestTxCostUsdEst: 0.001,
    maxOpenPositions: 1,
    maxPositionsPerPool: 2,
    minPoolTvlUsd: 10_000,
    jupiterTokenRiskEnabled: false,
    geckoTerminalEnabled: false,
    dexscreenerEnabled: false,
    defillamaEnabled: false,
    marketScanEnabled: false,
    solPriceUsd: CONFIG_SOL,
  });
}

function seededClaimPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionPubKey: POS_ID,
    positionId: POS_ID,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXMint: SOL_MINT,
    tokenYMint: USDC_MINT,
    depositedUsd: 100,
    currentValueUsd: 100,
    entrySolPriceUsd: ENTRY_SOL,
    lastFeeClaimAt: 0,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    cumulativeFeesClaimedSol: 0,
    cumulativeRewardsClaimedSol: 0,
    entryOverheadUsd: 2,
    ...overrides,
  });
}

async function runClaimLoop(adapter: AdapterApi, dbPath?: string) {
  const layer = makeTestLayer({
    adapter,
    datapi: datapi(),
    configOverrides: claimLoopConfig(),
    ...(dbPath !== undefined ? { dbPath } : undefined),
  });
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(seededClaimPosition());
    yield* runProgramCycle(program, { cycles: 2, fallbackMs: 2_500 });
    return {
      position: yield* db.getPosition(POS_ID),
      events: yield* db.getPositionEventsByPosition(POS_ID),
    };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          readonly position: PositionRecord | null;
          readonly events: ReadonlyArray<EventRow>;
        },
        Error,
        never
      >
    >(effect.pipe(Effect.provide(layer))),
  );
}

describe("per-flow SOL flow helpers (#595)", () => {
  it("values USD flows at the event-time price and fails closed NULL", () => {
    expect(solFlowValue(20, 200)).toEqual({ solPriceUsd: 200, sol: 0.1 });
    expect(solFlowValue(20, null)).toEqual({ solPriceUsd: null, sol: null });
    expect(solFlowValue(20, 0)).toEqual({ solPriceUsd: null, sol: null });
    expect(solFlowValue(0, null)).toEqual({ solPriceUsd: null, sol: 0 });
    expect(solFlowValue(null, 200)).toEqual({ solPriceUsd: 200, sol: null });
  });

  it("accumulates/debits a running cumulative fail-closed on unknown components", () => {
    expect(accumulateSolFlow(0, 0.1)).toBeCloseTo(0.1, 12);
    expect(accumulateSolFlow(0.1, 0.05)).toBeCloseTo(0.15, 12);
    expect(accumulateSolFlow(null, 0.1)).toBeNull();
    expect(accumulateSolFlow(undefined, 0)).toBeNull();
    expect(accumulateSolFlow(0.1, null)).toBeNull();
    expect(debitSolFlow(0.1, 2, 200)).toBeCloseTo(0.09, 12);
    expect(debitSolFlow(0.1, 2, null)).toBeNull();
    expect(debitSolFlow(0.1, 999, 200)).toBe(0);
    expect(debitSolFlow(null, 2, 200)).toBeNull();
  });
});

describe("computeRealizedPnlSol exact per-flow components (#595)", () => {
  const base = {
    proceedsUsd: 150,
    basisUsd: 100,
    entrySolPriceUsd: 100,
    exitSolPriceUsd: 50,
    priorFeesUsd: 20,
    priorRewardsUsd: 10,
    priorFeesSol: 0.1, // $20 at SOL $200
    priorRewardsSol: 0.04, // $10 at SOL $250
  };

  it("uses exact event-time SOL legs instead of converting fees/rewards at exit", () => {
    // Exact: (150 - 20 - 10)/50 + 0.1 + 0.04 - 100/100 = 1.54.
    expect(computeRealizedPnlSol(base)).toBeCloseTo(1.54, 12);
    // Legacy fallback converts all prior fees/rewards at exit: 150/50 - 1 = 2.0.
    expect(
      computeRealizedPnlSol({ ...base, priorFeesSol: null, priorRewardsSol: null }),
    ).toBeCloseTo(2.0, 12);
  });

  it("substitutes exact legs component-by-component and falls back per missing leg", () => {
    // Only the fee leg exact: (150 - 20)/50 + 0.1 - 1 = 1.7.
    expect(computeRealizedPnlSol({ ...base, priorRewardsSol: null })).toBeCloseTo(1.7, 12);
    // Only the reward leg exact: (150 - 10)/50 + 0.04 - 1 = 1.84.
    expect(computeRealizedPnlSol({ ...base, priorFeesSol: null })).toBeCloseTo(1.84, 12);
  });

  it("stays NULL when unpriced or a required SOL price is unavailable", () => {
    expect(computeRealizedPnlSol({ ...base, proceedsUsd: null })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, entrySolPriceUsd: null })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, exitSolPriceUsd: null })).toBeNull();
    expect(computeRealizedPnlSol({ ...base, exitSolPriceUsd: 0 })).toBeNull();
  });
});

describe("schema v52 per-flow SOL persistence (#595)", () => {
  it("adds nullable per-flow SOL columns and leaves migrated legacy rows NULL", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-v52-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (51, 'systemone_observed_labels', 1);
        CREATE TABLE positions (position_id TEXT PRIMARY KEY, pool_address TEXT NOT NULL);
        INSERT INTO positions VALUES ('legacy-pos', 'PoolLegacy');
        CREATE TABLE position_events (id TEXT PRIMARY KEY, pool_address TEXT NOT NULL);
        CREATE TABLE fee_claims (id TEXT PRIMARY KEY, pool_address TEXT NOT NULL);
      `);
      old.close();
      const db = createDatabase(dbPath);
      try {
        // SAFETY: PRAGMA table_info rows always carry a string `name` column.
        const positionCols = (
          db.query("PRAGMA table_info(positions)").all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(positionCols).toEqual(
          expect.arrayContaining(["cumulative_fees_claimed_sol", "cumulative_rewards_claimed_sol"]),
        );
        // SAFETY: PRAGMA table_info rows always carry a string `name` column.
        const eventCols = (
          db.query("PRAGMA table_info(position_events)").all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(eventCols).toEqual(
          expect.arrayContaining(["value_sol", "fees_sol", "sol_price_usd"]),
        );
        // SAFETY: PRAGMA table_info rows always carry a string `name` column.
        const claimCols = (
          db.query("PRAGMA table_info(fee_claims)").all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(claimCols).toEqual(
          expect.arrayContaining(["net_fees_usd", "sol_price_usd", "net_fees_sol"]),
        );
        expect(
          db
            .query(
              "SELECT cumulative_fees_claimed_sol, cumulative_rewards_claimed_sol FROM positions WHERE position_id = 'legacy-pos'",
            )
            .get(),
        ).toEqual({
          cumulative_fees_claimed_sol: null,
          cumulative_rewards_claimed_sol: null,
        });
        expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
          version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
        });
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips position cumulatives, event SOL columns, and fee_claims SOL columns", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        seededClaimPosition({
          cumulativeFeesClaimedUsd: 20,
          cumulativeRewardsClaimedUsd: 10,
          cumulativeFeesClaimedSol: 0.1,
          cumulativeRewardsClaimedSol: 0.04,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "legacy-sol-row",
          positionPubKey: null,
          cumulativeFeesClaimedUsd: 20,
          cumulativeRewardsClaimedUsd: 10,
        }),
      );
      yield* db.savePositionEvent({
        id: "evt-sol",
        poolAddress: POOL,
        positionPubKey: POS_ID,
        positionId: POS_ID,
        event: "CLAIM",
        valueUsd: 10,
        feesUsd: 20,
        valueSol: 0.04,
        feesSol: 0.1,
        solPriceUsd: 200,
        price: 150,
        metadata: { kind: "test" },
        createdAt: 1000,
      });
      return {
        exact: yield* db.getPosition(POS_ID),
        legacy: yield* db.getPosition("legacy-sol-row"),
        events: yield* db.getPositionEventsByPosition(POS_ID),
      };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly exact: PositionRecord | null;
            readonly legacy: PositionRecord | null;
            readonly events: ReadonlyArray<EventRow>;
          },
          Error,
          never
        >
      >(effect.pipe(Effect.provide(layer))),
    );
    expect(outcome.exact?.cumulativeFeesClaimedSol).toBeCloseTo(0.1, 12);
    expect(outcome.exact?.cumulativeRewardsClaimedSol).toBeCloseTo(0.04, 12);
    // Legacy row columns stay NULL (unknown), never zero-filled.
    expect(outcome.legacy?.cumulativeFeesClaimedSol).toBeNull();
    expect(outcome.legacy?.cumulativeRewardsClaimedSol).toBeNull();
    expect(outcome.events[0]?.valueSol).toBeCloseTo(0.04, 12);
    expect(outcome.events[0]?.feesSol).toBeCloseTo(0.1, 12);
    expect(outcome.events[0]?.solPriceUsd).toBe(200);
  });
});

describe("live claim paths record event-time SOL (#595)", () => {
  // oxlint-disable-next-line complexity -- multi-step integration assertions over persisted rows/events/fee_claims.
  it("periodic fee + reward claims use the dynamic cycle SOL price and persist fee_claims SOL columns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-claim-sol-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      const outcome = await runClaimLoop(
        claimLoopAdapter({ solPrice: 200, claimFeesUsd: 20, rewardUsd: 100 }),
        dbPath,
      );
      expect(outcome.position?.cumulativeFeesClaimedUsd).toBeCloseTo(20, 8);
      // $20 at SOL $200 = 0.1 SOL; $100 reward at SOL $200 = 0.5 SOL.
      expect(outcome.position?.cumulativeFeesClaimedSol).toBeCloseTo(0.1, 10);
      expect(outcome.position?.cumulativeRewardsClaimedSol).toBeCloseTo(0.5, 10);

      const reward = outcome.events.find(
        (e) => e.event === "CLAIM" && e.metadata?.includes("lm_reward"),
      );
      expect(reward).toBeDefined();
      expect(reward?.valueSol).toBeCloseTo(0.5, 10);
      expect(reward?.feesSol).toBeNull();
      expect(reward?.solPriceUsd).toBe(200);
      const rewardMeta = JSON.parse(reward?.metadata ?? "{}");
      expect(rewardMeta.solPriceUsd).toBe(200);
      expect(rewardMeta.totalSol).toBeCloseTo(0.5, 10);

      const fee = outcome.events.find(
        (e) => e.event === "CLAIM" && e.feesUsd !== null && !e.metadata?.includes("lm_reward"),
      );
      expect(fee).toBeDefined();
      expect(fee?.feesUsd).toBeCloseTo(20, 8);
      expect(fee?.feesSol).toBeCloseTo(0.1, 10);
      expect(fee?.solPriceUsd).toBe(200);
      const feeMeta = JSON.parse(fee?.metadata ?? "{}");
      expect(feeMeta.solPriceUsd).toBe(200);
      expect(feeMeta.netFeesSol).toBeCloseTo(0.1, 10);

      // Per-flow fee_claims row carries the same event-time SOL valuation.
      const raw = new Database(dbPath);
      try {
        // SAFETY: fixed SELECT projects these nullable REAL columns.
        const rows = raw
          .query("SELECT net_fees_usd, sol_price_usd, net_fees_sol FROM fee_claims")
          .all() as Array<{
          net_fees_usd: number | null;
          sol_price_usd: number | null;
          net_fees_sol: number | null;
        }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.net_fees_usd).toBeCloseTo(20, 8);
        expect(rows[0]?.sol_price_usd).toBe(200);
        expect(rows[0]?.net_fees_sol).toBeCloseTo(0.1, 10);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("claims with unavailable dynamic SOL stay NULL — never the config 150 fallback", async () => {
    const outcome = await runClaimLoop(
      claimLoopAdapter({ solPrice: null, claimFeesUsd: 20, rewardUsd: 100 }),
    );
    expect(outcome.position?.cumulativeFeesClaimedUsd).toBeCloseTo(20, 8);
    expect(outcome.position?.cumulativeRewardsClaimedUsd).toBeCloseTo(100, 8);
    // Config SOL is 150: a static fallback would yield 0.1333 / 0.6667.
    expect(outcome.position?.cumulativeFeesClaimedSol).toBeNull();
    expect(outcome.position?.cumulativeRewardsClaimedSol).toBeNull();
    const claimEvents = outcome.events.filter((e) => e.event === "CLAIM");
    expect(claimEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of claimEvents) {
      expect(event.valueSol ?? null).toBeNull();
      expect(event.feesSol ?? null).toBeNull();
      expect(event.solPriceUsd ?? null).toBeNull();
    }
  }, 30_000);
});

describe("live exit paths record event-time SOL (#595)", () => {
  const noopStrategy: StrategyApi = {
    computeMetrics: () => {
      throw new Error("strategy metrics not used on exit-only paths");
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
  const revenueConfigSvc: RevenueConfigApi = {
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
  const entryPrep: EntryPrepApi = { prepareEntryTokens: () => Effect.succeed(undefined) };
  type ExitResult = Effect.Success<ReturnType<AdapterApi["exitPosition"]>>;
  function exitResult(overrides: Partial<ExitResult> = {}): ExitResult {
    return {
      txSignature: "tx-exit",
      txSignatures: ["tx-exit"],
      withdrawnXAtomic: "0",
      withdrawnYAtomic: "0",
      withdrawnUsd: null,
      pendingFeeXAtomic: "0",
      pendingFeeYAtomic: "0",
      pendingFeeUsd: 0,
      sweptRewards: [],
      ...overrides,
    };
  }
  function exitAdapter(exit: ExitResult): AdapterApi {
    return makeAdapter(
      { [POOL]: livePool() },
      {
        hasWallet: () => true,
        getWalletAddress: () => WALLET,
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getWalletBalanceUsd: () => Effect.succeed(10_000),
        exitPosition: () => Effect.succeed(exit),
        claimFees: () =>
          Effect.succeed({
            txSignature: "tx-pre-claim",
            feeX: 25_000_000,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 25_000_000,
            netFeeY: 0,
            netFeesUsd: 25,
          }),
        rebalancePosition: () =>
          Effect.succeed({ positionPubKey: POS_ID, txSignatures: ["tx-rebalance"] }),
        getClaimableRewardsUsd: () => Effect.succeed(1000),
      },
    );
  }
  function exitDeps(
    db: DbApi,
    tracked: Map<string, PositionRecord>,
    adapter: AdapterApi,
    cycleSolPriceUsd?: number,
  ) {
    return {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      adapter,
      strategy: noopStrategy,
      db,
      revenueConfigSvc,
      trackedPositions: tracked,
      entryPrep,
      harvestGate: TEST_ZERO_HARVEST_GATE,
      solPriceUsd: CONFIG_SOL,
      ...(cycleSolPriceUsd !== undefined ? { cycleSolPriceUsd } : undefined),
      entryStrategySpec: "spot" as const,
    };
  }

  it("pre-rebalance inline claim records the dynamic event-time SOL price", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const pos = seededClaimPosition({ lastFeeClaimAt: 0 });
      const tracked = new Map<string, PositionRecord>([[POS_ID, pos]]);
      yield* db.savePosition(pos);
      const result = yield* executeLive(
        exitDeps(db, tracked, exitAdapter(exitResult()), 200),
        {
          action: "REBALANCE",
          poolAddress: POOL,
          confidence: 0.8,
          reasoning: "re-range",
          rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5030, slippageBps: 50 },
        },
        livePool(),
      );
      expect(result.executed).toBe(true);
      return {
        position: yield* db.getPosition(POS_ID),
        events: yield* db.getPositionEventsByPosition(POS_ID),
      };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly position: PositionRecord | null;
            readonly events: ReadonlyArray<EventRow>;
          },
          Error,
          never
        >
      >(effect.pipe(Effect.provide(layer))),
    );
    expect(outcome.position?.cumulativeFeesClaimedUsd).toBeCloseTo(25, 8);
    expect(outcome.position?.cumulativeFeesClaimedSol).toBeCloseTo(0.125, 10);
    const claim = outcome.events.find(
      (e) => e.event === "CLAIM" && e.feesUsd !== null && e.metadata?.includes("tx-pre-claim"),
    );
    expect(claim).toBeDefined();
    expect(claim?.feesSol).toBeCloseTo(0.125, 10);
    expect(claim?.solPriceUsd).toBe(200);
  });

  it("exact per-flow SOL legs drive realized_pnl_sol and pass the cycle PnL audit", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const pos = seededClaimPosition({
        cumulativeFeesClaimedUsd: 20, // $20 at SOL $200 -> 0.1 SOL
        cumulativeRewardsClaimedUsd: 10, // $10 at SOL $250 -> 0.04 SOL
        cumulativeFeesClaimedSol: 0.1,
        cumulativeRewardsClaimedSol: 0.04,
      });
      const tracked = new Map<string, PositionRecord>([[POS_ID, pos]]);
      yield* db.savePosition(pos);
      const exit = exitResult({
        withdrawnUsd: 120,
        grossWithdrawnUsd: 122,
        entryOverheadUsd: 2,
        withdrawnXAtomic: "1000000000",
        withdrawnYAtomic: "12000000",
        tokenXMint: SOL_MINT,
        tokenYMint: USDC_MINT,
      });
      const result = yield* executeLive(
        exitDeps(db, tracked, exitAdapter(exit), 50),
        { action: "EXIT", poolAddress: POOL, confidence: 1, reasoning: "close" },
        livePool(),
      );
      expect(result.executed).toBe(true);
      // Cycle PnL audit must accept the exact-component SOL twin.
      const audit = db.auditRecentCloses ? yield* db.auditRecentCloses(0) : null;
      expect(audit?.findings.find((f) => f.positionId === POS_ID)?.status).toBe("ok");
      return yield* db.getPosition(POS_ID);
    });
    const closed = await Effect.runPromise(
      asOwner<Effect.Effect<PositionRecord | null, Error, never>>(
        effect.pipe(Effect.provide(layer)),
      ),
    );
    expect(closed?.realizedPnlUsd).toBeCloseTo(50, 8);
    // Exact: (120)/50 + 0.1 + 0.04 - 100/100 = 1.54.
    // Legacy fallback would book (120+20+10)/50 - 1 = 2.0.
    expect(closed?.realizedPnlSol).toBeCloseTo(1.54, 10);
    expect(closed?.realizedPnlSol).not.toBeCloseTo(2.0, 6);
  });

  // oxlint-disable-next-line complexity -- paper exit wiring + exact SOL expectation assertions.
  it("paper exits use exact per-flow SOL when dynamic cycle price was tracked", async () => {
    const layer = DbLive(":memory:");
    const paperPos = seededClaimPosition({
      positionId: "paper-sol-595",
      positionPubKey: null,
      cumulativeFeesClaimedUsd: 20,
      cumulativeRewardsClaimedUsd: 10,
      cumulativeFeesClaimedSol: 0.1,
      cumulativeRewardsClaimedSol: 0.04,
      currentValueUsd: 120,
      valuationAnchorPriceUsd: 150,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 100,
      valuationAnchorQuotePriceUsd: 1,
    });
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const tracked = new Map<string, PositionRecord>([[paperPos.positionId, paperPos]]);
      yield* db.savePosition(paperPos);
      const result = yield* executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,

          db,
          trackedPositions: tracked,
          strategy: noopStrategy,
          entryStrategySpec: "spot",
          solPriceUsd: CONFIG_SOL,
          cycleSolPriceUsd: 300,
          poolStateFresh: true,
        },
        { action: "EXIT", poolAddress: POOL, confidence: 1, reasoning: "close" },
        livePool(),
      );
      expect(result.executed).toBe(true);
      return {
        position: yield* db.getPosition(paperPos.positionId),
        events: yield* db.getPositionEventsByPosition(paperPos.positionId),
      };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly position: PositionRecord | null;
            readonly events: ReadonlyArray<EventRow>;
          },
          Error,
          never
        >
      >(effect.pipe(Effect.provide(layer))),
    );
    const closed = outcome.position;
    const expected = computeRealizedPnlSol({
      proceedsUsd: (closed?.realizedPnlUsd ?? Number.NaN) + 100,
      basisUsd: 100,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 300,
      priorFeesUsd: 20,
      priorRewardsUsd: 10,
      priorFeesSol: 0.1,
      priorRewardsSol: 0.04,
    });
    expect(closed?.realizedPnlSol).toBeCloseTo(expected ?? Number.NaN, 10);
    const exitEvent = outcome.events.find((e) => e.event === "EXIT");
    expect(exitEvent?.valueSol).toBeCloseTo(120 / 300, 10);
    expect(exitEvent?.feesSol).toBeCloseTo(0.1, 10);
    expect(exitEvent?.solPriceUsd).toBe(300);
  });

  // oxlint-disable-next-line complexity -- settlement actualization + exact SOL audit integration.
  it("attributed settlement actualization derives exact per-flow SOL and passes the PnL audit", async () => {
    let nativeLamports = 2_000_000_000n;
    const settlementPool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "MEME",
      tokenX: SOL_MINT,
      tokenY: MEME_MINT,
      currentPrice: 100,
    };
    const adapter = makeAdapter(
      { [POOL]: livePool() },
      {
        hasWallet: () => true,
        getWalletAddress: () => WALLET,
        getNativeSolBalance: () => Effect.sync(() => nativeLamports),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 125, [MEME_MINT]: 0.2, [USDC_MINT]: 1 }),
        getTokenBalance: () => Effect.succeed(1_000_000_000n),
        getTokenDecimals: () => Effect.succeed(6),
        exitPosition: () =>
          Effect.succeed(
            exitResult({
              withdrawnXAtomic: "480000000",
              withdrawnYAtomic: "100000000",
              tokenXMint: SOL_MINT,
              tokenYMint: MEME_MINT,
              withdrawnUsd: 77,
              grossWithdrawnUsd: 80,
              entryOverheadUsd: 2,
              pendingFeeUsd: 0,
            }),
          ),
        quoteSwap: (request) =>
          Effect.succeed({
            request,
            outAmountAtomic: 152_000_000n,
            minimumOutAmountAtomic: 150_000_000n,
            priceImpactBps: 50,
            quotedAt: 1,
            route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
            rawQuote: {},
          }),
        prepareSwap: (quote) =>
          Effect.succeed({
            quote,
            transactionBase64: "prepared",
            transactionFormat: "versioned" as const,
            preparedAt: 1,
          }),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
        submitSwap: (_prepared, onBroadcast) =>
          Effect.gen(function* () {
            if (onBroadcast) yield* onBroadcast("settlement-tx");
            nativeLamports += 152_000_000n;
            return "settlement-tx";
          }),
      },
    );
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const pos = seededClaimPosition({
        tokenYMint: MEME_MINT,
        cumulativeFeesClaimedUsd: 20,
        cumulativeRewardsClaimedUsd: 10,
        cumulativeFeesClaimedSol: 0.1,
        cumulativeRewardsClaimedSol: 0.04,
      });
      const tracked = new Map<string, PositionRecord>([[POS_ID, pos]]);
      yield* db.savePosition(pos);
      const exit = yield* executeLive(
        {
          ...exitDeps(db, tracked, adapter, 125),
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          harvestGate: { ...TEST_HARVEST_GATE, harvestTxCostUsdEst: 0 },
          autonomous: {
            mode: "live" as const,
            walletAddress: WALLET,
            agentInstanceId: "agent-595",
            settlementMaxPendingMs: 600_000,
            settlementDustUsd: 0.1,
          },
        },
        { action: "EXIT", poolAddress: POOL, confidence: 1, reasoning: "close" },
        settlementPool,
      );
      expect(exit.executed).toBe(true);
      const jobs = yield* db.listSettlementJobs(WALLET, "agent-595");
      expect(jobs).toHaveLength(1);
      yield* processSettlementJobs({
        adapter,
        db,
        jobs,
        mode: "live",
        now: Date.now() + 5_000,
        maxSwapSlippageBps: 50,
        liveCloseTxCostUsd: 0.25,
        solPriceUsd: 125,
      });
      const closed = yield* db.getPosition(POS_ID);
      const audit = db.auditRecentCloses ? yield* db.auditRecentCloses(0) : null;
      expect(audit?.findings.find((f) => f.positionId === POS_ID)?.status).toBe("ok");
      return closed;
    });
    const closed = await Effect.runPromise(
      asOwner<Effect.Effect<PositionRecord | null, Error, never>>(
        effect.pipe(Effect.provide(layer)),
      ),
    );
    expect(closed?.realizedPnlUsd).not.toBeNull();
    const expectedExact = computeRealizedPnlSol({
      proceedsUsd: (closed?.realizedPnlUsd ?? Number.NaN) + 100,
      basisUsd: 100,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 125,
      priorFeesUsd: 20,
      priorRewardsUsd: 10,
      priorFeesSol: 0.1,
      priorRewardsSol: 0.04,
    });
    const legacyFallback = computeRealizedPnlSol({
      proceedsUsd: (closed?.realizedPnlUsd ?? Number.NaN) + 100,
      basisUsd: 100,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 125,
    });
    expect(closed?.realizedPnlSol).toBeCloseTo(expectedExact ?? Number.NaN, 10);
    expect(closed?.realizedPnlSol).not.toBeCloseTo(legacyFallback ?? Number.NaN, 6);
  });

  // oxlint-disable-next-line complexity -- multi-step integration assertions over persisted rows/events/fee_claims.
  it("exit sweep fees/rewards record exit-time SOL on cumulatives, events, and fee_claims", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-exit-sol-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      const layer = DbLive(dbPath);
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        const pos = seededClaimPosition();
        const tracked = new Map<string, PositionRecord>([[POS_ID, pos]]);
        yield* db.savePosition(pos);
        const exit = exitResult({
          withdrawnUsd: 112,
          grossWithdrawnUsd: 114,
          entryOverheadUsd: 2,
          withdrawnXAtomic: "1000000000",
          withdrawnYAtomic: "12000000",
          tokenXMint: SOL_MINT,
          tokenYMint: USDC_MINT,
          pendingFeeUsd: 4,
          pendingFeeYAtomic: "4000000",
          sweptRewards: [{ mint: "RewardMint595", amountAtomic: 1, amountUsd: 8 }],
        });
        const result = yield* executeLive(
          exitDeps(db, tracked, exitAdapter(exit), 80),
          { action: "EXIT", poolAddress: POOL, confidence: 1, reasoning: "close" },
          livePool(),
        );
        expect(result.executed).toBe(true);
        return {
          position: yield* db.getPosition(POS_ID),
          events: yield* db.getPositionEventsByPosition(POS_ID),
        };
      });
      const outcome = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              readonly position: PositionRecord | null;
              readonly events: ReadonlyArray<EventRow>;
            },
            Error,
            never
          >
        >(effect.pipe(Effect.provide(layer))),
      );
      // $4 fees at SOL $80 = 0.05 SOL; $8 rewards at SOL $80 = 0.1 SOL.
      expect(outcome.position?.cumulativeFeesClaimedUsd).toBeCloseTo(4, 8);
      expect(outcome.position?.cumulativeRewardsClaimedUsd).toBeCloseTo(8, 8);
      expect(outcome.position?.cumulativeFeesClaimedSol).toBeCloseTo(0.05, 10);
      expect(outcome.position?.cumulativeRewardsClaimedSol).toBeCloseTo(0.1, 10);
      const sweepFee = outcome.events.find(
        (e) =>
          e.event === "CLAIM" &&
          e.metadata?.includes("exit_sweep") &&
          !e.metadata?.includes("exit_sweep_reward"),
      );
      expect(sweepFee?.feesUsd).toBeCloseTo(4, 8);
      expect(sweepFee?.feesSol).toBeCloseTo(0.05, 10);
      expect(sweepFee?.solPriceUsd).toBe(80);
      const sweepReward = outcome.events.find(
        (e) => e.event === "CLAIM" && e.metadata?.includes("exit_sweep_reward"),
      );
      expect(sweepReward?.valueUsd).toBeCloseTo(8, 8);
      expect(sweepReward?.valueSol).toBeCloseTo(0.1, 10);
      expect(sweepReward?.solPriceUsd).toBe(80);
      const exitEvent = outcome.events.find((e) => e.event === "EXIT");
      expect(exitEvent?.valueUsd).toBeCloseTo(112, 8);
      expect(exitEvent?.valueSol).toBeCloseTo(112 / 80, 10);
      expect(exitEvent?.feesSol).toBeCloseTo(0.05, 10);
      expect(exitEvent?.solPriceUsd).toBe(80);
      const raw = new Database(dbPath);
      try {
        // SAFETY: fixed SELECT projects these nullable REAL columns.
        const rows = raw
          .query(
            "SELECT net_fees_usd, sol_price_usd, net_fees_sol, tx_signature FROM fee_claims WHERE tx_signature LIKE 'exit-sweep:%'",
          )
          .all() as Array<{
          net_fees_usd: number | null;
          sol_price_usd: number | null;
          net_fees_sol: number | null;
        }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.net_fees_usd).toBeCloseTo(4, 8);
        expect(rows[0]?.sol_price_usd).toBe(80);
        expect(rows[0]?.net_fees_sol).toBeCloseTo(0.05, 10);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lp-score exact SOL metrics and report CLI (#595)", () => {
  const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
  it("uses exact SOL fee/reward legs for new rows and explicit entry-price fallback for legacy rows", () => {
    const positions = [
      makePosition({
        positionId: "exact",
        poolAddress: "PoolA",
        positionPubKey: "exact",
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: 20,
        cumulativeRewardsClaimedUsd: 10,
        cumulativeFeesClaimedSol: 0.1,
        cumulativeRewardsClaimedSol: 0.04,
        realizedPnlUsd: 50,
        realizedPnlSol: 1.54,
        entrySolPriceUsd: 100,
        entryOverheadUsd: 2,
        closedAt: NOW - 3_600_000,
      }),
      makePosition({
        positionId: "legacy",
        poolAddress: "PoolB",
        positionPubKey: "legacy",
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: 20,
        cumulativeRewardsClaimedUsd: 10,
        cumulativeFeesClaimedSol: null,
        cumulativeRewardsClaimedSol: null,
        realizedPnlUsd: 30,
        realizedPnlSol: 0.3,
        entrySolPriceUsd: 100,
        entryOverheadUsd: 2,
        closedAt: NOW - 3_600_000,
      }),
    ];
    const block = buildReportLpScore(positions, NOW);
    const sol = block.sol.metrics;
    // exact feeds: 0.1 + legacy fallback 20/100 = 0.3; rewards: 0.04 + 10/100 = 0.14.
    expect(sol.fees).toBeCloseTo(0.3, 10);
    expect(sol.rewards).toBeCloseTo(0.14, 10);
    // liquidity = netPnl 1.84 - fees 0.3 - rewards 0.14 = 1.4.
    expect(sol.netPnl).toBeCloseTo(1.84, 10);
    expect(sol.liquidityPnl).toBeCloseTo(1.4, 10);
    expect(block.note).toContain("event-time per-flow SOL");
  });

  it("uses the sanitized clock for the month-to-date score windows", () => {
    const block = buildReportLpScore([], Number.NaN);
    expect(block.sol.toMs).toBe(block.period.toMs);
    expect(block.usd.toMs).toBe(block.period.toMs);
    expect(Number.isFinite(block.sol.toMs ?? Number.NaN)).toBe(true);
  });

  // oxlint-disable-next-line complexity -- subprocess CLI setup + exact SOL metric assertions.
  it("prism report --json lpScore.sol fee metrics are exact for a new exact row", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-per-flow-sol-cli-"));
    const dbPath = path.join(home, "prism.db");
    const now = Date.now();
    try {
      const layer = DbLive(dbPath);
      const seed = Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "cli-exact",
            positionPubKey: "cli-exact",
            poolAddress: "PoolCliExact",
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            entrySolPriceUsd: 100,
            timestamp: now - 3_600_000,
            closedAt: now - 1_000,
            realizedPnlUsd: 50,
            realizedPnlSol: 1.54,
            cumulativeFeesClaimedUsd: 20,
            cumulativeRewardsClaimedUsd: 10,
            cumulativeFeesClaimedSol: 0.1,
            cumulativeRewardsClaimedSol: 0.04,
            entryOverheadUsd: 2,
          }),
        );
      });
      await Effect.runPromise(
        asOwner<Effect.Effect<void, Error, never>>(seed.pipe(Effect.provide(layer))),
      );
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries({
        ...process.env,
        NO_COLOR: "1",
        HOME: home,
        PRISM_INSTALL_DIR: path.join(home, "install"),
        PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
        PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
        SQLITE_DB_PATH: dbPath,
      })) {
        if (value !== undefined) env[key] = value;
      }
      const proc = Bun.spawn([process.execPath, CLI, "report", "--json"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(exitCode).toBe(0);
      // SAFETY: our own CLI's --json lpScore contract is asserted field by field.
      const parsed = JSON.parse(stdout.trim()) as {
        lpScore?: {
          sol?: {
            metrics?: {
              fees?: number | null;
              rewards?: number | null;
              netPnl?: number | null;
              liquidityPnl?: number | null;
            };
          };
        };
      };
      expect(parsed.lpScore?.sol?.metrics?.fees).toBeCloseTo(0.1, 8);
      expect(parsed.lpScore?.sol?.metrics?.rewards).toBeCloseTo(0.04, 8);
      expect(parsed.lpScore?.sol?.metrics?.netPnl).toBeCloseTo(1.54, 8);
      expect(parsed.lpScore?.sol?.metrics?.liquidityPnl).toBeCloseTo(1.4, 8);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
