/**
 * Blood-primary dispatch for the `rebalance-force` kernel family
 * (`adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok`,
 * `rebalance_force_ok`).
 *
 * All three integer kernels dispatch through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carry no TypeScript twin on the live path.
 *
 * Host projections stay TypeScript at the ingestion edge: USD amounts are
 * quantized to whole cents (`Math.round`), the crystallization factor to bps
 * (clamped to the config bound [0, 2]), and `force_eligible` is derived from
 * the float probability compare (`forceThreshold > 0 AND recoveryProb <=
 * forceThreshold`). The effective minimum-benefit threshold
 * (`effectiveMinRebalanceNetBenefitUsd`) stays TypeScript for the same reason:
 * it multiplies the float config percentage by the position ticket.
 *
 * Failure policy per gate:
 *  - `adjusted_rebalance_benefit_cents` — fail SAFE to `null`: the caller
 *    treats an unavailable/unquantizable adjusted benefit as zero carry, so
 *    the rebalance verdict below is `none` (never crystallize IL for an
 *    unknown benefit).
 *  - `rebalance_benefit_ok` — fail SAFE (`false`): no ordinary rebalance.
 *  - `rebalance_force_ok` — fail SAFE (`false`): no recovery-force bypass.
 *  - Out-of-grid/non-finite money inputs and a non-finite effective minimum
 *    fail SAFE to `none` (unavailability is never treated as positive carry).
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "rebalance-force";
const ROW_NAME = "rebalance";
const FACTOR_BPS_MAX = 20_000;
const logger = createLogger("blood-rebalance-force-kernels");

export interface RebalanceForceKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export type RebalanceVerdict = "none" | "force" | "benefit";

const adjustedSchema = z
  .tuple([
    z.object({
      family: z.literal("adjusted_benefit"),
      name: z.string(),
      cents: z.number().int().nonnegative(),
    }),
  ])
  .transform(([row]) => row.cents);

const benefitSchema = z
  .tuple([
    z.object({
      family: z.literal("benefit_ok"),
      name: z.string(),
      ok: z.boolean(),
    }),
  ])
  .transform(([row]) => row.ok);

const forceSchema = z
  .tuple([
    z.object({
      family: z.literal("force_ok"),
      name: z.string(),
      force: z.boolean(),
    }),
  ])
  .transform(([row]) => row.force);

/** Money in whole US cents; non-finite or out-of-grid values return null. */
function usdToCents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents)) return null;
  return cents;
}

/** Factor in bps, bounded like the config bound [0, 2] (20000 bps). */
function factorToBps(factor: number): number {
  if (!Number.isFinite(factor)) return 0;
  const clamped = Math.min(2, Math.max(0, factor));
  return Math.min(FACTOR_BPS_MAX, Math.round(clamped * 10_000));
}

function safeCrystallizedUsd(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

async function dispatch<T>(
  args: JsonValue,
  schema: z.ZodType<T>,
  deps: RebalanceForceKernelDeps,
): Promise<T | null> {
  try {
    const [row] = await runBloodKernelBatchPrimary([{ family: FAMILY, args, schema }] as const, {
      worker: deps.worker,
      env: deps.env,
    });
    return row;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood rebalance-force kernel unavailable (${code}: ${message}) — applying the documented fail-safe policy`,
    );
    return null;
  }
}

export interface AdjustedBenefitKernelInput {
  readonly netBenefitUsd: number;
  readonly crystallizedUsd: number;
  readonly crystallizationFactor: number;
  /**
   * Live forward-priced simulations already debit the crystallization cost
   * inside `netBenefitUsd`; pass `false` to keep the debit at zero.
   */
  readonly applyDebit?: boolean | undefined;
}

/**
 * `adjusted_rebalance_benefit_cents`: net minus the floored crystallization
 * debit, saturating at 0. Returns null when the kernel is unavailable or the
 * inputs are out of the integer grid (fail SAFE to zero carry at the caller).
 */
export async function adjustedRebalanceBenefitCentsKernel(
  input: AdjustedBenefitKernelInput,
  deps: RebalanceForceKernelDeps = {},
): Promise<number | null> {
  const netCents = usdToCents(input.netBenefitUsd);
  if (netCents === null) {
    logger.warn(`[${FAMILY}] adjusted benefit input out of the integer grid — fail safe`);
    return null;
  }
  const applyDebit = input.applyDebit !== false;
  const crystallizedCents = applyDebit ? usdToCents(safeCrystallizedUsd(input.crystallizedUsd)) : 0;
  if (crystallizedCents === null) {
    logger.warn(`[${FAMILY}] crystallized IL out of the integer grid — fail safe`);
    return null;
  }
  const factorBps = applyDebit ? factorToBps(input.crystallizationFactor) : 0;
  return dispatch(
    {
      adjusted_benefit: [
        {
          name: ROW_NAME,
          net_cents: netCents,
          factor_bps: factorBps,
          crystallized_cents: crystallizedCents,
          expected_cents: 0,
        },
      ],
      benefit_ok: [],
      force_ok: [],
    },
    adjustedSchema,
    deps,
  );
}

export interface RebalanceVerdictKernelInput {
  readonly adjustedNetBenefitUsd: number;
  readonly effectiveMinNetBenefitUsd: number;
  readonly recoveryProb: number;
  readonly forceThreshold: number;
}

/**
 * Phase-2 verdict: `rebalance_force_ok` when the force path is eligible
 * (`forceThreshold > 0 AND recoveryProb <= forceThreshold`), else
 * `rebalance_benefit_ok` against the effective minimum floor. Every kernel
 * failure or out-of-grid input fails SAFE to `none`.
 */
export async function rebalanceVerdictKernel(
  input: RebalanceVerdictKernelInput,
  deps: RebalanceForceKernelDeps = {},
): Promise<RebalanceVerdict> {
  const adjustedCents = usdToCents(input.adjustedNetBenefitUsd);
  const minCents = usdToCents(input.effectiveMinNetBenefitUsd);
  if (adjustedCents === null || minCents === null) {
    logger.warn(`[${FAMILY}] rebalance verdict input out of the integer grid — fail safe`);
    return "none";
  }
  const forceEligible =
    Number.isFinite(input.forceThreshold) &&
    input.forceThreshold > 0 &&
    input.recoveryProb <= input.forceThreshold;
  if (forceEligible) {
    const force = await dispatch(
      {
        adjusted_benefit: [],
        benefit_ok: [],
        force_ok: [
          {
            name: ROW_NAME,
            net_benefit_cents: adjustedCents,
            recovery_prob: input.recoveryProb,
            force_threshold: input.forceThreshold,
            force_eligible: true,
            expected_force: false,
          },
        ],
      },
      forceSchema,
      deps,
    );
    return force === true ? "force" : "none";
  }
  const ok = await dispatch(
    {
      adjusted_benefit: [],
      benefit_ok: [
        {
          name: ROW_NAME,
          net_cents: adjustedCents,
          factor_bps: 0,
          crystallized_cents: 0,
          min_benefit_cents: minCents,
          expected_ok: false,
        },
      ],
      force_ok: [],
    },
    benefitSchema,
    deps,
  );
  return ok === true ? "benefit" : "none";
}
