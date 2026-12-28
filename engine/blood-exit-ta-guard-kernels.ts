/**
 * Blood-primary dispatch for the `exit-ta-guards` kernel family (exit
 * precedence, TA-exhaustion vote/accounting, loss-cap, dust and maturity).
 *
 * Every subkernel dispatches through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carries no production TypeScript twin; the frozen synchronous copies for
 * offline replay/parity live in `engine/ta-exhaustion-replay.ts`,
 * `engine/hold-policy-replay.ts` and `engine/position-loss-cap-replay.ts`.
 *
 * Quantization contract at the host edge:
 * - money: whole micro-USD (1e-6 USD) for cash-flow accounting and gates, so
 *   the kernel comparisons stay homogeneous and fractional-cent thresholds
 *   survive.
 * - RSI: whole micro-points (rsi rounds up, threshold rounds down) so the
 *   strict `threshold < rsi` comparison matches the float indicator.
 * - time: microseconds for hold comparisons, whole seconds for maturity
 *   (`ta_maturity_*` outputs the same unit as its time operands).
 * Non-finite or negative operands are out of domain and the calling gate's
 * failure policy applies.
 *
 * Failure policies (worker absent, crash/timeout, malformed response, kernel
 * error or out-of-domain operand) are per gate and documented on each wrapper:
 * - TA-exhaustion vote / projection / gate / maturity: fail SAFE (no EXIT).
 * - Dust cleanup: fail SAFE (no exit).
 * - Loss-magnitude floor: fail CLOSED (breached) — capital protection.
 * - Capital EXIT precedence: fail OPEN toward EXIT approval (capital
 *   protection must never be gated on a kernel being reachable).
 * `exit_order` remains the documented pure precedence spec (not wired into
 * `checkDeterministicExits`); see the family header in
 * `native/blood/exit_ta_guard_kernels.blood`.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import {
  taExhaustionSignals,
  taExhaustionProjectionOperands,
  type TaExhaustionNetPnlInput,
  type TaExhaustionPolicy,
  type TaExhaustionSignals,
} from "./ta-exhaustion.js";
import type { JsonValue } from "./types.js";

const FAMILY = "exit-ta-guards";
const logger = createLogger("BloodExitTaGuardKernels");

export interface ExitTaGuardKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opaque pool label for failure warnings. */
  readonly pool?: string | undefined;
}

