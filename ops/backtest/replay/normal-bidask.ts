/**
 * Offline replay seam for the opt-in normal-lane below-spot one-sided BidAsk
 * entry (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`).
 *
 * Live plans the resting bid band through the Blood-primary `normal-bidask`
 * kernel (`resolveNormalBelowSpotBidAskPlanKernel`) with the host projections
 * `binStep × 1000`, `dipOffsetPct × 1e6`, `floor(halfWidthBins)` and
 * `max(1, |dipOffsetBinsForPct(binStep, dipOffsetPct)|)`. Replay resolves the
 * same kernel request through the batched replay seam (`./kernel-batch.ts`),
 * so both paths share one integer band oracle. The float log/round projection
 * and the quote guard stay host-side; the band arithmetic is the kernel's.
 */
import { z } from "zod";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../../../engine/entry-range-guard.js";
import { isMajorLeg } from "../../../engine/execution-reality.js";
import { isNormalBidAskSolQuote } from "../../../engine/normal-bidask-entry.js";
import {
  dipOffsetBinsForPct,
  MAX_SINGLE_POSITION_WIDTH_BINS,
} from "../../../engine/strategy-service.js";
import type { BloodKernelBatchFallbackTask } from "../../../engine/blood-kernels-worker.js";
import type { JsonValue } from "../../../engine/types.js";
import {
  replayKernelKey,
  type ReplayKernelRequest,
  type ReplayKernelResolver,
} from "./kernel-batch.js";
import type { BacktestConfig, HistoryTick } from "../types.js";

const FAMILY = "normal-bidask";
const ROW_NAME = "normal-bidask-plan";
const DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS = 60;
const DEFAULT_NORMAL_BIDASK_TOP_OFFSET_PCT = 0.08;

interface ReplayNormalBidAskPlan {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly bandBins: number;
  readonly dipOffsetBins: number;
}

const planRowSchema = z
  .array(
    z.object({
      name: z.string(),
      eligible: z.boolean(),
      lower_bin_id: z.number().int().nullable(),
      upper_bin_id: z.number().int().nullable(),
      band_bins: z.number().int().nonnegative().nullable(),
      strategy_bidask: z.boolean(),
      force_single_sided_y: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => rows[0]!);

type NormalBidAskRow = z.infer<typeof planRowSchema>;

const INELIGIBLE_ROW: NormalBidAskRow = {
  name: ROW_NAME,
  eligible: false,
  lower_bin_id: null,
  upper_bin_id: null,
  band_bins: null,
  strategy_bidask: false,
  force_single_sided_y: false,
};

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

interface NormalBidAskKernelArgs {
  readonly activeBinId: number;
  readonly binStepMilli: number;
  readonly dipOffsetPctMicros: number;
  readonly halfWidthBins: number;
  readonly maxBins: number;
  readonly minBandBins: number;
  readonly dipOffsetBins: number;
}

/** Host projection + integer-grid guards, mirroring the live dispatcher. */
// oxlint-disable-next-line complexity -- host geometry validation mirrors the kernel eligibility inputs.
function projectPlanArgs(
  tick: HistoryTick,
  cfg: BacktestConfig,
  halfWidthBins: number,
): NormalBidAskKernelArgs | null {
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
  return {
    activeBinId: tick.pool.activeBinId,
    binStepMilli,
    dipOffsetPctMicros,
    halfWidthBins: halfWidthFloor,
    maxBins: MAX_SINGLE_POSITION_WIDTH_BINS,
    minBandBins: minBandFloor,
    dipOffsetBins,
  };
}

function planRequest(args: NormalBidAskKernelArgs): ReplayKernelRequest<NormalBidAskRow> {
  const json: JsonValue = {
    cases: [
      {
        name: ROW_NAME,
        enabled: true,
        is_major: false,
        active_bin_id: args.activeBinId,
        bin_step_milli: args.binStepMilli,
        dip_offset_pct_micros: args.dipOffsetPctMicros,
        half_width_bins: args.halfWidthBins,
        max_bins: args.maxBins,
        min_band_bins: args.minBandBins,
        empty_margin_bins: MIN_ENTRY_EMPTY_BIN_MARGIN,
        dip_offset_bins: args.dipOffsetBins,
        // The family also carries the filled-position time stop; the plan
        // resolver ignores its echoed verdict, so project the inert inputs.
        age_ms: 0,
        max_hold_ms: 0,
        filled: false,
        recovered_since_fill: false,
        expected_eligible: false,
        expected_lower_bin_id: null,
        expected_upper_bin_id: null,
        expected_band_bins: null,
        expected_filled_timebox_exit: false,
      },
    ],
  };
  const task: BloodKernelBatchFallbackTask<NormalBidAskRow> = {
    family: FAMILY,
    args: json,
    schema: planRowSchema,
    fallback: () => INELIGIBLE_ROW,
    primary: true,
  };
  return { key: replayKernelKey(FAMILY, json), task };
}

/**
 * Below-spot one-sided Y BidAsk band for a normal-lane ENTER. Null when the
 * lane is off, the pair is major, the quote leg is not SOL, any geometry input
 * is unusable, or the kernel is unavailable (live fails safe to the standard
 * centered plan).
 */
export function replayNormalBidAskPlan(
  tick: HistoryTick,
  cfg: BacktestConfig,
  halfWidthBins: number,
  resolver: ReplayKernelResolver,
): ReplayNormalBidAskPlan | null {
  const args = projectPlanArgs(tick, cfg, halfWidthBins);
  if (args === null) return null;
  const row = resolver.resolve(planRequest(args));
  if (
    !row.eligible ||
    row.name !== ROW_NAME ||
    row.lower_bin_id === null ||
    row.upper_bin_id === null ||
    row.band_bins === null ||
    !row.strategy_bidask ||
    !row.force_single_sided_y
  ) {
    return null;
  }
  return {
    lowerBinId: row.lower_bin_id,
    upperBinId: row.upper_bin_id,
    bandBins: row.band_bins,
    dipOffsetBins: args.dipOffsetBins,
  };
}
