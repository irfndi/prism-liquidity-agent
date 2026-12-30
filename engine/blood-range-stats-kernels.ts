/**
 * Blood-primary dispatch for the `range-stats` kernel family: the integer
 * decisions behind realized time-in-range counters (`engine/range-stats.ts`).
 *
 * Three subkernels, each keeping its TypeScript twin as the parity oracle and
 * the fail-safe fallback:
 * - `range_stats_min_tracked_ms` — `resolveRealizedTimeInRangeMinTrackedMs`
 * - `range_stats_advance` — `advancePositionRangeStats`
 * - `range_stats_trusted` — the `timeInRangeFractionFromStats` trust guards
 *   (the float fraction ratio itself stays host-side)
 *
 * Everything float-heavy (the rolling-origin empirical estimator, geometric
 * width curves and the fraction ratio) stays TypeScript.
 *
 * Failure policy: unavailable kernel (missing binary, worker error/timeout,
 * malformed result) or an input off the integer grid falls back to the
 * TypeScript oracle with a debug log, so a kernel outage never changes the
 * counter semantics.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import {
  advancePositionRangeStats,
  resolveRealizedTimeInRangeMinTrackedMs,
  timeInRangeFractionFromStats,
  type PositionRangeStats,
} from "./range-stats.js";
import type { JsonValue } from "./types.js";

const FAMILY = "range-stats";
const logger = createLogger("blood-range-stats-kernels");

export interface RangeStatsKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Thrown for an input off the integer grid; callers fall back to the oracle. */
class RangeStatsProjectionError extends Error {}

const outputRowSchema = z.discriminatedUnion("family", [
  z.object({
    family: z.literal("range_stats_min_tracked"),
    name: z.string(),
    ms: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal("range_stats_advance"),
    name: z.string(),
    in_range_ms: z.number().int().nonnegative(),
    tracked_ms: z.number().int().nonnegative(),
    last_observed_at_ms: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal("range_stats_trusted"),
    name: z.string(),
    trusted: z.boolean(),
  }),
]);

type OutputRow = z.infer<typeof outputRowSchema>;

interface ProjectedMs {
  readonly valid: boolean;
  readonly ms: number;
}

function projectOptionalMs(value: number | undefined): ProjectedMs {
  if (value === undefined || !Number.isFinite(value) || value < 0) return { valid: false, ms: 0 };
  if (!Number.isSafeInteger(value)) {
    throw new RangeStatsProjectionError(`ms value ${value} is not an exact integer`);
  }
  return { valid: true, ms: value };
}

function projectRequiredMs(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new RangeStatsProjectionError(`${label}=${String(value)} is off the integer grid`);
  }
  return value;
}

function projectStats(stats: PositionRangeStats): PositionRangeStats {
  return {
    inRangeMs: projectRequiredMs(stats.inRangeMs, "inRangeMs"),
    trackedRangeMs: projectRequiredMs(stats.trackedRangeMs, "trackedRangeMs"),
    lastObservedAtMs: projectRequiredMs(stats.lastObservedAtMs, "lastObservedAtMs"),
  };
}

function projectNow(value: number): ProjectedMs {
  if (!Number.isFinite(value) || value < 0) return { valid: false, ms: 0 };
  if (!Number.isSafeInteger(value)) {
    throw new RangeStatsProjectionError(`nowMs=${value} is off the integer grid`);
  }
  return { valid: true, ms: value };
}

interface TrustedProjection {
  readonly hasStats: boolean;
  readonly trackedMs: number;
  readonly inRangeValid: boolean;
  readonly minTrackedMs: number;
}

function projectTrusted(
  stats: PositionRangeStats | null | undefined,
  minTrackedMs: number,
): TrustedProjection {
  const tracked = stats?.trackedRangeMs ?? 0;
  let trackedMs = 0;
  if (Number.isFinite(tracked) && tracked > 0) {
    trackedMs = projectRequiredMs(tracked, "trackedRangeMs");
  }
  let minMs = 0;
  if (Number.isFinite(minTrackedMs) && minTrackedMs > 0) {
    minMs = projectRequiredMs(minTrackedMs, "minTrackedMs");
  }
  return {
    hasStats: stats != null,
    trackedMs,
    inRangeValid: stats != null && Number.isFinite(stats.inRangeMs) && stats.inRangeMs >= 0,
    minTrackedMs: minMs,
  };
}

