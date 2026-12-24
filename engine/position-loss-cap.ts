/**
 * Left-tail hard stop (ledger-driven): age-free EXIT when mark PnL
 * (current + claimed fees + rewards − deposited) falls to or below
 * -(deposited × maxLossPct). Capital protection — independent of trailing
 * stop (peak-based) and of economic-exit maturity.
 */

interface PositionLossCapInput {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /** Fraction of deposited USD. ≤0 disables. Clamped to [0, 1] when active. */
  readonly maxLossPct: number;
}

function finiteNonNeg(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

/** Unrealized total PnL including claimed fees/rewards (same shape as engine PnL). */
function positionMarkPnlUsd(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  const { depositedUsd, currentValueUsd, cumulativeFeesClaimedUsd, cumulativeRewardsClaimedUsd } =
    input;
  if (
    !finiteNonNeg(depositedUsd) ||
    depositedUsd <= 0 ||
    !Number.isFinite(currentValueUsd) ||
    !finiteNonNeg(cumulativeFeesClaimedUsd) ||
    !finiteNonNeg(cumulativeRewardsClaimedUsd)
  ) {
    return null;
  }
  return currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd - depositedUsd;
}

/**
 * Mark loss as a FRACTION of the deposit (positive = loss, e.g. 0.05 = −5%),
 * over the same identity as the loss cap (current value + claimed fees +
 * claimed rewards − deposited). Null when the basis is unpriceable.
 */
export function positionLossFraction(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  if (!(input.depositedUsd > 0)) return null;
  const pnl = positionMarkPnlUsd(input);
  return pnl === null ? null : -pnl / input.depositedUsd;
}

/** True when mark PnL ≤ -(deposited × maxLossPct). */
export function isPositionLossCapBreached(input: PositionLossCapInput): boolean {
  const pct = input.maxLossPct;
  if (!Number.isFinite(pct) || pct <= 0) return false;
  const floorPct = Math.min(pct, 1);
  const pnl = positionMarkPnlUsd(input);
  if (pnl === null) return false;
  return pnl <= -(input.depositedUsd * floorPct);
}

/** Bracket-tagged EXIT reasoning for ledger slicing. */
export function positionLossCapReasoning(input: PositionLossCapInput): string {
  const pnl = positionMarkPnlUsd(input) ?? 0;
  const pct = Math.min(Math.max(input.maxLossPct, 0), 1);
  const lossPct = input.depositedUsd > 0 ? (-pnl / input.depositedUsd) * 100 : 0;
  return `[position-loss-cap] mark PnL $${pnl.toFixed(2)} (${lossPct.toFixed(1)}% of deposit) ≤ -${(pct * 100).toFixed(0)}% floor`;
}

/**
 * Loss-cap ordering guard (PRIS-18 ledger proposal 3): when a position
 * breaches the loss cap, the cap branch must win over the drift-volatility
 * branch at the same decision point. Phase 1 already checks the cap before
 * Phase 2's volatility exit, but a skipped/unfresh Phase 1 mark left the
 * volatility branch able to emit a confidence-0.8 exit on a position the cap
 * owned (the -$13.04 SOL/HYPE volatility close realized -69% of deposit).
 * A blind/unpriceable mark keeps the volatility verdict (never fabricate a
 * cap breach from a stale mark).
 */
export interface PreVolatilityExitInput extends PositionLossCapInput {
  readonly markUsable: boolean;
}

export type PreVolatilityExit =
  | { readonly kind: "loss-cap"; readonly reasoning: string }
  | { readonly kind: "volatility" };

export function capExitBeforeVolatility(input: PreVolatilityExitInput): PreVolatilityExit {
  if (input.markUsable && isPositionLossCapBreached(input)) {
    return { kind: "loss-cap", reasoning: positionLossCapReasoning(input) };
  }
  return { kind: "volatility" };
}
