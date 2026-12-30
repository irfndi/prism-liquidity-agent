// Frozen oracles for the `scoring` Blood family: LP-score diagnostic
// classification, System One observed-event calibration labels and the
// promotion-readiness threshold checks.
//
// Everything the kernels decide is an integer/fixed-point comparison. The
// oracles below mirror the live TypeScript formulas over the same quantized
// inputs (LP amounts in pico-USD, label/promotion amounts in nano-USD) so the
// fixture staleness check proves the fixed-point projection agrees with the
// float path. Float-heavy curve math (exp/log/pow, bootstrap, Brier/ECE) stays
// in TypeScript and is intentionally not part of this family.

import { deriveObservedEventLabels } from "../../engine/systemone-calibration.js";

const PICO = 1e12;
const NANO = 1e9;
const MS_PER_DAY = 86_400_000;

export type LpWinClass = 0 | 1 | 2; // 0 win, 1 neutral, 2 loss
export type LpProfitSource = 0 | 1 | 2 | 3 | 4; // fees, rewards, liquidity, mixed, no_profit
export type LabelCode = 0 | 1 | 2; // 0 unknown, 1 true, 2 false

export interface LpWinClassInput {
  readonly pnlNegative: boolean;
  readonly pnlPico: number;
  readonly depositsPico: number;
}

/** LP neutral-band classification: win if pnl > deposits × 1e-4, neutral inside. */
export function lpWinClassOracle(c: LpWinClassInput): LpWinClass {
  const deposits = c.depositsPico / PICO;
  const pnl = (c.pnlNegative ? -1 : 1) * (c.pnlPico / PICO);
  const neutralBand = Math.abs(deposits) * 0.0001;
  if (pnl > neutralBand) return 0;
  if (Math.abs(pnl) <= neutralBand) return 1;
  return 2;
}

export interface LpWeightedInput {
  readonly profitCenti: number;
  readonly capitalCenti: number;
  readonly feeCenti: number;
  readonly consistencyCenti: number;
  readonly lossCenti: number;
}

/** Weighted five-dimension score rounded to centi (30/20/20/15/15 weights). */
export function lpWeightedCentiOracle(c: LpWeightedInput): number {
  const value =
    0.3 * (c.profitCenti / 100) +
    0.2 * (c.capitalCenti / 100) +
    0.2 * (c.feeCenti / 100) +
    0.15 * (c.consistencyCenti / 100) +
    0.15 * (c.lossCenti / 100);
  return Math.round(value * 100);
}

export interface LpCoverageInput {
  readonly scored: number;
  readonly incomplete: number;
  readonly rentUnaccounted: number;
  readonly activeWeeks: number;
}

export interface LpCoverageResult {
  readonly complete: boolean;
  readonly level: 0 | 1 | 2; // 0 limited, 1 developing, 2 full
  readonly ready: boolean;
}

/** Cohort-bias guard (<= 25% untrustworthy) and sample-aware evidence level. */
export function lpCoverageOracle(c: LpCoverageInput): LpCoverageResult {
  const untrustworthy = c.incomplete + c.rentUnaccounted;
  const denominator = c.scored + untrustworthy;
  const complete = denominator > 0 && untrustworthy / denominator <= 0.25;
  const weekFactor = Math.min(Math.max(c.activeWeeks / 4, 0), 1);
  const sampleFactor = Math.min(Math.max(c.scored / 10, 0), 1);
  const coverageFactor = complete ? 1 : denominator > 0 ? c.scored / denominator : 0;
  const factor = Math.min(weekFactor, sampleFactor, coverageFactor);
  const level: 0 | 1 | 2 = factor >= 1 ? 2 : c.activeWeeks >= 2 && c.scored >= 4 ? 1 : 0;
  const ready = factor >= 1 && complete;
  return { complete, level, ready };
}

export interface LpProfitSourceInput {
  readonly netPositive: boolean;
  readonly feesNano: number;
  readonly rewardsNano: number;
  readonly liquidityNano: number;
}

/** Profit-source classification: top positive source share >= 60% wins, else mixed. */
export function lpProfitSourceOracle(c: LpProfitSourceInput): LpProfitSource {
  if (!c.netPositive) return 4;
  const fees = Math.max(c.feesNano, 0) / NANO;
  const rewards = Math.max(c.rewardsNano, 0) / NANO;
  const liquidity = Math.max(c.liquidityNano, 0) / NANO;
  const total = fees + rewards + liquidity;
  if (!(total > 0)) return 3;
  const shares: Array<{ readonly source: LpProfitSource; readonly share: number }> = [
    { source: 0, share: fees / total },
    { source: 1, share: rewards / total },
    { source: 2, share: liquidity / total },
  ];
  shares.sort((left, right) => right.share - left.share);
  const top = shares[0];
  return top !== undefined && top.share >= 0.6 ? top.source : 3;
}

