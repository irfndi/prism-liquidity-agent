/**
 * Backtest — replays historical pool data through the DLMM strategy
 * to evaluate decision quality without spending real capital.
 *
 * Two sources:
 *   - synthetic: stochastic mock generator (stress-test baseline)
 *   - replay:    snapshots stored in SQLite by a live paper run
 *                (set ENABLE_SNAPSHOT_CAPTURE=true on the agent)
 *
 * Usage:
 *   bun run backtest                                          # default: synthetic, 7d
 *   bun run backtest -- --seed 42                             # repeatable synthetic run
 *   bun run ops/backtest.ts --days 30 --pools <addr1,addr2>
 *   bun run ops/backtest.ts --source replay --db ./prism.db
 *
 * The implementation lives under `ops/backtest/`:
 *   - `types.ts`         shared configuration/result types
 *   - `cli-args.ts`      flag parsing
 *   - `data.ts`          synthetic generator + snapshot replay loader
 *   - `replay-config.ts` live AppConfig defaults + evolved thresholds
 *   - `metrics.ts`       aggregation, ranking, Sharpe, fee-share resolution
 *   - `benchmarks.ts`    passive manual-LP / pair-HODL baselines
 *   - `costs.ts`         execution-reality cost model
 *   - `replay-inputs.ts` kernel input assembly (TA, maturity, expected profit)
 *   - `simulator.ts`     the replay driver (`runBacktestFromTicks`)
 *   - `reporting.ts`     sweep tables, stress grid, walk-forward
 */
import { isPaperParityProfile } from "../engine/execution-reality.js";
import { createLogger } from "../engine/logger.js";
import { parseArgs } from "./backtest/cli-args.js";
import {
  buildBacktestConfigs,
  buildBacktestSurvivorship,
  logExecutionCostWarning,
  logFeeDilutionWarning,
  logReplayLimitations,
  logSyntheticLimitations,
  processBacktestPool,
  type BacktestPoolSkip,
} from "./backtest/reporting.js";
import {
  loadEvolvedReplayThresholds,
  loadLiveBacktestConfig,
  mergeBacktestDefaults,
} from "./backtest/replay-config.js";
import { formatUnmodeledReplayLanesMessage } from "./backtest/replay-lanes.js";
import type { BacktestPoolReport } from "./backtest/types.js";

export { MAX_SYNTHETIC_SWEEP_SEEDS, parseArgs, parseSeedList } from "./backtest/cli-args.js";
export { createSeededRandom, generateMockHistory, snapshotsToTicks } from "./backtest/data.js";
export {
  backtestDefaultsFromAppConfig,
  loadEvolvedReplayThresholds,
  mergeBacktestDefaults,
  resolveReplayHotWindowConfig,
} from "./backtest/replay-config.js";
export {
  detectEnabledUnmodeledReplayLanes,
  formatUnmodeledReplayLanesMessage,
  UNMODELED_REPLAY_LANES,
  type UnmodeledReplayLane,
} from "./backtest/replay-lanes.js";
export {
  aggregateBacktestResults,
  rankBacktestResults,
  rebaseAfterEconomicRebalance,
  resolveReplayFeeShare,
  trackPositionPeak,
  trailingMedianTickDeltaMs,
  type RebalanceRebase,
} from "./backtest/metrics.js";
export { computePassiveBenchmarks } from "./backtest/benchmarks.js";
export { runBacktestFromTicks } from "./backtest/simulator.js";
import type { BacktestConfig } from "./backtest/types.js";
export { runStressGrid, runWalkForwardBacktest } from "./backtest/reporting.js";
export type {
  BacktestConfig,
  BacktestConfigReport,
  BacktestPoolReport,
  BacktestResultWithPassiveBenchmarks,
  HistoryTick,
  ManualLpBenchmark,
  NamedBacktestConfig,
  PairHodlBenchmark,
  PassiveBenchmarkConfig,
  PassiveBenchmarks,
  PassiveBenchmarksByPool,
  StressScenarioResult,
  WalkForwardBacktest,
} from "./backtest/types.js";
export type {
  BacktestSweepAggregate,
  NamedBacktestResult,
  ReplayFeeShareResolution,
  SeededBacktestResult,
} from "./backtest/metrics.js";
export {
  binRangePrices,
  clmmPositionValue,
  type BinRangePrices,
  type ClmmPositionValue,
} from "../engine/pnl.js";

