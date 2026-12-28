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
 * (Phase 4 batch 15) with the same no-twin primary dispatch.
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
  authorizeCompanionCommand,
  classifyCompanionConfigKey,
  companionCommandCode,
  COMPANION_GUARD_VERDICT_CODES,
  type CompanionCommandRequest,
  type CompanionGuardDecision,
  type CompanionGuardVerdict,
} from "./companion-guard.js";
import { microUsdToUsd, usdToMicroUsd } from "./fixed-usd.js";
import { estimateEntrySolLamports } from "./entry-sol-budget.js";
import { MIN_SOL_FOR_ENTRY_LAMPORTS, SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS } from "./constants.js";
import type { RebalanceDirection } from "./rebalance-policy.js";
import { createLogger } from "./logger.js";
import {
  allocationHeadroomUsd,
  evaluatePerPoolAllocation,
  portfolioDrawdownExceeded,
  withinAllocationCap,
  type PerPoolAllocationResult,
} from "./risk-service.js";
import type { RiskWalletReserveOverrides } from "./contracts/strategy-and-risk.js";
import type { ActionType, JsonValue } from "./types.js";
import { driftGateRejected } from "./strategy-service.js";
import { buildSystemOneReport, type SystemOneReportDecisions } from "./systemone-report.js";
import {
  decodeToken2022Mint,
  type Token2022MintProjection,
  type Token2022ScreenInput,
  type Token2022ScreenResult,
} from "./token2022-screen.js";
import { versionPolicyBlocksAction, type VersionPolicyEvaluation } from "./version-policy.js";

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

