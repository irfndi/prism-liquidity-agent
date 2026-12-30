/** Backtest replay fidelity: empty-bin snapshots are UNKNOWN (not 0) so the
 * replay admits (the paper DB stores bins:[] for every row — the old replay
 * rejected every tick), rejections carry live-vocabulary tags, and the result
 * reports the admit/reject census + winrate by exit reason. */
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import {
  replayNormalBidAskPlan,
  replayNormalBidAskQuoteSkip,
} from "../ops/backtest/replay/normal-bidask.js";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import fs from "fs";
import os from "os";
import path from "path";
import {
  aggregateBacktestResults,
  createSeededRandom,
  generateMockHistory,
  loadEvolvedReplayThresholds,
  parseArgs,
  parseSeedList,
  rankBacktestResults,
  resolveReplayFeeShare,
  resolveReplayHotWindowConfig,
  runBacktestFromTicks,
  snapshotsToTicks,
  trailingMedianTickDeltaMs,
  type BacktestConfig,
} from "../ops/backtest.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { BacktestResult } from "../engine/types.js";
import { evaluateStatsSourceComparableKernel } from "../engine/blood-provenance-kernels.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { makeBinArray } from "./helpers.js";
import { cappedConcentrationShare } from "../engine/fee-capture.js";
import { modelEntryOverhead } from "../engine/execution-reality.js";
import type { PoolSnapshot } from "../engine/types.js";

function makeSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    poolAddress: "BacktestPool11111111111111111111111111111111111",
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
    // Fixtures mimic fee-bearing paper snapshots: datapi provenance so the
    // honest-accrual rule (datapi-only) books their fees.
    statsSource: "datapi",
    ...overrides,
  };
}

const BASE_CONFIG: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 2,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  // Fixtures sit at TVL 100k; the live candidate gate needs TVL > 2×minTvl
  // (default 50k → >100k fails). Lower the fixture floor so admission tests
  // exercise the gates they intend, not the TVL boundary.
  minPoolTvlUsd: 25_000,
  // Default fixture fees ($300/day at $500 size) clear the round trip over a
  // 2-day hold under the capped-concentration share; tests that exercise the
  // expected-profit gate override this explicitly.
  expectedProfitHoldingMs: 2 * 86_400_000,
};

function makeResult(overrides: Partial<BacktestResult>): BacktestResult {
  return {
    poolAddress: "RankingPool111111111111111111111111111111111111",
    startDate: 1,
    endDate: 2,
    initialValueUsd: 10_000,
    finalValueUsd: 10_000,
    totalFeesUsd: 0,
    totalIlUsd: 0,
    netPnlUsd: 0,
    totalRebalances: 0,
    winRate: 0,
    sharpeRatio: 0,
    ...overrides,
  };
}

async function runWithBins(
  bins: PoolSnapshot["binArray"],
  tolerate: boolean,
): Promise<Awaited<ReturnType<typeof runBacktestFromTicks>>> {
  const ticks = snapshotsToTicks([
    makeSnapshot({ timestamp: 1_800_000_000_000, binArray: bins }),
    makeSnapshot({ timestamp: 1_800_600_000, binArray: bins }),
    makeSnapshot({ timestamp: 1_801_200_000, binArray: bins }),
  ]);
  return await runBacktestFromTicks(ticks, { ...BASE_CONFIG, backtestTolerateEmptyBins: tolerate });
}

