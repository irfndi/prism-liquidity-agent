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
import type { EntryDepositMode, EntrySingleSidedSide } from "./types.js";

/**
 * Hard ceiling on total position width (bins), independent of every other
 * range clamp. The Meteora DLMM program sizes a position account for its own
 * DEFAULT_BIN_PER_POSITION (70 bins) at InitializePosition; a wider request
 * forces the program to grow the account further within that SAME instruction,
 * and that growth is bounded by Solana's per-instruction account-realloc
 * limit.
 *
 * Live incident 2026-09-14: a resolved half-width of 75 (width 151, binStep
 * 200, measured volatility pushing the adaptive multiplier to its ceiling)
 * failed on-chain — "Account data size realloc limited to 10240 in inner
 * instructions" during InitializePosition. Every position this engine has
 * ever successfully opened live tops out at width 69, one bin under this
 * ceiling; nothing wider has ever landed. The engine does not implement the
 * SDK's extended/multi-account position path
 * (chunkBinRangeIntoExtendedPositions et al.), so this is a hard cap, not a
 * tunable — reaching wider ranges needs that separate capability.
 *
 * Canonical definition: the range planners, the funded single-sided band
 * clamp below, and every entry lane must agree on this one cap.
 */
export const MAX_SINGLE_POSITION_WIDTH_BINS = 70;

export interface EntryRangeSupportInput {
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly depositXAtomic: bigint;
  readonly depositYAtomic: bigint;
  readonly forcedSide?: EntrySingleSidedSide | undefined;
}

type EntryRangeSupport =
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

/** Which side of its range an active bin sits on (null = in range). */
export type OorSide = "above" | "below" | null;

export type FundedBinBoundsResult =
  | { readonly ok: true; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly ok: false; readonly reason: string };

interface FundedBinRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

/** Total requested width (bins), capped at one Meteora position account. */
function requestedWidthBins(lowerBinId: number, upperBinId: number): number {
  return Math.min(upperBinId - lowerBinId + 1, MAX_SINGLE_POSITION_WIDTH_BINS);
}

/** Funded-side clamp for a single-sided-Y deposit. */
function fundedSingleSidedYBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  forcedSide: EntrySingleSidedSide | undefined,
  preserveRequestedWidth: boolean,
): FundedBinRange {
  if (forcedSide === "y") {
    return upperBinId >= activeBinId
      ? { lowerBinId, upperBinId: activeBinId - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN }
      : { lowerBinId, upperBinId };
  }
  // Explicit bands and already-funded-side bands are deliberate: never
  // stretch them. A wholly-above band has no funded bin and stays a
  // fail-closed clamp.
  if (
    forcedSide !== undefined ||
    !preserveRequestedWidth ||
    upperBinId <= activeBinId ||
    lowerBinId > activeBinId
  ) {
    return { lowerBinId, upperBinId: Math.min(upperBinId, activeBinId) };
  }
  // Balance-driven straddling request: fund the requested total width on the
  // Y side. A symmetric [active - 34, active + 34] request becomes
  // [active - 68, active] (69 bins) instead of [active - 34, active].
  return {
    lowerBinId: activeBinId - (requestedWidthBins(lowerBinId, upperBinId) - 1),
    upperBinId: activeBinId,
  };
}

/** Funded-side clamp for a single-sided-X deposit (mirror of the Y clamp). */
function fundedSingleSidedXBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  forcedSide: EntrySingleSidedSide | undefined,
  preserveRequestedWidth: boolean,
): FundedBinRange {
  if (forcedSide === "x") {
    return lowerBinId <= activeBinId
      ? { lowerBinId: activeBinId + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN, upperBinId }
      : { lowerBinId, upperBinId };
  }
  if (
    forcedSide !== undefined ||
    !preserveRequestedWidth ||
    lowerBinId >= activeBinId ||
    upperBinId < activeBinId
  ) {
    return { lowerBinId: Math.max(lowerBinId, activeBinId), upperBinId };
  }
  return {
    lowerBinId: activeBinId,
    upperBinId: activeBinId + (requestedWidthBins(lowerBinId, upperBinId) - 1),
  };
}

