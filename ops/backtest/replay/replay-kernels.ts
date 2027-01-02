/**
 * Blood-primary kernel requests for the batched offline replay core.
 *
 * Extends the `decide-guards` seam (`./decide-guards-blood.ts`) to the other
 * families the synchronous replay core and backtest simulator used to read
 * from frozen TypeScript mirrors: `fee-il`, `fee-decay`, `capital`,
 * `ta-profit-floor`, `ops-market-guards`, `wallet-reserve` and `provenance`.
 * Every query is a `primary: true` task resolved through the `ReplayKernelSession`,
 * which dispatches all collected requests of one pass in a single batched
 * worker round trip. Worker absence or a malformed response applies each
 * family's documented fail-safe verdict.
 */
import { z } from "zod";
import type { JsonValue } from "../../../engine/types.js";
import type { FeeIlModelFacts, PoolState } from "../../../engine/types.js";
import type { BloodKernelBatchFallbackTask } from "../../../engine/blood-kernels-worker.js";
import { FEE_IL_DOMAIN_REJECTED_EXIT_FIRES } from "../../../engine/blood-fee-il-kernels.js";
import {
  stopLossFixedLegs,
  trailingDrawdownFixedLegs,
} from "../../../engine/capital-exit-guards.js";
import { microUsdToUsd } from "../../../engine/fixed-usd.js";
import {
  VOLUME_AUTH_FEE_BAND_FAIL_CLOSED,
  volumeAuthFeeRateBandFacts,
  type VolumeAuthFeeRateBandVerdict,
} from "../../../engine/strategy-service.js";
import { bloodReplayDecideGuards, type ReplayDecideGuards } from "./decide-guards-blood.js";
import {
  replayKernelKey,
  type ReplayKernelRequest,
  type ReplayKernelResolver,
} from "./kernel-batch.js";

interface ReplayFeeDecayInput {
  readonly enabled: boolean;
  /** Normal lane only; launch and hot-window lanes own their own lifecycles. */
  readonly normalLane: boolean;
  readonly ageMs: number;
  readonly minAgeMs: number;
  readonly decayPct: number;
  readonly currentFees1hUsd: number | null;
  readonly peakFees1hUsd: number | null;
  readonly holdBiasEnabled: boolean;
  readonly inRange: boolean;
  readonly nonUnderwater: boolean;
}

interface ReplayStopLossInput {
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly stopLossPct: number;
}

interface ReplayTrailingDrawdownInput {
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null | undefined;
  readonly depositedUsd: number;
  readonly trailingStopPct: number;
}

interface ReplayTaProfitFloorInput {
  readonly netPnlUsd: number;
  readonly minNetUsd: number;
  readonly minNetPct: number;
  readonly depositedUsd: number | undefined;
}

interface ReplayWalletReserveInput {
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly maxDrawdownPct: number;
  readonly positionSizeUsd: number;
  readonly maxAllocationPct: number;
  readonly existingExposureUsd: number;
}

interface ReplayWalletReserveDecisions {
  readonly drawdownExceeded: boolean;
  readonly withinAllocationCap: boolean;
  readonly allocationHeadroomUsd: number;
}

interface ReplayStatsProvenance {
  readonly source: string | undefined;
  readonly provider: string | undefined;
}

/** Synchronous Blood-backed surface consumed by the pure replay core. */
export interface ReplayKernels {
  readonly guards: ReplayDecideGuards;
  feeIlExitFires(
    model: FeeIlModelFacts,
    flags: {
      readonly feesMeasured: boolean;
      readonly mature: boolean;
      readonly binUtilizationKnown: boolean;
    },
  ): boolean;
  feeIlEnterBlocked(
    model: FeeIlModelFacts,
    flags: { readonly feesMeasured: boolean; readonly ilProtectionEnabled: boolean },
    minFeeIlRatioPpb: bigint,
  ): boolean;
  feeIlCandidatePasses(
    model: FeeIlModelFacts,
    feesMeasured: boolean,
    candidateThresholdPpb: bigint,
  ): boolean;
  feeDecayFires(input: ReplayFeeDecayInput): boolean;
  updateFeeDecayPeak(
    previousPeakFees1hUsd: number | null | undefined,
    currentFees1hUsd: number | null,
  ): number | null;
  stopLossBreached(input: ReplayStopLossInput): boolean;
  trailingDrawdownBreached(input: ReplayTrailingDrawdownInput): boolean;
  taProfitFloorPasses(input: ReplayTaProfitFloorInput): boolean;
  haltBlocksEnter(isEnter: boolean, halted: boolean): boolean;
  poolCountBlocksEnter(
    isEnter: boolean,
    poolPresent: boolean,
    openInPool: number,
    maxPerPool: number,
  ): boolean;
  volumeAuthFeeBandForPool(pool: PoolState, measured?: boolean): VolumeAuthFeeRateBandVerdict;
  volumeAuthExitFires(input: ReplayVolumeAuthInput): boolean;
  taExhaustedFires(input: ReplayTaExhaustedInput): boolean;
  walletReserveDecisions(input: ReplayWalletReserveInput): ReplayWalletReserveDecisions;
  statsSourceComparable(current: ReplayStatsProvenance, reference: ReplayStatsProvenance): boolean;
  launchExit(input: ReplayLaunchExitInput): ReplayLaunchExitVerdict;
}

