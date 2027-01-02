/**
 * Shadow-parity Blood client for the `ata-reclaim` dust-burn eligibility kernel
 * (`native/blood/ata_reclaim_kernels.blood`).
 *
 * `evaluateAtaDustBurnVerdict` (`engine/ata-dust-burn.ts`) stays the production
 * decision maker: this wrapper dispatches the SAME integer verdict through
 * `runBloodKernelWithFallback`, which is opt-in behind `PRISM_BLOOD_KERNEL_WORKER`
 * / `PRISM_BLOOD_KERNEL_SHADOW`. With neither flag set, or when the worker is
 * absent, times out or returns a malformed row, the TypeScript verdict is
 * returned unchanged. The Blood lane can only ever AGREE in shadow mode; the
 * returned verdict is always the TypeScript one unless the worker is primary.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  ATA_DUST_BURN_VERDICT_CODES,
  evaluateAtaDustBurnVerdict,
  type AtaDustBurnKernelInput,
  type AtaDustBurnVerdict,
} from "./ata-dust-burn.js";
import type { JsonValue } from "./types.js";

const FAMILY = "ata-reclaim";
const ROW_NAME = "ata-reclaim";

export interface AtaDustBurnKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

const decisionSchema = z
  .array(
    z.object({
      name: z.string(),
      allowed: z.boolean(),
      code: z.number().int(),
    }),
  )
  .length(1)
  .transform((rows): AtaDustBurnVerdict => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood ata-reclaim response has no matching row");
    }
    return {
      allowed: row.allowed,
      code: row.code,
      reason: row.allowed ? null : (ATA_DUST_BURN_VERDICT_CODES[row.code] ?? null),
    };
  });

/** Project bigint thresholds onto exact JSON numbers (both are clamped small). */
function kernelArgs(input: AtaDustBurnKernelInput): JsonValue {
  return {
    cases: [
      {
        name: ROW_NAME,
        enabled: input.enabled,
        valuation_known: input.valuationKnown,
        dust_lamports: Number(input.dustLamports),
        max_dust_lamports: Number(input.maxDustLamports),
        dust_usd_micros: Number(input.dustUsdMicros),
        max_dust_usd_micros: Number(input.maxDustUsdMicros),
        is_major: input.isMajor,
        is_frozen: input.isFrozen,
        token2022_safe: input.token2022Safe,
        in_open_position: input.inOpenPosition,
        in_active_settlement: input.inActiveSettlement,
        in_pending_fee_conversion: input.inPendingFeeConversion,
        is_bot_managed: input.isBotManaged,
      },
    ],
  };
}

/**
 * Evaluate the dust-burn verdict through the shared shadow/fallback dispatch.
 * The returned verdict comes from the `ata-reclaim` kernel when it is enabled
 * and healthy, and from `evaluateAtaDustBurnVerdict` otherwise.
 */
export async function evaluateAtaDustBurnKernel(
  input: AtaDustBurnKernelInput,
  deps: AtaDustBurnKernelDeps = {},
): Promise<AtaDustBurnVerdict> {
  const decision = evaluateAtaDustBurnVerdict(input);
  return runBloodKernelWithFallback<AtaDustBurnVerdict>({
    family: FAMILY,
    args: kernelArgs(input),
    schema: decisionSchema,
    fallback: () => decision,
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
    warn: deps.warn,
  });
}