/**
 * Funded bounds for a deposit mode (see `resolveFundedBinBounds`).
 *
 * `preserveRequestedWidth` is the normal-entry behaviour: a balance-driven
 * single-sided deposit that collapses a symmetric request onto ONE side keeps
 * the requested total width (capped at one position account) instead of
 * throwing half of the paid-for range away. Legacy-position reconciliation
 * passes `false` to keep the original funded clamp: its recorded symmetric
 * band predates funded bounds, so the position never owned bins beyond the
 * recorded lower edge and stretching them would invent liquidity.
 */
function fundedBoundsForMode(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide: EntrySingleSidedSide | undefined,
  preserveRequestedWidth: boolean,
): FundedBinRange {
  if (depositMode === "single-sided-y") {
    return fundedSingleSidedYBounds(
      lowerBinId,
      upperBinId,
      activeBinId,
      forcedSide,
      preserveRequestedWidth,
    );
  }
  if (depositMode === "single-sided-x") {
    return fundedSingleSidedXBounds(
      lowerBinId,
      upperBinId,
      activeBinId,
      forcedSide,
      preserveRequestedWidth,
    );
  }
  return { lowerBinId, upperBinId };
}

/**
 * Effective funded bin bounds for a deposit mode. DLMM bins ABOVE the active
 * bin accept token X and bins BELOW it accept token Y, so a single-sided-Y
 * deposit funds nothing above the active bin and a single-sided-X deposit
 * funds nothing below it. Clamping the planned band to the bins the deposit
 * can actually fill stops paying rent on empty bins and keeps range/OOR
 * telemetry honest (the legacy symmetric single-sided band used to mark an
 * all-Y position "in range" while the price rallied through empty upper bins).
 * Fails closed when clamping leaves no fundable bin (e.g. a single-sided-Y
 * band wholly above the active bin).
 *
 * A NORMAL straddling/symmetric request that executes single-sided (the
 * wallet could only fund one leg) preserves its requested total width on the
 * funded side, capped at `MAX_SINGLE_POSITION_WIDTH_BINS`: the Meteora
 * position account already pays for 70 bins, so collapsing a 69-bin request
 * to 35 bins doubled downside concentration and mark-to-market IL for no
 * saving. A symmetric 69-bin `[active - 34, active + 34]` request becomes
 * `[active - 68, active]` (Y) or `[active, active + 68]` (X); a 100-bin
 * straddle caps at 70 bins.
 *
 * A FORCED single-sided deposit (`forcedSide`, matching `forcedYSupport` /
 * `forcedXSupport`) that overhangs the active bin clamps with one empty bin of
 * margin instead of the active bin, so the clamp keeps the same boundary the
 * range guard requires instead of emitting a band `requireEntryRangeSlippage`
 * rejects. Explicit fixed-width bands (runner, hot-window SOL bid, sol-bid
 * research, maker unwind, normal below-spot BidAsk) and bands already
 * strictly below/above the active bin (e.g. the paper SOL deep-bid band
 * ending at `active - 1`) are deliberate and stay byte-identical. Held-leg
 * native single-sided deposits keep the funded side's active-bin edge
 * (`singleSidedYSupport` / `singleSidedXSupport`).
 */
export function resolveFundedBinBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): FundedBinBoundsResult {
  return resolveFundedBounds(lowerBinId, upperBinId, activeBinId, depositMode, forcedSide, true);
}

/**
 * Funded-side clamp WITHOUT width preservation — the original P0-1 contract
 * mirrored by the Lean `funded_lower_bin` / `funded_upper_bin` /
 * `funded_bounds_valid` kernels and the Blood `funded_bounds` family.
 *
 * `resolveFundedBinBounds` is this clamp plus the normal-entry width policy.
 * Legacy-position reconciliation uses this clamp because a pre-funding-bounds
 * row never owned the bins a stretch would invent. Native parity oracles keep
 * tracking this function until the kernels model the width policy.
 */