export interface PromotionThresholdInput {
  readonly liveSpanKnown: boolean;
  readonly liveSpanMs: number;
  readonly minLiveMs: number;
  readonly pricedCloses: number;
  readonly minPricedCloses: number;
  readonly grossWinsNano: number;
  readonly grossLossesNano: number;
  readonly minProfitFactorPpm: number;
  readonly profitFactorUnbounded: boolean;
  readonly netNegative: boolean;
  readonly netAbsNano: number;
  readonly minMeanNetNano: number;
  readonly drawdownKnown: boolean;
  readonly maxDrawdownNano: number;
  readonly totalDepositedNano: number;
  readonly maxDrawdownPpm: number;
}

export interface PromotionThresholdResult {
  readonly liveDaysPass: boolean;
  readonly pricedClosesPass: boolean;
  readonly profitFactorPass: boolean;
  readonly meanNetPnlPass: boolean;
  readonly maxDrawdownPass: boolean;
}

function profitFactorPass(c: PromotionThresholdInput): boolean {
  if (c.pricedCloses === 0) return false;
  if (c.profitFactorUnbounded) return true;
  const grossLosses = c.grossLossesNano / NANO;
  if (!(grossLosses > 0)) return false;
  const grossWins = c.grossWinsNano / NANO;
  return grossWins / grossLosses >= c.minProfitFactorPpm / 1_000_000;
}

function meanNetPnlPass(c: PromotionThresholdInput): boolean {
  if (c.pricedCloses === 0) return false;
  const meanNetPnl = ((c.netNegative ? -1 : 1) * (c.netAbsNano / NANO)) / c.pricedCloses;
  return meanNetPnl > c.minMeanNetNano / NANO;
}

function maxDrawdownPass(c: PromotionThresholdInput): boolean {
  if (!c.drawdownKnown || c.totalDepositedNano <= 0) return false;
  const maxDrawdownPct = (c.maxDrawdownNano / c.totalDepositedNano) * 100;
  return maxDrawdownPct <= c.maxDrawdownPpm / 10_000;
}

/** Promotion-readiness threshold checks on fixed-point metrics. */
export function promotionThresholdsOracle(c: PromotionThresholdInput): PromotionThresholdResult {
  const liveDays = c.liveSpanKnown ? c.liveSpanMs / MS_PER_DAY : null;
  const minLiveDays = c.minLiveMs / MS_PER_DAY;
  return {
    liveDaysPass: liveDays !== null && liveDays >= minLiveDays,
    pricedClosesPass: c.pricedCloses >= c.minPricedCloses,
    profitFactorPass: profitFactorPass(c),
    meanNetPnlPass: meanNetPnlPass(c),
    maxDrawdownPass: maxDrawdownPass(c),
  };
}

export interface LabelPointInput {
  readonly source: 0 | 1 | 2; // 0 other/unknown, 1 datapi, 2 geckoterminal
  readonly tvlKnown: boolean;
  readonly tvlNano: number;
  readonly volumeKnown: boolean;
  readonly volumeNano: number;
  readonly feesKnown: boolean;
  readonly feesNano: number;
}

export interface LabelInput {
  readonly points: ReadonlyArray<LabelPointInput>;
}

export interface LabelResult {
  readonly drain: LabelCode;
  readonly wash: LabelCode;
  readonly spike: LabelCode;
}

function labelCode(value: boolean | null): LabelCode {
  return value === null ? 0 : value ? 1 : 2;
}

/** System One observed-event labels over an already-windowed in-order point series. */
export function systemOneLabelsOracle(c: LabelInput): LabelResult {
  const snapshots = c.points.map((point, index) => ({
    timestamp: index,
    tvlUsd: point.tvlKnown ? point.tvlNano / NANO : null,
    volume24hUsd: point.volumeKnown ? point.volumeNano / NANO : null,
    fees24hUsd: point.feesKnown ? point.feesNano / NANO : null,
    statsSource: point.source === 1 ? "datapi" : point.source === 2 ? "geckoterminal" : null,
  }));
  const labels = deriveObservedEventLabels({
    openedAt: 0,
    closedAt: Math.max(0, c.points.length - 1),
    snapshots,
  });
  return {
    drain: labelCode(labels.drainRisk),
    wash: labelCode(labels.washManipulation),
    spike: labelCode(labels.spikeExhaustion),
  };
}