function indexRows(
  rows: ReadonlyArray<OutputRow>,
  expectedKeys: ReadonlyArray<string>,
): Map<string, OutputRow> {
  const byKey = new Map<string, OutputRow>();
  for (const row of rows) {
    const key = `${row.family}|${row.name}`;
    if (byKey.has(key)) {
      throw new Error(`Blood ${FAMILY} kernel returned a duplicate verdict for ${key}`);
    }
    byKey.set(key, row);
  }
  for (const key of expectedKeys) {
    if (!byKey.has(key)) {
      throw new Error(`Blood ${FAMILY} kernel omitted the verdict for ${key}`);
    }
  }
  if (byKey.size !== expectedKeys.length) {
    throw new Error(
      `Blood ${FAMILY} kernel returned ${byKey.size} verdicts for ${expectedKeys.length} requested rows`,
    );
  }
  return byKey;
}

interface RangeStatsArgs {
  readonly min_tracked?: JsonValue;
  readonly advance?: JsonValue;
  readonly trusted?: JsonValue;
}

async function dispatchRows(
  args: RangeStatsArgs,
  expectedKeys: ReadonlyArray<string>,
  deps: RangeStatsKernelDeps,
): Promise<Map<string, OutputRow>> {
  const payload: JsonValue = {
    min_tracked: args.min_tracked ?? [],
    advance: args.advance ?? [],
    trusted: args.trusted ?? [],
  };
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: payload, schema: z.array(outputRowSchema) }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return indexRows(rows, expectedKeys);
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`[${FAMILY}] Blood range-stats kernel unavailable (${code}: ${message})`);
    throw new Error(`[${FAMILY}] Blood range-stats kernel unavailable (${code}: ${message})`);
  }
}

const MIN_TRACKED_ROW = "min-0";
const ADVANCE_ROW = "advance-0";
const TRUSTED_ROW = "trusted-0";

function minTrackedRowArgs(input: {
  readonly scanIntervalMs?: number | undefined;
  readonly defaultFloorMs?: number | undefined;
  readonly overrideMs?: number | undefined;
}) {
  const scan = projectOptionalMs(input.scanIntervalMs);
  const floor = projectOptionalMs(input.defaultFloorMs);
  const override = projectOptionalMs(input.overrideMs);
  return {
    name: MIN_TRACKED_ROW,
    scan_valid: scan.valid,
    scan_interval_ms: scan.ms,
    default_valid: floor.valid,
    default_floor_ms: floor.ms,
    override_valid: override.valid,
    override_ms: override.ms,
    expected_ms: 0,
  } satisfies JsonValue;
}

function trustedRowArgs(stats: PositionRangeStats | null | undefined, minTrackedMs: number) {
  const projection = projectTrusted(stats, minTrackedMs);
  return {
    projection,
    row: {
      name: TRUSTED_ROW,
      has_stats: projection.hasStats,
      tracked_ms: projection.trackedMs,
      in_range_valid: projection.inRangeValid,
      min_tracked_ms: projection.minTrackedMs,
      expected_trusted: false,
    } satisfies JsonValue,
  };
}

function fractionFromTrusted(
  stats: PositionRangeStats | null | undefined,
  trusted: boolean,
): number | null {
  if (!trusted || stats == null) return null;
  return Math.min(1, Math.max(0, stats.inRangeMs / stats.trackedRangeMs));
}

/**
 * `range_stats_min_tracked_ms`: `max(5 * scan, defaultFloor)`, optionally
 * clamped DOWN by an explicit override (0 disables the floor). Throws on
 * kernel failure or an off-grid input.
 */
