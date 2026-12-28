/**
 * Opt-in normal-lane below-spot one-sided BidAsk entry planner (pure).
 *
 * Live December data showed the normal lane's only winning leg was
 * single-sided-Y (`+$19.09`, 66.2% WR vs two-sided `-$9.53`), while 100% of
 * normal entries ran centered `spot` and top DLMM LPs use below-spot one-sided
 * `BidAsk`. This resolver produces that shape deliberately:
 *
 * - band sits wholly BELOW the active bin with at least
 *   `MIN_ENTRY_EMPTY_BIN_MARGIN` empty bins between its upper edge and the
 *   active bin (`upperBinId = activeBinId - MIN_ENTRY_EMPTY_BIN_MARGIN -
 *   dipOffsetBins`), so `resolveEntryRangeSupport`'s forced-Y branch and
 *   `resolveFundedBinBounds`'s PR #887 funded-bounds accounting both accept it;
 * - band width (`bandBins`) preserves the full span the entry half-width
 *   would fund (`2 × halfWidthBins + 1`) minus the empty-bin margin and the
 *   dip, floored at `NORMAL_BIDASK_MIN_BAND_BINS` (default 60) so adaptive
 *   shrink cannot collapse a winning 60+ bin bid into the losing <60-bin
 *   cohort, and capped at one Meteora position (`maxBins - 1`, ≤ 69);
 * - distribution is `bidask`, forced single-sided quote leg `y` on a
 *   SOL-quoted pool (the lane's hard quote guard lives in the call site).
 *
 * Disabled by default (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true` opts in),
 * major pairs are untouched, and invalid inputs fall back to the standard
 * centered planning by returning `null`.
 */
import { SOL_MINT } from "./constants.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "./entry-range-guard.js";
import { dipOffsetBinsForPct } from "./strategy-service.js";
import type { BelowSpotBidAskPlan } from "./types.js";

const NORMAL_BELOW_SPOT_BIDASK_ENV = "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED";
/** Default depth floor for a below-spot bid (one Meteora position is 70 bins). */
const DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS = 60;

/** Read the opt-in switch from an explicit env map (never cached). */
export function normalBelowSpotBidAskEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[NORMAL_BELOW_SPOT_BIDASK_ENV] === "true";
}

interface NormalBelowSpotBidAskInput {
  readonly activeBinId: number;
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly dipOffsetPct: number;
  readonly maxBins: number;
  /** Depth floor (bins) the band never shrinks below; clamped to maxBins - 1. */
  readonly minBandBins?: number | undefined;
  readonly isMajor: boolean;
  readonly enabled: boolean;
}

/** True only for the SOL quote leg: the lane never deploys a USDC/etc bid. */
export function isNormalBidAskSolQuote(tokenY: string | null | undefined): boolean {
  return tokenY === SOL_MINT;
}

function isFiniteInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Dip fraction: 0 (flush under the margin) through 1 (exclusive). */
function isDipFraction(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value < 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function validGeometryInput(input: NormalBelowSpotBidAskInput): boolean {
  if (!isFiniteInteger(input.activeBinId)) return false;
  if (!isPositiveFinite(input.binStep)) return false;
  if (!isPositiveFinite(input.halfWidthBins)) return false;
  if (!isFiniteInteger(input.maxBins)) return false;
  if (input.maxBins < 2) return false;
  if (input.minBandBins !== undefined) {
    if (!Number.isFinite(input.minBandBins) || input.minBandBins < 1) return false;
  }
  return true;
}

function validPlanInput(input: NormalBelowSpotBidAskInput): boolean {
  if (!input.enabled) return false;
  if (input.isMajor) return false;
  if (!validGeometryInput(input)) return false;
  return isDipFraction(input.dipOffsetPct);
}

/**
 * Resolve the deliberate below-spot one-sided BidAsk plan for a normal-lane
 * entry. Null (fall back to standard centered planning) when disabled, on a
 * major pair, or when any input is unusable.
 */
export function resolveNormalBelowSpotBidAskPlan(
  input: NormalBelowSpotBidAskInput,
): BelowSpotBidAskPlan | null {
  if (!validPlanInput(input)) return null;
  const halfWidthBins = Math.floor(input.halfWidthBins);
  if (halfWidthBins < 1) return null;
  const maxBandBins = input.maxBins - 1;
  const minBandBins = Math.min(
    Math.max(1, Math.floor(input.minBandBins ?? DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS)),
    maxBandBins,
  );
  const rawDipBins = Math.abs(dipOffsetBinsForPct(input.binStep, input.dipOffsetPct));
  // At least one bin of dip keeps the upper edge at or below `active - 2`
  // (margin 1 + dip 1), so forcedYSupport always has its empty-bin margin.
  const dipOffsetBins = Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
  // Preserve the full span the configured half-width would fund, but never
  // shrink below the depth floor (the <60-bin live cohort lost money) and
  // never exceed one Meteora position (maxBins - 1).
  const fullSpan = 2 * halfWidthBins + 1;
  const bandBins = clamp(
    fullSpan - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins,
    minBandBins,
    maxBandBins,
  );
  const upperBinId = input.activeBinId - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins;
  const lowerBinId = upperBinId - bandBins + 1;
  return {
    strategySpec: "bidask",
    forceSingleSided: "y",
    lowerBinId,
    upperBinId,
    dipOffsetBins,
    dipOffsetPct: input.dipOffsetPct,
    bandBins,
  };
}

/** Audit/reasoning suffix naming the deliberate below-spot BidAsk band. */
export function normalBelowSpotBidAskReasonSuffix(plan: BelowSpotBidAskPlan): string {
  return ` [below-spot-bidask:y lower=${plan.lowerBinId} upper=${plan.upperBinId} band=${plan.bandBins}bins dip=${plan.dipOffsetBins}bins]`;
}
