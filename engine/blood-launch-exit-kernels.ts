/**
 * Blood-primary dispatch for the `launch-exit` kernel family (launch-mode
 * exit rules: timebox > volume-decay > drawdown > fee-il > stale-no-fee,
 * first hit wins).
 *
 * The live launch exit path (`launchExitEvaluation` in
 * `engine/cycle/live-exit-evaluation.ts`) quantizes its float inputs once at
 * the edge — USD to integer cents, percentages to basis points, timestamps
 * and durations to integer milliseconds — and dispatches the whole rule chain
 * through the shared primary batch path (`runBloodKernelBatchPrimary`)
 * regardless of the opt-in worker/shadow flags. There is no TypeScript twin.
 * The dust-fee freshness gate (`feesMeasuredFresh` plus a known 1h fee at or
 * below the $0.01 floor) is a host boolean projection, matching the kernel's
 * `stale_fees_fresh` input; the human-readable exit reasoning in
 * `describeLaunchExitReason` stays a host projection over the original floats.
 *
 * Failure policy: fail SAFE (no EXIT, gate inert). Worker absence,
 * crash/timeout, a malformed response or an out-of-grid projection (negative
 * or non-finite money/time values, fractional minutes, unknown inputs) leaves
 * the evaluation without an exit; the next cycle retries, and the timebox
 * remains the backstop once the kernel is reachable again.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "launch-exit";
const ROW_NAME = "launch-exit";
const HOUR_MS = 3_600_000;
const logger = createLogger("blood-launch-exit-kernels");

/** Measured 1h fees at or below this USD dust floor count as "no fees" for
 *  the stale out-of-range launch exit. */
export const LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD = 0.01;

export interface LaunchPositionExitInput {
  /** Position open timestamp (ms epoch). */
  createdAtMs: number;
  /** Current time (ms epoch). */
  now: number;
  /** Time-box: exit once the position reaches this age. Hours. */
  timeboxHours: number;
  /** Exit when current 1h fees fall below this fraction of the observed peak. */
  volumeDecayExitPct: number;
  /** Hard stop: exit when value drops to <= (1 - this) of peak value. */
  drawdownPct: number;
  /** Current 1h fees in USD (measured datapi only upstream); null if unknown. */
  currentFees1hUsd: number | null;
  /** Observed peak 1h fees in USD; null if never measured. */
  peakFees1hUsd: number | null;
  /** Current position value in USD. */
  currentValueUsd: number;
  /** Peak position value in USD (position.highestValueUsd); null if unknown. */
  peakValueUsd: number | null;
  /** Blood `fee-il` EXIT verdict for this position (measured fees, known
   *  bin utilization, ratio below the shared floor). */
  feeIlExitFires: boolean;
  /** Minimum continuous out-of-range duration (minutes) before the
   *  stale-no-fee exit may fire; 0 disables. */
  staleExitMinutes: number;
  /** Timestamp (ms epoch) the current out-of-range stint began; null when
   *  in range or unknown. */
  outOfRangeSinceMs: number | null;
  /** True only when current 1h fees were measured from a fresh datapi pool
   *  state — unmeasured, non-datapi or stale snapshots fail closed. */
  feesMeasuredFresh: boolean;
}

type LaunchExitReason = "timebox" | "volume-decay" | "drawdown" | "fee-il" | "stale-no-fee";

export interface LaunchPositionExitResult {
  exit: boolean;
  reason: LaunchExitReason | null;
}

export interface LaunchExitKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const INACTIVE_LAUNCH_EXIT: LaunchPositionExitResult = { exit: false, reason: null };

function reasonOf(code: number): LaunchExitReason | null {
  switch (code) {
    case 1:
      return "timebox";
    case 2:
      return "volume-decay";
    case 3:
      return "drawdown";
    case 4:
      return "fee-il";
    case 5:
      return "stale-no-fee";
    default:
      return null;
  }
}

const rowSchema = z
  .tuple([
    z.object({
      name: z.string(),
      exit: z.boolean(),
      reason: z.number().int().min(0).max(5),
    }),
  ])
  .transform(([row]) => row);

