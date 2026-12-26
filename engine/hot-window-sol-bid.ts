/**
 * Opt-in single-sided SOL below-market bid for the hot-window lane.
 *
 * The lane's default entry is a symmetric 2-sided 50/50 deposit that a wick
 * moves out of range immediately. This module models the alternative the
 * decoded competitor bots run: a flat SOL (quote Y) ladder placed wholly
 * BELOW the active bin, so the deposit is 100% quote, the position cannot be
 * wicked out of range on the upside, and the volatile token is only acquired
 * when price actually falls into the bid.
 *
 * Directional semantics: the band's UPPER edge sits one empty bin under the
 * active bin (bins below market hold token Y), and `depthPct` is the price
 * drop from the ACTIVE bin to the bid's LOWER edge:
 *
 *   price at bin offset -k = (1 + binStep/10_000)^-k
 *   requiredBinOffset      = ceil(ln(1 / (1 - depthPct)) / ln(1 + binStep/10_000))
 *
 * The upper edge keeps `MIN_ENTRY_EMPTY_BIN_MARGIN` empty bins (`entry-range-
 * guard` refuses a forced single-sided band flush against the active bin: it
 * has no active-bin slippage margin, and the field incident behind that guard
 * landed 0/0 deposits on the illegal side). So the band is
 * `[active - K, active - 1 - margin]` with `K = bins + margin`.
 *
 * Width cap: Meteora's `InitializePosition` accepts at most
 * `MAX_SINGLE_POSITION_WIDTH_BINS` (70) bins in one position — wider ranges
 * fail on-chain. A depth that needs more bins is INFEASIBLE and the caller
 * skips the entry with the audited reason (never silently shrink the
 * operator's bid, exactly like the paper SOL deep-bid research lane). At a
 * binStep of 100 a -49% bid needs 68 bin offsets and fits; at a binStep of 50
 * the same depth needs 135 and can only ever reach ~30%.
 *
 * The produced `BelowSpotBidAskPlan` is the SAME plan shape the normal lane's
 * below-spot BidAsk lane uses, so the ENTER gates, both executors and the
 * forced single-sided entry-prep leg all read one explicit band.
 *
 * Pure functions only — band/feasibility math, plan building, and the
 * held-bid classification the hot-window exit lifecycle reads.
 */

import { SOL_MINT } from "./constants.js";
import {
  MIN_ENTRY_EMPTY_BIN_MARGIN,
  classifyOorSide,
  entryDepositModeFromLegs,
} from "./entry-range-guard.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "./strategy-service.js";
import type { BelowSpotBidAskPlan, EntryStrategySpec } from "./types.js";

/** Default lower-edge drop for the hot-window SOL bid (a -35% dip ladder). */
export const HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT = 0.35;
/** Shallowest configurable bid depth (fraction of the active-bin price). */
export const HOT_WINDOW_SOL_BID_MIN_DEPTH_PCT = 0.05;
/** Deepest configurable bid depth. Deeper bids are usually width-infeasible. */
export const HOT_WINDOW_SOL_BID_MAX_DEPTH_PCT = 0.8;
/** Least bins a bid may span (an inverted/single-bin range is not a band). */
const HOT_WINDOW_SOL_BID_MIN_BINS = 2;
/**
 * Distance in bins from the active bin to the band's upper edge: strictly
 * below market (`-1`) plus the entry-range guard's empty-bin margin.
 */
const HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS = 1 + MIN_ENTRY_EMPTY_BIN_MARGIN;

export interface HotWindowSolBidBand {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** Bins the single position spans (upper - lower + 1). */
  readonly bins: number;
  /** Operator-requested depth from the active bin (fraction, 0..1). */
  readonly requestedDepthPct: number;
  /** Price drop actually covered from the active bin to the lower edge. */
  readonly coveredDepthPct: number;
  /** Deepest drop one position can cover at this bin step. */
  readonly maxAchievableDepthPct: number;
}

export type HotWindowSolBidBandResult =
  | { readonly ok: true; readonly band: HotWindowSolBidBand }
  | { readonly ok: false; readonly reason: string };

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Bin-step multiplier per bin (1 + binStep/10_000). */
function binStepFactor(binStep: number): number {
  return 1 + binStep / 10_000;
}

