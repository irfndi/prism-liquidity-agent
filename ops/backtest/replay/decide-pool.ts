/**
 * Offline replay decision core over `QuantizedPoolContext` (#889 Slice 1).
 *
 * This core stays synchronous: its `decide-guards` kernels resolve through the
 * batched Blood seam (`./kernel-batch.ts` + `./decide-guards-blood.ts`), while
 * the remaining frozen replay mirrors supply the other families until they move
 * onto the same seam. It lives under `ops/backtest/replay/` so production code
 * never silently falls back to the TypeScript copies.
 */
import { entryConfidenceForMetrics } from "../../../engine/strategy-service.js";
import {
  CONFIDENCE_EXIT_CRITICAL_PPM,
  CONFIDENCE_EXIT_FEE_IL_PPM,
  CONFIDENCE_EXIT_STRONG_PPM,
  driftEnterGateRejected,
  evaluateEnterCandidateVerdict,
  evaluateFeeIlExit,
  evaluateHotWindowExitVerdict,
  evaluateTrailingStopExit,
  evaluateVolumeAuthExit,
  evaluateYieldRegressionExit,
  economicExitMature,
  feeIlEnterFloorRejected,
  feeIlExitGateFlags,
  trailingDrawdownGuardInput,
  type EnterCandidateVerdict,
  type EnterGateReject,
  type ExitGateVerdict,
  type TrailingExitGateVerdict,
} from "../../../engine/cycle/decide-pool.js";
import { feeIlModelOutsideGrid } from "../../../engine/blood-fee-il-kernels.js";
import type { HoldBiasInput, YieldRegressionDecision } from "./decide-guards-blood.js";
import type { ReplayKernels } from "./replay-kernels.js";
import { evaluateReplayRisk } from "./risk-replay.js";
import {
  bpsToFraction,
  milliToRate,
  priceFixedToUsd,
  ppmToRate,
  quantizeMicroUsd,
  quantizePpm,
  type QuantizedAccountFacts,
  type QuantizedDecisionPolicy,
  type QuantizedPoolContext,
} from "../../../engine/cycle/quantized-pool-context.js";
import { microUsdToUsd, usdBelowUsdThreshold } from "../../../engine/fixed-usd.js";
import { taggedExitReason } from "../../../engine/exit-reason.js";
import { describeFeeDecayExit, isFeeDecayNormalLane } from "../../../engine/fee-decay-exit.js";
import {
  ENTRY_SIZE_CAP_USD,
  computeEntrySizeUsd,
  dynamicMinEntrySizeUsd,
} from "../../../engine/entry-sizing.js";
import { dynamicMaxEntrySizeUsd } from "../../../engine/entry-sizing-replay.js";
import { expectedEnterProfitUsd } from "../../../engine/fee-capture.js";
import { positionLossCapReasoning } from "../../../engine/position-loss-cap.js";
import { taExhaustionReasoning } from "../../../engine/ta-exhaustion.js";
import {
  replayTaExhaustionLabel,
  replayTaExhaustionNetPnlUsd,
} from "../../../engine/ta-exhaustion-replay.js";
import { taExhaustionSignals } from "../../../engine/ta-exhaustion.js";
import type { RiskConfig } from "../../../engine/risk-service.js";
import type { RiskContext } from "../../../engine/services.js";
import type { BinArray, PoolState } from "../../../engine/types.js";
import type { ActionType, AgentDecision } from "../../../engine/types.js";

// oxlint-disable-next-line complexity -- composite-score projection over the quantized pool facts.
function metricsView(pool: QuantizedPoolContext["pool"]) {
  const tvlUsd = usdOf(pool.tvlMicro);
  // SAFETY: the composite formulas only read these projected fields; the remaining PoolState fields are display/venue metadata unused by them.
  const poolView = {
    address: pool.address,
    tvlUsd,
    tvlUsdMicro:
      pool.tvlMicro !== null && Number.isSafeInteger(Number(pool.tvlMicro))
        ? Number(pool.tvlMicro)
        : undefined,
    binStep: pool.binStep ?? Number.NaN,
    statsSource: pool.statsSource === "unknown" ? undefined : pool.statsSource,
    volume24hUsd: usdOf(pool.volume24hMicro),
    fees24hUsd: usdOf(pool.fees24hMicro),
    activeBinId: pool.activeBinId ?? Number.NaN,
  } as PoolState;
  return {
    pool: poolView,
    // SAFETY: the composite score/confidence formulas never touch binArray.
    binArray: {} as BinArray,
    tvlVelocity: ppmToRate(pool.tvlVelocityPpm) ?? Number.NaN,
    feeIlRatio: ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN,
    volumeAuthenticity: milliToRate(pool.volumeAuthMilli) ?? Number.NaN,
    volumeAuthenticityMilli: pool.volumeAuthMilli ?? undefined,
    binUtilization: ppmToRate(pool.binUtilizationPpm) ?? Number.NaN,
    binUtilizationActive: pool.binUtilizationActive ?? undefined,
    binUtilizationTotal: pool.binUtilizationTotal ?? undefined,
    provenance: pool.provenance,
    binUtilizationKnown: pool.known.binUtilization,
    farmAprPct: pool.farmAprPctBps === null ? null : pool.farmAprPctBps / 100,
    netDriftBins: pool.netDriftBins ?? 0,
  };
}

