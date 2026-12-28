/**
 * Blood-primary dispatch for the `epoch` kernel family (integer-exact
 * comparator layer: window membership, config-epoch bucket, candidate
 * precedence, lookback start, sample comparability).
 *
 * Every decision dispatches through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carries no TypeScript twin. The float regression-metric gate itself
 * (`evaluateEpochRegression` win-rate / PnL arithmetic) stays TypeScript; only
 * its sample-comparability leg is a kernel.
 *
 * Failure policy: epoch regression is advisory diagnostics ("nothing here
 * makes a trading decision"), so every gate fails SAFE to the no-signal value
 * when the kernel is unavailable or an operand falls outside the integer
 * grid: window membership false, bucket -1 (no applied epoch), precedence
 * false (input order preserved), lookback null (no history), comparable false
 * (no regression flag). A missing kernel never fabricates a regression alert.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "epoch";
const logger = createLogger("blood-epoch-kernels");

interface EpochKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface EpochWindowQuery {
  readonly closedAtMs: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

interface EpochBucketQuery {
  readonly appliedAts: ReadonlyArray<number>;
  readonly openedAtMs: number;
}

interface EpochPrecedenceQuery {
  readonly flaggedA: boolean;
  readonly startedAMs: number;
  readonly flaggedB: boolean;
  readonly startedBMs: number;
}

interface EpochLookbackQuery {
  readonly markerStartsMs: ReadonlyArray<number>;
  readonly appliedStartsMs: ReadonlyArray<number>;
}

interface EpochKernelVerdict {
  readonly contains: boolean;
  readonly bucket: number;
  readonly precedes: boolean;
  readonly lookback: number | null;
  readonly comparable: boolean;
}

const outputSchema = z
  .array(
    z.object({
      name: z.string(),
      contains: z.boolean(),
      bucket: z.number().int(),
      precedes: z.boolean(),
      lookback: z.number().int().nonnegative().nullable(),
      comparable: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out = new Map<string, EpochKernelVerdict>();
    for (const row of rows) {
      out.set(row.name, {
        contains: row.contains,
        bucket: row.bucket,
        precedes: row.precedes,
        lookback: row.lookback,
        comparable: row.comparable,
      });
    }
    return out;
  });

function isMillis(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isMillisList(values: ReadonlyArray<number>): boolean {
  return values.every(isMillis);
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

interface EpochRow extends Record<string, JsonValue> {
  name: string;
  closed_at_ms: number;
  started_at_ms: number;
  ended_at_ms: number | null;
  applied_at_ms: number[];
  opened_at_ms: number;
  flagged_a: boolean;
  started_a_ms: number;
  flagged_b: boolean;
  started_b_ms: number;
  marker_starts_ms: number[];
  applied_starts_ms: number[];
  current_priced: number;
  previous_priced: number;
  min_priced: number;
  expectedContains: boolean;
  expectedBucket: number;
  expectedPrecedes: boolean;
  expectedLookbackMs: number | null;
  expectedComparable: boolean;
}

function baseRow(name: string): EpochRow {
  return {
    name,
    closed_at_ms: 0,
    started_at_ms: 0,
    ended_at_ms: null,
    applied_at_ms: [],
    opened_at_ms: 0,
    flagged_a: false,
    started_a_ms: 0,
    flagged_b: false,
    started_b_ms: 0,
    marker_starts_ms: [],
    applied_starts_ms: [],
    current_priced: 0,
    previous_priced: 0,
    min_priced: 0,
    expectedContains: false,
    expectedBucket: 0,
    expectedPrecedes: false,
    expectedLookbackMs: null,
    expectedComparable: false,
  };
}

async function dispatchVerdicts(
  rows: ReadonlyArray<EpochRow>,
  deps: EpochKernelDeps,
): Promise<Map<string, EpochKernelVerdict> | null> {
  if (rows.length === 0) return new Map();
  try {
    const [verdicts] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: { cases: rows }, schema: outputSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return verdicts;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood epoch kernel unavailable (${code}: ${message}) — applying the fail-safe policy`,
    );
    return null;
  }
}

/** Half-open window membership (`started <= closed < ended`, null end open). */
export async function epochWindowContainsBatch(
  queries: ReadonlyArray<EpochWindowQuery>,
  deps: EpochKernelDeps = {},
): Promise<ReadonlyArray<boolean>> {
  const rows: EpochRow[] = [];
  const indexOfRow = new Map<number, number>();
  queries.forEach((query, index) => {
    const endedValid = query.endedAtMs === null || isMillis(query.endedAtMs);
    if (!isMillis(query.closedAtMs) || !isMillis(query.startedAtMs) || !endedValid) return;
    const row = baseRow(`window-${rows.length}`);
    row.closed_at_ms = query.closedAtMs;
    row.started_at_ms = query.startedAtMs;
    row.ended_at_ms = query.endedAtMs;
    indexOfRow.set(index, rows.length);
    rows.push(row);
  });
  const verdicts = await dispatchVerdicts(rows, deps);
  return queries.map((_, index) => {
    const rowIndex = indexOfRow.get(index);
    if (rowIndex === undefined || verdicts === null) return false;
    return verdicts.get(`window-${rowIndex}`)?.contains ?? false;
  });
}

