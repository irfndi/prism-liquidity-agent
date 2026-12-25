/**
 * The v2 LP-score curve surface: the five dimension curves, their reference
 * constants and the Fabriq-documented weights, in one module so the score and
 * the lever report (`lp-score-levers.ts`) differentiate EXACTLY the same
 * formula. Fabriq publishes the dimensions and weights but not the curves, so
 * every mapping here is heuristic (`official: false`); the constants are the
 * calibration points recorded in `lp-score.ts`.
 *
 * Recalibrated against the 2026-12-23 Fabriq anchors (issue #726):
 *  - profit_earned      S = 100(1 - e^(-max(netPnl, 0) / ref))             net PnL, ref $50 / 0.5 SOL
 *  - capital_efficiency S = 100(1 - e^(-depositReturnPct / 1.33))          committed deposits, saturating
 *  - fee_efficiency     S = 100 * e^(-0.65 * max(0, -IL) / fees)           exponential partial credit
 *  - consistency        S = 100 * clamp01(raw)^0.45                        concave
 *  - loss_control       S = 100 * e^(-worstDepthPct / 3.5)                 exponential
 *
 * The pre-recalibration curves used gross profit for profit/capital and a hard
 * clamp for fee efficiency, which scored a slightly net-negative churny month
 * at profit 27.5 / capital 100 / fee 0 against Fabriq's 2 / 58 / 52.
 */
import type { LpScoreCurrency } from "./lp-score-types.js";

export const LP_SCORE_WEIGHTS = {
  profitEarned: 0.3,
  capitalEfficiency: 0.2,
  feeEfficiency: 0.2,
  consistency: 0.15,
  lossControl: 0.15,
} as const;

const LP_SCORE_REFERENCE_PROFIT = { usd: 50, sol: 0.5 } as const;
/** Fabriq's 30-day comparison/ranking qualifying-profit floor (diagnostic target only). */
export const LP_SCORE_QUALIFYING_PROFIT = { usd: 100, sol: 1 } as const;
const LP_SCORE_REFERENCE_DEPOSIT_RETURN_PCT = 1.33;
const LP_SCORE_FEE_EFFICIENCY_DECAY = 0.65;
const LP_SCORE_CONSISTENCY_CURVE_EXPONENT = 0.45;
const LP_SCORE_LOSS_CONTROL_DECAY_PCT = 3.5;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function saturatingScore(value: number, reference: number): number {
  const finite = Number.isFinite(value) ? value : 0;
  return 100 * (1 - Math.exp(-Math.max(finite, 0) / reference));
}

export const LP_SCORE_CURVES = {
  /**
   * profit_earned: saturating in positive NET PnL vs the currency reference.
   * Negative net PnL scores 0 (no credit for a losing month); +$4.42 scores
   * ~8.5 against the 2026-12-23 week anchor (8).
   */
  profit: (netPnl: number, currency: LpScoreCurrency): number =>
    saturatingScore(netPnl, LP_SCORE_REFERENCE_PROFIT[currency]),
  profitReference: LP_SCORE_REFERENCE_PROFIT,
  /**
   * capital_efficiency: saturating in grossProfit / totalDeposits x 100. The
   * pre-recalibration time-weighted average-capital denominator shrank to a
   * few percent of cumulative deposits on a high-churn book and pinned the
   * curve at 100; total deposited capital is the committed-capital base that
   * maps the 2026-12-23 anchor (1.16% -> ~58) without saturating.
   */
  capitalEfficiency: (depositReturnPct: number | null): number | null =>
    depositReturnPct === null
      ? null
      : saturatingScore(depositReturnPct, LP_SCORE_REFERENCE_DEPOSIT_RETURN_PCT),
  capitalEfficiencyReferencePct: LP_SCORE_REFERENCE_DEPOSIT_RETURN_PCT,
  /**
   * fee_efficiency: signed IL/fee burden ratio. 0 means fees were fully
   * retained (or liquidity PnL was positive); 1 means liquidity losses equal
   * fees. Null when there are no fees to evaluate (rewards-only).
   */
  feeEfficiencyBurdenRatio: (input: {
    readonly fees: number;
    readonly rewards: number;
    readonly liquidityPnl: number;
  }): number | null => {
    const fees = Math.max(input.fees, 0);
    if (!(fees > 0)) return null;
    const liquidityPnl = Number.isFinite(input.liquidityPnl) ? input.liquidityPnl : 0;
    return Math.max(0, -liquidityPnl) / fees;
  },
  /**
   * fee_efficiency: exponential decay in the IL/fee burden ratio instead of a
   * hard clamp. Liquidity losses slightly above fees keep partial credit
   * (fees $36.45, IL -$36.94 -> ~51.8 vs Fabriq 52) rather than collapsing
   * to 0; rewards-only (no fees) still scores 0.
   */
  feeEfficiency: (input: {
    readonly fees: number;
    readonly rewards: number;
    readonly liquidityPnl: number;
  }): number => {
    const burden = LP_SCORE_CURVES.feeEfficiencyBurdenRatio(input);
    if (burden === null) return 0;
    return 100 * Math.exp(-LP_SCORE_FEE_EFFICIENCY_DECAY * burden);
  },
  feeEfficiencyDecay: LP_SCORE_FEE_EFFICIENCY_DECAY,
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
/**
 * Weighted points per +1 unit of positive net PnL. d/dg of the saturating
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

/** Net PnL needed to reach `score` on the profit curve (curve inverted). */
export function requiredProfitForScore(
  score: number | null,
  currency: LpScoreCurrency,
): number | null {
  const current = clampScore(score);
  if (current === null || current >= 100) return null;
  return round4(-LP_SCORE_CURVES.profitReference[currency] * Math.log(1 - current / 100));
}

/** Weighted points per +1pp of gross return on committed deposits. */
export function capitalEfficiencyLeverSensitivity(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null) return null;
  const reference = LP_SCORE_CURVES.capitalEfficiencyReferencePct;
  return round4((LP_SCORE_CURVES.weights.capitalEfficiency * (100 - current)) / reference);
}

/** Gross return on committed deposits (%) needed to reach `score` on the curve. */
export function requiredCapitalEfficiencyForScore(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current >= 100) return null;
  return round4(-LP_SCORE_CURVES.capitalEfficiencyReferencePct * Math.log(1 - current / 100));
}

/**
 * Weighted points per +1 unit of the IL/fee burden ratio (negative: more IL
 * burden lowers the score). S = 100 e^(-k r) => dS/dr = -k S; null when the
 * score is unknown or zero.
 */
export function feeEfficiencyLeverSensitivity(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current <= 0) return null;
  return round4(
    -LP_SCORE_CURVES.weights.feeEfficiency * LP_SCORE_CURVES.feeEfficiencyDecay * current,
  );
}

/** IL/fee burden ratio that produces `score` on the fee curve (inverted). */
export function requiredFeeBurdenRatioForScore(score: number | null): number | null {
  const current = clampScore(score);
  if (current === null || current <= 0 || current >= 100) return null;
  return round4(-Math.log(current / 100) / LP_SCORE_CURVES.feeEfficiencyDecay);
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
