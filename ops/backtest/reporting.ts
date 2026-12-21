/**
 * Backtest sweep reporting: limitation banners, sweep config assembly,
 * stress grid, walk-forward, and the per-pool report table.
 */
import {
  blockBootstrapNetPnlCi,
  blockBootstrapProfitFactorCi,
  buildStressGrid,
  summarizeTradeOutcomes,
  walkForwardSplit,
  type StressScenario,
} from "../../engine/fidelity-calibration.js";
import { createLogger } from "../../engine/logger.js";
import { aggregateBacktestResults, rankBacktestResults } from "./metrics.js";
import {
  createSeededRandom,
  generateMockHistory,
  loadSnapshots,
  snapshotsToTicks,
  summarizeCounts,
} from "./data.js";
import { UNMODELED_REPLAY_LANES } from "./replay-lanes.js";
import { runBacktestFromTicks } from "./simulator.js";
import type {
  BacktestConfig,
  BacktestConfigReport,
  BacktestPoolReport,
  HistoryTick,
  NamedBacktestConfig,
  StressScenarioResult,
  WalkForwardBacktest,
} from "./types.js";

const log = createLogger("Backtest");

/** Static replay-limitation banner (source-independent half). */
export function logReplayLimitations(): void {
  log.warn("═══════════════════════════════════════════════════════════════");
  log.warn("  BACKTEST LIMITATIONS — read before interpreting results");
  log.warn("═══════════════════════════════════════════════════════════════");
  log.warn("  • Replay and synthetic ticks use time-varying TVL values.");
  log.warn("    Synthetic TVL is only a quasi-constant random walk; it is not a");
  log.warn("    realistic liquidity-drain model. Replay reflects captured TVL.");
  log.warn("  • Replay uses the shared risk kernel for ENTER sizing, confidence,");
  log.warn("    allocation, and trailing-stop EXIT decisions.");
  log.warn("    Live-only effects remain unavailable: memory retrieval/persistence,");
  log.warn("    agent proposals, gas/recovery gates, and on-chain execution.");
  log.warn("  • Each pool runs independently with $10K. Total PnL is the");
  log.warn("    sum of 6 independent portfolios ($60K deployed, not $10K).");
  log.warn("  • Rotation exits are NOT modeled (AX-P): live rotation compares");
  log.warn("    NET APR across held positions portfolio-wide and frees a slot");
  log.warn("    for another pool — no cross-pool state exists in this per-pool");
  log.warn("    driver to compare or free. Replay calibration is a local exercise.");
  log.warn("  • Hot-window lane and evolved thresholds are opt-in inputs");
  log.warn("    (--hot-window; DB evolved metadata on the replay source).");
  const unmodeledLanes = UNMODELED_REPLAY_LANES.map(
    (lane) => `${lane.label} (${lane.envVar})`,
  ).join(", ");
  log.warn(`  • Unmodeled opt-in lanes: ${unmodeledLanes}.`);
  log.warn("    Replay refuses when any of these is enabled in the loaded config");
  log.warn("    (synthetic warns and measures the baseline normal lane only);");
  log.warn("    disable the lane flags or use an isolated replay config directory.");
}

/** Synthetic-source half of the banner; silent for replay runs. */
export function logSyntheticLimitations(
  source: "synthetic" | "replay",
  seeds: ReadonlyArray<number> | undefined,
  seed: number | undefined,
): void {
  if (source !== "synthetic") return;
  log.warn("  • Synthetic TVL is quasi-constant (tvl *= 1±1% per tick) and");
  log.warn("    synthetic bins use random liquiditySupply so binUtil=1.0 always.");
  log.warn("    The binUtil gate never rejects; TVL-dependent gates see no real");
  log.warn("    drain. Results are a LOWER-BOUND STRESS TEST only — not a");
  log.warn("    realistic PnL / Sharpe / win-rate estimate.");
  if (seeds !== undefined) {
    log.warn(
      `    Synthetic randomness is deterministic across ${seeds.length} seeds: ${seeds.join(",")}.`,
    );
  } else if (seed === undefined) {
    log.warn("    Synthetic randomness is unseeded and therefore non-reproducible.");
  } else {
    log.warn(`    Synthetic randomness is deterministic with seed ${seed}.`);
  }
  log.warn("    See generateMockHistory comment for the synthetic model.");
}

