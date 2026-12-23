/**
 * The v2 LP-score curve surface: the five dimension curves, their reference
 * constants and the Fabriq-documented weights, in one module so the score and
 * the lever report (`lp-score-levers.ts`) differentiate EXACTLY the same
 * formula. Fabriq publishes the dimensions and weights but not the curves, so
 * every mapping here is heuristic (`official: false`); the constants are the
 * calibration points recorded in `lp-score.ts`.
 *
 *  - profit_earned      S = 100(1 - e^(-grossProfit / reference))         saturating
 *  - capital_efficiency S = 100(1 - e^(-returnPct / 10))                   saturating
 *  - fee_efficiency     S = 100 * clamp01(retained / (fees + ILpos + rew)) linear
 *  - consistency        S = 100 * clamp01(raw)^0.45                        concave
 *  - loss_control       S = 100 * e^(-worstDepthPct / 3.5)                 exponential
 */
import type { LpScoreCurrency } from "./lp-score-types.js";

export const LP_SCORE_WEIGHTS = {
  profitEarned: 0.3,
  capitalEfficiency: 0.2,
  feeEfficiency: 0.2,
  consistency: 0.15,
  lossControl: 0.15,
} as const;

const LP_SCORE_REFERENCE_PROFIT = { usd: 100, sol: 1 } as const;
/** Fabriq's 30-day comparison/ranking qualifying-profit floor (diagnostic target only). */
export const LP_SCORE_QUALIFYING_PROFIT = { usd: 100, sol: 1 } as const;
const LP_SCORE_REFERENCE_RETURN_PCT = 10;
const LP_SCORE_CONSISTENCY_CURVE_EXPONENT = 0.45;
const LP_SCORE_LOSS_CONTROL_DECAY_PCT = 3.5;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function saturatingScore(value: number, reference: number): number {
  return 100 * (1 - Math.exp(-Math.max(value, 0) / reference));
}

export const LP_SCORE_CURVES = {
  /** profit_earned: saturating in positive gross PnL vs the currency reference. */
  profit: (grossProfit: number, currency: LpScoreCurrency): number =>
    saturatingScore(grossProfit, LP_SCORE_REFERENCE_PROFIT[currency]),
  profitReference: LP_SCORE_REFERENCE_PROFIT,
  /** capital_efficiency: saturating in grossProfit / capitalAtWork x 100. */
  capitalEfficiency: (returnOnCapitalPct: number | null): number | null =>
    returnOnCapitalPct === null
      ? null
      : saturatingScore(returnOnCapitalPct, LP_SCORE_REFERENCE_RETURN_PCT),
  capitalEfficiencyReferencePct: LP_SCORE_REFERENCE_RETURN_PCT,
  /**
   * fee_efficiency: retained fees after liquidity losses over fees + positive
   * non-fee profit. Partial credit survives a negative month; rewards-only or
   * IL-erased fees score 0.
   */
  feeEfficiency: (input: {
    readonly fees: number;
    readonly rewards: number;
    readonly liquidityPnl: number;
  }): number => {
    const fees = Math.max(input.fees, 0);
    const liquidityPnl = Number.isFinite(input.liquidityPnl) ? input.liquidityPnl : 0;
    const rewards = Math.max(input.rewards, 0);
    const retainedFees = Math.max(0, fees + Math.min(liquidityPnl, 0));
    const denominator = fees + Math.max(liquidityPnl, 0) + rewards;
    if (!(denominator > 0)) return 0;
    return 100 * clamp01(retainedFees / denominator);
  },
  /** fee_efficiency denominator a caller needs to price one unit of retained fee. */
  feeEfficiencyDenominator: (input: {
    readonly fees: number;
    readonly rewards: number;
    readonly liquidityPnl: number;
  }): number => {
    const fees = Math.max(input.fees, 0);
    const liquidityPnl = Number.isFinite(input.liquidityPnl) ? input.liquidityPnl : 0;
    const rewards = Math.max(input.rewards, 0);
    return fees + Math.max(liquidityPnl, 0) + rewards;
  },
  /** consistency: 100 x clamp01(raw)^exponent (raw = the 60/20/20 blend). */
  consistency: (rawFraction: number): number =>
    100 * Math.pow(clamp01(rawFraction), LP_SCORE_CONSISTENCY_CURVE_EXPONENT),
  consistencyExponent: LP_SCORE_CONSISTENCY_CURVE_EXPONENT,
  /** loss_control: 100 x exp(-worstDepthPct / decay). */
  lossControl: (worstDepthPct: number): number =>
    100 * Math.exp(-Math.max(worstDepthPct, 0) / LP_SCORE_LOSS_CONTROL_DECAY_PCT),
  lossControlDecayPct: LP_SCORE_LOSS_CONTROL_DECAY_PCT,
  weights: LP_SCORE_WEIGHTS,
} as const;

