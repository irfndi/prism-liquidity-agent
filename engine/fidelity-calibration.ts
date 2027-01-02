/** @file Fidelity calibration + statistical rigor helpers (W3-FIDELITY).
 *
 * Pure module consumed by `prism audit-replay`, `ops/backtest.ts`, and tests:
 *  - live-vs-paper cohort calibration (fee overestimation, exit shortfall bps,
 *    win-rate/profit-factor gap, parity banner);
 *  - walk-forward train/test splits (no lookahead);
 *  - deterministic block-bootstrap confidence intervals for net PnL and PF;
 *  - the 2×/3× slippage × fee-haircut stress grid definition.
 *
 * No IO, no DB, no config imports: callers pass observations and values.
 */

import { z } from "zod";
import {
  isPaperParityProfile,
  type PaperParityAssessment,
  type PaperParityConfigLike,
} from "./execution-reality.js";
import type { JsonValue } from "./services.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Cohort statistics ───────────────────────────────────────────────────────

export interface CalibrationObservation {
  readonly positionId: string;
  readonly kind: "live" | "paper" | "replay";
  readonly realizedPnlUsd: number | null;
  readonly feesClaimedUsd: number;
  readonly depositedUsd: number | null;
  readonly exitValueUsd: number | null;
  readonly exitMetadata?: JsonValue | undefined;
  readonly closedAtMs?: number | null;
}

interface CohortStats {
  readonly count: number;
  readonly closedCount: number;
  /**
   * Closes with a null/non-finite realized PnL (additive). They stay in
   * `count` but cannot enter win rate / profit factor; the survivorship block
   * bounds what they could hide.
   */
  readonly unpricedCount: number;
  /** Sum of deposits on unpriced closes (the worst-case loss input). */
  readonly unpricedDepositedUsd: number;
  readonly netPnlUsd: number;
  readonly feesUsd: number;
  readonly depositedUsd: number;
  readonly winRate: number | null;
  readonly profitFactor: number | null;
  readonly wins: number;
  readonly losses: number;
  /** Sum of positive realized PnL over priced closes. */
  readonly grossProfitUsd: number;
  /** Absolute sum of negative realized PnL over priced closes. */
  readonly grossLossUsd: number;
}

/**
 * Survivorship bounds for one cohort: what the measured win rate / profit
 * factor / net PnL would be if EVERY unpriced close lost its full deposit.
 * Unpriced closes are usually unpriceable withdrawals (collapsed/rugged
 * pools) or quarantined backfill rows — dropping them silently is exactly the
 * survivorship bias this block exists to disclose.
 */
interface SurvivorshipStats {
  /** Closes excluded from win rate / profit factor (null realized PnL). */
  readonly unpricedCount: number;
  /** Full-deposit loss assumed for those closes (sum of known deposits). */
  readonly unpricedDepositedUsd: number;
  /** Unpriced closes with no positive deposit: their loss bound is unknowable. */
  readonly unpricedWithoutDepositCount: number;
  /** Measured net PnL minus every unpriced deposit (worst case). */
  readonly worstCaseNetPnlUsd: number;
  /** wins / (wins + losses + unpriced closes). */
  readonly worstCaseWinRate: number | null;
  /** gross profit / (gross loss + unpriced deposits). */
  readonly worstCaseProfitFactor: number | null;
}

interface ProfitFactorResult {
  readonly count: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  readonly grossProfitUsd: number;
  readonly grossLossUsd: number;
  readonly profitFactor: number | null;
  readonly netPnlUsd: number;
}

/** Trade summary: win rate + profit factor (gross profit / |gross loss|). */
export function summarizeTradeOutcomes(pnls: ReadonlyArray<number | null>): ProfitFactorResult {
  const finite = pnls.filter((v): v is number => v != null && Number.isFinite(v));
  let wins = 0;
  let losses = 0;
  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let netPnlUsd = 0;
  for (const pnl of finite) {
    netPnlUsd += pnl;
    if (pnl > 0) {
      wins += 1;
      grossProfitUsd += pnl;
    } else if (pnl < 0) {
      losses += 1;
      grossLossUsd += Math.abs(pnl);
    }
  }
  const decided = wins + losses;
  const profitFactor = grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : null;
  return {
    count: finite.length,
    wins,
    losses,
    winRate: decided > 0 ? wins / decided : null,
    grossProfitUsd,
    grossLossUsd,
    profitFactor,
    netPnlUsd,
  };
}

function finiteNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

const DecompositionMetaSchema = z.object({
  grossFeesUsd: z.number().finite().nullish(),
  modeledExitShortfallBps: z.number().finite().nullish(),
});

const ExitMetadataSchema = z.object({
  modeledFeesUsd: z.number().finite().nullish(),
  feeEstimateUsd: z.number().finite().nullish(),
  modeledExitShortfallBps: z.number().finite().nullish(),
  exitShortfallBpsModeled: z.number().finite().nullish(),
  exitShortfallBps: z.number().finite().nullish(),
  actualExitShortfallBps: z.number().finite().nullish(),
  exitShortfallBpsActual: z.number().finite().nullish(),
  settlementShortfallBps: z.number().finite().nullish(),
  swapFeesUsd: z.number().finite().nullish(),
  farmRewardsUsd: z.number().finite().nullish(),
  pnlDecomposition: DecompositionMetaSchema.nullish(),
  decomposition: DecompositionMetaSchema.nullish(),
});
type ParsedMetadataRaw = z.infer<typeof ExitMetadataSchema>;

function parseMetadataValue(value: JsonValue | undefined): ParsedMetadataRaw | null {
  if (value == null) return null;
  const asString = z.string().safeParse(value);
  if (asString.success) {
    if (asString.data.trim() === "") return null;
    try {
      // SAFETY: JSON.parse output is re-validated by the zod schema below.
      const parsed = JSON.parse(asString.data) as JsonValue;
      const result = ExitMetadataSchema.safeParse(parsed);
      return result.success ? result.data : null;
    } catch {
      return null;
    }
  }
  const result = ExitMetadataSchema.safeParse(value);
  return result.success ? result.data : null;
}

interface ParsedExitMetadata {
  readonly modeledFeesUsd: number | null;
  readonly modeledExitShortfallBps: number | null;
  readonly actualExitShortfallBps: number | null;
}

// oxlint-disable-next-line complexity -- priority fallback chain across exit metadata aliases.
function parseExitMetadata(raw: JsonValue | undefined): ParsedExitMetadata {
  const meta = parseMetadataValue(raw);
  if (meta === null) {
    return { modeledFeesUsd: null, modeledExitShortfallBps: null, actualExitShortfallBps: null };
  }
  const decomposition = meta.pnlDecomposition ?? meta.decomposition;
  const swapFees = finiteNumber(meta.swapFeesUsd);
  const farmRewards = finiteNumber(meta.farmRewardsUsd);
  const modeledFeesUsd =
    finiteNumber(meta.modeledFeesUsd) ??
    finiteNumber(meta.feeEstimateUsd) ??
    finiteNumber(decomposition?.grossFeesUsd) ??
    (swapFees != null && farmRewards != null ? swapFees + farmRewards : null);
  const modeledExitShortfallBps =
    finiteNumber(meta.modeledExitShortfallBps) ??
    finiteNumber(meta.exitShortfallBpsModeled) ??
    finiteNumber(meta.exitShortfallBps) ??
    finiteNumber(decomposition?.modeledExitShortfallBps);
  const actualExitShortfallBps =
    finiteNumber(meta.actualExitShortfallBps) ??
    finiteNumber(meta.exitShortfallBpsActual) ??
    finiteNumber(meta.settlementShortfallBps);
  return { modeledFeesUsd, modeledExitShortfallBps, actualExitShortfallBps };
}

function summarizeCohort(observations: ReadonlyArray<CalibrationObservation>): CohortStats {
  const outcomes = summarizeTradeOutcomes(observations.map((o) => o.realizedPnlUsd));
  let feesUsd = 0;
  let depositedUsd = 0;
  let unpricedCount = 0;
  let unpricedDepositedUsd = 0;
  for (const obs of observations) {
    if (Number.isFinite(obs.feesClaimedUsd)) feesUsd += obs.feesClaimedUsd;
    const deposit =
      obs.depositedUsd != null && Number.isFinite(obs.depositedUsd) && obs.depositedUsd > 0
        ? obs.depositedUsd
        : 0;
    if (deposit > 0) depositedUsd += deposit;
    if (finiteNumber(obs.realizedPnlUsd) === null) {
      unpricedCount += 1;
      unpricedDepositedUsd += deposit;
    }
  }
  return {
    count: observations.length,
    closedCount: outcomes.count,
    unpricedCount,
    unpricedDepositedUsd,
    netPnlUsd: outcomes.netPnlUsd,
    feesUsd,
    depositedUsd,
    winRate: outcomes.winRate,
    profitFactor: outcomes.profitFactor,
    wins: outcomes.wins,
    losses: outcomes.losses,
    grossProfitUsd: outcomes.grossProfitUsd,
    grossLossUsd: outcomes.grossLossUsd,
  };
}

