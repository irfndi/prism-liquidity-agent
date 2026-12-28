// Frozen parity/test oracle for the `entry-band` Blood kernel family.
//
// The production entry-band decision became Blood primary in Phase 4 batch 3
// and the duplicated `fitsBelowMarketBand` predicate was retired. This copy
// freezes the fixture-authoring expectations used by
// `scripts/blood/gen-entry-band-fixtures.ts` and `scripts/blood/parity-entry-band.ts`;
// the committed fixture table is the contract.
import type { EntryDepositMode, EntrySingleSidedSide } from "../../engine/types.js";

const MIN_ENTRY_EMPTY_BIN_MARGIN = 1;

export function frozenMinDipOffsetBins(halfWidthBins: number): number {
  const halfWidth = Number.isFinite(halfWidthBins) ? Math.floor(halfWidthBins) : 0;
  return -(halfWidth + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN);
}

/** Forced-Y below-market band fit: `upper = active + offset + halfWidth` must
 *  stay at or below `active - 1 - margin`. */
export function frozenEntryBandFits(dipOffset: number, halfWidthBins: number): boolean {
  return dipOffset <= frozenMinDipOffsetBins(halfWidthBins);
}

export type FrozenEntryBandFundedBounds =
  | { readonly ok: true; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly ok: false; readonly reason: string };

function finiteInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

/** Frozen copy of the width-preserving-free P0-1 funded clamp. */
interface FrozenFundedRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

function frozenFundedSingleY(
  lower: number,
  upper: number,
  active: number,
  forcedSide: EntrySingleSidedSide | undefined,
): FrozenFundedRange {
  if (forcedSide === "y") {
    return upper >= active
      ? { lowerBinId: lower, upperBinId: active - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN }
      : { lowerBinId: lower, upperBinId: upper };
  }
  return { lowerBinId: lower, upperBinId: Math.min(upper, active) };
}

function frozenFundedSingleX(
  lower: number,
  upper: number,
  active: number,
  forcedSide: EntrySingleSidedSide | undefined,
): FrozenFundedRange {
  if (forcedSide === "x") {
    return lower <= active
      ? { lowerBinId: active + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN, upperBinId: upper }
      : { lowerBinId: lower, upperBinId: upper };
  }
  return { lowerBinId: Math.max(lower, active), upperBinId: upper };
}

export function frozenResolveFundedBinBoundsClamped(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): FrozenEntryBandFundedBounds {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) {
    return { ok: false, reason: "non-integer bin ids" };
  }
  if (lowerBinId > upperBinId) {
    return { ok: false, reason: `inverted range ${lowerBinId}..${upperBinId}` };
  }
  const bounds =
    depositMode === "single-sided-y"
      ? frozenFundedSingleY(lowerBinId, upperBinId, activeBinId, forcedSide)
      : depositMode === "single-sided-x"
        ? frozenFundedSingleX(lowerBinId, upperBinId, activeBinId, forcedSide)
        : { lowerBinId, upperBinId };
  if (bounds.lowerBinId > bounds.upperBinId) {
    return {
      ok: false,
      reason: `deposit mode ${depositMode} has no funded bins in range ${lowerBinId}..${upperBinId} at active bin ${activeBinId}`,
    };
  }
  return { ok: true, lowerBinId: bounds.lowerBinId, upperBinId: bounds.upperBinId };
}

export function frozenClassifyOorSide(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
): "above" | "below" | null {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) return null;
  if (activeBinId > upperBinId) return "above";
  if (activeBinId < lowerBinId) return "below";
  return null;
}
