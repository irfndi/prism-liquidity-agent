/**
 * Blood-primary dispatch for the `normal-bidask` kernel family (opt-in
 * normal-lane below-spot one-sided BidAsk plan).
 *
 * The four integer kernels (`normal_bidask_eligible`, `normal_bidask_band_bins`,
 * `normal_bidask_upper_bin`, `normal_bidask_lower_bin`) dispatch through the
 * shared primary batch path (`runBloodKernelBatchPrimary`) regardless of the
 * opt-in worker/shadow flags and carry no TypeScript twin on the live path.
 * The float projections stay TypeScript at the ingestion edge: `binStep` is
 * quantized to integer milli-bins, `dipOffsetPct` to integer micro-fractions,
 * and the float `dipOffsetBinsForPct` log/round step stays a host projection
 * (`|dipOffsetBinsForPct(binStep, dipOffsetPct)|`, at least 1 bin).
 *
 * Failure policy: fail SAFE to the standard centered entry plan (null). An
 * unavailable kernel never fabricates a below-spot bid geometry, and the
 * opt-in bid shape simply does not apply for that evaluation.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "./entry-range-guard.js";
import { createLogger } from "./logger.js";
import { dipOffsetBinsForPct } from "./strategy-service.js";
import type { BelowSpotBidAskPlan } from "./types.js";

const FAMILY = "normal-bidask";
const DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS = 60;
const ROW_NAME = "normal-bidask-plan";
const logger = createLogger("blood-normal-bidask-kernels");

export interface NormalBidAskKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface NormalBelowSpotBidAskInput {
  readonly activeBinId: number;
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly dipOffsetPct: number;
  readonly maxBins: number;
  /** Depth floor (bins) the band never shrinks below; clamped to maxBins - 1. */
  readonly minBandBins?: number | undefined;
  readonly isMajor: boolean;
  readonly enabled: boolean;
}

const rowSchema = z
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
  .length(1);

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isFiniteInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

// oxlint-disable-next-line complexity -- host geometry validation mirrors the kernel eligibility inputs.
function validGeometryInput(input: NormalBelowSpotBidAskInput): boolean {
  if (!isFiniteInteger(input.activeBinId) || !Number.isSafeInteger(input.activeBinId)) return false;
  if (!isPositiveFinite(input.binStep)) return false;
  if (!isPositiveFinite(input.halfWidthBins)) return false;
  if (!isFiniteInteger(input.maxBins) || !Number.isSafeInteger(input.maxBins)) return false;
  if (input.maxBins < 2) return false;
  if (input.minBandBins !== undefined) {
    if (!Number.isFinite(input.minBandBins) || input.minBandBins < 1) return false;
  }
  return true;
}

function validPlanInput(input: NormalBelowSpotBidAskInput): boolean {
  if (!input.enabled) return false;
  if (input.isMajor) return false;
  if (!validGeometryInput(input)) return false;
  return Number.isFinite(input.dipOffsetPct) && input.dipOffsetPct >= 0 && input.dipOffsetPct < 1;
}

interface NormalBidAskKernelArgs {
  readonly binStepMilli: number;
  readonly dipOffsetPctMicros: number;
  readonly halfWidthBins: number;
  readonly maxBins: number;
  readonly minBandBins: number;
  readonly dipOffsetBins: number;
}

// oxlint-disable-next-line complexity -- host projection + integer-grid guards.
function projectKernelArgs(input: NormalBelowSpotBidAskInput): NormalBidAskKernelArgs | null {
  if (!validPlanInput(input)) return null;
  const halfWidthBins = Math.floor(input.halfWidthBins);
  if (halfWidthBins < 1) return null;
  const binStepMilli = Math.round(input.binStep * 1_000);
  const dipOffsetPctMicros = Math.round(input.dipOffsetPct * 1_000_000);
  const minBandBins = Math.floor(input.minBandBins ?? DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS);
  const rawDipBins = Math.abs(dipOffsetBinsForPct(input.binStep, input.dipOffsetPct));
  const dipOffsetBins = Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
  const projected = {
    binStepMilli,
    dipOffsetPctMicros,
    halfWidthBins,
    maxBins: input.maxBins,
    minBandBins,
    dipOffsetBins,
  };
  if (
    !safeNonNegInt(binStepMilli) ||
    binStepMilli === 0 ||
    !safeNonNegInt(dipOffsetPctMicros) ||
    !safeNonNegInt(halfWidthBins) ||
    !safeNonNegInt(input.maxBins) ||
    !safeNonNegInt(minBandBins) ||
    minBandBins < 1 ||
    !safeNonNegInt(dipOffsetBins)
  ) {
    return null;
  }
  return projected;
}

/**
 * Resolve the deliberate below-spot one-sided BidAsk plan for a normal-lane
 * entry. Null (fall back to standard centered planning) when disabled, on a
 * major pair, when any input is unusable, or when the kernel is unavailable.
 */
// oxlint-disable-next-line complexity -- host projections, failure policy and response validation.
export async function resolveNormalBelowSpotBidAskPlanKernel(
  input: NormalBelowSpotBidAskInput,
  deps: NormalBidAskKernelDeps = {},
): Promise<BelowSpotBidAskPlan | null> {
  const args = projectKernelArgs(input);
  if (args === null) return null;
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [
        {
          family: FAMILY,
          args: {
            cases: [
              {
                name: ROW_NAME,
                enabled: input.enabled,
                is_major: input.isMajor,
                active_bin_id: input.activeBinId,
                bin_step_milli: args.binStepMilli,
                dip_offset_pct_micros: args.dipOffsetPctMicros,
                half_width_bins: args.halfWidthBins,
                max_bins: args.maxBins,
                min_band_bins: args.minBandBins,
                empty_margin_bins: MIN_ENTRY_EMPTY_BIN_MARGIN,
                dip_offset_bins: args.dipOffsetBins,
                // The family also carries the filled-position time stop; the
                // plan resolver ignores its echoed verdict, so project the
                // inert default-off inputs.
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
          },
          schema: rowSchema,
        },
      ] as const,
      { worker: deps.worker, env: deps.env },
    );
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME || !row.eligible) return null;
    if (
      row.lower_bin_id === null ||
      row.upper_bin_id === null ||
      row.band_bins === null ||
      !row.strategy_bidask ||
      !row.force_single_sided_y
    ) {
      return null;
    }
    return {
      strategySpec: "bidask",
      forceSingleSided: "y",
      lowerBinId: row.lower_bin_id,
      upperBinId: row.upper_bin_id,
      dipOffsetBins: args.dipOffsetBins,
      dipOffsetPct: input.dipOffsetPct,
      bandBins: row.band_bins,
    };
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood kernel unavailable (${code}: ${message}) — failing safe to centered planning`,
    );
    return null;
  }
}
