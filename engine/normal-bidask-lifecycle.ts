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
 * Exits owned here (all opt-in, all default OFF):
 *  - `[normal-bidask-runaway]` — an unfilled bid left behind by a rally
 *    (`NORMAL_BIDASK_RUNAWAY_PCT` price % above the upper edge);
 *  - `[normal-bidask-timebox]` — an unfilled bid older than
 *    `NORMAL_BIDASK_MAX_HOLD_HOURS`, so a resting bid cannot starve
 *    `MAX_OPEN_POSITIONS` forever;
 *  - `[normal-bidask-filled-timebox]` — a FILLED bid older than
 *    `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS` that is still strictly BELOW its
 *    entry band (100% token X, unrecovered). A confirmed crossing below known
 *    band geometry counts as fill evidence even when no in-range observation
 *    or fee was booked. The time stop is the mirror of the resting-bid
 *    timebox for the other dead state: a fill that never recovers earns no
 *    fees and keeps the loss-side capital deployed.
 *
 * A FILLED bid that recovered above its band is deliberately NOT closed here:
 * the existing `[oor-above-profit-lock]` (when enabled) locks the 100%-quote
 * win, and no exit is fabricated when that switch is off. A filled bid that
 * is back IN its band is likewise never timeboxed by the filled stop — it is
 * earning fees, which is the shape the lane exists for.
 */

import type { AppConfig } from "./config-service.js";
import { singleSidedOorAboveExitReason } from "./single-sided-oor-exit.js";

/** Persisted lane marker for the opt-in normal-lane below-spot bid. */
export const NORMAL_BIDASK_POSITION_MODE = "normal-bidask";

export interface NormalBidAskPositionFacts {
  readonly positionMode?: string | null | undefined;
  readonly upperBinId: number;
  /** Entry-band lower edge; absent on legacy/mock rows (unknown geometry). */
  readonly lowerBinId?: number | null | undefined;
  readonly timestamp: number;
  readonly outOfRangeSince: number | null;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly cumulativeFeesClaimedUsd?: number | null | undefined;
  readonly cumulativeRewardsClaimedUsd?: number | null | undefined;
}

/** Position-level config slice the lifecycle reads (every key is opt-in). */
type NormalBidAskLifecycleConfig = Pick<
  AppConfig,
  "normalBidaskRunawayPct" | "normalBidaskMaxHoldHours" | "normalBidaskFilledMaxHoldHours"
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
 * non-zero lifetime in-range observation. Absence is "unfilled": it selects
 * the resting-bid exits (runaway/timebox) and disables the filled stop.
 */
function hasFillEvidence(pos: NormalBidAskPositionFacts, everInRange: boolean): boolean {
  return (
    everInRange ||
    bookedPositive(pos.cumulativeFeesClaimedUsd) ||
    bookedPositive(pos.cumulativeRewardsClaimedUsd)
  );
}

export interface FilledTimeboxInput {
  /** Deterministic position age in milliseconds (host-projected integer). */
  readonly ageMs: number;
  /** Configured stop in milliseconds; `0` disables the rule. */
  readonly maxHoldMs: number;
  /** Persisted/observed fill evidence. */
  readonly filled: boolean;
  /** Price/bin back into or above the entry anchor since fill. */
  readonly recoveredSinceFill: boolean;
}

/**
 * Pure `filled_timebox_exit` kernel (Lean/Blood twin: age_ms, max_hold_ms,
 * filled, recovered_since_fill -> bool). EXIT only when the stop is armed,
 * the bid actually filled, it has NOT recovered into/above its band, and its
 * age reached the configured limit. `0` max hold and an unfilled or recovered
 * bid are all inert; the predicate is monotone in `ageMs`.
 */
export function filledTimeboxExitFires(input: FilledTimeboxInput): boolean {
  if (!Number.isFinite(input.ageMs) || !Number.isFinite(input.maxHoldMs)) return false;
  return (
    input.maxHoldMs > 0 &&
    input.filled &&
    !input.recoveredSinceFill &&
    input.ageMs >= input.maxHoldMs
  );
}