function costOrZero(value: number | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Execution-cost line of the banner. */
export function logExecutionCostWarning(
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
): void {
  if (entryCostBps === undefined && exitCostBps === undefined && fixedActionCostUsd === undefined) {
    log.warn(
      "  • Execution costs: modeled paper close costs by default " +
        "(pass --exit-cost-bps/--fixed-action-cost-usd for explicit bps).",
    );
    return;
  }
  const entry = costOrZero(entryCostBps);
  const exit = costOrZero(exitCostBps);
  const fixed = costOrZero(fixedActionCostUsd);
  if (entry > 0 || exit > 0 || fixed > 0) {
    log.warn(
      `  • Execution costs: entry=${entry}bps, exit=${exit}bps, ` +
        `fixed=${fixed.toFixed(2)} USD/action.`,
    );
  }
}

/** Fee-dilution line of the banner; silent when the model is off. */
export function logFeeDilutionWarning(feeShareDilutionRefWidth: number | undefined): void {
  if (feeShareDilutionRefWidth !== undefined && feeShareDilutionRefWidth > 0) {
    log.warn(
      `  • Fee-share dilution enabled with reference width ${feeShareDilutionRefWidth} bins.`,
    );
  }
}

/** One sweep config plus the run's execution-cost overrides. */
function withBacktestExecutionCosts(
  cfg: BacktestConfig,
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
  feeShareDilutionRefWidth: number | undefined,
  trailingStopPct?: number,
  trailingStopConfirmCycles?: number,
): BacktestConfig {
  const out: BacktestConfig = { ...cfg };
  if (entryCostBps !== undefined) out.entryCostBps = entryCostBps;
  if (exitCostBps !== undefined) out.exitCostBps = exitCostBps;
  if (fixedActionCostUsd !== undefined) out.fixedActionCostUsd = fixedActionCostUsd;
  if (feeShareDilutionRefWidth !== undefined) {
    out.feeShareDilutionRefWidth = feeShareDilutionRefWidth;
  }
  if (trailingStopPct !== undefined) {
    out.trailingStopPct = trailingStopPct;
  }
  if (trailingStopConfirmCycles !== undefined) {
    out.trailingStopConfirmCycles = trailingStopConfirmCycles;
  }
  return out;
}

/** The four sweep configurations with the run's execution costs applied. */
export function buildBacktestConfigs(
  tolerateEmptyBins: boolean,
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
  feeShareDilutionRefWidth: number | undefined,
  trailingStopPct?: number,
  trailingStopConfirmCycles?: number,
): ReadonlyArray<NamedBacktestConfig> {
  const base: ReadonlyArray<NamedBacktestConfig> = [
    {
      name: "C1-conservative",
      cfg: {
        halfWidth: 100,
        driftThreshold: 0.75,
        minHoldTicks: 144,
        minNetBenefitUsd: 15,
        maxRebalances: 20,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C2-balanced",
      cfg: {
        halfWidth: 80,
        driftThreshold: 0.65,
        minHoldTicks: 72,
        minNetBenefitUsd: 10,
        maxRebalances: 30,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C3-aggressive",
      cfg: {
        halfWidth: 60,
        driftThreshold: 0.55,
        minHoldTicks: 36,
        minNetBenefitUsd: 5,
        maxRebalances: 50,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C4-wide-patient",
      cfg: {
        halfWidth: 100,
        driftThreshold: 0.8,
        minHoldTicks: 288,
        minNetBenefitUsd: 25,
        maxRebalances: 10,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
  ];
  return base.map(({ name, cfg }) => ({
    name,
    cfg: withBacktestExecutionCosts(
      cfg,
      entryCostBps,
      exitCostBps,
      fixedActionCostUsd,
      feeShareDilutionRefWidth,
      trailingStopPct,
      trailingStopConfirmCycles,
    ),
  }));
}

/** Deterministic randomness for one synthetic run: PRNG plus time anchor. */
function resolveSyntheticRandomness(seed: number | undefined): readonly [() => number, number] {
  if (seed === undefined) return [Math.random, Date.now()];
  return [createSeededRandom(seed), Date.UTC(2020, 0, 1)];
}

/** Multi-seed robustness sweep for one pool (synthetic source only). */
function runSeededSweep(
  poolAddress: string,
  days: number,
  seeds: ReadonlyArray<number>,
  configs: ReadonlyArray<NamedBacktestConfig>,
): void {
  const endMs = Date.UTC(2020, 0, 1);
  const seededResults = seeds.flatMap((seed) => {
    const ticks = generateMockHistory(poolAddress, days, 100_000, createSeededRandom(seed), endMs);
    return configs.map(({ name, cfg }) => {
      // Synthetic fixtures accrue their modeled fees by design (see
      // accrueUnmeasuredFees) — parity rules apply to replay ticks only.
      const result = runBacktestFromTicks(ticks, { ...cfg, accrueUnmeasuredFees: true });
      return { name, seed, result, passiveBenchmarks: result.passiveBenchmarks };
    });
  });
  const aggregates = aggregateBacktestResults(seededResults);
  const table = aggregates.map((summary) => ({
    Config: summary.name,
    Seeds: summary.seedCount,
    "Mean Net PnL": `$${summary.meanNetPnlUsd.toFixed(0)}`,
    "Net PnL σ": `$${summary.netPnlStdDevUsd.toFixed(0)}`,
    "Net PnL Range": `$${summary.minNetPnlUsd.toFixed(0)}..$${summary.maxNetPnlUsd.toFixed(0)}`,
    "Mean Win %": `${(summary.meanWinRate * 100).toFixed(0)}%`,
    "Win % σ": `${(summary.winRateStdDev * 100).toFixed(1)}pp`,
    "Win % Range": `${(summary.minWinRate * 100).toFixed(0)}..${(summary.maxWinRate * 100).toFixed(0)}%`,
    Profitable: `${summary.profitableRuns}/${summary.seedCount}`,
  }));
  log.info(`Synthetic robustness sweep: ${JSON.stringify(table)}`);
}

/** Ticks for one pool: synthetic strip or DB replay (null = no snapshots). */
async function loadBacktestTicks(
  poolAddress: string,
  source: "synthetic" | "replay",
  days: number,
  dbPath: string,
  seed: number | undefined,
  jsonMode = false,
): Promise<HistoryTick[] | null> {
  if (source === "synthetic") {
    const [random, endMs] = resolveSyntheticRandomness(seed);
    const ticks = generateMockHistory(poolAddress, days, 100_000, random, endMs);
    if (!jsonMode && seed !== undefined) {
      log.info(`  synthetic seed=${seed}`);
    }
    return ticks;
  }

  const snaps = await loadSnapshots(dbPath, poolAddress, Date.now(), days);
  if (snaps.length === 0) {
    if (!jsonMode) {
      log.info(
        `  no snapshots for ${poolAddress} in last ${days}d (db=${dbPath}). ` +
          `Did you run the agent with ENABLE_SNAPSHOT_CAPTURE=true?`,
      );
    }
    return null;
  }
  const ticks = snapshotsToTicks(snaps);
  if (!jsonMode) log.info(`  loaded ${snaps.length} snapshots from ${dbPath}`);
  return ticks;
}

/** B10: run the full 3×3 slippage × fee-haircut stress grid on one config. */
export function runStressGrid(
  ticks: ReadonlyArray<HistoryTick>,
  cfg: BacktestConfig,
  scenarios: ReadonlyArray<StressScenario> = buildStressGrid(),
): ReadonlyArray<StressScenarioResult> {
  if (ticks.length === 0) return [];
  return scenarios.map((scenario) => {
    const result = runBacktestFromTicks(ticks, {
      ...cfg,
      slippageMultiplier: scenario.slippageMultiplier,
      feeHaircutPct: scenario.feeHaircutPct,
    });
    return {
      scenario,
      netPnlUsd: result.netPnlUsd,
      totalFeesUsd: result.totalFeesUsd,
      profitFactor: summarizeTradeOutcomes(result.tradePnls).profitFactor,
    };
  });
}

/**
 * B6: walk-forward evaluation with NO lookahead — config selection happens
 * strictly on the chronological train split; the winning config is frozen and
 * evaluated once on the held-out test split.
 */
export function runWalkForwardBacktest(
  ticks: ReadonlyArray<HistoryTick>,
  configs: ReadonlyArray<{ readonly name: string; readonly cfg: BacktestConfig }>,
  trainRatio = 0.7,
): WalkForwardBacktest {
  const split = walkForwardSplit(ticks, trainRatio);
  if (configs.length === 0) {
    return {
      splitIndex: split.splitIndex,
      trainTicks: split.train.length,
      testTicks: split.test.length,
      selectedConfig: "",
      trainResult: null,
      testResult: null,
    };
  }
  const trainRuns =
    split.train.length > 0
      ? configs.map(({ name, cfg }) => ({
          name,
          cfg,
          result: runBacktestFromTicks(split.train, cfg),
        }))
      : [];
  const ranked = rankBacktestResults(
    trainRuns.map(({ name, result }) => ({
      name,
      result,
      passiveBenchmarks: result.passiveBenchmarks,
    })),
  );
  const bestName = ranked[0]?.name ?? configs[0]!.name;
  const best = configs.find((c) => c.name === bestName) ?? configs[0]!;
  const trainRun = trainRuns.find((r) => r.name === bestName);
  const testResult = split.test.length > 0 ? runBacktestFromTicks(split.test, best.cfg) : null;
  return {
    splitIndex: split.splitIndex,
    trainTicks: split.train.length,
    testTicks: split.test.length,
    selectedConfig: bestName,
    trainResult: trainRun?.result ?? null,
    testResult,
  };
}

/** Full sweep for one pool: load ticks, run every config, log the table. */
// oxlint-disable-next-line complexity -- CLI reporting orchestrates table/CI/stress/walk-forward output.
export async function processBacktestPool(
  poolAddress: string,
  source: "synthetic" | "replay",
  days: number,
  dbPath: string,
  seeds: ReadonlyArray<number> | undefined,
  seed: number | undefined,
  configs: ReadonlyArray<NamedBacktestConfig>,
  jsonMode = false,
): Promise<BacktestPoolReport | null> {
  if (!jsonMode) log.info(`\n=== Pool: ${poolAddress} (source=${source}, days=${days}) ===\n`);
  if (source === "synthetic" && seeds !== undefined) {
    runSeededSweep(poolAddress, days, seeds, configs);
    return null;
  }
  const ticks = await loadBacktestTicks(poolAddress, source, days, dbPath, seed, jsonMode);
  if (ticks === null) return null;
  const effectiveConfigs = configs.map(({ name, cfg }) => ({
    name,
    cfg: source === "synthetic" ? { ...cfg, accrueUnmeasuredFees: true } : cfg,
  }));
  const results = effectiveConfigs.map(({ name, cfg }) => {
    const result = runBacktestFromTicks(ticks, cfg);
    return { name, cfg, result };
  });
  const table = results.map(({ name, result: r }) => ({
    Config: name,
    "Net PnL": `$${r.netPnlUsd.toFixed(0)}`,
    Fees: `$${r.totalFeesUsd.toFixed(0)}`,
    IL: `$${r.totalIlUsd.toFixed(0)}`,
    Rebal: r.totalRebalances,
    "Win %": `${(r.winRate * 100).toFixed(0)}%`,
    Sharpe: r.sharpeRatio.toFixed(2),
    Admits: `${r.admitted ?? 0}/${r.enterAttempts ?? 0}`,
    Rejects: summarizeCounts(r.rejectionsByReason),
    "Exit WR": summarizeCounts(r.winrateByExitReason, (v) => `${(v * 100).toFixed(0)}%`),
    "Hold(h)": summarizeCounts(r.avgHoldHoursByExitReason, (v) => v.toFixed(1)),
  }));
  if (!jsonMode) log.info(`Results table: ${JSON.stringify(table)}`);
  const configReports: BacktestConfigReport[] = results.map(({ name, cfg, result }) => {
    const netPnlCi = blockBootstrapNetPnlCi(result.tradePnls);
    const profitFactorCi = blockBootstrapProfitFactorCi(result.tradePnls);
    const stressGrid = runStressGrid(ticks, cfg);
    if (!jsonMode) {
      log.info(`Pnl decomposition [${name}]: ${JSON.stringify(result.pnlDecomposition)}`);
      log.info(
        `Bootstrap 95% CI [${name}]: netPnl=$${fmtMetric(netPnlCi.point)} [${fmtMetric(netPnlCi.low)}, ${fmtMetric(netPnlCi.high)}]; PF=${fmtMetric(profitFactorCi.point)} [${fmtMetric(profitFactorCi.low)}, ${fmtMetric(profitFactorCi.high)}]`,
      );
    }
    return {
      name,
      result,
      netPnlCi,
      profitFactorCi,
      stressGrid,
    };
  });
  const walkForward =
    ticks.length >= 2
      ? runWalkForwardBacktest(
          ticks,
          effectiveConfigs.map(({ name, cfg }) => ({ name, cfg })),
        )
      : null;
  if (walkForward !== null && !jsonMode) {
    log.info(
      `Walk-forward (no-lookahead): selected=${walkForward.selectedConfig} ` +
        `split=${walkForward.splitIndex} trainTicks=${walkForward.trainTicks} testTicks=${walkForward.testTicks}`,
    );
    if (walkForward.trainResult !== null && walkForward.testResult !== null) {
      log.info(
        `Walk-forward OOS result: ${JSON.stringify({
          Config: walkForward.selectedConfig,
          "Train Net PnL": `$${walkForward.trainResult.netPnlUsd.toFixed(0)}`,
          "OOS Net PnL": `$${walkForward.testResult.netPnlUsd.toFixed(0)}`,
          "OOS Win %": `${(walkForward.testResult.winRate * 100).toFixed(0)}%`,
          "OOS Sharpe": walkForward.testResult.sharpeRatio.toFixed(2),
        })}`,
      );
    }
  }
  const [best] = rankBacktestResults(
    results.map(({ name, result }) => ({
      name,
      result,
      passiveBenchmarks: result.passiveBenchmarks,
    })),
  );
  if (!best) throw new Error(`No backtest result for ${poolAddress}`);
  const bestReport = configReports.find((c) => c.name === best.name);
  if (!jsonMode) {
    log.info("Best config", {
      pool: poolAddress,
      config: best.name,
      netPnlUsd: best.result.netPnlUsd.toFixed(2),
      winRate: (best.result.winRate * 100).toFixed(1) + "%",
      rebalances: best.result.totalRebalances,
    });
    log.info(`  Best: ${best.name} (net=$${best.result.netPnlUsd.toFixed(0)})`);
    if (bestReport !== undefined) {
      log.info(`Stress grid [${best.name}]: ${JSON.stringify(bestReport.stressGrid)}`);
    }
  }
  return {
    poolAddress,
    source,
    days,
    tickCount: ticks.length,
    configs: configReports,
    walkForward,
    bestConfig: best.name,
  };
}

function fmtMetric(value: number | null): string {
  return value == null ? "n/a" : value.toFixed(2);
}
