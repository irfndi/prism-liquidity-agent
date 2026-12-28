/**
 * Blood-backed wiring for the `[ta-gate]` ENTER damper in the cycle path.
 *
 * The decision is the pure boolean `ta_enter_blocked` kernel of the
 * `exit-ta-guards` family, evaluated as the PRIMARY computation through the
 * persistent Blood worker. The duplicated TypeScript predicate was retired in
 * Phase 4 batch 1; the committed fixture
 * `native/blood/fixtures/exit-ta-guard-cases.json` plus
 * `scripts/blood/parity-exit-ta-guards.ts` are the frozen oracle.
 *
 * Failure policy (worker-absent, crash, timeout, malformed response, kernel
 * error): FAIL OPEN — the damper allows the ENTER and logs a warning naming
 * the family, error code and repair path. The `[ta-gate]` is a soft
 * normal-lane damper layered over the hard capital-protection gates and it
 * already fails open on cold/junk TA history; an unavailable kernel must not
 * turn a TA outage into a global normal-lane entry freeze. Failures still
 * increment the per-family soak `fallbacks` counter so the outage is visible.
 * With the gate disabled (`TA_GATE_ENABLED=false`, `enabled=false` here) the
 * guard answers false without dispatching to Blood.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "../blood-kernels-worker.js";
import { createLogger } from "../logger.js";
import type { TaSignal } from "../ta-signals.js";
import type { JsonValue } from "../types.js";

const logger = createLogger("BloodTaEnterGuard");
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

function kernelArgs(signal: TaSignal | null): JsonValue {
  return {
    ...EMPTY_SECTIONS,
    ta_enter_blocked: [
      {
        name: ROW_NAME,
        enabled: true,
        known: signal !== null,
        extended_top: signal?.extendedTop ?? false,
        broken_support: signal?.brokenSupport ?? false,
        expected_blocks: false,
      },
    ],
  };
}

export interface TaEnterGuardKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opaque pool label for the failure warning. */
  readonly pool?: string | undefined;
}

/**
 * Evaluate the `[ta-gate]` ENTER damper through the Blood `ta_enter_blocked`
 * kernel. Returns false when the gate is disabled; on any kernel failure
 * (missing binary, crash, timeout, malformed response, kernel error) fails
 * OPEN and returns false so the ENTER proceeds through the remaining gates.
 */
export async function evaluateTaEnterBlocked(
  enabled: boolean,
  signal: TaSignal | null,
  deps: TaEnterGuardKernelDeps = {},
): Promise<boolean> {
  if (!enabled) return false;
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY,
    args: kernelArgs(signal),
    schema: resultSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (outcome.ok) return outcome.value;
  const pool = deps.pool ?? "unknown";
  logger.warn(
    `[ta-gate] Blood ta_enter_blocked unavailable (${outcome.code}: ${outcome.message}) for ${pool} — fail-open: allowing normal-lane ENTER`,
  );
  return false;
}