const log = createLogger("Backtest");

// oxlint-disable-next-line complexity -- CLI entrypoint parses options, loads defaults, and emits human/JSON reports.
async function runBacktest(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv);

  if (!args.json) {
    logReplayLimitations();
    logSyntheticLimitations(args.source, args.seeds, args.seed);
    log.warn("  • clmmPositionValue marks price movement and token depreciation");
    log.warn("    through the range-aware LP/HODL valuation. Execution-reality");
    log.warn("    costs (entry overhead, exit shortfall/chunking, rent lock,");
    log.warn("    conditional fee conversion) are modeled by default.");
    logExecutionCostWarning(args.entryCostBps, args.exitCostBps, args.fixedActionCostUsd);
    logFeeDilutionWarning(args.feeShareDilutionRefWidth);
    log.warn("═══════════════════════════════════════════════════════════════");
  }

  // Mirror the live config-service default (BACKTEST_TOLERATE_EMPTY_BINS,
  // default true) so `bun run backtest` admits empty-bin snapshots exactly
  // like the agent's replay does.
  const tolerateEmptyBins = process.env.BACKTEST_TOLERATE_EMPTY_BINS !== "false";
  let configs = buildBacktestConfigs(
    tolerateEmptyBins,
    args.entryCostBps,
    args.exitCostBps,
    args.fixedActionCostUsd,
    args.feeShareDilutionRefWidth,
    args.trailingStopPct,
    args.trailingStopConfirmCycles,
  );
  // B4: load real AppConfig risk/range/execution parameters under explicit
  // sweep/CLI values so replay defaults cannot silently diverge from live.
  const liveConfig = await loadLiveBacktestConfig();
  const unmodeledLanesMessage = formatUnmodeledReplayLanesMessage(
    liveConfig.unmodeledLanes,
    args.source,
  );
  if (unmodeledLanesMessage !== null) {
    if (args.source === "replay") throw new Error(unmodeledLanesMessage);
    log.warn(unmodeledLanesMessage);
  }
  const liveDefaults = liveConfig.defaults;
  const parity = isPaperParityProfile({
    paperTrading: true,
    runnerSwapCostPct: liveDefaults.paperSwapCostPct,
    paperExitShortfallBps: liveDefaults.paperExitShortfallBps,
    paperRentLockLamports: liveDefaults.paperRentLockLamports,
    paperPriorityFeeUsd: liveDefaults.paperPriorityFeeUsd,
    paperUseLiveSolPrice: liveDefaults.paperUseLiveSolPrice,
    solPriceUsd: liveDefaults.solPriceUsd,
    harvestTxCostUsdEst: liveDefaults.paperTxCostUsd,
    feeCaptureHarvestCostUsd: liveDefaults.paperHarvestCostUsd,
    feeCaptureConversionCostPct: liveDefaults.paperConversionCostPct,
  });
  if (!args.json) log.warn(`  • ${parity.banner}`);
  configs = configs.map(({ name, cfg }) => ({
    name,
    cfg: mergeBacktestDefaults(cfg, liveDefaults),
  }));
  if (args.hotWindow !== undefined) {
    const hotWindowEnabled = args.hotWindow;
    configs = configs.map(({ name, cfg }) => ({
      name,
      cfg: { ...cfg, hotWindowEnabled },
    }));
  }
  // AX-X replay parity: cooldown/breaker arms. Applied AFTER the defaults
  // merge so an explicit flag always wins; absent flags leave every duration
  // at 0, i.e. the pre-parity replay behaviour.
  const cooldownOverrides: Partial<BacktestConfig> = {};
  if (args.maxPositionLossPct !== undefined) {
    cooldownOverrides.maxPositionLossPct = args.maxPositionLossPct;
  }
  if (args.lossCapCooldownMs !== undefined)
    cooldownOverrides.lossCapCooldownMs = args.lossCapCooldownMs;
  if (args.oorCooldownMs !== undefined) cooldownOverrides.oorCooldownMs = args.oorCooldownMs;
  if (args.repeatOorCooldownMs !== undefined) {
    cooldownOverrides.repeatOorCooldownMs = args.repeatOorCooldownMs;
  }
  if (args.minReentryCooldownMs !== undefined) {
    cooldownOverrides.minReentryCooldownMs = args.minReentryCooldownMs;
  }
  if (args.consecutiveLossLimit !== undefined) {
    cooldownOverrides.consecutiveLossLimit = args.consecutiveLossLimit;
  }
  if (args.consecutiveLossCooldownMs !== undefined) {
    cooldownOverrides.consecutiveLossCooldownMs = args.consecutiveLossCooldownMs;
  }
  if (Object.keys(cooldownOverrides).length > 0) {
    configs = configs.map(({ name, cfg }) => ({ name, cfg: { ...cfg, ...cooldownOverrides } }));
  }
  // B6: evolved/optimized thresholds must never be applied from full-history
  // metadata to an out-of-sample evaluation. Config selection is fit on the
  // train split by runWalkForwardBacktest and frozen for the test split; the
  // DB evolved values are informational only here (lookahead eliminated).
  if (args.source === "replay") {
    const evolved = await loadEvolvedReplayThresholds(args.dbPath);
    if (!args.json) {
      log.info(
        evolved !== null
          ? "Replay thresholds: DB evolved metadata loaded but withheld from OOS walk-forward evaluation (train-fit config selection only)"
          : "Replay thresholds source: static defaults (no evolved thresholds in DB)",
        evolved !== null
          ? {
              dbPath: args.dbPath,
              minFeeIlRatio: evolved.minFeeIlRatio,
              volumeAuthThreshold: evolved.volumeAuthThreshold,
              minBinUtilization: evolved.minBinUtilization,
            }
          : { dbPath: args.dbPath },
      );
    }
  }

  const poolReports: BacktestPoolReport[] = [];
  const skippedPools: BacktestPoolSkip[] = [];
  let sweptPools = 0;
  for (const pool of args.pools) {
    const outcome = await processBacktestPool(
      pool,
      args.source,
      args.days,
      args.dbPath,
      args.seeds,
      args.seed,
      configs,
      args.json,
    );
    if (outcome.status === "analyzed") poolReports.push(outcome.report);
    else if (outcome.status === "skipped") skippedPools.push(outcome.skip);
    else sweptPools += 1;
  }
  const survivorship = buildBacktestSurvivorship({
    requestedPools: args.pools.length,
    analyzedPools: poolReports.length,
    sweptPools,
    skippedPools: skippedPools.length,
  });
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          source: args.source,
          days: args.days,
          paperFidelity: {
            isParity: parity.isParity,
            mode: parity.mode,
            banner: parity.banner,
          },
          pools: poolReports,
          // Survivorship disclosure (additive): requested-but-unreplayable
          // pools (dead/collapsed/rug/no-snapshot/read-failure) are retained
          // with an explicit reason so aggregate ROI / win rate / PF cannot
          // silently exclude them.
          poolsRequested: survivorship.requestedPools,
          poolsAnalyzed: survivorship.analyzedPools,
          poolsSwept: survivorship.sweptPools,
          poolsSkipped: survivorship.skippedPools,
          skippedPools,
          survivorship,
        },
        null,
        2,
      ),
    );
  } else if (skippedPools.length > 0) {
    log.warn(
      `Survivorship: ${skippedPools.length}/${args.pools.length} requested pool(s) skipped ` +
        `(${skippedPools.map((skip) => `${skip.poolAddress}:${skip.reason}`).join(", ")}) — ` +
        `aggregate results cover ${poolReports.length}/${args.pools.length} pools.`,
    );
  }
}

export { runBacktest };

const isDirectBacktestExecution =
  Boolean(globalThis.Bun) &&
  (Bun.main?.endsWith("ops/backtest.ts") || Bun.main?.endsWith("ops/backtest.js"));
if (isDirectBacktestExecution) {
  if (process.env.PRISM_ALLOW_DIRECT !== "true") {
    console.error("Error: Direct backtest execution is not allowed.");
    console.error('Use "prism backtest" instead.');
    process.exit(1);
  }
  runBacktest(process.argv.slice(2)).catch((err) => {
    log.error("Backtest failed", { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  });
}
