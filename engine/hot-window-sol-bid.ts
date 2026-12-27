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
  /** Bins between the active bin and the band's upper edge (the empty-gap). */
  readonly topOffsetBins: number;
  /**
   * Operator-requested top-edge drop from the active bin (fraction).
   * `0` = the default strictly-below-market edge (`HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS`,
   * i.e. one empty bin under market).
   */
  readonly requestedTopOffsetPct: number;
  /** Price drop actually covered from the active bin to the upper edge. */
  readonly coveredTopOffsetPct: number;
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

/** Price drop covered from the active bin by `offsetBins` bins below it. */
function coveredDropPctForOffset(binStep: number, offsetBins: number): number {
  return 1 - Math.pow(binStepFactor(binStep), -offsetBins);
}

/** Deepest price drop one position can cover at this bin step and top offset. */
function maxHotWindowSolBidDepthPct(binStep: number, topOffsetBins: number): number {
  if (!isPositiveFinite(binStep)) return 0;
  const step = binStepFactor(binStep);
  if (!(step > 1)) return 0;
  return coveredDropPctForOffset(binStep, MAX_SINGLE_POSITION_WIDTH_BINS + topOffsetBins - 1);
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

/** Bin count needed to reach `depthPct` from the active bin (ceil: never under-cover). */
function requiredBinOffsetForDepth(binStep: number, depthPct: number): number {
  return Math.ceil(-Math.log(1 - depthPct) / Math.log(binStepFactor(binStep)));
}

/**
 * Bin offset whose covered drop is at least `requestedPct`. The ceil'd log can
 * land a hair short after floating-point round-trip, so one more bin fixes it;
 * a genuinely infeasible request stays infeasible (never silently shrunk).
 */
function binOffsetCoveringAtLeast(binStep: number, requestedPct: number): number {
  const offset = requiredBinOffsetForDepth(binStep, requestedPct);
  return coveredDropPctForOffset(binStep, offset) + 1e-12 < requestedPct ? offset + 1 : offset;
}

function invalidTopOffset(
  depthPct: number,
  topOffsetPct: number,
): HotWindowSolBidBandResult | null {
  if (!Number.isFinite(topOffsetPct) || topOffsetPct < 0) {
    return infeasible(`top offset ${String(topOffsetPct)} must be a fraction >= 0`);
  }
  // A top edge at or below the requested depth leaves no band at all — refuse,
  // never silently shrink/reorder the operator's bid.
  if (topOffsetPct > 0 && topOffsetPct >= depthPct) {
    return infeasible(
      `top offset ${(topOffsetPct * 100).toFixed(2)}% must be below the requested depth ` +
        `${(depthPct * 100).toFixed(2)}%`,
    );
  }
  return null;
}

function invalidBandInput(input: {
  readonly binStep: number;
  readonly activeBinId: number;
  readonly depthPct: number;
  readonly topOffsetPct?: number | undefined;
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
  return invalidTopOffset(input.depthPct, input.topOffsetPct ?? 0);
}

/**
 * Resolve the flat below-market SOL bid band from the active bin.
 *
 * `topOffsetPct` (default `0`) controls the empty gap between the active bin
 * and the band's UPPER edge. `0` keeps the lane's original edge
 * (`HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS` bins below the active bin, one empty bin
 * under market); a positive fraction pushes the top edge at least that far
 * below spot, so noise wicks never fill the bid (the empirical
 * `-8%..-24%` PMetaTrader band). Both edges are never under-covered: the band
 * deepens one bin at a time until the geometric drop clears the request.
 *
 * Infeasible geometry (a top offset at/above the requested depth, a lower edge
 * needing more bins than one Meteora position can hold, or invalid inputs)
 * returns a decorated reason the caller turns into an audited, capacity-style
 * ENTER skip — never a silently narrowed band.
 */
export function resolveHotWindowSolBidBand(input: {
  readonly binStep: number;
  readonly activeBinId: number;
  readonly depthPct: number;
  readonly topOffsetPct?: number | undefined;
}): HotWindowSolBidBandResult {
  const invalid = invalidBandInput(input);
  if (invalid !== null) return invalid;
  const { binStep, activeBinId, depthPct } = input;
  const requestedTopOffsetPct = input.topOffsetPct ?? 0;
  // Default (`0`): the original strictly-below edge is used verbatim, so the
  // pre-existing band math stays byte-identical.
  const topOffsetBins =
    requestedTopOffsetPct > 0
      ? Math.max(
          HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS,
          binOffsetCoveringAtLeast(binStep, requestedTopOffsetPct),
        )
      : HOT_WINDOW_SOL_BID_TOP_OFFSET_BINS;
  const lowerOffsetBins = binOffsetCoveringAtLeast(binStep, depthPct);
  if (!Number.isFinite(lowerOffsetBins) || lowerOffsetBins < 1) {
    return infeasible(`depth ${depthPct} produced no bin offset (binStep=${binStep})`);
  }
  const maxOffset = MAX_SINGLE_POSITION_WIDTH_BINS + topOffsetBins - 1;
  const maxAchievableDepthPct = maxHotWindowSolBidDepthPct(binStep, topOffsetBins);
  if (lowerOffsetBins > maxOffset) {
    return infeasible(
      `depth ${(depthPct * 100).toFixed(1)}% needs ${lowerOffsetBins} bin offsets > ` +
        `${maxOffset} (cap ${MAX_SINGLE_POSITION_WIDTH_BINS} bins + ${topOffsetBins - 1} empty gap, binStep=${binStep}); ` +
        `max achievable depth at this binStep is ${(maxAchievableDepthPct * 100).toFixed(1)}% — ENTER skipped (refusing to shrink the configured bid)`,
    );
  }
  let bins = Math.max(HOT_WINDOW_SOL_BID_MIN_BINS, lowerOffsetBins - topOffsetBins + 1);
  let coveredDepthPct = coveredDropPctForOffset(binStep, topOffsetBins + bins - 1);
  // Floating point can leave the ceil'd offset a hair short of the request:
  // one more bin fixes it, and only then is the band genuinely infeasible.
  if (coveredDepthPct + 1e-12 < depthPct) {
    bins += 1;
    coveredDepthPct = coveredDropPctForOffset(binStep, topOffsetBins + bins - 1);
  }
  if (bins > MAX_SINGLE_POSITION_WIDTH_BINS) {
    return infeasible(
      `depth ${(depthPct * 100).toFixed(1)}% needs ${bins} bins > cap ${MAX_SINGLE_POSITION_WIDTH_BINS} ` +
        `(binStep=${binStep}); max achievable depth ${(maxAchievableDepthPct * 100).toFixed(1)}% — ENTER skipped (refusing to shrink the configured bid)`,
    );
  }
  const upperBinId = activeBinId - topOffsetBins;
  return {
    ok: true,
    band: {
      lowerBinId: upperBinId - (bins - 1),
      upperBinId,
      bins,
      requestedDepthPct: depthPct,
      coveredDepthPct,
      maxAchievableDepthPct,
      topOffsetBins,
      requestedTopOffsetPct,
      coveredTopOffsetPct: coveredDropPctForOffset(binStep, topOffsetBins),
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
    dipOffsetBins: band.upperBinId - band.lowerBinId + band.topOffsetBins,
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
  /** Proven fill: an in-range/deep snapshot since entry, or booked fees. */
  readonly filled: boolean;
  /**
   * Pool bin step (optional; required only for the runaway reset). Missing or
   * invalid disables the runaway check (`null`, never a fabricated exit).
   */
  readonly binStep?: number | undefined;
  /**
   * Active bin at position OPEN / last re-anchor (the persisted
   * `valuation_anchor_bin_id`: seeded at ENTER for live + paper, COALESCEd by
   * the DB upsert, re-stamped only by a rebalance). Missing/invalid disables
   * the runaway check (`null`), never a fabricated exit.
   */
  readonly entryActiveBinId?: number | null | undefined;
  /**
   * Unfilled-runaway reset threshold as a PRICE fraction (`0.22` = +22%
   * above the entry anchor). `0`/absent = disabled (rest until the timebox).
   */
  readonly runawayPct?: number | undefined;
  /**
   * `false` holds a below-range dip through `HOT_WINDOW_HOLD_MAX_MS` instead of
   * stopping at the lower edge (the LAMPORT thesis: a filled dip can recover
   * inside the timebox). Default `true` = the original immediate stop.
   */
  readonly exitOnBelowRange?: boolean | undefined;
}

export type HotWindowSolBidExitVerdict = "oor" | "runaway";

function validRunawayPct(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

/**
 * Exact bin-step price appreciation from the entry anchor to the current
 * active bin: `(1 + binStep/10_000)^(active - entry) - 1`. Null when either
 * input is missing/invalid or the result is not finite — the runaway reset
 * FAILS OPEN rather than fabricating an exit.
 */
function binAppreciationRatio(facts: HotWindowSolBidExitFacts): number | null {
  const binStep = facts.binStep;
  const entryActiveBinId = facts.entryActiveBinId;
  if (binStep === undefined || !Number.isFinite(binStep) || binStep <= 0) return null;
  if (
    entryActiveBinId === undefined ||
    entryActiveBinId === null ||
    !Number.isInteger(entryActiveBinId)
  ) {
    return null;
  }
  const ratio = Math.pow(1 + binStep / 10_000, facts.activeBinId - entryActiveBinId) - 1;
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * Exit verdict for a below-market single-sided-SOL bid.
 *
 * A bid is opened ABOVE its own range (the band sits below market), so the
 * generic "out of range ⇒ exit" rule would close it on the cycle after entry
 * before price ever reaches it. The geometric verdict instead is:
 *  - below the lower edge: price blew THROUGH the bid — the position is
 *    fully converted to the volatile token and underwater vs. the bid
 *    prices, so exit ("oor") by default (this is the bid's price stop). With
 *    `exitOnBelowRange: false` the dip is HELD instead (the empirical
 *    LAMPORT case: a -44% wick recovered in 14.6h; the timebox/halt/loss cap
 *    still bound the position);
 *  - above the upper edge: unfilled (hold — the bid is still resting) unless
 *    an unfilled bid was left behind by a configured runaway rally
 *    (`runawayPct`), in which case it is closed and re-centered ("runaway");
 *    filled and recovered exits ("oor": fees stopped and the acquired bag can
 *    be sold into strength);
 *  - inside the band: in range, fees accrue, hold until the timebox;
 *  - unknown active bin: hold (the timebox bounds the position; a fabricated
 *    exit is the bug this rule exists to prevent).
 */
export function evaluateHotWindowSolBidExit(
  facts: HotWindowSolBidExitFacts,
): HotWindowSolBidExitVerdict | null {
  const side = classifyOorSide(facts.lowerBinId, facts.upperBinId, facts.activeBinId);
  if (side === "below") return facts.exitOnBelowRange === false ? null : "oor";
  if (side !== "above") return null;
  // A filled bid that recovered above the band is a round-trip SALE: the
  // immediate OOR exit is the whole point of the lane. The runaway reset is
  // strictly for bids that never filled (nothing to sell).
  if (facts.filled) return "oor";
  if (!validRunawayPct(facts.runawayPct)) return null;
  const ratio = binAppreciationRatio(facts);
  if (ratio === null) return null;
  return ratio >= facts.runawayPct ? "runaway" : null;
}

/**
 * Boolean OOR verdict preserved for existing callers/tests: true for every
 * non-null verdict (including the runaway reset, which is still an exit).
 */
export function hotWindowSolBidOorExit(facts: HotWindowSolBidExitFacts): boolean {
  return evaluateHotWindowSolBidExit(facts) !== null;
}
