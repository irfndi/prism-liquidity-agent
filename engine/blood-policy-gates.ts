/**
 * Blood-primary dispatch for the `policy-guards` cooldown-floor and reshape-due
 * subkernels. Kept separate from `blood-policy-kernels.ts` so the exit pipeline
 * does not pull the companion-guard/config graph into the DB module cycle.
 */
import { z } from "zod";
import { activeBandDepthCapUsd } from "./entry-sizing-replay.js";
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
  readonly depthCap?: JsonValue;
  readonly redistributionDue?: JsonValue;
  readonly entryRange?: JsonValue;
}): JsonValue {
  return {
    cooldown_floor: overrides.cooldownFloor ?? [],
    depth_cap: overrides.depthCap ?? [],
    lane_cap: [],
    supervised_hold: [],
    rebalance_direction: [],
    redistribution_due: overrides.redistributionDue ?? [],
    entry_range: overrides.entryRange ?? [],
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

const depthCapRowSchema = z
  .array(z.object({ family: z.literal("depth_cap"), name: z.string(), cents: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]?.cents ?? 0);

/** Raw-cents sentinel that makes `active_depth_cap_cents` return the share cap
 *  itself (`min(raw, share) == share` for any realistic depth/cap). */
const DEPTH_CAP_RAW_SENTINEL_CENTS = 9_000_000_000_000_000;

/**
 * Active-band depth share cap (`active_depth_cap_cents`) on the integer cent /
 * bps grid, Blood primary. The host projects the measured band depth to whole
 * cents and the configured fraction to integer bps; an unavailable kernel
 * fails safe to no cap (`null`) — the wallet/TVL/allocation caps still bound
 * the ticket.
 */
// oxlint-disable-next-line complexity -- kernel projection + validation guards.
export async function activeDepthCapUsdKernel(
  activeBandDepthUsd: number,
  fraction: number,
  deps: PolicyGateKernelDeps = {},
): Promise<number | null> {
  if (
    !Number.isFinite(activeBandDepthUsd) ||
    activeBandDepthUsd <= 0 ||
    !Number.isFinite(fraction) ||
    fraction <= 0
  ) {
    return null;
  }
  const bpsRaw = fraction * 10_000;
  const bps = Math.round(bpsRaw);
  const depthCents = Math.round(activeBandDepthUsd * 100);
  if (
    !Number.isSafeInteger(bps) ||
    bps <= 0 ||
    Math.abs(bpsRaw - bps) > 1e-6 ||
    !Number.isSafeInteger(depthCents)
  ) {
    return activeBandDepthCapUsd(activeBandDepthUsd, fraction);
  }
  if (depthCents <= 0) return 0;
  const outcome = await runBloodKernelPrimary<number>({
    family: KERNEL_FAMILY,
    args: policyGuardArgs({
      depthCap: [
        {
          name: "policy-depth-cap",
          raw_cents: DEPTH_CAP_RAW_SENTINEL_CENTS,
          depth_cents: depthCents,
          cap_bps: bps,
          expected_cents: 0,
        },
      ],
    }),
    schema: depthCapRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood active_depth_cap_cents unavailable (${outcome.code}: ${outcome.message}) — fail-open: no active-depth cap`,
    );
    return null;
  }
  if (!Number.isSafeInteger(outcome.value) || outcome.value < 0) return null;
  if (outcome.value === 0) return 0;
  const capUsd = outcome.value / 100;
  const exactCap = activeBandDepthUsd * fraction;
  const clamped = Math.min(capUsd, exactCap);
  return Number.isFinite(clamped) && clamped >= 0 ? clamped : null;
}

const entryRangeRowSchema = z
  .array(z.object({ family: z.literal("entry_range"), name: z.string(), ok: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.ok ?? false);

/**
 * Entry range/deposit side-orientation compatibility (`entry_range_compatible`,
 * mode 1 = forced single-sided Y, 2 = forced single-sided X, 3 = balance-driven
 * Y, 4 = single-sided X, other = two-sided), Blood primary. Non-integer bin ids
 * and an unavailable kernel fail CLOSED (incompatible) — this guard prevents
 * broadcasting a zero-fill deposit.
 */
export async function entryRangeCompatibleKernel(
  args: {
    readonly mode: number;
    readonly activeBinId: number;
    readonly lowerBinId: number;
    readonly upperBinId: number;
  },
  deps: PolicyGateKernelDeps = {},
): Promise<boolean> {
  const { mode, activeBinId, lowerBinId, upperBinId } = args;
  if (
    !Number.isSafeInteger(mode) ||
    !Number.isSafeInteger(activeBinId) ||
    !Number.isSafeInteger(lowerBinId) ||
    !Number.isSafeInteger(upperBinId)
  ) {
    return false;
  }
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY,
    args: policyGuardArgs({
      entryRange: [
        {
          name: "policy-entry-range",
          mode,
          active_bin: activeBinId,
          lower_bin: lowerBinId,
          upper_bin: upperBinId,
          expected_ok: false,
        },
      ],
    }),
    schema: entryRangeRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood entry_range_compatible unavailable (${outcome.code}: ${outcome.message}) — fail-closed: incompatible`,
    );
    return false;
  }
  return outcome.value;
}
