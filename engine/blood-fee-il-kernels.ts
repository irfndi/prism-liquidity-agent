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
 * (`engine/fee-il-model.ts`), which quantizes fees/TVL to integer **micro-USD**
 * (the F8 `engine/fixed-usd.ts` contract): the former nano-USD scale ran off
 * the JSON-safe integer grid above ~$9.007M of TVL, silently blinding the
 * fee/IL EXIT for any deeper pool. Micro-USD keeps the whole model evaluable
 * up to $9,007,199,254.74, and a model still outside that grid falls to the
 * explicit domain policy below.
 *
 * Failure/domain policy per gate:
 *  - EXIT (`[fee-il]`): a transiently unavailable kernel or a missing (legacy)
 *    model fails SAFE (`fires: false` — an unavailable kernel never liquidates
 *    a position). A model that is PRESENT but outside the integer grid is a
 *    deterministic domain rejection, not an outage: the gate FIRES the exit
 *    (exit sovereignty — an active position is never silently degraded to
 *    "no exit" at a domain boundary) and records the rejection in the family's
 *    `domainRejections` soak counter with an explicit warning.
 *  - ENTER floor (`[fee-il-gate]`): fail CLOSED — when IL protection is on and
 *    fees are measured, an unavailable, missing, or out-of-domain model blocks
 *    the ENTER (only reached with protection + measured fees, so
 *    unknown/modeled ratios still get no vote and never block).
 *  - candidate ×1.5 leg: fail CLOSED — an unavailable/missing/out-of-domain
 *    model denies candidacy (returns `passes: false`); unknown/modeled ratios
 *    still pass (true) as before because they get no vote.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  recordBloodKernelDomainRejection,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { FeeIlModelFacts, JsonValue } from "./types.js";

const FAMILY = "fee-il";
const ROW_NAME = "fee-il";
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const logger = createLogger("blood-fee-il-kernels");

/** Domain policy for a present-but-off-grid model on the EXIT gate: the exit
 *  FIRES (never silently hold an active position at a domain boundary). The
 *  replay Blood dispatch consumes the same constant so live and replay cannot
 *  diverge. */
export const FEE_IL_DOMAIN_REJECTED_EXIT_FIRES = true;

export interface FeeIlKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface FeeIlKernelInput {
  readonly model: FeeIlModelFacts | null | undefined;
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
  readonly ilProtectionEnabled: boolean;
  readonly minFeeIlRatioPpb: bigint;
  readonly candidateThresholdPpb: bigint;
  /** Opaque pool label used only to make domain/unavailability warnings
   *  attributable; never part of the kernel row. */
  readonly label?: string | undefined;
}

type FeeIlGateKind = "exit" | "enter" | "candidate";

interface FeeIlKernelVerdict {
  readonly exitFires: boolean;
  readonly enterBlocked: boolean;
  readonly candidatePasses: boolean;
}

type FeeIlKernelOutcome =
  | { readonly kind: "ok"; readonly verdict: FeeIlKernelVerdict }
  | { readonly kind: "missing-model" }
  | { readonly kind: "out-of-domain" }
  | { readonly kind: "unavailable" };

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

function isSafeNonNeg(value: bigint): boolean {
  return value >= 0n && value <= MAX_SAFE;
}

/** Names of the model fields outside the JSON-safe integer grid. */
function modelDomainFields(model: FeeIlModelFacts): readonly string[] {
  const fields = [
    ["fees_micro_usd", model.feesMicroUsd],
    ["tvl_micro_usd", model.tvlMicroUsd],
    ["ratio_ppt", model.ratioPpt],
    ["elapsed_ms", model.elapsedMs],
    ["conc_ppb", model.concPpb],
    ["bin_step", model.binStep],
  ] as const;
  return fields.filter(([, value]) => !isSafeNonNeg(value)).map(([name]) => name);
}

/** True when a fee/IL model cannot be projected exactly onto the JSON-safe
 *  micro-USD grid the Blood kernel consumes. The live and replay EXIT gates use
 *  this to name a protective domain-rejection fire without dispatching. */
export function feeIlModelOutsideGrid(model: FeeIlModelFacts | null | undefined): boolean {
  return model === null || model === undefined ? false : modelDomainFields(model).length > 0;
}

type FeeIlArgsResult =
  | { readonly kind: "ok"; readonly args: JsonValue }
  | { readonly kind: "missing-model" }
  | { readonly kind: "out-of-domain"; readonly fields: readonly string[] };