/** Launch-mode lifecycle EXIT inputs (live `launchPositionExit` projection). */
interface ReplayLaunchExitInput {
  readonly createdAtMs: number;
  readonly nowMs: number;
  readonly timeboxHours: number;
  readonly volumeDecayExitPct: number;
  readonly drawdownPct: number;
  readonly currentFees1hUsd: number | null;
  readonly peakFees1hUsd: number | null;
  readonly currentValueUsd: number;
  readonly peakValueUsd: number | null;
  readonly feeIlExitFires: boolean;
  readonly staleExitMinutes: number;
  readonly outOfRangeSinceMs: number | null;
  readonly feesMeasuredFresh: boolean;
}

interface ReplayLaunchExitVerdict {
  readonly exit: boolean;
  readonly reason: "timebox" | "volume-decay" | "drawdown" | "fee-il" | "stale-no-fee" | null;
}

const INACTIVE_LAUNCH_EXIT: ReplayLaunchExitVerdict = { exit: false, reason: null };

function launchExitReasonOf(code: number): ReplayLaunchExitVerdict["reason"] {
  if (code === 1) return "timebox";
  if (code === 2) return "volume-decay";
  if (code === 3) return "drawdown";
  if (code === 4) return "fee-il";
  if (code === 5) return "stale-no-fee";
  return null;
}

function launchExitReasonCode(reason: ReplayLaunchExitVerdict["reason"]): number {
  if (reason === "timebox") return 1;
  if (reason === "volume-decay") return 2;
  if (reason === "drawdown") return 3;
  if (reason === "fee-il") return 4;
  if (reason === "stale-no-fee") return 5;
  return 0;
}

const launchExitRowSchema = z
  .array(z.object({ name: z.string(), exit: z.boolean(), reason: z.number().int() }))
  .length(1)
  .transform((rows) => rows[0]!);

