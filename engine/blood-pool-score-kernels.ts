/**
 * Blood-primary dispatch for the `pool-score` integer kernel family
 * (`pool_score_penalty_bps` worst-tier penalty ladder and `pool_score_final`
 * integer-centi final clamp).
 *
 * Both kernels dispatch through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carry no TypeScript twin. Float-dependent scoring stays TypeScript at
 * the ingestion edge: the component curves (trading activity, LP activity, LP
 * daily fee yield, log-depth liquidity), the renormalized weighted average and
 * every unknown-input projection. Only the integer-exact penalty tiers and the
 * final centi clamp cross into Blood.
 *
 * Failure policy: fail CLOSED to an unscored result. `computePoolScore` returns
 * `score: null` / `status: "insufficient_data"` (ordering falls back to the
 * measured-APR pre-score order) rather than fabricating a numeric score;
 * the penalty falls back to the neutral `10000` (no penalty) and no penalty
 * ladder is claimed.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "pool-score";
const logger = createLogger("blood-pool-score-kernels");

export interface PoolScoreKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface PoolScoreKernelInput {
  readonly depthKnown: boolean;
  readonly depthUsd: number;
  readonly turnoverMilli: number;
  readonly feeBps: number;
  readonly feeCeilingBps: number;
  readonly feesMeasured: boolean;
  readonly ageKnown: boolean;
  readonly ageHours: number;
  readonly snapshotsProvided: boolean;
  readonly validSnapshots: number;
  readonly volume24hUsd: number;
  readonly weightedCenti: number;
}

export interface PoolScoreKernelVerdict {
  readonly penaltyBps: number;
  readonly finalCenti: number;
}

const rowSchema = z.array(
  z.object({
    name: z.string(),
    penaltyBps: z.number().int().nonnegative(),
    finalCenti: z.number().int().nonnegative(),
  }),
);

function safeU64(value: number): number | null {
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function poolScoreCase(
  input: PoolScoreKernelInput,
  name: string,
): Record<string, JsonValue> | null {
  const fields = [
    input.depthUsd,
    input.turnoverMilli,
    input.feeBps,
    input.feeCeilingBps,
    input.ageHours,
    input.validSnapshots,
    input.volume24hUsd,
    input.weightedCenti,
  ];
  if (fields.some((value) => safeU64(value) === null)) return null;
  return {
    name,
    depth_known: input.depthKnown,
    depth_usd: input.depthUsd,
    turnover_milli: input.turnoverMilli,
    fee_bps: input.feeBps,
    fee_ceiling_bps: input.feeCeilingBps,
    fees_measured: input.feesMeasured,
    age_known: input.ageKnown,
    age_hours: input.ageHours,
    snapshots_provided: input.snapshotsProvided,
    valid_snapshots: input.validSnapshots,
    volume24h_usd: input.volume24hUsd,
    weighted_centi: input.weightedCenti,
    expectedPenaltyBps: 0,
    expectedFinalCenti: 0,
  };
}

/**
 * Dispatch a batch of integer-exact pool-score rows in one worker round-trip.
 * Rows outside the integer grid or any worker failure resolve to null verdicts
 * (the fail-closed unscored policy); never a fabricated score.
 */
export async function evaluatePoolScoreKernelBatch(
  inputs: ReadonlyArray<PoolScoreKernelInput>,
  deps: PoolScoreKernelDeps = {},
): Promise<Array<PoolScoreKernelVerdict | null>> {
  const verdicts: Array<PoolScoreKernelVerdict | null> = inputs.map(() => null);
  const cases: Array<Record<string, JsonValue>> = [];
  const slots: Array<{ readonly index: number; readonly name: string }> = [];
  inputs.forEach((input, index) => {
    const name = `pool-score-${index}`;
    const row = poolScoreCase(input, name);
    if (row === null) {
      logger.warn(
        `[${FAMILY}] pool-score row outside the integer grid — applying the fail-closed unscored policy`,
      );
      return;
    }
    cases.push(row);
    slots.push({ index, name });
  });
  if (cases.length === 0) return verdicts;
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: { cases }, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    const byName = new Map(rows.map((row) => [row.name, row]));
    for (const slot of slots) {
      const row = byName.get(slot.name);
      if (row !== undefined) {
        verdicts[slot.index] = { penaltyBps: row.penaltyBps, finalCenti: row.finalCenti };
      }
    }
    return verdicts;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood pool-score kernel unavailable (${code}: ${message}) — applying the fail-closed unscored policy`,
    );
    return verdicts;
  }
}

/**
 * Dispatch one integer-exact pool-score row to the Blood kernel. Returns null
 * when the row is outside the integer grid or the kernel is unavailable
 * (callers apply the fail-closed unscored policy).
 */
export async function evaluatePoolScoreKernel(
  input: PoolScoreKernelInput,
  deps: PoolScoreKernelDeps = {},
): Promise<PoolScoreKernelVerdict | null> {
  const [verdict] = await evaluatePoolScoreKernelBatch([input], deps);
  return verdict ?? null;
}
