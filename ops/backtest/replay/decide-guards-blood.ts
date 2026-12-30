/**
 * Blood-primary `decide-guards` requests for the batched offline replay core.
 *
 * Replaces the frozen synchronous replay guards (`ops/backtest/replay/decide-guards.ts`,
 * retired). The request builders mirror the live edge projection in
 * `engine/cycle/decide-guards-kernels.ts` and the committed fixture schema
 * (`native/blood/fixtures/decide-guard-cases.json`). Every query is resolved
 * through the replay kernel session, which dispatches all collected requests
 * in one batched worker round trip per replay pass. Worker absence or a
 * malformed response falls back to the guard's documented fail-safe verdict.
 */
import { z } from "zod";
import type { JsonValue } from "../../../engine/types.js";
import type { BloodKernelBatchFallbackTask } from "../../../engine/blood-kernels-worker.js";
import {
  replayKernelKey,
  type ReplayKernelRequest,
  type ReplayKernelResolver,
} from "./kernel-batch.js";

const FAMILY = "decide-guards";

type DecideGuardCode = 0 | 1 | 2 | 3;

export interface HoldBiasInput {
  readonly enabled: boolean;
  readonly outOfRange: boolean;
  readonly known: boolean;
  readonly currentMicro: bigint;
  readonly depositedMicro: bigint;
}

interface YieldRegressionInput {
  readonly mature: boolean;
  readonly isLaunch: boolean;
  readonly datapi: boolean;
  readonly currentAprBps: number | null;
  readonly entryAprBps: number | null;
  readonly regressionPpm: number | null;
  readonly holdBias: HoldBiasInput;
}

export interface YieldRegressionDecision {
  readonly fires: boolean;
  readonly suppressedByHoldBias: boolean;
}

interface LossCapInput {
  readonly valid: boolean;
  readonly depositedMicro: bigint;
  readonly currentMicro: bigint;
  readonly feesMicro: bigint;
  readonly rewardsMicro: bigint;
  readonly floorBps: number;
}

interface IlDominanceInput {
  readonly enabled: boolean;
  readonly outOfRange: boolean;
  readonly known: boolean;
  readonly hodlMicro: bigint;
  readonly currentMicro: bigint;
  readonly feesMicro: bigint;
  readonly factorPpm: number;
  readonly minMicro: bigint;
}

interface ExitLadderFlags {
  readonly lossCap: boolean;
  readonly ta: boolean;
  readonly ilDominance: boolean;
  readonly yieldRegression: boolean;
  readonly feeDecay: boolean;
  readonly feeIl: boolean;
  readonly volumeAuth: boolean;
  readonly trailing: boolean;
}

interface ExitLadderWinner {
  readonly code: number;
  readonly confidencePpm: number;
}

/** Synchronous guard surface consumed by the pure replay decision core. */
export interface ReplayDecideGuards {
  holdBiasSuppressed(input: HoldBiasInput): boolean;
  yieldRegression(input: YieldRegressionInput): YieldRegressionDecision;
  nextTrailingBreachCount(isLaunch: boolean, breached: boolean, previous: number): number;
  trailingConfirmFires(
    isLaunch: boolean,
    breached: boolean,
    breachCount: number,
    requiredCycles: number,
  ): boolean;
  lossCapBreached(input: LossCapInput): boolean;
  ilDominanceFires(input: IlDominanceInput): boolean;
  exitLadderWinner(flags: ExitLadderFlags): ExitLadderWinner;
  preCandidateRejectCode(
    taBlocked: boolean,
    driftRejected: boolean,
    feeIlFloorRejected: boolean,
  ): DecideGuardCode;
}

const u = z.number().int().nonnegative();

const rowSchema = z.discriminatedUnion("family", [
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
]);

type Row = z.infer<typeof rowSchema>;

function outputSchema<T>(
  family: Row["family"],
  extract: (row: Extract<Row, { family: Row["family"] }>) => T,
  missing: T,
): z.ZodType<T> {
  return z.array(rowSchema).transform((rows) => {
    const row = rows.find((entry) => entry.family === family);
    if (row === undefined) return missing;
    // SAFETY: the find above matched the requested family literal.
    return extract(row as Extract<Row, { family: Row["family"] }>);
  });
}

interface DecideGuardDoc {
  readonly [key: string]: JsonValue;
}