function microOrNull(value: bigint | null): number | null {
  if (value === null || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function ppmOrNull(pct: number): number | null {
  if (!Number.isFinite(pct) || pct < 0) return null;
  const ppm = Math.round(pct * 1_000_000);
  return safeNonNegInt(ppm) && ppm / 1_000_000 === pct ? ppm : null;
}

function exactMicroOrNull(value: number): number | null {
  const micro = usdToMicroUsd(value);
  const numberMicro = microOrNull(micro);
  if (numberMicro === null) return null;
  return microUsdToUsd(BigInt(numberMicro)) === value ? numberMicro : null;
}

// ─── policy-guards ───────────────────────────────────────────────────────────

function policyGuardArgs(overrides: {
  readonly cooldownFloor?: JsonValue;
  readonly laneCap?: JsonValue;
  readonly supervisedHold?: JsonValue;
  readonly rebalanceDirection?: JsonValue;
}): JsonValue {
  return {
    cooldown_floor: overrides.cooldownFloor ?? [],
    depth_cap: [],
    lane_cap: overrides.laneCap ?? [],
    supervised_hold: overrides.supervisedHold ?? [],
    rebalance_direction: overrides.rebalanceDirection ?? [],
    redistribution_due: [],
    entry_range: [],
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
  .array(z.object({ name: z.string(), verdict: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]?.verdict ?? 0);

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

function companionCommandClass(commandCode: number): "read" | "mutation" | null {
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

// oxlint-disable-next-line complexity -- kernel projection guards + batch dispatch
export async function authorizeCompanionCommandKernel(
  request: CompanionCommandRequest,
  deps: PolicyKernelDeps = {},
): Promise<CompanionGuardDecision> {
  const fallback = authorizeCompanionCommand(request);
  const chatAllowlisted =
    request.chatId.trim().length > 0 && request.allowlistedChatIds.includes(request.chatId);
  const commandCode = companionCommandCode(request.command);
  const sensitiveKey =
    request.command === "config-set" &&
    request.configKey !== null &&
    request.configKey !== undefined &&
    classifyCompanionConfigKey(request.configKey) === "blocked-sensitive";
  const expiresRaw = request.expiresAtMs ?? Number.NaN;
  const ttlRaw = request.ttlMs ?? Number.NaN;
  const timingFresh = safeInt(request.nowMs) && safeInt(expiresRaw) && safeInt(ttlRaw);
  const nowMs = safeInt(request.nowMs) ? request.nowMs : 0;
  const expiresAtMs = timingFresh ? expiresRaw : 0;
  const ttlMs = timingFresh ? ttlRaw : 0;
  if (!safeInt(commandCode)) {
    return fallback;
  }
  const args: JsonValue = {
    cases: [
      {
        name: "companion-guard",
        chat_allowlisted: chatAllowlisted,
        command_code: commandCode,
        mutations_enabled: request.mutationsEnabled,
        sensitive_key: sensitiveKey,
        confirmed: request.confirmed === true,
        now_ms: nowMs,
        expires_at_ms: expiresAtMs,
        ttl_ms: ttlMs,
        expected_code: fallback.code,
      },
    ],
  };
  const [verdictCode] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.companionGuard,
        args,
        schema: companionGuardRowSchema,
        fallback: () => fallback.code,
      },
    ] as const,
    deps,
  );
  return companionDecisionFromVerdict(companionVerdictFromCode(verdictCode), commandCode);
}

// ─── wallet-reserve ──────────────────────────────────────────────────────────

const walletReserveOutputRowSchema = z.object({
  name: z.string(),
  drawdown_blocks: z.boolean(),
  within_cap: z.boolean(),
  cap_micro: z.number().int(),
  headroom_micro: z.number().int(),
  lamports: z.string(),
  entry_lamports: z.string(),
  entry_fits: z.boolean(),
  alloc_ok: z.boolean(),
  alloc_adjusted_micro: z.number().int(),
  size_verdict: z.number().int(),
  size_adjusted_micro: z.number().int(),
});

interface WalletReserveRowInput {
  readonly name: string;
  readonly portfolioMicro?: number;
  readonly lossMicro?: number;
  readonly drawdownPpm?: number;
  readonly sizeMicro?: number;
  readonly exposureMicro?: number;
  readonly allocationPpm?: number;
  readonly usdMicro?: number;
  readonly solPriceMicro?: number;
  readonly entrySizeMicro?: number;
  readonly entrySolPriceMicro?: number;
  readonly solFunded?: boolean;
  readonly poolHasSolLeg?: boolean;
  readonly minEntryLamports?: number;
  readonly wrapLamports?: number;
  readonly freeSolLamports?: number;
  readonly floorMicro?: number;
  readonly poolCount?: number;
  readonly maxPerPool?: number;
  readonly totalOpen?: number;
  readonly maxOpen?: number;
  readonly gateMode?: number;
}

// oxlint-disable-next-line complexity -- full fixture row projection
function walletReserveRow(input: WalletReserveRowInput): JsonValue {
  return {
    name: input.name,
    portfolio_micro: input.portfolioMicro ?? 0,
    loss_micro: input.lossMicro ?? 0,
    drawdown_ppm: input.drawdownPpm ?? 0,
    size_micro: input.sizeMicro ?? 0,
    exposure_micro: input.exposureMicro ?? 0,
    allocation_ppm: input.allocationPpm ?? 0,
    usd_micro: input.usdMicro ?? 0,
    sol_price_micro: input.solPriceMicro ?? 0,
    entry_size_micro: input.entrySizeMicro ?? 0,
    entry_sol_price_micro: input.entrySolPriceMicro ?? 0,
    sol_funded: input.solFunded ?? false,
    pool_has_sol_leg: input.poolHasSolLeg ?? false,
    min_entry_lamports: input.minEntryLamports ?? 0,
    wrap_lamports: input.wrapLamports ?? 0,
    free_sol_lamports: input.freeSolLamports ?? 0,
    floor_micro: input.floorMicro ?? 0,
    pool_count: input.poolCount ?? 0,
    max_per_pool: input.maxPerPool ?? 0,
    total_open: input.totalOpen ?? 0,
    max_open: input.maxOpen ?? 0,
    gate_mode: input.gateMode ?? 0,
    expected_drawdown_blocks: false,
    expected_within_cap: false,
    expected_cap_micro: 0,
    expected_headroom_micro: 0,
    expected_lamports: "0",
    expected_entry_lamports: "0",
    expected_entry_fits: false,
    expected_alloc_ok: false,
    expected_alloc_adjusted_micro: 0,
    expected_size_verdict: 0,
    expected_size_adjusted_micro: 0,
  };
}

const walletReserveRowsSchema = z.array(walletReserveOutputRowSchema);

// oxlint-disable-next-line complexity -- host quantization guards + batch dispatch
export async function estimateEntrySolLamportsKernel(
  input: {
    readonly positionSizeUsd: number;
    readonly solPriceUsd: number;
    readonly poolHasSolLeg: boolean;
    readonly solFunded: boolean;
    readonly minEntryLamports?: bigint | undefined;
    readonly wrapBufferLamports?: bigint | undefined;
  },
  deps: PolicyKernelDeps = {},
): Promise<bigint> {
  const fallback = estimateEntrySolLamports(input);
  const sizeMicro = microOrNull(usdToMicroUsd(input.positionSizeUsd));
  const solMicro = microOrNull(usdToMicroUsd(input.solPriceUsd));
  const minEntry = input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS;
  const wrap = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  if (
    sizeMicro === null ||
    solMicro === null ||
    solMicro <= 0 ||
    minEntry < 0n ||
    minEntry > BigInt(Number.MAX_SAFE_INTEGER) ||
    wrap < 0n ||
    wrap > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return fallback;
  }
  const args: JsonValue = {
    cases: [
      walletReserveRow({
        name: "entry-sol",
        entrySizeMicro: sizeMicro,
        entrySolPriceMicro: solMicro,
        solFunded: input.solFunded,
        poolHasSolLeg: input.poolHasSolLeg,
        minEntryLamports: Number(minEntry),
        wrapLamports: Number(wrap),
      }),
    ],
  };
  const [lamportsText] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.walletReserve,
        args,
        schema: walletReserveRowsSchema.transform((rows) => rows[0]?.entry_lamports ?? "0"),
        fallback: () => fallback.toString(),
      },
    ] as const,
    deps,
  );
  return BigInt(lamportsText);
}

