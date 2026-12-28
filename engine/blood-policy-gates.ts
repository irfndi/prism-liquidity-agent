/**
 * Blood-primary dispatch for the `policy-guards` cooldown-floor and reshape-due
 * subkernels. Kept separate from `blood-policy-kernels.ts` so the exit pipeline
 * does not pull the companion-guard/config graph into the DB module cycle.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const logger = createLogger("blood-policy-gates");
const KERNEL_FAMILY = "policy-guards";

export interface PolicyGateKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function policyGuardArgs(overrides: {
  readonly cooldownFloor?: JsonValue;
  readonly redistributionDue?: JsonValue;
}): JsonValue {
  return {
    cooldown_floor: overrides.cooldownFloor ?? [],
    depth_cap: [],
    lane_cap: [],
    supervised_hold: [],
    rebalance_direction: [],
    redistribution_due: overrides.redistributionDue ?? [],
    entry_range: [],
  };
}

const cooldownFloorRowSchema = z
  .array(z.object({ family: z.literal("cooldown_floor"), name: z.string(), ms: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]?.ms ?? 0);

/**
 * Exit cooldown floored at the same-pool re-entry churn throttle
 * (`cooldown_min_reentry_floor`), Blood primary. Worker-unavailable failure
 * policy: fail-safe — return the longer of the two configured durations so an
 * outage never shortens an armed cooldown.
 */
export async function cooldownMinReentryFloorKernel(
  triggerDurationMs: number,
  minReentryCooldownMs: number,
  deps: PolicyGateKernelDeps = {},
): Promise<number> {
  const fallback = Math.max(
    Number.isFinite(triggerDurationMs) ? Math.max(0, triggerDurationMs) : 0,
    Number.isFinite(minReentryCooldownMs) ? Math.max(0, minReentryCooldownMs) : 0,
  );
  if (!safeNonNegInt(triggerDurationMs) || !safeNonNegInt(minReentryCooldownMs)) {
    logger.warn(
      `[policy-guards] cooldown_min_reentry_floor non-integer input (trigger=${String(triggerDurationMs)}, floor=${String(minReentryCooldownMs)}) — fail-safe: keeping the longer duration`,
    );
    return fallback;
  }
  const outcome = await runBloodKernelPrimary<number>({
    family: KERNEL_FAMILY,
    args: policyGuardArgs({
      cooldownFloor: [
        {
          name: "policy-cooldown-floor",
          trigger_ms: triggerDurationMs,
          min_reentry_ms: minReentryCooldownMs,
          expected_ms: 0,
        },
      ],
    }),
    schema: cooldownFloorRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood cooldown_min_reentry_floor unavailable (${outcome.code}: ${outcome.message}) — fail-safe: keeping the longer duration`,
    );
    return fallback;
  }
  return outcome.value;
}

const redistributionDueRowSchema = z
  .array(z.object({ family: z.literal("redistribution_due"), name: z.string(), due: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.due ?? false);

/**
 * Reshape-Liquidity trigger (`reshape_due`), Blood primary. Row inputs are
 * projected to the kernel's integer grid: active/anchor/lower/upper bin ids are
 * finite integers and the trigger is a safe non-negative integer. Non-integer
 * or unanchored inputs stay quiet without dispatching. Worker-unavailable
 * failure policy: fail CLOSED (no reshape), so a Blood outage never emits a
 * spurious range reshape.
 */
export async function redistributionDueKernel(
  args: {
    readonly activeBinId: number;
    readonly anchorBinId: number | null;
    readonly lowerBinId: number;
    readonly upperBinId: number;
    readonly triggerBins: number;
  },
  deps: PolicyGateKernelDeps = {},
): Promise<boolean> {
  if (
    args.anchorBinId === null ||
    !Number.isSafeInteger(args.anchorBinId) ||
    !Number.isSafeInteger(args.activeBinId) ||
    !Number.isSafeInteger(args.lowerBinId) ||
    !Number.isSafeInteger(args.upperBinId) ||
    !safeNonNegInt(args.triggerBins)
  ) {
    return false;
  }
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY,
    args: policyGuardArgs({
      redistributionDue: [
        {
          name: "policy-reshape-due",
          active_bin: args.activeBinId,
          anchor_bin: args.anchorBinId,
          lower_bin: args.lowerBinId,
          upper_bin: args.upperBinId,
          trigger_bins: args.triggerBins,
          expected_due: false,
        },
      ],
    }),
    schema: redistributionDueRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood reshape_due unavailable (${outcome.code}: ${outcome.message}) — fail-closed: no reshape`,
    );
    return false;
  }
  return outcome.value;
}