export async function resolveRealizedTimeInRangeMinTrackedMsKernel(
  input: {
    readonly scanIntervalMs?: number | undefined;
    readonly defaultFloorMs?: number | undefined;
    readonly overrideMs?: number | undefined;
  },
  deps: RangeStatsKernelDeps = {},
): Promise<number> {
  const rows = [minTrackedRowArgs(input)];
  const keys = [`range_stats_min_tracked|${MIN_TRACKED_ROW}`];
  const verdicts = await dispatchRows({ min_tracked: rows }, keys, deps);
  const got = verdicts.get(keys[0]!);
  if (got?.family !== "range_stats_min_tracked") {
    throw new Error(`[${FAMILY}] Blood range-stats kernel returned a malformed min-tracked row`);
  }
  return got.ms;
}

/**
 * `range_stats_min_tracked_ms` primary with fail-safe fallback to the retained
 * TypeScript oracle when the kernel is unavailable or the input is off-grid.
 */
export async function resolveRealizedTimeInRangeMinTrackedMsPrimary(
  input: {
    readonly scanIntervalMs?: number | undefined;
    readonly defaultFloorMs?: number | undefined;
    readonly overrideMs?: number | undefined;
  },
  deps: RangeStatsKernelDeps = {},
): Promise<number> {
  try {
    return await resolveRealizedTimeInRangeMinTrackedMsKernel(input, deps);
  } catch (error) {
    logger.debug(
      `[${FAMILY}] falling back to the TypeScript min-tracked oracle (${error instanceof Error ? error.message : String(error)})`,
    );
    return resolveRealizedTimeInRangeMinTrackedMs(input);
  }
}

/**
 * `range_stats_advance`: first observation seeds the clock at zero elapsed
 * time; clock skew adds zero and never moves the timestamp backwards. Throws
 * on kernel failure or an off-grid input.
 */
export async function advancePositionRangeStatsKernel(
  previous: PositionRangeStats | null,
  observation: { readonly nowMs: number; readonly inRange: boolean },
  deps: RangeStatsKernelDeps = {},
): Promise<PositionRangeStats> {
  const prev =
    previous === null
      ? { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 }
      : projectStats(previous);
  const now = projectNow(observation.nowMs);
  const row = {
    name: ADVANCE_ROW,
    has_previous: previous !== null,
    prev_in_range_ms: prev.inRangeMs,
    prev_tracked_ms: prev.trackedRangeMs,
    prev_last_observed_at_ms: prev.lastObservedAtMs,
    now_valid: now.valid,
    now_ms: now.ms,
    in_range: observation.inRange,
    expected_in_range_ms: 0,
    expected_tracked_ms: 0,
    expected_last_observed_at_ms: 0,
  } satisfies JsonValue;
  const key = `range_stats_advance|${ADVANCE_ROW}`;
  const verdicts = await dispatchRows({ advance: [row] }, [key], deps);
  const got = verdicts.get(key);
  if (got?.family !== "range_stats_advance") {
    throw new Error(`[${FAMILY}] Blood range-stats kernel returned a malformed advance row`);
  }
  return {
    inRangeMs: got.in_range_ms,
    trackedRangeMs: got.tracked_ms,
    lastObservedAtMs: got.last_observed_at_ms,
  };
}

/**
 * `range_stats_advance` primary with fail-safe fallback to the retained
 * TypeScript oracle when the kernel is unavailable or the input is off-grid.
 */
export async function advancePositionRangeStatsPrimary(
  previous: PositionRangeStats | null,
  observation: { readonly nowMs: number; readonly inRange: boolean },
  deps: RangeStatsKernelDeps = {},
): Promise<PositionRangeStats> {
  try {
    return await advancePositionRangeStatsKernel(previous, observation, deps);
  } catch (error) {
    logger.debug(
      `[${FAMILY}] falling back to the TypeScript advance oracle (${error instanceof Error ? error.message : String(error)})`,
    );
    return advancePositionRangeStats(previous, observation);
  }
}