function feeIlKernelArgs(input: FeeIlKernelInput): FeeIlArgsResult {
  const model = input.model;
  if (model === null || model === undefined) return { kind: "missing-model" };
  const thresholdFields = [
    ["min_fee_il_ppb", input.minFeeIlRatioPpb],
    ["candidate_threshold_ppb", input.candidateThresholdPpb],
  ] as const;
  const outOfDomain = [
    ...modelDomainFields(model),
    ...thresholdFields.filter(([, value]) => !isSafeNonNeg(value)).map(([name]) => name),
  ];
  if (outOfDomain.length > 0) return { kind: "out-of-domain", fields: outOfDomain };
  return {
    kind: "ok",
    args: {
      cases: [
        {
          name: ROW_NAME,
          fees_micro_usd: Number(model.feesMicroUsd),
          tvl_micro_usd: Number(model.tvlMicroUsd),
          ratio_ppt: Number(model.ratioPpt),
          elapsed_ms: Number(model.elapsedMs),
          conc_ppb: Number(model.concPpb),
          has_drift: model.hasDrift,
          bin_step: Number(model.binStep),
          min_fee_il_ppb: Number(input.minFeeIlRatioPpb),
          candidate_threshold_ppb: Number(input.candidateThresholdPpb),
          fees_measured: input.feesMeasured,
          mature: input.mature,
          bin_utilization_known: input.binUtilizationKnown,
          il_protection_enabled: input.ilProtectionEnabled,
          expected_exit_fires: false,
          expected_enter_blocked: false,
          expected_candidate_passes: false,
        },
      ],
    },
  };
}

function labelSuffix(input: FeeIlKernelInput): string {
  return input.label === undefined ? "" : ` (pool ${input.label})`;
}

/** Log the explicit domain-boundary warning and bump the per-family soak
 *  counter. Called for every rejected model; the counter is the durable
 *  signal, the warning carries the gate/fields/action. */
function recordDomainRejection(
  gate: FeeIlGateKind,
  input: FeeIlKernelInput,
  fields: readonly string[],
): void {
  recordBloodKernelDomainRejection(FAMILY);
  const action =
    gate === "exit"
      ? "firing the fee/IL EXIT to preserve exit sovereignty"
      : "applying the documented fail-closed policy";
  logger.warn(
    `[${FAMILY}] domain rejection on the ${gate} gate${labelSuffix(input)} — model outside the integer micro-USD grid (${fields.join(", ")}); ${action}; counted in the fee-il domainRejections soak counter`,
  );
}

/** Dispatch one fee/IL model row to the Blood kernel. */
async function evaluateFeeIlKernel(
  input: FeeIlKernelInput,
  gate: FeeIlGateKind,
  deps: FeeIlKernelDeps = {},
): Promise<FeeIlKernelOutcome> {
  const args = feeIlKernelArgs(input);
  if (args.kind === "missing-model") return { kind: "missing-model" };
  if (args.kind === "out-of-domain") {
    recordDomainRejection(gate, input, args.fields);
    return { kind: "out-of-domain" };
  }
  try {
    const [verdict] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: args.args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return { kind: "ok", verdict };
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood fee-il kernel unavailable (${code}: ${message})${labelSuffix(input)} — applying the documented failure policy`,
    );
    return { kind: "unavailable" };
  }
}

/** `[fee-il]` EXIT decision with the domain-rejection provenance the audit
 *  reason needs. */
export interface FeeIlExitKernelVerdict {
  /** The gate fires — either the measured ratio is below the floor or the
   *  model hit the deterministic numeric-grid boundary. */
  readonly fires: boolean;
  /** True only when the fire is the protective out-of-domain fallback; the
   *  caller must not describe it as a below-floor measured ratio. */
  readonly domainRejected: boolean;
}

const NO_FEE_IL_EXIT: FeeIlExitKernelVerdict = { fires: false, domainRejected: false };

/** `[fee-il]` EXIT gate: fail SAFE on an unavailable kernel or a missing
 *  model; a present-but-out-of-domain model FIRES (exit sovereignty). */
export async function evaluateFeeIlExitKernelVerdict(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<FeeIlExitKernelVerdict> {
  if (!input.feesMeasured || !input.mature || !input.binUtilizationKnown) return NO_FEE_IL_EXIT;
  const outcome = await evaluateFeeIlKernel(input, "exit", deps);
  if (outcome.kind === "ok") return { fires: outcome.verdict.exitFires, domainRejected: false };
  if (outcome.kind === "out-of-domain") {
    return { fires: FEE_IL_DOMAIN_REJECTED_EXIT_FIRES, domainRejected: true };
  }
  return NO_FEE_IL_EXIT;
}

/** Boolean form for callers that only need the fire bit. */
export async function evaluateFeeIlExitKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  return (await evaluateFeeIlExitKernelVerdict(input, deps)).fires;
}

/** `[fee-il-gate]` ENTER floor: fail CLOSED when protection is on and fees are
 *  measured; unknown/modeled ratios still get no vote (never block). */
export async function evaluateFeeIlEnterBlockedKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  if (!input.ilProtectionEnabled || !input.feesMeasured) return false;
  const outcome = await evaluateFeeIlKernel(input, "enter", deps);
  if (outcome.kind !== "ok") return true;
  return outcome.verdict.enterBlocked;
}

/** Candidate ×1.5 fee leg: fail CLOSED (deny candidacy on kernel loss);
 *  unknown/modeled ratios still pass because they get no vote. */
export async function evaluateFeeIlCandidateLegKernel(
  input: FeeIlKernelInput,
  deps: FeeIlKernelDeps = {},
): Promise<boolean> {
  if (!input.feesMeasured) return true;
  const outcome = await evaluateFeeIlKernel(input, "candidate", deps);
  if (outcome.kind !== "ok") return false;
  return outcome.verdict.candidatePasses;
}
