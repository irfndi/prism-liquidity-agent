/**
 * Blood-primary dispatch for the `probe` kernel family (settlement dyadic
 * chunking: floor chunk, remainder, chunk usability and the probed-size
 * ladder).
 *
 * Both settlement impact chunking and fee-conversion chunking dispatch through
 * the shared primary batch path (`runBloodKernelBatchPrimary`) regardless of
 * the opt-in worker/shadow flags and carry no TypeScript twin. The host only
 * supplies the candidate divisor list and projects the integer rows back to
 * bigint; every division, remainder and usability decision is Blood's.
 *
 * Failure policy (worker absent, crash, timeout, malformed response, kernel
 * error, or an amount outside the JSON-safe integer grid): fail CLOSED — the
 * plan is null/empty and callers never guess a chunk ladder in TypeScript.
 * Settlement fails the sale attempt (retryable, amounts untouched); fee
 * conversion backs off without slicing.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "probe";
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const logger = createLogger("blood-probe-kernels");

export interface ProbeKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

export interface SettlementProbeChunk {
  readonly chunkAtomic: bigint;
  readonly remainderAtomic: bigint;
}

const probeRowSchema = z.object({
  name: z.string(),
  chunk: z.number().int().nonnegative(),
  remainder: z.number().int().nonnegative(),
  usable: z.boolean(),
  chunks: z.array(z.number().int().nonnegative()),
});

const probeRowsSchema = z.array(probeRowSchema);

function toSafeNumber(value: bigint): number | null {
  if (value < 0n || value > MAX_SAFE) return null;
  return Number(value);
}

async function evaluateProbeRows(
  amountAtomic: bigint,
  divisors: readonly number[],
  deps: ProbeKernelDeps,
): Promise<ReadonlyArray<SettlementProbeChunk> | null> {
  if (amountAtomic < 0n || !Number.isSafeInteger(divisors.length) || divisors.length === 0) {
    return null;
  }
  const amount = toSafeNumber(amountAtomic);
  if (amount === null) {
    logger.warn(
      `[${FAMILY}] amount ${amountAtomic.toString()} is outside the JSON-safe integer grid — fail-closed`,
    );
    return null;
  }
  const cases = divisors.map((divisor, index) => {
    if (!Number.isSafeInteger(divisor) || divisor <= 0) {
      throw new RangeError(`invalid probe divisor ${String(divisor)}`);
    }
    return {
      name: `probe-${index}`,
      amount,
      divisor,
      previous: 0,
      expectedChunk: 0,
      expectedRemainder: 0,
      expectedUsable: false,
      expectedChunks: [],
    };
  });
  const args: JsonValue = { cases };
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: probeRowsSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    if (rows.length !== divisors.length) return null;
    const usableRows = rows.filter((row) => row.usable);
    return usableRows.map((row) => ({
      chunkAtomic: BigInt(row.chunk),
      remainderAtomic: BigInt(row.remainder),
    }));
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood probe kernel unavailable (${code}: ${message}) for ${deps.pool ?? "unknown"} — fail-closed`,
    );
    return null;
  }
}

/**
 * Settlement dyadic probe plan: the usable chunks (½, ¼, ⅛) for `amount`,
 * each with the kernel's re-queued remainder. Returns null when the kernel
 * cannot answer or the amount is outside the JSON-safe grid.
 */
export async function evaluateSettlementProbePlanKernel(
  amountAtomic: bigint,
  deps: ProbeKernelDeps = {},
): Promise<ReadonlyArray<SettlementProbeChunk> | null> {
  if (amountAtomic <= 0n) return [];
  return evaluateProbeRows(amountAtomic, [2, 4, 8], deps);
}

/**
 * Fee-conversion candidate sell sizes: the full remainder first, then the
 * dyadic prefixes (50%, 25%) only when a previous size breached the impact
 * cap. Empty for non-positive input or an unavailable kernel.
 */
export async function feeConversionProbeChunks(
  amountAtomic: bigint,
  deps: ProbeKernelDeps = {},
): Promise<ReadonlyArray<bigint>> {
  if (amountAtomic <= 0n) return [];
  const plan = await evaluateProbeRows(amountAtomic, [2, 4], deps);
  if (plan === null) return [];
  return [amountAtomic, ...plan.map((chunk) => chunk.chunkAtomic)];
}
