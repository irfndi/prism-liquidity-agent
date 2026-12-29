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
import { fundedBoundsKernel } from "./blood-entry-kernels.js";
import { entryRangeCompatibleKernel, type PolicyGateKernelDeps } from "./blood-policy-gates.js";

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
 * below `active - 1 - margin`. The below-market fit predicate over this floor
 * is the Blood `entry-band` kernel (primary at the runner-band gate).
 */
export function minDipOffsetBins(halfWidthBins: number): number {
  const halfWidth = Number.isFinite(halfWidthBins) ? Math.floor(halfWidthBins) : 0;
  return -(halfWidth + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN);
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

interface EntryRangeMode {
  readonly mode: number;
  readonly allowedBins: (input: EntryRangeSupportInput) => number;
  readonly incompatibilityReason: (input: EntryRangeSupportInput) => string;
}

// oxlint-disable-next-line complexity -- five deposit-mode projections.
function entryRangeMode(input: EntryRangeSupportInput): EntryRangeMode | null {
  if (input.forcedSide === "y") {
    if (input.depositXAtomic !== 0n || input.depositYAtomic <= 0n) return null;
    return {
      mode: 1,
      allowedBins: (i) => i.activeBinId - i.upperBinId - 1,
      incompatibilityReason: (i) =>
        `forced single-sided-Y range ${i.lowerBinId}..${i.upperBinId} must sit strictly below active bin ${i.activeBinId} (bins below market hold Y)`,
    };
  }
  if (input.forcedSide === "x") {
    if (input.depositYAtomic !== 0n || input.depositXAtomic <= 0n) return null;
    return {
      mode: 2,
      allowedBins: (i) => i.lowerBinId - i.activeBinId - 1,
      incompatibilityReason: (i) =>
        `forced single-sided-X range ${i.lowerBinId}..${i.upperBinId} must sit strictly above active bin ${i.activeBinId} (bins above market hold X)`,
    };
  }
  if (input.depositXAtomic > 0n && input.depositYAtomic > 0n) {
    return {
      mode: 0,
      allowedBins: (i) => Math.min(i.activeBinId - i.lowerBinId, i.upperBinId - i.activeBinId) - 1,
      incompatibilityReason: (i) =>
        `two-sided range ${i.lowerBinId}..${i.upperBinId} must contain active bin ${i.activeBinId} strictly`,
    };
  }
  if (input.depositXAtomic > 0n) {
    return {
      mode: 4,
      allowedBins: (i) => i.upperBinId - i.activeBinId - 1,
      incompatibilityReason: (i) =>
        `single-sided-X range ${i.lowerBinId}..${i.upperBinId} needs active bin ${i.activeBinId} below its upper bin`,
    };
  }
  if (input.depositYAtomic > 0n) {
    return {
      mode: 3,
      allowedBins: (i) => i.activeBinId - i.lowerBinId - 1,
      incompatibilityReason: (i) =>
        `single-sided-Y range ${i.lowerBinId}..${i.upperBinId} needs active bin ${i.activeBinId} above its lower bin`,
    };
  }
  return null;
}

/**
 * Resolve whether the resolved deposit can actually land in the supplied
 * range at `activeBinId`, and the largest active-bin movement that keeps the
 * same leg(s) compatible.
 *
 * Leg orientation in DLMM: bins ABOVE the active bin accept token X; bins
 * BELOW the active bin accept token Y. A forced dip band must therefore sit
 * wholly below the active bin for "y" (or wholly above it for "x"). The
 * side-orientation predicate is the Blood `policy-guards`
 * `entry_range_compatible` kernel; the empty-bin margin (`allowedBins`) and
 * deposit-leg validation stay host-side. Failure policy: fail CLOSED when the
 * kernel is unavailable (never broadcast a zero-fill deposit).
 */
// oxlint-disable-next-line complexity -- deposit validation + kernel dispatch + margin check.
export async function resolveEntryRangeSupportKernel(
  input: EntryRangeSupportInput,
  deps: PolicyGateKernelDeps = {},
): Promise<EntryRangeSupport> {
  if (input.depositXAtomic < 0n || input.depositYAtomic < 0n) {
    return fail("negative deposit amount");
  }
  if (input.forcedSide === "y" && (input.depositXAtomic !== 0n || input.depositYAtomic <= 0n)) {
    return fail("forced single-sided-Y requires positive Y and zero X deposit");
  }
  if (input.forcedSide === "x" && (input.depositYAtomic !== 0n || input.depositXAtomic <= 0n)) {
    return fail("forced single-sided-X requires positive X and zero Y deposit");
  }
  const mode = entryRangeMode(input);
  if (mode === null) return fail("deposit is zero on both legs");
  if (
    !finiteInt(input.activeBinId) ||
    !finiteInt(input.lowerBinId) ||
    !finiteInt(input.upperBinId)
  ) {
    return fail("non-integer bin ids");
  }
  const compatible = await entryRangeCompatibleKernel(
    {
      mode: mode.mode,
      activeBinId: input.activeBinId,
      lowerBinId: input.lowerBinId,
      upperBinId: input.upperBinId,
    },
    deps,
  );
  if (!compatible) return fail(mode.incompatibilityReason(input));
  return supported(input, mode.allowedBins(input));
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

/** Total requested width (bins), capped at one Meteora position account. */
function requestedWidthBins(lowerBinId: number, upperBinId: number): number {
  return Math.min(upperBinId - lowerBinId + 1, MAX_SINGLE_POSITION_WIDTH_BINS);
}

/**
 * Effective funded bin bounds for a deposit mode. DLMM bins ABOVE the active
 * bin accept token X and bins BELOW it accept token Y, so a single-sided-Y
 * deposit funds nothing above the active bin and a single-sided-X deposit
 * funds nothing below it. The clamp is the Blood `entry-band` `funded_bounds`
 * kernel (primary, no TypeScript twin); this host wrapper adds only the
 * normal-entry width-preservation policy for a balance-driven single-sided
 * straddle (stretch the requested total width on the funded side, capped at
 * `MAX_SINGLE_POSITION_WIDTH_BINS`).
 *
 * Forced single-sided bands overhanging the active bin clamp with one empty
 * bin of margin; bands already strictly below/above stay untouched. Fails
 * closed when clamping leaves no fundable bin.
 */
export async function resolveFundedBinBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): Promise<FundedBinBoundsResult> {
  return resolveFundedBounds(lowerBinId, upperBinId, activeBinId, depositMode, forcedSide, true);
}

/**
 * Funded bounds for an existing legacy position row: legacy single-sided
 * positions carry the pre-fix symmetric band and are clamped to their entry
 * active bin (no width preservation). Rebalanced rows and unknown-leg rows keep
 * their recorded range unchanged.
 */
export async function resolveLegacyPositionFundedBounds(
  input: LegacyPositionBoundsInput,
): Promise<FundedBinBoundsResult> {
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
  return resolveFundedBounds(
    input.lowerBinId,
    input.upperBinId,
    entryActiveBinId,
    depositMode,
    undefined,
    false,
  );
}

// oxlint-disable-next-line complexity -- kernel projection + width-preservation policy branches.
async function resolveFundedBounds(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide: EntrySingleSidedSide | undefined,
  preserveRequestedWidth: boolean,
): Promise<FundedBinBoundsResult> {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) {
    return { ok: false, reason: "non-integer bin ids" };
  }
  if (lowerBinId > upperBinId) {
    return { ok: false, reason: `inverted range ${lowerBinId}..${upperBinId}` };
  }
  const clamped = await fundedBoundsKernel({
    lowerBinId,
    upperBinId,
    activeBinId,
    depositMode,
    forced: forcedSide !== undefined,
  });
  if (!clamped.ok || clamped.lowerBinId === null || clamped.upperBinId === null) {
    return {
      ok: false,
      reason: `deposit mode ${depositMode} has no funded bins in range ${lowerBinId}..${upperBinId} at active bin ${activeBinId}`,
    };
  }
  if (
    preserveRequestedWidth &&
    forcedSide === undefined &&
    depositMode === "single-sided-y" &&
    upperBinId > activeBinId &&
    lowerBinId <= activeBinId
  ) {
    return {
      ok: true,
      lowerBinId: activeBinId - (requestedWidthBins(lowerBinId, upperBinId) - 1),
      upperBinId: activeBinId,
    };
  }
  if (
    preserveRequestedWidth &&
    forcedSide === undefined &&
    depositMode === "single-sided-x" &&
    lowerBinId < activeBinId &&
    upperBinId >= activeBinId
  ) {
    return {
      ok: true,
      lowerBinId: activeBinId,
      upperBinId: activeBinId + (requestedWidthBins(lowerBinId, upperBinId) - 1),
    };
  }
  return { ok: true, lowerBinId: clamped.lowerBinId, upperBinId: clamped.upperBinId };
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

function adjustFundedBoundsSync(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): readonly [number, number] {
  if (depositMode === "single-sided-y") {
    return adjustYBoundsSync(lowerBinId, upperBinId, activeBinId, forcedSide);
  }
  if (depositMode === "single-sided-x") {
    return adjustXBoundsSync(lowerBinId, upperBinId, activeBinId, forcedSide);
  }
  return [lowerBinId, upperBinId];
}

function adjustYBoundsSync(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  forcedSide?: EntrySingleSidedSide,
): readonly [number, number] {
  if (forcedSide === "y") {
    return [
      lowerBinId,
      upperBinId >= activeBinId ? activeBinId - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN : upperBinId,
    ];
  }
  if (forcedSide === undefined && upperBinId > activeBinId && lowerBinId <= activeBinId) {
    return [activeBinId - (requestedWidthBins(lowerBinId, upperBinId) - 1), activeBinId];
  }
  return [lowerBinId, Math.min(upperBinId, activeBinId)];
}

function adjustXBoundsSync(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  forcedSide?: EntrySingleSidedSide,
): readonly [number, number] {
  if (forcedSide === "x") {
    return [
      lowerBinId <= activeBinId ? activeBinId + 1 + MIN_ENTRY_EMPTY_BIN_MARGIN : lowerBinId,
      upperBinId,
    ];
  }
  if (forcedSide === undefined && lowerBinId < activeBinId && upperBinId >= activeBinId) {
    return [activeBinId, activeBinId + (requestedWidthBins(lowerBinId, upperBinId) - 1)];
  }
  return [Math.max(lowerBinId, activeBinId), upperBinId];
}

/** Paper-path synchronous funded-bounds helper (the paper executor runs under a
 *  synchronous Effect host). Live entry paths always use the Blood primary
 *  `resolveFundedBinBounds` above; this mirror is retained only for the paper
 *  book and its parity tests. */
export function resolveFundedBinBoundsSync(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  depositMode: EntryDepositMode,
  forcedSide?: EntrySingleSidedSide,
): FundedBinBoundsResult {
  if (!finiteInt(lowerBinId) || !finiteInt(upperBinId) || !finiteInt(activeBinId)) {
    return { ok: false, reason: "non-integer bin ids" };
  }
  if (lowerBinId > upperBinId) {
    return { ok: false, reason: `inverted range ${lowerBinId}..${upperBinId}` };
  }
  const [lower, upper] = adjustFundedBoundsSync(
    lowerBinId,
    upperBinId,
    activeBinId,
    depositMode,
    forcedSide,
  );
  if (lower > upper) {
    return {
      ok: false,
      reason: `deposit mode ${depositMode} has no funded bins in range ${lowerBinId}..${upperBinId} at active bin ${activeBinId}`,
    };
  }
  return { ok: true, lowerBinId: lower, upperBinId: upper };
}
