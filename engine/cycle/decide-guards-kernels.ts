// oxlint-disable anti-slop/no-unsafe-dictionary-type -- the Blood kernel doc is assembled from per-section typed row literals; zod pins the response.
/**
 * Blood-primary dispatch for the `decide-guards` quantized decision family.
 *
 * The integer decision guards from the shared quantized gates (`engine/cycle/decide-pool.ts`)
 * and the frozen offline replay mirror (`ops/backtest/replay/decide-guards.ts`) dispatch
 * through the shared primary path (`runBloodKernelPrimary`) regardless of the opt-in
 * worker/shadow flags. The float/maturity host projections stay TypeScript.
 *
 * Failure policy per gate:
 *  - [yield-regression] EXIT (`yield_regression_exit`) — fail SAFE: no EXIT is
 *    fabricated on a kernel outage (the position stays held).
 *  - [fee-il] hold-bias suppression (`hold_bias`) — fail SAFE: an unavailable
 *    kernel suppresses the economic EXIT instead of fabricating one.
 *  - trailing breach counter (`trailing_breach_next`) — fail SAFE: the counter is
 *    left untouched and no breach is counted, so no stop is fabricated.
 *  - trailing confirm (`trailing_confirm_fires`) — fail SAFE: no trailing EXIT
 *    is confirmed on a kernel outage.
 *  - hot-window exit code (`hot_window`) — fail SAFE: no EXIT is fabricated on
 *    a kernel outage.
 *
 * TS-only subkernels (kept as parity oracles with reasons):
 *  - `loss_cap` — live loss-cap exit already dispatches Blood `exit-ta-guards`
 *    `loss_magnitude` over the float-USD projection; the micro-USD kernel
 *    pins the offline quantized replay mirror.
 *  - `il_dominance` — live uses the float HODL/PnL projection
 *    (`isIlDominant`); the quantized micro/ppm guard is replay-only.
 *  - `exit_ladder` — live exit precedence is the imperative early-return gate
 *    chain; the ordered code/confidence ladder is replay-only.
 *  - `pre_candidate_reject` — live ENTER precedence is the sequenced
 *    side-effecting gate chain in `live-entry-gates.ts`; the combined code is
 *    replay-only.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "../blood-kernels-worker.js";
import { createLogger } from "../logger.js";
import { economicExitMature, type YieldRegressionKernelDecision } from "./decide-pool.js";
import type { QuantizedPoolContext } from "./quantized-pool-context.js";
import type { JsonValue } from "../types.js";

const FAMILY = "decide-guards";
const logger = createLogger("decide-guards");

export interface DecideGuardDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

const u = z.number().int().nonnegative();

const decideGuardRowSchema = z.array(
  z.discriminatedUnion("family", [
    z.object({ family: z.literal("hold_bias"), name: z.string(), suppressed: z.boolean() }),
    z.object({
      family: z.literal("yield_regression"),
      name: z.string(),
      fires: z.boolean(),
      suppressed: z.boolean(),
    }),
    z.object({ family: z.literal("trailing_breach_next"), name: z.string(), next: u }),
    z.object({ family: z.literal("trailing_confirm_fires"), name: z.string(), fires: z.boolean() }),
    z.object({ family: z.literal("hot_window"), name: z.string(), code: u }),
    z.object({ family: z.literal("loss_cap"), name: z.string(), breached: z.boolean() }),
    z.object({ family: z.literal("il_dominance"), name: z.string(), fires: z.boolean() }),
    z.object({
      family: z.literal("exit_ladder"),
      name: z.string(),
      code: u,
      confidence_ppm: u,
    }),
    z.object({ family: z.literal("pre_candidate_reject"), name: z.string(), code: u }),
  ]),
);

type DecideGuardRow = z.infer<typeof decideGuardRowSchema>[number];

interface DecideGuardDoc {
  readonly [key: string]: JsonValue;
  hold_bias: JsonValue;
  yield_regression: JsonValue;
  trailing_breach_next: JsonValue;
  trailing_confirm_fires: JsonValue;
  hot_window: JsonValue;
  loss_cap: JsonValue;
  il_dominance: JsonValue;
  exit_ladder: JsonValue;
  pre_candidate_reject: JsonValue;
}

function emptyDecideGuardDoc(): DecideGuardDoc {
  return {
    hold_bias: [],
    yield_regression: [],
    trailing_breach_next: [],
    trailing_confirm_fires: [],
    hot_window: [],
    loss_cap: [],
    il_dominance: [],
    exit_ladder: [],
    pre_candidate_reject: [],
  };
}

function safeMicro(value: bigint | null): number | null {
  if (value === null) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

function safeIntOrZero(value: number | null): number {
  return value !== null && Number.isSafeInteger(value) ? value : 0;
}

function yieldRegressionRow(context: QuantizedPoolContext): JsonValue | null {
  const position = context.position;
  if (position === null) return null;
  const currentMicro = safeMicro(position.currentValueMicro);
  const depositedMicro = safeMicro(position.depositedMicro);
  const holdBiasKnown = currentMicro !== null && depositedMicro !== null;
  return {
    name: "yield-regression",
    mature: economicExitMature(context, position),
    is_launch: position.positionMode === "launch",
    datapi: context.pool.statsSource === "datapi",
    current_apr_bps: safeIntOrZero(context.pool.feeAprPctBps),
    entry_apr_bps: safeIntOrZero(position.entryAprPctBps),
    regression_ppm: safeIntOrZero(context.policy.yieldRegressionPpm),
    hold_bias_enabled: context.policy.holdBiasEnabled,
    out_of_range: position.outOfRange,
    hold_bias_known: holdBiasKnown,
    current_micro: currentMicro ?? 0,
    deposited_micro: depositedMicro ?? 0,
    expected_fires: false,
    expected_suppressed: false,
  };
}

const YIELD_REGRESSION_NO_FIRE: YieldRegressionKernelDecision = {
  fires: false,
  suppressedByHoldBias: false,
};

/** Blood-primary [yield-regression] decision over the quantized context. */
export async function evaluateYieldRegressionDecisionKernel(
  context: QuantizedPoolContext,
  deps: DecideGuardDeps = {},
): Promise<YieldRegressionKernelDecision> {
  const row = yieldRegressionRow(context);
  if (row === null) return YIELD_REGRESSION_NO_FIRE;
  const args = emptyDecideGuardDoc();
  args.yield_regression = [row];
  let outcome;
  try {
    outcome = await runBloodKernelPrimary<DecideGuardRow[]>({
      family: FAMILY,
      args,
      schema: decideGuardRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
  } catch (error) {
    logger.warn(
      `[decide-guards] yield_regression dispatch failed (${error instanceof Error ? error.message : String(error)}) — fail-safe: no EXIT`,
    );
    return YIELD_REGRESSION_NO_FIRE;
  }
  if (!outcome.ok) {
    logger.warn(
      `[decide-guards] Blood yield_regression unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no EXIT`,
    );
    return YIELD_REGRESSION_NO_FIRE;
  }
  const found = outcome.value.find(
    (entry): entry is Extract<DecideGuardRow, { family: "yield_regression" }> =>
      entry.family === "yield_regression" && entry.name === "yield-regression",
  );
  if (found === undefined) return YIELD_REGRESSION_NO_FIRE;
  return { fires: found.fires, suppressedByHoldBias: found.suppressed };
}

export interface TrailingBreachCountInput {
  readonly isLaunch: boolean;
  readonly breached: boolean;
  readonly previous: number;
}

/** Blood-primary trailing breach counter transition; null when unavailable. */
export async function nextTrailingBreachCountKernel(
  input: TrailingBreachCountInput,
  deps: DecideGuardDeps = {},
): Promise<number | null> {
  if (!Number.isSafeInteger(input.previous) || input.previous < 0) return null;
  const args = emptyDecideGuardDoc();
  args.trailing_breach_next = [
    {
      name: "trailing-breach",
      is_launch: input.isLaunch,
      breached: input.breached,
      previous: input.previous,
      expected_next: 0,
    },
  ];
  try {
    const outcome = await runBloodKernelPrimary<DecideGuardRow[]>({
      family: FAMILY,
      args,
      schema: decideGuardRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
    if (!outcome.ok) {
      logger.warn(
        `[decide-guards] Blood trailing_breach_next unavailable (${outcome.code}: ${outcome.message}) — fail-safe: counter untouched`,
      );
      return null;
    }
    const found = outcome.value.find(
      (entry): entry is Extract<DecideGuardRow, { family: "trailing_breach_next" }> =>
        entry.family === "trailing_breach_next" && entry.name === "trailing-breach",
    );
    return found === undefined ? null : found.next;
  } catch (error) {
    logger.warn(
      `[decide-guards] trailing_breach_next dispatch failed (${error instanceof Error ? error.message : String(error)}) — fail-safe: counter untouched`,
    );
    return null;
  }
}

/**
 * Blood-primary hold-bias suppression for a quantized position. Fail SAFE:
 * an unavailable kernel or unprojectable micro operand reports suppression so
 * an economic EXIT is never fabricated on a kernel outage.
 */
export async function evaluateHoldBiasSuppressionKernel(
  context: QuantizedPoolContext,
  deps: DecideGuardDeps = {},
): Promise<boolean> {
  const position = context.position;
  if (position === null) return false;
  const currentMicro = safeMicro(position.currentValueMicro);
  const depositedMicro = safeMicro(position.depositedMicro);
  const known = currentMicro !== null && depositedMicro !== null;
  const args = emptyDecideGuardDoc();
  args.hold_bias = [
    {
      name: "hold-bias",
      enabled: context.policy.holdBiasEnabled,
      out_of_range: position.outOfRange,
      known,
      current_micro: currentMicro ?? 0,
      deposited_micro: depositedMicro ?? 0,
      expected_suppressed: false,
    },
  ];
  try {
    const outcome = await runBloodKernelPrimary<DecideGuardRow[]>({
      family: FAMILY,
      args,
      schema: decideGuardRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
    if (!outcome.ok) {
      logger.warn(
        `[decide-guards] Blood hold_bias unavailable (${outcome.code}: ${outcome.message}) — fail-safe: suppress economic EXIT`,
      );
      return true;
    }
    const found = outcome.value.find(
      (entry): entry is Extract<DecideGuardRow, { family: "hold_bias" }> =>
        entry.family === "hold_bias" && entry.name === "hold-bias",
    );
    return found === undefined ? true : found.suppressed;
  } catch (error) {
    logger.warn(
      `[decide-guards] hold_bias dispatch failed (${error instanceof Error ? error.message : String(error)}) — fail-safe: suppress economic EXIT`,
    );
    return true;
  }
}

export interface TrailingConfirmInput {
  readonly isLaunch: boolean;
  readonly breached: boolean;
  readonly breachCount: number;
  readonly requiredCycles: number;
}

/** Blood-primary trailing-stop confirm predicate; null when unavailable. */
export async function trailingConfirmFiresKernel(
  input: TrailingConfirmInput,
  deps: DecideGuardDeps = {},
): Promise<boolean | null> {
  if (
    !Number.isSafeInteger(input.breachCount) ||
    input.breachCount < 0 ||
    !Number.isSafeInteger(input.requiredCycles) ||
    input.requiredCycles < 0
  ) {
    return null;
  }
  const args = emptyDecideGuardDoc();
  args.trailing_confirm_fires = [
    {
      name: "trailing-confirm",
      is_launch: input.isLaunch,
      breached: input.breached,
      breach_count: input.breachCount,
      required_cycles: input.requiredCycles,
      expected_fires: false,
    },
  ];
  try {
    const outcome = await runBloodKernelPrimary<DecideGuardRow[]>({
      family: FAMILY,
      args,
      schema: decideGuardRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
    if (!outcome.ok) {
      logger.warn(
        `[decide-guards] Blood trailing_confirm_fires unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no trailing EXIT`,
      );
      return null;
    }
    const found = outcome.value.find(
      (entry): entry is Extract<DecideGuardRow, { family: "trailing_confirm_fires" }> =>
        entry.family === "trailing_confirm_fires" && entry.name === "trailing-confirm",
    );
    return found === undefined ? null : found.fires;
  } catch (error) {
    logger.warn(
      `[decide-guards] trailing_confirm_fires dispatch failed (${error instanceof Error ? error.message : String(error)}) — fail-safe: no trailing EXIT`,
    );
    return null;
  }
}

export interface HotWindowExitCodeInput {
  readonly modeHot: boolean;
  readonly halted: boolean;
  readonly outOfRange: boolean;
  readonly ageKnown: boolean;
  readonly ageMs: number;
  readonly holdMaxKnown: boolean;
  readonly holdMaxMs: number;
}

function safeNonNegativeInteger(value: number, known: boolean): number | null {
  return known && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Blood-primary hot-window exit code (0 none / 1 halt / 2 oor / 3 timebox). */
export async function hotWindowExitCodeKernel(
  input: HotWindowExitCodeInput,
  deps: DecideGuardDeps = {},
): Promise<number | null> {
  const ageMs = safeNonNegativeInteger(input.ageMs, input.ageKnown);
  const holdMaxMs = safeNonNegativeInteger(input.holdMaxMs, input.holdMaxKnown);
  const args = emptyDecideGuardDoc();
  args.hot_window = [
    {
      name: "hot-window",
      mode_hot: input.modeHot,
      halted: input.halted,
      out_of_range: input.outOfRange,
      age_known: ageMs !== null,
      age_ms: ageMs ?? 0,
      hold_max_known: holdMaxMs !== null,
      hold_max_ms: holdMaxMs ?? 0,
      expected_code: 0,
    },
  ];
  try {
    const outcome = await runBloodKernelPrimary<DecideGuardRow[]>({
      family: FAMILY,
      args,
      schema: decideGuardRowSchema,
      worker: deps.worker,
      env: deps.env,
    });
    if (!outcome.ok) {
      logger.warn(
        `[decide-guards] Blood hot_window unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no EXIT`,
      );
      return null;
    }
    const found = outcome.value.find(
      (entry): entry is Extract<DecideGuardRow, { family: "hot_window" }> =>
        entry.family === "hot_window" && entry.name === "hot-window",
    );
    return found === undefined ? null : found.code;
  } catch (error) {
    logger.warn(
      `[decide-guards] hot_window dispatch failed (${error instanceof Error ? error.message : String(error)}) — fail-safe: no EXIT`,
    );
    return null;
  }
}