export interface RiskWalletReserveInput {
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly maxDrawdownPct: number;
  readonly positionSizeUsd: number;
  readonly maxAllocationPct: number;
  readonly existingExposureUsd: number;
}

export type RiskWalletReserveDecisions = RiskWalletReserveOverrides;

export async function resolveRiskWalletReserveKernel(
  input: RiskWalletReserveInput,
  deps: PolicyKernelDeps = {},
): Promise<RiskWalletReserveDecisions> {
  const fallback: RiskWalletReserveDecisions = {
    drawdownExceeded: portfolioDrawdownExceeded(
      input.portfolioValueUsd,
      input.recentPnlUsd,
      input.maxDrawdownPct,
    ),
    withinAllocationCap: withinAllocationCap(
      input.positionSizeUsd,
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    ),
    allocationHeadroomUsd: allocationHeadroomUsd(
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    ),
  };
  const portfolioMicro = exactMicroOrNull(input.portfolioValueUsd);
  const lossUsd = input.recentPnlUsd < 0 ? Math.abs(input.recentPnlUsd) : 0;
  const lossMicro = microOrNull(usdToMicroUsd(lossUsd));
  const sizeMicro = exactMicroOrNull(input.positionSizeUsd);
  const exposureMicro = exactMicroOrNull(input.existingExposureUsd);
  const drawdownPpm = ppmOrNull(input.maxDrawdownPct);
  const allocationPpm = ppmOrNull(input.maxAllocationPct);
  if (
    portfolioMicro === null ||
    lossMicro === null ||
    sizeMicro === null ||
    exposureMicro === null ||
    drawdownPpm === null ||
    allocationPpm === null
  ) {
    return fallback;
  }
  const rows = [
    walletReserveRow({
      name: "risk-drawdown",
      portfolioMicro,
      lossMicro,
      drawdownPpm,
    }),
    walletReserveRow({
      name: "risk-size",
      portfolioMicro,
      sizeMicro,
      exposureMicro,
      allocationPpm,
    }),
  ];
  const args: JsonValue = { cases: rows };
  const [decisions] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.walletReserve,
        args,
        schema: walletReserveRowsSchema.transform((parsed) => {
          const drawdownRow = parsed.find((row) => row.name === "risk-drawdown");
          const sizeRow = parsed.find((row) => row.name === "risk-size");
          return {
            drawdownExceeded: drawdownRow?.drawdown_blocks ?? fallback.drawdownExceeded,
            withinAllocationCap: sizeRow?.within_cap ?? fallback.withinAllocationCap,
            allocationHeadroomUsd:
              sizeRow === undefined
                ? fallback.allocationHeadroomUsd
                : microUsdToUsd(BigInt(sizeRow.headroom_micro)),
          };
        }),
        fallback: () => fallback,
      },
    ] as const,
    deps,
  );
  return decisions;
}

