/**
 * Paper-only SOL deep-bid research lane — pure policy helpers.
 *
 * Decoded competitor-bot playbook (2026-12): single-sided SOL (quote Y) bids
 * placed as a flat spot range below the active bin, upper edge just under
 * market and lower edge deep (~71% drop median). Unfilled bands are repriced
 * upward on a short clock; filled positions wait for selling-volume exhaustion
 * and sell the acquired token back to SOL via Jupiter. This lane exists ONLY
 * to research that playbook in paper: it must never run live (config load
 * refuses SOL_BID_RESEARCH_ENABLED outside PAPER_TRADING), and every behavior
 * is isolated behind its own profile/config directory.
 *
 * Pure functions only — geometry, paper fill evidence, and close-cost math.
 * Wiring lives in program.ts/config-service.ts/pnl.ts.
 */

import { MAX_SINGLE_POSITION_WIDTH_BINS } from "./strategy-service.js";

/** Default lower-edge drop for the decoded bot's median deep bid. */
export const SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT = 0.71;
/** Bounds for SOL_BID_RESEARCH_DEPTH_PCT. */
export const SOL_BID_RESEARCH_MIN_DEPTH_PCT = 0.05;
export const SOL_BID_RESEARCH_MAX_DEPTH_PCT = 0.95;
/** Default modeled Jupiter exit shortfall on the token-X leg only. */
export const SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT = 0.03;

/**
 * Paper-only guard: the lane is active only when enabled AND paperTrading.
 * Config load additionally dies on enabled+live, so a mis-provisioned live
 * service can never fall through to a live strategy.
 */
export function solBidResearchActive(enabled: boolean | undefined, paperTrading: boolean): boolean {
  return enabled === true && paperTrading === true;
}

export type SolBidBandInfeasibleReason = "invalid-input" | "width-exceeded";

export interface SolBidBandOk {
  readonly feasible: true;
  /** Center offset from the active bin; negative (band wholly below market). */
  readonly dipOffsetBins: number;
  /** Half-width for strategy.recommendBinRange (>= 1). */
  readonly halfWidthBins: number;
  /** Odd bin count, 2*halfWidth+1; lower offset -binCount, upper offset -1. */
  readonly binCount: number;
  /** Unrounded bins needed to cover the requested depth. */
  readonly requiredBinCount: number;
  /** Actual price drop from the active bin to the lower edge (0..1). */
  readonly coveredDropPct: number;
  /** Whether the band fits Prism's single-position on-chain width cap. */
  readonly onchainFeasible: boolean;
}

export interface SolBidBandInfeasible {
  readonly feasible: false;
  readonly reason: SolBidBandInfeasibleReason;
  readonly requiredBinCount: number | null;
  readonly maxWidthBins: number;
}

export type SolBidBandResult = SolBidBandOk | SolBidBandInfeasible;

