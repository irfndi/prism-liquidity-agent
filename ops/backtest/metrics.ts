/**
 * Pure replay metrics: aggregation, ranking, Sharpe, exit census, fee-share
 * resolution, and the pre-filter floors the simulator calls.
 */
import {
  cappedConcentrationShare,
  resolvePaperAccrualShare,
  type ValuedBinUsd,
} from "../../engine/fee-capture.js";
import { halfWidthForPriceCoveragePct } from "../../engine/strategy-service.js";
import type { BacktestResult, PoolState } from "../../engine/types.js";
import type { BacktestConfig, HistoryTick, PassiveBenchmarksByPool } from "./types.js";

export interface RebalanceRebase {
  readonly markDeltaUsd: number;
  readonly newPositionSizeUsd: number;
  readonly equityDeltaUsd: number;
}

/**
 * Pure B1 conservation kernel: a rebalance realizes the full mark-to-market
 * delta (directional + IL) and the rebalance cost, then rebases the embedded
 * position size to the post-cost value. Equity is conserved:
 * equityDelta === markDelta − cost, and oldSize + equityDelta === newSize.
 */
export function rebaseAfterEconomicRebalance(input: {
  readonly positionSizeUsd: number;
  readonly lpValueUsd: number;
  readonly costUsd: number;
}): RebalanceRebase {
  const oldSize = Number.isFinite(input.positionSizeUsd) ? Math.max(0, input.positionSizeUsd) : 0;
  const lpValue = Number.isFinite(input.lpValueUsd) ? Math.max(0, input.lpValueUsd) : 0;
  const cost = Number.isFinite(input.costUsd) ? Math.max(0, input.costUsd) : 0;
  const markDeltaUsd = lpValue - oldSize;
  const newPositionSizeUsd = Math.max(0, lpValue - cost);
  return {
    markDeltaUsd,
    newPositionSizeUsd,
    equityDeltaUsd: newPositionSizeUsd - oldSize,
  };
}

export interface NamedBacktestResult {
  readonly name: string;
  readonly result: BacktestResult;
  /**
   * Passive benchmarks (manualLp / pairHodl) for this result's pool(s),
   * populated by runBacktestFromTicks call sites. Optional so hand-built
   * fixtures and legacy constructors keep typechecking.
   */
  readonly passiveBenchmarks?: PassiveBenchmarksByPool;
}

export interface SeededBacktestResult extends NamedBacktestResult {
  readonly seed: number;
}

export interface BacktestSweepAggregate {
  readonly name: string;
  readonly seedCount: number;
  readonly meanNetPnlUsd: number;
  readonly netPnlStdDevUsd: number;
  readonly minNetPnlUsd: number;
  readonly maxNetPnlUsd: number;
  readonly meanWinRate: number;
  readonly winRateStdDev: number;
  readonly minWinRate: number;
  readonly maxWinRate: number;
  readonly profitableRuns: number;
}

export function mean(values: ReadonlyArray<number>): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function populationStdDev(values: ReadonlyArray<number>, average: number): number {
  const variance = mean(values.map((value) => (value - average) ** 2));
  return Math.sqrt(Math.max(variance, 0));
}

/** Aggregate deterministic synthetic runs by configuration. */
export function aggregateBacktestResults(
  results: ReadonlyArray<SeededBacktestResult>,
): BacktestSweepAggregate[] {
  const byConfig = new Map<string, SeededBacktestResult[]>();
  for (const result of results) {
    const group = byConfig.get(result.name) ?? [];
    group.push(result);
    byConfig.set(result.name, group);
  }

  return [...byConfig.entries()].map(([name, group]) => {
    const netPnl = group.map(({ result }) => result.netPnlUsd);
    const winRates = group.map(({ result }) => result.winRate);
    const meanNetPnlUsd = mean(netPnl);
    const meanWinRate = mean(winRates);
    return {
      name,
      seedCount: group.length,
      meanNetPnlUsd,
      netPnlStdDevUsd: populationStdDev(netPnl, meanNetPnlUsd),
      minNetPnlUsd: Math.min(...netPnl),
      maxNetPnlUsd: Math.max(...netPnl),
      meanWinRate,
      winRateStdDev: populationStdDev(winRates, meanWinRate),
      minWinRate: Math.min(...winRates),
      maxWinRate: Math.max(...winRates),
      profitableRuns: netPnl.filter((value) => value > 0).length,
    };
  });
}