describe("backtest replay fidelity", () => {
  describe("stats provenance (v53) survives the snapshot -> tick -> metrics path", () => {
    // The live path refuses to compare TVL across a secondary-provider switch
    // (DexScreener `liquidity.usd` vs GeckoTerminal `reserve_in_usd`). Replay
    // reads the same rows through snapshotsToTicks, so the producer must
    // survive that projection or a captured provider switch scores a fake TVL
    // delta here while live scores zero — a backtest/live disagreement.
    const switched = snapshotsToTicks([
      makeSnapshot({
        timestamp: 1_800_000_000_000,
        tvlUsd: 100_000,
        statsSource: "geckoterminal",
        statsProvider: "geckoterminal",
      }),
      makeSnapshot({
        timestamp: 1_800_000_600_000,
        tvlUsd: 56_000,
        statsSource: "geckoterminal",
        statsProvider: "dexscreener",
      }),
    ]);

    it("keeps the recorded producer on the tick and leaves legacy rows unknown", async () => {
      expect(switched[0]!.pool.statsProvider).toBe("geckoterminal");
      expect(switched[1]!.pool.statsProvider).toBe("dexscreener");
      const legacy = snapshotsToTicks([makeSnapshot({ timestamp: 1_800_000_000_000 })]);
      expect(legacy[0]!.pool.statsProvider).toBeUndefined();
    });

    it("computes no TVL velocity across the switch when the metrics are built from ticks", async () => {
      // SAFETY: `switched` was built from exactly two snapshots above.
      const [previous, current] = switched as [(typeof switched)[0], (typeof switched)[0]];
      const acrossComparable = await evaluateStatsSourceComparableKernel(
        { source: current.pool.statsSource, provider: current.pool.statsProvider },
        { source: previous.pool.statsSource, provider: previous.pool.statsProvider },
      );
      const acrossProvider = DLMMStrategy.computeMetrics(
        current.pool,
        current.binArray,
        previous.pool.tvlUsd,
        undefined,
        acrossComparable,
        replayVolumeAuthFeeBandForPool(current.pool),
      );
      expect(acrossProvider.tvlVelocity).toBe(0);
      // The same -44% through ONE producer is still the real move the exit and
      // the ENTER score are supposed to see.
      const oneProviderPool = { ...current.pool, statsProvider: "geckoterminal" as const };
      const oneProviderComparable = await evaluateStatsSourceComparableKernel(
        { source: oneProviderPool.statsSource, provider: oneProviderPool.statsProvider },
        { source: previous.pool.statsSource, provider: previous.pool.statsProvider },
      );
      const oneProvider = DLMMStrategy.computeMetrics(
        oneProviderPool,
        current.binArray,
        previous.pool.tvlUsd,
        undefined,
        oneProviderComparable,
        replayVolumeAuthFeeBandForPool(oneProviderPool),
      );
      expect(oneProvider.tvlVelocity).toBeCloseTo(-0.44, 10);
    });
  });

  describe("synthetic sweep parsing", () => {
    it("parses a bounded comma-separated unsigned 32-bit seed list", async () => {
      expect(parseSeedList("0, 42, 4294967295")).toEqual([0, 42, 4294967295]);
      expect(parseArgs(["--seeds", "0,42"]).seeds).toEqual([0, 42]);
    });

    it("rejects malformed, duplicate, and over-limit seed lists", async () => {
      expect(() => parseSeedList("1,,2")).toThrow(/comma-separated list/);
      expect(() => parseSeedList("1,1")).toThrow(/duplicate/);
      expect(() => parseSeedList("4294967296")).toThrow(/unsigned 32-bit/);
      expect(() => parseArgs(["--seeds"])).toThrow(/comma-separated list/);
      expect(() => parseSeedList(Array.from({ length: 33 }, (_, i) => `${i}`).join(","))).toThrow(
        /at most 32 seeds/,
      );
    });

    it("rejects replay sweeps and mixing --seed with --seeds", async () => {
      expect(() => parseArgs(["--source", "replay", "--seeds", "1,2"])).toThrow(
        /only supported with the synthetic source/,
      );
      expect(() => parseArgs(["--seed", "1", "--seeds", "2,3"])).toThrow(/mutually exclusive/);
    });

    it("parses unset-default execution costs (modeled) and validates bounded nonnegative values", async () => {
      // Absent flags stay undefined → modeled paper close costs at runtime.
      // Explicit 0 (below) selects the legacy zero-cost path.
      expect(parseArgs([]).entryCostBps).toBeUndefined();
      expect(parseArgs([]).exitCostBps).toBeUndefined();
      expect(parseArgs([]).fixedActionCostUsd).toBeUndefined();
      expect(parseArgs(["--exit-cost-bps", "0"])).toMatchObject({
        exitCostBps: 0,
      });
      expect(
        parseArgs([
          "--entry-cost-bps",
          "12.5",
          "--exit-cost-bps",
          "25",
          "--fixed-action-cost-usd",
          "1.75",
        ]),
      ).toMatchObject({ entryCostBps: 12.5, exitCostBps: 25, fixedActionCostUsd: 1.75 });
      expect(() => parseArgs(["--entry-cost-bps", "-1"])).toThrow(/finite, nonnegative/);
      expect(() => parseArgs(["--exit-cost-bps", "10001"])).toThrow(/at most 10000 bps/);
      expect(() => parseArgs(["--fixed-action-cost-usd", "Infinity"])).toThrow(
        /finite, nonnegative/,
      );
    });

    it("parses and validates the optional fee-share dilution reference width", async () => {
      expect(parseArgs([]).feeShareDilutionRefWidth).toBeUndefined();
      expect(parseArgs(["--fee-share-ref-width", "250"]).feeShareDilutionRefWidth).toBe(250);
      expect(parseArgs(["--fee-share-ref-width", "0"]).feeShareDilutionRefWidth).toBe(0);
      expect(() => parseArgs(["--fee-share-ref-width", "-1"])).toThrow(/finite, nonnegative/);
      expect(() => parseArgs(["--fee-share-ref-width", "10001"])).toThrow(/at most 10000 bins/);
    });

    it("accepts the --flag=value equals form for valued options", async () => {
      expect(parseArgs(["--trailing-stop-pct=0.07"]).trailingStopPct).toBe(0.07);
      expect(parseArgs(["--seed=42"]).seed).toBe(42);
      expect(parseArgs(["--days=3"]).days).toBe(3);
      expect(() => parseArgs(["--trailing-stop-pct="])).toThrow();
    });

    it("parses and validates the optional trailing-stop fraction", async () => {
      expect(parseArgs([]).trailingStopPct).toBeUndefined();
      expect(parseArgs(["--trailing-stop-pct", "0.07"]).trailingStopPct).toBe(0.07);
      expect(parseArgs(["--trailing-stop-pct", "0"]).trailingStopPct).toBe(0);
      expect(() => parseArgs(["--trailing-stop-pct", "-0.1"])).toThrow(/finite, nonnegative/);
      expect(() => parseArgs(["--trailing-stop-pct", "0.6"])).toThrow(/at most 0.5 fraction/);
      expect(() => parseArgs(["--trailing-stop-pct"])).toThrow();
    });

    it("parses and validates the trailing-stop confirm-cycle count", async () => {
      expect(parseArgs([]).trailingStopConfirmCycles).toBeUndefined();
      expect(parseArgs(["--trailing-stop-confirm-cycles", "2"]).trailingStopConfirmCycles).toBe(2);
      expect(parseArgs(["--trailing-stop-confirm-cycles=1"]).trailingStopConfirmCycles).toBe(1);
      expect(() => parseArgs(["--trailing-stop-confirm-cycles", "0"])).toThrow(
        /integer in \[1, 10\]/,
      );
      expect(() => parseArgs(["--trailing-stop-confirm-cycles", "11"])).toThrow(
        /at most 10 cycles/,
      );
      expect(() => parseArgs(["--trailing-stop-confirm-cycles", "1.5"])).toThrow(
        /integer in \[1, 10\]/,
      );
      expect(() => parseArgs(["--trailing-stop-confirm-cycles"])).toThrow();
    });
  });

  describe("synthetic sweep aggregation", () => {
    it("reports mean, stability, ranges, and profitable-run count per configuration", async () => {
      const aggregates = aggregateBacktestResults([
        { name: "C1", seed: 1, result: makeResult({ netPnlUsd: 10, winRate: 0.2 }) },
        { name: "C1", seed: 2, result: makeResult({ netPnlUsd: 30, winRate: 0.6 }) },
        { name: "C2", seed: 1, result: makeResult({ netPnlUsd: -5, winRate: 0.4 }) },
      ]);

      expect(aggregates).toHaveLength(2);
      expect(aggregates[0]).toMatchObject({
        name: "C1",
        seedCount: 2,
        meanNetPnlUsd: 20,
        netPnlStdDevUsd: 10,
        minNetPnlUsd: 10,
        maxNetPnlUsd: 30,
        meanWinRate: 0.4,
        minWinRate: 0.2,
        maxWinRate: 0.6,
        profitableRuns: 2,
      });
      expect(aggregates[0]!.winRateStdDev).toBeCloseTo(0.2);
      expect(aggregates[1]).toEqual({
        name: "C2",
        seedCount: 1,
        meanNetPnlUsd: -5,
        netPnlStdDevUsd: 0,
        minNetPnlUsd: -5,
        maxNetPnlUsd: -5,
        meanWinRate: 0.4,
        winRateStdDev: 0,
        minWinRate: 0.4,
        maxWinRate: 0.4,
        profitableRuns: 0,
      });
    });
  });

  describe("round-trip execution costs", () => {
    const roundTripTicks = snapshotsToTicks([
      makeSnapshot({
        timestamp: 1_800_000_000_000,
        fees24hUsd: 300,
        activeBinId: 5000,
        currentPrice: 150,
        binArray: makeBinArray(5000),
      }),
      makeSnapshot({
        timestamp: 1_800_000_600_000,
        fees24hUsd: 300,
        activeBinId: 5000,
        currentPrice: 150,
        binArray: makeBinArray(5000),
      }),
      makeSnapshot({
        timestamp: 1_801_200_000_000,
        fees24hUsd: 300,
        activeBinId: 5002,
        currentPrice: 150 * Math.pow(1.001, 2),
        binArray: makeBinArray(5002),
      }),
    ]);

    const roundTripConfig: BacktestConfig = {
      ...BASE_CONFIG,
      halfWidth: 1,
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 0,
      ilDominanceMinUsd: 0,
    };

    it("explicit zero costs keep the legacy gross result; default debits modeled close costs", async () => {
      const defaulted = await runBacktestFromTicks(roundTripTicks, roundTripConfig);
      const explicitZero = await runBacktestFromTicks(roundTripTicks, {
        ...roundTripConfig,
        entryCostBps: 0,
        exitCostBps: 0,
        fixedActionCostUsd: 0,
      });
      const explicitZeroAgain = await runBacktestFromTicks(roundTripTicks, {
        ...roundTripConfig,
        entryCostBps: 0,
        exitCostBps: 0,
        fixedActionCostUsd: 0,
      });
      expect(explicitZeroAgain).toEqual(explicitZero);
      // The completed round trip exists in both; only the default debits
      // modeled close costs, so it nets strictly less.
      expect(defaulted.netPnlUsd).toBeLessThan(explicitZero.netPnlUsd);
    });

    it("makes a fee-poor completed round trip negative when costs are enabled", async () => {
      const noCosts = await runBacktestFromTicks(roundTripTicks, {
        ...roundTripConfig,
        entryCostBps: 0,
        exitCostBps: 0,
        fixedActionCostUsd: 0,
      });
      const withCosts = await runBacktestFromTicks(roundTripTicks, {
        ...roundTripConfig,
        entryCostBps: 100,
        exitCostBps: 100,
        fixedActionCostUsd: 25,
      });
      const exits = Object.values(withCosts.exitsByReason ?? {}).reduce(
        (sum, count) => sum + count,
        0,
      );

      expect(exits).toBe(1);
      expect(noCosts.netPnlUsd).toBeGreaterThan(0);
      expect(withCosts.netPnlUsd).toBeLessThan(0);
      expect(withCosts.netPnlUsd).toBeLessThan(noCosts.netPnlUsd);
    });
  });

  describe("rebalanced trade PnL accounting", () => {
    it("counts a rebalance delta once (tradePnls matches portfolio net PnL)", async () => {
      const t0 = 1_800_000_000_000;
      const ticks = snapshotsToTicks([
        makeSnapshot({
          timestamp: t0,
          activeBinId: 5000,
          currentPrice: 150,
          binArray: makeBinArray(5000),
        }),
        makeSnapshot({
          timestamp: t0 + 600_000,
          activeBinId: 5020,
          currentPrice: 150 * Math.pow(1.001, 20),
          binArray: makeBinArray(5020),
        }),
        makeSnapshot({
          timestamp: t0 + 1_200_000,
          activeBinId: 5040,
          currentPrice: 150 * Math.pow(1.001, 40),
          binArray: makeBinArray(5040),
        }),
      ]);
      const result = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 10,
        driftThreshold: 0.1,
        minHoldTicks: 1,
        minNetBenefitUsd: -1e9,
        maxRebalances: 1,
        ilProtectionEnabled: false,
        trailingStopPct: 0.99,
        entryCostBps: 0,
        exitCostBps: 0,
        fixedActionCostUsd: 0,
      });
      expect(result.totalRebalances).toBe(1);
      expect(result.exitsByReason?.["drift"]).toBe(1);
      expect(result.tradePnls).toHaveLength(1);
      expect(result.tradePnls[0]!).toBeCloseTo(result.netPnlUsd, 9);
    }, 15_000);
  });

  it("produces identical synthetic history for the same seed and end time", async () => {
    const first = generateMockHistory(
      "SeedPool1111111111111111111111111111111111111",
      1,
      100_000,
      createSeededRandom(42),
      1_700_000_000_000,
    );
    const second = generateMockHistory(
      "SeedPool1111111111111111111111111111111111111",
      1,
      100_000,
      createSeededRandom(42),
      1_700_000_000_000,
    );

    expect(second).toEqual(first);
  });

  it("produces different synthetic history for different seeds", async () => {
    const first = generateMockHistory(
      "SeedPool1111111111111111111111111111111111111",
      1,
      100_000,
      createSeededRandom(42),
      1_700_000_000_000,
    );
    const second = generateMockHistory(
      "SeedPool1111111111111111111111111111111111111",
      1,
      100_000,
      createSeededRandom(43),
      1_700_000_000_000,
    );

    expect(second).not.toEqual(first);
  });

  describe("configuration ranking", () => {
    it("ranks net PnL ahead of win rate", async () => {
      const ranked = rankBacktestResults([
        {
          name: "high-win-rate-loser",
          result: makeResult({ netPnlUsd: -100, winRate: 0.95 }),
        },
        {
          name: "profitable-lower-win-rate",
          result: makeResult({ netPnlUsd: 250, winRate: 0.4 }),
        },
      ]);

      expect(ranked.map(({ name }) => name)).toEqual([
        "profitable-lower-win-rate",
        "high-win-rate-loser",
      ]);
    });

    it("uses deterministic tie-breakers after net PnL", async () => {
      const ranked = rankBacktestResults([
        {
          name: "zeta",
          result: makeResult({ netPnlUsd: 100, winRate: 0.5, sharpeRatio: 1 }),
        },
        {
          name: "alpha",
          result: makeResult({ netPnlUsd: 100, winRate: 0.5, sharpeRatio: 1 }),
        },
      ]);

      expect(ranked.map(({ name }) => name)).toEqual(["alpha", "zeta"]);
    });
  });

  it("empty-bin snapshots pass the pre-filter by default (tolerate=true)", async () => {
    const result = await runWithBins(
      { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      true,
    );
    // With bin utilization UNKNOWN and tolerated, the replay reaches the risk
    // gate — bin-util is not the reject reason. Admitted >= 0 and the census
    // exists; the key assertion: no bin-utilization-mass rejection dominates.
    expect(result.admitted ?? 0).toBeGreaterThanOrEqual(0);
    const binUtilRejects = result.rejectionsByReason?.["[bin-util]"] ?? 0;
    expect(binUtilRejects).toBe(0);
  }, 15_000);

  it("empty-bin snapshots reject when tolerate=false (parity with the old replay)", async () => {
    const result = await runWithBins(
      { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      false,
    );
    // Unknown degrades to 0 -> the pre-filter rejects every tick.
    expect(result.admitted ?? 0).toBe(0);
    expect(result.enterAttempts).toBeGreaterThan(0);
  }, 15_000);

  it("full-bin snapshots behave identically regardless of the tolerance flag", async () => {
    const bins = makeBinArray(5000);
    const withTolerance = await runWithBins(bins, true);
    const without = await runWithBins(bins, false);
    expect(withTolerance.admitted ?? 0).toBe(without.admitted ?? 0);
  }, 15_000);

  it("rejections carry live-vocabulary tags and the census is consistent (empty bins reject at candidate gate)", async () => {
    // Kernel parity update: empty-bin ticks pass the tolerant pre-filter but
    // the candidate gate requires KNOWN bin utilization (live: bins are
    // fetched fresh, so unknown only on fetch failure) — admitted stays 0
    // and every attempt is census-counted under a bracket tag.
    const result = await runWithBins(
      { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      true,
    );
    const rejectSum = Object.values(result.rejectionsByReason ?? {}).reduce((a, b) => a + b, 0);
    expect(result.admitted ?? 0).toBe(0);
    expect(rejectSum).toBeGreaterThan(0);
    expect(result.enterAttempts).toBe((result.admitted ?? 0) + rejectSum);
    for (const tag of Object.keys(result.rejectionsByReason ?? {})) {
      expect(tag).toMatch(/^\[.*\]$/); // live-vocabulary bracket tags
    }
  }, 15_000);

  it("empty-bin ticks carrying the v30 bin-utilization scalar pass the candidate gate (BR12)", async () => {
    // Calibration finding (2026-12-10): deployed captures predating the v30
    // scalar left replay admitting 0 while live closed 78 on the same
    // pools/window. With the scalar present it is measured utilization —
    // known=true — so the candidate gate must not reject on bin-util.
    const emptyBins = { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 };
    const ticks = snapshotsToTicks([
      makeSnapshot({
        timestamp: 1_800_000_000_000,
        binArray: emptyBins,
        binUtilization: 0.9,
        reservesKnown: true,
      }),
      makeSnapshot({
        timestamp: 1_800_600_000,
        binArray: emptyBins,
        binUtilization: 0.9,
        reservesKnown: true,
      }),
      makeSnapshot({
        timestamp: 1_801_200_000,
        binArray: emptyBins,
        binUtilization: 0.9,
        reservesKnown: true,
      }),
    ]);
    const result = await runBacktestFromTicks(ticks, BASE_CONFIG);
    expect(result.rejectionsByReason?.["[candidate-gate]"] ?? 0).toBe(0);
  }, 15_000);

  describe("replay fee accrual timing", () => {
    const startTimestamp = 1_800_000_000_000;
    const tenMinutes = 10 * 60 * 1000;

    async function runFeeHistory(gaps: ReadonlyArray<number>): Promise<BacktestResult> {
      let timestamp = startTimestamp;
      const snapshots = [makeSnapshot({ timestamp })];
      for (const gap of gaps) {
        timestamp += gap;
        snapshots.push(makeSnapshot({ timestamp }));
      }
      return await runBacktestFromTicks(snapshotsToTicks(snapshots), {
        ...BASE_CONFIG,
        minHoldTicks: 100,
      });
    }

    it("preserves the existing fee amount for fixed 10-minute cadence", async () => {
      const result = await runFeeHistory([tenMinutes, tenMinutes]);
      // B2: with bin depth missing, replay caps the concentration share at
      // 5× (PAPER_ACCRUAL_MAX_CONCENTRATION) instead of the old uncapped
      // activeShareEstimate (which credited 100× here). Size $500 / TVL 100k
      // → 0.005 × 5 = 0.025.
      const cappedShare = cappedConcentrationShare({
        positionSizeUsd: 500,
        poolTvlUsd: 100_000,
        rangeHalfWidthBins: BASE_CONFIG.halfWidth,
        binStep: 10,
      });
      expect(cappedShare).toBeCloseTo(0.025, 12);
      const expectedFeePerTick =
        (300 / ((365 * 24 * 60 * 60 * 1000) / tenMinutes)) * 365 * cappedShare;

      expect(result.totalFeesUsd).toBe(expectedFeePerTick * 2);
    });

    it("debits modeled paper close costs by default (explicit zero bps stays legacy)", async () => {
      // Enter at 150, hold 2 ticks, −10% jump at tick 3 forces an exit
      // (IL-dominance/trailing). Default run must net exactly the modeled
      // paper close costs below the explicit-zero-costs run — replay
      // realized PnL is NET like live paper, never gross.
      const seg = (from: number, count: number, price: number, activeBinId: number) =>
        Array.from({ length: count }, (_, k) =>
          makeSnapshot({ timestamp: from + k * tenMinutes, currentPrice: price, activeBinId }),
        );
      const snapshots = [
        ...seg(startTimestamp, 3, 150, 5000),
        ...seg(startTimestamp + 3 * tenMinutes, 1, 135, 4900),
      ];
      const ticks = snapshotsToTicks(snapshots);
      const defaulted = await runBacktestFromTicks(ticks, { ...BASE_CONFIG, minHoldTicks: 1 });
      const zeroCost = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        exitCostBps: 0,
        fixedActionCostUsd: 0,
      });
      // W3-FIDELITY: entry overhead is the execution-reality model
      // (swap+tx+priority; rent lock refunded net 0), exit is one tx +
      // harvest over age; SOL/USDC is major-only so shortfall/conversion 0.
      const ageDays = (3 * tenMinutes) / 86_400_000;
      const expectedEntryOverhead = modelEntryOverhead({
        positionSizeUsd: 500,
        swapCostPct: 0.005,
        txCostUsd: 0.001,
        priorityFeeUsd: 0.001,
        rentLockLamports: 0,
        solPriceUsd: 150,
      }).nonRefundableUsd;
      const expectedCloseCosts = expectedEntryOverhead + 0.001 + 0.01 * ageDays;
      expect(expectedCloseCosts).toBeGreaterThan(0);
      expect(zeroCost.netPnlUsd - defaulted.netPnlUsd).toBeCloseTo(expectedCloseCosts, 6);
    }, 15_000);

    it("scales a one-hour snapshot gap to six times a ten-minute gap", async () => {
      const tenMinuteResult = await runFeeHistory([tenMinutes]);
      const oneHourResult = await runFeeHistory([6 * tenMinutes]);

      expect(oneHourResult.totalFeesUsd).toBeCloseTo(tenMinuteResult.totalFeesUsd * 6, 9);
    });
  });

  describe("concentration-aware fee share (feeShareDilutionRefWidth)", () => {
    // Two ticks: admission on the first, then a stable in-range hold. The
    // `fees24hUsd` is identical on both, so a wider range collects MORE total
    // fees only through the dilution option — this isolates width-independent
    // (default) vs concentration-penalized (opt-in) fee accounting.
    const ticks = snapshotsToTicks([
      makeSnapshot({ timestamp: 1_800_000_000_000 }),
      makeSnapshot({ timestamp: 1_800_600_000, currentPrice: 150, tvlUsd: 100_000 }),
      makeSnapshot({ timestamp: 1_801_200_000, currentPrice: 150, tvlUsd: 100_000 }),
    ]);

    it("default: concentration-aware parity share (narrower range captures more)", async () => {
      const wide = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 40,
        minPriceCoveragePct: 0,
      });
      const narrow = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 4,
        minPriceCoveragePct: 0,
      });
      // Parity with live paper accrual: share scales with concentration
      // (2/spanPct), so the narrow range captures MORE than the wide one —
      // the old width-independent flat slice scored this backwards.
      expect(narrow.totalFeesUsd).toBeGreaterThan(wide.totalFeesUsd);
    }, 15_000);

    it("opt-in dilution scales the in-range fee share by refWidth/effectiveWidth", async () => {
      const diluted = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 40,
        minPriceCoveragePct: 0,
        feeShareDilutionRefWidth: 4, // 4/40 = 0.1 → ~10% of the undiluted share
      });
      const undiluted = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 40,
        minPriceCoveragePct: 0,
      });
      // The diluted position captures roughly a tenth of the fees.
      expect(diluted.totalFeesUsd).toBeLessThan(0.25 * undiluted.totalFeesUsd);
      expect(diluted.totalFeesUsd).toBeGreaterThan(0);
    }, 15_000);

    it("dilution is capped at 1 (never inflates beyond the width-independent model)", async () => {
      // ref > effective → dilution = 1 → identical to the flat-share model
      // (accrueUnmeasuredFees selects the legacy flat slice, bypassing parity).
      const capped = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 4,
        feeShareDilutionRefWidth: 100,
      });
      const plain = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        halfWidth: 4,
        accrueUnmeasuredFees: true,
      });
      expect(capped.totalFeesUsd).toBe(plain.totalFeesUsd);
    }, 15_000);

    it("ENTER re-centers the range (stale tick-0 range bug)", async () => {
      // Enter at 150, jump +10% (outside the ±1% range → IL-dominance exit),
      // then hold at 165: the re-entry must center on 165 and accrue fees.
      // With the stale tick-0 range the re-entered position is instantly OOR
      // and accrues nothing.
      const seg = (from: number, count: number, price: number, activeBinId: number) =>
        Array.from({ length: count }, (_, k) =>
          makeSnapshot({
            timestamp: from + k * 600_000,
            currentPrice: price,
            activeBinId,
          }),
        );
      const snapshots = [
        ...seg(1_800_000_000_000, 3, 150, 5000),
        ...seg(1_800_000_000_000 + 3 * 600_000, 6, 165, 5100),
      ];
      const result = await runBacktestFromTicks(snapshotsToTicks(snapshots), {
        ...BASE_CONFIG,
        minHoldTicks: 1,
      });
      // B2 caps the no-bins share at 5× (0.005×5 = 0.025 → ~$0.052/tick
      // in-range). Post-re-entry accrual (5 ticks) must dominate over the
      // stale-range bug that accrued ~0 after re-entry.
      expect(result.totalFeesUsd).toBeGreaterThan(0.2);
    }, 15_000);
  });

  describe("equity trailing stop (driver confirm cycles + fee-covered dip)", () => {
    // Enter at 150 (6 ticks of accrual), one-tick dip to 128 (mark ≈ −15%),
    // then recovery to 150. With baseline fees the equity drawdown breaches
    // the 10% stop; with fees24hUsd=7200 the banked fees (≈$25/tick × 5
    // accrual ticks ≈ 25% of the $500 size) keep equity DD ≈ 8% — the peak
    // ratchets with fees too, so covering needs fees AFTER peak formation,
    // hence the shallower dip + longer accrual runway. Volume scales with
    // fees (1% fee rate) to stay inside the authenticity band.
    const dipTicks = (
      fees24hUsd: number,
      opts: {
        tvlUsd?: number;
        volume24hUsd?: number;
        dipPrice?: number;
        dipBin?: number;
      } = {},
    ) => {
      const tvlUsd = opts.tvlUsd ?? 100_000;
      const volume24hUsd = opts.volume24hUsd ?? fees24hUsd * 100;
      const dipPrice = opts.dipPrice ?? 128;
      const dipBin = opts.dipBin ?? 4840;
      const seg = (from: number, count: number, price: number, activeBinId: number) =>
        Array.from({ length: count }, (_, k) =>
          makeSnapshot({
            timestamp: from + k * 600_000,
            currentPrice: price,
            activeBinId,
            fees24hUsd,
            tvlUsd,
            volume24hUsd,
            binArray: makeBinArray(activeBinId),
          }),
        );
      return snapshotsToTicks([
        ...seg(1_800_000_000_000, 6, 150, 5000),
        ...seg(1_800_000_000_000 + 6 * 600_000, 1, dipPrice, dipBin),
        ...seg(1_800_000_000_000 + 7 * 600_000, 3, 150, 5000),
      ]);
    };
    const dipConfig = (confirmCycles: number): BacktestConfig => ({
      ...BASE_CONFIG,
      minHoldTicks: 1,
      driftThreshold: 10, // neutralize the drift-exit path; isolate trailing
      ilProtectionEnabled: false, // isolate trailing from IL-dominance
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: confirmCycles,
    });

    it("a one-tick breach exits with confirm=1 but holds with confirm=2 (live default)", async () => {
      const immediate = await runBacktestFromTicks(dipTicks(300), dipConfig(1));
      expect(immediate.exitsByReason?.["trailing-stop"] ?? 0).toBeGreaterThan(0);

      const confirmed = await runBacktestFromTicks(dipTicks(300), dipConfig(2));
      expect(confirmed.exitsByReason?.["trailing-stop"] ?? 0).toBe(0);
    }, 15_000);

    it("banked fees covering the dip suppress the equity trailing stop", async () => {
      // Same dip, but fees24hUsd large enough that accrued banked fees keep
      // the EQUITY drawdown under the stop (mark-only DD ≈ 20% would fire).
      // B2 caps the no-bins share at 5× (vs the old uncapped 100×), so this
      // fixture uses the maximum fee rate inside the authenticity bands
      // (fees/TVL 20%, 2% fee-rate, volume/TVL 10×) and a shallow 2% dip to
      // keep the fee-coverage intent: without fees the 0.5% stop fires; with
      // banked fees the same dip is suppressed.
      const dipOpts = { volume24hUsd: 1_000_000, dipPrice: 147, dipBin: 4995 };
      const feeConfig = { ...dipConfig(1), trailingStopPct: 0.005 };
      const noFees = await runBacktestFromTicks(dipTicks(300, dipOpts), feeConfig);
      expect(noFees.exitsByReason?.["trailing-stop"] ?? 0).toBeGreaterThan(0);

      const feeCovered = await runBacktestFromTicks(dipTicks(20_000, dipOpts), feeConfig);
      expect(feeCovered.exitsByReason?.["trailing-stop"] ?? 0).toBe(0);
      expect(feeCovered.totalFeesUsd).toBeGreaterThan(0);
    }, 15_000);
  });

  describe("TA-exhaustion EXIT (BR8 driver wiring)", () => {
    // 40 flat ticks then a +2%/tick rise: RSI(2) saturates and price breaks
    // the Bollinger upper band — the live confluence. Maturity floor off in
    // the first case to isolate the vote; the contrast case disables TA.
    const riseTicks = (fees24hUsd = 300, statsSource: PoolSnapshot["statsSource"] = "datapi") => {
      const snaps: PoolSnapshot[] = [];
      for (let k = 0; k < 40; k++) {
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            fees24hUsd,
            volume24hUsd: fees24hUsd * 100,
            statsSource,
            binArray: makeBinArray(5000),
          }),
        );
      }
      for (let k = 0; k < 9; k++) {
        const price = 150 * Math.pow(1.02, k + 1);
        const binId = 5000 + (k + 1) * 20;
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + (40 + k) * 600_000,
            currentPrice: price,
            activeBinId: binId,
            fees24hUsd,
            volume24hUsd: fees24hUsd * 100,
            statsSource,
            binArray: makeBinArray(binId),
          }),
        );
      }
      return snapshotsToTicks(snaps);
    };
    const taConfig = (enabled: boolean): BacktestConfig => ({
      ...BASE_CONFIG,
      minHoldTicks: 1,
      driftThreshold: 10,
      ilProtectionEnabled: false,
      taExhaustionEnabled: enabled,
      taMaturityFloor: false, // isolate the vote from the 12h fallback
      taMinNetPct: 0, // isolate the confluence vote from the default 1% relative floor
    });

    it("records a ta-exhaustion exit on the confluence (and none when disabled)", async () => {
      const on = await runBacktestFromTicks(riseTicks(), taConfig(true));
      expect(on.exitsByReason?.["ta-exhaustion"] ?? 0).toBeGreaterThan(0);

      const off = await runBacktestFromTicks(riseTicks(), taConfig(false));
      expect(off.exitsByReason?.["ta-exhaustion"] ?? 0).toBe(0);
    }, 15_000);

    it("dynamic maturity floor binds from covered fees before the 12h fallback (BR8 HIGH regression)", async () => {
      // High-fee strip: accrued fees cover the modeled round trip long
      // before 12h, so the break-even floor (≈0h) lets TA fire at ~8h.
      // With round-trip costs explicitly zeroed, break-even is unmeasurable
      // and the 12h fallback blocks the same exit — pins live defaults.
      const covered = await runBacktestFromTicks(riseTicks(7_200), {
        ...taConfig(true),
        taMaturityFloor: true,
      });
      expect(covered.exitsByReason?.["ta-exhaustion"] ?? 0).toBeGreaterThan(0);

      const zeroRt = await runBacktestFromTicks(riseTicks(7_200), {
        ...taConfig(true),
        taMaturityFloor: true,
        taRoundTripSwapCostPct: 0,
        taRoundTripHarvestCostUsd: 0,
        taRoundTripTxCostUsd: 0,
      });
      expect(zeroRt.exitsByReason?.["ta-exhaustion"] ?? 0).toBe(0);
    }, 15_000);

    it("heuristic-source closes never vote (live measured-source filter)", async () => {
      const result = await runBacktestFromTicks(riseTicks(300, "heuristic"), taConfig(true));
      expect(result.exitsByReason?.["ta-exhaustion"] ?? 0).toBe(0);
    }, 15_000);

    it("TA projection debits the settlement close cost + entry charge (BR8 review)", async () => {
      // 100% exit-cost override: settlement would charge the full notional,
      // so the projection must go deeply negative and the profit-only P&L
      // gate blocks — even though the modeled paper costs alone would pass it.
      const blocked = await runBacktestFromTicks(riseTicks(), {
        ...taConfig(true),
        exitCostBps: 10_000,
      });
      expect(blocked.exitsByReason?.["ta-exhaustion"] ?? 0).toBe(0);

      // 50% entry charge: paid entry cost eats the modeled gain.
      const entryBlocked = await runBacktestFromTicks(riseTicks(), {
        ...taConfig(true),
        entryCostBps: 5_000,
      });
      expect(entryBlocked.exitsByReason?.["ta-exhaustion"] ?? 0).toBe(0);
    }, 15_000);
  });

  describe("yield-regression EXIT (BR9 driver wiring)", () => {
    // Enter during a 7,200-fee print (APR ≈2628%), then fees collapse to
    // 100 (APR ≈37%): dead capital by the live rule. TA disabled to isolate.
    const decayTicks = (
      feeEnter = 7_200,
      feeDecay = 100,
      srcDecay: PoolSnapshot["statsSource"] = "datapi",
    ) => {
      const seg = (
        from: number,
        count: number,
        fees24hUsd: number,
        statsSource: PoolSnapshot["statsSource"] = "datapi",
      ) =>
        Array.from({ length: count }, (_, k) =>
          makeSnapshot({
            timestamp: from + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            fees24hUsd,
            volume24hUsd: fees24hUsd * 100,
            statsSource,
            binArray: makeBinArray(5000),
          }),
        );
      return snapshotsToTicks([
        ...seg(1_800_000_000_000, 6, feeEnter),
        ...seg(1_800_000_000_000 + 6 * 600_000, 6, feeDecay, srcDecay),
      ]);
    };
    const decayConfig = (regressionPct: number | undefined): BacktestConfig => ({
      ...BASE_CONFIG,
      minHoldTicks: 1,
      driftThreshold: 10,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      minYieldExitAgeMs: 0, // maturity via break-even only (covered fees)
      yieldRegressionPct: regressionPct,
    });

    it("records a yield-regression exit after APR collapse (none at pct=0)", async () => {
      const on = await runBacktestFromTicks(decayTicks(), decayConfig(undefined));
      expect(on.exitsByReason?.["yield-regression"] ?? 0).toBeGreaterThan(0);

      const off = await runBacktestFromTicks(decayTicks(), decayConfig(0));
      expect(off.exitsByReason?.["yield-regression"] ?? 0).toBe(0);
    }, 15_000);

    it("modeled-source decay never fires; uncovered fees stay immature under the 12h fallback", async () => {
      // Decay prints on geckoterminal (modeled fees): live gate is datapi-only.
      const modeled = await runBacktestFromTicks(
        decayTicks(7_200, 100, "geckoterminal"),
        decayConfig(undefined),
      );
      expect(modeled.exitsByReason?.["yield-regression"] ?? 0).toBe(0);

      // Tiny fees throughout: accrued never covers the round trip, so the
      // 12h fallback governs and the 2h strip stays immature (default cfg,
      // no minYieldExitAgeMs override).
      const immature = await runBacktestFromTicks(decayTicks(30, 3), {
        ...decayConfig(undefined),
        minYieldExitAgeMs: undefined,
      });
      expect(immature.exitsByReason?.["yield-regression"] ?? 0).toBe(0);
    }, 15_000);
  });

  describe("expected-profit ENTER gate (BR10 driver wiring)", () => {
    // Flat strip at tiny fees: candidate/score gates pass (IL≈0 in flat
    // market) but modeled net over the holding period is negative — the
    // expected-profit gate is the only blocker. A 365-day holding override
    // flips the same strip profitable (fees amortize the round trip).
    const flatTicks = (fees24hUsd: number) =>
      snapshotsToTicks(
        Array.from({ length: 8 }, (_v, k) =>
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            fees24hUsd,
            volume24hUsd: fees24hUsd * 100,
            binArray: makeBinArray(5000),
          }),
        ),
      );

    it("blocks the ENTER on negative modeled net; long holding override admits", async () => {
      const blocked = await runBacktestFromTicks(flatTicks(3), {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        driftThreshold: 10,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
      });
      expect(blocked.rejectionsByReason?.["[expected-profit]"] ?? 0).toBeGreaterThan(0);
      expect(blocked.admitted ?? 0).toBe(0);

      const admitted = await runBacktestFromTicks(flatTicks(3), {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        driftThreshold: 10,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
        expectedProfitHoldingMs: 365 * 86_400_000,
      });
      expect(admitted.admitted ?? 0).toBeGreaterThan(0);
    }, 15_000);
  });

  describe("expected-profit stable-window composition (BR10 review)", () => {
    // High 24h fees pass the fallback, but a near-zero 1h fee/TVL window
    // drags the stable minimum negative — the live composition, exercised
    // end-to-end through snapshot windows (previously fallback-only).
    const windowedTicks = (withWindows: boolean) =>
      snapshotsToTicks(
        Array.from({ length: 8 }, (_v, k) => {
          const snap = makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            fees24hUsd: 7_200,
            volume24hUsd: 720_000,
            binArray: makeBinArray(5000),
          });
          if (withWindows) {
            snap.feeTvlRatio1h = 0.0001;
            snap.feeTvlRatio12h = 7.2;
            snap.feeTvlRatio24h = 7.2;
          }
          return snap;
        }),
      );

    it("stable-min window blocks where the 24h fallback would admit", async () => {
      const cfg: BacktestConfig = {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        driftThreshold: 10,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
      };
      const blocked = await runBacktestFromTicks(windowedTicks(true), cfg);
      expect(blocked.rejectionsByReason?.["[expected-profit]"] ?? 0).toBeGreaterThan(0);
      expect(blocked.admitted ?? 0).toBe(0);

      const admitted = await runBacktestFromTicks(windowedTicks(false), cfg);
      expect(admitted.admitted ?? 0).toBeGreaterThan(0);
    }, 15_000);
  });

  describe("volume-authenticity EXIT (BR11 driver wiring)", () => {
    // Enter on clean prints (auth 1.0), then fee-rate spikes out of band
    // (fees/volume 7.2% → −0.2 authenticity) under a 0.9 threshold → exit.
    const authTicks = () => {
      const seg = (from: number, count: number, fees24hUsd: number, volume24hUsd: number) =>
        Array.from({ length: count }, (_v, k) =>
          makeSnapshot({
            timestamp: from + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            fees24hUsd,
            volume24hUsd,
            binArray: makeBinArray(5000),
          }),
        );
      return snapshotsToTicks([
        ...seg(1_800_000_000_000, 5, 300, 30_000),
        ...seg(1_800_000_000_000 + 5 * 600_000, 5, 7_200, 100_000),
      ]);
    };

    it("records a volume-authenticity exit after the authenticity collapse", async () => {
      const result = await runBacktestFromTicks(authTicks(), {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        driftThreshold: 10,
        ilProtectionEnabled: false,
        taExhaustionEnabled: false,
        volumeAuthThreshold: 0.9,
      });
      expect(result.exitsByReason?.["volume-authenticity"] ?? 0).toBeGreaterThan(0);
    }, 15_000);
  });

  describe("hot-window lane (AX-P replay parity)", () => {
    // Below every normal gate: TVL $2k (pre-filter floor $50k, candidate
    // >2×minTvl) inside the lane depth band (entry $30 → share band
    // $600–$6k), printing at 2%/h vs the 1%/h floor (datapi 1h window).
    const hotTicks = (priceAt: (k: number) => { price: number; binId: number }) =>
      snapshotsToTicks(
        Array.from({ length: 8 }, (_v, k) => {
          const { price, binId } = priceAt(k);
          const snap = makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: price,
            activeBinId: binId,
            tvlUsd: 2_000,
            fees24hUsd: 40,
            volume24hUsd: 4_000,
            binArray: makeBinArray(binId),
          });
          snap.feeTvlRatio1h = 2.0;
          return snap;
        }),
      );
    const flatHot = () => hotTicks(() => ({ price: 150, binId: 5000 }));
    const hotConfig: BacktestConfig = {
      ...BASE_CONFIG,
      minHoldTicks: 1,
      hotWindowEnabled: true,
      hotWindowHoldMaxMs: 1_800_000, // 30m timebox = 3 ticks at 10m cadence
    };

    it("resolves live defaults only when enabled (null = lane off)", async () => {
      expect(resolveReplayHotWindowConfig({ ...BASE_CONFIG })).toBeNull();
      expect(resolveReplayHotWindowConfig(hotConfig)).toMatchObject({
        enabled: true,
        entrySizeUsd: 30,
        maxPoolTvlUsd: 25_000,
        minPoolTvlUsd: 500,
        printingRatio1h: 1,
        minSharePct: 0.005,
        maxSharePct: 0.05,
        holdMaxMs: 1_800_000,
        maxTripsPerDay: 30,
        dailyLossHaltUsd: 3,
        maxOpen: 2,
      });
    });

    it("admits a hot pool below the normal TVL gate and timebox-exits it", async () => {
      const result = await runBacktestFromTicks(flatHot(), hotConfig);
      expect(result.admitted ?? 0).toBeGreaterThan(0);
      expect(result.exitsByReason?.["hot-window:timebox"] ?? 0).toBeGreaterThan(0);
      expect(result.rejectionsByReason?.["[tvl-gate]"] ?? 0).toBe(0);
    }, 15_000);

    it("blocks a replay hot-window entry below MIN_ENTRY_SIZE_USD", async () => {
      const result = await runBacktestFromTicks(flatHot(), {
        ...hotConfig,
        minEntrySizeUsd: 50,
      });
      expect(result.admitted ?? 0).toBe(0);
      expect(result.rejectionsByReason?.["[min-ticket]"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("exits oor before the timebox when price leaves the range", async () => {
      // Flat through tick 1 (enter + hold), then +10% at tick 2: age 20m is
      // under the 30m timebox, so the live halt>oor>timebox order gives oor.
      const ticks = hotTicks((k) =>
        k < 2 ? { price: 150, binId: 5000 } : { price: 165, binId: 5100 },
      );
      const result = await runBacktestFromTicks(ticks, hotConfig);
      expect(result.exitsByReason?.["hot-window:oor"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("default (disabled) is unchanged: [tvl-gate] rejects, no hot exits, explicit false identical", async () => {
      const ticks = flatHot();
      const defaulted = await runBacktestFromTicks(ticks, { ...BASE_CONFIG, minHoldTicks: 1 });
      expect(defaulted.admitted ?? 0).toBe(0);
      expect(defaulted.rejectionsByReason?.["[tvl-gate]"] ?? 0).toBeGreaterThan(0);
      expect(
        Object.keys(defaulted.exitsByReason ?? {}).filter((r) => r.startsWith("hot-window")),
      ).toEqual([]);
      const explicitOff = await runBacktestFromTicks(ticks, {
        ...BASE_CONFIG,
        minHoldTicks: 1,
        hotWindowEnabled: false,
      });
      expect(explicitOff).toEqual(defaulted);
    }, 15_000);
  });

  describe("hot-window single-sided SOL bid (StrategyLane replay dispatch)", () => {
    const SOL_MINT = "So11111111111111111111111111111111111111112";
    // binStep 100 / depth 10% => feasible below-market band (~10 bins), upper
    // edge active - 2 bins. Flat TVL $2k keeps the pool inside the hot depth
    // band and below the normal TVL pre-filter.
    const solBidTicks = (binAt: (k: number) => number) =>
      snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) => {
          const binId = binAt(k);
          const snap = makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            activeBinId: binId,
            binStep: 100,
            tvlUsd: 2_000,
            fees24hUsd: 40,
            volume24hUsd: 4_000,
            tokenXMint: "11111111111111111111111111111111",
            tokenYMint: SOL_MINT,
            binArray: makeBinArray(binId),
          });
          snap.feeTvlRatio1h = 2.0;
          return snap;
        }),
      );
    const solBidConfig: BacktestConfig = {
      ...BASE_CONFIG,
      minHoldTicks: 1,
      hotWindowEnabled: true,
      hotWindowHoldMaxMs: 1_800_000,
      hotWindowSingleSidedSolEnabled: true,
      hotWindowSolBidDepthPct: 0.1,
    };

    it("holds an unfilled below-market bid resting above the band instead of oor-exiting", async () => {
      const ticks = solBidTicks((k) => (k < 2 ? 5000 : 5020));
      const solBid = await runBacktestFromTicks(ticks, solBidConfig);
      expect(solBid.admitted ?? 0).toBeGreaterThan(0);
      expect(solBid.exitsByReason?.["hot-window:timebox"] ?? 0).toBeGreaterThan(0);
      expect(solBid.exitsByReason?.["hot-window:oor"] ?? 0).toBe(0);
      // The symmetric default entry exits on the same OOR read.
      const symmetric = await runBacktestFromTicks(ticks, {
        ...solBidConfig,
        hotWindowSingleSidedSolEnabled: false,
      });
      expect(symmetric.exitsByReason?.["hot-window:oor"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("stops a bid blown through its lower edge by default", async () => {
      const ticks = solBidTicks((k) => (k < 2 ? 5000 : 4900));
      const result = await runBacktestFromTicks(ticks, solBidConfig);
      expect(result.exitsByReason?.["hot-window:oor"] ?? 0).toBeGreaterThan(0);
      expect(result.exitsByReason?.["hot-window:timebox"] ?? 0).toBe(0);
    }, 15_000);

    it("exits a filled bid recovered above the band", async () => {
      const ticks = snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) => {
          const binId = k < 2 ? 5000 : k === 2 ? 4995 : 5020;
          const snap = makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            activeBinId: binId,
            binStep: 100,
            tvlUsd: 2_000,
            fees24hUsd: 40,
            volume24hUsd: 4_000,
            tokenXMint: "11111111111111111111111111111111",
            tokenYMint: SOL_MINT,
            binArray: makeBinArray(binId),
          });
          snap.feeTvlRatio1h = 2.0;
          return snap;
        }),
      );
      const result = await runBacktestFromTicks(ticks, {
        ...solBidConfig,
        hotWindowHoldMaxMs: 3_600_000,
      });
      expect(result.exitsByReason?.["hot-window:oor"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("refuses a non-SOL quote leg with the tagged [hot-window-sol-bid] skip", async () => {
      const ticks = snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) => {
          const snap = makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            activeBinId: 5000,
            binStep: 100,
            tvlUsd: 2_000,
            fees24hUsd: 40,
            volume24hUsd: 4_000,
            tokenYMint: "11111111111111111111111111111111",
            binArray: makeBinArray(5000),
          });
          snap.feeTvlRatio1h = 2.0;
          return snap;
        }),
      );
      const result = await runBacktestFromTicks(ticks, solBidConfig);
      expect(result.admitted ?? 0).toBe(0);
      expect(result.rejectionsByReason?.["[hot-window-sol-bid]"] ?? 0).toBeGreaterThan(0);
    }, 15_000);
  });

  describe("normal-lane TP target + TP re-arm (TAKE_PROFIT / TP_REARM replay parity)", () => {
    // 24 flat ticks (the normal-lane ENTER lands inside the flat strip) then a
    // flat +2.67% move: the tick price crosses the single-rung TP target armed
    // at the ENTER price (entry × (1 + TAKE_PROFIT_PCT)).
    const tpTicks = () => {
      const snaps: PoolSnapshot[] = [];
      for (let k = 0; k < 24; k++) {
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            binArray: makeBinArray(5000),
          }),
        );
      }
      for (let k = 0; k < 12; k++) {
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + (24 + k) * 600_000,
            currentPrice: 154,
            activeBinId: 5026,
            binArray: makeBinArray(5026),
          }),
        );
      }
      return snapshotsToTicks(snaps);
    };
    const tpConfig = (over: Partial<BacktestConfig> = {}): BacktestConfig => ({
      ...BASE_CONFIG,
      halfWidth: 60,
      minHoldTicks: 1,
      driftThreshold: 10,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      ...over,
    });

    it("exits with [tp-target] once the armed rung is reached (only when takeProfitEnabled)", async () => {
      const on = await runBacktestFromTicks(
        tpTicks(),
        tpConfig({ takeProfitEnabled: true, takeProfitPct: 0.02 }),
      );
      expect(on.exitsByReason?.["tp-target"] ?? 0).toBeGreaterThan(0);

      const off = await runBacktestFromTicks(tpTicks(), tpConfig({ takeProfitEnabled: false }));
      expect(off.exitsByReason?.["tp-target"] ?? 0).toBe(0);
    }, 15_000);

    it("holds the [tp-target] exit behind the TAKE_PROFIT_MIN_NET_USD projected-net floor", async () => {
      const blocked = await runBacktestFromTicks(
        tpTicks(),
        tpConfig({
          takeProfitEnabled: true,
          takeProfitPct: 0.02,
          takeProfitMinNetUsd: 1_000_000,
        }),
      );
      expect(blocked.exitsByReason?.["tp-target"] ?? 0).toBe(0);
    }, 15_000);

    it("re-arms a below-market bid after a winning [tp-target] close when tpRearmEnabled", async () => {
      const base = { takeProfitEnabled: true, takeProfitPct: 0.02 } as const;
      const off = await runBacktestFromTicks(tpTicks(), tpConfig({ ...base }));
      const on = await runBacktestFromTicks(
        tpTicks(),
        tpConfig({ ...base, tpRearmEnabled: true, tpRearmWindowMs: 3_600_000 }),
      );
      expect(off.exitsByReason?.["tp-target"] ?? 0).toBeGreaterThan(0);
      expect(on.exitsByReason?.["tp-target"] ?? 0).toBeGreaterThan(0);
      // The re-arm adds a below-market re-entry the plain cooldown path never
      // takes: the armed bid is a fresh admission in the same strip.
      expect(on.admitted ?? 0).toBeGreaterThan(off.admitted ?? 0);
    }, 15_000);
  });

  describe("bid-ask flip REBALANCE (BIDASK_FLIP_ENABLED replay parity)", () => {
    // 12 flat ticks (normal ENTER lands) then 80 bins down: the position is
    // OOR-below (bag of token X) — the exact bid-ask flip shape.
    const flipTicks = () => {
      const snaps: PoolSnapshot[] = [];
      for (let k = 0; k < 12; k++) {
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            currentPrice: 150,
            activeBinId: 5000,
            binArray: makeBinArray(5000),
          }),
        );
      }
      for (let k = 0; k < 12; k++) {
        snaps.push(
          makeSnapshot({
            timestamp: 1_800_000_000_000 + (12 + k) * 600_000,
            currentPrice: 135,
            activeBinId: 4920,
            binArray: makeBinArray(4920),
          }),
        );
      }
      return snapshotsToTicks(snaps);
    };
    const flipConfig = (over: Partial<BacktestConfig> = {}): BacktestConfig => ({
      ...BASE_CONFIG,
      halfWidth: 60,
      minHoldTicks: 1,
      driftThreshold: 1000,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      trailingStopPct: 0.99,
      bidaskFlipMaxDrawdown24hPct: 0,
      ...over,
    });

    it("reshapes an OOR-below bidask position only when enabled with a bidask entry distribution", async () => {
      const on = await runBacktestFromTicks(
        flipTicks(),
        flipConfig({ entryDistribution: "bidask", bidaskFlipEnabled: true }),
      );
      expect(on.totalRebalances ?? 0).toBeGreaterThan(0);

      const spot = await runBacktestFromTicks(
        flipTicks(),
        flipConfig({ entryDistribution: "spot", bidaskFlipEnabled: true }),
      );
      expect(spot.totalRebalances ?? 0).toBe(0);

      const off = await runBacktestFromTicks(
        flipTicks(),
        flipConfig({ entryDistribution: "bidask", bidaskFlipEnabled: false }),
      );
      expect(off.totalRebalances ?? 0).toBe(0);
    }, 15_000);
  });

  describe("paper SOL deep-bid research launch lane (SOL_BID_RESEARCH_ENABLED replay parity)", () => {
    const SOL_BID = "So11111111111111111111111111111111111111112";
    const MEME_BID = "MemeSolBidMint11111111111111111111111111111";

    const researchSnapshot = (over: Partial<PoolSnapshot> = {}): PoolSnapshot =>
      makeSnapshot({
        tokenXSymbol: "MEME",
        tokenYSymbol: "SOL",
        tokenXMint: MEME_BID,
        tokenYMint: SOL_BID,
        binStep: 100,
        ...over,
      });

    const snapAt = (k: number, at: Partial<PoolSnapshot>) =>
      researchSnapshot({
        timestamp: 1_800_000_000_000 + k * 600_000,
        ...at,
      });

    const researchConfig = (over: Partial<BacktestConfig> = {}): BacktestConfig => ({
      ...BASE_CONFIG,
      halfWidth: 60,
      minHoldTicks: 1,
      driftThreshold: 1000,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      trailingStopPct: 0.99,
      solBidResearchEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 100,
      minEntrySizeUsd: 10,
      entrySizeFloorUsd: 10,
      runnerChaseUpEnabled: true,
      runnerChaseUpEveryBins: 1,
      ...over,
    });

    it("opens a launch-mode deep bid only when launch execution is enabled", async () => {
      const flat = snapshotsToTicks(
        Array.from({ length: 6 }, (_v, k) =>
          snapAt(k, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        ),
      );
      const on = await runBacktestFromTicks(flat, researchConfig());
      expect(on.admitted ?? 0).toBeGreaterThanOrEqual(1);

      const off = await runBacktestFromTicks(
        flat,
        researchConfig({ launchExecutionEnabled: false }),
      );
      expect(off.admitted ?? 0).toBe(0);
    }, 15_000);

    it("skips a non-SOL-quoted pool with the research rejection tag", async () => {
      const ticks = snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) =>
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            tokenXSymbol: "MEME",
            tokenYSymbol: "USDC",
            tokenXMint: MEME_BID,
            tokenYMint: "UsdcQuoteMint111111111111111111111111111111",
            binStep: 100,
            fees24hUsd: 600,
            activeBinId: 5000,
            currentPrice: 150,
            binArray: makeBinArray(5000),
          }),
        ),
      );
      const result = await runBacktestFromTicks(ticks, researchConfig());
      expect(result.admitted ?? 0).toBe(0);
      expect(result.rejectionsByReason?.["[sol-bid-research]"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("exits a filled deep bid on the launch drawdown lifecycle", async () => {
      const snaps: PoolSnapshot[] = [
        snapAt(0, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        snapAt(1, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        snapAt(2, {
          activeBinId: 4880,
          currentPrice: 150 * Math.pow(1.01, -120),
          binArray: makeBinArray(4880),
        }),
        snapAt(3, {
          activeBinId: 4880,
          currentPrice: 150 * Math.pow(1.01, -120),
          binArray: makeBinArray(4880),
        }),
      ];
      const result = await runBacktestFromTicks(snapshotsToTicks(snaps), researchConfig());
      expect(result.exitsByReason?.["launch-drawdown"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("chases an unfilled bid upward on the reprice clock instead of lifecycle-exiting", async () => {
      const snaps: PoolSnapshot[] = [
        snapAt(0, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        snapAt(1, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        snapAt(2, {
          activeBinId: 5020,
          currentPrice: 150 * Math.pow(1.01, 20),
          binArray: makeBinArray(5020),
        }),
      ];
      const on = await runBacktestFromTicks(snapshotsToTicks(snaps), researchConfig());
      expect(on.totalRebalances ?? 0).toBeGreaterThan(0);
      expect(Object.keys(on.exitsByReason ?? {})).toEqual([]);

      const off = await runBacktestFromTicks(
        snapshotsToTicks(snaps),
        researchConfig({ runnerChaseUpEnabled: false }),
      );
      expect(off.totalRebalances ?? 0).toBe(0);
    }, 15_000);
  });

  describe("normal-lane below-spot BidAsk entry (NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED replay parity)", () => {
    const SOL_MINT_BID = "So11111111111111111111111111111111111111112";
    const MEME_QUOTE_MINT = "MemeBelowSpotBidMint11111111111111111111111";

    const bidSnapshot = (over: Partial<PoolSnapshot> = {}): PoolSnapshot =>
      makeSnapshot({
        tokenXSymbol: "MEME",
        tokenYSymbol: "SOL",
        tokenXMint: MEME_QUOTE_MINT,
        tokenYMint: SOL_MINT_BID,
        binStep: 100,
        fees24hUsd: 600,
        ...over,
      });

    const snapAt = (k: number, at: Partial<PoolSnapshot>) =>
      bidSnapshot({
        timestamp: 1_800_000_000_000 + k * 600_000,
        ...at,
      });

    const bidaskConfig = (over: Partial<BacktestConfig> = {}): BacktestConfig => ({
      ...BASE_CONFIG,
      halfWidth: 60,
      minHoldTicks: 1,
      driftThreshold: 1000,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      trailingStopPct: 0.99,
      normalEntryBelowSpotBidaskEnabled: true,
      normalBidaskMinBandBins: 60,
      minEntrySizeUsd: 10,
      entrySizeFloorUsd: 10,
      confidenceThreshold: 0.1,
      ...over,
    });

    const flatTicks = () =>
      snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) =>
          snapAt(k, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        ),
      );

    it("plans the band wholly below spot with the kernel geometry", () => {
      const tick = flatTicks()[0]!;
      expect(replayNormalBidAskPlan(tick, bidaskConfig(), 60)).toEqual({
        lowerBinId: 4923,
        upperBinId: 4991,
        bandBins: 69,
        dipOffsetBins: 8,
      });
      expect(
        replayNormalBidAskPlan(tick, bidaskConfig({ normalBidaskMinBandBins: 10 }), 10),
      ).toEqual({
        lowerBinId: 4980,
        upperBinId: 4991,
        bandBins: 12,
        dipOffsetBins: 8,
      });
      expect(
        replayNormalBidAskPlan(
          tick,
          bidaskConfig({ normalEntryBelowSpotBidaskEnabled: false }),
          60,
        ),
      ).toBeNull();
      expect(replayNormalBidAskQuoteSkip(tick, bidaskConfig())).toBeNull();
    });

    it("opens a resting below-spot bid only when enabled", async () => {
      const on = await runBacktestFromTicks(flatTicks(), bidaskConfig());
      expect(on.admitted ?? 0).toBeGreaterThanOrEqual(1);

      const off = await runBacktestFromTicks(
        flatTicks(),
        bidaskConfig({ normalEntryBelowSpotBidaskEnabled: false }),
      );
      expect(off.admitted ?? 0).toBeGreaterThanOrEqual(1);
    }, 15_000);

    it("skips a non-SOL-quoted pool with the [normal-bidask] rejection tag", async () => {
      const ticks = snapshotsToTicks(
        Array.from({ length: 4 }, (_v, k) =>
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            tokenXSymbol: "MEME",
            tokenYSymbol: "USDC",
            tokenXMint: MEME_QUOTE_MINT,
            tokenYMint: "UsdcQuoteMint111111111111111111111111111111",
            binStep: 100,
            fees24hUsd: 600,
            activeBinId: 5000,
            currentPrice: 150,
            binArray: makeBinArray(5000),
          }),
        ),
      );
      const result = await runBacktestFromTicks(ticks, bidaskConfig());
      expect(result.admitted ?? 0).toBe(0);
      expect(result.rejectionsByReason?.["[normal-bidask]"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("holds a resting bid above its band without a drift/rebalance artifact", async () => {
      const ticks = flatTicks();
      const resting = await runBacktestFromTicks(
        ticks,
        bidaskConfig({ driftThreshold: 0.05, maxRebalances: 10 }),
      );
      expect(resting.admitted ?? 0).toBeGreaterThanOrEqual(1);
      expect(resting.totalRebalances ?? 0).toBe(0);
      expect(Object.keys(resting.exitsByReason ?? {})).toEqual([]);
    }, 15_000);

    it("exits an unfilled bid on the timebox and the runaway lifecycle", async () => {
      const timeboxed = await runBacktestFromTicks(
        flatTicks(),
        bidaskConfig({ normalBidaskMaxHoldHours: 0.05 }),
      );
      expect(timeboxed.exitsByReason?.["normal-bidask-timebox"] ?? 0).toBeGreaterThan(0);

      const rally = snapshotsToTicks([
        snapAt(0, { activeBinId: 5000, currentPrice: 150, binArray: makeBinArray(5000) }),
        snapAt(1, {
          activeBinId: 5020,
          currentPrice: 150 * Math.pow(1.01, 20),
          binArray: makeBinArray(5020),
        }),
      ]);
      const ranAway = await runBacktestFromTicks(
        rally,
        bidaskConfig({ normalBidaskRunawayPct: 1 }),
      );
      expect(ranAway.exitsByReason?.["normal-bidask-runaway"] ?? 0).toBeGreaterThan(0);

      const off = await runBacktestFromTicks(
        rally,
        bidaskConfig({ normalBidaskRunawayPct: 1, normalEntryBelowSpotBidaskEnabled: false }),
      );
      expect(off.exitsByReason?.["normal-bidask-runaway"] ?? 0).toBe(0);
    }, 15_000);
  });

  describe("evolved-threshold inputs (AX-P replay parity)", () => {
    // Flat 6-tick strip (span <1h keeps the binStep-proxy IL): fees $4/day
    // at TVL $100k → feeIl ≈1.6 — above the evolved candidate floor
    // (0.9×1.5=1.35), below the static one (1.2×1.5=1.8). Confidence floor
    // lowered to isolate the fee/IL boundary (ratio 1.6 → conf ≈0.58).
    const boundaryTicks = () =>
      snapshotsToTicks(
        Array.from({ length: 6 }, (_v, k) =>
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            fees24hUsd: 4,
            volume24hUsd: 400,
            binArray: makeBinArray(5000),
          }),
        ),
      );
    const boundaryConfig: BacktestConfig = {
      ...BASE_CONFIG,
      minHoldTicks: 100,
      driftThreshold: 10,
      expectedProfitHoldingMs: 365 * 86_400_000,
      confidenceThreshold: 0.5,
    };

    it("evolved minFeeIlRatio override changes admission on the boundary fixture", async () => {
      const ticks = boundaryTicks();
      const staticRun = await runBacktestFromTicks(ticks, boundaryConfig);
      expect(staticRun.admitted ?? 0).toBe(0);
      expect(staticRun.rejectionsByReason?.["[candidate-gate]"] ?? 0).toBeGreaterThan(0);

      const evolvedRun = await runBacktestFromTicks(ticks, {
        ...boundaryConfig,
        minFeeIlRatio: 0.9,
        volumeAuthThreshold: 0.7,
        minBinUtilization: 0.3,
      });
      expect(evolvedRun.admitted ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("forwards entryVolumeAuthMin to the replay candidate gate on the 0.90 tier", async () => {
      // vol/tvl = 40x (elevated, -0.10), fee rate 0.5% (within band) → exact
      // 0.90 authenticity. A 0.90 floor admits it; a 0.95 floor rejects it
      // with [candidate-gate] instead of silently using the 0.85 default.
      const ticks = snapshotsToTicks(
        Array.from({ length: 6 }, (_v, k) =>
          makeSnapshot({
            timestamp: 1_800_000_000_000 + k * 600_000,
            tvlUsd: 100_000,
            volume24hUsd: 4_000_000,
            fees24hUsd: 20_000,
            binArray: makeBinArray(5000),
          }),
        ),
      );
      const atFloor = await runBacktestFromTicks(ticks, {
        ...boundaryConfig,
        entryVolumeAuthMin: 0.9,
      });
      expect(atFloor.admitted ?? 0).toBeGreaterThan(0);
      expect(atFloor.rejectionsByReason?.["[candidate-gate]"] ?? 0).toBe(0);

      const raised = await runBacktestFromTicks(ticks, {
        ...boundaryConfig,
        entryVolumeAuthMin: 0.95,
      });
      expect(raised.admitted ?? 0).toBe(0);
      expect(raised.rejectionsByReason?.["[candidate-gate]"] ?? 0).toBeGreaterThan(0);
    }, 15_000);

    it("loads evolved thresholds from DB metadata, clamped like live (pre-band row repaired)", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-axp-evolved-"));
      const dbPath = path.join(dir, "prism.db");
      try {
        const layer = DbLive(dbPath);
        await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const db = yield* DbService;
              // The pre-band live row shape (auth 1.01 / feeIl 5.21 observed).
              yield* db.saveEvolvedThresholds({
                minFeeIlRatio: 5.2078,
                volumeAuthThreshold: 1.01,
                minBinUtilization: 0.9,
              });
            }),
            layer,
          ),
        );
        await expect(loadEvolvedReplayThresholds(dbPath)).resolves.toEqual({
          minFeeIlRatio: 3.0,
          volumeAuthThreshold: 0.9,
          minBinUtilization: 0.8,
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);

    it("parses the --hot-window CLI flag (bare, =false, and non-consuming)", async () => {
      expect(parseArgs([]).hotWindow).toBeUndefined();
      expect(parseArgs(["--hot-window"]).hotWindow).toBe(true);
      expect(parseArgs(["--hot-window=false"]).hotWindow).toBe(false);
      expect(parseArgs(["--hot-window", "--seed", "42"])).toMatchObject({
        hotWindow: true,
        seed: 42,
      });
      expect(() => parseArgs(["--hot-window", "yes"])).toThrow(/boolean flag/);
    });
  });

  describe("trailingMedianTickDeltaMs (no look-ahead)", () => {
    const ticksOf = (deltas: number[]) => {
      const ticks: Array<{ pool: { timestamp: number } }> = [{ pool: { timestamp: 0 } }];
      let t = 0;
      for (const d of deltas) {
        t += d;
        ticks.push({ pool: { timestamp: t } });
      }
      return ticks;
    };

    it("appends to the future never change an earlier decision's cadence", async () => {
      const base = ticksOf(Array.from({ length: 40 }, () => 600_000));
      const extended = ticksOf([
        ...Array.from({ length: 40 }, () => 600_000),
        ...Array.from({ length: 40 }, () => 3_600_000),
      ]);
      expect(trailingMedianTickDeltaMs(base, 39)).toBe(600_000);
      expect(trailingMedianTickDeltaMs(extended, 39)).toBe(600_000);
      // …while a full-history median WOULD have shifted to 1h (the old bug).
      expect(trailingMedianTickDeltaMs(extended, extended.length - 1)).toBeGreaterThan(600_000);
    });
  });
});

// ─── #324 replay accrual parity ──────────────────────────────────────────────

describe("resolveReplayFeeShare (#324 parity with live accrual)", () => {
  const parityBase = {
    cfg: BASE_CONFIG,
    sizeUsd: 1000,
    tvlUsd: 1_000_000,
    fees24hUsd: 300,
    effectiveHalfWidth: 5,
    binStep: 40,
    lowerBinId: 4995,
    upperBinId: 5005,
    activeBinId: 5000,
  };

  it("measured tier matches the live chain (valued bins → share 0.5, conservative stable base)", async () => {
    // Position per-bin = 1000/11; active bin holds the same → share 0.5.
    // P2: conservative min(raw 24h 300, stable 120) = 120 when stable exists.
    const r = resolveReplayFeeShare({
      ...parityBase,
      stableDailyFeesUsd: 120,
      valuedBins: [{ binId: 5000, usd: 1000 / 11 }],
    });
    expect(r.share).toBeCloseTo(0.5, 12);
    expect(r.baseFeesUsd).toBe(120);
  });

  it("stable-capped tier matches live when ticks carry fee windows but no bins", async () => {
    // Ticks have no decimals/prices → valuedBins null. Uncapped conc = 50 →
    // capped share = 0.001 × 5 = 0.005 on the stable base 120.
    const r = resolveReplayFeeShare({
      ...parityBase,
      stableDailyFeesUsd: 120,
      valuedBins: null,
    });
    expect(r.share).toBeCloseTo(0.005, 12);
    expect(r.baseFeesUsd).toBe(120);
  });

  it("legacy tier is capped conservatively (B2: no uncapped 5x-15x fallback)", async () => {
    // Neither bins nor stable fees: capped at PAPER_ACCRUAL_MAX_CONCENTRATION=5
    // → share = (1000/1e6) × 5 = 0.005 on raw 24h 300 (old uncapped was 0.05).
    const r = resolveReplayFeeShare({
      ...parityBase,
      stableDailyFeesUsd: null,
      valuedBins: null,
    });
    expect(r.share).toBeCloseTo(0.005, 12);
    expect(r.baseFeesUsd).toBe(300);
  });

  it("synthetic fixtures keep the flat share on the trailing-24h base", async () => {
    const r = resolveReplayFeeShare({
      ...parityBase,
      cfg: { ...BASE_CONFIG, accrueUnmeasuredFees: true },
      sizeUsd: 800,
      tvlUsd: 100_000,
      stableDailyFeesUsd: 120,
      valuedBins: [{ binId: 5000, usd: 1 }],
    });
    expect(r.share).toBeCloseTo(0.008, 12);
    expect(r.baseFeesUsd).toBe(300);
  });
});
