/**
 * Blood-primary `ticket-sizing` `entry_cap_micro` / `lane_cap_micro` outputs
 * (`maxEntrySizeUsdKernel` / `laneMaxSizeUsdKernel`), split out of
 * `blood-entry-kernels.ts` to keep that module under the file-size cap.
 */
import { z } from "zod";
import {
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
  type BloodEntryKernelRequest,
} from "./blood-entry-kernels.js";
import { ENTRY_SIZE_CAP_USD } from "./entry-sizing.js";
import { dynamicLaneMaxUsd, dynamicMaxEntrySizeUsd } from "./entry-sizing-replay.js";

// ─── ticket-sizing (entry_cap_micro / lane_cap_micro outputs) ───────────────

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- batch results are keyed by request key; each request read() pins the typed schema output.
function readKey<T>(key: string): (result: Record<string, unknown>) => T {
  return (result) => {
    // SAFETY: the batch runner writes each key with the task's schema/fallback output.
    return result[key] as T;
  };
}

function microOrZero(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const micro = Math.round(value * 1_000_000);
  if (!Number.isFinite(micro) || micro < 0) return 0;
  const safe = Number(micro);
  return Number.isSafeInteger(safe) ? safe : 0;
}

function ppmOf(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000);
}

function positiveValueUnrepresentable(value: number, projected: number): boolean {
  return value > 0 && projected === 0;
}

function offPpmGrid(value: number): boolean {
  if (!(value > 0)) return false;
  const ppm = value * 1_000_000;
  const rounded = Math.round(ppm);
  return !Number.isSafeInteger(rounded) || Math.abs(ppm - rounded) > 1e-6;
}

function needsFrozenReplay(input: { readonly equityUsd: number; readonly pct: number }): boolean {
  if (!(input.pct > 0) || !(input.equityUsd > 0)) return false;
  return (
    positiveValueUnrepresentable(input.equityUsd, microOrZero(input.equityUsd)) ||
    positiveValueUnrepresentable(input.pct, ppmOf(input.pct)) ||
    offPpmGrid(input.pct)
  );
}

interface EntryCapDecision {
  readonly maxCapMicro: number;
  readonly laneCapMicro: number;
}

const entryCapOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      max_cap_micro: z.number().int().nonnegative(),
      lane_cap_micro: z.number().int().nonnegative(),
    }),
  )
  .length(1)
  .transform((rows) => ({
    maxCapMicro: rows[0]?.max_cap_micro ?? 0,
    laneCapMicro: rows[0]?.lane_cap_micro ?? 0,
  }));

function entryCapRequest(
  key: string,
  row: {
    readonly staticMaxUsd: number;
    readonly equityUsd: number;
    readonly maxEntrySizePct: number;
    readonly laneStaticUsd: number;
    readonly lanePct: number;
  },
): BloodEntryKernelRequest<EntryCapDecision> {
  const fallbackDecision: EntryCapDecision = {
    maxCapMicro: Number.NaN,
    laneCapMicro: Number.NaN,
  };
  return {
    key,
    task: {
      family: "ticket-sizing",
      args: {
        cases: [
          {
            name: "entry-cap",
            size_micro: 0,
            floor_micro: 0,
            static_min_micro: 0,
            static_max_micro: microOrZero(row.staticMaxUsd),
            lane_static_micro: microOrZero(row.laneStaticUsd),
            equity_micro: microOrZero(row.equityUsd),
            min_pct_ppm: 0,
            max_pct_ppm: ppmOf(row.maxEntrySizePct),
            lane_pct_ppm: ppmOf(row.lanePct),
            expected_below_fixed_min: false,
            expected_below_min_ticket: false,
            expected_capped_micro: 0,
            expected_clamped: false,
            expected_max_cap_micro: 0,
            expected_lane_cap_micro: 0,
          },
        ],
      },
      schema: entryCapOutputSchema,
      fallback: () => fallbackDecision,
      primary: true,
    },
    read: readKey<EntryCapDecision>(key),
  };
}

function capUsdFromMicro(micro: number): number | null {
  if (!Number.isSafeInteger(micro) || micro < 0) return null;
  const usd = micro / 1_000_000;
  return Number.isFinite(usd) ? usd : null;
}

function nonNegativeFiniteCap(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Blood-primary ticket ceiling (`ticket-sizing` `entry_cap_micro`):
 * `min(configured MAX_ENTRY_SIZE_USD, round(equity × MAX_ENTRY_SIZE_PCT))` on
 * the integer micro-USD / ppm grid. A missing/non-positive static max keeps the
 * historic $500 fallback, and an unavailable kernel fails SAFE to the static
 * ceiling (never exceeds the configured absolute clamp).
 */
export async function maxEntrySizeUsdKernel(
  input: {
    readonly equityUsd: number | null | undefined;
    readonly maxEntrySizeUsd: number;
    readonly maxEntrySizePct?: number | null | undefined;
  },
  deps: BloodEntryBatchDeps = {},
): Promise<number> {
  const staticMax =
    Number.isFinite(input.maxEntrySizeUsd) && input.maxEntrySizeUsd > 0
      ? input.maxEntrySizeUsd
      : ENTRY_SIZE_CAP_USD;
  const equityUsd = nonNegativeFiniteCap(input.equityUsd);
  const maxEntrySizePct = nonNegativeFiniteCap(input.maxEntrySizePct);
  if (needsFrozenReplay({ equityUsd, pct: maxEntrySizePct })) {
    return dynamicMaxEntrySizeUsd({
      equityUsd,
      maxEntrySizeUsd: input.maxEntrySizeUsd,
      maxEntrySizePct,
    });
  }
  const request = entryCapRequest("entry-cap", {
    staticMaxUsd: staticMax,
    equityUsd,
    maxEntrySizePct,
    laneStaticUsd: 0,
    lanePct: 0,
  });
  const result = await runBloodEntryBatch([request], deps);
  const cap = capUsdFromMicro(request.read(result).maxCapMicro);
  return cap === null ? staticMax : Math.min(cap, staticMax);
}

/**
 * Blood-primary lane ceiling (`ticket-sizing` lane `entry_cap_micro`):
 * `min(staticUsd, round(equity × pct))` on the integer micro-USD / ppm grid.
 * A missing/non-positive static cap means zero; an unavailable kernel fails
 * SAFE to the static lane cap.
 */
export async function laneMaxSizeUsdKernel(
  input: {
    readonly equityUsd: number | null | undefined;
    readonly staticUsd: number | null | undefined;
    readonly pct?: number | null | undefined;
  },
  deps: BloodEntryBatchDeps = {},
): Promise<number> {
  const staticUsd = nonNegativeFiniteCap(input.staticUsd);
  const equityUsd = nonNegativeFiniteCap(input.equityUsd);
  const pct = nonNegativeFiniteCap(input.pct);
  if (needsFrozenReplay({ equityUsd, pct })) {
    return dynamicLaneMaxUsd({ equityUsd, staticUsd: input.staticUsd, pct });
  }
  const request = entryCapRequest("lane-cap", {
    staticMaxUsd: 0,
    equityUsd,
    maxEntrySizePct: 0,
    laneStaticUsd: staticUsd,
    lanePct: pct,
  });
  const result = await runBloodEntryBatch([request], deps);
  const cap = capUsdFromMicro(request.read(result).laneCapMicro);
  return cap === null ? staticUsd : Math.min(cap, staticUsd);
}