/** Decorated reason shared by every rejection: greppable audit tag. */
function infeasible(reason: string): HotWindowSolBidBandResult {
  return { ok: false, reason: `[hot-window-sol-bid] ${reason}` };
}

/**
 * Largest bin offset a single position may reach from the active bin: the
 * width cap plus the empty-bin margin and the strictly-below edge bin.
 */
function maxHotWindowSolBidBinOffset(): number {
  return MAX_SINGLE_POSITION_WIDTH_BINS + HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS - 1;
}

/** Deepest price drop one position can cover at this bin step (fraction). */
function maxHotWindowSolBidDepthPct(binStep: number): number {
  if (!isPositiveFinite(binStep)) return 0;
  const step = binStepFactor(binStep);
  if (!(step > 1)) return 0;
  return 1 - Math.pow(step, -maxHotWindowSolBidBinOffset());
}

/**
 * Plain quote check: a below-market Y bid requires the pool's quote leg to be
 * SOL. Any other quote token (USDC included) is refused — the lane's thesis is
 * "SOL bid", and a silent substitution would deploy a shape no config asked
 * for.
 */
export function isHotWindowSolBidQuote(tokenY: string | null | undefined): boolean {
  return tokenY === SOL_MINT;
}

/**
 * Resolve the flat below-market SOL bid band from the active bin. Infeasible
 * widths (more bins than one Meteora position can hold, or invalid inputs)
 * return a decorated reason the caller turns into an audited, capacity-style
 * ENTER skip — never a silently narrowed band.
 */
/** Bin count needed to reach `depthPct` from the active bin (ceil: never under-cover). */
function requiredBinOffsetForDepth(binStep: number, depthPct: number): number {
  return Math.ceil(-Math.log(1 - depthPct) / Math.log(binStepFactor(binStep)));
}

/** Band bins that cover `requiredBinOffset`, floored at the minimum span. */
function bandBinsForOffset(requiredBinOffset: number): number {
  return Math.max(
    HOT_WINDOW_SOL_BID_MIN_BINS,
    requiredBinOffset - HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS + 1,
  );
}

/** Price drop covered by a `bins` band at this bin step (fraction). */
function coveredDepthPctForBins(binStep: number, bins: number): number {
  return 1 - Math.pow(binStepFactor(binStep), -(bins + HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS - 1));
}

function invalidBandInput(input: {
  readonly binStep: number;
  readonly activeBinId: number;
  readonly depthPct: number;
}): HotWindowSolBidBandResult | null {
  if (!Number.isInteger(input.activeBinId)) {
    return infeasible(`non-integer active bin ${String(input.activeBinId)}`);
  }
  if (!isPositiveFinite(input.binStep)) {
    return infeasible(`invalid binStep ${String(input.binStep)}`);
  }
  if (!(Number.isFinite(input.depthPct) && input.depthPct > 0 && input.depthPct < 1)) {
    return infeasible(`depth ${String(input.depthPct)} must be a fraction in (0, 1)`);
  }
  return null;
}

/**
 * Resolve the flat below-market SOL bid band from the active bin. Infeasible
 * widths (more bins than one Meteora position can hold, or invalid inputs)
 * return a decorated reason the caller turns into an audited, capacity-style
 * ENTER skip — never a silently narrowed band.
 */
