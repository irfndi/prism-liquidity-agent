/**
 * Resting-bid lifecycle for the opt-in normal-lane below-spot BidAsk entry
 * (`positionMode: "normal-bidask"`).
 *
 * A normal-bidask position starts ABOVE its own band by design: the band sits
 * wholly below the active bin so the deposit is 100% SOL until price falls
 * into it. Two consequences need explicit handling, and both live here as
 * pure predicates so the EXIT and REBALANCE wiring stays a compact call:
 *
 *  - Phase 2 must never "recenter" the resting bid onto spot while price is
 *    still above the band. That is the top-chasing behavior the PR #1167
 *    OOR-above work exists to stop, and it is also how a below-spot bid stops
 *    being a bid.
 *  - PR #1167's `[oor-above-profit-lock]` closes any single-sided-Y position
 *    above its upper bin after a short grace. An UNFILLED resting bid is
 *    single-sided-Y and above-range from its first cycle, so it must be
 *    exempt: otherwise the bid is closed minutes after entry, before price
 *    ever reaches it.
 *
 * Fill evidence is PERSISTED or observed range evidence, never a guess:
 * booked swap fees/rewards (claim events, including paper accrual) or a
 * non-zero lifetime in-range observation from `position_range_stats`.
 *
 * Exits owned here (both opt-in, both default OFF):
 *  - `[normal-bidask-runaway]` — an unfilled bid left behind by a rally
 *    (`NORMAL_BIDASK_RUNAWAY_PCT` price % above the upper edge);
 *  - `[normal-bidask-timebox]` — an unfilled bid older than
 *    `NORMAL_BIDASK_MAX_HOLD_HOURS`, so a resting bid cannot starve
 *    `MAX_OPEN_POSITIONS` forever.
 *
 * A FILLED bid that recovered above its band is deliberately NOT closed here:
 * the existing `[oor-above-profit-lock]` (when enabled) locks the 100%-quote
 * win, and no exit is fabricated when that switch is off.
 */

import type { AppConfig } from "./config-service.js";
import { singleSidedOorAboveExitReason } from "./single-sided-oor-exit.js";

/** Persisted lane marker for the opt-in normal-lane below-spot bid. */
export const NORMAL_BIDASK_POSITION_MODE = "normal-bidask";

export interface NormalBidAskPositionFacts {
  readonly positionMode?: string | null | undefined;
  readonly upperBinId: number;
  readonly timestamp: number;
  readonly outOfRangeSince: number | null;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly cumulativeFeesClaimedUsd?: number | null | undefined;
  readonly cumulativeRewardsClaimedUsd?: number | null | undefined;
}

/** Position-level config slice the lifecycle reads (both keys are opt-in). */
type NormalBidAskLifecycleConfig = Pick<
  AppConfig,
  "normalBidaskRunawayPct" | "normalBidaskMaxHoldHours"
>;

/** The composite needs PR #1167's lock switches too (it delegates to them). */
type NormalBidAskAboveRangeConfig = NormalBidAskLifecycleConfig & {
  readonly singleSidedOorAboveExitEnabled?: boolean | undefined;
  readonly oorGracePeriodMs?: number | undefined;
};

function finiteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function bookedPositive(value: number | null | undefined): boolean {
  return finiteNumber(value) && value > 0;
}

/** Is this row the opt-in below-spot resting bid lane? */
function isNormalBidAskPosition(pos: NormalBidAskPositionFacts): boolean {
  return pos.positionMode === NORMAL_BIDASK_POSITION_MODE;
}

/**
 * Strictly above the resting band: the bid has not been reached (or has
 * filled and recovered). Unknown active bins never classify.
 */
export function isNormalBidAskRestingAboveBand(
  pos: NormalBidAskPositionFacts,
  activeBinId: number,
): boolean {
  return (
    isNormalBidAskPosition(pos) &&
    finiteNumber(pos.upperBinId) &&
    finiteNumber(activeBinId) &&
    activeBinId > pos.upperBinId
  );
}

/**
 * Proof the bid ever filled: booked fees/rewards (claims, paper accrual) or a
 * non-zero lifetime in-range observation. Absence is "unfilled", which is the
 * only state the resting-bid exits may act on.
 */