/**
 * `range_stats_trusted` guards plus the host-side float fraction:
 * `timeInRangeFractionFromStats` returns null unless the stats exist, the
 * tracked window is positive, an explicit min window is met and `inRangeMs` is
 * a valid non-negative integer.
 */
export async function timeInRangeFractionFromStatsKernel(
  stats: PositionRangeStats | null | undefined,
  minTrackedMs = 0,
  deps: RangeStatsKernelDeps = {},
): Promise<number | null> {
  const { row } = trustedRowArgs(stats, minTrackedMs);
  const key = `range_stats_trusted|${TRUSTED_ROW}`;
  const verdicts = await dispatchRows({ trusted: [row] }, [key], deps);
  const got = verdicts.get(key);
  if (got?.family !== "range_stats_trusted") {
    throw new Error(`[${FAMILY}] Blood range-stats kernel returned a malformed trusted row`);
  }
  return fractionFromTrusted(stats, got.trusted);
}

/**
 * `timeInRangeFractionFromStats` primary with fail-safe fallback to the
 * retained TypeScript oracle when the kernel is unavailable or the input is
 * off-grid.
 */
export async function timeInRangeFractionFromStatsPrimary(
  stats: PositionRangeStats | null | undefined,
  minTrackedMs = 0,
  deps: RangeStatsKernelDeps = {},
): Promise<number | null> {
  try {
    return await timeInRangeFractionFromStatsKernel(stats, minTrackedMs, deps);
  } catch (error) {
    logger.debug(
      `[${FAMILY}] falling back to the TypeScript trusted oracle (${error instanceof Error ? error.message : String(error)})`,
    );
    return timeInRangeFractionFromStats(stats, minTrackedMs);
  }
}

export interface ResolvedRealizedTimeInRange {
  readonly minTrackedMs: number;
  readonly fraction: number | null;
}

/**
 * One-shot seam for the live runtime's realized time-in-range resolver: both
 * the effective min-tracked window and the trusted fraction guard are
 * dispatched in a single `range-stats` family request. Falls back to the
 * retained TypeScript oracles on any kernel failure or off-grid input.
 */
export async function resolvePositionRealizedTimeInRangePrimary(
  input: {
    readonly scanIntervalMs?: number | undefined;
    readonly defaultFloorMs?: number | undefined;
    readonly overrideMs?: number | undefined;
  },
  stats: PositionRangeStats | null | undefined,
  deps: RangeStatsKernelDeps = {},
): Promise<ResolvedRealizedTimeInRange> {
  try {
    const minKey = `range_stats_min_tracked|${MIN_TRACKED_ROW}`;
    const trustedKey = `range_stats_trusted|${TRUSTED_ROW}`;
    const first = await dispatchRows({ min_tracked: [minTrackedRowArgs(input)] }, [minKey], deps);
    const minVerdict = first.get(minKey);
    if (minVerdict?.family !== "range_stats_min_tracked") {
      throw new Error(`[${FAMILY}] Blood range-stats kernel returned a malformed min-tracked row`);
    }
    const { row: guardedRow } = trustedRowArgs(stats, minVerdict.ms);
    const second = await dispatchRows({ trusted: [guardedRow] }, [trustedKey], deps);
    const trustedVerdict = second.get(trustedKey);
    if (trustedVerdict?.family !== "range_stats_trusted") {
      throw new Error(`[${FAMILY}] Blood range-stats kernel returned a malformed trusted row`);
    }
    return {
      minTrackedMs: minVerdict.ms,
      fraction: fractionFromTrusted(stats, trustedVerdict.trusted),
    };
  } catch (error) {
    logger.debug(
      `[${FAMILY}] falling back to the TypeScript realized time-in-range oracle (${error instanceof Error ? error.message : String(error)})`,
    );
    const minTrackedMs = resolveRealizedTimeInRangeMinTrackedMs(input);
    return { minTrackedMs, fraction: timeInRangeFractionFromStats(stats, minTrackedMs) };
  }
}