function survivorshipOf(
  observations: ReadonlyArray<CalibrationObservation>,
  stats: CohortStats,
): SurvivorshipStats {
  let unpricedWithoutDepositCount = 0;
  for (const obs of observations) {
    if (finiteNumber(obs.realizedPnlUsd) !== null) continue;
    if (obs.depositedUsd == null || !Number.isFinite(obs.depositedUsd) || obs.depositedUsd <= 0) {
      unpricedWithoutDepositCount += 1;
    }
  }
  // Worst case: every unpriced close loses the entire known deposit.
  const decided = stats.wins + stats.losses + stats.unpricedCount;
  const worstCaseLossPool = stats.grossLossUsd + stats.unpricedDepositedUsd;
  return {
    unpricedCount: stats.unpricedCount,
    unpricedDepositedUsd: stats.unpricedDepositedUsd,
    unpricedWithoutDepositCount,
    worstCaseNetPnlUsd: stats.netPnlUsd - stats.unpricedDepositedUsd,
    worstCaseWinRate: decided > 0 ? stats.wins / decided : null,
    worstCaseProfitFactor: worstCaseLossPool > 0 ? stats.grossProfitUsd / worstCaseLossPool : null,
  };
}

function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function meanOrNull(values: ReadonlyArray<number>): number | null {
  return values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;
}

interface FidelityCalibrationOptions {
  readonly days?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly parity?: PaperParityAssessment | undefined;
  readonly parityConfig?: PaperParityConfigLike | undefined;
}

interface FidelityCalibrationReport {
  readonly generatedAtMs: number;
  readonly windowDays: number;
  readonly windowStartMs: number;
  readonly zeroCohort: boolean;
  readonly paperOnly: boolean;
  readonly live: CohortStats;
  readonly paper: CohortStats;
  readonly feeOverestimationPct: {
    readonly mean: number | null;
    readonly median: number | null;
    readonly samples: number;
    readonly basis: "exit-metadata" | "paper-cohort-fee-ratio" | "none";
  };
  readonly exitShortfallBps: {
    readonly actualMean: number | null;
    readonly modeledMean: number | null;
    readonly gapBps: number | null;
    readonly actualSamples: number;
    readonly modeledSamples: number;
  };
  readonly winRateGap: number | null;
  readonly profitFactorGap: number | null;
  /**
   * Survivorship disclosure (additive): measured stats exclude unpriced
   * closes; this block counts them and bounds win rate / profit factor / net
   * PnL as if every one lost its full deposit. Collapsed/dead/rug pools whose
   * withdrawal could not be priced can therefore never silently improve the
   * measured cohort.
   */
  readonly survivorship: {
    readonly live: SurvivorshipStats;
    readonly paper: SurvivorshipStats;
    readonly note: string;
  };
  readonly parity: PaperParityAssessment;
  readonly banner: string;
  readonly notes: readonly string[];
}

const SURVIVORSHIP_NOTE =
  "measured win rate / profit factor exclude unpriced closes; worstCase* treat every " +
  "unpriced close as a full-deposit loss so collapsed/dead/rug pools cannot silently " +
  "improve the cohort (one with an unknown/zero deposit bounds only by its count)";

function feeOverestimationFromMetadata(
  live: ReadonlyArray<CalibrationObservation>,
): ReadonlyArray<number> {
  const out: number[] = [];
  for (const obs of live) {
    const meta = parseExitMetadata(obs.exitMetadata);
    if (meta.modeledFeesUsd == null) continue;
    if (!(obs.feesClaimedUsd > 0) || !Number.isFinite(obs.feesClaimedUsd)) continue;
    out.push(((meta.modeledFeesUsd - obs.feesClaimedUsd) / obs.feesClaimedUsd) * 100);
  }
  return out;
}