export interface PerPoolAllocationKernelInput {
  readonly proposedDepositUsd: number;
  readonly portfolioValueUsd: number;
  readonly openPositions: ReadonlyArray<{
    readonly poolAddress: string;
    readonly currentValueUsd: number;
  }>;
  readonly maxPerPoolAllocationPct: number;
  readonly maxOpenPositions: number;
  readonly poolAddress: string;
  readonly maxPositionsPerPool: number;
}

// oxlint-disable-next-line complexity -- host quantization guards + batch dispatch
export async function evaluatePerPoolAllocationKernel(
  input: PerPoolAllocationKernelInput,
  deps: PolicyKernelDeps = {},
): Promise<PerPoolAllocationResult> {
  // SAFETY: the kernel input carries the fields evaluatePerPoolAllocation reads; the cast only
  // widens the caller's minimal position shape to the full Position contract.
  const fallback = evaluatePerPoolAllocation(
    input as Parameters<typeof evaluatePerPoolAllocation>[0],
  );
  const poolPositions = input.openPositions.filter((p) => p.poolAddress === input.poolAddress);
  const existingExposureUsd = poolPositions.reduce((sum, p) => sum + p.currentValueUsd, 0);
  const finiteOk =
    Number.isFinite(input.proposedDepositUsd) &&
    Number.isFinite(input.portfolioValueUsd) &&
    Number.isFinite(input.maxPerPoolAllocationPct) &&
    Number.isFinite(existingExposureUsd);
  const proposedMicro = exactMicroOrNull(input.proposedDepositUsd);
  const portfolioMicro = exactMicroOrNull(input.portfolioValueUsd);
  const exposureMicro = exactMicroOrNull(existingExposureUsd);
  const allocationPpm = ppmOrNull(input.maxPerPoolAllocationPct);
  if (
    !finiteOk ||
    proposedMicro === null ||
    portfolioMicro === null ||
    exposureMicro === null ||
    allocationPpm === null ||
    !safeNonNegInt(poolPositions.length) ||
    !safeNonNegInt(input.openPositions.length) ||
    !safeNonNegInt(input.maxPositionsPerPool) ||
    !safeNonNegInt(input.maxOpenPositions)
  ) {
    return fallback;
  }
  const args: JsonValue = {
    cases: [
      walletReserveRow({
        name: "per-pool-allocation",
        poolCount: poolPositions.length,
        maxPerPool: input.maxPositionsPerPool,
        totalOpen: input.openPositions.length,
        maxOpen: input.maxOpenPositions,
        gateMode: 1,
        portfolioMicro,
        sizeMicro: proposedMicro,
        exposureMicro,
        allocationPpm,
      }),
    ],
  };
  const [result] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.walletReserve,
        args,
        schema: walletReserveRowsSchema.transform((rows) => {
          const row = rows[0];
          if (row === undefined) return fallback;
          return {
            approved: row.alloc_ok,
            reason: fallback.reason,
            adjustedDepositUsd: microUsdToUsd(BigInt(row.alloc_adjusted_micro)),
          } satisfies PerPoolAllocationResult;
        }),
        fallback: () => fallback,
      },
    ] as const,
    deps,
  );
  return result;
}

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