function descendingMetric(value: number): number {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function ascendingMetric(value: number): number {
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

/**
 * Rank configurations by economic outcome first. The remaining metrics only
 * break exact net-PnL ties, and the name makes the result stable even when all
 * numeric metrics are equal.
 */
export function rankBacktestResults(
  results: ReadonlyArray<NamedBacktestResult>,
): NamedBacktestResult[] {
  return [...results].sort((a, b) => {
    const netPnl = descendingMetric(b.result.netPnlUsd) - descendingMetric(a.result.netPnlUsd);
    if (netPnl !== 0) return netPnl;

    const winRate = descendingMetric(b.result.winRate) - descendingMetric(a.result.winRate);
    if (winRate !== 0) return winRate;

    const sharpe = descendingMetric(b.result.sharpeRatio) - descendingMetric(a.result.sharpeRatio);
    if (sharpe !== 0) return sharpe;

    const il = ascendingMetric(a.result.totalIlUsd) - ascendingMetric(b.result.totalIlUsd);
    if (il !== 0) return il;

    const rebalances = a.result.totalRebalances - b.result.totalRebalances;
    if (rebalances !== 0) return rebalances;

    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** Detect data frequency for Sharpe annualization: first positive adjacent
 *  timestamp diff (duplicate/out-of-order timestamps guarded); 10-minute
 *  default when none is found. */
export function inferTickIntervalMs(ticks: ReadonlyArray<HistoryTick>): number {
  for (let i = 1; i < ticks.length; i++) {
    const diff = ticks[i]!.pool.timestamp - ticks[i - 1]!.pool.timestamp;
    if (diff > 0) return diff;
  }
  return 10 * 60 * 1000;
}

/** Price-coverage floor (MIN_RANGE_HALF_WIDTH_PCT): when set, the effective
 *  half-width is never narrower than the bins needed to span that percent of
 *  price each side on this pool's binStep. For a fine-binStep pool (SOL/USDC
 *  binStep 4) this lifts a fixed halfWidth of 25 (~±1%) up to a range that
 *  actually holds the price path, curbing out-of-range IL. 0 = fixed bin-count. */
export function resolveEffectiveHalfWidth(binStep: number, cfg: BacktestConfig): number {
  if (cfg.minPriceCoveragePct === undefined || cfg.minPriceCoveragePct <= 0) {
    return cfg.halfWidth;
  }
  return Math.max(cfg.halfWidth, halfWidthForPriceCoveragePct(binStep, cfg.minPriceCoveragePct));
}

/** Guard the replay kernel against an empty tick strip. */
export function requireNonEmptyTicks(tickCount: number): void {
  if (tickCount === 0) {
    throw new Error("Empty history");
  }
}

/** Opening anchor for range-aware IL marking: price and bin of the first tick. */
export function initialReferencePoint(
  ticks: ReadonlyArray<HistoryTick>,
): readonly [number, number] {
  return [ticks[0]?.pool.currentPrice ?? 1, ticks[0]?.pool.activeBinId ?? 0];
}

/** Whether an active bin sits inside a [lower, upper] position range. */
export function isBinInRange(activeBinId: number, lowerBinId: number, upperBinId: number): boolean {
  return activeBinId >= lowerBinId && activeBinId <= upperBinId;
}

/** Append one tick's normalized portfolio return to the Sharpe series. */
export function appendTickReturn(returns: number[], prevValue: number, nextValue: number): void {
  returns.push(prevValue > 0 ? (nextValue - prevValue) / prevValue : 0);
}

/** Annualized Sharpe of the replay return series (population std-dev). */
export function computeSharpeRatio(returns: ReadonlyArray<number>, ticksPerYear: number): number {
  const avg = mean(returns);
  const std = populationStdDev(returns, avg);
  return std > 0 ? (avg / std) * Math.sqrt(ticksPerYear) : 0;
}

/** Per-exit-reason win-rate and hold-time summaries. */
interface ExitReasonSummaries {
  readonly winrateByExitReason: Record<string, number>;
  readonly avgHoldHoursByExitReason: Record<string, number>;
}

/** Collapse the exit census into per-reason win rates and hold times. */
export function summarizeExitStats(
  exitCounts: Record<string, number>,
  exitWins: Record<string, number>,
  exitHoldHours: Record<string, number[]>,
): ExitReasonSummaries {
  const winrateByExitReason: Record<string, number> = {};
  const avgHoldHoursByExitReason: Record<string, number> = {};
  for (const reason of Object.keys(exitCounts)) {
    winrateByExitReason[reason] = (exitWins[reason] ?? 0) / exitCounts[reason]!;
    const hours = exitHoldHours[reason] ?? [];
    avgHoldHoursByExitReason[reason] =
      hours.length > 0 ? hours.reduce((a, b) => a + b, 0) / hours.length : 0;
  }
  return { winrateByExitReason, avgHoldHoursByExitReason };
}

/** EXIT notional: the live position value, or the deployed size when unknown. */
export function resolveExitNotional(
  currentValueUsd: number | undefined,
  positionSizeUsd: number,
): number {
  return currentValueUsd ?? positionSizeUsd;
}

/**
 * HOLD bookkeeping: ratchet the position peak to the EQUITY value (mark +
 * banked fees net of recompounded — live highestValueUsd semantics). The
 * fee-blind mark peak understated drawdown protection on fee earners.
 */
export function trackPositionPeak(peakUsd: number, currentValueUsd: number | undefined): number {
  return Math.max(peakUsd, currentValueUsd ?? 0);
}

// Census tags come from engine/exit-reason.ts exitReasonTag (shared with
// live ledger slicing) — no local reimplementation to drift.

/**
 * Median tick delta over the trailing ≤70 ticks ENDING at tickIndex
 * (BR8 review): prefix-only by construction — appending future ticks can
 * never change the cadence (and thus the TA closes window) of an earlier
 * decision. Exported for a direct no-look-ahead unit test.
 */
export function trailingMedianTickDeltaMs(
  ticks: ReadonlyArray<{ readonly pool: { readonly timestamp: number } }>,
  tickIndex: number,
): number {
  const deltas: number[] = [];
  let allEqual = true;
  let firstDelta = 0;
  for (let j = Math.max(1, tickIndex - 69); j <= tickIndex; j++) {
    const d = ticks[j]!.pool.timestamp - ticks[j - 1]!.pool.timestamp;
    if (d > 0) {
      if (deltas.length === 0) firstDelta = d;
      else if (d !== firstDelta) allEqual = false;
      deltas.push(d);
    }
  }
  if (deltas.length === 0) return 600_000;
  // Regular-cadence histories (the common replay/synthetic case) have one
  // distinct delta; the median is that value without sorting.
  if (allEqual) return firstDelta;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)]!;
}

/** Half of a symmetric bin range, never zero so drift stays finite. */
export function positionHalfWidthOf(lowerBinId: number, upperBinId: number): number {
  return (upperBinId - lowerBinId) / 2 || 1;
}

/** Economic-rebalance gate: held long enough and drifted past the threshold. */
export function shouldRebalancePosition(
  hasPosition: boolean,
  rebalances: number,
  maxRebalances: number,
  tickIndex: number,
  lastRebalanceTick: number,
  minHoldTicks: number,
  binDrift: number,
  driftThreshold: number,
): boolean {
  return (
    hasPosition &&
    rebalances < maxRebalances &&
    tickIndex - lastRebalanceTick >= minHoldTicks &&
    binDrift > driftThreshold
  );
}

/** Drift-exit gate: the active bin has left the position range. */
export function shouldExitOnDrift(binDrift: number, hasPosition: boolean): boolean {
  return binDrift > 0.9 && hasPosition;
}

/**
 * Replay fee share + daily fee base for one tick (#324 parity). Parity mode
 * (real replay ticks) resolves through the SAME chain as live paper accrual
 * (`resolvePaperAccrualShare`): measured per-bin share when valued bins are
 * supplied, else stable-window fees × capped concentration, else the legacy
 * uncapped path. Ticks today carry no token decimals/prices, so `feesForTick`
 * passes valuedBins null and replay lands on the stable-capped tier whenever
 * the tick has fee windows. Synthetic fixtures (accrueUnmeasuredFees) and the
 * opt-in dilution knob keep the legacy flat share on the trailing-24h base.
 */
/** Replay fee resolution for one tick: accrual share × daily fee base. */
export interface ReplayFeeShareResolution {
  readonly share: number;
  readonly baseFeesUsd: number;
}

export function resolveReplayFeeShare(input: {
  readonly cfg: BacktestConfig;
  readonly sizeUsd: number;
  readonly tvlUsd: number;
  readonly fees24hUsd: number;
  readonly effectiveHalfWidth: number;
  readonly binStep: number;
  readonly lowerBinId?: number | undefined;
  readonly upperBinId?: number | undefined;
  readonly activeBinId?: number | undefined;
  readonly stableDailyFeesUsd?: number | null | undefined;
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  readonly entryDistribution?: string | null | undefined;
}): ReplayFeeShareResolution {
  if (input.cfg.accrueUnmeasuredFees === true || input.cfg.feeShareDilutionRefWidth) {
    return {
      share: Math.min(input.sizeUsd / input.tvlUsd, 1),
      baseFeesUsd: input.fees24hUsd,
    };
  }
  const activeBinId = input.activeBinId ?? 0;
  const lowerBinId = input.lowerBinId ?? activeBinId - input.effectiveHalfWidth;
  const upperBinId = input.upperBinId ?? activeBinId + input.effectiveHalfWidth;
  const resolution = resolvePaperAccrualShare({
    fees24hUsd: input.fees24hUsd,
    stableDailyFeesUsd: input.stableDailyFeesUsd ?? null,
    tvlUsd: input.tvlUsd,
    positionSizeUsd: input.sizeUsd,
    lowerBinId,
    upperBinId,
    activeBinId,
    rangeHalfWidthBins: input.effectiveHalfWidth,
    binStep: input.binStep,
    valuedBins: input.valuedBins ?? null,
    entryDistribution: input.entryDistribution,
  });
  // B2: when bin depth is missing, never fall back to the uncapped 5×–15×
  // concentration model — cap conservatively at PAPER_ACCRUAL_MAX_CONCENTRATION
  // (the same cap the stable-capped tier uses) so a thin-data replay cannot
  // fabricate fee capture magnitudes live cannot collect.
  if (resolution.source === "legacy") {
    const cappedShare = cappedConcentrationShare({
      positionSizeUsd: input.sizeUsd,
      poolTvlUsd: input.tvlUsd,
      rangeHalfWidthBins: input.effectiveHalfWidth,
      binStep: input.binStep,
    });
    return {
      share: Math.min(resolution.share, cappedShare),
      baseFeesUsd: resolution.baseFeesUsd,
    };
  }
  return { share: resolution.share, baseFeesUsd: resolution.baseFeesUsd };
}

/** Owner contract for the resolved pre-filter floors. */
interface PreFilterThresholds {
  readonly authThreshold: number;
  readonly binUtilThreshold: number;
}

/** Pre-filter auth/bin-util floors (AX-P): cfg (evolved-filled) or statics. */
export function resolvePreFilterThresholds(cfg: BacktestConfig): PreFilterThresholds {
  return {
    authThreshold: cfg.volumeAuthThreshold ?? 0.7,
    binUtilThreshold: cfg.minBinUtilization ?? 0.3,
  };
}

/** Pre-filter rejection tag (branch order mirrors passesPreFilter's chain). */
export function tagPreFilterRejection(
  tvlUsd: number,
  authKnown: boolean,
  authScore: number,
  authThreshold: number,
): string {
  if (tvlUsd < 50_000) return "[tvl-gate]";
  return authKnown && authScore < authThreshold ? "[auth-gate]" : "[bin-util-gate]";
}

export function tickStatsSource(tick: HistoryTick | undefined): PoolState["statsSource"] {
  return tick?.pool.statsSource;
}