/**
 * Recovery evidence for the filled stop: the bid is back IN its entry band or
 * ABOVE it. A bid strictly below its band is the unrecovered 100%-token-X
 * state this stop owns. Unknown geometry (missing lower edge / active bin)
 * counts as recovered, so the stop never fabricates an EXIT from a fact it
 * cannot measure.
 */
function recoveredSinceFill(pos: NormalBidAskPositionFacts, activeBinId: number): boolean {
  if (!finiteNumber(pos.lowerBinId) || !finiteNumber(activeBinId)) return true;
  return activeBinId >= pos.lowerBinId;
}

/**
 * A resting bid starts ABOVE its band, so an observed active bin strictly
 * BELOW a known lower edge proves the bid was crossed between scans even when
 * range tracking recorded no in-range time and no fees were booked (a band
 * crossed entirely between observations). That crossing is positive fill
 * evidence for the filled stop; unknown geometry never qualifies.
 */
function crossedBelowEntryBand(pos: NormalBidAskPositionFacts, activeBinId: number): boolean {
  if (!finiteNumber(pos.lowerBinId) || !finiteNumber(activeBinId)) return false;
  return activeBinId < pos.lowerBinId;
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
  /**
   * Current pool-state freshness. The filled stop reads the active bin (is
   * the bid still below its band?), so a cached below-band observation during
   * a read outage cannot establish that state and the stop is suppressed.
   * Defaults to fresh for deterministic replay/pure callers.
   */
  readonly poolStateFresh?: boolean | undefined;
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
 * reasoning when a bid must be released, else null.
 *
 * - UNFILLED above its band: runaway precedence over the timebox (both release
 *   the slot; the runaway names the market condition that invalidated the bid).
 * - FILLED (or proven crossed) strictly below its band: the opt-in filled time
 *   stop, suppressed while the pool state is not fresh.
 * - FILLED in/above its band: nothing here (the OOR-above lock owns the win).
 */
// oxlint-disable-next-line complexity -- three independent opt-in exits + fill/geometry guards.
function evaluateNormalBidAskLifecycleExit(input: NormalBidAskLifecycleExitInput): string | null {
  const { config, pos, activeBinId, binStep, nowMs } = input;
  const filled = hasFillEvidence(pos, input.everInRange);
  if (isNormalBidAskRestingAboveBand(pos, activeBinId)) {
    if (filled) return null;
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
  const crossed = crossedBelowEntryBand(pos, activeBinId);
  if (!filled && !crossed) return null;
  // The stop is a price/bin-dependent verdict; cached pool geometry during a
  // read outage may already have recovered. Suppress only this stop.
  if (input.poolStateFresh === false) return null;
  const maxHoldHours = config.normalBidaskFilledMaxHoldHours;
  const maxHoldMs = finiteNumber(maxHoldHours) && maxHoldHours > 0 ? maxHoldHours * 3_600_000 : 0;
  const ageMs = nowMs - pos.timestamp;
  const fires = filledTimeboxExitFires({
    ageMs,
    maxHoldMs,
    filled: filled || crossed,
    recoveredSinceFill: recoveredSinceFill(pos, activeBinId),
  });
  if (!fires) return null;
  const lower = finiteNumber(pos.lowerBinId) ? String(pos.lowerBinId) : "?";
  const upper = finiteNumber(pos.upperBinId) ? String(pos.upperBinId) : "?";
  return `[normal-bidask-filled-timebox] filled below-spot BidAsk bid held ${(ageMs / 3_600_000).toFixed(1)}h below its entry band ${lower}..${upper} (active ${activeBinId}) with no recovery (limit ${(maxHoldMs / 3_600_000).toFixed(1)}h) — exiting the unrecovered fill`;
}

/**
 * Phase-1 lifecycle composite: a normal-bidask row runs its own lifecycle
 * first (unfilled runaway/timebox above the band, filled time stop below it);
 * an UNFILLED bid is explicitly exempt from PR #1167's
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
