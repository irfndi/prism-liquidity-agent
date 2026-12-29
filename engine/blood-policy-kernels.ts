/**
 * Blood-backed wiring for the policy / ops / companion guard kernel families.
 *
 * The policy-guards pre-entry gates (lane cap, supervised hold, rebalance
 * direction) are Blood primary (Phase 4 batch 10): they dispatch through
 * `runBloodKernelPrimary` regardless of the opt-in flags and carry no
 * TypeScript twin.
 *
 * The `token2022` raw-mint safety screen is Blood primary (Phase 4 batch 14):
 * it dispatches through the worker regardless of the opt-in flags and carries
 * no TypeScript twin (see `screenToken2022MintsKernel`). The `systemone`
 * promotion gate (cohort floor + promotion conjunction) is Blood primary
 * (Phase 4 batch 15) with the same no-twin primary dispatch. The
 * `companion-guard` chat command authorization is Blood primary (Phase 4
 * batch 13) with the same no-twin primary dispatch; the command-code and
 * config-key projection data stay TypeScript.
 *
 * The `tx-priority`, `strategy-guards` and `version-policy` families are
 * Blood-primary (Phase 4 batch 12): they always dispatch through the
 * persistent worker regardless of the opt-in worker/shadow flags and keep no
 * TypeScript twin, with each kernel's `fallback` encoding its documented
 * worker-unavailable failure policy.
 *
 * The remaining families dispatch through the persistent batched worker
 * (`PRISM_BLOOD_KERNEL_WORKER=1`) with the shadow comparison mode
 * (`PRISM_BLOOD_KERNEL_SHADOW=1`). With both flags off their existing
 * TypeScript kernels run unchanged; any worker error, timeout, unparseable
 * item, or shadow mismatch falls back to the TypeScript oracle. Native family
 * names match `native/blood/prism_kernels.blood` (`FAMILIES`) verbatim.
 */
