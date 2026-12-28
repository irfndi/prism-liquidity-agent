/**
 * Shared Blood-primary dispatch for the `clmm-paper` kernel family's paper
 * admission predicates (Raydium CLMM, Orca Whirlpool, Meteora DLMM Pro).
 *
 * Every admission gate dispatches through the persistent Blood worker via
 * `runBloodKernelBatchPrimary` regardless of the opt-in worker/shadow flags and
 * carries no TypeScript twin. Each venue module projects its integer-exact
 * kernel row (money in cents, fee APR in hundredths, pool age in hundredths /
 * seconds, ppm ratios) and owns the failure policy: admission fails CLOSED
 * (candidate not admitted) when the kernel is unavailable, malformed or out of
 * domain, so open positions keep marking and exiting but no new paper entry is
 * opened on an unevaluated admission.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "clmm-paper";
const logger = createLogger("blood-clmm-paper-kernels");

export interface ClmmPaperKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Boolean-verdict row groups of the `clmm-paper` kernel document. */
export type ClmmPaperVerdictFamily =
  | "raydium_candidates"
  | "orca_candidates"
  | "dlmm_pro_candidates"
  | "dlmm_pro_max_holds";

export interface ClmmPaperVerdictRow {
  readonly name: string;
}

/** Full kernel document with every non-target row group empty. */
const CLMM_PAPER_EMPTY_DOC = {
  raydium_paper_runs: [],
  raydium_candidates: [],
  raydium_exits: [],
  raydium_close_costs: [],
  raydium_realized: [],
  orca_paper_runs: [],
  orca_candidates: [],
  orca_exits: [],
  orca_close_costs: [],
  orca_realized: [],
  dlmm_pro_candidates: [],
  dlmm_pro_max_holds: [],
} as const;

function outputFamilyFor(family: ClmmPaperVerdictFamily): string {
  return family === "dlmm_pro_max_holds" ? "dlmm_pro_max_hold" : family;
}

function verdictSchema(outputFamily: string): z.ZodType<ReadonlyMap<string, boolean>> {
  return z
    .array(
      z.object({
        family: z.string(),
        name: z.string(),
        verdict: z.union([z.boolean(), z.number().int()]),
      }),
    )
    .transform((rows) => {
      const verdicts = new Map<string, boolean>();
      for (const row of rows) {
        if (row.family !== outputFamily) continue;
        const parsed = z.boolean().safeParse(row.verdict);
        if (!parsed.success) {
          throw new Error(`Blood ${outputFamily} verdict for ${row.name} is not a boolean`);
        }
        verdicts.set(row.name, parsed.data);
      }
      return verdicts;
    });
}

/**
 * Evaluate one batch of `clmm-paper` boolean rows through the shared Blood
 * primary path. Returns the verdicts keyed by row name; a worker failure,
 * timeout, malformed result or typed per-item error logs a warning naming the
 * row group and returns an empty map (the caller's fail-closed admission
 * policy).
 */
export async function evaluateClmmPaperVerdictRows(
  family: ClmmPaperVerdictFamily,
  rows: ReadonlyArray<ClmmPaperVerdictRow>,
  deps: ClmmPaperKernelDeps = {},
): Promise<ReadonlyMap<string, boolean>> {
  if (rows.length === 0) return new Map();
  const outputFamily = outputFamilyFor(family);
  const doc = { ...CLMM_PAPER_EMPTY_DOC, [family]: rows };
  // SAFETY: the kernel document is plain JSON built from the venue projection
  // rows (booleans, safe integers and strings only).
  const args = JSON.parse(JSON.stringify(doc)) as JsonValue;
  try {
    const [verdicts] = await runBloodKernelBatchPrimary(
      [
        {
          family: FAMILY,
          args,
          schema: verdictSchema(outputFamily),
        },
      ] as const,
      { worker: deps.worker, env: deps.env },
    );
    return verdicts;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood ${family} primary kernel unavailable (${code}: ${message}) — applying the documented failure policy`,
    );
    return new Map();
  }
}
