/**
 * Entry range/deposit compatibility guard (pure).
 *
 * Field incident 2026-12-15: every launch-runner / TA limit-proxy dip entry
 * anchored its range wholly BELOW the active bin but forced a single-sided-X
 * deposit (the base/memecoin leg). In DLMM a range below market needs the
 * quote leg (Y); AddLiquidityByStrategy2 accepted the tx and landed 0/0
 * tokens on-chain, leaving an empty Meteora position and a phantom-basis
 * risk (caught by the zero-fill / stale-read guards). This module makes the
 * illegal shape impossible to broadcast: a deposit leg is compatible with
 * the range only when at least one bin can accept it, and the SDK's active
 * bin slippage tolerance is tightened to the distance to the nearest
 * incompatible edge so a moving active bin fails simulation instead of
 * landing a zero/partial fill.
 */
import type { EntrySingleSidedSide } from "./types.js";

export interface EntryRangeSupportInput {
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly depositXAtomic: bigint;
  readonly depositYAtomic: bigint;
  readonly forcedSide?: EntrySingleSidedSide | undefined;
}

export type EntryRangeSupport =
  | { readonly ok: true; readonly maxActiveBinSlippageBins: number }
  | { readonly ok: false; readonly reason: string };

/** Upper bound on the SDK active-bin slippage tolerance (bins). */
export const MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS = 50;

/**
 * Empty bins a forced single-sided band must keep between itself and the
 * active bin. A band ending AT `active - 1` is still "wholly below market" by
 * the letter, but every bin in it shares an edge with the active bin, so the
 * guard has no margin to tolerate an active-bin move and refuses the entry.
 * Every dip-band planner clamps against this one number.
 */
export const MIN_ENTRY_EMPTY_BIN_MARGIN = 1;

/**
 * Least-deep (closest to zero) dip offset for a `halfWidthBins` band that the
 * guard still accepts: `upper = active + offset + halfWidth` must stay at or
 * below `active - 1 - margin`.
 */
export function minDipOffsetBins(halfWidthBins: number): number {
  const halfWidth = Number.isFinite(halfWidthBins) ? Math.floor(halfWidthBins) : 0;
  return -(halfWidth + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN);
}

/** True when a `halfWidthBins` band at `dipOffsetBins` fits below market with the margin. */
export function fitsBelowMarketBand(dipOffsetBins: number, halfWidthBins: number): boolean {
  if (!Number.isFinite(dipOffsetBins) || !Number.isFinite(halfWidthBins)) return false;
  return -dipOffsetBins - Math.floor(halfWidthBins) >= 1 + MIN_ENTRY_EMPTY_BIN_MARGIN;
}

function fail(reason: string): EntryRangeSupport {
  return { ok: false, reason };
}

function finiteInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

function supported(input: EntryRangeSupportInput, allowedBins: number): EntryRangeSupport {
  const { activeBinId, lowerBinId, upperBinId } = input;
  if (!finiteInt(activeBinId) || !finiteInt(lowerBinId) || !finiteInt(upperBinId)) {
    return fail("non-integer bin ids");
  }
  if (lowerBinId > upperBinId) {
    return fail(`inverted range ${lowerBinId}..${upperBinId}`);
  }
  if (!Number.isFinite(allowedBins) || allowedBins < 1) {
    return fail(
      `active bin ${activeBinId} sits at the edge of range ${lowerBinId}..${upperBinId} — no safe active-bin slippage margin`,
    );
  }
  return {
    ok: true,
    maxActiveBinSlippageBins: Math.min(MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS, Math.floor(allowedBins)),
  };
}

function forcedYSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  if (input.depositXAtomic !== 0n || input.depositYAtomic <= 0n) {
    return fail("forced single-sided-Y requires positive Y and zero X deposit");
  }
  if (!(input.upperBinId < input.activeBinId)) {
    return fail(
      `forced single-sided-Y range ${input.lowerBinId}..${input.upperBinId} must sit strictly below active bin ${input.activeBinId} (bins below market hold Y)`,
    );
  }
  return supported(input, input.activeBinId - input.upperBinId - 1);
}

function forcedXSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  if (input.depositYAtomic !== 0n || input.depositXAtomic <= 0n) {
    return fail("forced single-sided-X requires positive X and zero Y deposit");
  }
  if (!(input.activeBinId < input.lowerBinId)) {
    return fail(
      `forced single-sided-X range ${input.lowerBinId}..${input.upperBinId} must sit strictly above active bin ${input.activeBinId} (bins above market hold X)`,
    );
  }
  return supported(input, input.lowerBinId - input.activeBinId - 1);
}

function twoSidedSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  const { activeBinId, lowerBinId, upperBinId } = input;
  if (!(lowerBinId < activeBinId && activeBinId < upperBinId)) {
    return fail(
      `two-sided range ${lowerBinId}..${upperBinId} must contain active bin ${activeBinId} strictly`,
    );
  }
  return supported(input, Math.min(activeBinId - lowerBinId, upperBinId - activeBinId) - 1);
}

function singleSidedXSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  if (!(input.activeBinId < input.upperBinId)) {
    return fail(
      `single-sided-X range ${input.lowerBinId}..${input.upperBinId} needs active bin ${input.activeBinId} below its upper bin`,
    );
  }
  return supported(input, input.upperBinId - input.activeBinId - 1);
}

function singleSidedYSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  if (!(input.activeBinId > input.lowerBinId)) {
    return fail(
      `single-sided-Y range ${input.lowerBinId}..${input.upperBinId} needs active bin ${input.activeBinId} above its lower bin`,
    );
  }
  return supported(input, input.activeBinId - input.lowerBinId - 1);
}

/**
 * Resolve whether the resolved deposit can actually land in the supplied
 * range at `activeBinId`, and the largest active-bin movement that keeps the
 * same leg(s) compatible.
 *
 * Leg orientation in DLMM: bins ABOVE the active bin accept token X; bins
 * BELOW the active bin accept token Y. A forced dip band must therefore sit
 * wholly below the active bin for "y" (or wholly above it for "x").
 */
export function resolveEntryRangeSupport(input: EntryRangeSupportInput): EntryRangeSupport {
  if (input.depositXAtomic < 0n || input.depositYAtomic < 0n) {
    return fail("negative deposit amount");
  }
  if (input.forcedSide === "y") return forcedYSupport(input);
  if (input.forcedSide === "x") return forcedXSupport(input);
  if (input.depositXAtomic > 0n && input.depositYAtomic > 0n) return twoSidedSupport(input);
  if (input.depositXAtomic > 0n) return singleSidedXSupport(input);
  if (input.depositYAtomic > 0n) return singleSidedYSupport(input);
  return fail("deposit is zero on both legs");
}

/**
 * SDK `initializePositionAndAddLiquidityByStrategy` takes a price-percent
 * `slippage` and converts it to `maxActiveBinSlippage =
 * ceil(slippage / (binStep / 100))`. Return the percent that yields exactly
 * `maxActiveBinSlippageBins` bins (the tiny epsilon keeps floating-point
 * ceil from rounding up to bins + 1).
 */
export function entrySlippagePercentForBins(
  maxActiveBinSlippageBins: number,
  binStep: number,
): number {
  if (!Number.isFinite(binStep) || binStep <= 0) return 0.000001;
  const bins = Math.max(1, Math.floor(maxActiveBinSlippageBins));
  return Math.max(0.000001, (bins * binStep - 0.001) / 100);
}