// ─── Curve derivatives and inversions (the lever surface) ───────────────────

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Raw-blend inversions need more digits: the concave exponent amplifies error. */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampScore(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}
/**
 * Weighted points per +1 unit of positive gross PnL. d/dg of the saturating
 * curve is (100 - score) / reference, so the headroom itself is the derivative.
 */
export function profitLeverSensitivity(
  score: number | null,
  currency: LpScoreCurrency,
): number | null {
  const current = clampScore(score);
  if (current === null) return null;
  const reference = LP_SCORE_CURVES.profitReference[currency];
  return round4((LP_SCORE_CURVES.weights.profitEarned * (100 - current)) / reference);
}

/** Gross profit needed to reach `score` on the profit curve (curve inverted). */
export function requiredProfitForScore(
  score: number | null,
  currency: LpScoreCurrency,
): number | null {
  const current = clampScore(score);
  if (current === null || current >= 100) return null;
  return round4(-LP_SCORE_CURVES.profitReference[currency] * Math.log(1 - current / 100));
}

/** Weighted points per +1pp of gross return on time-weighted capital at work. */
export function capitalEfficiencyLeverSensitivity(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null) return null;
  const reference = LP_SCORE_CURVES.capitalEfficiencyReferencePct;
  return round4((LP_SCORE_CURVES.weights.capitalEfficiency * (100 - current)) / reference);
}

/** Gross return on capital at work (%) needed to reach `score` on the curve. */
export function requiredCapitalEfficiencyForScore(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current >= 100) return null;
  return round4(-LP_SCORE_CURVES.capitalEfficiencyReferencePct * Math.log(1 - current / 100));
}

/**
 * Weighted points per +1 unit of RETAINED fee dollars (fee income that
 * survived liquidity losses). The curve is linear inside its clamp, so the
 * derivative is flat until retention tops out; a zero denominator means the
 * dimension cannot move at all.
 */
export function feeEfficiencyLeverSensitivity(denominator: number | null): number | null {
  const size = finiteOrNull(denominator);
  if (size === null || !(size > 0)) return null;
  return round4((LP_SCORE_CURVES.weights.feeEfficiency * 100) / size);
}

/**
 * Weighted points per +1 unit of the consistency raw blend (0..1). The concave
 * curve's derivative is unbounded at raw = 0, so the caller passes the score
 * and the raw is inverted from it; a zero score therefore reports no
 * sensitivity instead of an infinite one.
 */
export function consistencyLeverSensitivity(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current <= 0) return null;
  const exponent = LP_SCORE_CURVES.consistencyExponent;
  const raw = Math.pow(current / 100, 1 / exponent);
  if (!(raw > 0)) return null;
  const derivative = 100 * exponent * Math.pow(raw, exponent - 1);
  return round4(LP_SCORE_CURVES.weights.consistency * derivative);
}

/** Raw consistency blend (0..1) that produces `score` (curve inverted). */
export function requiredConsistencyRawForScore(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current <= 0) return null;
  return round6(Math.pow(current / 100, 1 / LP_SCORE_CURVES.consistencyExponent));
}

/** Weighted points per +1pp of worst realized depth (negative: deeper = worse). */
export function lossControlLeverSensitivity(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null) return null;
  return round4(
    -(LP_SCORE_CURVES.weights.lossControl * current) / LP_SCORE_CURVES.lossControlDecayPct,
  );
}

/** Worst-depth percent that produces `score` on the decay curve (inverted). */
export function requiredDepthForScore(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current <= 0) return null;
  return round4(-LP_SCORE_CURVES.lossControlDecayPct * Math.log(current / 100));
}