import { z } from "zod";
import {
  runBloodKernelBatchWithFallback,
  runBloodKernelPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import {
  COMPANION_GUARD_VERDICT_CODES,
  projectCompanionCommandRequest,
  type CompanionCommandClass,
  type CompanionCommandRequest,
  type CompanionGuardDecision,
  type CompanionGuardVerdict,
} from "./companion-guard.js";
import type { RebalanceDirection } from "./rebalance-policy.js";
import { createLogger } from "./logger.js";
import type { ActionType, JsonValue } from "./types.js";
import { buildSystemOneReport, type SystemOneReportDecisions } from "./systemone-report.js";
import {
  decodeToken2022Mint,
  type Token2022MintProjection,
  type Token2022ScreenInput,
  type Token2022ScreenResult,
} from "./token2022-screen.js";
import type { VersionPolicyEvaluation } from "./version-policy.js";

const logger = createLogger("blood-policy-kernels");

const KERNEL_FAMILY = {
  policyGuards: "policy-guards",
  companionGuard: "companion-guard",
  walletReserve: "wallet-reserve",
  txPriority: "tx-priority",
  strategyGuards: "strategy-guards",
  systemone: "systemone",
  versionPolicy: "version-policy",
  token2022: "token2022",
} as const;

export interface PolicyKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

interface PolicyKernelItem<T> {
  readonly family: string;
  readonly args: JsonValue;
  readonly schema: z.ZodType<T>;
  readonly fallback: () => T;
  /**
   * Blood-primary family: dispatch through the worker regardless of the
   * opt-in worker/shadow flags, using `fallback` as the worker-absent failure
   * policy instead of a TypeScript oracle.
   */
  readonly primary?: boolean | undefined;
}

async function runPolicyKernelBatch<T extends readonly PolicyKernelItem<unknown>[]>(
  items: T,
  deps: PolicyKernelDeps = {},
): Promise<{ -readonly [K in keyof T]: T[K] extends PolicyKernelItem<infer U> ? U : never }> {
  const list: readonly PolicyKernelItem<unknown>[] = items;
  const results = await runBloodKernelBatchWithFallback(
    list.map((item) => ({
      family: item.family,
      args: item.args,
      schema: item.schema,
      fallback: item.fallback,
      primary: item.primary,
    })),
    { worker: deps.worker, env: deps.env, pool: deps.pool },
  );
  // SAFETY: runBloodKernelBatchWithFallback returns one parsed-or-fallback value per spec in order.
  return results as {
    -readonly [K in keyof T]: T[K] extends PolicyKernelItem<infer U> ? U : never;
  };
}

function safeInt(value: number): boolean {
  return Number.isSafeInteger(value);
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// ─── policy-guards ───────────────────────────────────────────────────────────

function policyGuardArgs(overrides: {
  readonly cooldownFloor?: JsonValue;
  readonly depthCap?: JsonValue;
  readonly laneCap?: JsonValue;
  readonly supervisedHold?: JsonValue;
  readonly rebalanceDirection?: JsonValue;
  readonly redistributionDue?: JsonValue;
  readonly entryRange?: JsonValue;
}): JsonValue {
  return {
    cooldown_floor: overrides.cooldownFloor ?? [],
    depth_cap: overrides.depthCap ?? [],
    lane_cap: overrides.laneCap ?? [],
    supervised_hold: overrides.supervisedHold ?? [],
    rebalance_direction: overrides.rebalanceDirection ?? [],
    redistribution_due: overrides.redistributionDue ?? [],
    entry_range: overrides.entryRange ?? [],
  };
}

const laneCapRowSchema = z
  .array(z.object({ family: z.literal("lane_cap"), name: z.string(), allows: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.allows ?? true);

/**
 * Normal-lane open-position cap (`lane_cap_allows`), Blood primary.
 * Failure policy: fail open (allow the ENTER) when the kernel is unavailable
 * or the inputs are out of domain; the global MAX_OPEN_POSITIONS and risk
 * gates still bound exposure, and a Blood outage must not freeze the lane.
 */
export async function laneCapAllowsKernel(
  openCount: number,
  cap: number,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  if (!safeNonNegInt(openCount) || !safeNonNegInt(cap)) {
    logger.warn(
      `[policy-guards] lane_cap_allows non-integer input (open=${String(openCount)}, cap=${String(cap)}) — fail-open: ENTER allowed`,
    );
    return true;
  }
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY.policyGuards,
    args: policyGuardArgs({
      laneCap: [
        { name: "policy-lane-cap", open_count: openCount, lane_cap: cap, expected_allows: true },
      ],
    }),
    schema: laneCapRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood lane_cap_allows unavailable (${outcome.code}: ${outcome.message}) — fail-open: ENTER allowed`,
    );
    return true;
  }
  return outcome.value;
}

const supervisedHoldRowSchema = z
  .array(z.object({ family: z.literal("supervised_hold"), name: z.string(), holds: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.holds ?? false);

/**
 * Supervised-mode approval hold (`should_hold_for_supervised_approval`), Blood
 * primary. Failure policy: fail open (do not hold) when the kernel is
 * unavailable; deterministic EXIT/HOLD decisions are never held, and the
 * gate's blocking shape follows the entry-gate convention.
 */
export async function shouldHoldForSupervisedApprovalKernel(
  mode: "autonomous" | "supervised",
  approvedApplied: boolean,
  action: ActionType,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY.policyGuards,
    args: policyGuardArgs({
      supervisedHold: [
        {
          name: "policy-supervised-hold",
          mode,
          approved_applied: approvedApplied,
          action,
          expected_holds: false,
        },
      ],
    }),
    schema: supervisedHoldRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood supervised_hold unavailable (${outcome.code}: ${outcome.message}) — fail-open: decision not held`,
    );
    return false;
  }
  return outcome.value;
}

const rebalanceDirectionRowSchema = z
  .array(z.object({ family: z.literal("rebalance_direction"), name: z.string(), ok: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.ok ?? true);

/**
 * Directional rebalance gate (`rebalance_direction_ok`), Blood primary.
 * Failure policy: fail open (allow the rebalance) when the kernel is
 * unavailable; rebalances are not a protective exit, so a Blood outage must
 * not freeze recovery paths.
 */
export async function rebalanceDirectionOkKernel(
  direction: RebalanceDirection,
  deltaBins: number,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  if (!Number.isFinite(deltaBins)) {
    logger.warn(
      `[policy-guards] rebalance_direction_ok non-finite delta (${String(deltaBins)}) — fail-open: rebalance allowed`,
    );
    return true;
  }
  // The kernel decision depends only on the sign of the delta; an odd-width
  // pair of bin centers yields a half-bin delta, projected to its exact sign.
  const deltaProjection = Number.isSafeInteger(deltaBins) ? deltaBins : Math.sign(deltaBins);
  const outcome = await runBloodKernelPrimary<boolean>({
    family: KERNEL_FAMILY.policyGuards,
    args: policyGuardArgs({
      rebalanceDirection: [
        {
          name: "policy-rebalance-direction",
          direction,
          delta_bins: deltaProjection,
          expected_ok: true,
        },
      ],
    }),
    schema: rebalanceDirectionRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[policy-guards] Blood rebalance_direction_ok unavailable (${outcome.code}: ${outcome.message}) — fail-open: rebalance allowed`,
    );
    return true;
  }
  return outcome.value;
}

// ─── companion-guard ─────────────────────────────────────────────────────────

const companionGuardRowSchema = z
  .array(z.object({ name: z.string(), verdict: z.number().int().min(0).max(7) }))
  .length(1)
  .transform((rows) => rows[0]?.verdict ?? 7);

function companionVerdictFromCode(code: number): CompanionGuardVerdict {
  switch (code) {
    case COMPANION_GUARD_VERDICT_CODES["allowed-read"]:
      return "allowed-read";
    case COMPANION_GUARD_VERDICT_CODES["allowed-mutation"]:
      return "allowed-mutation";
    case COMPANION_GUARD_VERDICT_CODES["confirmation-required"]:
      return "confirmation-required";
    case COMPANION_GUARD_VERDICT_CODES["unallowlisted-chat"]:
      return "unallowlisted-chat";
    case COMPANION_GUARD_VERDICT_CODES["mutations-disabled"]:
      return "mutations-disabled";
    case COMPANION_GUARD_VERDICT_CODES["sensitive-key-blocked"]:
      return "sensitive-key-blocked";
    case COMPANION_GUARD_VERDICT_CODES["confirmation-expired"]:
      return "confirmation-expired";
    default:
      return "unknown-command";
  }
}

function companionCommandClass(commandCode: number): CompanionCommandClass | null {
  if (!Number.isInteger(commandCode)) return null;
  if (commandCode >= 1 && commandCode <= 8) return "read";
  if (commandCode >= 9 && commandCode <= 15) return "mutation";
  return null;
}

function companionDecisionFromVerdict(
  verdict: CompanionGuardVerdict,
  commandCode: number,
): CompanionGuardDecision {
  return {
    verdict,
    code: COMPANION_GUARD_VERDICT_CODES[verdict],
    allowed: verdict === "allowed-read" || verdict === "allowed-mutation",
    requiresConfirmation: verdict === "confirmation-required",
    commandClass: companionCommandClass(commandCode),
  };
}

/**
 * Worker-unavailable failure policy for the companion command guard: fail
 * CLOSED (deny). Chat is untrusted input and reads are authorization-gated
 * too, so a guard that cannot be evaluated must never allow a read, a
 * mutation, or start a confirmation prompt; it denies as an unknown command.
 */
const COMPANION_GUARD_FAILURE_CODE = COMPANION_GUARD_VERDICT_CODES["unknown-command"];

/**
 * Blood-primary companion chat command guard. Projects the frozen command
 * code, config-key class, chat allowlist and confirmation timings and
 * dispatches the `companion-guard` kernel regardless of the opt-in
 * worker/shadow flags, with no TypeScript twin.
 */
// oxlint-disable-next-line complexity -- kernel projection guards + batch dispatch
export async function authorizeCompanionCommandKernel(
  request: CompanionCommandRequest,
  deps: PolicyKernelDeps = {},
): Promise<CompanionGuardDecision> {
  const projection = projectCompanionCommandRequest(request);
  if (!safeInt(projection.commandCode)) {
    return companionDecisionFromVerdict(
      companionVerdictFromCode(COMPANION_GUARD_FAILURE_CODE),
      projection.commandCode,
    );
  }
  const args: JsonValue = {
    cases: [
      {
        name: "companion-guard",
        chat_allowlisted: projection.chatAllowlisted,
        command_code: projection.commandCode,
        mutations_enabled: projection.mutationsEnabled,
        sensitive_key: projection.sensitiveKey,
        confirmed: projection.confirmed,
        now_ms: projection.nowMs,
        expires_at_ms: projection.expiresAtMs,
        ttl_ms: projection.ttlMs,
        expected_code: 0,
      },
    ],
  };
  const [verdictCode] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.companionGuard,
        args,
        schema: companionGuardRowSchema,
        fallback: () => COMPANION_GUARD_FAILURE_CODE,
        primary: true,
      },
    ] as const,
    deps,
  );
  return companionDecisionFromVerdict(
    companionVerdictFromCode(verdictCode),
    projection.commandCode,
  );
}

// wallet-reserve primary dispatch lives in engine/wallet-reserve-kernels.ts
export {
  estimateEntrySolLamportsKernel,
  evaluatePerPoolAllocationKernel,
  prepareProposalWalletReserveKernel,
  resolveRiskWalletReserveKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
  WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "./wallet-reserve-kernels.js";

// ─── tx-priority ─────────────────────────────────────────────────────────────

export interface CappedPriorityFeeKernelParams {
  readonly computeUnitLimit: number;
  readonly microLamports: number;
  readonly maxFeeLamports?: number | undefined;
  readonly isExit?: boolean | undefined;
  readonly exitMicroLamports?: number | undefined;
}

const txPriorityRowSchema = z
  .array(
    z.object({
      name: z.string(),
      micro_lamports: z.number().int(),
      lamports: z.number().int(),
    }),
  )
  .length(1)
  .transform((rows) => ({
    microLamports: rows[0]?.micro_lamports ?? 0,
    lamports: rows[0]?.lamports ?? 0,
  }));

function boundedPositiveIntegerKernel(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const floored = Math.floor(value);
  if (floored <= 0) return null;
  return Math.min(floored, Number.MAX_SAFE_INTEGER);
}

interface ClampedTxPriority {
  readonly microLamports: number;
  readonly lamports: number;
}

/**
 * Worker-unavailable failure policy for the priority-fee clamp: fail SAFE to
 * a zero fee. Priority fees are an optimization, never a spend requirement:
 * zero adds no instruction (or replaces a stale dynamic price with an explicit
 * zero), so the hard lamport cap can never be exceeded while the transaction
 * still submits.
 */
function txPriorityFailurePolicy(): ClampedTxPriority {
  return { microLamports: 0, lamports: 0 };
}

/**
 * Blood-primary capped priority-fee selection input. Dispatches the
 * `tx-priority` kernel regardless of the opt-in worker/shadow flags; a worker
 * outage, malformed response, or unrepresentable input applies
 * `txPriorityFailurePolicy` (zero fee).
 */
export async function clampedPriorityFeeKernel(
  params: CappedPriorityFeeKernelParams,
  deps: PolicyKernelDeps = {},
): Promise<ClampedTxPriority> {
  const computeUnitLimit = boundedPositiveIntegerKernel(params.computeUnitLimit);
  const maxFeeLamports = boundedPositiveIntegerKernel(params.maxFeeLamports ?? 100_000);
  const exitFee = boundedPositiveIntegerKernel(params.exitMicroLamports);
  const requested =
    params.isExit === true && exitFee !== null
      ? exitFee
      : boundedPositiveIntegerKernel(params.microLamports);
  if (
    computeUnitLimit === null ||
    maxFeeLamports === null ||
    requested === null ||
    BigInt(maxFeeLamports) * 1_000_000n > (1n << 64n) - 1n
  ) {
    return txPriorityFailurePolicy();
  }
  const args: JsonValue = {
    cases: [
      {
        name: "tx-priority",
        cu_limit: computeUnitLimit,
        max_fee: maxFeeLamports,
        requested,
        expected_micro_lamports: 0,
        expected_lamports: 0,
      },
    ],
  };
  const [result] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.txPriority,
        args,
        schema: txPriorityRowSchema,
        fallback: txPriorityFailurePolicy,
        primary: true,
      },
    ] as const,
    deps,
  );
  return result;
}

// ─── strategy-guards ─────────────────────────────────────────────────────────

const strategyGuardRowSchema = z
  .array(z.object({ family: z.string(), name: z.string(), verdict: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.verdict ?? false);

function strategyGuardArgs(overrides: {
  readonly drift?: JsonValue;
  readonly feeKnown?: JsonValue;
  readonly accrual?: JsonValue;
}): JsonValue {
  return {
    drift: overrides.drift ?? [],
    fee_known: overrides.feeKnown ?? [],
    accrual: overrides.accrual ?? [],
  };
}

/**
 * Worker-unavailable failure policy for the drift ENTER hard-floor gate:
 * fail CLOSED (reject). An ENTER is irreversible spend, so an unavailable
 * momentum-floor check must not silently admit a pool; the deterministic
 * facts-based drift gate stays active independently.
 */
function driftGateFailurePolicy(): boolean {
  return true;
}

/**
 * Blood-primary `[drift-gate]` ENTER hard-floor predicate. Dispatches the
 * `strategy-guards` `drift_rejects` kernel regardless of the opt-in
 * worker/shadow flags; an unavailable worker or unrepresentable (non-safe
 * integer / positive-floor) input applies `driftGateFailurePolicy`.
 */
export async function driftGateRejectedKernel(
  netDriftBins: number,
  maxNegativeDriftBins: number,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  if (!safeInt(netDriftBins) || !safeInt(maxNegativeDriftBins) || maxNegativeDriftBins > 0) {
    return driftGateFailurePolicy();
  }
  const args = strategyGuardArgs({
    drift: [
      {
        name: "strategy-drift",
        neg: netDriftBins < 0,
        mag: Math.abs(netDriftBins),
        floor_mag: -maxNegativeDriftBins,
        expected_rejects: false,
      },
    ],
  });
  const [rejects] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.strategyGuards,
        args,
        schema: strategyGuardRowSchema,
        fallback: driftGateFailurePolicy,
        primary: true,
      },
    ] as const,
    deps,
  );
  return rejects;
}

/**
 * Blood-primary `[paper-fee-accrual]` predicate. Worker-unavailable failure
 * policy: fail CLOSED to no accrual — never book paper fee income without the
 * verified provenance decision.
 */
export async function paperFeeAccrualAllowedKernel(
  paperTrading: boolean,
  positionPubKey: string | null | undefined,
  statsSource: string | null | undefined,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const args = strategyGuardArgs({
    accrual: [
      {
        name: "strategy-accrual",
        paper: paperTrading,
        onchain: positionPubKey != null,
        datapi: statsSource === "datapi",
        expected_allowed: false,
      },
    ],
  });
  const [allowed] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.strategyGuards,
        args,
        schema: strategyGuardRowSchema,
        fallback: () => false,
        primary: true,
      },
    ] as const,
    deps,
  );
  return allowed;
}

const FEE_KNOWN_PROVENANCES = new Set(["datapi", "geckoterminal", "heuristic", "unknown"]);

/**
 * Blood-primary measured-fee provenance flag (`strategy-guards` `fee_known`):
 * true only for the Data API source. Worker-unavailable failure policy: fail
 * CLOSED to false (unmeasured) — an unverified provenance never counts as a
 * measured fee source, so modeled ratios get no vote.
 */
export async function feeKnownKernel(
  provenance: string | null | undefined,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const source =
    provenance != null && FEE_KNOWN_PROVENANCES.has(provenance) ? provenance : "unknown";
  const args = strategyGuardArgs({
    feeKnown: [{ name: "strategy-fee-known", provenance: source, expected_known: false }],
  });
  const [known] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.strategyGuards,
        args,
        schema: strategyGuardRowSchema,
        fallback: () => false,
        primary: true,
      },
    ] as const,
    deps,
  );
  return known;
}

// ─── systemone ───────────────────────────────────────────────────────────────

interface SystemOnePromotionKernelInput {
  readonly total: number;
  readonly high: number;
  readonly low: number;
  readonly minSamples: number;
  readonly avgPnlLift: boolean;
  readonly positiveHighAvgPnl: boolean;
  readonly winRateNonNegative: boolean;
  readonly profitFactorLift: boolean;
  readonly calibrationAvailable: boolean;
  readonly brierBeatsBaseRate: boolean;
  readonly singleProviderModel: boolean;
}

/**
 * Worker-unavailable failure policy for the System One promotion gate, per
 * gate:
 * - `systemone_cohort_floor`: fail CONSERVATIVE with an unattainable floor
 *   (`Number.MAX_SAFE_INTEGER`), so both cohorts can never clear it and
 *   `perCohortMinSamples` stays false instead of lowering the bar.
 * - `systemone_promotion_ready`: fail CLOSED (`false`), so an unverified
 *   gate never promotes System One, matching "promote only when every check
 *   holds".
 */
const SYSTEMONE_FAILURE_DECISIONS: SystemOneReportDecisions = {
  cohortFloor: Number.MAX_SAFE_INTEGER,
  promotionReady: false,
};

const systemOneRowsSchema = z
  .array(
    z.object({
      family: z.enum(["systemone_floor", "systemone_promotion"]),
      name: z.string(),
      verdict: z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.boolean()]),
    }),
  )
  .transform((rows, ctx) => {
    const floorRow = rows.find((row) => row.family === "systemone_floor");
    const promotionRow = rows.find((row) => row.family === "systemone_promotion");
    if (
      floorRow === undefined ||
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- schema union carries the family-specific verdict types.
      typeof floorRow.verdict !== "number" ||
      promotionRow === undefined ||
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- schema union carries the family-specific verdict types.
      typeof promotionRow.verdict !== "boolean"
    ) {
      ctx.addIssue({
        code: "custom",
        message: "missing systemone_floor/systemone_promotion rows",
      });
      return z.NEVER;
    }
    return {
      cohortFloor: floorRow.verdict,
      promotionReady: promotionRow.verdict,
    } satisfies SystemOneReportDecisions;
  });

async function resolveSystemOneReportDecisionsKernel(
  input: {
    readonly minSamples: number;
    readonly promotion: Omit<SystemOnePromotionKernelInput, "minSamples">;
  },
  deps: PolicyKernelDeps = {},
): Promise<SystemOneReportDecisions> {
  if (
    !safeNonNegInt(input.minSamples) ||
    !safeNonNegInt(input.promotion.total) ||
    !safeNonNegInt(input.promotion.high) ||
    !safeNonNegInt(input.promotion.low)
  ) {
    logger.warn(
      "[systemone] promotion gate received non-integer input — fail-closed: promotion not ready, cohort floor unattainable",
    );
    return SYSTEMONE_FAILURE_DECISIONS;
  }
  const args: JsonValue = {
    floor: [
      {
        name: "report-floor",
        min_samples: input.minSamples,
        expected_floor: 0,
      },
    ],
    promotion: [
      {
        name: "report-promotion",
        total: input.promotion.total,
        high: input.promotion.high,
        low: input.promotion.low,
        min_samples: input.minSamples,
        avg_lift: input.promotion.avgPnlLift,
        high_avg_pos: input.promotion.positiveHighAvgPnl,
        win_rate_nonneg: input.promotion.winRateNonNegative,
        pf_lift: input.promotion.profitFactorLift,
        calibration: input.promotion.calibrationAvailable,
        brier_beats: input.promotion.brierBeatsBaseRate,
        single_provider: input.promotion.singleProviderModel,
        expected_ready: false,
      },
    ],
  };
  const outcome = await runBloodKernelPrimary<SystemOneReportDecisions>({
    family: KERNEL_FAMILY.systemone,
    args,
    schema: systemOneRowsSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[systemone] Blood promotion gate unavailable (${outcome.code}: ${outcome.message}) — fail-closed: promotion not ready, cohort floor unattainable`,
    );
    return SYSTEMONE_FAILURE_DECISIONS;
  }
  return outcome.value;
}

export async function buildSystemOneReportKernel(
  rows: Parameters<typeof buildSystemOneReport>[0],
  options: Parameters<typeof buildSystemOneReport>[1],
  deps: PolicyKernelDeps = {},
): Promise<ReturnType<typeof buildSystemOneReport>> {
  let captured: SystemOnePromotionKernelInput | null = null;
  buildSystemOneReport(
    rows,
    {
      ...options,
      capturePromotionInputs: (input) => {
        captured = input;
      },
    },
    SYSTEMONE_FAILURE_DECISIONS,
  );
  if (captured === null) return buildSystemOneReport(rows, options, SYSTEMONE_FAILURE_DECISIONS);
  // SAFETY: the sync capture callback wrote captured when it was non-null; the check above proves it.
  const input = captured as SystemOnePromotionKernelInput;
  const decisions = await resolveSystemOneReportDecisionsKernel(
    {
      minSamples: input.minSamples,
      promotion: {
        total: input.total,
        high: input.high,
        low: input.low,
        avgPnlLift: input.avgPnlLift,
        positiveHighAvgPnl: input.positiveHighAvgPnl,
        winRateNonNegative: input.winRateNonNegative,
        profitFactorLift: input.profitFactorLift,
        calibrationAvailable: input.calibrationAvailable,
        brierBeatsBaseRate: input.brierBeatsBaseRate,
        singleProviderModel: input.singleProviderModel,
      },
    },
    deps,
  );
  return buildSystemOneReport(rows, options, decisions);
}

// ─── version-policy ──────────────────────────────────────────────────────────

function versionPolicyActionCode(action: string): number {
  switch (action) {
    case "ENTER":
      return 1;
    case "EXIT":
      return 2;
    case "REBALANCE":
      return 3;
    case "HOLD":
      return 4;
    case "SETTLEMENT":
      return 5;
    case "CLAIM":
      return 6;
    case "RECONCILE":
      return 7;
    case "CLOSE":
      return 8;
    default:
      return 0;
  }
}

const versionPolicyBatchSchema = z
  .array(
    z.object({
      family: z.enum(["blocks_action", "blocks_enter"]),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const action = rows.find((row) => row.family === "blocks_action")?.verdict ?? false;
    const enter = rows.find((row) => row.family === "blocks_enter")?.verdict ?? false;
    return { action, enter };
  });

/**
 * Blood-primary version-policy ENTER-only action gate. Dispatches the
 * `version-policy` `blocks_enter` state conjunction (when the evaluation
 * carries its projected state flags) and `blocks_action` kernel in one batch
 * regardless of the opt-in worker or shadow flags. Worker-unavailable failure
 * policy: fail OPEN (do not block ENTER), matching the module's documented
 * trust model that no policy verification outage may halt trading; only ENTER
 * can ever be blocked.
 */
export async function versionPolicyBlocksActionKernel(
  action: string,
  evaluation: Pick<VersionPolicyEvaluation, "blocksEnter" | "enterGate">,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const actionCode = versionPolicyActionCode(action);
  const gate = evaluation.enterGate;
  const args: JsonValue = {
    blocks_action: [
      {
        name: "version-action",
        action,
        action_code: actionCode,
        blocks_enter: evaluation.blocksEnter === true,
        expected_blocked: false,
      },
    ],
    blocks_enter:
      gate === undefined
        ? []
        : [
            {
              name: "version-enter-state",
              enabled: gate.enabled,
              override_flag: gate.override,
              valid: gate.valid,
              fresh: gate.fresh,
              verified: gate.verified,
              in_grace: gate.inGrace,
              version_below: gate.versionBelow,
              expected_blocks_enter: false,
            },
          ],
  };
  const [result] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.versionPolicy,
        args,
        schema: versionPolicyBatchSchema,
        fallback: () => ({ action: false, enter: false }),
        primary: true,
      },
    ] as const,
    deps,
  );
  if (
    gate !== undefined &&
    result.action !== evaluation.blocksEnter &&
    result.enter !== evaluation.blocksEnter
  ) {
    logger.warn(
      `[version-policy] Blood blocks_enter/blocks_action mismatch (enter=${String(result.enter)}, action=${String(result.action)}) — keeping the action verdict`,
    );
  }
  return gate === undefined ? result.action : result.enter && actionCode === 1;
}

// ─── token2022 (raw-mint safety screen, Phase 4 batch 14 primary) ───────────

type Token2022MintInput = Token2022ScreenInput;

function token2022TerminalResult(
  projection: Token2022MintProjection,
): Token2022ScreenResult | null {
  if (projection.terminal === null) return null;
  return {
    decodable: projection.terminal.decodable,
    safe: projection.terminal.safe,
    program: projection.program,
    mintAuthority: projection.mintAuthority,
    freezeAuthority: projection.freezeAuthority,
    transferFeeEnabled: projection.transferFeeEnabled,
    rejectReasons: projection.terminal.rejectReasons,
    extensions: projection.extensions,
  };
}

/**
 * Worker-absent failure policy for the Token-2022 safety screen: FAIL CLOSED.
 * No mint is declared safe without a kernel verdict, and the unavailable
 * verdict is carried through the existing "screen decode failed" channel so the
 * adapter reports a transient failure (live ENTER fails closed, paper skips,
 * nothing is persisted to the universe safety-exclusion ledger) instead of
 * permanently excluding healthy mints or admitting an unvetted one.
 */
function token2022UnavailableResult(
  projection: Token2022MintProjection,
  code: string,
  message: string,
): Token2022ScreenResult {
  return {
    decodable: false,
    safe: false,
    program: projection.program,
    mintAuthority: projection.mintAuthority,
    freezeAuthority: projection.freezeAuthority,
    transferFeeEnabled: projection.transferFeeEnabled,
    rejectReasons: [
      `Token-2022 safety screen kernel unavailable (${code}: ${message}) — failing closed`,
    ],
    extensions: projection.extensions,
  };
}

const token2022BatchSchema = z
  .array(
    z.object({
      family: z.enum(["entry", "tlv", "screen"]),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) out[`${row.family}:${row.name}`] = row.verdict;
    return out;
  });

interface Token2022PendingMint {
  readonly index: number;
  readonly projection: Token2022MintProjection;
}

interface Token2022KernelArgs {
  readonly entries: JsonValue[];
  readonly tlv: JsonValue[];
  readonly screen: JsonValue[];
}

function token2022KernelArgs(pending: ReadonlyArray<Token2022PendingMint>): Token2022KernelArgs {
  const entries: JsonValue[] = [];
  const tlv: JsonValue[] = [];
  const screen: JsonValue[] = [];
  for (const { index, projection } of pending) {
    projection.entries.forEach((entry, entryIndex) => {
      entries.push({
        name: `mint-${index}-entry-${entryIndex}`,
        kind: entry.kind,
        config_unsafe: entry.configUnsafe,
        allow_transfer_fee: projection.allowTransferFee,
        expected_rejects: false,
      });
    });
    tlv.push({
      name: `mint-${index}`,
      entries: projection.entries.map((entry) => ({
        kind: entry.kind,
        config_unsafe: entry.configUnsafe,
      })),
      allow_transfer_fee: projection.allowTransferFee,
      expected_rejects: false,
    });
    screen.push({
      name: `mint-${index}`,
      decodable: true,
      entries: projection.entries.map((entry) => ({
        kind: entry.kind,
        config_unsafe: entry.configUnsafe,
      })),
      allow_transfer_fee: projection.allowTransferFee,
      expected_safe: false,
    });
  }
  return { entries, tlv, screen };
}

function token2022ScreenFromVerdicts(
  index: number,
  projection: Token2022MintProjection,
  verdicts: Readonly<Record<string, boolean>>,
  pool: string,
): Token2022ScreenResult {
  const safe = verdicts[`screen:mint-${index}`];
  if (safe === undefined) {
    logger.warn(
      `[token2022] Blood screen kernel returned no verdict (${pool}) — fail-closed: mint unsafe`,
    );
    return token2022UnavailableResult(projection, "no_verdict", "kernel returned no screen row");
  }
  const tlvRejects = verdicts[`tlv:mint-${index}`];
  if (tlvRejects === undefined) {
    logger.warn(
      `[token2022] Blood tlv kernel returned no verdict (${pool}) — fail-closed: mint unsafe`,
    );
    return token2022UnavailableResult(
      projection,
      "malformed_result",
      "kernel returned a partial entry verdict set",
    );
  }
  const rejectReasons: string[] = [];
  for (const [entryIndex, entry] of projection.entries.entries()) {
    const rejected = verdicts[`entry:mint-${index}-entry-${entryIndex}`];
    if (rejected === undefined) {
      logger.warn(
        `[token2022] Blood screen kernel returned a partial entry verdict set (${pool}) — fail-closed: mint unsafe`,
      );
      return token2022UnavailableResult(
        projection,
        "malformed_result",
        "kernel returned a partial entry verdict set",
      );
    }
    if (rejected) rejectReasons.push(...entry.rejectReasons);
  }
  const verdictSafe = safe && !tlvRejects;
  return {
    decodable: true,
    safe: verdictSafe,
    program: projection.program,
    mintAuthority: projection.mintAuthority,
    freezeAuthority: projection.freezeAuthority,
    transferFeeEnabled: projection.transferFeeEnabled,
    rejectReasons: verdictSafe
      ? []
      : rejectReasons.length > 0
        ? rejectReasons
        : ["Token-2022 mint failed the safety screen"],
    extensions: projection.extensions,
  };
}

export async function screenToken2022MintsKernel(
  inputs: ReadonlyArray<Token2022MintInput>,
  deps: PolicyKernelDeps = {},
): Promise<Token2022ScreenResult[]> {
  const projections = inputs.map((input) => decodeToken2022Mint(input));
  const results: Array<Token2022ScreenResult | undefined> = projections.map(
    (projection) => token2022TerminalResult(projection) ?? undefined,
  );
  const pending: Token2022PendingMint[] = [];
  projections.forEach((projection, index) => {
    if (projection.terminal === null) pending.push({ index, projection });
  });
  if (pending.length > 0) {
    const kernelArgs = token2022KernelArgs(pending);
    const [verdicts] = await runPolicyKernelBatch(
      [
        {
          family: KERNEL_FAMILY.token2022,
          args: { entries: kernelArgs.entries, tlv: kernelArgs.tlv, screen: kernelArgs.screen },
          schema: token2022BatchSchema,
          fallback: (): Record<string, boolean> => ({}),
          primary: true,
        },
      ] as const,
      deps,
    );
    for (const { index, projection } of pending) {
      results[index] = token2022ScreenFromVerdicts(
        index,
        projection,
        verdicts,
        deps.pool ?? "unknown",
      );
    }
  }
  return results.map(
    (result, index) =>
      result ??
      token2022UnavailableResult(projections[index]!, "no_result", "screen result missing"),
  );
}

export async function screenToken2022MintKernel(
  input: Token2022MintInput,
  deps: PolicyKernelDeps = {},
): Promise<Token2022ScreenResult> {
  const [result] = await screenToken2022MintsKernel([input], deps);
  return (
    result ??
    token2022UnavailableResult(decodeToken2022Mint(input), "no_result", "screen result missing")
  );
}
