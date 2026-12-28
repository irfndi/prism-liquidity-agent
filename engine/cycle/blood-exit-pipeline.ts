/**
 * Blood-backed wiring for the exit / risk / cooldown pipeline kernels.
 *
 * `cooldown`, `low-yield` and `cooldown-win` are Blood-primary (phase 4 batch
 * 6): the persistent worker is the only implementation and a worker/missing
 * binary failure rejects so the live caller latches its fail-closed ENTER
 * block. `tremor-exit` (phase 4 batch 7) and `maker-unwind` (phase 4 batch 8)
 * are Blood primary with `runBloodKernelPrimary` and own their fail-safe
 * outcome. The remaining opt-in families stay behind
 * `PRISM_BLOOD_KERNEL_WORKER=1` / shadow comparison
 * (`PRISM_BLOOD_KERNEL_SHADOW=1`) with the in-process TypeScript oracle as
 * fallback.
 */
import { z } from "zod";
import {
  runBloodKernelBatchPrimary,
  runBloodKernelPrimary,
  type BloodKernelPrimaryTask,
  type BloodKernelWorker,
} from "../blood-kernels-worker.js";
import {
  lossCapCooldownForConfig,
  type ExitCooldownConfig,
  type ExitCooldownTrigger,
} from "../cooldown.js";
import { cooldownMinReentryFloorKernel } from "../blood-policy-gates.js";
import { usdToMicroUsdScaledCeil, usdToMicroUsdScaledFloor } from "../fixed-usd.js";
import {
  resolveMakerUnwindConfig,
  type MakerUnwindConfig,
  type MakerUnwindInput,
  type MakerUnwindOorSide,
  type MakerUnwindVerdict,
} from "../maker-unwind.js";
import { createLogger } from "../logger.js";
import {
  TREMOR_EXIT_WINDOW_MS,
  normalizeTremorExitConfig,
  tremorReasoning,
  type TremorExitConfig,
  type TremorExitVerdict,
  type TremorPositionState,
} from "../tremor-exit.js";
import type { JsonValue } from "../types.js";
import type { PoolCooldown } from "../types.js";

// Native family names from `native/blood/prism_kernels.blood` (`FAMILIES`).
const KERNEL_FAMILY = {
  lowYield: "low-yield",
  tremorExit: "tremor-exit",
  risk: "cooldown",
  cooldownWin: "cooldown-win",
  shortfall: "shortfall",
  makerUnwind: "maker-unwind",
} as const;

export interface ExitKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

function safeInt(value: number): boolean {
  return Number.isSafeInteger(value);
}

function safeNonNeg(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// ─── cooldown arm (Blood-primary: cooldown, low-yield, cooldown-win) ───────

const lowYieldRowSchema = z
  .array(z.object({ name: z.string(), cooldownMs: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]?.cooldownMs ?? 0);

function nonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function nonNegRoundedInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(value));
}

function nonNegCeilInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(value));
}

function ppmOfPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return nonNegRoundedInt(value * 1_000_000);
}

function lowYieldDurationsIntegral(config: ExitCooldownConfig): boolean {
  return (
    Number.isSafeInteger(config.oorCooldownMs) &&
    Number.isSafeInteger(config.feeDensityCooldownMinMs)
  );
}

function lowYieldKernelItem(input: {
  readonly config: ExitCooldownConfig;
  readonly feeDensityPpmPerDay: number | null;
}): BloodKernelPrimaryTask<number> {
  const densityKnown =
    input.feeDensityPpmPerDay !== null && Number.isFinite(input.feeDensityPpmPerDay);
  const densityPpm = densityKnown ? nonNegRoundedInt(input.feeDensityPpmPerDay ?? 0) : 0;
  const args: JsonValue = {
    cases: [
      {
        name: "exit-low-yield",
        enabled:
          input.config.feeDensityCooldowns === true && lowYieldDurationsIntegral(input.config),
        density_known: densityKnown,
        density_ppm: densityPpm,
        oor_ms: nonNegInt(input.config.oorCooldownMs),
        min_ms: nonNegInt(input.config.feeDensityCooldownMinMs),
        high_ppm: ppmOfPct(input.config.feeDensityHighPct),
        low_ppm: ppmOfPct(input.config.feeDensityLowPct),
        expectedMs: 0,
      },
    ],
  };
  return { family: KERNEL_FAMILY.lowYield, args, schema: lowYieldRowSchema };
}