const EMPTY_SECTIONS = {
  exit_order: [],
  capital_exit: [],
  loss_magnitude: [],
  dust_exit: [],
  ta_exhausted: [],
  ta_enter_blocked: [],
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

type SectionArgs = Readonly<Record<string, readonly JsonValue[]>>;

function argsWith(rows: SectionArgs): JsonValue {
  return { ...EMPTY_SECTIONS, ...rows };
}

async function dispatch<T>(
  args: JsonValue,
  schema: z.ZodType<T>,
  deps: ExitTaGuardKernelDeps,
): Promise<T> {
  const [value] = await runBloodKernelBatchPrimary([{ family: FAMILY, args, schema }] as const, {
    worker: deps.worker,
    env: deps.env,
  });
  return value;
}

/** Dispatch with the family's shared warning; null lets the caller fail safe. */
async function dispatchOrNull<T>(
  gate: string,
  args: JsonValue,
  schema: z.ZodType<T>,
  deps: ExitTaGuardKernelDeps,
): Promise<T | null> {
  try {
    return await dispatch(args, schema, deps);
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    const pool = deps.pool ?? "unknown";
    logger.warn(
      `[${FAMILY}] ${gate} unavailable (${code}: ${message}) for ${pool} — applying documented failure policy`,
    );
    return null;
  }
}

const USD_MICRO = 1_000_000;
const TIME_MICRO_PER_MS = 1_000;

function nonNegUnits(value: number, scale: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const units = Math.round(value * scale);
  return Number.isSafeInteger(units) ? units : null;
}

/** Money in integer micro-USD (1e-6 USD). */
function moneyMicroOf(value: number): number | null {
  return nonNegUnits(value, USD_MICRO);
}

function positiveScaleUnits(value: number, scale: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const units = Math.round(value * scale);
  return Number.isSafeInteger(units) ? units : null;
}

// ─── TA-exhaustion vote (ta_exhausted / ta_hold_ok / ta_rsi_trips) ──────────

const taVoteSchema = z
  .tuple([
    z.object({ family: z.literal("ta_exhausted"), name: z.string(), fires: z.boolean() }),
    z.object({ family: z.literal("ta_hold_ok"), name: z.string(), ok: z.boolean() }),
    z.object({ family: z.literal("ta_rsi_trips"), name: z.string(), trips: z.boolean() }),
  ])
  .transform(([exhausted, hold, rsi]) => ({
    confluent: exhausted.fires,
    holdOk: hold.ok,
    rsiTrips: rsi.trips,
  }));

export interface TaExhaustionVoteKernelResult {
  readonly signals: TaExhaustionSignals;
  readonly holdOk: boolean;
  readonly confluent: boolean;
}

function quotaNonNeg(value: number, scale: number): number | null {
  if (!Number.isFinite(value)) return null;
  const units = Math.round(value * scale);
  return Number.isSafeInteger(units) && units >= 0 ? units : null;
}

/**
 * Host-projected TA indicators + Blood confluence/hold/RSI subkernels. Returns
 * null when the gate is disabled, the indicators are unavailable or the vote
 * does not pass. Fail SAFE: kernel failure returns null (no EXIT).
 */
// oxlint-disable-next-line complexity -- integer projection + fail-safe validation guards.
export async function evaluateTaExhaustionVoteKernel(
  input: {
    readonly closes: readonly number[];
    readonly ageMs: number;
    readonly policy: TaExhaustionPolicy;
  },
  deps: ExitTaGuardKernelDeps = {},
): Promise<TaExhaustionVoteKernelResult | null> {
  if (!input.policy.enabled) return null;
  const minHoldMs = Number.isFinite(input.policy.minHoldMs)
    ? Math.max(input.policy.minHoldMs, 0)
    : 0;
  const ageUs = quotaNonNeg(input.ageMs, TIME_MICRO_PER_MS);
  const minHoldUs = quotaNonNeg(minHoldMs, TIME_MICRO_PER_MS);
  if (ageUs === null || minHoldUs === null) return null;
  const signals = taExhaustionSignals(input.closes, input.policy.rsiThreshold);
  if (signals === null) return null;
  // RSI rounds up and the threshold down so the strict `threshold < rsi`
  // comparison keeps every float overbought that the unquantized compare saw.
  const rsiUs = Math.ceil(signals.rsi2 * USD_MICRO);
  const thresholdUs = Math.floor(signals.rsiThreshold * USD_MICRO);
  if (
    !Number.isSafeInteger(rsiUs) ||
    !Number.isSafeInteger(thresholdUs) ||
    rsiUs < 0 ||
    thresholdUs < 0
  ) {
    return null;
  }
  const verdict = await dispatchOrNull(
    "ta-exhaustion vote",
    argsWith({
      ta_exhausted: [
        {
          name: "ta-vote-confluence",
          rsi_overbought: signals.rsiOverbought,
          above_bb_upper: signals.aboveBbUpper,
          macd_first_green: signals.macdFirstGreen,
          expected_fires: false,
        },
      ],
      ta_hold_ok: [
        { name: "ta-vote-hold", age_ms: ageUs, min_hold_ms: minHoldUs, expected_ok: false },
      ],
      ta_rsi_trips: [
        {
          name: "ta-vote-rsi",
          rsi: rsiUs,
          threshold: thresholdUs,
          expected_trips: false,
        },
      ],
    }),
    taVoteSchema,
    deps,
  );
  if (verdict === null || !verdict.holdOk || !verdict.confluent || !verdict.rsiTrips) return null;
  return { signals, holdOk: verdict.holdOk, confluent: verdict.confluent };
}

// ─── TA-exhaustion accounting (ta_known / ta_income / ta_outgo / ta_pnl) ────

const taProjectionSchema = z
  .tuple([
    z.object({ family: z.literal("ta_income"), name: z.string(), income_c: z.number().int() }),
    z.object({ family: z.literal("ta_outgo"), name: z.string(), outgo_c: z.number().int() }),
    z.object({
      family: z.literal("ta_pnl"),
      name: z.string(),
      gain_c: z.number().int(),
      loss_c: z.number().int(),
    }),
    z.object({ family: z.literal("ta_known"), name: z.string(), known: z.boolean() }),
  ])
  .transform(([income, outgo, pnl, known]) => ({
    income: income.income_c,
    outgo: outgo.outgo_c,
    gain: pnl.gain_c,
    loss: pnl.loss_c,
    known: known.known,
  }));

export interface TaExhaustionProjectionKernelResult {
  readonly known: boolean;
  /** Projected net P&L in USD; NaN when unknown (fail-safe no exit). */
  readonly netPnlUsd: number;
}

/**
 * Projected realized TA P&L via the accounting subkernels. Unknown provenance,
 * non-finite/negative operands and kernel failure all return
 * `{ known: false, netPnlUsd: NaN }` (fail SAFE: no EXIT).
 */
// oxlint-disable-next-line complexity -- integer projection + fail-safe validation guards.
export async function projectTaExhaustionNetPnlKernel(
  input: TaExhaustionNetPnlInput,
  deps: ExitTaGuardKernelDeps = {},
): Promise<TaExhaustionProjectionKernelResult> {
  const unknown: TaExhaustionProjectionKernelResult = { known: false, netPnlUsd: Number.NaN };
  const projection = taExhaustionProjectionOperands(input);
  const mark = moneyMicroOf(projection.markUsd);
  const fees = moneyMicroOf(projection.feesUsd);
  const rewards = moneyMicroOf(projection.rewardsUsd);
  const pendingFees = moneyMicroOf(projection.pendingFeesUsd);
  const pendingRewards = moneyMicroOf(projection.pendingRewardsUsd);
  const deposit = moneyMicroOf(projection.depositUsd);
  const rebalance = moneyMicroOf(projection.rebalanceUsd);
  const close = moneyMicroOf(projection.closeCostsUsd);
  if (
    mark === null ||
    fees === null ||
    rewards === null ||
    pendingFees === null ||
    pendingRewards === null ||
    deposit === null ||
    rebalance === null ||
    close === null
  ) {
    return unknown;
  }
  const verdict = await dispatchOrNull(
    "ta-exhaustion projection",
    argsWith({
      ta_income: [
        {
          name: "ta-projection-income",
          mark_c: mark,
          fees_c: fees,
          rewards_c: rewards,
          pending_fees_c: pendingFees,
          pending_rewards_c: pendingRewards,
          expected_income_c: 0,
        },
      ],
      ta_outgo: [
        {
          name: "ta-projection-outgo",
          deposit_c: deposit,
          rebalance_c: rebalance,
          close_c: close,
          expected_outgo_c: 0,
        },
      ],
      ta_pnl: [
        {
          name: "ta-projection-pnl",
          mark_c: mark,
          fees_c: fees,
          rewards_c: rewards,
          pending_fees_c: pendingFees,
          pending_rewards_c: pendingRewards,
          deposit_c: deposit,
          rebalance_c: rebalance,
          close_c: close,
          expected_gain_c: 0,
          expected_loss_c: 0,
        },
      ],
      ta_known: [
        {
          name: "ta-projection-known",
          mark_known: projection.markKnown,
          pending_known: projection.pendingKnown,
          overhead_known: projection.overheadKnown,
          net_known: projection.netKnown,
          expected_known: false,
        },
      ],
    }),
    taProjectionSchema,
    deps,
  );
  if (verdict === null || !verdict.known) return unknown;
  const netMicro = verdict.gain - verdict.loss;
  return { known: true, netPnlUsd: netMicro / USD_MICRO };
}

// ─── TA-exhaustion P&L gate (label / nonnegative / pnl_gate / vote / min) ───

const taGateSchema = z
  .tuple([
    z.object({ family: z.literal("ta_label"), name: z.string(), label: z.number().int() }),
    z.object({
      family: z.literal("ta_nonnegative"),
      name: z.string(),
      nonnegative: z.boolean(),
    }),
    z.object({ family: z.literal("ta_pnl_gate"), name: z.string(), passes: z.boolean() }),
    z.object({ family: z.literal("ta_vote"), name: z.string(), votes: z.boolean() }),
    z.object({ family: z.literal("ta_signed_loss"), name: z.string(), loss_c: z.number().int() }),
    z.object({ family: z.literal("ta_pnl_gate_min"), name: z.string(), passes: z.boolean() }),
  ])
  .transform(([label, nonnegative, pnlGate, vote, signedLoss, gateMin]) => ({
    label: label.label,
    nonnegative: nonnegative.nonnegative,
    pnlGate: pnlGate.passes,
    vote: vote.votes,
    signedLoss: signedLoss.loss_c,
    gateMin: gateMin.passes,
  }));

export interface TaExhaustionGateKernelResult {
  readonly passes: boolean;
  /** 0 unknown, 1 losing, 2 profit-exhaustion. */
  readonly label: 0 | 1 | 2;
}

/**
 * Profit-only TA P&L gate + vote. `effectiveMinNetUsd` is the host-resolved
 * relative/absolute profit floor. Fail SAFE: kernel failure or out-of-domain
 * operands return `{ passes: false, label: 0 }` (no EXIT).
 */
// oxlint-disable-next-line complexity -- integer projection + fail-safe validation guards.
export async function evaluateTaExhaustionGateKernel(
  input: {
    readonly known: boolean;
    readonly netPnlUsd: number;
    readonly effectiveMinNetUsd: number;
    readonly enabled: boolean;
    readonly holdOk: boolean;
    readonly confluent: boolean;
  },
  deps: ExitTaGuardKernelDeps = {},
): Promise<TaExhaustionGateKernelResult> {
  const failSafe: TaExhaustionGateKernelResult = { passes: false, label: 0 };
  if (!Number.isFinite(input.netPnlUsd) || !Number.isFinite(input.effectiveMinNetUsd)) {
    return failSafe;
  }
  const netNeg = input.netPnlUsd < 0;
  const netMag = nonNegUnits(Math.abs(input.netPnlUsd), USD_MICRO);
  const minBuffer = nonNegUnits(Math.max(input.effectiveMinNetUsd, 0), USD_MICRO);
  if (netMag === null || minBuffer === null) return failSafe;
  const verdict = await dispatchOrNull(
    "ta-exhaustion gate",
    argsWith({
      ta_label: [
        {
          name: "ta-gate-label",
          loss_c: netNeg ? netMag : 0,
          known: input.known,
          expected_label: 0,
        },
      ],
      ta_nonnegative: [
        {
          name: "ta-gate-nonnegative",
          known: input.known,
          loss_c: netNeg ? netMag : 0,
          expected_nonnegative: false,
        },
      ],
      ta_pnl_gate: [
        {
          name: "ta-gate-pnl",
          known: input.known,
          loss_c: netNeg ? netMag : 0,
          expected_pass: false,
        },
      ],
      ta_vote: [
        {
          name: "ta-gate-vote",
          enabled: input.enabled,
          hold_ok: input.holdOk,
          confluent: input.confluent,
          pnl_ok: input.known && !netNeg,
          expected_vote: false,
        },
      ],
      ta_signed_loss: [
        {
          name: "ta-gate-signed-loss",
          net_neg: netNeg,
          net_mag_c: netMag,
          expected_loss_c: 0,
        },
      ],
      ta_pnl_gate_min: [
        {
          name: "ta-gate-min",
          known: input.known,
          net_neg: netNeg,
          net_mag_c: netMag,
          min_buffer_c: minBuffer,
          expected_pass: false,
        },
      ],
    }),
    taGateSchema,
    deps,
  );
  if (verdict === null) return failSafe;
  const label: 0 | 1 | 2 = verdict.label === 2 ? 2 : verdict.label === 1 ? 1 : 0;
  const passes =
    verdict.vote &&
    verdict.nonnegative &&
    verdict.pnlGate &&
    verdict.gateMin &&
    verdict.signedLoss === 0;
  return { passes, label };
}

// ─── TA maturity (ta_maturity_rt / dynamic / ge / h) ────────────────────────

const taMaturitySchema = z
  .tuple([
    z.object({ family: z.literal("ta_maturity_rt"), name: z.string(), hours: z.number().int() }),
    z.object({
      family: z.literal("ta_maturity_dynamic"),
      name: z.string(),
      hours: z.number().int(),
    }),
    z.object({ family: z.literal("ta_maturity_ge"), name: z.string(), hours: z.number().int() }),
    z.object({ family: z.literal("ta_maturity_h"), name: z.string(), hours: z.number().int() }),
  ])
  .transform(([rt, dynamic, ge, floor]) => ({
    rt: rt.hours,
    dynamic: dynamic.hours,
    ge: ge.hours,
    floor: floor.hours,
  }));

export interface TaMaturityKernelResult {
  readonly available: boolean;
  /** Effective minimum hold in ms (0 when unavailable). */
  readonly minHoldMs: number;
}

function sanitizeMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * Dynamic TA maturity floor (break-even hold with the fee-coverage cliff
 * guard), dispatched through all four maturity subkernels. Money in whole
 * cents and time in whole seconds; the kernel returns seconds, converted back
 * to ms. Disabled floor returns the sanitized static hold without dispatch.
 * Fail SAFE: kernel failure returns `{ available: false, minHoldMs: 0 }` and
 * the caller skips the TA exit.
 */
export async function evaluateTaMaturityFloorKernel(
  input: {
    readonly enabled: boolean;
    readonly ageMs: number;
    readonly accruedFeesUsd: number;
    readonly roundTripCostUsd: number;
    readonly fallbackMs: number;
    readonly staticMinHoldMs: number;
  },
  deps: ExitTaGuardKernelDeps = {},
): Promise<TaMaturityKernelResult> {
  const staticMs = sanitizeMs(input.staticMinHoldMs);
  if (input.enabled !== true) return { available: true, minHoldMs: staticMs };
  const fallbackMs = sanitizeMs(input.fallbackMs);
  const accruedC = nonNegUnits(input.accruedFeesUsd, 100);
  const roundTripC = nonNegUnits(input.roundTripCostUsd, 100);
  const ageS = nonNegUnits(sanitizeMs(input.ageMs), 1 / 1000);
  const fallbackS = nonNegUnits(fallbackMs, 1 / 1000);
  const staticS = nonNegUnits(staticMs, 1 / 1000);
  if (
    accruedC === null ||
    roundTripC === null ||
    ageS === null ||
    fallbackS === null ||
    staticS === null
  ) {
    return { available: false, minHoldMs: 0 };
  }
  const verdict = await dispatchOrNull(
    "ta maturity floor",
    argsWith({
      ta_maturity_rt: [
        {
          name: "ta-maturity-rt",
          accrued_c: accruedC,
          roundtrip_c: roundTripC,
          age_h: ageS,
          fallback_h: fallbackS,
          expected_h: 0,
        },
      ],
      ta_maturity_dynamic: [
        {
          name: "ta-maturity-dynamic",
          accrued_c: accruedC,
          roundtrip_c: roundTripC,
          age_h: ageS,
          fallback_h: fallbackS,
          expected_h: 0,
        },
      ],
      ta_maturity_ge: [
        {
          name: "ta-maturity-ge",
          covered: roundTripC <= accruedC,
          accrued_c: accruedC,
          roundtrip_c: roundTripC,
          age_h: ageS,
          fallback_h: fallbackS,
          static_h: staticS,
          expected_h: 0,
        },
      ],
      ta_maturity_h: [
        {
          name: "ta-maturity-h",
          floor_on: true,
          accrued_c: accruedC,
          roundtrip_c: roundTripC,
          age_h: ageS,
          fallback_h: fallbackS,
          static_h: staticS,
          expected_h: 0,
        },
      ],
    }),
    taMaturitySchema,
    deps,
  );
  if (verdict === null) return { available: false, minHoldMs: 0 };
  return { available: true, minHoldMs: verdict.floor * 1000 };
}

const taEconomicMaturitySchema = z
  .tuple([
    z.object({
      family: z.literal("ta_maturity_dynamic"),
      name: z.string(),
      hours: z.number().int(),
    }),
  ])
  .transform(([row]) => row.hours);

/**
 * Generic economic-EXIT maturity (`resolveExitMaturityMs`): the break-even
 * hold when measurable, else the static fallback. Fail SAFE: unavailable
 * returns `{ available: false, maturityMs: 0 }` (caller treats the exit as
 * immature, so no economic EXIT fires during an outage).
 */
export async function evaluateEconomicExitMaturityKernel(
  input: {
    readonly ageMs: number;
    readonly accruedFeesUsd: number;
    readonly roundTripCostUsd: number;
    readonly fallbackMs: number;
  },
  deps: ExitTaGuardKernelDeps = {},
): Promise<{ readonly available: boolean; readonly maturityMs: number }> {
  const fallbackMs = sanitizeMs(input.fallbackMs);
  if (!(input.ageMs > 0) || !(input.accruedFeesUsd > 0) || !(input.roundTripCostUsd > 0)) {
    return { available: true, maturityMs: fallbackMs };
  }
  const accruedC = nonNegUnits(input.accruedFeesUsd, 100);
  const roundTripC = nonNegUnits(input.roundTripCostUsd, 100);
  const ageS = nonNegUnits(sanitizeMs(input.ageMs), 1 / 1000);
  const fallbackS = nonNegUnits(fallbackMs, 1 / 1000);
  if (accruedC === null || roundTripC === null || ageS === null || fallbackS === null) {
    return { available: false, maturityMs: 0 };
  }
  const hours = await dispatchOrNull(
    "economic exit maturity",
    argsWith({
      ta_maturity_dynamic: [
        {
          name: "ta-economic-maturity",
          accrued_c: accruedC,
          roundtrip_c: roundTripC,
          age_h: ageS,
          fallback_h: fallbackS,
          expected_h: 0,
        },
      ],
    }),
    taEconomicMaturitySchema,
    deps,
  );
  if (hours === null) return { available: false, maturityMs: 0 };
  return { available: true, maturityMs: hours * 1000 };
}

// ─── Loss-magnitude floor (loss_magnitude) ──────────────────────────────────

const lossMagnitudeSchema = z
  .tuple([z.object({ family: z.literal("loss_magnitude"), name: z.string(), fires: z.boolean() })])
  .transform(([row]) => row.fires);

export interface PositionLossCapKernelInput {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly maxLossPct: number;
}

function lossCapBasisUsable(input: PositionLossCapKernelInput): boolean {
  return (
    Number.isFinite(input.depositedUsd) &&
    input.depositedUsd > 0 &&
    Number.isFinite(input.currentValueUsd) &&
    Number.isFinite(input.cumulativeFeesClaimedUsd) &&
    Number.isFinite(input.cumulativeRewardsClaimedUsd) &&
    input.cumulativeFeesClaimedUsd >= 0 &&
    input.cumulativeRewardsClaimedUsd >= 0
  );
}

/**
 * Loss-cap breach through the Blood `loss_magnitude_fires` kernel. Fail
 * CLOSED: kernel failure or out-of-domain operands report a breach so capital
 * protection is never disabled by an unavailable kernel.
 */
export async function evaluateLossMagnitudeKernel(
  input: PositionLossCapKernelInput,
  deps: ExitTaGuardKernelDeps = {},
): Promise<boolean> {
  if (!Number.isFinite(input.maxLossPct) || input.maxLossPct <= 0) return false;
  if (!lossCapBasisUsable(input)) return false;
  const floorPct = Math.min(input.maxLossPct, 1);
  const pnlUsd =
    input.currentValueUsd +
    input.cumulativeFeesClaimedUsd +
    input.cumulativeRewardsClaimedUsd -
    input.depositedUsd;
  const pnlMag = nonNegUnits(Math.abs(pnlUsd), USD_MICRO);
  const floorMag = positiveScaleUnits(input.depositedUsd * floorPct, USD_MICRO);
  if (pnlMag === null || floorMag === null) return true;
  const fires = await dispatchOrNull(
    "loss-magnitude floor",
    argsWith({
      loss_magnitude: [
        {
          name: "position-loss-cap",
          pnl_neg: pnlUsd < 0,
          pnl_mag_cents: pnlMag,
          floor_mag_cents: floorMag,
          expected_fires: false,
        },
      ],
    }),
    lossMagnitudeSchema,
    deps,
  );
  return fires ?? true;
}

// ─── Dust cleanup (dust_exit) ───────────────────────────────────────────────

const dustExitSchema = z
  .tuple([z.object({ family: z.literal("dust_exit"), name: z.string(), fires: z.boolean() })])
  .transform(([row]) => row.fires);

/**
 * Dust-cleanup EXIT through the Blood `dust_exit_fires` kernel. Fail SAFE:
 * kernel failure returns false (no dust exit). A zero/absent dust threshold
 * disables the gate without dispatch.
 */
export async function evaluateDustExitKernel(
  dustExitUsd: number | undefined,
  currentValueUsd: number,
  deps: ExitTaGuardKernelDeps = {},
): Promise<boolean> {
  const dust = dustExitUsd ?? 0;
  if (!(Number.isFinite(dust) && dust > 0)) return false;
  const dustMicro = nonNegUnits(dust, USD_MICRO);
  const markMicro = nonNegUnits(currentValueUsd, USD_MICRO);
  if (dustMicro === null || markMicro === null) return false;
  const fires = await dispatchOrNull(
    "dust exit",
    argsWith({
      dust_exit: [
        {
          name: "dust-cleanup",
          dust_cents: dustMicro,
          mark_cents: markMicro,
          expected_fires: false,
        },
      ],
    }),
    dustExitSchema,
    deps,
  );
  return fires ?? false;
}

// ─── Capital EXIT precedence (capital_exit) ─────────────────────────────────

const capitalExitSchema = z
  .tuple([z.object({ family: z.literal("capital_exit"), name: z.string(), fires: z.boolean() })])
  .transform(([row]) => row.fires);

/**
 * Capital-protection EXIT precedence through the Blood `capital_exit` kernel
 * (a danger EXIT fires regardless of confidence). Fail OPEN toward EXIT
 * approval: an unavailable kernel never blocks an EXIT.
 */
export async function evaluateCapitalExitKernel(
  input: { readonly danger: boolean; readonly confidencePct: number },
  deps: ExitTaGuardKernelDeps = {},
): Promise<boolean> {
  const confidence = Number.isFinite(input.confidencePct)
    ? Math.max(0, Math.round(Math.min(input.confidencePct, 100)))
    : 0;
  const fires = await dispatchOrNull(
    "capital exit precedence",
    argsWith({
      capital_exit: [
        {
          name: "capital-exit",
          danger: input.danger,
          confidence_pct: confidence,
          expected_exit: false,
        },
      ],
    }),
    capitalExitSchema,
    deps,
  );
  return fires ?? input.danger;
}