function txPriorityTsOracle(
  computeUnitLimit: number | null,
  maxFeeLamports: number | null,
  requested: number | null,
): ClampedTxPriority {
  if (computeUnitLimit === null || maxFeeLamports === null || requested === null) {
    return { microLamports: 0, lamports: 0 };
  }
  const allowed = (BigInt(maxFeeLamports) * 1_000_000n) / BigInt(computeUnitLimit);
  const requestedBig = BigInt(requested);
  const clamped = requestedBig < allowed ? requestedBig : allowed;
  if (clamped <= 0n) return { microLamports: 0, lamports: 0 };
  const lamports = (BigInt(computeUnitLimit) * clamped) / 1_000_000n;
  return { microLamports: Number(clamped), lamports: Number(lamports) };
}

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
  const fallback = () => txPriorityTsOracle(computeUnitLimit, maxFeeLamports, requested);
  const oracle = fallback();
  if (
    computeUnitLimit === null ||
    maxFeeLamports === null ||
    requested === null ||
    BigInt(maxFeeLamports) * 1_000_000n > (1n << 64n) - 1n ||
    BigInt(computeUnitLimit) * BigInt(oracle.microLamports) > (1n << 64n) - 1n
  ) {
    return oracle;
  }
  const args: JsonValue = {
    cases: [
      {
        name: "tx-priority",
        cu_limit: computeUnitLimit,
        max_fee: maxFeeLamports,
        requested,
        expected_micro_lamports: oracle.microLamports,
        expected_lamports: oracle.lamports,
      },
    ],
  };
  const [result] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.txPriority,
        args,
        schema: txPriorityRowSchema,
        fallback,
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
  readonly accrual?: JsonValue;
}): JsonValue {
  return {
    drift: overrides.drift ?? [],
    fee_known: [],
    accrual: overrides.accrual ?? [],
  };
}

export async function driftGateRejectedKernel(
  netDriftBins: number,
  maxNegativeDriftBins: number,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const fallback = driftGateRejected(netDriftBins, maxNegativeDriftBins);
  if (!safeInt(netDriftBins) || !safeInt(maxNegativeDriftBins) || maxNegativeDriftBins > 0) {
    return fallback;
  }
  const args = strategyGuardArgs({
    drift: [
      {
        name: "strategy-drift",
        neg: netDriftBins < 0,
        mag: Math.abs(netDriftBins),
        floor_mag: -maxNegativeDriftBins,
        expected_rejects: fallback,
      },
    ],
  });
  const [rejects] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.strategyGuards,
        args,
        schema: strategyGuardRowSchema,
        fallback: () => fallback,
      },
    ] as const,
    deps,
  );
  return rejects;
}

export async function paperFeeAccrualAllowedKernel(
  paperTrading: boolean,
  positionPubKey: string | null | undefined,
  statsSource: string | null | undefined,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const fallback = paperTrading && positionPubKey == null && statsSource === "datapi";
  const args = strategyGuardArgs({
    accrual: [
      {
        name: "strategy-accrual",
        paper: paperTrading,
        onchain: positionPubKey != null,
        datapi: statsSource === "datapi",
        expected_allowed: fallback,
      },
    ],
  });
  const [allowed] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.strategyGuards,
        args,
        schema: strategyGuardRowSchema,
        fallback: () => fallback,
      },
    ] as const,
    deps,
  );
  return allowed;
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

const versionPolicyRowSchema = z
  .array(z.object({ family: z.literal("blocks_action"), name: z.string(), verdict: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.verdict ?? false);

export async function versionPolicyBlocksActionKernel(
  action: string,
  evaluation: Pick<VersionPolicyEvaluation, "blocksEnter">,
  deps: PolicyKernelDeps = {},
): Promise<boolean> {
  const fallback = versionPolicyBlocksAction(action, evaluation);
  const actionCode = versionPolicyActionCode(action);
  const args: JsonValue = {
    blocks_action: [
      {
        name: "version-action",
        action,
        action_code: actionCode,
        blocks_enter: evaluation.blocksEnter === true,
        expected_blocked: fallback,
      },
    ],
    blocks_enter: [],
  };
  const [blocked] = await runPolicyKernelBatch(
    [
      {
        family: KERNEL_FAMILY.versionPolicy,
        args,
        schema: versionPolicyRowSchema,
        fallback: () => fallback,
      },
    ] as const,
    deps,
  );
  return blocked;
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
  readonly screen: JsonValue[];
}

function token2022KernelArgs(pending: ReadonlyArray<Token2022PendingMint>): Token2022KernelArgs {
  const entries: JsonValue[] = [];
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
  return { entries, screen };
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
  return {
    decodable: true,
    safe,
    program: projection.program,
    mintAuthority: projection.mintAuthority,
    freezeAuthority: projection.freezeAuthority,
    transferFeeEnabled: projection.transferFeeEnabled,
    rejectReasons: safe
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
          args: { entries: kernelArgs.entries, tlv: [], screen: kernelArgs.screen },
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