// ─── cooldown-win re-entry ───────────────────────────────────────────────────

const cooldownWinRowSchema = z
  .array(z.object({ name: z.string(), winReentryMs: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]?.winReentryMs ?? 0);

function cooldownWinKernelItem(input: {
  readonly winEligible: boolean;
  readonly winReentryCooldownMs: number;
  readonly minReentryCooldownMs: number;
}): BloodKernelPrimaryTask<number> {
  const args: JsonValue = {
    cases: [
      {
        name: "exit-reentry-win",
        win_eligible: input.winEligible,
        win_reentry_cooldown_ms: nonNegInt(input.winReentryCooldownMs),
        min_reentry_cooldown_ms: nonNegInt(input.minReentryCooldownMs),
      },
    ],
  };
  return { family: KERNEL_FAMILY.cooldownWin, args, schema: cooldownWinRowSchema };
}

// ─── risk (OOR ladder, escalation count, cooldown merge) ────────────────────

const riskRowSchema = z
  .array(
    z.object({
      name: z.string(),
      cooldownMs: z.number().int(),
      nextOorExitCount: z.number().int(),
      mergeUntil: z.number().int(),
      mergeOorCount: z.number().int(),
      mergeKeepsExistingReason: z.boolean(),
      streak: z.number().int(),
      trips: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined) throw new Error("Blood risk response has no row");
    return row;
  });

type RiskKernelRow = z.infer<typeof riskRowSchema>;

function riskCooldownKernelItem(input: {
  readonly isOor: boolean;
  readonly existingOorCount: number;
  readonly config: ExitCooldownConfig;
  readonly mergeExistingUntil: number;
  readonly mergeCandidateUntil: number;
  readonly mergeExistingCount: number;
  readonly mergeCandidateCount: number;
}): BloodKernelPrimaryTask<RiskKernelRow> {
  const args: JsonValue = {
    cases: [
      {
        name: "exit-cooldown-risk",
        is_oor: input.isOor,
        consecutive_oor_exits: nonNegInt(input.existingOorCount),
        oor_ms: nonNegInt(input.config.oorCooldownMs),
        repeat_ms: nonNegInt(input.config.repeatOorCooldownMs),
        max_exits: nonNegCeilInt(input.config.maxOorCooldownExits),
        merge_existing_until: nonNegInt(input.mergeExistingUntil),
        merge_candidate_until: nonNegInt(input.mergeCandidateUntil),
        merge_existing_count: nonNegInt(input.mergeExistingCount),
        merge_candidate_count: nonNegInt(input.mergeCandidateCount),
        max_losses: 0,
        observations: [],
      },
    ],
  };
  return { family: KERNEL_FAMILY.risk, args, schema: riskRowSchema };
}

export interface CooldownArmKernelInput {
  readonly trigger: ExitCooldownTrigger | null;
  readonly targetPoolAddress: string;
  readonly existingCooldown: PoolCooldown | null;
  readonly existingOorCount: number;
  readonly minReentryMs: number;
  readonly winAware: boolean;
  readonly winEligible: boolean;
  readonly winReentryCooldownMs: number;
  readonly winReentryMinNetUsd: number;
  readonly exitReason: string | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly config: ExitCooldownConfig;
  readonly feeDensityPpmPerDay: number | null;
  readonly nowMs: number;
}

function genericCooldownReason(winAware: boolean): string {
  return winAware
    ? "Re-entry cooldown after exit (win-aware)"
    : "Re-entry cooldown after exit (churn throttle)";
}

interface CooldownKernelPlan {
  readonly hasLowYield: boolean;
  readonly hasCooldownWin: boolean;
  readonly lossCapDurationMs: number;
  readonly items: BloodKernelPrimaryTask<unknown>[];
}

function buildCooldownKernelPlan(input: CooldownArmKernelInput): CooldownKernelPlan {
  const lossCapDurationMs =
    input.trigger === "loss-cap" ? lossCapCooldownForConfig(input.config) : 0;
  const needsGeneric =
    input.trigger === null || (input.trigger === "loss-cap" && lossCapDurationMs <= 0);
  const hasLowYield = input.trigger === "low-yield";
  const items: BloodKernelPrimaryTask<unknown>[] = [];
  if (hasLowYield) {
    items.push(
      lowYieldKernelItem({
        config: input.config,
        feeDensityPpmPerDay: input.feeDensityPpmPerDay,
      }),
    );
  }
  items.push(
    riskCooldownKernelItem({
      isOor: input.trigger === "oor",
      existingOorCount: input.existingOorCount,
      config: input.config,
      mergeExistingUntil: 0,
      mergeCandidateUntil: 0,
      mergeExistingCount: 0,
      mergeCandidateCount: 0,
    }),
  );
  if (needsGeneric) {
    items.push(
      cooldownWinKernelItem({
        winEligible: input.winEligible,
        winReentryCooldownMs: input.winReentryCooldownMs,
        minReentryCooldownMs: input.minReentryMs,
      }),
    );
  }
  return { hasLowYield, hasCooldownWin: needsGeneric, lossCapDurationMs, items };
}

interface CooldownArmFields {
  readonly durationMs: number;
  readonly reason: string;
  readonly oorCount: number;
}

async function triggerArmFields(
  input: CooldownArmKernelInput,
  plan: CooldownKernelPlan,
  riskRow: RiskKernelRow,
  lowYieldDuration: number,
): Promise<CooldownArmFields | null> {
  if (input.trigger === "oor") {
    return {
      durationMs: await cooldownMinReentryFloorKernel(riskRow.cooldownMs, input.minReentryMs),
      reason: `OOR exit (#${riskRow.nextOorExitCount})`,
      oorCount: riskRow.nextOorExitCount,
    };
  }
  if (input.trigger === "low-yield") {
    return {
      durationMs: await cooldownMinReentryFloorKernel(lowYieldDuration, input.minReentryMs),
      reason: "Low yield exit",
      oorCount: riskRow.nextOorExitCount,
    };
  }
  if (input.trigger === "loss-cap" && plan.lossCapDurationMs > 0) {
    return {
      durationMs: await cooldownMinReentryFloorKernel(plan.lossCapDurationMs, input.minReentryMs),
      reason: "Loss-cap exit",
      oorCount: riskRow.nextOorExitCount,
    };
  }
  return null;
}

function genericArmFields(
  input: CooldownArmKernelInput,
  genericDuration: number,
): CooldownArmFields | null {
  if (genericDuration <= 0) return null;
  return {
    durationMs: genericDuration,
    reason: genericCooldownReason(input.winAware),
    oorCount: input.existingOorCount,
  };
}

function numberResult(results: readonly unknown[], index: number): number {
  // SAFETY: the low-yield and cooldown-win schemas parse to a number in their slot.
  return results[index] as number;
}

function riskRowResult(results: readonly unknown[], index: number): RiskKernelRow {
  // SAFETY: the risk schema parses to a RiskKernelRow in its slot.
  return results[index] as RiskKernelRow;
}

function buildCooldownArmResult(
  input: CooldownArmKernelInput,
  fields: CooldownArmFields,
): PoolCooldown {
  const candidate: PoolCooldown = {
    poolAddress: input.targetPoolAddress,
    cooldownUntil: input.nowMs + fields.durationMs,
    reason: fields.reason,
    consecutiveOorExits: fields.oorCount,
  };
  if (input.existingCooldown !== null) return candidate;
  return {
    ...candidate,
    cooldownUntil: Math.max(0, candidate.cooldownUntil),
    consecutiveOorExits: Math.max(0, candidate.consecutiveOorExits),
  };
}

/**
 * Resolve one post-exit pool cooldown arm with the Blood kernels as the only
 * implementation (the TypeScript mirror was retired in phase 4 batch 6).
 *
 * The first batch carries every family the arm needs (`low-yield`, `cooldown`,
 * `cooldown-win`); when an existing cooldown row must be merged, a second
 * `cooldown` request merges by max horizon through the kernel. The loss-cap
 * trigger duration is config-derived TS (not a kernel family) and still needs
 * the same Blood batch for the counter/merge rows.
 *
 * Failure policy: a missing binary, worker crash/timeout, typed per-item
 * error, or unparseable result rejects with `BloodKernelWorkerError`; the live
 * callers catch it and latch the pool in `poolCooldownWriteFailures` (ENTER
 * blocked fail-closed until a merged arm persists), never falling back to a
 * guessed TS duration.
 */
export async function computeCooldownArmKernel(
  input: CooldownArmKernelInput,
  deps: ExitKernelDeps = {},
): Promise<PoolCooldown | null> {
  const plan = buildCooldownKernelPlan(input);
  const results = await runBloodKernelBatchPrimary(plan.items, deps);
  let index = 0;
  let lowYieldDuration = 0;
  if (plan.hasLowYield) {
    lowYieldDuration = lowYieldDurationsIntegral(input.config)
      ? numberResult(results, index)
      : input.config.oorCooldownMs;
    index += 1;
  }
  const riskRow = riskRowResult(results, index);
  index += 1;
  let genericDuration = 0;
  if (plan.hasCooldownWin) {
    genericDuration = numberResult(results, index);
  }
  const fields =
    (await triggerArmFields(input, plan, riskRow, lowYieldDuration)) ??
    genericArmFields(input, genericDuration);
  if (fields === null) return null;
  if (input.existingCooldown === null) return buildCooldownArmResult(input, fields);
  const candidate = buildCooldownArmResult(input, fields);
  const [merged] = await runBloodKernelBatchPrimary(
    [
      riskCooldownKernelItem({
        isOor: input.trigger === "oor",
        existingOorCount: input.existingOorCount,
        config: input.config,
        mergeExistingUntil: nonNegInt(input.existingCooldown.cooldownUntil),
        mergeCandidateUntil: nonNegInt(candidate.cooldownUntil),
        mergeExistingCount: nonNegInt(input.existingCooldown.consecutiveOorExits),
        mergeCandidateCount: nonNegInt(fields.oorCount),
      }),
    ] as const,
    deps,
  );
  return {
    poolAddress: input.targetPoolAddress,
    cooldownUntil: merged.mergeUntil,
    reason: merged.mergeKeepsExistingReason ? input.existingCooldown.reason : candidate.reason,
    consecutiveOorExits: merged.mergeOorCount,
  };
}

// ─── tremor-exit ────────────────────────────────────────────────────────────

const logger = createLogger("BloodExitPipeline");

const tremorRowSchema = z
  .array(
    z.object({
      name: z.string(),
      exit: z.boolean(),
      reason: z.number().int(),
      tremor_count: z.number().int(),
      armed: z.boolean(),
      next_timestamps_ms: z.array(z.number().int()),
      next_in_dip: z.boolean(),
      next_severe_hit_at_ms: z.number().int().nullable(),
      next_has_recovered_since_arm: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined) throw new Error("Blood tremor-exit response has no row");
    return {
      exit: row.exit,
      reasonCode: row.reason,
      tremorCount: row.tremor_count,
      armed: row.armed,
      state: {
        tremorTimestampsMs: row.next_timestamps_ms,
        inDip: row.next_in_dip,
        severeHitAtMs: row.next_severe_hit_at_ms,
        hasRecoveredSinceArm: row.next_has_recovered_since_arm,
      } satisfies TremorPositionState,
    };
  });

interface TremorKernelDecision {
  readonly exit: boolean;
  readonly reasonCode: number;
  readonly tremorCount: number;
  readonly armed: boolean;
  readonly state: TremorPositionState;
}

interface TremorKernelInput {
  readonly positionId: string;
  readonly state: TremorPositionState | null | undefined;
  readonly pnlPct: number;
  readonly nowMs: number;
  readonly config: TremorExitConfig;
}

const EMPTY_TREMOR_PRIOR: TremorPositionState = {
  tremorTimestampsMs: [],
  inDip: false,
  severeHitAtMs: null,
  hasRecoveredSinceArm: false,
};

function tremorPriorOf(input: TremorKernelInput): TremorPositionState {
  return input.state ?? EMPTY_TREMOR_PRIOR;
}

function tremorReasonFromCode(code: number): TremorExitVerdict["reason"] {
  return code === 1 ? "bounce" : code === 2 ? "rebreak" : null;
}

/**
 * Failure / invalid-input verdict: no exit, prior state unchanged. The Blood
 * kernel is the primary and only computation; an unverifiable signal must not
 * synthesize an exit or mutate the tracker.
 */
function pendingTremorVerdict(input: TremorKernelInput, pnlBps: number | null): TremorExitVerdict {
  const prior = tremorPriorOf(input);
  return {
    exit: false,
    reason: null,
    valid: false,
    pnlBps,
    tremorCount: prior.tremorTimestampsMs.length,
    armed: false,
    state: prior,
    reasoning: null,
  };
}

function tremorKernelArgs(
  input: TremorKernelInput,
  pnlBps: number,
  normalized: NonNullable<ReturnType<typeof normalizeTremorExitConfig>>,
): JsonValue {
  const prior = tremorPriorOf(input);
  return {
    cases: [
      {
        name: `exit-tremor-${input.positionId}`,
        valid: true,
        min_drops: normalized.minDrops,
        pnl_bps: pnlBps,
        now_ms: input.nowMs,
        window_ms: TREMOR_EXIT_WINDOW_MS,
        drop_bps: normalized.dropBps,
        severe_drop_bps: normalized.severeDropBps,
        rearm_bps: normalized.rearmBps,
        bounce_exit_bps: normalized.bounceExitBps,
        rebreak_bps: normalized.rebreakBps,
        prior_timestamps_ms: prior.tremorTimestampsMs.filter(Number.isFinite),
        prior_in_dip: prior.inDip,
        prior_severe_known: prior.severeHitAtMs !== null,
        prior_severe_hit_at_ms: prior.severeHitAtMs ?? 0,
        prior_has_recovered_since_arm: prior.hasRecoveredSinceArm,
        expected_exit: false,
        expected_reason: 0,
        expected_tremor_count: 0,
        expected_armed: false,
        expected_next_timestamps_ms: [],
        expected_next_in_dip: false,
        expected_next_severe_known: false,
        expected_next_severe_hit_at_ms: 0,
        expected_next_has_recovered_since_arm: false,
      },
    ],
  };
}

function tremorSevereFresh(
  input: TremorKernelInput,
  pnlBps: number,
  normalized: NonNullable<ReturnType<typeof normalizeTremorExitConfig>>,
): boolean {
  if (pnlBps <= normalized.severeDropBps) return true;
  const severeHitAtMs = input.state?.severeHitAtMs ?? null;
  return (
    severeHitAtMs !== null &&
    Number.isFinite(severeHitAtMs) &&
    input.nowMs - severeHitAtMs <= TREMOR_EXIT_WINDOW_MS
  );
}

function tremorVerdictOfDecision(
  decision: TremorKernelDecision,
  input: TremorKernelInput,
  pnlBps: number,
  normalized: NonNullable<ReturnType<typeof normalizeTremorExitConfig>>,
): TremorExitVerdict {
  const reason = tremorReasonFromCode(decision.reasonCode);
  const reasoning =
    reason === null
      ? null
      : tremorReasoning({
          reason,
          pnlBps,
          tremorCount: decision.tremorCount,
          severeFresh: tremorSevereFresh(input, pnlBps, normalized),
          dropBps: normalized.dropBps,
          bounceExitBps: normalized.bounceExitBps,
          rebreakBps: normalized.rebreakBps,
        });
  return {
    exit: decision.exit,
    reason,
    valid: true,
    pnlBps,
    tremorCount: decision.tremorCount,
    armed: decision.armed,
    state: decision.state,
    reasoning,
  };
}

export async function evaluateTremorExitKernel(
  input: TremorKernelInput,
  deps: ExitKernelDeps = {},
): Promise<TremorExitVerdict> {
  if (!Number.isFinite(input.pnlPct) || !Number.isFinite(input.nowMs)) {
    return pendingTremorVerdict(input, null);
  }
  const pnlBps = Math.round(input.pnlPct * 10_000);
  const normalized = normalizeTremorExitConfig(input.config);
  if (normalized === null) return pendingTremorVerdict(input, pnlBps);
  const outcome = await runBloodKernelPrimary<TremorKernelDecision>({
    family: KERNEL_FAMILY.tremorExit,
    args: tremorKernelArgs(input, pnlBps, normalized),
    schema: tremorRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[tremor-exit] Blood tremor-exit unavailable (${outcome.code}: ${outcome.message}) for ${input.positionId} — fail-safe: holding with prior tremor state unchanged`,
    );
    return pendingTremorVerdict(input, pnlBps);
  }
  return tremorVerdictOfDecision(outcome.value, input, pnlBps, normalized);
}

// ─── maker-unwind ───────────────────────────────────────────────────────────

const makerUnwindVerdictRowSchema = z
  .array(
    z.discriminatedUnion("family", [
      z.object({ family: z.literal("gas"), name: z.string() }),
      z.object({
        family: z.literal("verdict"),
        name: z.string(),
        action: z.number().int().min(0).max(2),
        reason: z.number().int().min(0).max(9),
        lowerBinId: z.number().int(),
        upperBinId: z.number().int(),
        edgeBps: z.number().int(),
        timeoutAtMs: z.number().int(),
        remainingMs: z.number().int(),
      }),
    ]),
  )
  .transform((rows) => {
    const row = rows.find((entry) => entry.family === "verdict");
    if (row === undefined || row.family !== "verdict") {
      throw new Error("Blood maker-unwind response has no verdict row");
    }
    return {
      action: row.action,
      reason: row.reason,
      lowerBinId: row.lowerBinId,
      upperBinId: row.upperBinId,
      edgeBps: row.edgeBps,
      timeoutAtMs: row.timeoutAtMs,
      remainingMs: row.remainingMs,
    };
  });

interface MakerUnwindKernelDecision {
  readonly action: number;
  readonly reason: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly edgeBps: number;
  readonly timeoutAtMs: number;
  readonly remainingMs: number;
}

const FORCE_REASONS = [
  "invalid-input",
  "loss-cap",
  "timeout",
  "downtrend-break",
  "quote-leg-x",
  "no-token-x",
  "not-oor-below",
  "unprofitable-vs-gas",
  "disabled",
  "invalid-input",
] as const;

function makerUnwindOorCode(side: MakerUnwindOorSide): number {
  if (side === "below") return 0;
  if (side === "above") return 1;
  if (side === "in") return 2;
  return 3;
}

function makerUnwindVerdictOfDecision(decision: MakerUnwindKernelDecision): MakerUnwindVerdict {
  if (decision.action === 0) {
    return {
      action: "force-taker-exit",
      reason: FORCE_REASONS[decision.reason] ?? "invalid-input",
    };
  }
  if (decision.action === 1) {
    return {
      action: "place-maker-unwind",
      lowerBinId: decision.lowerBinId,
      upperBinId: decision.upperBinId,
      strategy: "bidask",
      expectedEdgeBps: decision.edgeBps,
      timeoutAtMs: decision.timeoutAtMs,
    };
  }
  return { action: "hold-maker-unwind", remainingMs: decision.remainingMs };
}

/**
 * Failure / invalid-input verdict: force the taker exit. The Blood kernel is
 * the primary and only computation; an unwind that cannot be computed must not
 * be synthesized from a missing verdict, so neither placement nor an active
 * hold is ever emitted without a kernel answer.
 */
function makerUnwindFailSafeVerdict(): MakerUnwindVerdict {
  return { action: "force-taker-exit", reason: "invalid-input" };
}

function makerUnwindKernelArgs(
  input: MakerUnwindInput,
  config: MakerUnwindConfig,
): JsonValue | null {
  const sizeMicro = usdToMicroUsdScaledFloor(input.positionSizeUsd, 1);
  const gasMicro = usdToMicroUsdScaledCeil(input.relistGasCostUsd, 1);
  if (sizeMicro === null || gasMicro === null) return null;
  if (sizeMicro <= 0n || gasMicro < 0n) return null;
  if (sizeMicro > BigInt(Number.MAX_SAFE_INTEGER) || gasMicro > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  const startedKnown = input.unwindStartedAtMs !== null;
  const integers = [
    input.activeBinId,
    input.binStep,
    input.unrealizedPnlBps,
    input.recentDriftBps,
    input.estimatedTakerImpactBps,
    input.baseFeeRateBps,
    config.widthBins,
    config.minOffsetBins,
    config.maxTimeoutMs,
    config.maxLossBps,
    config.minExpectedSaveBps,
    config.maxDowntrendBps,
    input.nowMs,
    input.unwindStartedAtMs ?? 0,
  ];
  if (!integers.every(safeInt)) return null;
  return {
    gas: [],
    cases: [
      {
        name: "exit-maker-unwind",
        oor_code: makerUnwindOorCode(input.oorSide),
        active_bin_id: input.activeBinId,
        bin_step: input.binStep,
        has_token_x: input.hasTokenX,
        is_quote_stable_or_sol_x: input.isQuoteStableOrSolX,
        position_size_micro: Number(sizeMicro),
        unrealized_pnl_bps: input.unrealizedPnlBps,
        recent_drift_bps: input.recentDriftBps,
        estimated_taker_impact_bps: input.estimatedTakerImpactBps,
        base_fee_rate_bps: input.baseFeeRateBps,
        relist_gas_cost_micro: Number(gasMicro),
        started_known: startedKnown,
        unwind_started_at_ms: input.unwindStartedAtMs ?? 0,
        now_ms: input.nowMs,
        loss_cap_breached: input.lossCapBreached,
        enabled: config.enabled,
        width_bins: config.widthBins,
        min_offset_bins: config.minOffsetBins,
        max_timeout_ms: config.maxTimeoutMs,
        max_loss_bps: config.maxLossBps,
        min_expected_save_bps: config.minExpectedSaveBps,
        max_downtrend_bps: config.maxDowntrendBps,
        expected_action: 0,
        expected_reason: 0,
        expected_lower_bin_id: 0,
        expected_upper_bin_id: 0,
        expected_edge_bps: 0,
        expected_timeout_at_ms: 0,
        expected_remaining_ms: 0,
      },
    ],
  };
}

export async function evaluateMakerUnwindKernel(
  input: MakerUnwindInput,
  configOverrides: Partial<MakerUnwindConfig> | undefined,
  deps: ExitKernelDeps = {},
): Promise<MakerUnwindVerdict> {
  const config = resolveMakerUnwindConfig(configOverrides);
  const args = makerUnwindKernelArgs(input, config);
  if (args === null) return makerUnwindFailSafeVerdict();
  const outcome = await runBloodKernelPrimary<MakerUnwindKernelDecision>({
    family: KERNEL_FAMILY.makerUnwind,
    args,
    schema: makerUnwindVerdictRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[maker-unwind] Blood maker-unwind unavailable (${outcome.code}: ${outcome.message}) — fail-safe: force taker exit (invalid-input) so no unwind is synthesized from a missing verdict`,
    );
    return makerUnwindFailSafeVerdict();
  }
  return makerUnwindVerdictOfDecision(outcome.value);
}

// ─── shortfall (settlement sale-impact guard, Phase 4 batch 9 primary) ─────

const SHORTFALL_ROW_NAME = "settlement-shortfall";
const U64_MAX = (1n << 64n) - 1n;

const shortfallRowSchema = z
  .array(z.object({ name: z.literal(SHORTFALL_ROW_NAME), blocked: z.boolean() }))
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined) throw new Error("Blood shortfall response has no row");
    return row.blocked;
  });

