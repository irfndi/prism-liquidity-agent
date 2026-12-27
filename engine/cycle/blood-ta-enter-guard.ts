/**
 * Blood-backed wiring for the `[ta-gate]` ENTER damper in the cycle path.
 *
 * The decision is the pure boolean `ta_enter_blocked` kernel already covered
 * by the `exit-ta-guards` parity family. With `PRISM_BLOOD_KERNEL_WORKER`
 * unset the in-process TypeScript predicate runs unchanged; when the flag is
 * enabled the persistent worker answers the same question and any worker
 * error or timeout falls back to the TypeScript predicate. The TypeScript
 * predicate stays in place as the fallback and the parity oracle.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "../blood-kernels-worker.js";
import { isTaEnterBlocked, type TaSignal } from "../ta-signals.js";
import type { JsonValue } from "../types.js";

const KERNEL_FAMILY = "exit-ta-guards";
const ROW_NAME = "cycle-ta-enter";

const resultSchema = z
  .array(
    z.object({
      family: z.literal("ta_enter_blocked"),
      name: z.literal(ROW_NAME),
      blocks: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined) throw new Error("Blood ta_enter_blocked response has no row");
    return row.blocks;
  });

const EMPTY_SECTIONS = {
  exit_order: [],
  capital_exit: [],
  loss_magnitude: [],
  dust_exit: [],
  ta_exhausted: [],
  ta_income: [],
  ta_outgo: [],
  ta_pnl: [],
  ta_known: [],
  ta_label: [],
  ta_nonnegative: [],
  ta_pnl_gate: [],
  ta_hold_ok: [],
  ta_rsi_trips: [],
  ta_vote: [],
  ta_maturity_rt: [],
  ta_maturity_dynamic: [],
  ta_maturity_ge: [],
  ta_maturity_h: [],
  ta_signed_loss: [],
  ta_pnl_gate_min: [],
} as const;

function kernelArgs(enabled: boolean, signal: TaSignal | null, expected: boolean): JsonValue {
  return {
    ...EMPTY_SECTIONS,
    ta_enter_blocked: [
      {
        name: ROW_NAME,
        enabled,
        known: signal !== null,
        extended_top: signal?.extendedTop ?? false,
        broken_support: signal?.brokenSupport ?? false,
        expected_blocks: expected,
      },
    ],
  };
}

export interface TaEnterGuardKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opaque pool label for rate-limited shadow mismatch warnings. */
  readonly pool?: string | undefined;
}

/**
 * Evaluate the `[ta-gate]` ENTER damper. With the flag off this is the exact
 * TypeScript predicate; with the flag on it dispatches the same flags to the
 * persistent Blood worker and falls back to the TypeScript predicate on any
 * failure.
 */
export async function evaluateTaEnterBlocked(
  enabled: boolean,
  signal: TaSignal | null,
  deps: TaEnterGuardKernelDeps = {},
): Promise<boolean> {
  const fallback = isTaEnterBlocked(enabled, signal);
  return runBloodKernelWithFallback<boolean>({
    family: KERNEL_FAMILY,
    args: kernelArgs(enabled, signal, fallback),
    schema: resultSchema,
    fallback: () => fallback,
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
  });
}