/** USD to integer cents (rounded to the nearest cent). */
function centsOf(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

/** Fraction to integer basis points (10_000 = 100%). */
function bpsOf(fraction: number): number | null {
  if (!Number.isFinite(fraction) || fraction < 0) return null;
  const bps = Math.round(fraction * 10_000);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

/** Epoch milliseconds to a non-negative integer millisecond grid value. */
function msOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const ms = Math.round(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/**
 * Hours to integer milliseconds, rounded UP (with a float-representation
 * epsilon) so an integer elapsed duration reaches the timebox on the same
 * boundary as `elapsed / HOUR_MS >= timeboxHours`.
 */
function timeboxMsOf(hours: number): number | null {
  if (!Number.isFinite(hours)) return null;
  const ms = Math.ceil(Math.max(0, hours) * HOUR_MS - 1e-6);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/** Minutes to the kernel's whole-minute grid; fractional minutes are out of
 *  grid and fail safe. */
function staleMinutesOf(minutes: number): number | null {
  if (!Number.isFinite(minutes) || minutes < 0 || !Number.isInteger(minutes)) return null;
  return Number.isSafeInteger(minutes) ? minutes : null;
}

/** Fresh, known 1h fees at or below the dust floor (the kernel's
 *  `stale_fees_fresh` gate; float comparison keeps the sub-cent edge exact). */
function freshDustFees(input: LaunchPositionExitInput): boolean {
  if (input.feesMeasuredFresh !== true) return false;
  const fees = input.currentFees1hUsd;
  if (fees === null || !Number.isFinite(fees) || fees < 0) return false;
  return fees <= LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD;
}

async function dispatch(
  args: JsonValue,
  deps: LaunchExitKernelDeps,
): Promise<{ readonly exit: boolean; readonly reason: number } | null> {
  try {
    const [row] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return row;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood launch-exit kernel unavailable (${code}: ${message}) — failing safe (no EXIT)`,
    );
    return null;
  }
}

/**
 * Evaluate the five independent launch exit rules through the Blood primary
 * kernel; the first hit wins. Every out-of-grid input fails safe (no EXIT).
 */
// oxlint-disable-next-line complexity -- integer cents/bps/ms projection + fail-safe grid guards.
export async function launchPositionExit(
  input: LaunchPositionExitInput,
  deps: LaunchExitKernelDeps = {},
): Promise<LaunchPositionExitResult> {
  const nowMs = msOf(input.now);
  const createdAtMs = msOf(input.createdAtMs);
  const timeboxMs = timeboxMsOf(input.timeboxHours);
  const volumeDecayBps = bpsOf(input.volumeDecayExitPct);
  const drawdownBps = bpsOf(input.drawdownPct);
  const currentFeesCents = input.currentFees1hUsd === null ? 0 : centsOf(input.currentFees1hUsd);
  const peakFeesCents = input.peakFees1hUsd === null ? 0 : centsOf(input.peakFees1hUsd);
  const peakValueCents = input.peakValueUsd === null ? 0 : centsOf(input.peakValueUsd);
  const currentValueCents = centsOf(input.currentValueUsd);
  const oorSinceMs = input.outOfRangeSinceMs === null ? 0 : msOf(input.outOfRangeSinceMs);
  const staleExitMinutes = staleMinutesOf(input.staleExitMinutes);
  if (
    nowMs === null ||
    createdAtMs === null ||
    timeboxMs === null ||
    volumeDecayBps === null ||
    drawdownBps === null ||
    currentFeesCents === null ||
    peakFeesCents === null ||
    peakValueCents === null ||
    currentValueCents === null ||
    oorSinceMs === null ||
    staleExitMinutes === null
  ) {
    return INACTIVE_LAUNCH_EXIT;
  }

  const row = await dispatch(
    {
      cases: [
        {
          name: ROW_NAME,
          peak_fees_known: input.peakFees1hUsd !== null,
          current_fees_known: input.currentFees1hUsd !== null,
          drawdown_peak_known: input.peakValueUsd !== null,
          fee_il_exit_fires: input.feeIlExitFires,
          stale_out_of_range: input.outOfRangeSinceMs !== null,
          stale_fees_fresh: freshDustFees(input),
          now_ms: nowMs,
          created_at_ms: createdAtMs,
          timebox_ms: timeboxMs,
          peak_fees_cents: peakFeesCents,
          current_fees_cents: currentFeesCents,
          volume_decay_bps: volumeDecayBps,
          peak_value_cents: peakValueCents,
          current_value_cents: currentValueCents,
          drawdown_bps: drawdownBps,
          stale_oor_since_ms: oorSinceMs,
          stale_exit_minutes: staleExitMinutes,
          expected_reason: 0,
          expected_exit: false,
        },
      ],
    },
    deps,
  );
  if (row === null || !row.exit) return INACTIVE_LAUNCH_EXIT;
  const reason = reasonOf(row.reason);
  return reason === null ? INACTIVE_LAUNCH_EXIT : { exit: true, reason };
}