/**
 * Settlement sale-impact guard: the pure boolean `settlement_shortfall_blocks`
 * kernel of the `shortfall` family, evaluated as the PRIMARY computation
 * through the persistent Blood worker. The duplicated TypeScript BigInt
 * predicate was retired in Phase 4 batch 9; the committed fixture
 * `native/blood/fixtures/settlement-shortfall-cases.json` plus
 * `scripts/blood/parity.ts` (`shortfall`) are the frozen oracle.
 *
 * Failure policy (worker-absent, crash, timeout, malformed response, kernel
 * error, out-of-domain legs): FAIL CLOSED — the guard blocks the quoted sale.
 * A blocked quote steps the settlement down the dyadic probe ladder (½, ¼, ⅛)
 * and re-queues the remainder; the ⅛ dust floor is still sold when every chunk
 * breaches, so settlement keeps progressing in smaller, lower-impact pieces
 * instead of dumping the full position at an unverifiable price. Blocking
 * costs extra quote cycles and carries, never an unverified sale. Unpriceable
 * legs are the kernel's documented blind domain (zero sentinel, never blocks).
 */
interface ShortfallLegs {
  readonly spot: bigint;
  readonly quoted: bigint;
}

function projectShortfallLegs(input: {
  readonly spot: bigint | null;
  readonly quoted: bigint | null;
}): ShortfallLegs {
  if (input.spot === null || input.quoted === null) return { spot: 0n, quoted: 0n };
  return { spot: input.spot, quoted: input.quoted };
}

