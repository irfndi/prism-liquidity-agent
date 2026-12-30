/**
 * Replay mirror of the opt-in normal-lane below-spot one-sided BidAsk entry
 * (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`).
 *
 * Live plans the resting bid band through the Blood-primary `normal-bidask`
 * kernel (`resolveNormalBelowSpotBidAskPlanKernel`) with the host projections
 * `binStep × 1000`, `dipOffsetPct × 1e6`, `floor(halfWidthBins)` and
 * `max(1, |dipOffsetBinsForPct(binStep, dipOffsetPct)|)`. This module carries
 * the same four integer kernels (`normal_bidask_eligible`,
 * `normal_bidask_band_bins`, `normal_bidask_upper_bin`,
 * `normal_bidask_lower_bin`) plus those host projections as a pure replay twin
 * so offline replay opens the same band without a Blood worker.
 */
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../../../engine/entry-range-guard.js";
import { isMajorLeg } from "../../../engine/execution-reality.js";
import { isNormalBidAskSolQuote } from "../../../engine/normal-bidask-entry.js";
import {
  dipOffsetBinsForPct,
  MAX_SINGLE_POSITION_WIDTH_BINS,
} from "../../../engine/strategy-service.js";
import type { BacktestConfig, HistoryTick } from "../types.js";

const DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS = 60;
const DEFAULT_NORMAL_BIDASK_TOP_OFFSET_PCT = 0.08;

interface ReplayNormalBidAskPlan {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly bandBins: number;
  readonly dipOffsetBins: number;
}

function nonNegSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Live `frame.poolHasNonMajorLeg`: major-or-stable pairs are untouched. */
function replayHasNonMajorLeg(tick: HistoryTick): boolean {
  return !(
    isMajorLeg(tick.pool.tokenX, tick.pool.tokenXSymbol) &&
    isMajorLeg(tick.pool.tokenY, tick.pool.tokenYSymbol)
  );
}

/**
 * Quote guard (live `checkNormalBidAskQuoteGuard`): the lane only deploys a
 * SOL-quoted bid on a non-major pair; a non-SOL quote is skipped with the live
 * `[normal-bidask]` reason instead of silently falling back to a centered
 * Spot entry. Null = no skip.
 */
export function replayNormalBidAskQuoteSkip(tick: HistoryTick, cfg: BacktestConfig): string | null {
  if (cfg.normalEntryBelowSpotBidaskEnabled !== true) return null;
  if (!replayHasNonMajorLeg(tick)) return null;
  if (isNormalBidAskSolQuote(tick.pool.tokenY)) return null;
  return (
    `[normal-bidask] skipped — quote token ${String(tick.pool.tokenY)} is not SOL ` +
    "(a below-spot SOL bid requires a SOL-quoted pool)"
  );
}

/**
 * Below-spot one-sided Y BidAsk band for a normal-lane ENTER. Null when the
 * lane is off, the pair is major, the quote leg is not SOL, or any geometry
 * input is unusable (live fails safe to the standard centered plan).
 */
// oxlint-disable-next-line complexity -- host projections, integer-grid guards and band math mirror the Blood kernel.
export function replayNormalBidAskPlan(
  tick: HistoryTick,
  cfg: BacktestConfig,
  halfWidthBins: number,
): ReplayNormalBidAskPlan | null {
  if (cfg.normalEntryBelowSpotBidaskEnabled !== true) return null;
  if (!replayHasNonMajorLeg(tick)) return null;
  if (!isNormalBidAskSolQuote(tick.pool.tokenY)) return null;
  const dipOffsetPct = cfg.normalBidaskTopOffsetPct ?? DEFAULT_NORMAL_BIDASK_TOP_OFFSET_PCT;
  const minBandBins = cfg.normalBidaskMinBandBins ?? DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS;
  if (!Number.isFinite(tick.pool.binStep) || tick.pool.binStep <= 0) return null;
  if (!Number.isFinite(halfWidthBins) || halfWidthBins <= 0) return null;
  if (!Number.isFinite(dipOffsetPct) || dipOffsetPct < 0 || dipOffsetPct >= 1) return null;
  if (!Number.isFinite(minBandBins) || minBandBins < 1) return null;
  if (!Number.isSafeInteger(tick.pool.activeBinId)) return null;
  const halfWidthFloor = Math.floor(halfWidthBins);
  if (halfWidthFloor < 1) return null;
  const binStepMilli = Math.round(tick.pool.binStep * 1_000);
  const dipOffsetPctMicros = Math.round(dipOffsetPct * 1_000_000);
  const minBandFloor = Math.floor(minBandBins);
  const rawDipBins = Math.abs(dipOffsetBinsForPct(tick.pool.binStep, dipOffsetPct));
  const dipOffsetBins = Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
  if (
    !nonNegSafeInt(binStepMilli) ||
    binStepMilli === 0 ||
    !nonNegSafeInt(dipOffsetPctMicros) ||
    dipOffsetPctMicros >= 1_000_000 ||
    !nonNegSafeInt(halfWidthFloor) ||
    !nonNegSafeInt(minBandFloor) ||
    minBandFloor < 1 ||
    !nonNegSafeInt(dipOffsetBins)
  ) {
    return null;
  }
  const maxBins = MAX_SINGLE_POSITION_WIDTH_BINS;
  const emptyMargin = MIN_ENTRY_EMPTY_BIN_MARGIN;
  const maxBand = maxBins - 1;
  const floor = Math.min(Math.max(minBandFloor, 1), maxBand);
  const fullSpan = 2 * halfWidthFloor + 1;
  const dipTotal = emptyMargin + dipOffsetBins;
  const target = fullSpan > dipTotal ? fullSpan - dipTotal : 0;
  const bandBins = Math.min(Math.max(target, floor), maxBand);
  const upperBinId = tick.pool.activeBinId - emptyMargin - dipOffsetBins;
  const lowerBinId = upperBinId - bandBins + 1;
  return { lowerBinId, upperBinId, bandBins, dipOffsetBins };
}