export function resolveHotWindowSolBidBand(input: {
  readonly binStep: number;
  readonly activeBinId: number;
  readonly depthPct: number;
}): HotWindowSolBidBandResult {
  const invalid = invalidBandInput(input);
  if (invalid !== null) return invalid;
  const { binStep, activeBinId, depthPct } = input;
  const requiredBinOffset = requiredBinOffsetForDepth(binStep, depthPct);
  if (!Number.isFinite(requiredBinOffset) || requiredBinOffset < 1) {
    return infeasible(`depth ${depthPct} produced no bin offset (binStep=${binStep})`);
  }
  const maxOffset = maxHotWindowSolBidBinOffset();
  const maxAchievableDepthPct = maxHotWindowSolBidDepthPct(binStep);
  if (requiredBinOffset > maxOffset) {
    return infeasible(
      `depth ${(depthPct * 100).toFixed(1)}% needs ${requiredBinOffset} bin offsets > ` +
        `${maxOffset} (cap ${MAX_SINGLE_POSITION_WIDTH_BINS} bins + ${MIN_ENTRY_EMPTY_BIN_MARGIN} empty bin, binStep=${binStep}); ` +
        `max achievable depth at this binStep is ${(maxAchievableDepthPct * 100).toFixed(1)}% — ENTER skipped (refusing to shrink the configured bid)`,
    );
  }
  let bins = bandBinsForOffset(requiredBinOffset);
  let coveredDepthPct = coveredDepthPctForBins(binStep, bins);
  // Floating point can leave the ceil'd offset a hair short of the request:
  // one more bin fixes it, and only then is the band genuinely infeasible.
  if (coveredDepthPct + 1e-12 < depthPct) {
    bins += 1;
    coveredDepthPct = coveredDepthPctForBins(binStep, bins);
  }
  if (bins > MAX_SINGLE_POSITION_WIDTH_BINS) {
    return infeasible(
      `depth ${(depthPct * 100).toFixed(1)}% needs ${bins} bins > cap ${MAX_SINGLE_POSITION_WIDTH_BINS} ` +
        `(binStep=${binStep}); max achievable depth ${(maxAchievableDepthPct * 100).toFixed(1)}% — ENTER skipped (refusing to shrink the configured bid)`,
    );
  }
  const upperBinId = activeBinId - HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS;
  return {
    ok: true,
    band: {
      lowerBinId: upperBinId - (bins - 1),
      upperBinId,
      bins,
      requestedDepthPct: depthPct,
      coveredDepthPct,
      maxAchievableDepthPct,
    },
  };
}

/**
 * The explicit below-spot plan a bid band dispatches: forced quote leg Y, the
 * lane's deposit distribution, exact bounds, and the dip depth measured from
 * the active bin to the lower edge (the same units the normal-lane below-spot
 * plan carries).
 */
export function buildHotWindowSolBidPlan(
  band: HotWindowSolBidBand,
  strategySpec: EntryStrategySpec,
): BelowSpotBidAskPlan {
  return {
    strategySpec,
    forceSingleSided: "y",
    lowerBinId: band.lowerBinId,
    upperBinId: band.upperBinId,
    dipOffsetBins: band.upperBinId - band.lowerBinId + HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS,
    dipOffsetPct: band.requestedDepthPct,
    bandBins: band.bins,
  };
}

/**
 * Is this held position a below-market single-sided-SOL hot-window bid?
 *
 * Classification reads PERSISTED columns only (restart-safe): the lane stamps
 * `position_mode = 'hot-window'`, and a forced single-sided-Y deposit records
 * `entry_amount_x_usd = 0` with a positive `entry_amount_y_usd` — the same
 * leg-implied deposit mode the funded-bounds accounting derives. Legacy rows
 * carry NULL entry legs and stay symmetric two-sided.
 */
export function isHotWindowSolBidPosition(pos: {
  readonly positionMode?: string | null | undefined;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
}): boolean {
  if (pos.positionMode !== "hot-window") return false;
  return entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd) === "single-sided-y";
}

export interface HotWindowSolBidExitFacts {
  /** Current active bin (unknown/non-finite never fabricates an exit). */
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** Proven fill: an in-range observation since entry, or booked fees. */
  readonly filled: boolean;
}

/**
 * OOR verdict for a below-market single-sided-SOL bid.
 *
 * A bid is opened ABOVE its own range (the band sits below market), so the
 * generic "out of range ⇒ exit" rule would close it on the cycle after entry
 * before price ever reaches it. The geometric verdict instead is:
 *  - below the lower edge: price blew THROUGH the bid — the position is
 *    fully converted to the volatile token and underwater vs. the bid
 *    prices, so exit (this is the bid's stop);
 *  - above the upper edge: unfilled (hold — the bid is still resting) or
 *    filled and recovered (exit: fees stopped and the acquired bag can be
 *    sold into strength);
 *  - inside the band: in range, fees accrue, hold until the timebox;
 *  - unknown active bin: hold (the timebox bounds the position; a fabricated
 *    exit is the bug this rule exists to prevent).
 */
export function hotWindowSolBidOorExit(facts: HotWindowSolBidExitFacts): boolean {
  const side = classifyOorSide(facts.lowerBinId, facts.upperBinId, facts.activeBinId);
  if (side === "below") return true;
  if (side === "above") return facts.filled;
  return false;
}