// oxlint-disable-next-line complexity -- cohort fee-yield aggregation with fail-closed guards.
function feeOverestimationFromCohort(
  live: ReadonlyArray<CalibrationObservation>,
  paper: ReadonlyArray<CalibrationObservation>,
): ReadonlyArray<number> {
  let paperFees = 0;
  let paperDeposited = 0;
  for (const obs of paper) {
    if (Number.isFinite(obs.feesClaimedUsd) && obs.feesClaimedUsd > 0)
      paperFees += obs.feesClaimedUsd;
    if (obs.depositedUsd != null && Number.isFinite(obs.depositedUsd) && obs.depositedUsd > 0) {
      paperDeposited += obs.depositedUsd;
    }
  }
  if (!(paperFees > 0) || !(paperDeposited > 0)) return [];
  const paperFeeYield = paperFees / paperDeposited;
  const out: number[] = [];
  for (const obs of live) {
    if (obs.depositedUsd == null || !(obs.depositedUsd > 0)) continue;
    if (!(obs.feesClaimedUsd > 0) || !Number.isFinite(obs.feesClaimedUsd)) continue;
    const modeledFeesUsd = obs.depositedUsd * paperFeeYield;
    out.push(((modeledFeesUsd - obs.feesClaimedUsd) / obs.feesClaimedUsd) * 100);
  }
  return out;
}

/**
 * Compare modeled (paper/replay) cohorts against actual closed live
 * positions. Filters by closed-at window (`--days`, default 30) and returns
 * zero-cohort metrics (nulls, never NaN/crash) when either side is absent.
 */
// oxlint-disable-next-line complexity -- report composition with explicit zero-cohort/paper-only branches.
export function computeFidelityCalibration(
  observations: ReadonlyArray<CalibrationObservation>,
  options: FidelityCalibrationOptions = {},
): FidelityCalibrationReport {
  const windowDays =
    options.days != null && Number.isFinite(options.days) && options.days > 0 ? options.days : 30;
  const nowMs =
    options.nowMs != null && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windowStartMs = nowMs - windowDays * DAY_MS;
  const inWindow = (obs: CalibrationObservation): boolean =>
    obs.closedAtMs == null || !Number.isFinite(obs.closedAtMs) || obs.closedAtMs >= windowStartMs;
  const filtered = observations.filter(inWindow);
  const live = filtered.filter((o) => o.kind === "live");
  const paper = filtered.filter((o) => o.kind === "paper" || o.kind === "replay");
  const parity =
    options.parity ?? isPaperParityProfile(options.parityConfig ?? { paperTrading: true });

  const metaBias = feeOverestimationFromMetadata(live);
  const cohortBias = metaBias.length > 0 ? [] : feeOverestimationFromCohort(live, paper);
  const biasValues = metaBias.length > 0 ? metaBias : cohortBias;
  const feeBasis: FidelityCalibrationReport["feeOverestimationPct"]["basis"] =
    metaBias.length > 0
      ? "exit-metadata"
      : cohortBias.length > 0
        ? "paper-cohort-fee-ratio"
        : "none";

  const actualShortfalls: number[] = [];
  const modeledShortfalls: number[] = [];
  for (const obs of live) {
    const meta = parseExitMetadata(obs.exitMetadata);
    if (meta.actualExitShortfallBps != null) actualShortfalls.push(meta.actualExitShortfallBps);
    if (meta.modeledExitShortfallBps != null) modeledShortfalls.push(meta.modeledExitShortfallBps);
  }
  if (modeledShortfalls.length === 0) {
    for (const obs of paper) {
      const meta = parseExitMetadata(obs.exitMetadata);
      if (meta.modeledExitShortfallBps != null)
        modeledShortfalls.push(meta.modeledExitShortfallBps);
    }
  }

  const liveStats = summarizeCohort(live);
  const paperStats = summarizeCohort(paper);
  const actualMean = meanOrNull(actualShortfalls);
  const modeledMean = meanOrNull(modeledShortfalls);
  const winRateGap =
    paperStats.winRate != null && liveStats.winRate != null
      ? paperStats.winRate - liveStats.winRate
      : null;
  const profitFactorGap =
    paperStats.profitFactor != null && liveStats.profitFactor != null
      ? paperStats.profitFactor - liveStats.profitFactor
      : null;

  const notes: string[] = [];
  if (filtered.length === 0) notes.push("No closed positions in the selected window.");
  if (live.length === 0 && paper.length > 0) {
    notes.push(
      "Paper-only cohort: no closed live positions to calibrate against — modeled PnL is unvalidated.",
    );
  }
  if (live.length > 0 && paper.length === 0) {
    notes.push("Live-only cohort: no closed paper/replay positions in the window.");
  }
  if (biasValues.length === 0 && live.length > 0) {
    notes.push("Fee overestimation unavailable: no modeled fee metadata or paper fee cohort.");
  }
  const liveSurvivorship = survivorshipOf(live, liveStats);
  const paperSurvivorship = survivorshipOf(paper, paperStats);
  if (liveStats.unpricedCount > 0 || paperStats.unpricedCount > 0) {
    notes.push(
      `Unpriced closes are disclosed, not dropped: live=${liveStats.unpricedCount}, ` +
        `paper=${paperStats.unpricedCount}. Worst-case win rate / profit factor are in ` +
        `the survivorship block (every unpriced close treated as a full-deposit loss).`,
    );
  }
  const zeroCohort = filtered.length === 0;
  const paperOnly = live.length === 0 && paper.length > 0;
  return {
    generatedAtMs: nowMs,
    windowDays,
    windowStartMs,
    zeroCohort,
    paperOnly,
    live: liveStats,
    paper: paperStats,
    survivorship: {
      live: liveSurvivorship,
      paper: paperSurvivorship,
      note: SURVIVORSHIP_NOTE,
    },
    feeOverestimationPct: {
      mean: meanOrNull(biasValues),
      median: median(biasValues),
      samples: biasValues.length,
      basis: feeBasis,
    },
    exitShortfallBps: {
      actualMean,
      modeledMean,
      gapBps: actualMean != null && modeledMean != null ? actualMean - modeledMean : null,
      actualSamples: actualShortfalls.length,
      modeledSamples: modeledShortfalls.length,
    },
    winRateGap,
    profitFactorGap,
    parity,
    banner: parity.banner,
    notes,
  };
}

