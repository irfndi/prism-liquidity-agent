/**
 * Blood-primary dispatch for the `config-units` kernel family
 * (volatility price-bps normalization + wall-clock cycle windows).
 *
 * The three integer kernels (`volatility_price_bps_milli`,
 * `is_high_volatility_price_bps`, `effective_cycles_for_duration`) dispatch
 * through the shared primary batch path (`runBloodKernelBatchPrimary`)
 * regardless of the opt-in worker/shadow flags and carry no TypeScript twin.
 * The float projections stay TypeScript at the ingestion edge: bin stddev is
 * quantized to integer milli-bins, the kernel result is divided back to
 * float bps for display/ranking, and invalid/unknown inputs never reach the
 * kernel.
 *
 * Failure policy per gate:
 *  - `volatilityPriceBpsMilli` — fail CLOSED (null = unknown volatility): a
 *    missing kernel never fabricates a price-bps reading.
 *  - `isHighVolatilityPriceBpsMilli` / `isHighVolatilityPriceBps` — fail
 *    CLOSED (false, gate does not fire), matching the unknown-input policy
 *    (the exit gate never fires on values it cannot price).
 *  - `effectiveCyclesForDuration` — fail SAFE to the shared 2-cycle floor
 *    (`MIN_EFFECTIVE_CYCLES`), the documented invalid-cadence fallback, so a
 *    missing kernel never extends an exit-confirmation window.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "config-units";
const MIN_EFFECTIVE_CYCLES = 2;
const logger = createLogger("blood-config-units-kernels");

export interface ConfigUnitsKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const volatilityRowSchema = z.object({
  family: z.literal("volatility"),
  name: z.string(),
  price_bps_milli: z.number().int().nonnegative(),
  high: z.boolean(),
});

const cycleRowSchema = z.object({
  family: z.literal("cycles"),
  name: z.string(),
  effective_cycles: z.number().int().nonnegative(),
});

const outputSchema = z.array(z.union([volatilityRowSchema, cycleRowSchema])).transform((rows) => {
  const volatility = new Map<string, { readonly priceBpsMilli: number; readonly high: boolean }>();
  const cycles = new Map<string, number>();
  for (const row of rows) {
    if (row.family === "volatility") {
      volatility.set(row.name, { priceBpsMilli: row.price_bps_milli, high: row.high });
    } else {
      cycles.set(row.name, row.effective_cycles);
    }
  }
  return { volatility, cycles };
});

interface VolatilityRowInput {
  readonly name: string;
  readonly stddevMilliBins: number;
  readonly binStepBps: number;
  readonly thresholdBps: number;
}

interface CycleRowInput {
  readonly name: string;
  readonly durationMs: number;
  readonly cycleMs: number;
}

type ConfigUnitsOutput = z.infer<typeof outputSchema>;

function buildArgs(
  volatilityRows: ReadonlyArray<VolatilityRowInput>,
  cycleRows: ReadonlyArray<CycleRowInput>,
): JsonValue {
  return {
    volatility: volatilityRows.map((row) => ({
      name: row.name,
      stddev_milli_bins: row.stddevMilliBins,
      bin_step_bps: row.binStepBps,
      threshold_bps: row.thresholdBps,
      expected_price_bps_milli: 0,
      expected_high: false,
    })),
    cycles: cycleRows.map((row) => ({
      name: row.name,
      duration_ms: row.durationMs,
      cycle_ms: row.cycleMs,
      expected_effective_cycles: 0,
    })),
  };
}

async function dispatch(
  volatilityRows: ReadonlyArray<VolatilityRowInput>,
  cycleRows: ReadonlyArray<CycleRowInput>,
  deps: ConfigUnitsKernelDeps,
): Promise<ConfigUnitsOutput | null> {
  try {
    const [output] = await runBloodKernelBatchPrimary(
      [
        {
          family: FAMILY,
          args: buildArgs(volatilityRows, cycleRows),
          schema: outputSchema,
        },
      ] as const,
      { worker: deps.worker, env: deps.env },
    );
    return output;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood kernel unavailable (${code}: ${message}) — applying the documented failure policy`,
    );
    return null;
  }
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeProduct(left: number, right: number): boolean {
  return safeNonNegInt(left) && safeNonNegInt(right) && Number.isSafeInteger(left * right);
}

function validRoundedCycle(durationMs: number, cycleMs: number): boolean {
  return (
    Number.isSafeInteger(durationMs) &&
    Number.isSafeInteger(cycleMs) &&
    durationMs > 0 &&
    cycleMs > 0
  );
}

/**
 * Integer kernel `volatility_price_bps_milli`: stddev in milli-bins × binStep
 * (bps/bin) → normalized price volatility in milli-bps. Invalid inputs return
 * null without dispatch; a kernel failure fails closed to null.
 */
export async function volatilityPriceBpsMilliKernel(
  stddevMilliBins: number,
  binStepBps: number,
  deps: ConfigUnitsKernelDeps = {},
): Promise<number | null> {
  if (!safeProduct(stddevMilliBins, binStepBps)) return null;
  const output = await dispatch(
    [
      {
        name: "volatility-price",
        stddevMilliBins,
        binStepBps,
        thresholdBps: 0,
      },
    ],
    [],
    deps,
  );
  return output?.volatility.get("volatility-price")?.priceBpsMilli ?? null;
}

/**
 * Integer kernel `is_high_volatility_price_bps`: inclusive `>=` comparison of
 * `stddevMilliBins × binStepBps` against `thresholdBps × 1000`. Invalid inputs
 * (non-finite/negative, zero binStep) return false without dispatch; a kernel
 * failure fails closed to false.
 */
export async function isHighVolatilityPriceBpsMilliKernel(
  stddevMilliBins: number,
  binStepBps: number,
  thresholdBps: number,
  deps: ConfigUnitsKernelDeps = {},
): Promise<boolean> {
  if (!safeProduct(stddevMilliBins, binStepBps) || binStepBps <= 0) return false;
  if (!safeNonNegInt(thresholdBps) || !Number.isSafeInteger(thresholdBps * 1000)) return false;
  const output = await dispatch(
    [
      {
        name: "high-volatility",
        stddevMilliBins,
        binStepBps,
        thresholdBps,
      },
    ],
    [],
    deps,
  );
  return output?.volatility.get("high-volatility")?.high ?? false;
}

/**
 * Integer kernel `effective_cycles_for_duration`:
 * `duration == 0 ? 0 : max(2, ceil(duration / cycle))` (invalid cadence → 2).
 * Non-finite/non-positive inputs keep their documented guard values without
 * dispatch; fractional milliseconds are rounded to the integer grid at this
 * boundary; a missing kernel fails safe to the 2-cycle floor.
 */
export async function effectiveCyclesForDurationKernel(
  durationMs: number,
  cycleMs: number,
  deps: ConfigUnitsKernelDeps = {},
): Promise<number> {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!Number.isFinite(cycleMs) || cycleMs <= 0) return MIN_EFFECTIVE_CYCLES;
  const roundedDuration = Math.round(durationMs);
  const roundedCycle = Math.round(cycleMs);
  if (!validRoundedCycle(roundedDuration, roundedCycle)) return MIN_EFFECTIVE_CYCLES;
  const output = await dispatch(
    [],
    [
      {
        name: "effective-cycles",
        durationMs: roundedDuration,
        cycleMs: roundedCycle,
      },
    ],
    deps,
  );
  const cycles = output?.cycles.get("effective-cycles");
  if (cycles === undefined) return MIN_EFFECTIVE_CYCLES;
  return Math.max(MIN_EFFECTIVE_CYCLES, cycles);
}
