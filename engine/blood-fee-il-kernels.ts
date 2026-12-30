/**
 * Blood-primary dispatch for the `fee-il` kernel family (integer-exact fee/IL
 * model + the three gate predicates: EXIT floor 0.5, ENTER floor, candidate
 * ×1.5 leg).
 *
 * The gates dispatch through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carry no TypeScript twin on the live paths (the synchronous offline
 * replay core keeps the frozen `scripts/blood/oracle-replay-fee-il.ts` copy). The float
 * projection into the integer model stays TypeScript at the ingestion edge
 * (`engine/fee-il-model.ts`).
 *
 * Failure policy per gate:
 *  - EXIT (`[fee-il]`): fail SAFE — an unavailable kernel never liquidates a
 *    position (returns `fires: false`), same policy as the trailing-drawdown
 *    EXIT.
 *  - ENTER floor (`[fee-il-gate]`): fail CLOSED — when IL protection is on and
 *    fees are measured, an unavailable kernel blocks the ENTER (only reached
 *    with protection + measured fees, so unknown/modeled ratios still get no
 *    vote and never block).
 *  - candidate ×1.5 leg: fail CLOSED — an unavailable kernel denies candidacy
 *    (returns `passes: false`); unknown/modeled ratios still pass (true) as
 *    before because they get no vote.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { FeeIlModelFacts, JsonValue } from "./types.js";

const FAMILY = "fee-il";
const ROW_NAME = "fee-il";
const logger = createLogger("blood-fee-il-kernels");

export interface FeeIlKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface FeeIlKernelVerdict {
  readonly exitFires: boolean;
  readonly enterBlocked: boolean;
  readonly candidatePasses: boolean;
}

export interface FeeIlKernelInput {
  readonly model: FeeIlModelFacts | null | undefined;
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
  readonly ilProtectionEnabled: boolean;
  readonly minFeeIlRatioPpb: bigint;
  readonly candidateThresholdPpb: bigint;
}

const rowSchema = z
  .array(
    z.object({
      name: z.string(),
      exitFires: z.boolean(),
      enterBlocked: z.boolean(),
      candidatePasses: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood fee-il response has no matching row");
    }
    return {
      exitFires: row.exitFires,
      enterBlocked: row.enterBlocked,
      candidatePasses: row.candidatePasses,
    };
  });

/** Project one non-negative bigint to a safe JSON number, NaN when out of grid. */
function safeNonNegNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.NaN;
  return Number(value);
}

function feeIlKernelArgs(input: FeeIlKernelInput): JsonValue | null {
  const model = input.model;
  if (model === null || model === undefined) return null;
  const row = {
    name: ROW_NAME,
    fees_nano: safeNonNegNumber(model.feesNano),
    tvl_nano: safeNonNegNumber(model.tvlNano),
    ratio_ppt: safeNonNegNumber(model.ratioPpt),
    elapsed_ms: safeNonNegNumber(model.elapsedMs),
    conc_ppb: safeNonNegNumber(model.concPpb),
    has_drift: model.hasDrift,
    bin_step: safeNonNegNumber(model.binStep),
    min_fee_il_ppb: safeNonNegNumber(input.minFeeIlRatioPpb),
    candidate_threshold_ppb: safeNonNegNumber(input.candidateThresholdPpb),
    fees_measured: input.feesMeasured,
    mature: input.mature,
    bin_utilization_known: input.binUtilizationKnown,
    il_protection_enabled: input.ilProtectionEnabled,
    expected_exit_fires: false,
    expected_enter_blocked: false,
    expected_candidate_passes: false,
  };
  const numericFields = [
    row.fees_nano,
    row.tvl_nano,
    row.ratio_ppt,
    row.elapsed_ms,
    row.conc_ppb,
    row.bin_step,
    row.min_fee_il_ppb,
    row.candidate_threshold_ppb,
  ];
  if (!numericFields.every((value) => Number.isSafeInteger(value))) return null;
  return { cases: [row] };
}

/** Dispatch one fee/IL model row to the Blood kernel. Returns null when the
 *  model is absent/out-of-domain or the kernel is unavailable (callers apply
 *  their per-gate failure policy). */
async function evaluateFeeIlKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<FeeIlKernelVerdict | null> {
  const args = feeIlKernelArgs(input);
  if (args === null) {
    if (input.model !== null && input.model !== undefined) {
      logger.warn(
        `[${FAMILY}] fee/IL model out of the integer grid — applying the documented failure policy`,
      );
    }
    return null;
  }
  try {
    const [verdict] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return verdict;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood fee-il kernel unavailable (${code}: ${message}) — applying the documented failure policy`,
    );
    return null;
  }
}

/** `[fee-il]` EXIT gate: fail SAFE (never exit on an unavailable kernel). */
export async function evaluateFeeIlExitKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  if (!input.feesMeasured || !input.mature || !input.binUtilizationKnown) return false;
  const verdict = await evaluateFeeIlKernel(input, deps);
  return verdict?.exitFires ?? false;
}

/** `[fee-il-gate]` ENTER floor: fail CLOSED when protection is on and fees are
 *  measured; unknown/modeled ratios still get no vote (never block). */
export async function evaluateFeeIlEnterBlockedKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  if (!input.ilProtectionEnabled || !input.feesMeasured) return false;
  const verdict = await evaluateFeeIlKernel(input, deps);
  return verdict === null ? true : verdict.enterBlocked;
}

/** Candidate ×1.5 fee leg: fail CLOSED (deny candidacy on kernel loss);
 *  unknown/modeled ratios still pass because they get no vote. */
export async function evaluateFeeIlCandidateLegKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  if (!input.feesMeasured) return true;
  const verdict = await evaluateFeeIlKernel(input, deps);
  return verdict === null ? false : verdict.candidatePasses;
}