// ─── Walk-forward split (no lookahead) ───────────────────────────────────────

interface WalkForwardSplit<T> {
  readonly train: ReadonlyArray<T>;
  readonly test: ReadonlyArray<T>;
  readonly splitIndex: number;
  readonly trainRatio: number;
}

/**
 * Chronological train/test split: the first `floor(n × trainRatio)` elements
 * are the in-sample fit window; the remainder is strictly out-of-sample.
 * Never shuffles (shuffling leaks future ticks) and keeps both sides
 * non-empty when n >= 2.
 */
export function walkForwardSplit<T>(
  series: ReadonlyArray<T>,
  trainRatio = 0.7,
): WalkForwardSplit<T> {
  const ratio = Number.isFinite(trainRatio) && trainRatio > 0 && trainRatio < 1 ? trainRatio : 0.7;
  const n = series.length;
  if (n === 0) {
    return { train: [], test: [], splitIndex: 0, trainRatio: ratio };
  }
  if (n === 1) {
    return { train: [...series], test: [], splitIndex: 1, trainRatio: ratio };
  }
  const raw = Math.floor(n * ratio);
  const splitIndex = Math.min(Math.max(raw, 1), n - 1);
  return {
    train: series.slice(0, splitIndex),
    test: series.slice(splitIndex),
    splitIndex,
    trainRatio: ratio,
  };
}

// ─── Deterministic block bootstrap ───────────────────────────────────────────

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface BlockBootstrapOptions {
  readonly resamples?: number;
  readonly blockSize?: number;
  readonly confidence?: number;
  readonly seed?: number;
}