/** Last applied config epoch at or before the opened time, or -1. */
export async function configEpochBucketBatch(
  queries: ReadonlyArray<EpochBucketQuery>,
  deps: EpochKernelDeps = {},
): Promise<ReadonlyArray<number>> {
  const rows: EpochRow[] = [];
  const indexOfRow = new Map<number, number>();
  queries.forEach((query, index) => {
    if (!isMillis(query.openedAtMs) || !isMillisList(query.appliedAts)) return;
    const row = baseRow(`bucket-${rows.length}`);
    row.applied_at_ms = [...query.appliedAts];
    row.opened_at_ms = query.openedAtMs;
    indexOfRow.set(index, rows.length);
    rows.push(row);
  });
  const verdicts = await dispatchVerdicts(rows, deps);
  return queries.map((_, index) => {
    const rowIndex = indexOfRow.get(index);
    if (rowIndex === undefined || verdicts === null) return -1;
    return verdicts.get(`bucket-${rowIndex}`)?.bucket ?? -1;
  });
}

/** Candidate selection order: flagged first, then newest start, ties keep input order. */
export async function epochCandidatePrecedesBatch(
  queries: ReadonlyArray<EpochPrecedenceQuery>,
  deps: EpochKernelDeps = {},
): Promise<ReadonlyArray<boolean>> {
  const rows: EpochRow[] = [];
  const indexOfRow = new Map<number, number>();
  queries.forEach((query, index) => {
    if (!isMillis(query.startedAMs) || !isMillis(query.startedBMs)) return;
    const row = baseRow(`precedes-${rows.length}`);
    row.flagged_a = query.flaggedA;
    row.started_a_ms = query.startedAMs;
    row.flagged_b = query.flaggedB;
    row.started_b_ms = query.startedBMs;
    indexOfRow.set(index, rows.length);
    rows.push(row);
  });
  const verdicts = await dispatchVerdicts(rows, deps);
  return queries.map((_, index) => {
    const rowIndex = indexOfRow.get(index);
    if (rowIndex === undefined || verdicts === null) return false;
    return verdicts.get(`precedes-${rowIndex}`)?.precedes ?? false;
  });
}

/** Earliest lookback start across the deploy and config journals, or null. */
export async function epochLookbackStartBatch(
  queries: ReadonlyArray<EpochLookbackQuery>,
  deps: EpochKernelDeps = {},
): Promise<ReadonlyArray<number | null>> {
  const rows: EpochRow[] = [];
  const indexOfRow = new Map<number, number>();
  queries.forEach((query, index) => {
    if (!isMillisList(query.markerStartsMs) || !isMillisList(query.appliedStartsMs)) {
      return;
    }
    const row = baseRow(`lookback-${rows.length}`);
    row.marker_starts_ms = [...query.markerStartsMs];
    row.applied_starts_ms = [...query.appliedStartsMs];
    indexOfRow.set(index, rows.length);
    rows.push(row);
  });
  const verdicts = await dispatchVerdicts(rows, deps);
  return queries.map((_, index) => {
    const rowIndex = indexOfRow.get(index);
    if (rowIndex === undefined || verdicts === null) return null;
    return verdicts.get(`lookback-${rowIndex}`)?.lookback ?? null;
  });
}

/** Both epochs carry at least the configured number of priced closes. */
export async function epochSampleComparableKernel(
  currentPriced: number,
  previousPriced: number,
  minPriced: number,
  deps: EpochKernelDeps = {},
): Promise<boolean> {
  if (!isCount(currentPriced) || !isCount(previousPriced) || !isCount(minPriced)) return false;
  const row = baseRow("comparable-0");
  row.current_priced = currentPriced;
  row.previous_priced = previousPriced;
  row.min_priced = minPriced;
  const verdicts = await dispatchVerdicts([row], deps);
  return verdicts?.get("comparable-0")?.comparable ?? false;
}
