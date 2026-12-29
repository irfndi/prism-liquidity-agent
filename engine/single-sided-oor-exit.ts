/**
 * Opt-in OOR-above single-sided-Y profit lock
 * (`SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED`, default OFF).
 *
 * Field basis (prism-new, 2026-12-27): a single-sided Y (quote/SOL) bid that
 * went out of range ABOVE its upper bin holds 100% quote + earned fees — a
 * clean win with ZERO token-X exposure. The generic recovery-force rebalance
 * then chased the +5..6% pump upward and the position was dumped (−$5.64 on
 * LEAN-SOL, −12% on PILLY-SOL). Locking the quote side after a short grace
 * realizes the SOL win instead of re-entering the top.
 *
 * The verdict is a pure predicate: enabled + single-sided Y + strictly above
 * the upper bin + a matured OOR stint. It has EXIT authority only — it never
 * blocks EXITs, never fires OOR-below (the position still holds token X), and
 * never touches two-sided positions. `live-rebalance-evaluation.ts` also
 * withholds upward chases on this shape while the switch is on, so the profit
 * lock wins even if a phase-2 rebalance is reached before the grace matures.
 */

import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { entryDepositModeFromLegs } from "./entry-range-guard.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");

/** Absolute minimum OOR-above lock grace: a 30 s wick cannot close a real
 *  breakout prematurely. The Blood kernel floors to this value. */
const SINGLE_SIDED_OOR_ABOVE_MIN_GRACE_MS = 300_000;

interface LockConfig {
  readonly singleSidedOorAboveExitEnabled?: boolean | undefined;
  readonly oorGracePeriodMs?: number | undefined;
}

interface LockPosition {
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly upperBinId: number;
  readonly outOfRangeSince: number | null;
}

interface SingleSidedOorAboveExitInput {
  readonly enabled: boolean;
  readonly isSingleSidedY: boolean;
  readonly activeBinId: number;
  readonly upperBinId: number;
  readonly outOfRangeSinceMs: number | null | undefined;
  readonly nowMs: number;
  readonly graceMs: number;
}

function finiteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

export interface SingleSidedOorDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface SingleSidedOorVerdict {
  readonly above: boolean;
  readonly exit: boolean;
}

const FAMILY = "small-predicates";