export interface MetricBootstrapCi {
  readonly point: number | null;
  readonly low: number | null;
  readonly high: number | null;
  readonly resamples: number;
  readonly confidence: number;
  readonly samples: number;
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(Math.max(p, 0), 1);
  const idx = (sorted.length - 1) * clamped;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/**
 * Circular block-bootstrap CI over a metric. Blocks preserve autocorrelation
 * (trades cluster in regimes) that IID resampling would erase. Deterministic
 * for a given seed. Nulls are filtered; an empty sample returns nulls.
 */
// oxlint-disable-next-line complexity -- block-resampling loop with option guards and empty-sample fallback.
function blockBootstrapMetricCi(
  values: ReadonlyArray<number | null>,
  metric: (sample: ReadonlyArray<number>) => number | null,
  options: BlockBootstrapOptions = {},
): MetricBootstrapCi {
  const finite = values.filter((v): v is number => v != null && Number.isFinite(v));
  const resamples =
    options.resamples != null && Number.isInteger(options.resamples) && options.resamples > 0
      ? options.resamples
      : 500;
  const confidence =
    options.confidence != null &&
    Number.isFinite(options.confidence) &&
    options.confidence > 0 &&
    options.confidence < 1
      ? options.confidence
      : 0.95;
  const seed = options.seed ?? 42;
  if (finite.length === 0) {
    return { point: null, low: null, high: null, resamples, confidence, samples: 0 };
  }
  const blockSizeRaw =
    options.blockSize != null && Number.isInteger(options.blockSize) && options.blockSize > 0
      ? options.blockSize
      : Math.max(1, Math.round(Math.sqrt(finite.length)));
  const blockSize = Math.min(blockSizeRaw, finite.length);
  const point = metric(finite);
  const random = seededRandom(seed);
  const estimates: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const sample: number[] = [];
    while (sample.length < finite.length) {
      const start = Math.floor(random() * finite.length) % finite.length;
      for (let k = 0; k < blockSize && sample.length < finite.length; k++) {
        sample.push(finite[(start + k) % finite.length]!);
      }
    }
    const estimate = metric(sample);
    if (estimate != null && Number.isFinite(estimate)) estimates.push(estimate);
  }
  if (estimates.length === 0) {
    return { point, low: null, high: null, resamples, confidence, samples: finite.length };
  }
  estimates.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  return {
    point,
    low: percentile(estimates, alpha),
    high: percentile(estimates, 1 - alpha),
    resamples,
    confidence,
    samples: finite.length,
  };
}

/** Block-bootstrap 95% CI for mean net PnL (USD). */
export function blockBootstrapNetPnlCi(
  tradePnls: ReadonlyArray<number | null>,
  options: BlockBootstrapOptions = {},
): MetricBootstrapCi {
  return blockBootstrapMetricCi(
    tradePnls,
    (sample) => (sample.length > 0 ? sample.reduce((s, v) => s + v, 0) / sample.length : null),
    options,
  );
}

/** Block-bootstrap 95% CI for profit factor (gross profit / |gross loss|). */
export function blockBootstrapProfitFactorCi(
  tradePnls: ReadonlyArray<number | null>,
  options: BlockBootstrapOptions = {},
): MetricBootstrapCi {
  return blockBootstrapMetricCi(
    tradePnls,
    (sample) => summarizeTradeOutcomes(sample).profitFactor,
    options,
  );
}

// ─── Stress grid ─────────────────────────────────────────────────────────────

type StressTier = "base" | "stress" | "severe";

export interface StressScenario {
  readonly name: string;
  readonly tier: StressTier;
  readonly slippageMultiplier: number;
  readonly feeHaircutPct: number;
}

const STRESS_SLIPPAGE_MULTIPLIERS: ReadonlyArray<{
  readonly tier: StressTier;
  readonly multiplier: number;
}> = [
  { tier: "base", multiplier: 1 },
  { tier: "stress", multiplier: 2 },
  { tier: "severe", multiplier: 3 },
];

const STRESS_FEE_HAIRCUTS = [0, 0.25, 0.5] as const;

/**
 * Full slippage × fee-haircut grid: 1× base / 2× stress / 3× severe slippage
 * crossed with 0% / 25% / 50% fee haircuts. Net PnL must be monotonically
 * non-increasing as either multiplier or haircut rises.
 */
export function buildStressGrid(): ReadonlyArray<StressScenario> {
  const out: StressScenario[] = [];
  for (const { tier, multiplier } of STRESS_SLIPPAGE_MULTIPLIERS) {
    for (const haircut of STRESS_FEE_HAIRCUTS) {
      const haircutPct = Math.round(haircut * 100);
      out.push({
        name: `${multiplier}x-${tier}/fee-${haircutPct}%`,
        tier,
        slippageMultiplier: multiplier,
        feeHaircutPct: haircut,
      });
    }
  }
  return out;
}