function docWith<K extends string>(key: K, rows: readonly JsonValue[]): DecideGuardDoc {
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
    [key]: rows,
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

function safeNonNegativeInt(value: number): number | null {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function guardRequest<T>(
  args: DecideGuardDoc,
  schema: z.ZodType<T>,
  fallback: T,
): ReplayKernelRequest<T> {
  const task: BloodKernelBatchFallbackTask<T> = {
    family: FAMILY,
    args,
    schema,
    fallback: () => fallback,
    primary: true,
  };
  return { key: replayKernelKey(FAMILY, args), task };
}

const holdBiasSchema = outputSchema(
  "hold_bias",
  (row) => (row.family === "hold_bias" ? row.suppressed : true),
  true,
);

const yieldRegressionSchema = outputSchema<YieldRegressionDecision>(
  "yield_regression",
  (row) =>
    row.family === "yield_regression"
      ? { fires: row.fires, suppressedByHoldBias: row.suppressed }
      : { fires: false, suppressedByHoldBias: false },
  { fires: false, suppressedByHoldBias: false },
);

const trailingBreachNextSchema = outputSchema(
  "trailing_breach_next",
  (row) => (row.family === "trailing_breach_next" ? row.next : 0),
  0,
);

const trailingConfirmSchema = outputSchema(
  "trailing_confirm_fires",
  (row) => (row.family === "trailing_confirm_fires" ? row.fires : false),
  false,
);

const lossCapSchema = outputSchema(
  "loss_cap",
  (row) => (row.family === "loss_cap" ? row.breached : true),
  true,
);

const ilDominanceSchema = outputSchema(
  "il_dominance",
  (row) => (row.family === "il_dominance" ? row.fires : false),
  false,
);

const exitLadderSchema = outputSchema<ExitLadderWinner>(
  "exit_ladder",
  (row) =>
    row.family === "exit_ladder"
      ? { code: row.code, confidencePpm: row.confidence_ppm }
      : { code: 0, confidencePpm: 0 },
  { code: 0, confidencePpm: 0 },
);

const preCandidateRejectSchema = outputSchema(
  "pre_candidate_reject",
  (row) => (row.family === "pre_candidate_reject" ? row.code : 1),
  1,
);

function holdBiasRow(input: HoldBiasInput): JsonValue {
  const currentMicro = safeMicro(input.currentMicro);
  const depositedMicro = safeMicro(input.depositedMicro);
  const known = input.known && currentMicro !== null && depositedMicro !== null;
  return {
    name: "hold-bias",
    enabled: input.enabled,
    out_of_range: input.outOfRange,
    known,
    current_micro: currentMicro ?? 0,
    deposited_micro: depositedMicro ?? 0,
    expected_suppressed: false,
  };
}

function yieldRegressionRow(input: YieldRegressionInput): JsonValue {
  const currentMicro = safeMicro(input.holdBias.currentMicro);
  const depositedMicro = safeMicro(input.holdBias.depositedMicro);
  const holdBiasKnown = input.holdBias.known && currentMicro !== null && depositedMicro !== null;
  return {
    name: "yield-regression",
    mature: input.mature,
    is_launch: input.isLaunch,
    datapi: input.datapi,
    current_apr_bps: safeIntOrZero(input.currentAprBps),
    entry_apr_bps: safeIntOrZero(input.entryAprBps),
    regression_ppm: safeIntOrZero(input.regressionPpm),
    hold_bias_enabled: input.holdBias.enabled,
    out_of_range: input.holdBias.outOfRange,
    hold_bias_known: holdBiasKnown,
    current_micro: currentMicro ?? 0,
    deposited_micro: depositedMicro ?? 0,
    expected_fires: false,
    expected_suppressed: false,
  };
}

interface IlDominanceProjection {
  readonly hodl: number;
  readonly current: number;
  readonly fees: number;
  readonly factorPpm: number;
  readonly minMicro: number;
}

// oxlint-disable-next-line complexity -- projection validation branches.
function ilDominanceProjection(input: IlDominanceInput): IlDominanceProjection | null {
  const hodl = safeMicro(input.hodlMicro);
  const current = safeMicro(input.currentMicro);
  const fees = safeMicro(input.feesMicro);
  const minMicro = Number(input.minMicro);
  if (
    !input.enabled ||
    !input.outOfRange ||
    !input.known ||
    hodl === null ||
    current === null ||
    fees === null ||
    !Number.isSafeInteger(minMicro) ||
    minMicro < 0 ||
    !Number.isSafeInteger(input.factorPpm) ||
    input.factorPpm < 0
  ) {
    return null;
  }
  return { hodl, current, fees, factorPpm: input.factorPpm, minMicro };
}

/** Blood-backed guard resolver over the batched replay kernel session. */
export function bloodReplayDecideGuards(resolver: ReplayKernelResolver): ReplayDecideGuards {
  return {
    holdBiasSuppressed(input) {
      return resolver.resolve(
        guardRequest(docWith("hold_bias", [holdBiasRow(input)]), holdBiasSchema, true),
      );
    },
    yieldRegression(input) {
      const fallback: YieldRegressionDecision = { fires: false, suppressedByHoldBias: false };
      return resolver.resolve(
        guardRequest(
          docWith("yield_regression", [yieldRegressionRow(input)]),
          yieldRegressionSchema,
          fallback,
        ),
      );
    },
    nextTrailingBreachCount(isLaunch, breached, previous) {
      const safePrevious = safeNonNegativeInt(previous);
      if (safePrevious === null) return previous;
      return resolver.resolve(
        guardRequest(
          docWith("trailing_breach_next", [
            {
              name: "trailing-breach",
              is_launch: isLaunch,
              breached,
              previous: safePrevious,
              expected_next: 0,
            },
          ]),
          trailingBreachNextSchema,
          safePrevious,
        ),
      );
    },
    trailingConfirmFires(isLaunch, breached, breachCount, requiredCycles) {
      const safeBreach = safeNonNegativeInt(breachCount);
      const safeCycles = safeNonNegativeInt(requiredCycles);
      if (safeBreach === null || safeCycles === null) return false;
      return resolver.resolve(
        guardRequest(
          docWith("trailing_confirm_fires", [
            {
              name: "trailing-confirm",
              is_launch: isLaunch,
              breached,
              breach_count: safeBreach,
              required_cycles: safeCycles,
              expected_fires: false,
            },
          ]),
          trailingConfirmSchema,
          false,
        ),
      );
    },
    lossCapBreached(input) {
      const deposited = safeMicro(input.depositedMicro);
      const current = safeMicro(input.currentMicro);
      const fees = safeMicro(input.feesMicro);
      const rewards = safeMicro(input.rewardsMicro);
      if (
        !input.valid ||
        deposited === null ||
        current === null ||
        fees === null ||
        rewards === null
      ) {
        return true;
      }
      const floorBps = Math.min(input.floorBps, 10_000);
      if (!(floorBps > 0)) return false;
      return resolver.resolve(
        guardRequest(
          docWith("loss_cap", [
            {
              name: "loss-cap",
              valid: true,
              deposited_micro: deposited,
              current_micro: current,
              fees_micro: fees,
              rewards_micro: rewards,
              floor_bps: floorBps,
              expected_breached: false,
            },
          ]),
          lossCapSchema,
          true,
        ),
      );
    },
    ilDominanceFires(input) {
      const projection = ilDominanceProjection(input);
      if (projection === null) return false;
      return resolver.resolve(
        guardRequest(
          docWith("il_dominance", [
            {
              name: "il-dominance",
              enabled: true,
              out_of_range: true,
              known: true,
              hodl_micro: projection.hodl,
              current_micro: projection.current,
              fees_micro: projection.fees,
              factor_ppm: projection.factorPpm,
              min_micro: projection.minMicro,
              expected_fires: false,
            },
          ]),
          ilDominanceSchema,
          false,
        ),
      );
    },
    exitLadderWinner(flags) {
      const fallback: ExitLadderWinner = { code: 0, confidencePpm: 0 };
      return resolver.resolve(
        guardRequest(
          docWith("exit_ladder", [
            {
              name: "exit-ladder",
              loss_cap: flags.lossCap,
              ta: flags.ta,
              il_dominance: flags.ilDominance,
              yield_regression: flags.yieldRegression,
              fee_decay: flags.feeDecay,
              fee_il: flags.feeIl,
              volume_auth: flags.volumeAuth,
              trailing: flags.trailing,
              expected_code: 0,
              expected_confidence_ppm: 0,
            },
          ]),
          exitLadderSchema,
          fallback,
        ),
      );
    },
    preCandidateRejectCode(taBlocked, driftRejected, feeIlFloorRejected) {
      const code = resolver.resolve(
        guardRequest(
          docWith("pre_candidate_reject", [
            {
              name: "pre-candidate",
              ta_blocked: taBlocked,
              drift_rejected: driftRejected,
              fee_il_floor_rejected: feeIlFloorRejected,
              expected_code: 0,
            },
          ]),
          preCandidateRejectSchema,
          1,
        ),
      );
      return code === 1 || code === 2 || code === 3 ? code : 0;
    },
  };
}
