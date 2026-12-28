/**
 * Blood-primary dispatch for the `provenance` kernel family
 * (`stats_source_measured` / `stats_source_comparable`).
 *
 * The measured/comparable decisions dispatch through the shared primary batch
 * path (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow
 * flags and carry no TypeScript twin. Source-tag to integer encoding (1 datapi,
 * 2 geckoterminal, 0 unmeasured) and the concrete producer (`statsProvider`)
 * string equality stay TypeScript at the projection boundary — the kernel
 * compares source ids only.
 *
 * Failure policy: fail CLOSED to not-comparable. An unavailable kernel never
 * invents a measured observation or banks a TVL delta across unverified
 * provenance; callers treat the pair as incomparable (TVL velocity 0, no W15
 * drain signal), matching the unknown/unmeasured no-vote policy.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue, MeasuredStatsProvenance, StatsSource } from "./types.js";

const FAMILY = "provenance";
const ROW_NAME = "provenance";
const logger = createLogger("blood-provenance-kernels");

interface ProvenanceKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const rowSchema = z
  .array(
    z.object({
      name: z.string(),
      currentMeasured: z.boolean(),
      referenceMeasured: z.boolean(),
      comparable: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood provenance response has no matching row");
    }
    return { comparable: row.comparable };
  });

/** Lean host encoding: 1 datapi, 2 geckoterminal, 0 every unmeasured/unknown source. */
function statsSourceId(source: StatsSource | undefined): number {
  if (source === "datapi") return 1;
  if (source === "geckoterminal") return 2;
  return 0;
}

async function dispatchComparable(
  currentId: number,
  referenceId: number,
  deps: ProvenanceKernelDeps,
): Promise<boolean | null> {
  const args: JsonValue = {
    cases: [{ name: ROW_NAME, current: currentId, reference: referenceId }],
  };
  try {
    const [verdict] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return verdict.comparable;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood provenance kernel unavailable (${code}: ${message}) — failing closed`,
    );
    return null;
  }
}

/**
 * `stats_source_comparable`: two observations are source-compatible only when
 * both sources are measured AND identical (kernel), plus the recorded producer
 * agrees when both sides carry one (TS projection). Fail CLOSED to false when
 * the kernel is unavailable.
 */
export async function evaluateStatsSourceComparableKernel(
  current: MeasuredStatsProvenance,
  reference: MeasuredStatsProvenance,
  deps: ProvenanceKernelDeps = {},
): Promise<boolean> {
  const comparable = await dispatchComparable(
    statsSourceId(current.source),
    statsSourceId(reference.source),
    deps,
  );
  if (comparable !== true) return false;
  if (current.provider !== undefined && reference.provider !== undefined) {
    return current.provider === reference.provider;
  }
  return true;
}