function shortfallDomainFailure(maxBpsInput: number, legs: ShortfallLegs): string | null {
  if (legs.spot < 0n || legs.quoted < 0n) return "rejected negative legs";
  if (!safeNonNeg(maxBpsInput)) return `rejected invalid maxBps=${String(maxBpsInput)}`;
  const safeMax = BigInt(Number.MAX_SAFE_INTEGER);
  const maxBps = BigInt(maxBpsInput);
  if (legs.spot > safeMax || legs.quoted > safeMax) {
    return "rejected legs outside the JSON-safe integer domain";
  }
  if (maxBps * legs.spot > U64_MAX) return "rejected legs outside the u64 domain";
  if (legs.spot > legs.quoted && (legs.spot - legs.quoted) * 10_000n > U64_MAX) {
    return "rejected legs outside the u64 domain";
  }
  return null;
}

export async function evaluateShortfallBlocksKernel(
  input: {
    readonly spot: bigint | null;
    readonly quoted: bigint | null;
    readonly maxBps: number;
  },
  deps: ExitKernelDeps = {},
): Promise<boolean> {
  const legs = projectShortfallLegs(input);
  const failure = shortfallDomainFailure(input.maxBps, legs);
  if (failure !== null) {
    logger.warn(
      `[shortfall] Blood shortfall guard ${failure} for ${deps.pool ?? "unknown"} — fail-closed: blocking quoted sale`,
    );
    return true;
  }
  const args: JsonValue = {
    cases: [
      {
        name: SHORTFALL_ROW_NAME,
        amount_atomic: 0,
        decimals: 0,
        input_price_usd: 0,
        out_amount_atomic: 0,
        sol_price_usd: 0,
        max_bps: input.maxBps,
        spot_fixed: Number(legs.spot),
        quoted_fixed: Number(legs.quoted),
        expectedBlocked: false,
      },
    ],
  };
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY.shortfall,
    args,
    schema: shortfallRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (outcome.ok) return outcome.value;
  logger.warn(
    `[shortfall] Blood shortfall guard unavailable (${outcome.code}: ${outcome.message}) for ${deps.pool ?? "unknown"} — fail-closed: blocking quoted sale`,
  );
  return true;
}
