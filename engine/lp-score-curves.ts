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