const singleSidedRowSchema = z
  .array(
    z.object({
      family: z.literal("single_sided_oor"),
      name: z.string(),
      above: z.boolean(),
      exit: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => ({
    above: rows[0]?.above ?? false,
    exit: rows[0]?.exit ?? false,
  }));

function safeInt(value: number): boolean {
  return Number.isSafeInteger(value);
}

/** Resolve the switch's own grace: configured OOR grace floor, min 5 minutes. */
function lockGraceMs(config: LockConfig): number {
  const configured =
    finiteNumber(config.oorGracePeriodMs) && config.oorGracePeriodMs >= 0
      ? Math.floor(config.oorGracePeriodMs)
      : 0;
  return Math.max(configured, SINGLE_SIDED_OOR_ABOVE_MIN_GRACE_MS);
}

/**
 * Blood-primary profit-lock/chase verdict (`small-predicates`
 * `single_sided_oor`). Worker-unavailable failure policy: fail SAFE
 * (shape=false, exit=false) — an outage never fabricates a key (`single_sided_oor`).
 */
// oxlint-disable-next-line complexity -- projection guards + kernel dispatch for two verdict fields.
async function evaluateSingleSidedOorAbove(
  input: SingleSidedOorAboveExitInput,
  deps: SingleSidedOorDeps,
): Promise<SingleSidedOorVerdict> {
  const noVerdict: SingleSidedOorVerdict = { above: false, exit: false };
  if (input.enabled !== true) return noVerdict;
  if (!safeInt(input.activeBinId) || !safeInt(input.upperBinId)) return noVerdict;
  const oorKnown = finiteNumber(input.outOfRangeSinceMs) && safeInt(input.outOfRangeSinceMs);
  const nowKnown = finiteNumber(input.nowMs) && safeInt(input.nowMs);
  const graceKnown = finiteNumber(input.graceMs) && safeInt(input.graceMs);
  if (input.isSingleSidedY && (!oorKnown || !nowKnown || !graceKnown)) {
    // Keep the shape-only path alive for the chase guard; the exit stays inert.
    const outcome = await runBloodKernelPrimary<SingleSidedOorVerdict>({
      family: FAMILY,
      args: {
        max_age: [],
        fee_starved: [],
        single_sided_oor: [
          {
            name: "single-sided-oor",
            enabled: true,
            is_single_sided_y: true,
            oor_since_known: false,
            active_bin: input.activeBinId,
            upper_bin: input.upperBinId,
            oor_since_ms: 0,
            now_ms: 0,
            configured_grace_ms: 0,
            expected_above: false,
            expected_exit: false,
          },
        ],
        per_token_cap: [],
        session_window: [],
        consec_loss: [],
        risk_reward: [],
        severe_loss_cap: [],
        confirm_loss_cap: [],
        watchdog_cache: [],
        quote_impact: [],
      },
      schema: singleSidedRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
    return outcome.ok ? outcome.value : noVerdict;
  }
  const outcome = await runBloodKernelPrimary<SingleSidedOorVerdict>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [
        {
          name: "single-sided-oor",
          enabled: true,
          is_single_sided_y: input.isSingleSidedY,
          oor_since_known: oorKnown,
          active_bin: input.activeBinId,
          upper_bin: input.upperBinId,
          oor_since_ms:
            oorKnown && finiteNumber(input.outOfRangeSinceMs)
              ? Math.floor(input.outOfRangeSinceMs)
              : 0,
          now_ms: nowKnown && finiteNumber(input.nowMs) ? Math.max(0, Math.floor(input.nowMs)) : 0,
          configured_grace_ms:
            graceKnown && finiteNumber(input.graceMs) ? Math.max(0, Math.floor(input.graceMs)) : 0,
          expected_above: false,
          expected_exit: false,
        },
      ],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: singleSidedRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood single_sided_oor unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no shape, no exit`,
    );
    return noVerdict;
  }
  return outcome.value;
}

/**
 * Position-level convenience for the EXIT wiring: infers the single-sided-Y
 * shape from the recorded entry legs (the same classifier the loss cap uses)
 * and applies the switch's own grace. Null = no lock (disabled, two-sided,
 * OOR-below, unknown shape, or grace not yet matured).
 */
export async function singleSidedOorAboveExitReason(
  config: LockConfig,
  pos: LockPosition,
  activeBinId: number,
  nowMs: number,
  deps: SingleSidedOorDeps = {},
): Promise<string | null> {
  if (config.singleSidedOorAboveExitEnabled !== true) return null;
  const verdict = await evaluateSingleSidedOorAbove(
    {
      enabled: true,
      isSingleSidedY:
        entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd) === "single-sided-y",
      activeBinId,
      upperBinId: pos.upperBinId,
      outOfRangeSinceMs: pos.outOfRangeSince,
      nowMs,
      graceMs: lockGraceMs(config),
    },
    deps,
  );
  if (!verdict.exit || !finiteNumber(pos.outOfRangeSince) || !finiteNumber(nowMs)) return null;
  const oorMs = nowMs - pos.outOfRangeSince;
  return `[oor-above-profit-lock] single-sided SOL bid out-of-range above upper bin (active ${activeBinId} > upper ${pos.upperBinId}) for ${(oorMs / 60_000).toFixed(1)}m — locking 100% SOL + fees instead of chasing top`;
}

/**
 * Phase-2 chase guard: while the switch is on, a single-sided Y position
 * strictly above its upper bin must never be rebalanced UPWARD — the phase-1
 * profit lock owns that path. This is deliberately grace-independent: even
 * before the lock matures, chasing the top is exactly the behavior the switch
 * exists to prevent.
 */
export async function shouldWithholdSingleSidedOorAboveChase(
  config: LockConfig,
  pos: LockPosition,
  activeBinId: number,
  deps: SingleSidedOorDeps = {},
): Promise<boolean> {
  if (config.singleSidedOorAboveExitEnabled !== true) return false;
  if (entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd) !== "single-sided-y") {
    return false;
  }
  const verdict = await evaluateSingleSidedOorAbove(
    {
      enabled: true,
      isSingleSidedY: true,
      activeBinId,
      upperBinId: pos.upperBinId,
      outOfRangeSinceMs: null,
      nowMs: Number.NaN,
      graceMs: 0,
    },
    deps,
  );
  return verdict.above;
}
