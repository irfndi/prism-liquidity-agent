/**
 * Blood dispatch for the `risk-budget-kelly` integer kernel
 * (`native/blood/risk_budget_kelly_kernels.blood`, Lean `risk_budget_kelly`).
 *
 * Two entry points:
 *
 * - `applyRiskBudgetKellyPrimary` — the Blood-primary computation used by
 *   `bun run blood:probe` and available to async callers. The TypeScript
 *   integer oracle (`engine/lp-sizing-integer.ts`) is the worker-absent
 *   fallback and the parity reference. A Blood answer that violates the
 *   shrink-only / hard-ceiling invariants is treated as malformed and falls
 *   back to the oracle.
 * - `shadowRiskBudgetKellyCaps` — the opt-in shadow comparison wired beside
 *   the synchronous entry-sizing path. It ALWAYS returns the TypeScript
 *   oracle value, so `PRISM_BLOOD_KERNEL_SHADOW=1` can soak the kernel without
 *   changing a single sizing byte. The shipped sizing path is untouched when
 *   both opt-in ceilings are off (no projection, no dispatch).
 *
 * No configuration knobs are introduced here: the ceilings come from the
 * existing `RISK_BUDGET_MAX_TRADE_RISK_PCT` / `KELLY_SIZING_ENABLED` inputs and
 * the kernel is pure integer arithmetic over micro-USD / bps operands.
 */