// ─── Replay verdict projections over the shared gates ───────────────────────

export function evaluateReplayVolumeAuthExit(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): ExitGateVerdict {
  const { pool, policy, position } = context;
  const authMilli = pool.volumeAuthMilli;
  const floorMilli = policy.volumeAuthThresholdMilli;
  const fires =
    position !== null && pool.known.volumeMeasured && authMilli !== null && floorMilli !== null
      ? kernels.volumeAuthExitFires({ measured: true, authMilli, floorMilli })
      : false;
  return evaluateVolumeAuthExit(context, { fires });
}

function holdBiasInputForPosition(
  context: QuantizedPoolContext,
  position: NonNullable<QuantizedPoolContext["position"]>,
): HoldBiasInput {
  return {
    enabled: context.policy.holdBiasEnabled,
    outOfRange: position.outOfRange,
    known: position.currentValueMicro !== null && position.depositedMicro !== null,
    currentMicro: position.currentValueMicro ?? 0n,
    depositedMicro: position.depositedMicro ?? 0n,
  };
}

export function evaluateReplayFeeIlExit(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): ExitGateVerdict {
  const { pool, position } = context;
  const flags = feeIlExitGateFlags(context);
  const fires = pool.feeIlModel === null ? false : kernels.feeIlExitFires(pool.feeIlModel, flags);
  const holdBiasSuppressed =
    position === null
      ? false
      : kernels.guards.holdBiasSuppressed(holdBiasInputForPosition(context, position));
  return evaluateFeeIlExit(context, {
    fires,
    holdBiasSuppressed,
    domainRejected: pool.feeIlModel !== null && feeIlModelOutsideGrid(pool.feeIlModel),
  });
}

export function evaluateReplayTrailingStopExit(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): TrailingExitGateVerdict {
  const input = trailingDrawdownGuardInput(context);
  const breached = input === null ? false : kernels.trailingDrawdownBreached(input);
  const position = context.position;
  const isLaunch = position?.positionMode === "launch";
  const breachCount = kernels.guards.nextTrailingBreachCount(
    isLaunch,
    breached,
    position?.trailingBreachCount ?? 0,
  );
  const confirmFires = kernels.guards.trailingConfirmFires(
    isLaunch,
    breached,
    breachCount,
    context.policy.trailingStopConfirmCycles,
  );
  return evaluateTrailingStopExit(context, { breached, breachCount, confirmFires });
}

export function evaluateReplayFeeIlEnterFloorRejected(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): boolean {
  const { pool, policy } = context;
  let kernelBlocked = false;
  if (
    policy.ilProtectionEnabled &&
    pool.known.feesMeasured &&
    pool.feeIlRatioPpm !== null &&
    policy.feeIlHardFloorPpm !== null
  ) {
    kernelBlocked =
      pool.feeIlModel === null
        ? true
        : kernels.feeIlEnterBlocked(
            pool.feeIlModel,
            { feesMeasured: true, ilProtectionEnabled: true },
            BigInt(policy.feeIlHardFloorPpm) * 1000n,
          );
  }
  return feeIlEnterFloorRejected(context, kernelBlocked);
}

function replayFeeIlCandidateLegPasses(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): boolean {
  const { pool, policy } = context;
  if (!pool.known.feesMeasured) return true;
  if (pool.feeIlModel === null || policy.minFeeIlRatioPpm === null) return false;
  return kernels.feeIlCandidatePasses(
    pool.feeIlModel,
    true,
    BigInt(policy.minFeeIlRatioPpm) * 1500n,
  );
}

export function evaluateReplayEnterCandidate(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): EnterCandidateVerdict {
  return evaluateEnterCandidateVerdict(context, {
    feeIlPasses: replayFeeIlCandidateLegPasses(context, kernels),
  });
}

// ─── Shared verdict shapes ──────────────────────────────────────────────────

export interface DecidePoolResult {
  readonly action: ActionType;
  readonly confidencePpm: number | null;
  readonly reasoning: string;
  readonly positionSizeMicro: bigint | null;
  readonly riskApproved: boolean;
  readonly riskReason: string;
  readonly adjustedSizeMicro: bigint | null;
  readonly trailingBreachCount: number;
  readonly rejectTag: string | null;
  readonly exit: DecidePoolExitSummary;
  readonly enter: EnterCandidateVerdict;
}

interface DecidePoolExitSummary {
  readonly hotReason: string | null;
  readonly lossCapReason: string | null;
  readonly taReason: string | null;
  readonly ilDominanceReason: string | null;
  readonly volumeAuthReason: string | null;
  readonly feeDecayReason: string | null;
  readonly feeIlReason: string | null;
  readonly yieldReason: string | null;
  readonly trailingReason: string | null;
  readonly exitConfidencePpm: number | null;
  readonly trailingBreachCount: number;
}

// ─── Dequantization boundary helpers (formula/display only) ─────────────────

function usdOf(micro: bigint | null): number {
  return micro === null ? Number.NaN : microUsdToUsd(micro);
}

function usdOrNull(micro: bigint | null): number | null {
  return micro === null ? null : microUsdToUsd(micro);
}

// ─── EXIT predicates (offline replay chain) ─────────────────────────────────

