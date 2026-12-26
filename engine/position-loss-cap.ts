/**
 * Left-tail hard stop (ledger-driven): age-free EXIT when mark PnL
 * (current + claimed fees + rewards − deposited) falls to or below
 * -(deposited × maxLossPct). Capital protection — independent of trailing
 * stop (peak-based) and of economic-exit maturity.
 */

import { entryDepositModeFromLegs } from "./entry-range-guard.js";

const DEFAULT_MAX_POSITION_LOSS_PCT = 0.35;

interface MaxPositionLossPctConfig {
  readonly maxPositionLossPct?: number | undefined;
  readonly singleSidedMaxPositionLossPct?: number | undefined;
}

/**
 * The ENTRY-state fields classification may read. `activeBinId` on a persisted
 * position is the ENTER / REBALANCE active bin (the per-cycle mark refresh
 * never mutates it), NOT the live drifting bin — see `updatePositionCycleState`
 * in `engine/db/positions.ts`. Range bounds are the recorded entry range.
 */
interface EntrySidednessPosition {
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly valuationAnchorBinId?: number | null | undefined;
  readonly activeBinId: number;
}

type EntrySidedness = "single-sided-x" | "single-sided-y" | null;

function knownLegAmount(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function finiteInt(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && Number.isInteger(value);
}

/** Leg-based classification; "unknown" means legacy rows without entry legs. */
function singleSidednessFromLegs(pos: EntrySidednessPosition): EntrySidedness | "unknown" {
  if (!knownLegAmount(pos.entryAmountXUsd) || !knownLegAmount(pos.entryAmountYUsd)) {
    return "unknown";
  }
  const mode = entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd);
  return mode === "two-sided" ? null : mode;
}

/**
 * Legacy fallback: the entry/rebalance anchor vs the recorded funded range.
 * An anchor INSIDE the range cannot prove a single-sided deposit, so
 * unknown-shape rows keep the tighter base cap.
 */
function singleSidednessFromAnchor(pos: EntrySidednessPosition): EntrySidedness {
  const anchor = pos.valuationAnchorBinId ?? pos.activeBinId;
  if (!finiteInt(anchor) || !finiteInt(pos.lowerBinId) || !finiteInt(pos.upperBinId)) return null;
  if (pos.lowerBinId > pos.upperBinId) return null;
  if (pos.upperBinId < anchor) return "single-sided-y";
  if (pos.lowerBinId > anchor) return "single-sided-x";
  return null;
}

/**
 * Classify a position as single-sided from its ENTRY state ONLY. A two-sided
 * range contains its entry/rebalance anchor by construction, so a range wholly
 * below the anchor is a single-sided Y (quote/bid) entry and one wholly above
 * it is single-sided X (base/ask). Live `activeBinId` drift can never flip a
 * two-sided entry that moved out of range.
 */
function entrySingleSidedness(pos: EntrySidednessPosition): EntrySidedness {
  const fromLegs = singleSidednessFromLegs(pos);
  return fromLegs === "unknown" ? singleSidednessFromAnchor(pos) : fromLegs;
}

/**
 * Resolve the loss cap that applies to ONE position.
 *
 * - `singleSidedMaxPositionLossPct` unset/≤0/non-finite → `maxPositionLossPct`
 *   (default 0.35) unchanged: byte-identical default behavior.
 * - Dedicated cap > 0 AND the position entered single-sided → the dedicated
 *   cap. It still applies when `maxPositionLossPct` is 0: each cap is its own
 *   switch, and an operator who sets only the single-sided floor expects it to
 *   enforce on single-sided bids.
 * - Two-sided or unknown shape → `maxPositionLossPct` (0 = disabled).
 */
export function resolveEffectiveMaxPositionLossPct(
  config: MaxPositionLossPctConfig,
  pos: EntrySidednessPosition,
): number {
  const base = config.maxPositionLossPct ?? DEFAULT_MAX_POSITION_LOSS_PCT;
  const dedicated = config.singleSidedMaxPositionLossPct;
  if (dedicated === undefined || !Number.isFinite(dedicated) || dedicated <= 0) return base;
  return entrySingleSidedness(pos) === null ? base : dedicated;
}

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