/** True when a band's bin count fits the single-position on-chain cap. */
export function isSolBidOnchainFeasible(binCount: number): boolean {
  return Number.isInteger(binCount) && binCount >= 3 && binCount <= MAX_SINGLE_POSITION_WIDTH_BINS;
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Band-width feasibility: a positive required bin count within the cap. */
export function solBidWidthFeasible(requiredBinCount: number, maxWidthBins: number): boolean {
  return (
    Number.isInteger(requiredBinCount) && requiredBinCount > 0 && maxWidthBins >= requiredBinCount
  );
}

/**
 * Resolve the deep flat SOL bid band from the active bin:
 *
 *   price drop at bin offset -k = 1 - (1 + binStep/1e4)^-k
 *
 * The range sits wholly below the active bin (upper offset -1) and covers the
 * requested lower-edge depth. The symmetric recommendBinRange representation
 * needs an odd bin count; an even requirement rounds up one bin. Bands whose
 * count exceeds `maxWidthBins` are infeasible (caller skips/rejects the
 * entry — never silently shrinks the research hypothesis). The default max is
 * Prism's single-position on-chain cap; paper research may pass a wider
 * `maxWidthBins` and record `onchainFeasible: false` for feasibility analysis.
 */
function invalidBand(maxWidthBins: number): SolBidBandInfeasible {
  return {
    feasible: false,
    reason: "invalid-input",
    requiredBinCount: null,
    maxWidthBins: Number.isFinite(maxWidthBins) ? maxWidthBins : 0,
  };
}

function widthExceededBand(requiredBinCount: number, maxWidthBins: number): SolBidBandInfeasible {
  return { feasible: false, reason: "width-exceeded", requiredBinCount, maxWidthBins };
}

function isValidBandInput(
  input: { readonly binStep: number; readonly depthPct: number },
  maxWidthBins: number,
): boolean {
  return (
    isFinitePositive(input.binStep) &&
    Number.isFinite(input.depthPct) &&
    input.depthPct > 0 &&
    input.depthPct < 1 &&
    Number.isFinite(maxWidthBins) &&
    maxWidthBins >= 3
  );
}

function oddRequiredBins(requiredBinCount: number): number {
  // Symmetric range needs odd bin count; a single-bin range is rejected by
  // the risk gate (upper must be > lower), so the minimum is 3 bins.
  const odd = requiredBinCount % 2 === 0 ? requiredBinCount + 1 : requiredBinCount;
  return Math.max(3, odd);
}

export function resolveSolBidBand(input: {
  readonly binStep: number;
  readonly depthPct: number;
  readonly maxWidthBins?: number | undefined;
}): SolBidBandResult {
  const maxWidthBins = input.maxWidthBins ?? MAX_SINGLE_POSITION_WIDTH_BINS;
  if (!isValidBandInput(input, maxWidthBins)) return invalidBand(maxWidthBins);
  const step = 1 + input.binStep / 10_000;
  if (!(step > 1)) return invalidBand(maxWidthBins);
  const requiredBinCount = Math.ceil(-Math.log(1 - input.depthPct) / Math.log(step));
  if (!Number.isFinite(requiredBinCount) || requiredBinCount < 1) {
    return invalidBand(maxWidthBins);
  }
  const binCount = oddRequiredBins(requiredBinCount);
  if (!solBidWidthFeasible(binCount, maxWidthBins)) {
    return widthExceededBand(requiredBinCount, maxWidthBins);
  }
  const coveredDropPct = 1 - Math.pow(step, -binCount);
  // Floating point could leave the rounded count a hair short of the request;
  // fail closed rather than call it covered.
  if (coveredDropPct + 1e-12 < input.depthPct) {
    return widthExceededBand(requiredBinCount, maxWidthBins);
  }
  const halfWidthBins = (binCount - 1) / 2;
  return {
    feasible: true,
    dipOffsetBins: -(halfWidthBins + 1),
    halfWidthBins,
    binCount,
    requiredBinCount,
    coveredDropPct,
    onchainFeasible: isSolBidOnchainFeasible(binCount),
  };
}

/** The band wholly-below-market invariant: upper offset is always -1. */
export function solBidBandUpperOffset(band: SolBidBandOk): number {
  return band.dipOffsetBins + band.halfWidthBins;
}

export interface SolBidFillFacts {
  readonly activeBinId: number | null | undefined;
  readonly upperBinId: number | null | undefined;
  readonly cumulativeFeesClaimedUsd: number | null | undefined;
  /** Positive paper snapshot evidence of an in-range scan since the anchor. */
  readonly inRangeObservedSinceAnchor: boolean;
}

/**
 * Paper fill evidence for a SOL deep-bid position. Entry always starts with
 * the band wholly below market, so any later active bin at or below the upper
 * edge proves price crossed into the band (including a gap-down below the
 * lower edge). Positive booked fees or a recorded in-range snapshot prove a
 * prior cross-touch after recovery. Unknown/invalid inputs fail closed.
 */
export function solBidObservationIsFilled(facts: SolBidFillFacts): boolean {
  if (facts.inRangeObservedSinceAnchor === true) return true;
  const fees = facts.cumulativeFeesClaimedUsd;
  if (fees != null && Number.isFinite(fees) && fees > 0) return true;
  const active = facts.activeBinId;
  const upper = facts.upperBinId;
  if (active == null || upper == null) return false;
  if (!Number.isFinite(active) || !Number.isFinite(upper)) return false;
  return active <= upper;
}

export interface SolBidPaperCloseCostsInput {
  readonly positionSizeUsd: number;
  readonly ageDays: number;
  readonly cumulativeGrossFeesUsd: number;
  /** Modeled exit swap shortfall as a fraction (0.03 = 3%). */
  readonly exitSwapCostPct: number | undefined;
  /** USD value of the acquired token-X leg at exit (quote is not swapped). */
  readonly xLegValueUsd: number;
  readonly harvestCostUsd: number | undefined;
  readonly conversionCostPct: number | undefined;
  readonly txCostUsd: number | undefined;
}

function finiteNonNegative(value: number | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

function clampUnit(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Paper exit cost for the SOL deep-bid lane. Unlike the generic round-trip
 * model (2 swap legs on full deposited size), a single-sided SOL bid needs NO
 * entry swap and only the acquired token-X leg is sold back to SOL at exit.
 * Charging a round-trip swap on the full deposit would massively overstate
 * costs for the bot's mostly-unfilled positions (76% convert almost nothing).
 * Tx gas (entry+exit), harvest accrual, and fee-conversion haircut stay.
 */
export function solBidPaperCloseCostsUsd(input: SolBidPaperCloseCostsInput): number {
  if (!isFinitePositive(input.positionSizeUsd)) return 0;
  const exitSwapCostPct = clampUnit(input.exitSwapCostPct);
  const xLegValueUsd = Math.max(0, finiteNonNegative(input.xLegValueUsd));
  const txCostUsd = finiteNonNegative(input.txCostUsd);
  const harvestCostUsd = finiteNonNegative(input.harvestCostUsd);
  const ageDays = Number.isFinite(input.ageDays) && input.ageDays > 0 ? input.ageDays : 0;
  const grossFeesUsd = finiteNonNegative(input.cumulativeGrossFeesUsd);
  const conversionCostPct = clampUnit(input.conversionCostPct);
  const total =
    exitSwapCostPct * xLegValueUsd +
    2 * txCostUsd +
    harvestCostUsd * ageDays +
    conversionCostPct * grossFeesUsd;
  return Number.isFinite(total) ? Math.max(total, 0) : 0;
}

/** Metadata key holding the anchor-scoped paper fill marker for a position. */
export function solBidFillMetadataKey(positionId: string): string {
  return `solbidfill:${positionId}`;
}

export interface SolBidFillAnchor {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly lastRebalanceAt: number;
  readonly valuationAnchorBinId?: number | null | undefined;
}

/**
 * Anchor identity for a paper fill marker: bounds + rebalance stamp + anchor
 * bin change whenever an authorized re-anchor creates a fresh bid. Storing the
 * identity in the value lets readers reject a stale marker even if clearing
 * the metadata write failed or the process restarted mid-cycle.
 */
export function solBidFillAnchorKey(anchor: SolBidFillAnchor): string {
  const anchorBin = anchor.valuationAnchorBinId ?? "none";
  return `${anchor.lowerBinId}:${anchor.upperBinId}:${anchor.lastRebalanceAt}:${anchorBin}`;
}

/** True only when the stored marker is a non-empty exact match for this anchor. */
export function solBidFillMarkerMatches(
  stored: string | null | undefined,
  anchor: SolBidFillAnchor,
): boolean {
  return stored != null && stored.length > 0 && stored === solBidFillAnchorKey(anchor);
}