export function resolveFundedBinBoundsClamped(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): FundedBinBoundsResult {
  return resolveFundedBounds(lowerBinId, upperBinId, activeBinId, depositMode, forcedSide, false);
}

function resolveFundedBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide: EntrySingleSidedSide | undefined,
  preserveRequestedWidth: boolean,
): FundedBinBoundsResult {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) {
    return { ok: false, reason: "non-integer bin ids" };
  }
  if (lowerBinId > upperBinId) {
    return { ok: false, reason: `inverted range ${lowerBinId}..${upperBinId}` };
  }
  const funded = fundedBoundsForMode(
    lowerBinId,
    upperBinId,
    activeBinId,
    depositMode,
    forcedSide,
    preserveRequestedWidth,
  );
  if (funded.lowerBinId > funded.upperBinId) {
    return {
      ok: false,
      reason: `deposit mode ${depositMode} has no funded bins in range ${lowerBinId}..${upperBinId} at active bin ${activeBinId}`,
    };
  }
  return { ok: true, lowerBinId: funded.lowerBinId, upperBinId: funded.upperBinId };
}

/** Classify an active bin's position relative to a range (null = in range). */
export function classifyOorSide(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
): OorSide {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) return null;
  if (activeBinId > upperBinId) return "above";
  if (activeBinId < lowerBinId) return "below";
  return null;
}

/** Deposit mode for an explicitly forced single-sided entry side. */
export function entryDepositModeForSingleSidedSide(
  side: EntrySingleSidedSide | undefined,
): EntryDepositMode {
  if (side === "y") return "single-sided-y";
  if (side === "x") return "single-sided-x";
  return "two-sided";
}

/** Known finite leg USD amount (null/undefined = unknown). */
function knownFiniteLegAmount(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

/** Infer a deposit mode from the recorded entry leg values (null = unknown). */
export function entryDepositModeFromLegs(
  entryAmountXUsd: number | null | undefined,
  entryAmountYUsd: number | null | undefined,
): EntryDepositMode {
  if (!knownFiniteLegAmount(entryAmountXUsd) || !knownFiniteLegAmount(entryAmountYUsd)) {
    return "two-sided";
  }
  if (entryAmountXUsd === 0 && entryAmountYUsd > 0) return "single-sided-y";
  if (entryAmountYUsd === 0 && entryAmountXUsd > 0) return "single-sided-x";
  return "two-sided";
}

export interface LegacyPositionBoundsInput {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly entryActiveBinId: number | null | undefined;
  readonly entryAmountXUsd: number | null | undefined;
  readonly entryAmountYUsd: number | null | undefined;
  readonly lastRebalanceAt?: number | null | undefined;
}

/**
 * Effective funded bounds for an existing position row. New entries already
 * persist funded bounds, but legacy single-sided positions still carry the
 * symmetric pre-fix band; clamp them to the entry active bin so OOR tracking
 * and paper valuation read the bins that actually hold liquidity. Rebalanced
 * rows and unknown-leg rows keep their recorded range unchanged.
 */
export function resolveLegacyPositionFundedBounds(
  input: LegacyPositionBoundsInput,
): FundedBinBoundsResult {
  const unchanged: FundedBinBoundsResult = {
    ok: true,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
  };
  if ((input.lastRebalanceAt ?? 0) !== 0) return unchanged;
  const depositMode = entryDepositModeFromLegs(input.entryAmountXUsd, input.entryAmountYUsd);
  if (depositMode === "two-sided") return unchanged;
  const entryActiveBinId = input.entryActiveBinId;
  if (entryActiveBinId == null || !finiteInt(entryActiveBinId)) return unchanged;
  // Clamp-only path: a legacy row's recorded symmetric band predates funded
  // bounds, so its position never owned the bins a width-preserving stretch
  // would invent. New entries persist their funded bounds already.
  return resolveFundedBinBoundsClamped(
    input.lowerBinId,
    input.upperBinId,
    entryActiveBinId,
    depositMode,
  );
}