import { z } from "zod";
import {
  runBloodKernelPrimary,
  runBloodKernelWithFallback,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import {
  computeRiskBudgetKellyInteger,
  projectLpSizingIntegerInput,
  type LpSizingCapsFloat,
  type LpSizingIntegerInput,
  type LpSizingIntegerResult,
} from "./lp-sizing-integer.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "risk-budget-kelly";
const logger = createLogger("blood-lp-sizing-kernels");

export interface LpSizingKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

/** Typed kernel result; micro-USD fields are exact integers. */
export interface RiskBudgetKellyKernelResult {
  readonly riskBudgetSizeMicroUsd: number;
  readonly kellyMultiplierBps: number;
  readonly finalSizeMicroUsd: number;
}

const outputRowSchema = z
  .array(
    z.object({
      name: z.string(),
      risk_budget_size_micro_usd: z.number().int().nonnegative(),
      kelly_multiplier_bps: z.number().int().nonnegative(),
      final_size_micro_usd: z.number().int().nonnegative(),
    }),
  )
  .length(1);

type OutputRow = z.infer<typeof outputRowSchema>[number];

function kernelCase(input: LpSizingIntegerInput): JsonValue {
  return {
    name: "lp-sizing",
    equity_micro: Number(input.equityMicro),
    static_ceiling_micro: Number(input.staticCeilingMicro),
    risk_budget_bps: Number(input.riskBudgetBps),
    stop_loss_bps: Number(input.stopLossBps),
    round_trip_cost_bps: Number(input.roundTripCostBps),
    fixed_overhead_micro: Number(input.fixedOverheadMicro),
    win_rate_bps: Number(input.winRateBps),
    avg_win_bps: Number(input.avgWinBps),
    avg_loss_bps: Number(input.avgLossBps),
    kelly_fraction_bps: Number(input.kellyFractionBps),
    sample_count: Number(input.sampleCount),
    min_samples: Number(input.minSamples),
    min_scale_bps: Number(input.minScaleBps),
    max_scale_bps: Number(input.maxScaleBps),
    // Fixture-only expectations; the live kernel ignores them.
    expected_risk_budget_size_micro_usd: 0,
    expected_kelly_multiplier_bps: 0,
    expected_final_size_micro_usd: 0,
  };
}

function kernelArgs(input: LpSizingIntegerInput): JsonValue {
  return { cases: [kernelCase(input)] };
}

function safeBig(value: number): bigint | null {
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

function resultFromRow(row: OutputRow): LpSizingIntegerResult | null {
  const risk = safeBig(row.risk_budget_size_micro_usd);
  const multiplier = safeBig(row.kelly_multiplier_bps);
  const final = safeBig(row.final_size_micro_usd);
  if (risk === null || multiplier === null || final === null) return null;
  return {
    riskBudgetSizeMicroUsd: risk,
    kellyMultiplierBps: multiplier,
    finalSizeMicroUsd: final,
  };
}

/**
 * The kernel's safety contract, checked on every Blood answer. A result that
 * can only shrink, never exceeds the static ceiling, never exceeds its own
 * risk budget, and never exceeds 10000 bps is the ONLY acceptable answer; a
 * violation is a malformed result and falls back to the oracle.
 */
function satisfiesKernelContract(
  result: LpSizingIntegerResult,
  input: LpSizingIntegerInput,
): boolean {
  return (
    result.kellyMultiplierBps <= 10_000n &&
    result.finalSizeMicroUsd <= input.staticCeilingMicro &&
    result.finalSizeMicroUsd <= result.riskBudgetSizeMicroUsd
  );
}

function typedResult(result: LpSizingIntegerResult): RiskBudgetKellyKernelResult {
  return {
    riskBudgetSizeMicroUsd: Number(result.riskBudgetSizeMicroUsd),
    kellyMultiplierBps: Number(result.kellyMultiplierBps),
    finalSizeMicroUsd: Number(result.finalSizeMicroUsd),
  };
}

function oracleRow(result: LpSizingIntegerResult): OutputRow {
  return {
    name: "lp-sizing",
    risk_budget_size_micro_usd: Number(result.riskBudgetSizeMicroUsd),
    kelly_multiplier_bps: Number(result.kellyMultiplierBps),
    final_size_micro_usd: Number(result.finalSizeMicroUsd),
  };
}

/**
 * The safety contract as a response schema: a schema-valid row whose values
 * break the shrink-only / hard-ceiling bounds is a parse failure. That makes
 * `runBloodKernelPrimary` record the rejection in the shared fallback counters
 * (instead of silently returning the oracle while the soak still reports
 * agreement).
 */
function contractOutputSchema(input: LpSizingIntegerInput) {
  return outputRowSchema.transform((rows, ctx) => {
    const row = rows[0];
    const result = row === undefined ? null : resultFromRow(row);
    if (result === null || !satisfiesKernelContract(result, input)) {
      ctx.addIssue({
        code: "custom",
        message: "risk-budget-kelly response violates the shrink-only contract",
      });
      return z.NEVER;
    }
    return typedResult(result);
  });
}

/**
 * Blood-primary integer caps. Returns null when both opt-in ceilings are off
 * (nothing to cap, the caller keeps its byte-identical size) or when an input
 * is off the integer grid (the synchronous float path stays of record). The
 * TypeScript integer oracle is returned on worker absence, worker error, a
 * malformed response, or a contract-violating answer — never a fabricated cap.
 */
export async function applyRiskBudgetKellyPrimary(
  args: LpSizingCapsFloat,
  deps: LpSizingKernelDeps = {},
): Promise<RiskBudgetKellyKernelResult | null> {
  const input = projectLpSizingIntegerInput(args);
  if (input === null) return null;
  const outcome = await runBloodKernelPrimary({
    family: FAMILY,
    args: kernelArgs(input),
    schema: contractOutputSchema(input),
    worker: deps.worker,
    env: deps.env,
  });
  if (outcome.ok) return outcome.value;
  logger.debug(
    `[${FAMILY}] Blood LP sizing kernel unavailable (${outcome.code}: ${outcome.message}) — falling back to the TypeScript integer oracle`,
  );
  return typedResult(computeRiskBudgetKellyInteger(input));
}

/**
 * Opt-in shadow comparison beside the synchronous sizing path. Dispatches the
 * kernel when `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW` opt in
 * (the shared client no-ops otherwise) and ALWAYS returns the TypeScript
 * oracle value: a mismatch is logged/counted by the shared soak counters and
 * can never move a ticket. Null when both caps are off or an input is off the
 * integer grid.
 */
export async function shadowRiskBudgetKellyCaps(
  args: LpSizingCapsFloat,
  deps: LpSizingKernelDeps = {},
): Promise<RiskBudgetKellyKernelResult | null> {
  const input = projectLpSizingIntegerInput(args);
  if (input === null) return null;
  const oracle = computeRiskBudgetKellyInteger(input);
  await runBloodKernelWithFallback({
    family: FAMILY,
    args: kernelArgs(input),
    schema: outputRowSchema,
    fallback: () => [oracleRow(oracle)],
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
  });
  return typedResult(oracle);
}
