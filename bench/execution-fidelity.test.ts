/**
 * W3-FIDELITY: paper & backtest vs real-money fidelity calibration.
 *
 * Covers the pure execution-reality contract (decomposition identity),
 * B1 equity conservation on repeated −10% rebalances, P2 conservative fee
 * basis + zero tick-0 accrual, paper rent-lock debit/exact refund + exit
 * shortfall, walk-forward no-lookahead + monotone stress grid, and the
 * `prism audit-replay --json` live-cohort calibration CLI.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildStressGrid,
  blockBootstrapNetPnlCi,
  blockBootstrapProfitFactorCi,
  computeFidelityCalibration,
  summarizeTradeOutcomes,
  walkForwardSplit,
} from "../engine/fidelity-calibration.js";
import {
  decomposePnl,
  isPaperParityProfile,
  modelEntryOverhead,
  modelExitSettlementShortfall,
  modelFeeConversionCost,
  pnlDecompositionInvariantHolds,
  type PnlDecomposition,
} from "../engine/execution-reality.js";
import {
  computePaperFeeAccrualDetailed,
  computePaperFeeAccrualUsd,
  executePaper,
} from "../engine/program.js";
import {
  resolvePaperAccrualShare,
  measuredActiveShare,
  paperFarmRewardsAccrualUsd,
} from "../engine/fee-capture.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type StrategyApi } from "../engine/services.js";
import {
  createSeededRandom,
  generateMockHistory,
  rebaseAfterEconomicRebalance,
  runBacktestFromTicks,
  runStressGrid,
  runWalkForwardBacktest,
  snapshotsToTicks,
  type BacktestConfig,
} from "../ops/backtest.js";
import { createDatabase } from "../engine/db.js";
import { makeBinArray, makePosition } from "./helpers.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import type { PoolSnapshot } from "../engine/types.js";
import type { PositionRecord } from "../engine/db-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");

const BASE_CONFIG: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 2,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  minPoolTvlUsd: 25_000,
};

function makeSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    poolAddress: "FidelityPool1111111111111111111111111111111111",
    timestamp: 1_800_000_000_000,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(5000),
    statsSource: "datapi",
    ...overrides,
  };
}

interface SpawnCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function spawnCli(
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {},
): SpawnCliResult {
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-fidelity-cli-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    // Keep the human renderer deterministic on machines with a Blood binary on PATH.
    PRISM_BLOOD_BIN: path.join(isolatedHome, "missing-prism-blood-kernels"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    ...extraEnv,
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  const decode = (b: Uint8Array): string => new TextDecoder().decode(b);
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

describe("execution-reality model", () => {
  it("entry overhead separates non-refundable costs from the refundable rent lock", async () => {
    const e = modelEntryOverhead({
      positionSizeUsd: 1000,
      swapCostPct: 0.005,
      txCostUsd: 0.001,
      priorityFeeUsd: 0.002,
      rentLockLamports: 45_000_000,
      solPriceUsd: 120,
    });
    expect(e.swapCostUsd).toBeCloseTo(5, 12);
    expect(e.txGasUsd).toBeCloseTo(0.001, 12);
    expect(e.priorityFeeUsd).toBeCloseTo(0.002, 12);
    expect(e.nonRefundableUsd).toBeCloseTo(5.003, 12);
    expect(e.rentLockUsd).toBeCloseTo(5.4, 12);
    expect(e.totalCashOutUsd).toBeCloseTo(10.403, 12);
    expect(e.solPriceSource).toBe("provided");
  });

  it("entry overhead tags the static paper SOL price when none is provided", async () => {
    const e = modelEntryOverhead({ positionSizeUsd: 1000, solPriceUsd: undefined });
    expect(e.solPriceSource).toBe("static-default");
    expect(e.rentLockUsd).toBeCloseTo((45_000_000 / 1_000_000_000) * 150, 12);
    expect(modelEntryOverhead({ positionSizeUsd: 1000, solPriceUsd: 0 }).solPriceSource).toBe(
      "static-default",
    );
  });

  it("exit shortfall skips major-only exits, prices non-major depth/binStep, and chunks dyadically", async () => {
    const major = modelExitSettlementShortfall({
      positionValueUsd: 1000,
      nonMajorLegValueUsd: 0,
      poolTvlUsd: 100_000,
      binStep: 20,
      baseShortfallBps: 50,
      swapCostPct: 0.005,
    });
    expect(major.totalSlippageAndShortfallUsd).toBe(0);

    const small = modelExitSettlementShortfall({
      positionValueUsd: 1000,
      nonMajorLegValueUsd: 500,
      poolTvlUsd: 100_000,
      binStep: 20,
      baseShortfallBps: 50,
      swapCostPct: 0.005,
      maxImpactPct: 5,
    });
    // 50 + (500/100k)*1e4*0.5=25 + 20*0.25=5 → 80 bps.
    expect(small.shortfallBps).toBeCloseTo(80, 9);
    expect(small.chunks).toBe(1);
    expect(small.slippageUsd).toBeCloseTo(2.5, 12);
    expect(small.totalSlippageAndShortfallUsd).toBeCloseTo(4 + 2.5, 12);

    const huge = modelExitSettlementShortfall({
      positionValueUsd: 1000,
      nonMajorLegValueUsd: 1000,
      poolTvlUsd: 500,
      binStep: 200,
      baseShortfallBps: 50,
      swapCostPct: 0.005,
      maxImpactPct: 5,
    });
    // Full-size bps > 500 cap → dyadic probe (½/¼/⅛) reduces per-chunk size.
    expect(huge.chunkingApplied).toBe(true);
    expect([2, 4, 8]).toContain(huge.chunks);
    expect(huge.extraSettlementTxCount).toBe(huge.chunks - 1);
  });

  it("fee conversion is zero when compounded or major-only, non-zero only when swapping non-major fees", async () => {
    expect(
      modelFeeConversionCost({
        grossFeesUsd: 100,
        conversionCostPct: 0.05,
        feeDestination: "compound",
      }),
    ).toMatchObject({ conversionCostUsd: 0, applied: false, reason: "auto-compounded" });
    expect(
      modelFeeConversionCost({
        grossFeesUsd: 100,
        conversionCostPct: 0.05,
        feeDestination: "accumulate-sol",
        harvestedFeesMajorOnly: true,
      }),
    ).toMatchObject({ conversionCostUsd: 0, applied: false, reason: "major-only" });
    const swapped = modelFeeConversionCost({
      grossFeesUsd: 100,
      conversionCostPct: 0.05,
      feeDestination: "accumulate-sol",
      harvestedFeesMajorOnly: false,
    });
    expect(swapped.conversionCostUsd).toBeCloseTo(5, 12);
    expect(swapped.applied).toBe(true);
  });

  it("4-part PnL decomposition invariant holds across random finite inputs (fast-check)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }).map((n) => n / 100),
        fc.integer({ min: -10_000_000, max: 10_000_000 }).map((n) => n / 100),
        fc.integer({ min: 0, max: 10_000_000 }).map((n) => n / 100),
        fc.integer({ min: 0, max: 10_000_000 }).map((n) => n / 100),
        (grossFeesUsd, ilAndLvrUsd, slippageAndShortfallUsd, gasAndRentUsd) => {
          const d = decomposePnl({
            grossFeesUsd,
            ilAndLvrUsd,
            slippageAndShortfallUsd,
            gasAndRentUsd,
          });
          expect(pnlDecompositionInvariantHolds(d, 1e-9)).toBe(true);
          expect(d.netPnlUsd).toBeCloseTo(
            grossFeesUsd + ilAndLvrUsd - slippageAndShortfallUsd - gasAndRentUsd,
            8,
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("isPaperParityProfile flags realistic profiles vs idealized sandbox", async () => {
    const parity = isPaperParityProfile({
      paperTrading: true,
      runnerSwapCostPct: 0.005,
      paperExitShortfallBps: 50,
      paperRentLockLamports: 45_000_000,
      solPriceUsd: 150,
      paperUseLiveSolPrice: true,
      harvestTxCostUsdEst: 0.001,
      feeCaptureHarvestCostUsd: 0.01,
    });
    expect(parity.isParity).toBe(true);
    expect(parity.mode).toBe("live-parity");
    expect(parity.banner).toContain("LIVE-PARITY");

    const sandbox = isPaperParityProfile({
      paperTrading: true,
      runnerSwapCostPct: 0,
      paperExitShortfallBps: 0,
      paperRentLockLamports: 0,
      solPriceUsd: 150,
      harvestTxCostUsdEst: 0,
      feeCaptureHarvestCostUsd: 0,
      feeCaptureConversionCostPct: 0,
    });
    expect(sandbox.isParity).toBe(false);
    expect(sandbox.mode).toBe("idealized-sandbox");
    expect(sandbox.reasons.length).toBeGreaterThan(0);
    expect(sandbox.banner).toContain("IDEALIZED SANDBOX");

    // An unset SOL price must NOT read as "live SOL price configured" via
    // the static fixture default.
    const noPrice = isPaperParityProfile({
      paperTrading: true,
      runnerSwapCostPct: 0.005,
      paperExitShortfallBps: 50,
      paperRentLockLamports: 45_000_000,
      paperUseLiveSolPrice: true,
      harvestTxCostUsdEst: 0.001,
    });
    expect(noPrice.checks.liveSolPriceConfigured).toBe(false);
    expect(noPrice.mode).toBe("idealized-sandbox");
  });
});

describe("B1 applyEconomicRebalance equity conservation", () => {
  it("realizes the full directional loss on every −10% rebalance (never erased/re-based away)", async () => {
    // Pure kernel: two consecutive −10% rebalances must compound the loss.
    let portfolio = 10_000;
    let positionSize = 1_000;
    for (let step = 0; step < 2; step++) {
      const lpValue = positionSize * 0.9;
      const cost = positionSize * 0.0005;
      const rebase = rebaseAfterEconomicRebalance({
        positionSizeUsd: positionSize,
        lpValueUsd: lpValue,
        costUsd: cost,
      });
      expect(rebase.markDeltaUsd).toBeCloseTo(-positionSize * 0.1, 10);
      expect(rebase.equityDeltaUsd).toBeCloseTo(rebase.markDeltaUsd - cost, 10);
      expect(rebase.newPositionSizeUsd).toBeCloseTo(positionSize + rebase.equityDeltaUsd, 10);
      portfolio += rebase.equityDeltaUsd;
      positionSize = rebase.newPositionSizeUsd;
    }
    // Cumulative loss ≈ 19% of the rebased size, not a token 0.1%.
    expect(portfolio).toBeLessThan(10_000 - 180);
    expect(positionSize).toBeLessThan(820);
  });

  it("multi-step −10% drawdown backtest carries the loss into net PnL and ilAndLvrUsd", async () => {
    const steps = [150, 135, 121.5];
    const activeBins = [5000, 4895, 4789];
    const snapshots: PoolSnapshot[] = [];
    steps.forEach((price, i) => {
      snapshots.push(
        makeSnapshot({
          timestamp: 1_800_000_000_000 + i * 600_000,
          currentPrice: price,
          activeBinId: activeBins[i]!,
          fees24hUsd: 300,
          volume24hUsd: 30_000,
          binArray: makeBinArray(activeBins[i]!),
        }),
      );
    });
    const result = await runBacktestFromTicks(snapshotsToTicks(snapshots), {
      ...BASE_CONFIG,
      minHoldTicks: 1,
      driftThreshold: 0.5,
      maxRebalances: 10,
      minNetBenefitUsd: -1_000_000_000,
      expectedProfitHoldingMs: 365 * 86_400_000,
      taExhaustionEnabled: false,
      ilProtectionEnabled: false,
      trailingStopPct: 0.9,
      trailingStopConfirmCycles: 1,
    });
    expect(result.totalRebalances).toBeGreaterThanOrEqual(2);
    expect(result.pnlDecomposition.ilAndLvrUsd).toBeLessThan(-80);
    expect(pnlDecompositionInvariantHolds(result.pnlDecomposition, 1e-6)).toBe(true);
    expect(result.pnlDecomposition.netPnlUsd).toBeCloseTo(result.netPnlUsd, 6);
  });
});

describe("P2 paper accrual fidelity", () => {
  const base = {
    fees24hUsd: 300,
    tvlUsd: 100_000,
    depositedUsd: 1000,
    positionSizeUsd: 1000,
    activeBinId: 5000,
    lowerBinId: 4995,
    upperBinId: 5005,
    rangeHalfWidthBins: 5,
    binStep: 40,
    firstCycle: true,
    elapsedMs: 600_000,
    scanIntervalMs: 600_000,
    valuedBins: [{ binId: 5000, usd: 1000 / 11 }],
  };

  it("measured tier prefers conservative min(raw24h, stableDailyFeesUsd)", async () => {
    const conservative = resolvePaperAccrualShare({ ...base, stableDailyFeesUsd: 120 });
    expect(conservative.source).toBe("measured");
    expect(conservative.share).toBeCloseTo(0.5, 12);
    expect(conservative.baseFeesUsd).toBe(120);

    const rawOnly = resolvePaperAccrualShare({ ...base, stableDailyFeesUsd: null });
    expect(rawOnly.source).toBe("measured");
    expect(rawOnly.baseFeesUsd).toBe(300);
  });

  it("tick 0 / elapsed <= 0 accrues zero (no free first-tick fee credit)", async () => {
    expect(computePaperFeeAccrualUsd({ ...base, firstCycle: true, elapsedMs: 0 })).toBe(0);
    expect(computePaperFeeAccrualUsd({ ...base, firstCycle: false, elapsedMs: 0 })).toBe(0);
    const positive = computePaperFeeAccrualDetailed({
      ...base,
      stableDailyFeesUsd: 120,
    });
    expect(positive.accrualUsd).toBeGreaterThan(0);
    expect(positive.resolution?.baseFeesUsd).toBe(120);
  });

  it("distribution-aware active-bin share: curve concentrates at active, bidask weights edges", async () => {
    const common = {
      positionSizeUsd: 1000,
      lowerBinId: 4980,
      upperBinId: 5020,
      activeBinId: 5000,
      valuedBins: [{ binId: 5000, usd: 1000 }],
    };
    const spot = measuredActiveShare({ ...common, entryDistribution: "spot" });
    const curve = measuredActiveShare({ ...common, entryDistribution: "curve" });
    const bidask = measuredActiveShare({ ...common, entryDistribution: "bidask" });
    expect(spot).not.toBeNull();
    expect(curve).not.toBeNull();
    expect(bidask).not.toBeNull();
    expect(curve!.positionPerBinUsd).toBeGreaterThan(spot!.positionPerBinUsd);
    expect(bidask!.positionPerBinUsd).toBeLessThan(spot!.positionPerBinUsd);
  });

  it("farm rewards accrue separately from swap fees (never folded into fee share/base)", async () => {
    expect(
      paperFarmRewardsAccrualUsd({
        farmAprPct: 20,
        positionValueUsd: 1000,
        inRange: true,
        elapsedMs: 86_400_000,
      }),
    ).toBeCloseTo((1000 * 0.2) / 365, 9);
    expect(
      paperFarmRewardsAccrualUsd({
        farmAprPct: 20,
        positionValueUsd: 1000,
        inRange: false,
        elapsedMs: 86_400_000,
      }),
    ).toBe(0);
    expect(
      paperFarmRewardsAccrualUsd({
        farmAprPct: null,
        positionValueUsd: 1000,
        inRange: true,
        elapsedMs: 86_400_000,
      }),
    ).toBe(0);
  });
});

describe("paper execution fidelity: rent lock + exit shortfall", () => {
  const paperStrategy: StrategyApi = {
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

  it("debits entry overhead + rent lock on enter, refunds the exact rent lock on close, and records exit shortfall + decomposition", async () => {
    const layer = DbLive(":memory:");
    const trackedPositions = new Map<string, PositionRecord>();
    const cashFlows: number[] = [];
    const pool = {
      activeBinId: 5000,
      binStep: 100,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      tokenX: "MemeMint111111111111111111111111111111111111",
      tokenY: SOL_MINT,
      tvlUsd: 100_000,
      currentPrice: 100,
    };
    const entryModel = modelEntryOverhead({
      positionSizeUsd: 1000,
      swapCostPct: 0.01,
      txCostUsd: 0.001,
      priorityFeeUsd: 0.002,
      rentLockLamports: 45_000_000,
      solPriceUsd: 120,
    });

    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const deps = {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,

            db,
            trackedPositions,
            strategy: paperStrategy,
            entryStrategySpec: "spot" as const,
            solPriceUsd: 120,
            runnerSwapCostPct: 0.01,
            harvestTxCostUsdEst: 0.001,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            paperExitShortfallBps: 50,
            paperRentLockLamports: 45_000_000,
            paperPriorityFeeUsd: 0.002,
            settlementMaxImpactPct: 5,
            feeDestination: "accumulate-sol",
            stablecoinMints: new Set([USDC_MINT]),
            debitPaperCash: (sizeUsd: number): void => {
              cashFlows.push(-sizeUsd);
            },
            creditPaperCash: (netCreditUsd: number): void => {
              cashFlows.push(netCreditUsd);
            },
          };
          yield* executePaper(
            deps,
            {
              action: "ENTER",
              poolAddress: "fidelity-pool",
              confidence: 0.8,
              reasoning: "test entry",
              positionSizeUsd: 1000,
            },
            pool,
          );
          const pos = [...trackedPositions.values()][0]!;
          const enterEvents = yield* db.getPositionEventsByPosition(pos.positionId);
          const enterMeta = JSON.parse(enterEvents.find((e) => e.event === "ENTER")!.metadata!);
          pos.currentValueUsd = 1050;
          pos.cumulativeFeesClaimedUsd = 20;
          yield* db.savePosition(pos);
          yield* executePaper(
            deps,
            { action: "EXIT", poolAddress: "fidelity-pool", confidence: 1, reasoning: "test exit" },
            { ...pool, currentPrice: 105 },
          );
          const closed = yield* db.getClosedPositions();
          const exitEvents = yield* db.getPositionEventsByPosition(pos.positionId);
          const exitMeta = JSON.parse(exitEvents.find((e) => e.event === "EXIT")!.metadata!);
          return { enterMeta, exitMeta, closed, cashFlows };
        }),
        layer,
      ),
    );

    // Entry debit = size + non-refundable overhead + refundable rent lock.
    expect(outcome.cashFlows[0]).toBeCloseTo(
      -(1000 + entryModel.nonRefundableUsd + entryModel.rentLockUsd),
      9,
    );
    expect(outcome.enterMeta.rentLockUsd).toBeCloseTo(entryModel.rentLockUsd, 12);
    expect(outcome.enterMeta.entryOverheadUsd).toBeCloseTo(entryModel.nonRefundableUsd, 12);

    // Exit metadata carries the exact refund, settlement shortfall, and
    // 4-part decomposition (which satisfies the invariant and equals realized).
    expect(outcome.exitMeta.rentLockRefundUsd).toBeCloseTo(entryModel.rentLockUsd, 12);
    expect(outcome.exitMeta.exitShortfallBps).toBeGreaterThan(50);
    expect(outcome.exitMeta.exitShortfallUsd).toBeGreaterThan(0);
    expect(outcome.exitMeta.feeConversionCostUsd).toBeGreaterThan(0);
    // SAFETY: paper exit writes the 7 numeric pnlDecomposition fields asserted below.
    const decomposition = outcome.exitMeta.pnlDecomposition as PnlDecomposition;
    expect(pnlDecompositionInvariantHolds(decomposition, 1e-6)).toBe(true);
    expect(decomposition.netPnlUsd).toBeCloseTo(outcome.closed[0]!.realizedPnlUsd!, 8);
    // Cash conservation: net cash change equals realized PnL (rent lock nets 0).
    const netCash = outcome.cashFlows.reduce((sum, flow) => sum + flow, 0);
    expect(netCash).toBeCloseTo(outcome.closed[0]!.realizedPnlUsd!, 6);
    // Credit includes the exact refund: spot-check the formula.
    expect(outcome.exitMeta.rentLockRefundUsd).toBeCloseTo((45_000_000 / 1_000_000_000) * 120, 12);
  });
});

describe("B6/B10 walk-forward + stress grid + bootstrap", () => {
  const ticks = generateMockHistory(
    "WalkForwardPool11111111111111111111111111111111",
    2,
    100_000,
    createSeededRandom(7),
    1_800_000_000_000,
  );
  const configs = [
    {
      name: "C1",
      cfg: {
        ...BASE_CONFIG,
        accrueUnmeasuredFees: true,
        minHoldTicks: 1,
        driftThreshold: 10,
        minNetBenefitUsd: 100,
        maxRebalances: 0,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
      },
    },
    {
      name: "C2",
      cfg: {
        ...BASE_CONFIG,
        accrueUnmeasuredFees: true,
        minHoldTicks: 1,
        driftThreshold: 0.5,
        minNetBenefitUsd: -100,
        maxRebalances: 10,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
      },
    },
  ];

  it("walkForwardSplit is chronological and future data never changes earlier train decisions", async () => {
    const split = walkForwardSplit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.7);
    expect(split.train).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(split.test).toEqual([8, 9, 10]);
    expect(walkForwardSplit([1], 0.7).test).toEqual([]);
  });

  it("B6 config selection fits strictly on train and future-tick edits cannot change it", async () => {
    const first = await runWalkForwardBacktest(ticks, configs, 0.7);
    expect(first.selectedConfig).toBeTruthy();
    expect(first.trainTicks).toBeGreaterThan(0);
    expect(first.testTicks).toBeGreaterThan(0);
    expect(first.trainResult).not.toBeNull();
    expect(first.testResult).not.toBeNull();

    const mutated = ticks.map((tick, index) =>
      index < first.splitIndex
        ? tick
        : {
            ...tick,
            pool: existingPoolWithPrice(tick.pool, tick.pool.currentPrice * 1.5),
          },
    );
    const second = await runWalkForwardBacktest(mutated, configs, 0.7);
    expect(second.selectedConfig).toBe(first.selectedConfig);
    expect(second.trainResult?.netPnlUsd).toBe(first.trainResult?.netPnlUsd);
    expect(second.trainResult?.totalFeesUsd).toBe(first.trainResult?.totalFeesUsd);
  });

  it("stress grid is monotonic across 1×/2×/3× slippage and 0/25/50% fee haircuts", async () => {
    expect(buildStressGrid()).toHaveLength(9);
    const cfg = { ...configs[0]!.cfg, maxEntrySizeUsd: 500 };
    const grid = await runStressGrid(ticks, cfg);
    const at = (mult: number, haircut: number) =>
      grid.find(
        (g) => g.scenario.slippageMultiplier === mult && g.scenario.feeHaircutPct === haircut,
      )!.netPnlUsd;
    for (const haircut of [0, 0.25, 0.5]) {
      expect(at(3, haircut)).toBeLessThanOrEqual(at(2, haircut) + 1e-9);
      expect(at(2, haircut)).toBeLessThanOrEqual(at(1, haircut) + 1e-9);
    }
    for (const mult of [1, 2, 3]) {
      expect(at(mult, 0.5)).toBeLessThanOrEqual(at(mult, 0.25) + 1e-9);
      expect(at(mult, 0.25)).toBeLessThanOrEqual(at(mult, 0) + 1e-9);
    }
  });

  it("block-bootstrap CIs are deterministic and bracket the point estimate", async () => {
    const pnls = [5, -3, 8, 2, -1, 4, -2, 6, 1, -4];
    const net = blockBootstrapNetPnlCi(pnls, { resamples: 200, seed: 7 });
    expect(net.low).not.toBeNull();
    expect(net.high).not.toBeNull();
    expect(net.low!).toBeLessThanOrEqual(net.point!);
    expect(net.high!).toBeGreaterThanOrEqual(net.point!);
    expect(blockBootstrapNetPnlCi(pnls, { resamples: 200, seed: 7 })).toEqual(net);
    const pf = blockBootstrapProfitFactorCi(pnls, { resamples: 200, seed: 7 });
    expect(pf.point).toBeCloseTo(summarizeTradeOutcomes(pnls).profitFactor!, 10);
    expect(blockBootstrapNetPnlCi([], { resamples: 10 }).point).toBeNull();
  });
});

describe("prism audit-replay --json live-cohort calibration", () => {
  it("compares modeled vs actual closed live positions and reports bias metrics + parity banner", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-audit-replay-"));
    const dbPath = path.join(dir, "prism.db");
    const now = Date.now();
    try {
      const layer = DbLive(dbPath);
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const save = (row: PositionRecord) => db.savePosition(row);
            yield* save(
              makePosition({
                positionId: "live-win",
                positionPubKey: "live-win",
                poolAddress: "pool-a",
                depositedUsd: 100,
                currentValueUsd: 110,
                realizedPnlUsd: 5,
                cumulativeFeesClaimedUsd: 10,
                closedAt: now - 1_000,
                entryOverheadUsd: 2,
                entrySolPriceUsd: 100,
              }),
            );
            yield* db.savePositionEvent({
              id: "evt-live-win",
              poolAddress: "pool-a",
              positionPubKey: "live-win",
              positionId: "live-win",
              event: "EXIT",
              valueUsd: 110,
              feesUsd: 10,
              price: 100,
              metadata: {
                modeledFeesUsd: 20,
                actualExitShortfallBps: 80,
                modeledExitShortfallBps: 50,
              },
              createdAt: now - 1_000,
            });
            yield* save(
              makePosition({
                positionId: "live-loss",
                positionPubKey: "live-loss",
                poolAddress: "pool-b",
                depositedUsd: 50,
                currentValueUsd: 42,
                realizedPnlUsd: -8,
                cumulativeFeesClaimedUsd: 4,
                closedAt: now - 2_000,
                entryOverheadUsd: 2,
                entrySolPriceUsd: 100,
              }),
            );
            yield* db.savePositionEvent({
              id: "evt-live-loss",
              poolAddress: "pool-b",
              positionPubKey: "live-loss",
              positionId: "live-loss",
              event: "EXIT",
              valueUsd: 42,
              feesUsd: 4,
              price: 100,
              metadata: {
                modeledFeesUsd: 8,
                actualExitShortfallBps: 60,
                modeledExitShortfallBps: 50,
              },
              createdAt: now - 2_000,
            });
            yield* save(
              makePosition({
                positionId: "paper-win",
                positionPubKey: null,
                poolAddress: "pool-c",
                depositedUsd: 100,
                currentValueUsd: 112,
                realizedPnlUsd: 12,
                cumulativeFeesClaimedUsd: 18,
                paperExitedAt: now - 1_500,
                closedAt: null,
                entryOverheadUsd: 2,
                entrySolPriceUsd: 100,
              }),
            );
            yield* save(
              makePosition({
                positionId: "paper-loss",
                positionPubKey: null,
                poolAddress: "pool-d",
                depositedUsd: 50,
                currentValueUsd: 46,
                realizedPnlUsd: -4,
                cumulativeFeesClaimedUsd: 6,
                paperExitedAt: now - 2_500,
                closedAt: null,
                entryOverheadUsd: 2,
                entrySolPriceUsd: 100,
              }),
            );
          }),
          layer,
        ),
      );

      const run = spawnCli(["audit-replay", "--db", dbPath, "--days", "30", "--json"]);
      expect(run.exitCode, run.stderr).toBe(0);
      // SAFETY: audit-replay JSON contract is asserted field-by-field below.
      const output = JSON.parse(run.stdout) as {
        banner: string;
        parity: { isParity: boolean; mode: string };
        report: {
          live: { count: number; winRate: number; profitFactor: number; netPnlUsd: number };
          paper: { count: number; winRate: number; profitFactor: number };
          feeOverestimationPct: {
            mean: number | null;
            median: number | null;
            samples: number;
            basis: string;
          };
          exitShortfallBps: {
            actualMean: number | null;
            modeledMean: number | null;
            gapBps: number | null;
          };
          winRateGap: number | null;
          profitFactorGap: number | null;
          zeroCohort: boolean;
          paperOnly: boolean;
        };
      };
      expect(output.banner).toContain("Paper fidelity:");
      expect(output.parity.isParity).toBe(true);
      expect(output.parity.mode).toBe("live-parity");
      expect(output.report.zeroCohort).toBe(false);
      expect(output.report.paperOnly).toBe(false);
      expect(output.report.live.count).toBe(2);
      expect(output.report.paper.count).toBe(2);
      expect(output.report.feeOverestimationPct.basis).toBe("exit-metadata");
      expect(output.report.feeOverestimationPct.samples).toBe(2);
      expect(output.report.feeOverestimationPct.mean).toBeCloseTo(100, 6);
      expect(output.report.feeOverestimationPct.median).toBeCloseTo(100, 6);
      expect(output.report.exitShortfallBps.actualMean).toBeCloseTo(70, 6);
      expect(output.report.exitShortfallBps.modeledMean).toBeCloseTo(50, 6);
      expect(output.report.exitShortfallBps.gapBps).toBeCloseTo(20, 6);
      // Live: 1 win / 1 loss → WR .5, PF 5/8; paper: 1 win / 1 loss → WR .5, PF 12/4=3.
      expect(output.report.live.winRate).toBeCloseTo(0.5, 10);
      expect(output.report.live.profitFactor).toBeCloseTo(5 / 8, 10);
      expect(output.report.paper.profitFactor).toBeCloseTo(3, 10);
      expect(output.report.winRateGap).toBeCloseTo(0, 10);
      expect(output.report.profitFactorGap).toBeCloseTo(3 - 5 / 8, 10);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("handles missing/empty DB and paper-only DB cleanly (zero cohort, never crashes)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-audit-replay-empty-"));
    const missing = path.join(dir, "missing.db");
    const empty = path.join(dir, "empty.db");
    const paperDb = path.join(dir, "paper.db");
    const now = Date.now();
    try {
      createDatabase(empty).close();
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(
              makePosition({
                positionId: "paper-only",
                positionPubKey: null,
                poolAddress: "paper-pool",
                depositedUsd: 100,
                currentValueUsd: 104,
                realizedPnlUsd: 4,
                cumulativeFeesClaimedUsd: 5,
                paperExitedAt: now - 1_000,
                closedAt: null,
                entryOverheadUsd: 1,
                entrySolPriceUsd: 100,
              }),
            );
          }),
          DbLive(paperDb),
        ),
      );

      const missingRun = spawnCli(["audit-replay", "--db", missing, "--json"]);
      expect(missingRun.exitCode, missingRun.stderr).toBe(0);
      // SAFETY: CLI emits the calibration report JSON shape asserted below.
      const missingOut = JSON.parse(missingRun.stdout) as {
        dbMissing: boolean;
        report: { zeroCohort: boolean; live: { count: number }; notes: string[] };
      };
      expect(missingOut.dbMissing).toBe(true);
      expect(missingOut.report.zeroCohort).toBe(true);
      expect(missingOut.report.live.count).toBe(0);
      expect(missingOut.report.notes.join(" ")).toContain("Database not found");

      const emptyRun = spawnCli(["audit-replay", "--db", empty, "--json"]);
      expect(emptyRun.exitCode, emptyRun.stderr).toBe(0);
      // SAFETY: CLI emits the calibration report JSON shape asserted below.
      const emptyOut = JSON.parse(emptyRun.stdout) as {
        report: { zeroCohort: boolean; notes: string[] };
      };
      expect(emptyOut.report.zeroCohort).toBe(true);

      const paperRun = spawnCli(["audit-replay", "--db", paperDb, "--json"]);
      expect(paperRun.exitCode, paperRun.stderr).toBe(0);
      // SAFETY: CLI emits the calibration report JSON shape asserted below.
      const paperOut = JSON.parse(paperRun.stdout) as {
        report: {
          paperOnly: boolean;
          live: { count: number };
          paper: { count: number };
          notes: string[];
        };
      };
      expect(paperOut.report.paperOnly).toBe(true);
      expect(paperOut.report.live.count).toBe(0);
      expect(paperOut.report.paper.count).toBe(1);
      expect(paperOut.report.notes.join(" ")).toContain("Paper-only cohort");

      const humanRun = spawnCli(["audit-replay", "--db", paperDb]);
      expect(humanRun.exitCode).toBe(1);
      expect(humanRun.stderr).toContain("prism audit-replay requires the Blood renderer binary");
      expect(humanRun.stderr).toContain("prism audit-replay --json");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("renders the human report through the Blood binary when it resolves", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-audit-replay-human-"));
    try {
      const goldenPath = path.join(
        __dirname,
        "..",
        "native/blood/golden/audit-replay/frame-full.txt",
      );
      const golden = fs.readFileSync(goldenPath, "utf8");
      const log = path.join(dir, "subcommand.txt");
      const binary = path.join(dir, "prism-blood-kernels");
      fs.writeFileSync(
        binary,
        `#!/bin/sh\nprintf '%s' "$1" > '${log}'\ncat '${goldenPath}' > "$3"\n`,
      );
      fs.chmodSync(binary, 0o755);
      const run = spawnCli(["audit-replay", "--db", path.join(dir, "missing.db")], {
        PRISM_BLOOD_BIN: binary,
      });
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toBe(golden);
      expect(fs.readFileSync(log, "utf8")).toBe("audit-replay");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("backtest --json output", () => {
  it("emits decomposition, walk-forward, bootstrap CI, and stress grid", async () => {
    const run = spawnCli(
      [
        "backtest",
        "--source",
        "synthetic",
        "--seed",
        "42",
        "--days",
        "1",
        "--pools",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "--json",
      ],
      // Synthetic ticks print ~0.15-0.3%/day fees; under the capped active-bin
      // share a 1-day holding horizon cannot amortize the round trip, so use
      // the config's 30-day maximum horizon to keep the report exercised.
      {
        EXPECTED_PROFIT_HOLDING_MS: String(30 * 86_400_000),
        // Replay is Blood-primary (decide-guards): the sandboxed CLI needs the
        // same test shim/binary the in-process tests resolve.
        PRISM_BLOOD_BIN:
          process.env.PRISM_BLOOD_BIN ?? path.join(os.tmpdir(), "missing-prism-blood-kernels"),
      },
    );
    expect(run.exitCode, run.stderr).toBe(0);
    // SAFETY: backtest --json emits the structured report shape asserted below.
    const report = JSON.parse(run.stdout) as {
      pools: Array<{
        configs: Array<{
          result: { pnlDecomposition: PnlDecomposition };
          netPnlCi: { point: number | null; low: number | null; high: number | null };
          profitFactorCi: { point: number | null };
          stressGrid: Array<{ scenario: { tier: string }; netPnlUsd: number }>;
        }>;
        walkForward: { selectedConfig: string; trainTicks: number; testTicks: number } | null;
        bestConfig: string;
      }>;
    };
    expect(report.pools).toHaveLength(1);
    const pool = report.pools[0]!;
    expect(pool.configs.length).toBe(4);
    const first = pool.configs[0]!;
    expect(pnlDecompositionInvariantHolds(first.result.pnlDecomposition, 1e-6)).toBe(true);
    expect(first.stressGrid).toHaveLength(9);
    expect(first.netPnlCi.point).not.toBeNull();
    expect(first.profitFactorCi).toBeDefined();
    expect(pool.walkForward).not.toBeNull();
    expect(pool.walkForward!.trainTicks).toBeGreaterThan(0);
    expect(pool.walkForward!.testTicks).toBeGreaterThan(0);
    expect(pool.bestConfig).toBeTruthy();
  }, 100_000);
});

function existingPoolWithPrice(
  pool: ReturnType<typeof generateMockHistory>[number]["pool"],
  price: number,
) {
  return { ...pool, currentPrice: price };
}

// Keep computeFidelityCalibration direct pure-path coverage alongside the CLI E2E.
describe("computeFidelityCalibration pure fallbacks", () => {
  it("falls back to paper-cohort fee ratio when live exit metadata has no modeled fees", async () => {
    const report = computeFidelityCalibration(
      [
        {
          positionId: "live-1",
          kind: "live",
          realizedPnlUsd: 4,
          feesClaimedUsd: 10,
          depositedUsd: 100,
          exitValueUsd: 104,
          exitMetadata: null,
        },
        {
          positionId: "paper-1",
          kind: "paper",
          realizedPnlUsd: 8,
          feesClaimedUsd: 20,
          depositedUsd: 100,
          exitValueUsd: 108,
          exitMetadata: null,
        },
      ],
      { days: 30, nowMs: 1_800_000_000_000 },
    );
    expect(report.feeOverestimationPct.basis).toBe("paper-cohort-fee-ratio");
    // Paper fee yield 20% on live deposit 100 → modeled $20 vs actual $10 = +100%.
    expect(report.feeOverestimationPct.mean).toBeCloseTo(100, 8);
    expect(report.profitFactorGap).toBeNull(); // both cohorts have no losing trades
  });
});
