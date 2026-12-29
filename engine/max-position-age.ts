import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");

/**
 * Hard age backstop (field-research-driven): EXIT once a position has been
 * open longer than maxAgeMs, regardless of measured-fee status. Every other
 * economic exit (fee/IL, yield-regression) skips when the pool's fee data is
 * unmeasured (secondary-modeled/heuristic statsSource) — this is the only gate that
 * still fires then, so a position with no measured signal can't drift
 * indefinitely. Launch-mode positions are exempt: their own timebox
 * lifecycle already bounds their age far tighter than this backstop.
 */

interface MaxPositionAgeInput {
  readonly positionMode: string | null;
  readonly ageMs: number;
  /** ms. ≤0 disables. */
  readonly maxAgeMs: number;
}

interface SmallPredicateDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const FAMILY = "small-predicates";

const maxAgeRowSchema = z
  .array(z.object({ family: z.literal("max_age"), name: z.string(), breached: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.breached ?? false);

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function boundedMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) ? floored : 0;
}

function usdToMicroUsd(value: number): number | null {
  if (!Number.isFinite(value)) return 0;
  const micro = Math.round(value * 1_000_000);
  return Number.isSafeInteger(micro) ? micro : null;
}

/**
 * True when the position has aged past the backstop and isn't launch-mode,
 * Blood primary (`small-predicates` `max_age`). Worker-unavailable failure
 * policy: fail SAFE (no exit) — an outage never fabricates an age exit.
 * Non-finite/negative timestamps project to 0; non-positive max age disables.
 */
export async function isMaxPositionAgeBreached(
  input: MaxPositionAgeInput,
  deps: SmallPredicateDeps = {},
): Promise<boolean> {
  const maxAgeMs = boundedMs(input.maxAgeMs);
  const ageMs = boundedMs(input.ageMs);
  if (input.positionMode === "launch" || maxAgeMs === 0) return false;
  if (!safeNonNegInt(maxAgeMs) || !safeNonNegInt(ageMs)) return false;
  const outcome = await runBloodKernelPrimary<boolean>({
    family: FAMILY,
    args: {
      max_age: [
        {
          name: "max-age",
          is_launch: input.positionMode === "launch",
          age_ms: ageMs,
          max_age_ms: maxAgeMs,
          expected_breached: false,
        },
      ],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: maxAgeRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood max_position_age_breached unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no age exit`,
    );
    return false;
  }
  return outcome.value;
}

/** Bracket-tagged EXIT reasoning for ledger slicing. */
export function maxPositionAgeReasoning(input: MaxPositionAgeInput): string {
  const ageHours = input.ageMs / 3_600_000;
  const maxAgeHours = input.maxAgeMs / 3_600_000;
  return `[max-position-age] age ${ageHours.toFixed(1)}h >= ${maxAgeHours.toFixed(1)}h backstop — closing regardless of measured-fee status`;
}

/**
 * Fee-starvation exit (field evidence 2026-09: launch survivors sat 228h with
 * ~$0.06-0.17 fees on $50 deposits — mark held at entry, zero yield, slot
 * occupied. Dust-exit can't see them (mark >> $5); the launch timebox didn't
 * fire because the pools left the scan set. Fires when a position is BOTH old
 * AND fee-starved: age past starveAgeMs with cumulative fees (swap + rewards)
 * below starveFeesUsd. Ledger-verified safe: zero closes exceed 53h, so a
 * 72h+ starvation age has zero backtest churn — it fires only on survivors
 * and future stuck capital, never on live earners (which accrue fees well
 * before the age, or close through a normal lane first).
 */

interface FeeStarvationInput {
  readonly ageMs: number;
  readonly cumulativeFeesUsd: number;
  readonly cumulativeRewardsUsd: number;
  /** ms. ≤0 disables. */
  readonly starveAgeMs: number;
  /** USD floor below which fees count as starvation. */
  readonly starveFeesUsd: number;
}

const feeStarvedRowSchema = z
  .array(z.object({ family: z.literal("fee_starved"), name: z.string(), starved: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.starved ?? false);

/**
 * True when the position is old AND has earned essentially nothing, Blood
 * primary (`small-predicates` `fee_starved`). Worker-unavailable failure
 * policy: fail SAFE (no exit). The USD -> micro-USD projection is the float
 * edge that stays TypeScript; non-finite amounts project to 0.
 */
export async function isFeeStarved(
  input: FeeStarvationInput,
  deps: SmallPredicateDeps = {},
): Promise<boolean> {
  const starveAgeMs = boundedMs(input.starveAgeMs);
  if (starveAgeMs === 0) return false;
  const feesMicro = usdToMicroUsd(input.cumulativeFeesUsd);
  const rewardsMicro = usdToMicroUsd(input.cumulativeRewardsUsd);
  const starveFeesMicro = usdToMicroUsd(input.starveFeesUsd);
  if (feesMicro === null || rewardsMicro === null || starveFeesMicro === null) return false;
  const ageMs = boundedMs(input.ageMs);
  if (!safeNonNegInt(ageMs)) return false;
  const outcome = await runBloodKernelPrimary<boolean>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [
        {
          name: "fee-starved",
          age_ms: ageMs,
          fees_micro: Math.max(0, feesMicro),
          rewards_micro: Math.max(0, rewardsMicro),
          starve_age_ms: starveAgeMs,
          starve_fees_micro: Math.max(0, starveFeesMicro),
          expected_starved: false,
        },
      ],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: feeStarvedRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood fee_starved unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no starvation exit`,
    );
    return false;
  }
  return outcome.value;
}

/** Bracket-tagged EXIT reasoning for ledger slicing. */
export function feeStarvationReasoning(input: FeeStarvationInput): string {
  const ageHours = input.ageMs / 3_600_000;
  const earned = input.cumulativeFeesUsd + input.cumulativeRewardsUsd;
  return `[fee-starvation] age ${ageHours.toFixed(1)}h with $${earned.toFixed(2)} fees — dead capital, reclaiming slot`;
}
