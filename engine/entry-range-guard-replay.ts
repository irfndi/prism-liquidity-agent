/**
 * Frozen TypeScript replay oracle for the retired `resolveEntryRangeSupport`
 * side-orientation predicate. The live path is Blood primary
 * (`engine/entry-range-guard.ts` `resolveEntryRangeSupportKernel`); this copy
 * is kept for offline replay, fixture generation, parity cross-checks and
 * tests.
 */
import {
  MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS,
  type EntryRangeSupportInput,
} from "./entry-range-guard.js";

type EntryRangeSupport =
  | { readonly ok: true; readonly maxActiveBinSlippageBins: number }
  | { readonly ok: false; readonly reason: string };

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