function hasFillEvidence(pos: NormalBidAskPositionFacts, everInRange: boolean): boolean {
  return (
    everInRange ||
    bookedPositive(pos.cumulativeFeesClaimedUsd) ||
    bookedPositive(pos.cumulativeRewardsClaimedUsd)
  );
}

/**
 * Phase-2 use: while the active bin sits above the band, the generic
 * recenter is withheld. Once price enters the band (filled / live) or drops
 * below it (filled through), every existing rule applies unchanged.
 */
export function shouldSkipGenericRebalanceForNormalBidAsk(
  pos: NormalBidAskPositionFacts,
  activeBinId: number,
): boolean {
  return isNormalBidAskRestingAboveBand(pos, activeBinId);
}

interface NormalBidAskLifecycleExitInput {
  readonly config: NormalBidAskLifecycleConfig;
  readonly pos: NormalBidAskPositionFacts;
  readonly activeBinId: number;
  readonly binStep: number;
  readonly nowMs: number;
  readonly everInRange: boolean;
}

interface NormalBidAskAboveRangeExitInput extends Omit<NormalBidAskLifecycleExitInput, "config"> {
  readonly config: NormalBidAskAboveRangeConfig;
}

/** Exact bin-step price appreciation from the band's upper edge to today. */
function upperEdgeAppreciationPct(
  binStep: number,
  activeBinId: number,
  upperBinId: number,
): number | null {
  if (!finiteNumber(binStep) || binStep <= 0) return null;
  const ratio = Math.pow(1 + binStep / 10_000, activeBinId - upperBinId) - 1;
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * Resting-bid lifecycle EXIT verdict for Phase 1. Returns the greppable
 * reasoning when an UNFILLED bid above its band must be released, else null.
 * Runaway precedence over the timebox (both release the slot; the runaway
 * names the market condition that invalidated the bid).
 */
// oxlint-disable-next-line complexity -- two independent opt-in exits + fill/geometry guards.
function evaluateNormalBidAskLifecycleExit(input: NormalBidAskLifecycleExitInput): string | null {
  if (!isNormalBidAskRestingAboveBand(input.pos, input.activeBinId)) return null;
  if (hasFillEvidence(input.pos, input.everInRange)) return null;
  const { config, pos, activeBinId, binStep, nowMs } = input;
  const runawayPct = config.normalBidaskRunawayPct;
  if (finiteNumber(runawayPct) && runawayPct > 0) {
    const appreciation = upperEdgeAppreciationPct(binStep, activeBinId, pos.upperBinId);
    if (appreciation !== null && appreciation >= runawayPct / 100) {
      return `[normal-bidask-runaway] unfilled below-spot BidAsk bid left behind: active ${activeBinId} is ${(appreciation * 100).toFixed(1)}% above upper ${pos.upperBinId} (>= ${runawayPct}% runaway) — exiting to free the slot instead of chasing`;
    }
  }
  const maxHoldHours = config.normalBidaskMaxHoldHours;
  if (finiteNumber(maxHoldHours) && maxHoldHours > 0) {
    const ageMs = nowMs - pos.timestamp;
    if (finiteNumber(ageMs) && ageMs >= maxHoldHours * 3_600_000) {
      return `[normal-bidask-timebox] unfilled below-spot BidAsk bid held ${(ageMs / 3_600_000).toFixed(1)}h with no fill (limit ${maxHoldHours.toFixed(1)}h) — exiting to free the slot`;
    }
  }
  return null;
}

/**
 * Phase-1 above-range composite: a normal-bidask row runs its own unfilled
 * lifecycle first; an UNFILLED bid is explicitly exempt from PR #1167's
 * `[oor-above-profit-lock]` (it starts above-range by design), while every
 * other position keeps the existing single-sided-Y lock unchanged.
 */
export async function normalBidAskAboveRangeExitReason(
  input: NormalBidAskAboveRangeExitInput,
): Promise<string | null> {
  if (isNormalBidAskPosition(input.pos)) {
    const lifecycle = evaluateNormalBidAskLifecycleExit(input);
    if (lifecycle !== null) return lifecycle;
    if (!hasFillEvidence(input.pos, input.everInRange)) return null;
  }
  return singleSidedOorAboveExitReason(input.config, input.pos, input.activeBinId, input.nowMs);
}