function noExit(tag: string, confidencePpm: number): ExitGateVerdict {
  return {
    tag,
    fires: false,
    suppressedByHoldBias: false,
    confidencePpm,
    reasoning: null,
  };
}

/** [fee-decay] normal-lane 1h-fee decay EXIT over quantized micro/ppm inputs. */
// oxlint-disable-next-line complexity -- quantized fee-decay input projection onto the shared predicate.
function evaluateFeeDecayExit(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): ExitGateVerdict {
  const tag = "fee-decay";
  const { policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  if (!policy.feeDecayExitEnabled) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  const currentFees1hUsd = usdOrNull(position.feeDecayCurrentFees1hMicro);
  const peakFees1hUsd = usdOrNull(position.feeDecayPeakFees1hMicro);
  const decayPct = ppmToRate(policy.feeDecayExitPpm) ?? Number.NaN;
  const ageMs = position.ageMs ?? Number.NaN;
  const nonUnderwater =
    position.currentValueMicro !== null &&
    position.depositedMicro !== null &&
    position.currentValueMicro * 10n >= position.depositedMicro * 9n;
  const fires = kernels.feeDecayFires({
    enabled: true,
    normalLane: isFeeDecayNormalLane(position.positionMode),
    ageMs,
    minAgeMs: policy.feeDecayExitMinAgeMs ?? Number.NaN,
    decayPct,
    currentFees1hUsd,
    peakFees1hUsd,
    holdBiasEnabled: policy.holdBiasEnabled,
    inRange: !position.outOfRange,
    nonUnderwater,
  });
  if (!fires || currentFees1hUsd === null || peakFees1hUsd === null) {
    return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_STRONG_PPM,
    reasoning: taggedExitReason(
      "fee-decay",
      describeFeeDecayExit({
        currentFees1hUsd,
        peakFees1hUsd,
        decayPct,
        ageMs: Number.isFinite(ageMs) ? ageMs : 0,
      }),
    ),
  };
}

/** Ordered normal-lane economic exit chain (volume-auth → fee-decay →
 *  fee-IL → yield-regression → trailing), short-circuiting so the trailing
 *  counter transitions only when trailing is actually reached. */
// oxlint-disable-next-line complexity -- ordered short-circuit exit chain over quantized verdicts.
function evaluateEconomicExitChain(context: QuantizedPoolContext, kernels: ReplayKernels) {
  const position = context.position;
  const prevBreach = position?.trailingBreachCount ?? 0;
  const volumeAuth = evaluateReplayVolumeAuthExit(context, kernels);
  const feeDecay = volumeAuth.fires
    ? noExit("fee-decay", CONFIDENCE_EXIT_STRONG_PPM)
    : evaluateFeeDecayExit(context, kernels);
  const feeIl =
    volumeAuth.fires || feeDecay.fires
      ? noExit("fee-il", CONFIDENCE_EXIT_FEE_IL_PPM)
      : evaluateReplayFeeIlExit(context, kernels);
  const yieldDecision: YieldRegressionDecision =
    position === null
      ? { fires: false, suppressedByHoldBias: false }
      : kernels.guards.yieldRegression({
          mature: economicExitMature(context, position),
          isLaunch: position.positionMode === "launch",
          datapi: context.pool.statsSource === "datapi",
          currentAprBps: context.pool.feeAprPctBps,
          entryAprBps: position.entryAprPctBps,
          regressionPpm: context.policy.yieldRegressionPpm,
          holdBias: holdBiasInputForPosition(context, position),
        });
  const yieldRegression =
    volumeAuth.fires || feeDecay.fires || feeIl.fires
      ? noExit("yield-regression", CONFIDENCE_EXIT_CRITICAL_PPM)
      : evaluateYieldRegressionExit(context, yieldDecision);
  const trailingReached = !(
    volumeAuth.fires ||
    feeDecay.fires ||
    feeIl.fires ||
    yieldRegression.fires
  );
  const trailing: TrailingExitGateVerdict = trailingReached
    ? evaluateReplayTrailingStopExit(context, kernels)
    : {
        ...noExit("trailing-stop", CONFIDENCE_EXIT_STRONG_PPM),
        breachCount: prevBreach,
        requiredCycles: context.policy.trailingStopConfirmCycles,
      };
  const fired =
    [volumeAuth, feeDecay, feeIl, yieldRegression, trailing].find((v) => v.fires) ?? null;
  return {
    volumeAuth,
    feeDecay,
    feeIl,
    yieldRegression,
    trailing,
    fired,
    trailingBreachCount: trailingReached ? trailing.breachCount : prevBreach,
  };
}

function resolveHotWindowReason(context: QuantizedPoolContext): string | null {
  return evaluateHotWindowExitVerdict(context).reasoning;
}

function resolveLossCapReason(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): string | null {
  const { position, policy } = context;
  if (position === null || policy.maxPositionLossBps === null) return null;
  const floorBps = Math.min(policy.maxPositionLossBps, 10_000);
  if (floorBps <= 0) return null;
  if (
    position.depositedMicro === null ||
    position.depositedMicro <= 0n ||
    position.currentValueMicro === null ||
    position.cumulativeFeesMicro < 0n ||
    position.cumulativeRewardsMicro < 0n
  ) {
    return null;
  }
  if (
    !kernels.guards.lossCapBreached({
      valid: true,
      depositedMicro: position.depositedMicro,
      currentMicro: position.currentValueMicro,
      feesMicro: position.cumulativeFeesMicro,
      rewardsMicro: position.cumulativeRewardsMicro,
      floorBps,
    })
  ) {
    return null;
  }
  return positionLossCapReasoning({
    depositedUsd: microUsdToUsd(position.depositedMicro),
    currentValueUsd: microUsdToUsd(position.currentValueMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    maxLossPct: floorBps / 10_000,
  });
}

interface DecodedTaPolicy {
  readonly enabled: boolean;
  readonly rsiThreshold: number;
  readonly minHoldMs: number;
  readonly minNetUsd: number;
  readonly minNetPct: number;
}

function decodeTaPolicy(
  taPolicy: NonNullable<QuantizedDecisionPolicy["taPolicy"]>,
): DecodedTaPolicy {
  return {
    enabled: taPolicy.enabled,
    rsiThreshold: ppmToRate(taPolicy.rsiThresholdPpm) ?? Number.NaN,
    minHoldMs: taPolicy.minHoldMs ?? 0,
    minNetUsd: taPolicy.minNetMicro !== null ? microUsdToUsd(taPolicy.minNetMicro) : 0,
    minNetPct: ppmToRate(taPolicy.minNetPctPpm) ?? 0,
  };
}

function resolveTaVote(
  closes: readonly number[],
  ageMs: number,
  taPolicy: DecodedTaPolicy,
  kernels: ReplayKernels,
): ReturnType<typeof taExhaustionSignals> {
  if (!taPolicy.enabled) return null;
  const minHoldMs = Number.isFinite(taPolicy.minHoldMs) ? Math.max(taPolicy.minHoldMs, 0) : 0;
  if (!(ageMs >= minHoldMs)) return null;
  const signals = taExhaustionSignals(closes, taPolicy.rsiThreshold);
  if (signals === null) return null;
  const confluent = kernels.taExhaustedFires({
    rsiOverbought: signals.rsiOverbought,
    aboveBbUpper: signals.aboveBbUpper,
    macdFirstGreen: signals.macdFirstGreen,
  });
  return confluent ? signals : null;
}

function resolveTaExitReason(context: QuantizedPoolContext, kernels: ReplayKernels): string | null {
  const { position, policy } = context;
  if (position === null) return null;
  if (position.taClosesFixed === null || policy.taPolicy === null || position.ageMs === null) {
    return null;
  }
  const closes = position.taClosesFixed.map((close) => priceFixedToUsd(close));
  const ageMs = position.ageMs;
  const taPolicy = decodeTaPolicy(policy.taPolicy);
  const vote = resolveTaVote(closes, ageMs, taPolicy, kernels);
  if (vote === null) return null;
  const netPnlUsd = replayTaNetPnlUsd(context, ageMs);
  const depositedMicro = position.depositedMicro;
  const passes = kernels.taProfitFloorPasses({
    netPnlUsd,
    minNetUsd: taPolicy.minNetUsd,
    minNetPct: taPolicy.minNetPct,
    depositedUsd: depositedMicro === null ? undefined : microUsdToUsd(depositedMicro),
  });
  if (!passes) return null;
  return taExhaustionReasoning(vote, netPnlUsd, replayTaExhaustionLabel(netPnlUsd));
}

// oxlint-disable-next-line complexity -- TA projection branches on projection-cost/close-cost presence.
function replayTaNetPnlUsd(context: QuantizedPoolContext, ageMs: number): number {
  const { position, policy } = context;
  if (position === null) return Number.NaN;
  const currentMicro = position.currentValueMicro;
  const depositedMicro = position.depositedMicro;
  if (currentMicro === null || depositedMicro === null) return Number.NaN;
  const rebalanceMicro = policy.taRebalanceCostsMicro ?? 0n;
  if (policy.taProjectionCloseCostMicro !== null) {
    const grossMicro =
      currentMicro +
      position.cumulativeFeesMicro +
      position.cumulativeRewardsMicro -
      depositedMicro -
      rebalanceMicro;
    const netMicro = grossMicro - policy.taProjectionCloseCostMicro;
    return microUsdToUsd(netMicro);
  }
  const closeCosts = policy.taCloseCosts;
  return replayTaExhaustionNetPnlUsd({
    depositedUsd: microUsdToUsd(depositedMicro),
    currentValueUsd: microUsdToUsd(currentMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    pendingFeesUsd: 0,
    pendingRewardsUsd: 0,
    rebalanceCostsUsd: microUsdToUsd(rebalanceMicro),
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs,
    paperTrading: true,
    swapCostPct: closeCosts ? (bpsToFraction(closeCosts.swapCostPctBps) ?? undefined) : undefined,
    harvestCostUsd: closeCosts ? (usdOrNull(closeCosts.harvestCostMicro) ?? undefined) : undefined,
    conversionCostPct: closeCosts
      ? (bpsToFraction(closeCosts.conversionCostPctBps) ?? undefined)
      : undefined,
    txCostUsd: closeCosts ? (usdOrNull(closeCosts.txCostMicro) ?? undefined) : undefined,
  });
}

// oxlint-disable-next-line complexity -- IL-dominance quantized guard ladder.
function resolveIlDominanceReason(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): string | null {
  const { position, policy } = context;
  if (!policy.ilProtectionEnabled || position === null) return null;
  if (!position.outOfRange) return null;
  if (
    position.hodlValueMicro === null ||
    position.currentValueMicro === null ||
    position.currentValueMicro < 0n
  ) {
    return null;
  }
  const factorPpm = policy.ilDominanceExitFactorPpm;
  const minMicro = policy.ilDominanceMinMicro;
  if (factorPpm === null || minMicro === null) return null;
  const feesMicro = position.cumulativeFeesMicro;
  if (
    !kernels.guards.ilDominanceFires({
      enabled: true,
      outOfRange: true,
      known: true,
      hodlMicro: position.hodlValueMicro,
      currentMicro: position.currentValueMicro,
      feesMicro,
      factorPpm,
      minMicro,
    })
  ) {
    return null;
  }
  const ilMicro = position.hodlValueMicro - position.currentValueMicro;
  const ilUsd = microUsdToUsd(ilMicro);
  const feesUsd = microUsdToUsd(feesMicro);
  const factor = ppmToRate(factorPpm) ?? Number.NaN;
  return `IL dominance: $${ilUsd.toFixed(2)} IL exceeds ${factor}× cumulative fees ($${feesUsd.toFixed(2)}) while out of range`;
}

// ─── ENTER sizing + gates (replay semantics) ────────────────────────────────

function replayMaxEntrySizeUsd(context: QuantizedPoolContext): number | undefined {
  const { policy, account } = context;
  if (policy.maxEntrySizeMicro === null && policy.maxEntrySizePctBps === null) return undefined;
  return dynamicMaxEntrySizeUsd({
    equityUsd: usdOf(account.portfolioValueMicro),
    maxEntrySizeUsd:
      policy.maxEntrySizeMicro !== null
        ? microUsdToUsd(policy.maxEntrySizeMicro)
        : ENTRY_SIZE_CAP_USD,
    maxEntrySizePct: bpsToFraction(policy.maxEntrySizePctBps),
  });
}

interface ReplayEntrySize {
  readonly sizeMicro: bigint | null;
  readonly reject: EnterGateReject | null;
}

function replayEntrySize(context: QuantizedPoolContext): ReplayEntrySize {
  const { policy, account } = context;
  const walletMicro = account.walletBalanceMicro;
  const proposedMicro = account.proposedSizeMicro;
  const maxUsd = replayMaxEntrySizeUsd(context);
  let rawSizeUsd: number;
  if (walletMicro === null) {
    rawSizeUsd = usdOf(proposedMicro);
  } else {
    rawSizeUsd = computeEntrySizeUsd({
      walletBalanceUsd: microUsdToUsd(walletMicro),
      tvlUsd: usdOf(context.pool.tvlMicro),
      maxSizeUsd: maxUsd,
      floorUsd:
        policy.entrySizeFloorMicro !== null ? microUsdToUsd(policy.entrySizeFloorMicro) : undefined,
    });
  }
  const sizeUsd = maxUsd !== undefined ? Math.min(rawSizeUsd, maxUsd) : rawSizeUsd;
  const sizeMicro = quantizeMicroUsd(sizeUsd);
  if (walletMicro !== null) {
    const floorUsd =
      policy.entrySizeFloorMicro !== null ? microUsdToUsd(policy.entrySizeFloorMicro) : 10;
    if (usdBelowUsdThreshold(sizeUsd, undefined, floorUsd)) {
      return {
        sizeMicro,
        reject: {
          tag: "[entry-size]",
          reasoning: `[entry-size] proposed $${sizeUsd.toFixed(2)} < floor $${floorUsd}`,
        },
      };
    }
  }
  return { sizeMicro, reject: null };
}

function replayMinTicketReject(
  context: QuantizedPoolContext,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const { policy, account } = context;
  const equityUsd = usdOf(account.portfolioValueMicro);
  const minEntrySizeUsd =
    policy.minEntrySizeMicro !== null ? microUsdToUsd(policy.minEntrySizeMicro) : undefined;
  const minEntrySizePct = bpsToFraction(policy.minEntrySizePctBps) ?? undefined;
  const effectiveMin = dynamicMinEntrySizeUsd({
    equityUsd,
    minEntrySizeUsd,
    minEntrySizePct,
  });
  return proposedSizeUsd > 0 && usdBelowUsdThreshold(proposedSizeUsd, undefined, effectiveMin)
    ? {
        tag: "[min-ticket]",
        reasoning: `[min-ticket] proposed $${proposedSizeUsd.toFixed(2)} < minimum ticket $${effectiveMin.toFixed(2)} — skipped, not raised`,
      }
    : null;
}

// oxlint-disable-next-line complexity -- expected-profit input projection + quantized gate.
function resolveExpectedProfitReject(
  context: QuantizedPoolContext,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const ep = context.policy.expectedProfit;
  if (ep === null) return null;
  const dailyFeesUsd = usdOrNull(ep.dailyFeesMicro);
  if (dailyFeesUsd === null || !(proposedSizeUsd > 0)) return null;
  const holdingDays = ppmToRate(ep.holdingDaysPpm) ?? Number.NaN;
  const expected = expectedEnterProfitUsd({
    dailyFeesUsd,
    positionSizeUsd: proposedSizeUsd,
    poolTvlUsd: usdOf(context.pool.tvlMicro),
    rangeHalfWidthBins: ep.rangeHalfWidthBins ?? Number.NaN,
    binStep: context.pool.binStep ?? Number.NaN,
    volatilityStddev: ppmToRate(ep.volatilityStddevPpm) ?? Number.NaN,
    holdingDays,
    swapCostPct: bpsToFraction(ep.swapCostPctBps) ?? undefined,
    harvestCostUsd: usdOrNull(ep.harvestCostMicro) ?? undefined,
    conversionCostPct: bpsToFraction(ep.conversionCostPctBps) ?? undefined,
    txCostUsd: usdOrNull(ep.txCostMicro) ?? undefined,
    timeInRangePct: bpsToFraction(ep.timeInRangePctBps) ?? Number.NaN,
  });
  const minNetUsd = ep.minNetMicro !== null ? microUsdToUsd(ep.minNetMicro) : 0;
  if (expected === null || expected > minNetUsd) return null;
  return {
    tag: "[expected-profit]",
    reasoning: `[expected-profit] expected net $${expected.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${proposedSizeUsd.toFixed(0)}) — fees do not cover entry/exit costs`,
  };
}

function resolvePreCandidateGateReject(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): EnterGateReject | null {
  const { pool, policy } = context;
  const code = kernels.guards.preCandidateRejectCode(
    policy.taEnterBlocked,
    driftEnterGateRejected(context),
    evaluateReplayFeeIlEnterFloorRejected(context, kernels),
  );
  if (code === 1) {
    return {
      tag: "[ta-gate]",
      reasoning: "[ta-gate] extended top or broken support — no momentum entry",
    };
  }
  if (code === 2) {
    const netDriftBins = pool.netDriftBins ?? 0;
    return {
      tag: "[drift-gate]",
      reasoning: `[drift-gate] net drift ${netDriftBins} bins below floor — falling price, no momentum entry`,
    };
  }
  if (code === 3) {
    const ratio = ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN;
    const minimum = ppmToRate(policy.feeIlHardFloorPpm) ?? Number.NaN;
    return {
      tag: "[fee-il-gate]",
      reasoning: `[fee-il-gate] Fee/IL ratio ${ratio.toFixed(2)} below minimum ${minimum}`,
    };
  }
  return null;
}

interface PreparedEnter {
  readonly confidencePpm: number | null;
  readonly proposedSizeMicro: bigint | null;
  readonly reject: EnterGateReject | null;
  readonly candidate: EnterCandidateVerdict;
}

// oxlint-disable-next-line complexity -- ENTER sizing/gate preparation sequence.
function prepareEnter(context: QuantizedPoolContext, kernels: ReplayKernels): PreparedEnter {
  const metrics = metricsView(context.pool);
  const confidence = entryConfidenceForMetrics(metrics, {
    referenceBins: context.policy.momentumReferenceBins ?? 20,
    confBoost: ppmToRate(context.policy.momentumConfBoostPpm) ?? Number.NaN,
  });
  const confidencePpm = quantizePpm(confidence);
  const candidate = evaluateReplayEnterCandidate(context, kernels);
  const preGateReject = resolvePreCandidateGateReject(context, kernels);
  if (preGateReject !== null) {
    return {
      confidencePpm,
      proposedSizeMicro: context.account.proposedSizeMicro,
      reject: preGateReject,
      candidate,
    };
  }
  if (!candidate.passed) {
    return {
      confidencePpm,
      proposedSizeMicro: context.account.proposedSizeMicro,
      reject: {
        tag: candidate.tag ?? "[candidate-gate]",
        reasoning: candidate.reasoning ?? "",
      },
      candidate,
    };
  }
  const sized = replayEntrySize(context);
  if (sized.reject !== null) {
    return {
      confidencePpm,
      proposedSizeMicro: sized.sizeMicro,
      reject: sized.reject,
      candidate,
    };
  }
  // Allocation basis: expected-profit prices the CAPPED deposit, not the
  // pre-allocation proposal.
  const portfolioUsd = usdOf(context.account.portfolioValueMicro);
  const allocPct = bpsToFraction(context.policy.risk.maxPerPoolAllocationBps) ?? Number.NaN;
  const exposureUsd = usdOf(context.account.poolExposureMicro);
  const headroomUsd = Math.max(portfolioUsd * allocPct - exposureUsd, 0);
  const sizedUsd = sized.sizeMicro !== null ? microUsdToUsd(sized.sizeMicro) : Number.NaN;
  const proposedSizeUsd = Math.min(sizedUsd, headroomUsd);
  const proposedSizeMicro = quantizeMicroUsd(proposedSizeUsd);
  const minTicketReject = replayMinTicketReject(context, proposedSizeUsd);
  if (minTicketReject !== null) {
    return { confidencePpm, proposedSizeMicro, reject: minTicketReject, candidate };
  }
  const profitReject = resolveExpectedProfitReject(context, proposedSizeUsd);
  if (profitReject !== null) {
    return { confidencePpm, proposedSizeMicro, reject: profitReject, candidate };
  }
  return { confidencePpm, proposedSizeMicro, reject: null, candidate };
}

// ─── Exit context assembly ──────────────────────────────────────────────────

interface ResolvedExitContext {
  readonly summary: DecidePoolExitSummary;
  readonly action: ActionType;
  readonly hotWindowOwnsPool: boolean;
}

function emptyExitSummary(trailingBreachCount: number): DecidePoolExitSummary {
  return {
    hotReason: null,
    lossCapReason: null,
    taReason: null,
    ilDominanceReason: null,
    volumeAuthReason: null,
    feeDecayReason: null,
    feeIlReason: null,
    yieldReason: null,
    trailingReason: null,
    exitConfidencePpm: null,
    trailingBreachCount,
  };
}

// oxlint-disable-next-line complexity -- ordered exit-context resolution across hot-window/deterministic/economic chains.
function resolveExitContext(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): ResolvedExitContext {
  const position = context.position;
  if (position === null) {
    return {
      summary: emptyExitSummary(0),
      action: "ENTER",
      hotWindowOwnsPool: false,
    };
  }
  const hotWindowOwnsPool =
    position.positionMode === "hot-window" && context.policy.hotWindow !== null;
  if (hotWindowOwnsPool) {
    const hotReason = resolveHotWindowReason(context);
    const summary: DecidePoolExitSummary = {
      ...emptyExitSummary(position.trailingBreachCount),
      hotReason,
      exitConfidencePpm: hotReason !== null ? CONFIDENCE_EXIT_CRITICAL_PPM : null,
    };
    return {
      summary,
      action: hotReason !== null ? "EXIT" : "HOLD",
      hotWindowOwnsPool: true,
    };
  }
  const lossCapReason = resolveLossCapReason(context, kernels);
  const taReason = lossCapReason !== null ? null : resolveTaExitReason(context, kernels);
  const ilDominanceReason =
    lossCapReason !== null || taReason !== null ? null : resolveIlDominanceReason(context, kernels);
  const priorDeterministic =
    lossCapReason !== null || taReason !== null || ilDominanceReason !== null;
  const chain = priorDeterministic
    ? {
        volumeAuth: noExit("volume-authenticity", CONFIDENCE_EXIT_STRONG_PPM),
        feeDecay: noExit("fee-decay", CONFIDENCE_EXIT_STRONG_PPM),
        feeIl: noExit("fee-il", CONFIDENCE_EXIT_FEE_IL_PPM),
        yieldRegression: noExit("yield-regression", CONFIDENCE_EXIT_CRITICAL_PPM),
        trailing: {
          ...noExit("trailing-stop", CONFIDENCE_EXIT_STRONG_PPM),
          breachCount: position.trailingBreachCount,
          requiredCycles: context.policy.trailingStopConfirmCycles,
        },
        fired: null,
        trailingBreachCount: position.trailingBreachCount,
      }
    : evaluateEconomicExitChain(context, kernels);
  const volumeAuthReason = chain.volumeAuth.fires ? chain.volumeAuth.reasoning : null;
  const feeDecayReason = chain.feeDecay.fires ? chain.feeDecay.reasoning : null;
  const feeIlReason = chain.feeIl.fires ? chain.feeIl.reasoning : null;
  const yieldReason = chain.yieldRegression.fires ? chain.yieldRegression.reasoning : null;
  const trailingReason = chain.trailing.fires ? chain.trailing.reasoning : null;
  // Confidence ladder in live chain order (only one reason fires).
  const winner = kernels.guards.exitLadderWinner({
    lossCap: lossCapReason !== null,
    ta: taReason !== null,
    ilDominance: ilDominanceReason !== null,
    yieldRegression: yieldReason !== null,
    feeDecay: feeDecayReason !== null,
    feeIl: feeIlReason !== null,
    volumeAuth: volumeAuthReason !== null,
    trailing: trailingReason !== null,
  });
  const action: ActionType = winner.code !== 0 ? "EXIT" : "HOLD";
  const summary: DecidePoolExitSummary = {
    hotReason: null,
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
    trailingReason,
    exitConfidencePpm: winner.code !== 0 ? winner.confidencePpm : null,
    trailingBreachCount: chain.trailingBreachCount,
  };
  return { summary, action, hotWindowOwnsPool: false };
}

function describeReplayDecision(
  action: ActionType,
  ...reasons: ReadonlyArray<string | null>
): string {
  const fired = reasons.find((reason) => reason !== null);
  if (fired !== undefined) return fired;
  if (action === "ENTER") return "Replay entry passed strategy gates";
  return "Replay position remains within trailing-stop limit";
}

// ─── Risk/accounting verdict over quantized facts ───────────────────────────

function riskConfigFromPolicy(policy: QuantizedDecisionPolicy): RiskConfig {
  const r = policy.risk;
  const config: RiskConfig = {
    confidenceThreshold: ppmToRate(r.confidenceThresholdPpm) ?? Number.NaN,
    maxRebalanceRangeBins: r.maxRebalanceRangeBins ?? Number.NaN,
    stopLossPct: bpsToFraction(r.stopLossBps) ?? Number.NaN,
    maxPerPoolAllocationPct: bpsToFraction(r.maxPerPoolAllocationBps) ?? Number.NaN,
    maxPositionsPerPool: r.maxPositionsPerPool ?? Number.NaN,
  };
  return r.entrySizeFloorMicro !== null
    ? { ...config, entrySizeFloorUsd: microUsdToUsd(r.entrySizeFloorMicro) }
    : config;
}

function riskContextFromAccount(
  context: QuantizedPoolContext,
  account: QuantizedAccountFacts,
): RiskContext {
  const openPositions = account.openPositions.map((position) => {
    const depositedUsd = usdOf(position.depositedMicro);
    const currentValueUsd = usdOf(position.currentValueMicro);
    return {
      id: position.positionId,
      poolAddress: position.poolAddress,
      poolName: position.poolAddress,
      lowerBinId: position.lowerBinId ?? 0,
      upperBinId: position.upperBinId ?? 0,
      liquidityShares: 0n,
      depositedUsd,
      currentValueUsd,
      unrealizedPnlUsd: currentValueUsd - depositedUsd,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  });
  return {
    openPositions,
    portfolioValueUsd: usdOf(account.portfolioValueMicro),
    recentPnlUsd: usdOf(account.recentPnlMicro),
    poolAddress: context.pool.address,
    activeBinId: account.activeBinId ?? context.pool.activeBinId ?? Number.NaN,
  };
}

function tagRiskRejection(reason: string): string {
  return /allocat|exposure|position cap|open positions|entry size|headroom/i.test(reason)
    ? "[alloc-gate]"
    : "[risk-gate]";
}

// ─── Unified pure decidePool core ───────────────────────────────────────────

/**
 * Pure pool-cycle decision over the edge-quantized context. Produces the
 * replay-equivalent decision (EXIT → HOLD/ENTER ordering, sizing, risk
 * verdict, trailing breach counter) and the structured verdicts the live
 * covered slice shares.
 */
export function decidePool(
  context: QuantizedPoolContext,
  kernels: ReplayKernels,
): DecidePoolResult {
  const exitContext = resolveExitContext(context, kernels);
  const prepared = prepareEnter(context, kernels);
  const exitConfidencePpm = exitContext.summary.exitConfidencePpm;
  const confidencePpm = exitConfidencePpm ?? prepared.confidencePpm;
  const action = exitContext.action;
  const proposedSizeMicro = prepared.proposedSizeMicro;
  const trailingBreachCount = exitContext.summary.trailingBreachCount;
  const exitSummary = exitContext.summary;
  if (action === "ENTER" && prepared.reject !== null) {
    return {
      action,
      confidencePpm,
      reasoning: prepared.reject.reasoning,
      positionSizeMicro: proposedSizeMicro,
      riskApproved: false,
      riskReason: prepared.reject.reasoning,
      adjustedSizeMicro: proposedSizeMicro,
      trailingBreachCount,
      rejectTag: prepared.reject.tag,
      exit: exitSummary,
      enter: prepared.candidate,
    };
  }
  const reasoning = describeReplayDecision(
    action,
    exitSummary.hotReason,
    exitSummary.lossCapReason,
    exitSummary.taReason,
    exitSummary.ilDominanceReason,
    exitSummary.volumeAuthReason,
    exitSummary.feeDecayReason,
    exitSummary.feeIlReason,
    exitSummary.yieldReason,
    exitSummary.trailingReason,
  );
  const decisionConfidence = ppmToRate(confidencePpm) ?? Number.NaN;
  const proposedSizeUsd = usdOf(proposedSizeMicro);
  const decision: AgentDecision = {
    action,
    poolAddress: context.pool.address,
    confidence: decisionConfidence,
    reasoning,
    ...(action === "ENTER" && { positionSizeUsd: proposedSizeUsd }),
  };
  if (action === "HOLD") {
    return {
      action,
      confidencePpm,
      reasoning,
      positionSizeMicro: proposedSizeMicro,
      riskApproved: true,
      riskReason: "HOLD executes nothing — risk gates skipped (live parity)",
      adjustedSizeMicro: proposedSizeMicro,
      trailingBreachCount,
      rejectTag: null,
      exit: exitSummary,
      enter: prepared.candidate,
    };
  }
  const riskResult = evaluateReplayRisk(
    riskConfigFromPolicy(context.policy),
    decision,
    riskContextFromAccount(context, context.account),
    kernels,
  );
  const adjustedSizeMicro =
    riskResult.adjustedSizeUsd !== undefined
      ? quantizeMicroUsd(riskResult.adjustedSizeUsd)
      : proposedSizeMicro;
  return {
    action,
    confidencePpm,
    reasoning,
    positionSizeMicro: proposedSizeMicro,
    riskApproved: riskResult.approved,
    riskReason: riskResult.reason,
    adjustedSizeMicro,
    trailingBreachCount,
    rejectTag: riskResult.approved ? null : tagRiskRejection(riskResult.reason),
    exit: exitSummary,
    enter: prepared.candidate,
  };
}

/** Export the dequantized reasoning helper surface for tests/adapters. */
interface ReplayDecisionFields {
  readonly confidence: number;
  readonly positionSizeUsd: number;
  readonly adjustedSizeUsd: number;
}

export function decidePoolResultToReplayFields(result: DecidePoolResult): ReplayDecisionFields {
  return {
    confidence: ppmToRate(result.confidencePpm) ?? Number.NaN,
    positionSizeUsd: usdOf(result.positionSizeMicro),
    adjustedSizeUsd: usdOf(result.adjustedSizeMicro),
  };
}