function launchCentsOf(value: number | null): number | null {
  if (value === null) return 0;
  if (!Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function launchBpsOf(fraction: number): number | null {
  if (!Number.isFinite(fraction) || fraction < 0) return null;
  const bps = Math.round(fraction * 10_000);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

function launchMsOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const ms = Math.round(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/** Worker-absent fallback: the same five ordered predicates as the kernel. */
// oxlint-disable-next-line complexity -- five ordered launch-exit predicates.
function launchExitFallback(input: {
  readonly nowMs: number;
  readonly createdAtMs: number;
  readonly timeboxMs: number;
  readonly peakFeesKnown: boolean;
  readonly currentFeesKnown: boolean;
  readonly peakFeesCents: number;
  readonly currentFeesCents: number;
  readonly volumeDecayBps: number;
  readonly drawdownPeakKnown: boolean;
  readonly drawdownBps: number;
  readonly peakValueCents: number;
  readonly currentValueCents: number;
  readonly feeIlExitFires: boolean;
  readonly staleOutOfRange: boolean;
  readonly staleFeesFresh: boolean;
  readonly staleOorSinceMs: number;
  readonly staleExitMinutes: number;
}): ReplayLaunchExitVerdict {
  if (input.createdAtMs <= input.nowMs && input.timeboxMs <= input.nowMs - input.createdAtMs) {
    return { exit: true, reason: "timebox" };
  }
  if (
    input.peakFeesKnown &&
    input.currentFeesKnown &&
    input.peakFeesCents > 0 &&
    input.currentFeesCents * 10_000 < input.peakFeesCents * input.volumeDecayBps
  ) {
    return { exit: true, reason: "volume-decay" };
  }
  if (
    input.drawdownPeakKnown &&
    input.drawdownBps > 0 &&
    input.drawdownBps <= 10_000 &&
    input.currentValueCents * 10_000 <= input.peakValueCents * (10_000 - input.drawdownBps)
  ) {
    return { exit: true, reason: "drawdown" };
  }
  if (input.feeIlExitFires) return { exit: true, reason: "fee-il" };
  const staleFires =
    input.staleOutOfRange &&
    input.staleFeesFresh &&
    input.currentFeesKnown &&
    input.staleExitMinutes > 0 &&
    input.nowMs >= input.staleOorSinceMs &&
    input.currentFeesCents <= 1 &&
    input.staleExitMinutes <= Math.floor((input.nowMs - input.staleOorSinceMs) / 60_000);
  if (staleFires) return { exit: true, reason: "stale-no-fee" };
  return INACTIVE_LAUNCH_EXIT;
}

function kernelRequest<T>(
  family: string,
  args: JsonValue,
  schema: z.ZodType<T>,
  fallback: () => T,
): ReplayKernelRequest<T> {
  const task: BloodKernelBatchFallbackTask<T> = {
    family,
    args,
    schema,
    fallback,
    primary: true,
  };
  return { key: replayKernelKey(family, args), task };
}

function safeNonNegNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.NaN;
  return Number(value);
}

// ─── fee-il ─────────────────────────────────────────────────────────────────

interface FeeIlVerdict {
  readonly exitFires: boolean;
  readonly enterBlocked: boolean;
  readonly candidatePasses: boolean;
}

const feeIlRowSchema = z
  .array(
    z.object({
      name: z.string(),
      exitFires: z.boolean(),
      enterBlocked: z.boolean(),
      candidatePasses: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0]!;
    return {
      exitFires: row.exitFires,
      enterBlocked: row.enterBlocked,
      candidatePasses: row.candidatePasses,
    };
  });

function feeIlRequest(
  model: FeeIlModelFacts,
  params: {
    readonly feesMeasured: boolean;
    readonly mature: boolean;
    readonly binUtilizationKnown: boolean;
    readonly ilProtectionEnabled: boolean;
    readonly minFeeIlRatioPpb: bigint;
    readonly candidateThresholdPpb: bigint;
  },
): ReplayKernelRequest<FeeIlVerdict> | null {
  const row = {
    name: "fee-il",
    fees_micro_usd: safeNonNegNumber(model.feesMicroUsd),
    tvl_micro_usd: safeNonNegNumber(model.tvlMicroUsd),
    ratio_ppt: safeNonNegNumber(model.ratioPpt),
    elapsed_ms: safeNonNegNumber(model.elapsedMs),
    conc_ppb: safeNonNegNumber(model.concPpb),
    has_drift: model.hasDrift,
    bin_step: safeNonNegNumber(model.binStep),
    min_fee_il_ppb: safeNonNegNumber(params.minFeeIlRatioPpb),
    candidate_threshold_ppb: safeNonNegNumber(params.candidateThresholdPpb),
    fees_measured: params.feesMeasured,
    mature: params.mature,
    bin_utilization_known: params.binUtilizationKnown,
    il_protection_enabled: params.ilProtectionEnabled,
    expected_exit_fires: false,
    expected_enter_blocked: false,
    expected_candidate_passes: false,
  };
  const numericFields = [
    row.fees_micro_usd,
    row.tvl_micro_usd,
    row.ratio_ppt,
    row.elapsed_ms,
    row.conc_ppb,
    row.bin_step,
    row.min_fee_il_ppb,
    row.candidate_threshold_ppb,
  ];
  if (!numericFields.every((value) => Number.isSafeInteger(value))) return null;
  const args: JsonValue = { cases: [row] };
  return kernelRequest("fee-il", args, feeIlRowSchema, () => ({
    exitFires: false,
    enterBlocked: true,
    candidatePasses: false,
  }));
}

// ─── fee-decay ──────────────────────────────────────────────────────────────

const feeDecayRowSchema = z
  .array(
    z.object({
      name: z.string(),
      peakCents: z.number().int().nonnegative(),
      fires: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => rows[0]!);

interface FeeDecayRowArgs {
  readonly name: string;
  readonly enabled: boolean;
  readonly normalLane: boolean;
  readonly measured: boolean;
  readonly holdBias: boolean;
  readonly inRangeNonUnderwater: boolean;
  readonly ageMs: number;
  readonly minAgeMs: number;
  readonly prevPeakCents: number;
  readonly currentCents: number;
  readonly decayBps: number;
}

function feeDecayRequest(row: FeeDecayRowArgs): ReplayKernelRequest<{
  readonly name: string;
  readonly peakCents: number;
  readonly fires: boolean;
}> {
  const args: JsonValue = {
    cases: [
      {
        name: row.name,
        enabled: row.enabled,
        normal_lane: row.normalLane,
        measured: row.measured,
        hold_bias: row.holdBias,
        in_range_non_underwater: row.inRangeNonUnderwater,
        age_ms: row.ageMs,
        min_age_ms: row.minAgeMs,
        prev_peak_cents: row.prevPeakCents,
        current_cents: row.currentCents,
        decay_bps: row.decayBps,
        expected_peak_cents: 0,
        expected_fires: false,
      },
    ],
  };
  return kernelRequest("fee-decay", args, feeDecayRowSchema, () => ({
    name: row.name,
    peakCents: row.prevPeakCents,
    fires: false,
  }));
}

function finiteNonNegative(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

function feeDecayAgeOk(ageMs: number, minAgeMs: number): boolean {
  return Number.isFinite(ageMs) && Number.isFinite(minAgeMs) && minAgeMs >= 0 && ageMs >= minAgeMs;
}

// ─── capital-exit ───────────────────────────────────────────────────────────

const capitalRowSchema = z
  .array(
    z.object({
      name: z.string(),
      stop_fires: z.boolean(),
      trailing_fires: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => rows[0]!);

interface CapitalRowArgs {
  readonly name: string;
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly highestValueUsd: number | null;
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
  readonly stopDepositedFixed: number;
  readonly stopCurrentFixed: number;
  readonly stopBps: number;
  readonly trailingHighestFixed: number;
  readonly trailingValueFixed: number;
  readonly trailingBps: number;
  readonly fallbackStop: boolean;
  readonly fallbackTrailing: boolean;
}

function capitalRequest(row: CapitalRowArgs): ReplayKernelRequest<{
  readonly name: string;
  readonly stop_fires: boolean;
  readonly trailing_fires: boolean;
}> {
  const args: JsonValue = {
    cases: [
      {
        name: row.name,
        deposited_usd: row.depositedUsd,
        current_usd: row.currentValueUsd,
        highest_usd: row.highestValueUsd,
        stop_loss_pct: row.stopLossPct,
        trailing_stop_pct: row.trailingStopPct,
        stop_deposited_fixed: row.stopDepositedFixed,
        stop_current_fixed: row.stopCurrentFixed,
        stop_bps: row.stopBps,
        trailing_highest_fixed: row.trailingHighestFixed,
        trailing_value_fixed: row.trailingValueFixed,
        trailing_bps: row.trailingBps,
        expected_stop_fires: false,
        expected_trailing_fires: false,
      },
    ],
  };
  return kernelRequest("capital", args, capitalRowSchema, () => ({
    name: row.name,
    stop_fires: row.fallbackStop,
    trailing_fires: row.fallbackTrailing,
  }));
}

function safeU64Leg(value: bigint | null): number | null {
  if (value === null || value < 0n) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

function safeBps(value: bigint | null): number | null {
  if (value === null || value < 0n || value > 10_000n) return null;
  return Number(value);
}

function finiteOrZero(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : 0;
}

// ─── ta-profit-floor ────────────────────────────────────────────────────────

const taProfitFloorSchema = z
  .array(
    z.discriminatedUnion("family", [
      z.object({
        family: z.literal("floor"),
        name: z.string(),
        min_net_pct_cents: z.number().int().nonnegative(),
        effective_min_net_cents: z.number().int().nonnegative(),
      }),
      z.object({ family: z.literal("gate"), name: z.string(), passes: z.boolean() }),
    ]),
  )
  .transform((rows) => {
    const gate = rows.find((row) => row.family === "gate" && row.name === "ta-exit");
    return gate !== undefined && gate.family === "gate" ? gate.passes : false;
  });

function taUsdToCents(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function taPctToBps(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const bps = Math.round(value * 10_000);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

function taNetProjection(
  netPnlUsd: number,
): { readonly known: boolean; readonly netNeg: boolean; readonly magCents: number } | null {
  if (!Number.isFinite(netPnlUsd)) return { known: false, netNeg: false, magCents: 0 };
  const magCents =
    netPnlUsd < 0 ? Math.max(1, Math.round(-netPnlUsd * 100)) : Math.round(netPnlUsd * 100);
  if (!Number.isSafeInteger(magCents)) return null;
  return { known: true, netNeg: netPnlUsd < 0, magCents };
}

// ─── ops-market-guards ──────────────────────────────────────────────────────

const opsRowSchema = z.array(
  z.discriminatedUnion("family", [
    z.object({ family: z.literal("halt_blocks_enter"), name: z.string(), blocks: z.boolean() }),
    z.object({
      family: z.literal("pool_count_blocks_enter"),
      name: z.string(),
      blocks: z.boolean(),
    }),
    z.object({
      family: z.literal("volume_auth_fee_ceiling"),
      name: z.string(),
      ceiling_bps: z.number().int().nonnegative(),
    }),
    z.object({
      family: z.literal("volume_auth_fee_outlier"),
      name: z.string(),
      outlier: z.boolean(),
    }),
  ]),
);

type OpsDoc = {
  readonly halt_blocks_enter: ReadonlyArray<JsonValue>;
  readonly pool_count_blocks_enter: ReadonlyArray<JsonValue>;
  readonly halt_armed: ReadonlyArray<JsonValue>;
  readonly halt_armed_since: ReadonlyArray<JsonValue>;
  readonly rwa_market_hours: ReadonlyArray<JsonValue>;
  readonly volume_auth_fee_ceiling: ReadonlyArray<JsonValue>;
  readonly volume_auth_fee_outlier: ReadonlyArray<JsonValue>;
  readonly resolve_probe_aux: ReadonlyArray<JsonValue>;
  readonly settlement_retry_state: ReadonlyArray<JsonValue>;
};

function opsDoc(partial: Partial<OpsDoc>): OpsDoc {
  // The binary validates the full fixture shape strictly: every section key
  // must be present even when empty (the lenient test shim masks a missing
  // key, so this has to mirror `emptyDoc` in engine/blood-ops-market-guards-kernels.ts).
  return {
    halt_blocks_enter: [],
    pool_count_blocks_enter: [],
    halt_armed: [],
    halt_armed_since: [],
    rwa_market_hours: [],
    volume_auth_fee_ceiling: [],
    volume_auth_fee_outlier: [],
    resolve_probe_aux: [],
    settlement_retry_state: [],
    ...partial,
  };
}

// ─── wallet-reserve ─────────────────────────────────────────────────────────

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

type WalletReserveOutputRow = z.infer<typeof walletReserveOutputRowSchema>;

const walletReserveRowsSchema = z.array(walletReserveOutputRowSchema);

interface WalletReserveCase {
  readonly [key: string]: JsonValue;
}

function walletReserveRow(input: {
  readonly name: string;
  readonly portfolioMicro?: number;
  readonly lossMicro?: number;
  readonly drawdownPpm?: number;
  readonly sizeMicro?: number;
  readonly exposureMicro?: number;
  readonly allocationPpm?: number;
}): WalletReserveCase {
  return {
    name: input.name,
    portfolio_micro: input.portfolioMicro ?? 0,
    loss_micro: input.lossMicro ?? 0,
    drawdown_ppm: input.drawdownPpm ?? 0,
    size_micro: input.sizeMicro ?? 0,
    exposure_micro: input.exposureMicro ?? 0,
    allocation_ppm: input.allocationPpm ?? 0,
    usd_micro: 0,
    sol_price_micro: 0,
    entry_size_micro: 0,
    entry_sol_price_micro: 0,
    sol_funded: false,
    pool_has_sol_leg: false,
    min_entry_lamports: 0,
    wrap_lamports: 0,
    free_sol_lamports: 0,
    floor_micro: 0,
    pool_count: 0,
    max_per_pool: 0,
    total_open: 0,
    max_open: 0,
    gate_mode: 0,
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

function projectedMicro(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const micro = value === 0 ? 0n : BigInt(Math.round(value * 1_000_000));
  if (micro < 0n || micro > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(micro);
}

function ppmProjected(pct: number): number | null {
  if (!Number.isFinite(pct) || pct < 0) return null;
  const ppm = Math.round(pct * 1_000_000);
  return Number.isSafeInteger(ppm) && ppm >= 0 ? ppm : null;
}

// ─── provenance ─────────────────────────────────────────────────────────────

const provenanceRowSchema = z
  .array(
    z.object({
      name: z.string(),
      currentMeasured: z.boolean(),
      referenceMeasured: z.boolean(),
      comparable: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => rows[0]!.comparable);

function statsSourceId(source: string | undefined): number {
  if (source === "datapi") return 1;
  if (source === "geckoterminal") return 2;
  return 0;
}

// ─── volume-auth ────────────────────────────────────────────────────────────

interface ReplayVolumeAuthInput {
  readonly measured: boolean;
  readonly authMilli: number;
  readonly floorMilli: number;
}

const volumeAuthRowSchema = z
  .array(z.object({ name: z.string(), passes: z.boolean(), fires: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]!.fires);

function volumeAuthRequest(input: ReplayVolumeAuthInput): ReplayKernelRequest<boolean> {
  const args: JsonValue = {
    cases: [
      {
        name: "volume-auth-exit",
        measured: input.measured,
        auth_milli: input.authMilli,
        threshold: 0,
        floor_milli: input.floorMilli,
        expected_pass: false,
        expected_fires: false,
      },
    ],
  };
  return kernelRequest("volume-auth", args, volumeAuthRowSchema, () => false);
}

// ─── exit-ta-guards (ta_exhausted confluence) ───────────────────────────────

interface ReplayTaExhaustedInput {
  readonly rsiOverbought: boolean;
  readonly aboveBbUpper: boolean;
  readonly macdFirstGreen: boolean;
}

const TA_EXIT_SECTIONS = {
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

const taExhaustedRowSchema = z
  .array(z.object({ family: z.literal("ta_exhausted"), name: z.string(), fires: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]!.fires);

function taExhaustedRequest(input: ReplayTaExhaustedInput): ReplayKernelRequest<boolean> {
  const args: JsonValue = {
    ...TA_EXIT_SECTIONS,
    ta_exhausted: [
      {
        name: "replay-ta-exhausted",
        rsi_overbought: input.rsiOverbought,
        above_bb_upper: input.aboveBbUpper,
        macd_first_green: input.macdFirstGreen,
        expected_fires: false,
      },
    ],
  };
  return kernelRequest("exit-ta-guards", args, taExhaustedRowSchema, () => false);
}

/** Blood-backed kernel resolver over the batched replay kernel session. */
export function bloodReplayKernels(resolver: ReplayKernelResolver): ReplayKernels {
  const guards = bloodReplayDecideGuards(resolver);
  return {
    guards,
    volumeAuthExitFires(input) {
      if (!input.measured) return false;
      if (
        !Number.isSafeInteger(input.authMilli) ||
        input.authMilli < 0 ||
        !Number.isSafeInteger(input.floorMilli) ||
        input.floorMilli < 0
      ) {
        return false;
      }
      return resolver.resolve(volumeAuthRequest(input));
    },
    taExhaustedFires(input) {
      return resolver.resolve(taExhaustedRequest(input));
    },
    feeIlExitFires(model, flags) {
      if (!flags.feesMeasured || !flags.mature || !flags.binUtilizationKnown) return false;
      const request = feeIlRequest(model, {
        feesMeasured: flags.feesMeasured,
        mature: flags.mature,
        binUtilizationKnown: flags.binUtilizationKnown,
        ilProtectionEnabled: false,
        minFeeIlRatioPpb: 0n,
        candidateThresholdPpb: 0n,
      });
      // Same domain policy as the live EXIT gate: a present-but-off-grid model
      // fires the exit instead of silently dropping fee/IL protection.
      return request === null
        ? FEE_IL_DOMAIN_REJECTED_EXIT_FIRES
        : resolver.resolve(request).exitFires;
    },
    feeIlEnterBlocked(model, flags, minFeeIlRatioPpb) {
      if (!flags.ilProtectionEnabled || !flags.feesMeasured) return false;
      const request = feeIlRequest(model, {
        feesMeasured: flags.feesMeasured,
        mature: false,
        binUtilizationKnown: false,
        ilProtectionEnabled: flags.ilProtectionEnabled,
        minFeeIlRatioPpb,
        candidateThresholdPpb: 0n,
      });
      return request === null ? true : resolver.resolve(request).enterBlocked;
    },
    feeIlCandidatePasses(model, feesMeasured, candidateThresholdPpb) {
      if (!feesMeasured) return true;
      const request = feeIlRequest(model, {
        feesMeasured,
        mature: false,
        binUtilizationKnown: false,
        ilProtectionEnabled: false,
        minFeeIlRatioPpb: 0n,
        candidateThresholdPpb,
      });
      return request === null ? false : resolver.resolve(request).candidatePasses;
    },
    // oxlint-disable-next-line complexity -- integer projection + applicability short-circuits.
    feeDecayFires(input) {
      if (!input.enabled || !input.normalLane) return false;
      if (!finiteNonNegative(input.currentFees1hUsd) || !finiteNonNegative(input.peakFees1hUsd)) {
        return false;
      }
      if (!Number.isFinite(input.decayPct) || input.decayPct <= 0) return false;
      const currentCents = Math.round(input.currentFees1hUsd * 100);
      const peakCents = Math.round(input.peakFees1hUsd * 100);
      const decayBps = Math.round(input.decayPct * 10_000);
      if (peakCents <= 0 || decayBps <= 0) return false;
      const ageOk = feeDecayAgeOk(input.ageMs, input.minAgeMs);
      const request = feeDecayRequest({
        name: "fee-decay",
        enabled: true,
        normalLane: true,
        measured: true,
        holdBias: input.holdBiasEnabled,
        inRangeNonUnderwater: input.inRange && input.nonUnderwater,
        ageMs: ageOk ? input.ageMs : 0,
        minAgeMs: ageOk ? input.minAgeMs : 1,
        prevPeakCents: peakCents,
        currentCents,
        decayBps,
      });
      return resolver.resolve(request).fires;
    },
    updateFeeDecayPeak(previousPeakFees1hUsd, currentFees1hUsd) {
      const previous =
        previousPeakFees1hUsd !== null &&
        previousPeakFees1hUsd !== undefined &&
        Number.isFinite(previousPeakFees1hUsd) &&
        previousPeakFees1hUsd >= 0
          ? previousPeakFees1hUsd
          : null;
      if (currentFees1hUsd === null || !Number.isFinite(currentFees1hUsd) || currentFees1hUsd < 0) {
        return previous;
      }
      const request = feeDecayRequest({
        name: "fee-decay-peak",
        enabled: false,
        normalLane: false,
        measured: true,
        holdBias: false,
        inRangeNonUnderwater: false,
        ageMs: 0,
        minAgeMs: 1,
        prevPeakCents: previous === null ? 0 : Math.round(previous * 100),
        currentCents: Math.round(currentFees1hUsd * 100),
        decayBps: 0,
      });
      return resolver.resolve(request).peakCents / 100;
    },
    stopLossBreached(input) {
      const { depositedFixed, currentFixed, stopBps } = stopLossFixedLegs(input);
      if (depositedFixed === null || depositedFixed <= 0n) return false;
      if (currentFixed === null || stopBps === null) return false;
      const deposited = safeU64Leg(depositedFixed);
      const current = safeU64Leg(currentFixed);
      const stop = safeBps(stopBps);
      if (deposited === null || current === null || stop === null) return true;
      const request = capitalRequest({
        name: "stop-loss",
        currentValueUsd: finiteOrZero(input.currentValueUsd),
        depositedUsd: finiteOrZero(input.depositedUsd),
        highestValueUsd: finiteOrZero(input.depositedUsd),
        stopLossPct: finiteOrZero(input.stopLossPct),
        trailingStopPct: 0,
        stopDepositedFixed: deposited,
        stopCurrentFixed: current,
        stopBps: stop,
        trailingHighestFixed: 1,
        trailingValueFixed: 1,
        trailingBps: 0,
        fallbackStop: true,
        fallbackTrailing: false,
      });
      return resolver.resolve(request).stop_fires;
    },
    trailingDrawdownBreached(input) {
      const { highestFixed, valueFixed, thresholdBps } = trailingDrawdownFixedLegs(input);
      if (highestFixed === null || thresholdBps === null) return false;
      if (highestFixed === 0n) return 0 > input.trailingStopPct;
      if (valueFixed === null) return false;
      const highest = safeU64Leg(highestFixed);
      const value = safeU64Leg(valueFixed);
      const bps = safeBps(thresholdBps);
      if (highest === null || value === null || bps === null) return false;
      const request = capitalRequest({
        name: "trailing-drawdown",
        currentValueUsd: finiteOrZero(input.currentValueUsd),
        depositedUsd: finiteOrZero(input.depositedUsd),
        highestValueUsd:
          input.highestValueUsd === null || input.highestValueUsd === undefined
            ? null
            : finiteOrZero(input.highestValueUsd),
        stopLossPct: 0,
        trailingStopPct: finiteOrZero(input.trailingStopPct),
        stopDepositedFixed: 1,
        stopCurrentFixed: 1,
        stopBps: 0,
        trailingHighestFixed: highest,
        trailingValueFixed: value,
        trailingBps: bps,
        fallbackStop: false,
        fallbackTrailing: false,
      });
      return resolver.resolve(request).trailing_fires;
    },
    taProfitFloorPasses(input) {
      const minNetUsdCents = taUsdToCents(input.minNetUsd);
      const minNetBps = taPctToBps(input.minNetPct);
      const deployedCents = taUsdToCents(input.depositedUsd);
      const net = taNetProjection(input.netPnlUsd);
      if (minNetUsdCents === null || minNetBps === null || deployedCents === null || net === null) {
        return false;
      }
      const args: JsonValue = {
        floor: [
          {
            name: "ta-exit",
            deployed_cents: deployedCents,
            min_net_usd_cents: minNetUsdCents,
            min_net_bps: minNetBps,
            expected_min_net_pct_cents: 0,
            expected_effective_min_net_cents: 0,
          },
        ],
        gate: [
          {
            name: "ta-exit",
            known: net.known,
            net_neg: net.netNeg,
            net_mag_cents: net.magCents,
            deployed_cents: deployedCents,
            min_net_usd_cents: minNetUsdCents,
            min_net_bps: minNetBps,
            expected_passes: false,
          },
        ],
      };
      return resolver.resolve(
        kernelRequest("ta-profit-floor", args, taProfitFloorSchema, () => false),
      );
    },
    haltBlocksEnter(isEnter, halted) {
      const args: JsonValue = {
        ...opsDoc({
          halt_blocks_enter: [
            {
              name: "risk-halt",
              action: isEnter ? "ENTER" : "HOLD",
              halted,
              expected_blocks: false,
            },
          ],
        }),
      };
      const rows = resolver.resolve(
        kernelRequest("ops-market-guards", args, opsRowSchema, () => []),
      );
      const row = rows.find((entry) => entry.family === "halt_blocks_enter");
      return row !== undefined && row.family === "halt_blocks_enter" ? row.blocks : isEnter;
    },
    poolCountBlocksEnter(isEnter, poolPresent, openInPool, maxPerPool) {
      if (!Number.isSafeInteger(openInPool) || !Number.isSafeInteger(maxPerPool)) return isEnter;
      const args: JsonValue = {
        ...opsDoc({
          pool_count_blocks_enter: [
            {
              name: "risk-pool-cap",
              action: isEnter ? "ENTER" : "HOLD",
              pool_present: poolPresent,
              open_in_pool: openInPool,
              max_per_pool: maxPerPool,
              expected_blocks: false,
            },
          ],
        }),
      };
      const rows = resolver.resolve(
        kernelRequest("ops-market-guards", args, opsRowSchema, () => []),
      );
      const row = rows.find((entry) => entry.family === "pool_count_blocks_enter");
      return row !== undefined && row.family === "pool_count_blocks_enter" ? row.blocks : isEnter;
    },
    volumeAuthFeeBandForPool(pool, measured = pool.statsSource === "datapi") {
      const facts = volumeAuthFeeRateBandFacts(pool);
      if (
        !Number.isSafeInteger(facts.feeRateBps) ||
        facts.feeRateBps < 0 ||
        !Number.isSafeInteger(facts.baseBps) ||
        facts.baseBps < 0 ||
        !Number.isSafeInteger(facts.dynamicBps) ||
        facts.dynamicBps < 0
      ) {
        return VOLUME_AUTH_FEE_BAND_FAIL_CLOSED;
      }
      const args: JsonValue = {
        ...opsDoc({
          volume_auth_fee_ceiling: [
            {
              name: "fee-ceiling",
              has_config: facts.hasConfig,
              base_bps: facts.baseBps,
              dynamic_bps: facts.dynamicBps,
              expected_ceiling_bps: 0,
            },
          ],
          volume_auth_fee_outlier: [
            {
              name: "fee-outlier",
              measured,
              fee_bps: facts.feeRateBps,
              has_config: facts.hasConfig,
              base_bps: facts.baseBps,
              dynamic_bps: facts.dynamicBps,
              expected_outlier: false,
            },
          ],
        }),
      };
      const rows = resolver.resolve(
        kernelRequest("ops-market-guards", args, opsRowSchema, () => []),
      );
      const ceiling = rows.find(
        (entry): entry is Extract<(typeof rows)[number], { family: "volume_auth_fee_ceiling" }> =>
          entry.family === "volume_auth_fee_ceiling",
      );
      const outlier = rows.find(
        (entry): entry is Extract<(typeof rows)[number], { family: "volume_auth_fee_outlier" }> =>
          entry.family === "volume_auth_fee_outlier",
      );
      if (ceiling === undefined || outlier === undefined) return VOLUME_AUTH_FEE_BAND_FAIL_CLOSED;
      return { ceilingBps: ceiling.ceiling_bps, outlier: outlier.outlier };
    },
    // oxlint-disable-next-line complexity -- input domain projection + failure-policy branches.
    walletReserveDecisions(input) {
      const portfolioMicro = projectedMicro(input.portfolioValueUsd);
      const lossUsd = input.recentPnlUsd < 0 ? Math.abs(input.recentPnlUsd) : 0;
      const lossMicro = projectedMicro(lossUsd);
      const sizeMicro = projectedMicro(input.positionSizeUsd);
      const exposureMicro = projectedMicro(input.existingExposureUsd);
      const drawdownPpm = ppmProjected(input.maxDrawdownPct);
      const allocationPpm = ppmProjected(input.maxAllocationPct);
      if (
        !Number.isFinite(input.recentPnlUsd) ||
        portfolioMicro === null ||
        lossMicro === null ||
        sizeMicro === null ||
        exposureMicro === null ||
        drawdownPpm === null ||
        allocationPpm === null
      ) {
        return { drawdownExceeded: true, withinAllocationCap: false, allocationHeadroomUsd: 0 };
      }
      const args: JsonValue = {
        cases: [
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
        ],
      };
      const rows = resolver.resolve(
        kernelRequest<WalletReserveOutputRow[]>(
          "wallet-reserve",
          args,
          walletReserveRowsSchema,
          () => [],
        ),
      );
      const drawdownRow = rows.find((row) => row.name === "risk-drawdown");
      const sizeRow = rows.find((row) => row.name === "risk-size");
      if (drawdownRow === undefined || sizeRow === undefined) {
        return { drawdownExceeded: true, withinAllocationCap: false, allocationHeadroomUsd: 0 };
      }
      return {
        drawdownExceeded: drawdownRow.drawdown_blocks,
        withinAllocationCap: sizeRow.within_cap,
        allocationHeadroomUsd: microUsdToUsd(BigInt(sizeRow.headroom_micro)),
      };
    },
    statsSourceComparable(current, reference) {
      const args: JsonValue = {
        cases: [
          {
            name: "provenance",
            current: statsSourceId(current.source),
            reference: statsSourceId(reference.source),
          },
        ],
      };
      const comparable = resolver.resolve(
        kernelRequest("provenance", args, provenanceRowSchema, () => false),
      );
      if (!comparable) return false;
      if (current.provider !== undefined && reference.provider !== undefined) {
        return current.provider === reference.provider;
      }
      return true;
    },
    // oxlint-disable-next-line complexity -- input domain projection + fail-safe branches.
    launchExit(input) {
      const nowMs = launchMsOf(input.nowMs);
      const createdAtMs = launchMsOf(input.createdAtMs);
      const timeboxMs = Number.isFinite(input.timeboxHours)
        ? Math.ceil(Math.max(0, input.timeboxHours) * 3_600_000 - 1e-6)
        : null;
      const volumeDecayBps = launchBpsOf(input.volumeDecayExitPct);
      const drawdownBps = launchBpsOf(input.drawdownPct);
      const currentFeesCents = launchCentsOf(input.currentFees1hUsd);
      const peakFeesCents = launchCentsOf(input.peakFees1hUsd);
      const peakValueCents = launchCentsOf(input.peakValueUsd);
      const currentValueCents = launchCentsOf(input.currentValueUsd);
      const oorSinceMs = input.outOfRangeSinceMs === null ? 0 : launchMsOf(input.outOfRangeSinceMs);
      const staleExitMinutes =
        Number.isFinite(input.staleExitMinutes) &&
        input.staleExitMinutes >= 0 &&
        Number.isInteger(input.staleExitMinutes)
          ? input.staleExitMinutes
          : null;
      if (
        nowMs === null ||
        createdAtMs === null ||
        timeboxMs === null ||
        !Number.isSafeInteger(timeboxMs) ||
        volumeDecayBps === null ||
        drawdownBps === null ||
        currentFeesCents === null ||
        peakFeesCents === null ||
        peakValueCents === null ||
        currentValueCents === null ||
        oorSinceMs === null ||
        staleExitMinutes === null
      ) {
        return INACTIVE_LAUNCH_EXIT;
      }
      const fees = input.currentFees1hUsd;
      const staleFeesFresh =
        input.feesMeasuredFresh &&
        fees !== null &&
        Number.isFinite(fees) &&
        fees >= 0 &&
        fees <= 0.01;
      const fallbackArgs = {
        nowMs,
        createdAtMs,
        timeboxMs,
        peakFeesKnown: input.peakFees1hUsd !== null,
        currentFeesKnown: input.currentFees1hUsd !== null,
        peakFeesCents,
        currentFeesCents,
        volumeDecayBps,
        drawdownPeakKnown: input.peakValueUsd !== null,
        drawdownBps,
        peakValueCents,
        currentValueCents,
        feeIlExitFires: input.feeIlExitFires,
        staleOutOfRange: input.outOfRangeSinceMs !== null,
        staleFeesFresh,
        staleOorSinceMs: oorSinceMs,
        staleExitMinutes,
      };
      const args: JsonValue = {
        cases: [
          {
            name: "launch-exit",
            peak_fees_known: fallbackArgs.peakFeesKnown,
            current_fees_known: fallbackArgs.currentFeesKnown,
            drawdown_peak_known: fallbackArgs.drawdownPeakKnown,
            fee_il_exit_fires: input.feeIlExitFires,
            stale_out_of_range: fallbackArgs.staleOutOfRange,
            stale_fees_fresh: staleFeesFresh,
            now_ms: nowMs,
            created_at_ms: createdAtMs,
            timebox_ms: timeboxMs,
            peak_fees_cents: peakFeesCents,
            current_fees_cents: currentFeesCents,
            volume_decay_bps: volumeDecayBps,
            peak_value_cents: peakValueCents,
            current_value_cents: currentValueCents,
            drawdown_bps: drawdownBps,
            stale_oor_since_ms: oorSinceMs,
            stale_exit_minutes: staleExitMinutes,
            expected_reason: 0,
            expected_exit: false,
          },
        ],
      };
      const row = resolver.resolve(
        kernelRequest("launch-exit", args, launchExitRowSchema, () => {
          const verdict = launchExitFallback(fallbackArgs);
          return {
            name: "launch-exit",
            exit: verdict.exit,
            reason: launchExitReasonCode(verdict.reason),
          };
        }),
      );
      if (!row.exit) return INACTIVE_LAUNCH_EXIT;
      return { exit: true, reason: launchExitReasonOf(row.reason) };
    },
  };
}
