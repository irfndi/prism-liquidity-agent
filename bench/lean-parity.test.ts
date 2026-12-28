// Lean-vs-TS parity: each vector asserts the Lean kernel in
// native/lean/PrismFormal/Kernels.lean agrees with the TS source of truth.
// TS floats map x100 via Math.round (see lean-parity-harness.ts header);
// every vector here uses exact hundredths, so the mapping is exact.
// Skips (does not fail) when the `prism-kernels` binary is absent.
//
// Traceability: clamp/nudge/evolve vectors mirror
// bench/threshold-evolution.test.ts; constants come from
// engine/strategy-service.ts (MIN_*_EVOLVED_*, MAX_FEE_IL_RATIO=20,
// driftGateRejected strict <); gate predicates mirror the private TS
// functions in engine/program.ts cited per vector.

import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  DLMMStrategy,
  clampThreshold,
  nudgeThreshold,
  entryMomentumBoost,
  normalEntryConfidence,
  entryConfidenceForMetrics,
  laneConfidenceFromMetrics,
  evaluateCandidateGates,
  MIN_FEE_IL_EVOLVED_MIN,
  MIN_FEE_IL_EVOLVED_MAX,
  MAX_FEE_IL_RATIO,
  weightedEntryScore,
  resolveRangeHalfWidth,
  baselineHalfWidthForBinStep,
  ADAPTIVE_RANGE_REFERENCE_STDDEV,
  MAX_SINGLE_POSITION_WIDTH_BINS,
  dipOffsetBinsForPct,
} from "../engine/strategy-service.js";
import {
  isTaExhausted,
  taExhaustionNetPnlUsd,
  taExhaustionReasoning,
  taExhaustionSignals,
  taExhaustionVote,
  TA_EXHAUSTION_DEFAULT_POLICY,
} from "../engine/ta-exhaustion.js";
import {
  frozenTaExhaustionEffectiveMinNetUsd as taExhaustionEffectiveMinNetUsd,
  frozenTaExhaustionPnlGateSatisfied as taExhaustionPnlGateSatisfied,
} from "../scripts/blood/oracle-ta-profit-floor.js";
import { frozenEvaluateFallingKnifeHysteresis as evaluateFallingKnifeHysteresis } from "../scripts/blood/oracle-falling-knife.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "../engine/normal-bidask-replay.js";
import { fractionToBps } from "../engine/downtrend-entry-guard.js";
import {
  downtrendGuardVerdictBps,
  evaluateDowntrendAndMcapGuard,
  mcapFloorVerdictMicro,
} from "../scripts/blood/oracle-downtrend-guard.js";
import { usdToMicroUsd } from "../engine/fixed-usd.js";
import type { TremorPositionState } from "../engine/tremor-exit.js";
import {
  compoundAllocationHeadroomUsd,
  paperCloseCostsUsd,
  resolveCompoundTargetUsd,
  stableDailyFeesUsd,
} from "../engine/fee-capture.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  projectDlmmProCandidateKernel,
  type DlmmProPaperConfig,
} from "../engine/dlmm-pro-paper-service.js";
import {
  DLMM_PRO_CANDIDATE_VECTORS,
  DLMM_PRO_MAX_HOLD_VECTORS,
} from "../scripts/blood/clmm-paper-dlmm-pro-vectors.js";
import type { DlmmProPoolObservation } from "../engine/dlmm-pro-market-service.js";
import { expectedAverageFeePct, feePctAt, type FeeSchedule } from "../engine/pool-kind.js";
import { expectedAverageFeePctFromNow } from "../engine/venues/dlmm-pro-readonly.js";
import { feeAprPctFrom24h } from "../engine/venues/readonly-http.js";
import {
  computeNetRealizedPnlUsd,
  computeTimeInRangePct,
  hasMeasuredEntryOverhead,
  scaleEntryLegsToAnchor,
} from "../engine/pnl.js";
import {
  computeHedgedNetPnl,
  computeTargetShortTokenQty,
  createHedgeShadowState,
  evaluateHedgeRebalance,
  hedgeShadowActive,
  type HedgeShadowConfig,
  type HedgeShadowState,
} from "../engine/hedge-model.js";
import {
  HOT_WINDOW_FRESH_STATS_MAX_AGE_MS,
  hotWindowEmptyDepthBandReason,
  needsHotWindowStatsRefresh,
} from "../engine/hot-window.js";
import { resolveUniversePageSize } from "../engine/market-gate.js";
import { applyEntryPercentageCeiling, ledgerPricingUnresolved } from "../engine/program.js";
import {
  MIN_ENTRY_EMPTY_BIN_MARGIN,
  classifyOorSide,
  minDipOffsetBins,
  resolveEntryRangeSupport,
} from "../engine/entry-range-guard.js";
import { frozenResolveFundedBinBoundsClamped } from "../scripts/blood/oracle-entry-band.js";
import { trailingRealizedPnlSumUsd } from "../engine/pnl-halt.js";
import { replayRollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltedFromCloses } from "../engine/ops-market-guards-replay.js";
import {
  DEFAULT_NET_BLEED_MIN_AGE_MS,
  computeTrailingDrawdown,
  isNetBleedCandidate,
  launchEquityTakeProfitTriggered,
  netBleedFires,
  resolveNetBleedMinAgeMs,
  trailingEquityUsd,
} from "../engine/cycle/launch-helpers.js";
import {
  evaluateRunnerRelist,
  isProvablyUnfilledSingleSidedY,
  planChaseUpRange,
} from "../engine/runner-chase-relist.js";
import {
  DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  resolveRealizedTimeInRangeMinTrackedMs,
} from "../engine/range-stats.js";
import {
  adjustedRebalanceBenefitCentsKernel,
  rebalanceVerdictKernel,
} from "../engine/blood-rebalance-force-kernels.js";
import { applyMinReentryFloor, redistributionDue } from "../scripts/blood/oracle-policy-guards.js";
import { nextTrailingBreachCount, trailingStopFires } from "../engine/cycle/evaluate-pool.js";
import {
  binVolatilityPriceBps,
  isHighVolatilityForPool,
  isHighVolatilityPriceBps,
} from "../engine/volatility-units.js";
import { cycleKnobDefinition, resolveCycleKnobResolution } from "../engine/config/cycle-units.js";
import {
  effectiveCyclesForDurationOracle as effectiveCyclesForDuration,
  isHighVolatilityPriceBpsMilliOracle as isHighVolatilityPriceBpsMilli,
  volatilityPriceBpsMilliOracle as volatilityPriceBpsMilli,
} from "../scripts/blood/oracle-config-units.js";
import {
  resolveExitMaturityMs,
  resolveTaMaturityFloorMs,
  yieldRegressionFires,
} from "../engine/hold-policy.js";
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";
import { rebaseAfterEconomicRebalance, trackPositionPeak } from "../ops/backtest.js";
import {
  hasCompatibleMeasuredStatsSourceOracle as hasCompatibleMeasuredStatsSource,
  isMeasuredStatsSourceOracle as isMeasuredStatsSource,
} from "../scripts/blood/oracle-provenance.js";
import {
  hasMeasuredFees,
  hasMeasuredVolume,
  type ActionType,
  type AgentDecision,
  type PoolMetrics,
  type PoolState,
  type OrcaPaperPositionRecord,
  type Position,
  type RaydiumPaperPositionRecord,
  type SettlementJobRecord,
  type StatsSource,
} from "../engine/types.js";
import { isTransientSettlementError, retryableJob } from "../engine/autonomous/settlement-retry.js";
import type { TaSignal } from "../engine/ta-signals.js";
import {
  computeVenueRealizedUsd,
  evaluateVenueLiveGate,
  positionClosable,
} from "../engine/venue-execution.js";
import { VENUE_CAPABILITIES, venueById, venueByProgramId } from "../engine/venue.js";
import { rebalanceAllowedForVenue } from "../engine/venue-math.js";
import { paperFeeAccrualIsClaimable } from "../engine/venue-paper.js";
import { createRaydiumClmmLiveAdapter } from "../engine/raydium-clmm-live.js";
import {
  FAKE_MINT_A,
  FAKE_MINT_B,
  FAKE_OWNER,
  FAKE_POOL_ID,
  createFakeRaydiumClmmPort,
  seedRawPosition,
} from "./raydium-clmm-fake.js";
import {
  isMarketRunnerPool,
  DEFAULT_RUNNER_MIN_FEE_APR,
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
} from "../engine/market-runner.js";
import { evaluateRisk, type RiskConfig } from "../engine/risk-service.js";
import { replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation } from "../engine/wallet-reserve-replay.js";
import type { RiskContext, RiskResult } from "../engine/services.js";
import {
  ENTRY_SIZE_FLOOR_USD,
  activeBandDepthCapUsd,
  computeSlotAwareEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
  isBelowMinTicket,
} from "../engine/entry-sizing.js";
import { settlementQuoteShortfallPct } from "../engine/autonomous-runtime.js";
import {
  SETTLEMENT_IMPACT_PROBE_DIVISORS,
  isUsableProbeChunk,
  settlementProbeChunk,
  settlementProbeRemainder,
} from "../scripts/blood/probe-spec.js";
import {
  computeCooldownForExit,
  isWinReentryEligible,
  mergePoolCooldown,
  nextOorExitCount,
} from "../engine/cooldown.js";
import {
  decomposePnl,
  pnlDecompositionInvariantHolds,
  sumPnlDecompositions,
} from "../engine/execution-reality.js";
import { decodeToken2022Mint } from "../engine/token2022-screen.js";
import {
  EXTENSION_TYPE_NUMBERS,
  defaultAccountStateData,
  mintCloseAuthorityData,
  nonTransferableData,
  pausableConfigData,
  permanentDelegateData,
  plainMintHeader,
  token2022MintBytes,
  transferFeeConfigData,
  transferHookData,
  zeroExtensionData,
} from "./token2022-mint-fixtures.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  MessageV1,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type TransactionConfig,
} from "@solana/web3.js";
import { computeExitImpactPct, exceedsExitImpactPct } from "../engine/exit-impact.js";
import {
  FALLING_KNIFE_DROP_PCT,
  isKnownFallingKnife,
  shouldSkipNewPoolForCycleBudget,
} from "../engine/scan-set.js";
import {
  evaluateRaydiumPaperExit,
  type RaydiumPaperConfig,
} from "../engine/raydium-paper-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import { evaluateOrcaPaperExit, type OrcaPaperConfig } from "../engine/orca-paper-service.js";
import type { OrcaPoolObservation } from "../engine/orca-market-service.js";
import {
  ANTHROPIC_SKYNET_CPMM_POOL,
  RBLX_SOL_CLMM_POOL,
  SOL_USDC_AMM_V4_POOL,
} from "./fixtures/raydium.js";
import {
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
  shouldScaleInRunner,
  shouldScaleInWinner,
} from "../engine/launch-position.js";
import { type BlizzVerdictCode } from "../engine/blizz-wallet-service.js";
import {
  blizzBoostIncludedKernel,
  isBlizzDisqualifiedKernel,
} from "../engine/blood-copy-signal-kernels.js";
import { replayEvaluateRwaMarketHoursGate as evaluateRwaMarketHoursGate } from "../engine/ops-market-guards-replay.js";
import { drawdownPct, solDailyDrawdownBreached } from "../engine/sol-equity.js";
import { computePoolScore, type PoolScoreInput } from "../engine/pool-score.js";
import {
  FEE_IL_EXIT_FLOOR,
  feeIlExitFires,
  type FeeIlExitInput,
} from "../scripts/blood/oracle-fee-il.js";
import { findConsecutiveLossTrips } from "../engine/pool-pnl-kill-switch.js";
import {
  isLeanAvailable,
  runLeanNat,
  runLeanBool,
  runLeanText,
  toMilli,
  toNat,
} from "./lean-parity-harness.js";
import {
  makerUnwindExpectation,
  projectMakerUnwindGas,
  projectMakerUnwindRow,
  type MakerUnwindCaseRow,
} from "../scripts/blood/maker-unwind-projection.js";
import {
  companionGuardExpectation,
  projectCompanionGuardRow,
  type CompanionGuardCaseInput,
} from "../scripts/blood/companion-guard-projection.js";
import {
  resolveSolBidBand,
  solBidPaperCloseCostsUsd,
  solBidResearchActive,
} from "../engine/sol-bid-research.js";
import {
  frozenSolBidObservationIsFilled as solBidObservationIsFilled,
  frozenSolBidWidthFeasible,
} from "../scripts/blood/oracle-sol-bid.js";
import {
  frozenIsNetBleedInRange as isNetBleedInRange,
  frozenScaleInBandLeg as scaleInBandLeg,
  frozenScaleInTopUpLegUsd as scaleInTopUpLegUsd,
} from "../scripts/blood/oracle-runner-guards.js";
import {
  buildSupportRangeEntryMeta,
  evaluateSupportRangeLifecycleExit,
  resolveSupportRangePlan,
  resolveSupportRangeTarget,
  selectNearestCredibleSupport,
  supportRangeActive,
  supportRangeWidthOk,
} from "../engine/support-range.js";

import {
  evaluateVersionPolicy,
  type EvaluateVersionPolicyInput,
} from "../engine/version-policy.js";
import { resolveMarketStageEntryPolicyOracle as resolveMarketStageEntryPolicy } from "../scripts/blood/oracle-market-stage.js";
import type { MarketStage } from "../engine/market-stage.js";
import {
  compareV2AgainstV1Route,
  computeJupiterV2NetOutputBreakdown,
  resolveJupiterV2ModeRoute,
} from "../engine/jupiter-v2-route.js";
import {
  JupiterV2VerificationError,
  assertRfqTransactionUnmodified,
  verifyJupiterV2Transaction,
} from "../engine/jupiter-v2-verify.js";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  compileFollowerCopySignalV2,
  signCopySignalV2,
  verifyCopySignalV2,
  type CopySignalV2Payload,
  type FollowerCopySignalV2Input,
} from "../engine/copy-signal-v2.js";
import {
  buildConfigPack,
  preparePackInstallToml,
  type ConfigPackInput,
} from "../engine/config-pack.js";
import { parseConfigTomlText } from "../engine/config-toml.js";
import { tokenBlockRowBlocksEnter } from "../engine/execution-helpers.js";

/**
 * The shipped ENTER volume-authenticity floor, passed explicitly to both the
 * TS gate and the Lean kernel (the kernel takes it as an operand now).
 */
const CANDIDATE_MIN_VOLUME_AUTH = 0.8;

const LEAN = isLeanAvailable();

// System One promotion-gate expectations are frozen in the committed Blood
// fixture (`systemone_cohort_floor` and `systemone_promotion_ready` were
// flipped to Blood primary in Phase 4 batch 15; their TS twins are retired).
// SAFETY: the committed systemone fixture schema matches the arrays asserted
// below (validated by scripts/blood/parity-systemone.ts).
const SYSTEMONE_FIXTURE = JSON.parse(
  readFileSync(new URL("../native/blood/fixtures/systemone-cases.json", import.meta.url), "utf8"),
) as {
  readonly floor: ReadonlyArray<{
    readonly name: string;
    readonly min_samples: number;
    readonly expected_floor: number;
  }>;
  readonly promotion: ReadonlyArray<{
    readonly name: string;
    readonly total: number;
    readonly high: number;
    readonly low: number;
    readonly min_samples: number;
    readonly avg_lift: boolean;
    readonly high_avg_pos: boolean;
    readonly win_rate_nonneg: boolean;
    readonly pf_lift: boolean;
    readonly calibration: boolean;
    readonly brier_beats: boolean;
    readonly single_provider: boolean;
    readonly expected_ready: boolean;
  }>;
};

// Policy-guard expectations are frozen in the committed Blood fixture
// (`lane_cap_allows`, `supervised_hold`, `rebalance_direction_ok` were flipped
// to Blood primary in Phase 4 batch 10; their TS twins are retired).
// SAFETY: the committed policy-guard fixture schema matches the three arrays
// asserted below (validated by scripts/blood/parity-policy-guards.ts).
const POLICY_GUARD_FIXTURE = JSON.parse(
  readFileSync(
    new URL("../native/blood/fixtures/policy-guard-cases.json", import.meta.url),
    "utf8",
  ),
) as {
  readonly lane_cap: ReadonlyArray<{
    readonly name: string;
    readonly open_count: number;
    readonly lane_cap: number;
    readonly expected_allows: boolean;
  }>;
  readonly supervised_hold: ReadonlyArray<{
    readonly name: string;
    readonly mode: "autonomous" | "supervised";
    readonly approved_applied: boolean;
    readonly action: "ENTER" | "REBALANCE" | "EXIT" | "HOLD";
    readonly expected_holds: boolean;
  }>;
  readonly rebalance_direction: ReadonlyArray<{
    readonly name: string;
    readonly direction: "both" | "up" | "down";
    readonly delta_bins: number;
    readonly expected_ok: boolean;
  }>;
};
const describeIf = LEAN ? describe : describe.skip;

// TS mirror of private feeIlHardFloorReason (program.ts:4695): blocks iff
// protection on AND ratio known AND ratio < floor.
function tsEnterBlocked(ilOn: boolean, known: boolean, ratio: number, floor: number): boolean {
  return ilOn && known && ratio < floor;
}

/**
 * Every `(feesMeasured, mature, binUtilizationKnown)` combination the shared
 * fee/IL predicate reads. Kept as a table so the parity sweep stays a sweep
 * and not a nest of branches.
 */
const FEE_IL_FLAG_MATRIX: ReadonlyArray<
  Pick<FeeIlExitInput, "feesMeasured" | "mature" | "binUtilizationKnown">
> = [
  { feesMeasured: true, mature: true, binUtilizationKnown: true },
  { feesMeasured: true, mature: true, binUtilizationKnown: false },
  { feesMeasured: true, mature: false, binUtilizationKnown: true },
  { feesMeasured: true, mature: false, binUtilizationKnown: false },
  { feesMeasured: false, mature: true, binUtilizationKnown: true },
  { feesMeasured: false, mature: true, binUtilizationKnown: false },
  { feesMeasured: false, mature: false, binUtilizationKnown: true },
  { feesMeasured: false, mature: false, binUtilizationKnown: false },
];

/**
 * Parity cases for the fee/IL EXIT: the flag matrix × ratios straddling the
 * floor, plus the null-ratio case the kernel cannot take. Ratios are exact
 * hundredths because the harness maps TS floats to the kernel's cent integers
 * with Math.round — a value like 0.499 would compare a quantized kernel against
 * an unquantized float, which the test asserts separately as a known band.
 */
function feeIlParityCases(): ReadonlyArray<{ input: FeeIlExitInput; centi: bigint | null }> {
  const floorCenti = Math.round(FEE_IL_EXIT_FLOOR * 100);
  const ratiosCenti = [0, 1, floorCenti - 10, floorCenti - 1, floorCenti, floorCenti + 1, 100, 250];
  const cases: Array<{ input: FeeIlExitInput; centi: bigint | null }> = [];
  for (const flags of FEE_IL_FLAG_MATRIX) {
    for (const centi of ratiosCenti) {
      cases.push({ input: { ...flags, feeIlRatio: centi / 100 }, centi: BigInt(centi) });
    }
  }
  cases.push({ input: { ...FEE_IL_FLAG_MATRIX[0]!, feeIlRatio: null }, centi: null });
  return cases;
}

/** The kernel probe expression for one fee/IL case. */
function feeIlKernelCall(input: FeeIlExitInput, centi: bigint): string {
  const flag = (b: boolean): string => (b ? "True" : "False");
  return `K.fee_exit_fires(${flag(input.feesMeasured)}{}, ${flag(input.mature)}{}, ${flag(input.binUtilizationKnown)}{}, ${centi}n)`;
}

// TS mirror of the paper accrual guard (program.ts:10146-10187): paper mode
// AND no on-chain pubkey AND datapi source.
function tsAccrualAllowed(paper: boolean, onchain: boolean, datapi: boolean): boolean {
  return paper && !onchain && datapi;
}

// TS mirror of the confidence-free capital path (position-loss-cap.ts):
// fires on the danger signal alone at any confidence.
function tsCapitalExit(danger: boolean): boolean {
  return danger;
}

// TS mirror of the decidePositionExit chain shape (program.ts:10959-10970):
// TP-ladder hit wins over TA-exhaustion, which wins over any loss-side
// signal; none -> hold/scale-in (0n). Branch verdicts precomputed.
function tsExitOrder(tpHit: boolean, taHit: boolean, lossHit: boolean): number {
  if (tpHit) return 1;
  if (taHit) return 2;
  if (lossHit) return 3;
  return 0;
}

// ── TA-exhaustion projected P&L / policy parity (#237) ─────────────────────
// The trigger series is the issue's 39-flat + one-uptick shape: RSI(2)=100,
// %B=1.59, above BB-upper, first green MACD histogram.
const TA_TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];

interface TaVector {
  readonly depositUsd: number;
  readonly markUsd: number;
  readonly feesUsd?: number;
  readonly rewardsUsd?: number;
  readonly pendingUsd?: number;
  readonly pendingRewardsUsd?: number;
  readonly rebalanceUsd?: number;
  readonly swapCostPct: number;
}

function taCloseCostUsd(v: TaVector): number {
  return paperCloseCostsUsd({
    positionSizeUsd: v.depositUsd,
    ageDays: 0,
    cumulativeGrossFeesUsd: v.feesUsd ?? 0,
    swapCostPct: v.swapCostPct,
    harvestCostUsd: 0,
    conversionCostPct: 0,
    txCostUsd: 0,
  });
}

function tsTaNetCents(v: TaVector): number {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: v.depositUsd,
    currentValueUsd: v.markUsd,
    cumulativeFeesClaimedUsd: v.feesUsd ?? 0,
    cumulativeRewardsClaimedUsd: v.rewardsUsd ?? 0,
    pendingFeesUsd: v.pendingUsd ?? 0,
    pendingRewardsUsd: v.pendingRewardsUsd ?? 0,
    rebalanceCostsUsd: v.rebalanceUsd ?? 0,
    ageMs: 0,
    paperTrading: true,
    swapCostPct: v.swapCostPct,
    harvestCostUsd: 0,
    conversionCostPct: 0,
    txCostUsd: 0,
  });
  return Math.round(net * 100);
}

function taKernelArgs(v: TaVector): string {
  return [
    toNat(v.markUsd),
    toNat(v.feesUsd ?? 0),
    toNat(v.rewardsUsd ?? 0),
    toNat(v.pendingUsd ?? 0),
    toNat(v.pendingRewardsUsd ?? 0),
    toNat(v.depositUsd),
    toNat(v.rebalanceUsd ?? 0),
    toNat(taCloseCostUsd(v)),
  ].join(", ");
}

function tsTaGate(netUsd: number): boolean {
  return taExhaustionPnlGateSatisfied(netUsd);
}

function tsTaLabelCode(netUsd: number): number {
  const signals = taExhaustionSignals(TA_TRIGGER_CLOSES);
  if (signals === null) throw new Error("trigger fixture must produce signals");
  const reasoning = taExhaustionReasoning(signals, netUsd);
  if (reasoning.includes("P&L unknown")) return 0;
  return reasoning.includes("profit-exhaustion") ? 2 : 1;
}

function tsTaHoldVotes(ageMs: number, minHoldMs: number): boolean {
  return (
    taExhaustionVote({
      closes: TA_TRIGGER_CLOSES,
      ageMs,
      policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs },
    }) !== null
  );
}

describeIf("lean parity", () => {
  const leanBool = (b: boolean): string => (b ? "True{}" : "False{}");

  interface BookingVector {
    readonly overhead: number | null;
    readonly gross: number | null;
    readonly withdrawn: number | null;
    readonly rewardUsd: ReadonlyArray<number | null>;
    readonly deposit: number;
    readonly closeCosts: number;
    readonly priorFees?: number;
    readonly priorRewards?: number;
  }

  function tsBookingInputs(v: BookingVector) {
    const overheadKnown = hasMeasuredEntryOverhead(v.overhead);
    const grossGeOverhead = v.gross !== null && v.overhead !== null && v.gross >= v.overhead;
    const legsPriced =
      v.withdrawn !== null &&
      Number.isFinite(v.withdrawn) &&
      v.rewardUsd.every((amountUsd) => amountUsd !== null);
    const sweptRewards = v.rewardUsd.map((amountUsd) => ({
      mint: "RewardMint111111111111111111111111111111111",
      amountAtomic: 1,
      amountUsd,
    }));
    const exitData =
      v.gross === null
        ? null
        : {
            txSignature: "test-close",
            grossWithdrawnUsd: v.gross,
            entryOverheadUsd: v.overhead ?? undefined,
            sweptRewards,
          };
    return {
      overheadKnown,
      grossGeOverhead,
      legsPriced,
      unresolved: ledgerPricingUnresolved(v.withdrawn, !overheadKnown, exitData),
    };
  }

  it("clamp pins the 13.92 runaway to the 3.0 ceiling (threshold-evolution.test.ts:481)", () => {
    const ts = clampThreshold(13.92, MIN_FEE_IL_EVOLVED_MIN, MIN_FEE_IL_EVOLVED_MAX);
    expect(ts).toBe(MIN_FEE_IL_EVOLVED_MAX);
    expect(runLeanNat(`K.clamp_thr(${toNat(13.92)}, 30n, 300n)`)).toBe(
      BigInt(Math.round(ts * 100)),
    );
  });

  it("clamp pins 0.01 to the 0.3 floor (threshold-evolution.test.ts:485)", () => {
    const ts = clampThreshold(0.01, MIN_FEE_IL_EVOLVED_MIN, MIN_FEE_IL_EVOLVED_MAX);
    expect(ts).toBe(MIN_FEE_IL_EVOLVED_MIN);
    expect(runLeanNat(`K.clamp_thr(${toNat(0.01)}, 30n, 300n)`)).toBe(BigInt(Math.round(ts * 100)));
  });

  it("single nudge 120->144 at 20% (threshold-evolution.test.ts:14)", () => {
    const ts = nudgeThreshold(1.2, 1.5, 0.2);
    expect(ts).toBeCloseTo(1.44, 10);
    expect(runLeanNat("K.nudge_thr(120n, 150n, 20n, 100n)")).toBe(BigInt(Math.round(ts * 100)));
  });

  it("nudge down-clamps at 20% and holds at target (threshold-evolution.test.ts:14)", () => {
    const down = nudgeThreshold(1.5, 1.0, 0.2);
    expect(down).toBeCloseTo(1.2, 10);
    expect(runLeanNat("K.nudge_thr(150n, 100n, 20n, 100n)")).toBe(BigInt(Math.round(down * 100)));
    const hold = nudgeThreshold(1.2, 1.2, 0.2);
    expect(hold).toBeCloseTo(1.2, 10);
    expect(runLeanNat("K.nudge_thr(120n, 120n, 20n, 100n)")).toBe(BigInt(Math.round(hold * 100)));
  });

  it("evolution pins at the ceiling under runaway lift (strategy-service.ts:637)", () => {
    const ts = clampThreshold(
      nudgeThreshold(3.0, 3.0 * 1.2, 0.2),
      MIN_FEE_IL_EVOLVED_MIN,
      MIN_FEE_IL_EVOLVED_MAX,
    );
    expect(ts).toBe(MIN_FEE_IL_EVOLVED_MAX);
    expect(runLeanNat("K.evolve_thr(300n, True{}, 20n, 100n, 20n, 100n, 30n, 300n)")).toBe(
      BigInt(Math.round(ts * 100)),
    );
  });

  it("evolution pins at the floor under negative lift (strategy-service.ts:637)", () => {
    const ts = clampThreshold(
      nudgeThreshold(0.3, 0.3 * 0.8, 0.2),
      MIN_FEE_IL_EVOLVED_MIN,
      MIN_FEE_IL_EVOLVED_MAX,
    );
    expect(ts).toBe(MIN_FEE_IL_EVOLVED_MIN);
    expect(runLeanNat("K.evolve_thr(30n, False{}, 20n, 100n, 20n, 100n, 30n, 300n)")).toBe(
      BigInt(Math.round(ts * 100)),
    );
  });

  it("feeRatio caps at MAX_FEE_IL_RATIO=20 (strategy-service.ts:191)", () => {
    const ts = Math.min(30 / 0.01, MAX_FEE_IL_RATIO);
    expect(ts).toBe(20);
    expect(runLeanNat("K.fee_ratio(3000n, 1n)")).toBe(BigInt(Math.round(ts * 100)));
  });

  it("feeRatio is 0 when both fees and IL are 0 (strategy-service.ts:191)", () => {
    expect(runLeanNat("K.fee_ratio(0n, 0n)")).toBe(0n);
  });

  it("ENTER blocked when known-below-floor, passes when unknown (program.ts:4695)", () => {
    expect(tsEnterBlocked(true, true, 0.2, 0.3)).toBe(true);
    expect(tsEnterBlocked(true, false, 0.2, 0.3)).toBe(false);
    expect(runLeanBool("K.enter_blocked(True{}, True{}, 20n, 30n)")).toBe(true);
    expect(runLeanBool("K.enter_blocked(True{}, False{}, 20n, 30n)")).toBe(false);
  });

  it("drift rejects strictly below the floor; at-floor enters (frozen reference)", () => {
    expect(runLeanBool("K.drift_rejects(True{}, 9n, 8n)")).toBe(true);
    expect(runLeanBool("K.drift_rejects(True{}, 8n, 8n)")).toBe(false);
    expect(runLeanBool("K.drift_rejects(False{}, 25n, 8n)")).toBe(false);
  });

  // The kernel is checked against the REAL shared predicate
  // (`engine/fee-il-exit.ts` `feeIlExitFires`) — the one body replay, live and
  // the launch lifecycle all call — not against a private mirror. A mirror is
  // exactly how a kernel and its TS twin drift apart: it can stay "in parity"
  // with a kernel both of them got wrong.
  it("fee/IL EXIT matches feeIlExitFires over the full flag matrix (fee-il-exit.ts)", () => {
    const cases = feeIlParityCases();
    const observed = cases.map((c) => ({
      expected: feeIlExitFires(c.input),
      kernel: c.centi === null ? null : runLeanBool(feeIlKernelCall(c.input, c.centi)),
    }));
    for (const [i, o] of observed.entries()) {
      if (cases[i]?.centi === null) {
        // The kernel takes a Nat, so the null-ratio path is TS-only; the
        // property that matters is that it never fires.
        expect(o.expected).toBe(false);
        continue;
      }
      expect(o.kernel).toBe(o.expected);
    }
    // The sweep must exercise both outcomes and the veto, or it proves nothing.
    expect(observed.filter((o) => o.expected).length).toBeGreaterThan(0);
    expect(
      cases.filter((c) => !c.input.binUtilizationKnown && c.input.mature && c.input.feesMeasured)
        .length,
    ).toBeGreaterThan(0);
    // The veto is load-bearing in the real predicate: a would-be-firing input
    // set with unknown bins is quiet.
    expect(
      feeIlExitFires({
        feeIlRatio: 0.4,
        feesMeasured: true,
        mature: true,
        binUtilizationKnown: false,
      }),
    ).toBe(false);
    // Documented quantization band: 0.499 maps to 50 centi, i.e. the kernel
    // sees the floor exactly and stays quiet — the same answer the real
    // predicate gives at the quantized value. Asserting it keeps the band a
    // stated property rather than a silent parity gap.
    expect(runLeanBool("K.fee_exit_fires(True{}, True{}, True{}, 50n)")).toBe(
      feeIlExitFires({
        feeIlRatio: 0.5,
        feesMeasured: true,
        mature: true,
        binUtilizationKnown: true,
      }),
    );
    expect(
      feeIlExitFires({
        feeIlRatio: 0.499,
        feesMeasured: true,
        mature: true,
        binUtilizationKnown: true,
      }),
    ).toBe(true);
  });

  it("paper accrual allowed only for datapi paper without on-chain key (program.ts:10187)", () => {
    expect(tsAccrualAllowed(true, false, true)).toBe(true);
    expect(tsAccrualAllowed(true, false, false)).toBe(false);
    expect(runLeanBool("K.accrual_allowed(True{}, False{}, True{})")).toBe(true);
    expect(runLeanBool("K.accrual_allowed(True{}, False{}, False{})")).toBe(false);
  });

  // feeKnown is a pure bool passthrough of the host's own datapi comparison
  // (strategy-service.ts:179 `statsSource === "datapi"`); the kernel call
  // proves the wiring, the value is the host's comparison — covered natively
  // by the per-tick `lean_known` shadow + mismatch log, no parity assert adds
  // signal beyond echo.
  it("feeKnown echoes the datapi-only measured flag (strategy-service.ts:179)", () => {
    expect(runLeanBool("K.fee_known(True{})")).toBe(true);
    expect(runLeanBool("K.fee_known(False{})")).toBe(false);
  });

  it("ENTER floor is il_on AND known AND ratio-below-floor (program.ts:4695)", () => {
    expect(runLeanBool("K.enter_blocked(True{}, True{}, 20n, 30n)")).toBe(
      tsEnterBlocked(true, true, 0.2, 0.3),
    );
    expect(runLeanBool("K.enter_blocked(False{}, True{}, 20n, 30n)")).toBe(
      tsEnterBlocked(false, true, 0.2, 0.3),
    );
    expect(runLeanBool("K.enter_blocked(True{}, True{}, 120n, 30n)")).toBe(
      tsEnterBlocked(true, true, 1.2, 0.3),
    );
    expect(runLeanBool("K.enter_blocked(True{}, True{}, 30n, 30n)")).toBe(
      tsEnterBlocked(true, true, 0.3, 0.3),
    );
  });

  it("capital EXIT fires on danger alone, confidence-free (Kernels.lean:capital_exit)", () => {
    expect(runLeanBool("K.capital_exit(True{}, 95n)")).toBe(tsCapitalExit(true));
    expect(runLeanBool("K.capital_exit(True{}, 5n)")).toBe(tsCapitalExit(true));
    expect(runLeanBool("K.capital_exit(False{}, 95n)")).toBe(tsCapitalExit(false));
  });

  // Real-fn parity: engine/ta-exhaustion.ts isTaExhausted is the source of
  // truth — RSI(2) overbought AND (close above BB-upper OR first MACD-green
  // histogram). Mirrors native ta_exhausted_truth_table; LAWS triple proved
  // (ta_overbought_fires / ta_single_signal_quiet / ta_cold_start_quiet).
  it("TA-exhaustion fires on RSI AND (BB OR MACD) (Kernels.lean:ta_exhausted)", () => {
    expect(runLeanBool("K.ta_exhausted(True{}, True{}, True{})")).toBe(
      isTaExhausted(true, true, true),
    );
    expect(runLeanBool("K.ta_exhausted(True{}, True{}, False{})")).toBe(
      isTaExhausted(true, true, false),
    );
    expect(runLeanBool("K.ta_exhausted(True{}, False{}, True{})")).toBe(
      isTaExhausted(true, false, true),
    );
    expect(runLeanBool("K.ta_exhausted(True{}, False{}, False{})")).toBe(
      isTaExhausted(true, false, false),
    );
    expect(runLeanBool("K.ta_exhausted(False{}, True{}, True{})")).toBe(
      isTaExhausted(false, true, true),
    );
    expect(runLeanBool("K.ta_exhausted(False{}, False{}, False{})")).toBe(
      isTaExhausted(false, false, false),
    );
  });

  it("TA projected P&L matches gain/loss incl. rebalance + pending fees (#237)", () => {
    const vectors: TaVector[] = [
      // Rebalance absent vs present flips the sign at the same mark.
      { depositUsd: 5, markUsd: 5.06, swapCostPct: 0.005 },
      { depositUsd: 5, markUsd: 5.06, rebalanceUsd: 0.02, swapCostPct: 0.005 },
      // Pending live income flips the sign; the mark alone is a loss.
      { depositUsd: 5, markUsd: 4.9, pendingUsd: 0.3, swapCostPct: 0.005 },
      { depositUsd: 5, markUsd: 4.9, pendingRewardsUsd: 0.3, swapCostPct: 0.005 },
      { depositUsd: 5, markUsd: 4.9, swapCostPct: 0.005 },
      // Claimed fees + rewards are income (zero close cost).
      { depositUsd: 5, markUsd: 5, feesUsd: 0.1, rewardsUsd: 0.02, swapCostPct: 0 },
    ];
    for (const vector of vectors) {
      const net = tsTaNetCents(vector);
      const gain = BigInt(Math.max(0, net));
      const loss = BigInt(Math.max(0, -net));
      const args = taKernelArgs(vector);
      expect(runLeanNat(`K.ta_gain_c(${args})`)).toBe(gain);
      expect(runLeanNat(`K.ta_loss_c(${args})`)).toBe(loss);
    }
  });

  it("net realized PnL with close-cost leg matches computeNetRealizedPnlUsd", () => {
    // Kernel args are CENTS; host close_costs_c is settlement+execution
    // summed (computeNetRealizedPnlUsd subtracts both after the gross leg).
    const vectors = [
      { gross: 22.88, overhead: 3.0, closeCosts: 0.25, priorFees: 0, rewards: 0, deposit: 19.88 },
      { gross: 25.0, overhead: 3.0, closeCosts: 0.25, priorFees: 0, rewards: 0, deposit: 19.88 },
      { gross: 22.88, overhead: 3.0, closeCosts: 0.25, priorFees: 5.0, rewards: 0, deposit: 19.88 },
      { gross: 2.0, overhead: 3.0, closeCosts: 0.5, priorFees: 0, rewards: 0, deposit: 19.88 },
      {
        gross: 18.0,
        overhead: 3.0,
        closeCosts: 0.1,
        priorFees: 2.5,
        rewards: 1.25,
        deposit: 19.88,
      },
      { gross: 30.0, overhead: 0, closeCosts: 0, priorFees: 0, rewards: 0, deposit: 19.88 },
    ];
    for (const v of vectors) {
      const net = computeNetRealizedPnlUsd({
        finalValueUsd: v.gross - v.overhead,
        cumulativeFeesClaimedUsd: v.priorFees,
        cumulativeRewardsClaimedUsd: v.rewards,
        costBasisUsd: v.deposit,
        settlementCostUsd: v.closeCosts,
        executionCostUsd: 0,
      });
      const gain = BigInt(Math.max(0, Math.round(net * 100)));
      const loss = BigInt(Math.max(0, -Math.round(net * 100)));
      const args = [
        toNat(v.gross),
        toNat(v.overhead),
        toNat(v.closeCosts),
        toNat(v.priorFees),
        toNat(v.rewards),
        toNat(v.deposit),
      ].join(", ");
      expect(runLeanNat(`K.realized_net_gain_c(${args})`)).toBe(gain);
      expect(runLeanNat(`K.realized_net_loss_c(${args})`)).toBe(loss);
    }
  });

  it("books realized cents only when overhead and every priced leg resolve", () => {
    const vectors: ReadonlyArray<BookingVector> = [
      {
        overhead: null,
        gross: 22.88,
        withdrawn: 19.88,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: 0,
        gross: 22.88,
        withdrawn: 22.88,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: Number.NaN,
        gross: 22.88,
        withdrawn: 22.88,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: 3,
        gross: 2,
        withdrawn: 0,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: 3,
        gross: null,
        withdrawn: null,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: 3,
        gross: 23,
        withdrawn: 20,
        rewardUsd: [null],
        deposit: 19.88,
        closeCosts: 0,
      },
      {
        overhead: 3,
        gross: 25,
        withdrawn: 22,
        rewardUsd: [],
        deposit: 19.88,
        closeCosts: 0.25,
      },
      {
        overhead: 3,
        gross: 18,
        withdrawn: 15,
        rewardUsd: [1.25],
        deposit: 19.88,
        closeCosts: 0.1,
        priorFees: 2.5,
        priorRewards: 1.25,
      },
    ];

    for (const v of vectors) {
      const projection = tsBookingInputs(v);
      const sweptRewardUsd = v.rewardUsd.reduce<number>(
        (sum, amountUsd) => sum + (amountUsd ?? 0),
        0,
      );
      const net = computeNetRealizedPnlUsd({
        finalValueUsd: v.withdrawn ?? 0,
        cumulativeFeesClaimedUsd: v.priorFees ?? 0,
        cumulativeRewardsClaimedUsd: (v.priorRewards ?? 0) + sweptRewardUsd,
        costBasisUsd: v.deposit,
        settlementCostUsd: v.closeCosts,
        executionCostUsd: 0,
      });
      const gainC = BigInt(Math.max(0, Math.round(net * 100)));
      const lossC = BigInt(Math.max(0, -Math.round(net * 100)));
      const booked = !projection.unresolved;
      const magnitudeC = booked ? gainC + lossC : 0n;
      const args = [
        leanBool(projection.overheadKnown),
        leanBool(projection.grossGeOverhead),
        leanBool(projection.legsPriced),
        gainC.toString(),
        lossC.toString(),
      ].join(", ");
      expect(runLeanText(`K.booked_realized(${args})`)).toBe(
        `${String(booked)}:${magnitudeC.toString()}`,
      );
    }
  });

  it("min-ticket and cycle-budget kernels match their TS predicates", () => {
    for (const [size, minimum] of [
      [5, 25],
      [24.99, 25],
      [25, 25],
      [50, 25],
      [0, 25],
      [5, 0],
    ] as const) {
      expect(runLeanBool(`K.min_ticket_blocks(${toNat(size)}, ${toNat(minimum)})`)).toBe(
        isBelowMinTicket(size, minimum),
      );
    }

    for (const [budgetMs, elapsedMs, isHeldPool] of [
      [0, 60_000, false],
      [60_000, 59_999, false],
      [60_000, 60_000, false],
      [60_000, 120_000, true],
    ] as const) {
      const ts = shouldSkipNewPoolForCycleBudget({
        budgetMs,
        cycleStartedAtMs: 0,
        nowMs: elapsedMs,
        isHeldPool,
      });
      expect(
        runLeanBool(`K.budget_skips(${budgetMs}n, ${elapsedMs}n, ${leanBool(isHeldPool)})`),
      ).toBe(ts);
    }
  });

  it("exit-impact kernel matches exceedsExitImpactPct (incl. boundaries + field vector)", () => {
    // [spotUsd, quotedUsd, maxPct] — all exact hundredths so the cent
    // quantization is exact; the 29.73/25.06 pair is the 2026-12-14
    // WEIGHTS/SOL field loss (15.7% impact vs a 5% ceiling). Boundary
    // vectors use binary-exact ratios (0.75): at a 0.95 ratio the TS
    // float `1 - 95/100` lands 4e-17 above the ceiling while exact cents
    // sit on it — the documented quantization band, not a kernel bug.
    for (const [spotUsd, quotedUsd, maxPct] of [
      [100, 84.3, 0.05],
      [100, 75, 0.25],
      [100, 74.99, 0.25],
      [100, 100, 0.05],
      [100, 120, 0.05],
      [29.73, 25.06, 0.05],
      [29.73, 28.5, 0.05],
      [15, 0, 0.05],
    ] as const) {
      const ts = exceedsExitImpactPct(computeExitImpactPct(quotedUsd, spotUsd), maxPct, true);
      const maxBps = `${Math.round(maxPct * 10_000)}n`;
      expect(
        runLeanBool(`K.exit_impact_blocks(${toNat(spotUsd)}, ${toNat(quotedUsd)}, ${maxBps})`),
      ).toBe(ts);
    }
  });

  it("candidate gates match evaluateCandidateGates (incl. boundaries)", () => {
    const vectors = [
      {
        feesKnown: true,
        ratio: 2.5,
        min: 1.2,
        volKnown: true,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.6,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        feesKnown: true,
        ratio: 2.5,
        min: 1.2,
        volKnown: false,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.6,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        // Exact 1.5x boundary excluded from parity vectors (TS float
        // 1.2*1.5 < 1.8 in binary); the Lean law states intended strict->.
        feesKnown: true,
        ratio: 1.79,
        min: 1.2,
        volKnown: true,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.6,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        feesKnown: true,
        ratio: 2.5,
        min: 1.2,
        volKnown: true,
        auth: 0.8,
        binKnown: true,
        binUtil: 0.6,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        feesKnown: false,
        ratio: 0,
        min: 1.2,
        volKnown: true,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.6,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        feesKnown: true,
        ratio: 2.5,
        min: 1.2,
        volKnown: true,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.4,
        tvl: 100_000,
        minTvl: 25_000,
      },
      {
        feesKnown: true,
        ratio: 2.5,
        min: 1.2,
        volKnown: true,
        auth: 0.9,
        binKnown: true,
        binUtil: 0.6,
        tvl: 50_000,
        minTvl: 25_000,
      },
    ];
    for (const v of vectors) {
      const ts = evaluateCandidateGates(
        v.feesKnown,
        v.ratio,
        v.min,
        v.volKnown,
        v.auth,
        CANDIDATE_MIN_VOLUME_AUTH,
        v.binKnown,
        v.binUtil,
        v.tvl,
        v.minTvl,
      ).passed;
      const lean = runLeanBool(
        `K.candidate_gates(${leanBool(v.feesKnown)}, ${Math.round(v.ratio * 1000)}n, ${Math.round(v.min * 1000)}n, ${leanBool(v.volKnown)}, ${Math.round(v.auth * 1000)}n, ${Math.round(CANDIDATE_MIN_VOLUME_AUTH * 1000)}n, ${leanBool(v.binKnown)}, ${Math.round(v.binUtil * 1000)}n, ${v.tvl}n, ${v.minTvl}n)`,
      );
      expect(lean).toBe(ts);
    }
  });

  it("volume-auth fee-rate band matches volume_auth_fee_rate_outlier/ceiling", () => {
    const vectors = [
      { measured: true, feeBps: 319, hasConfig: true, baseBps: 200, dynamicBps: 169 },
      { measured: true, feeBps: 469, hasConfig: true, baseBps: 200, dynamicBps: 169 },
      { measured: true, feeBps: 470, hasConfig: true, baseBps: 200, dynamicBps: 169 },
      { measured: true, feeBps: 1, hasConfig: false, baseBps: 0, dynamicBps: 0 },
      { measured: true, feeBps: 2, hasConfig: false, baseBps: 0, dynamicBps: 0 },
      { measured: true, feeBps: 201, hasConfig: false, baseBps: 0, dynamicBps: 0 },
      { measured: true, feeBps: 250, hasConfig: true, baseBps: 200, dynamicBps: 0 },
      { measured: false, feeBps: 1_000, hasConfig: true, baseBps: 200, dynamicBps: 169 },
    ] as const;
    for (const v of vectors) {
      const ceilingLean = runLeanNat(
        `K.volume_auth_fee_rate_ceiling_bps(${leanBool(v.hasConfig)}, ${v.baseBps}n, ${v.dynamicBps}n)`,
      );
      const expectedCeiling = v.hasConfig ? Math.max(200, v.baseBps + v.dynamicBps + 100) : 200;
      expect(Number(ceilingLean), JSON.stringify(v)).toBe(expectedCeiling);

      const pool = {
        tvlUsd: 1_000_000,
        volume24hUsd: 10_000,
        fees24hUsd: v.feeBps,
        baseFeeRate: v.hasConfig ? v.baseBps / 10_000 : null,
        dynamicFeePct: v.hasConfig && v.dynamicBps > 0 ? v.dynamicBps / 100 : null,
      };
      // SAFETY: checkVolumeAuthenticity reads only those PoolState scalars;
      // the partial object mirrors bench/strategy.test.ts and the gold harness.
      const poolState = pool as PoolState;
      const tsOutlier = DLMMStrategy.checkVolumeAuthenticity(poolState, v.measured).flags.some(
        (f) => f.includes("outlier"),
      );
      const leanOutlier = runLeanBool(
        `K.volume_auth_fee_rate_outlier(${leanBool(v.measured)}, ${v.feeBps}n, ${leanBool(v.hasConfig)}, ${v.baseBps}n, ${v.dynamicBps}n)`,
      );
      expect(leanOutlier, JSON.stringify(v)).toBe(tsOutlier);
    }
  });

  it("token-block read-side gate matches token_block_row_blocks_enter", () => {
    const stables = new Set([USDC_MINT]);
    const vectors: ReadonlyArray<{
      readonly name: string;
      readonly mint: string;
      readonly raw: string | null;
      readonly now: number;
    }> = [
      { name: "nonbase active before expiry", mint: "NonBaseMint111", raw: "1001", now: 1000 },
      { name: "nonbase at exact expiry lapses", mint: "NonBaseMint111", raw: "1000", now: 1000 },
      { name: "nonbase expired", mint: "NonBaseMint111", raw: "999", now: 1000 },
      { name: "nonbase absent row", mint: "NonBaseMint111", raw: null, now: 1000 },
      { name: "USDC active row skipped on read", mint: USDC_MINT, raw: "9999", now: 1000 },
      { name: "SOL active row skipped on read", mint: SOL_MINT, raw: "9999", now: 1000 },
      { name: "non-allowlisted stable still blocks", mint: USDC_MINT, raw: "9999", now: 1000 },
    ];
    for (const v of vectors) {
      const stablesForCase =
        v.name === "non-allowlisted stable still blocks" ? new Set<string>() : stables;
      const mintIsBase = v.mint === SOL_MINT || stablesForCase.has(v.mint);
      const hasRow = v.raw !== null;
      const expiresMs = v.raw !== null ? Number(v.raw) : 0;
      const ts = tokenBlockRowBlocksEnter(v.mint, v.raw, v.now, stablesForCase);
      const lean = runLeanBool(
        `K.token_block_row_blocks_enter(${leanBool(mintIsBase)}, ${leanBool(hasRow)}, ${v.now}n, ${expiresMs}n)`,
      );
      expect(lean, v.name).toBe(ts);
    }
  });

  it("pool-score penalty tiers + final clamp match pool_score_penalty_bps/pool_score_final", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    const vectors: ReadonlyArray<{ name: string; input: PoolScoreInput }> = [
      {
        name: "healthy",
        input: {
          tvlUsd: 1_000_000,
          volume24hUsd: 1_000_000,
          fees24hUsd: 5_000,
          statsSource: "datapi",
          createdAtMs: nowMs - 7 * dayMs,
          nowMs,
        },
      },
      {
        name: "solc-within-configured-band",
        input: {
          tvlUsd: 2_000_000,
          volume24hUsd: 100_000,
          fees24hUsd: 3_190,
          statsSource: "datapi",
          baseFeePct: 2,
          dynamicFeePct: 1.69,
          createdAtMs: nowMs - 30 * dayMs,
          nowMs,
        },
      },
      {
        name: "fee-above-configured-ceiling",
        input: {
          tvlUsd: 2_000_000,
          volume24hUsd: 100_000,
          fees24hUsd: 4_700,
          statsSource: "datapi",
          baseFeePct: 2,
          dynamicFeePct: 1.69,
          createdAtMs: nowMs - 30 * dayMs,
          nowMs,
        },
      },
      {
        name: "thin-quota",
        input: {
          tvlUsd: 43,
          volume24hUsd: 200_000,
          fees24hUsd: 4_000,
          statsSource: "datapi",
          createdAtMs: nowMs - 30 * dayMs,
          nowMs,
        },
      },
      {
        name: "unknown-depth",
        input: { statsSource: "datapi" },
      },
      {
        name: "young-pool",
        input: {
          tvlUsd: 1_000_000,
          volume24hUsd: 1_000_000,
          fees24hUsd: 5_000,
          statsSource: "datapi",
          createdAtMs: nowMs - 30 * 60_000,
          nowMs,
        },
      },
      {
        name: "turnover-elevated",
        input: {
          tvlUsd: 1_000_000,
          volume24hUsd: 6_000_000,
          fees24hUsd: 30_000,
          statsSource: "datapi",
          createdAtMs: nowMs - 7 * dayMs,
          nowMs,
        },
      },
      {
        name: "unmeasured-fees-never-penalized",
        input: {
          tvlUsd: 2_000_000,
          volume24hUsd: 100_000,
          fees24hUsd: 999_900,
          statsSource: "geckoterminal",
          createdAtMs: nowMs - 30 * dayMs,
          nowMs,
        },
      },
      {
        name: "insufficient-history",
        input: {
          tvlUsd: 1_000_000,
          volume24hUsd: 1_000_000,
          fees24hUsd: 5_000,
          statsSource: "datapi",
          createdAtMs: nowMs - 7 * dayMs,
          nowMs,
          snapshots: [{ timestampMs: nowMs - 60_000, tvlUsd: 1_000_000 }],
        },
      },
    ];
    for (const vector of vectors) {
      const ts = await computePoolScore(vector.input);
      const tvl = vector.input.tvlUsd ?? 0;
      const volume = vector.input.volume24hUsd ?? 0;
      const depthKnown = tvl > 0;
      const turnoverMilli = depthKnown ? Math.round((volume / tvl) * 1000) : 0;
      const feesMeasured = vector.input.statsSource === "datapi";
      // Unknown fee rate (TS null) encodes as the ceiling (in-band): a measured
      // 0-fee print with volume still encodes a real 0 bps below.
      const feeBps = ts.metrics.feeRateBps ?? ts.metrics.feeRateCeilingBps;
      const ageKnown = ts.known.age;
      const lean = runLeanNat(
        `K.pool_score_penalty_bps(${leanBool(depthKnown)}, ${Math.floor(tvl)}n, ${turnoverMilli}n, ${feeBps}n, ${ts.metrics.feeRateCeilingBps}n, ${leanBool(feesMeasured)}, ${leanBool(ageKnown)}, ${ts.metrics.ageHours ?? 0}n, ${leanBool(vector.input.snapshots != null)}, ${vector.input.snapshots?.length ?? 0}n, ${Math.floor(volume)}n)`,
      );
      expect(Number(lean), vector.name).toBe(ts.penaltyBps);
    }
  });

  it("pool-score final clamp matches pool_score_final", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    // Final clamp parity on a ready (all-components-known) pool.
    const ready = await computePoolScore({
      tvlUsd: 1_000_000,
      volume24hUsd: 1_000_000,
      fees24hUsd: 5_000,
      statsSource: "datapi",
      createdAtMs: nowMs - 7 * dayMs,
      nowMs,
      snapshots: [
        { timestampMs: nowMs - 2 * 60 * 60 * 1000, tvlUsd: 1_000_000 },
        { timestampMs: nowMs - 60 * 60 * 1000, tvlUsd: 1_050_000 },
      ],
    });
    expect(ready.status).toBe("ready");
    expect(ready.score).not.toBeNull();
    const weightedCenti = Math.round(
      (0.3 * (ready.components.tradingActivity ?? 0) +
        0.2 * (ready.components.lpActivity ?? 0) +
        0.3 * (ready.components.lpFees ?? 0) +
        0.2 * (ready.components.liquidity ?? 0)) *
        100,
    );
    const leanFinal = runLeanNat(`K.pool_score_final(${weightedCenti}n, ${ready.penaltyBps}n)`);
    expect(Number(leanFinal)).toBe(Math.round((ready.score ?? 0) * 100));
  });

  it("unmeasured confidence matches confidence_from_known", () => {
    const mk = (overrides: Partial<PoolMetrics>): PoolMetrics => ({
      pool: {
        address: "ParityPool",
        tokenX: "X",
        tokenY: "Y",
        tokenXSymbol: "X",
        tokenYSymbol: "Y",
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 0,
        activeBinId: 5000,
        binStep: 10,
        currentPrice: 150,
        timestamp: 0,
      },
      binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      tvlVelocity: 0,
      feeIlRatio: 20,
      volumeAuthenticity: 0.9,
      binUtilization: 0.6,
      provenance: "geckoterminal",
      binUtilizationKnown: true,
      farmAprPct: null,
      ...overrides,
    });
    const vectors = [
      mk({ netDriftBins: 20 }),
      mk({ volumeAuthenticity: 0.7, binUtilizationKnown: false, netDriftBins: 0 }),
      mk({ provenance: "heuristic", binUtilizationKnown: false, netDriftBins: -10 }),
      mk({ volumeAuthenticity: 1.0, binUtilization: 1.0, netDriftBins: 20 }),
    ];
    for (const m of vectors) {
      const tsMilli = Math.round(
        entryConfidenceForMetrics(m, { referenceBins: 20, confBoost: 0.05 }) * 1000,
      );
      const drift = m.netDriftBins ?? 0;
      const lean = runLeanNat(
        `K.confidence_from_known(${leanBool(hasMeasuredVolume(m))}, ${Math.round(m.volumeAuthenticity * 1000)}n, ${leanBool(m.binUtilizationKnown)}, ${Math.round(m.binUtilization * 1000)}n, ${leanBool(drift < 0)}, ${Math.abs(drift)}n, 20n, 50n)`,
      );
      expect(lean).toBe(BigInt(tsMilli));
    }
  });

  it("lane confidence matches lane_conf (measured formula + unmeasured base)", () => {
    const mk = (provenance: PoolMetrics["provenance"], feeIlRatio: number): PoolMetrics => ({
      pool: {
        address: "ParityPool",
        tokenX: "X",
        tokenY: "Y",
        tokenXSymbol: "X",
        tokenYSymbol: "Y",
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 0,
        activeBinId: 5000,
        binStep: 10,
        currentPrice: 150,
        timestamp: 0,
      },
      binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      tvlVelocity: 0,
      feeIlRatio,
      volumeAuthenticity: 0.9,
      binUtilization: 0.6,
      provenance,
      binUtilizationKnown: true,
      farmAprPct: null,
    });
    const vectors: ReadonlyArray<readonly [PoolMetrics["provenance"], number]> = [
      ["datapi", 1.0],
      ["datapi", 20],
      ["geckoterminal", 20],
      ["heuristic", 3.0],
    ];
    for (const [provenance, ratio] of vectors) {
      const m = mk(provenance, ratio);
      const tsMilli = Math.round(laneConfidenceFromMetrics(m, 0.7, 0.1, 0.9) * 1000);
      const lean = runLeanNat(
        `K.lane_conf(${leanBool(hasMeasuredFees(m))}, ${Math.round(ratio * 1000)}n, 700n, 100n, 900n)`,
      );
      expect(lean).toBe(BigInt(tsMilli));
    }
  });

  it("equity trailing stop matches Lean kernels (equity/peak/drawdown/fires)", () => {
    // Money vectors in exact cents; TS helpers are the real functions the
    // replay kernel calls (trailingEquityUsd/computeTrailingDrawdown), and
    // trailingStopFires is the kernel's exported fire predicate.
    // TS derives recompounded = max(0, deposited − (legX+legY)) only when
    // BOTH legs are known; vectors carry explicit legs + the recompounded
    // amount the Lean side should net.
    const equityVectors = [
      { mark: 10.0, fees: 0.5, rewards: 0, deposited: 10.0, legX: 4.9, legY: 4.9, recomp: 0.2 },
      { mark: 10.0, fees: 0.3, rewards: 0, deposited: 10.0, legX: 4.85, legY: 4.85, recomp: 0.3 },
      { mark: 10.0, fees: 0.1, rewards: 0, deposited: 10.0, legX: 4.55, legY: 4.55, recomp: 0.9 },
      { mark: 9.5, fees: 1.5, rewards: 0, deposited: 10.0, legX: 5.0, legY: 5.0, recomp: 0 },
      // Rewards bank alongside fees (separate accounting, same equity stock).
      { mark: 10.0, fees: 0.3, rewards: 0.2, deposited: 10.0, legX: 5.0, legY: 5.0, recomp: 0 },
      // One-null leg (legacy row): recompounded counts as 0 in TS.
      { mark: 10.0, fees: 0.4, rewards: 0, deposited: 10.0, legX: null, legY: 4.0, recomp: 0 },
      // Legs sum above the deposit (inconsistent legacy row): saturates to 0.
      { mark: 10.0, fees: 0.4, rewards: 0, deposited: 10.0, legX: 6.0, legY: 6.0, recomp: 0 },
    ] as const;
    for (const v of equityVectors) {
      const ts = trailingEquityUsd({
        currentValueUsd: v.mark,
        cumulativeFeesClaimedUsd: v.fees,
        cumulativeRewardsClaimedUsd: v.rewards,
        depositedUsd: v.deposited,
        entryAmountXUsd: v.legX,
        entryAmountYUsd: v.legY,
      });
      const lean = runLeanNat(
        `K.equity_cents(${Math.round(v.mark * 100)}n, ${Math.round((v.fees + v.rewards) * 100)}n, ${Math.round(v.recomp * 100)}n)`,
      );
      expect(Number(lean)).toBe(Math.round(ts * 100));
    }

    // Peak ratchet: TS side is the driver's real trackPositionPeak helper.
    const peakVectors: ReadonlyArray<readonly [number, number]> = [
      [11.0, 10.3],
      [11.0, 11.5],
    ];
    for (const [highest, equity] of peakVectors) {
      const ts = trackPositionPeak(highest, equity);
      const lean = runLeanNat(
        `K.equity_peak_c(${Math.round(highest * 100)}n, ${Math.round(equity * 100)}n)`,
      );
      expect(Number(lean)).toBe(Math.round(ts * 100));
    }

    // Drawdown milli: TS float ratio vs Lean round_div — vectors chosen off
    // exact .5-milli boundaries (documented IEEE caveat in Kernels.lean) and
    // at small cent scales (Lean Nat is unary; drawdown is scale-free, and
    // (peak−equity)×1000 must stay computable).
    const ddVectors: ReadonlyArray<readonly [number, number]> = [
      [11.0, 9.9],
      [11.0, 11.0],
      [11.0, 12.0],
      [0.0, 5.0],
      [20.0, 15.0],
      [10.0, 8.0],
    ];
    for (const [highest, equity] of ddVectors) {
      // Distinct deposit arg: pins that the PEAK (not the deposit fallback)
      // drives the drawdown whenever a peak is recorded.
      const { drawdown } = computeTrailingDrawdown(equity, highest, 123.45);
      const tsMilli = Math.max(0, Math.round(drawdown * 1000));
      const lean = runLeanNat(
        `K.drawdown_milli(${Math.round(highest * 100)}n, ${Math.round(equity * 100)}n)`,
      );
      expect(Number(lean)).toBe(tsMilli);
    }

    const fireVectors = [
      { isLaunch: false, dd: 0.15, pct: 0.1, breaches: 2, required: 2 },
      { isLaunch: false, dd: 0.15, pct: 0.1, breaches: 1, required: 2 },
      { isLaunch: false, dd: 0.1, pct: 0.1, breaches: 5, required: 2 },
      { isLaunch: true, dd: 0.9, pct: 0.1, breaches: 9, required: 2 },
      { isLaunch: false, dd: 0.2, pct: 0.1, breaches: 1, required: 1 },
    ] as const;
    for (const v of fireVectors) {
      const ts = trailingStopFires({
        isLaunch: v.isLaunch,
        drawdown: v.dd,
        thresholdPct: v.pct,
        breaches: v.breaches,
        requiredCycles: v.required,
      });
      const lean = runLeanBool(
        `K.trailing_fires(${leanBool(v.isLaunch)}, ${Math.round(v.dd * 1000)}n, ${Math.round(v.pct * 1000)}n, ${v.breaches}n, ${v.required}n)`,
      );
      expect(lean).toBe(ts);
    }

    // Counter transition parity (Lean has no launch arg — launch pass-through
    // is pinned by the kernel unit tests, not by this kernel).
    const countVectors = [
      { breached: true, prev: 0 },
      { breached: true, prev: 1 },
      { breached: true, prev: 5 },
      { breached: false, prev: 0 },
      { breached: false, prev: 3 },
    ] as const;
    for (const v of countVectors) {
      const ts = nextTrailingBreachCount(false, v.breached, v.prev);
      const lean = runLeanNat(`K.next_breach_count(${leanBool(v.breached)}, ${v.prev}n)`);
      expect(Number(lean)).toBe(ts);
    }

    // DOCUMENTED DIVERGENCE (milli quantization band, Kernels.lean): a 10.04%
    // dip breaches the TS float compare at a 10% stop, but Lean milli rounds
    // to 100 and trailing_fires' strict > holds. Pinned explicitly so the
    // band can never silently widen. Peak 2500c/equity 2249c = 10.04%.
    const { drawdown: bandDrawdown } = computeTrailingDrawdown(22.49, 25.0, 25.0);
    expect(
      trailingStopFires({
        isLaunch: false,
        drawdown: bandDrawdown,
        thresholdPct: 0.1,
        breaches: 1,
        requiredCycles: 1,
      }),
    ).toBe(true);
    expect(runLeanNat("K.drawdown_milli(2500n, 2249n)")).toBe(100n);
    expect(runLeanBool("K.trailing_fires(False{}, 100n, 100n, 1n, 1n)")).toBe(false);

    // TA maturity floor (BR8): TS ms vs Lean hours/cents on hour-exact
    // vectors (break-even identity divides evenly by construction).
    const H = 3_600_000;
    const maturityVectors = [
      { floor: false, accrued: 99.99, rt: 0.1, ageH: 100, fallbackH: 12, staticH: 2 },
      { floor: true, accrued: 0.01, rt: 5.0, ageH: 1, fallbackH: 12, staticH: 0 },
      { floor: true, accrued: 1.0, rt: 1.0, ageH: 6, fallbackH: 12, staticH: 0 },
      { floor: true, accrued: 2.0, rt: 1.0, ageH: 6, fallbackH: 12, staticH: 0 },
      { floor: true, accrued: 1.0, rt: 1.0, ageH: 0, fallbackH: 12, staticH: 0 },
      { floor: true, accrued: 1.0, rt: 0.0, ageH: 6, fallbackH: 12, staticH: 0 },
      { floor: true, accrued: 2.0, rt: 1.0, ageH: 6, fallbackH: 12, staticH: 24 },
      { floor: true, accrued: 0.01, rt: 5.0, ageH: 1, fallbackH: 12, staticH: 24 },
    ] as const;
    for (const v of maturityVectors) {
      const tsMs = resolveTaMaturityFloorMs({
        enabled: v.floor,
        ageMs: v.ageH * H,
        accruedFeesUsd: v.accrued,
        roundTripCostUsd: v.rt,
        fallbackMs: v.fallbackH * H,
        staticMinHoldMs: v.staticH * H,
      });
      const lean = runLeanNat(
        `K.ta_maturity_h(${leanBool(v.floor)}, ${Math.round(v.accrued * 100)}n, ${Math.round(v.rt * 100)}n, ${v.ageH}n, ${v.fallbackH}n, ${v.staticH}n)`,
      );
      expect(Number(lean) * H).toBe(tsMs);
    }
  });

  it("net-bleed Model 1 kernels match TS range/signed/gate (ETCHY/SOL above-range negative bins)", () => {
    const rangeVectors = [
      { active: -198, lower: -216, upper: -206, expected: false }, // ETCHY/SOL above range
      { active: -220, lower: -216, upper: -206, expected: false }, // below range
      { active: -216, lower: -216, upper: -206, expected: true }, // lower edge
      { active: -206, lower: -216, upper: -206, expected: true }, // upper edge
      { active: -198, lower: -206, upper: -190, expected: true }, // inside negative
      { active: 5000, lower: 4980, upper: 5020, expected: true },
      { active: 5021, lower: 4980, upper: 5020, expected: false },
      { active: 4979, lower: 4980, upper: 5020, expected: false },
      { active: 5000, lower: 5000, upper: 5000, expected: true },
    ] as const;
    for (const v of rangeVectors) {
      expect(isNetBleedInRange(v.active, v.lower, v.upper)).toBe(v.expected);
      const lean = runLeanBool(`K.net_bleed_in_range(${v.active}n, ${v.lower}n, ${v.upper}n)`);
      expect(lean).toBe(v.expected);
    }
  });

  it("net-bleed signed-net kernel matches strict negative carry (zero net quiet)", () => {
    const signedVectors = [
      { gross: 0, harvest: 0, churn: 0, expected: false },
      { gross: 100, harvest: 60, churn: 40, expected: false }, // exact zero net
      { gross: 99, harvest: 60, churn: 40, expected: true },
      { gross: 101, harvest: 60, churn: 40, expected: false },
      { gross: 50, harvest: 60, churn: 40, expected: true },
      { gross: 500, harvest: 0, churn: 0, expected: false },
    ] as const;
    for (const v of signedVectors) {
      const lean = runLeanBool(
        `K.net_bleed_signed_negative(${v.gross}n, ${v.harvest}n, ${v.churn}n)`,
      );
      expect(lean).toBe(v.expected);
    }
  });

  it("net-bleed complete gate kernel is the conjunction of all seven guards", () => {
    const boolVectors = [
      {
        candidate: true,
        measured: true,
        inRange: true,
        obsOk: true,
        tirPos: true,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: false,
        measured: true,
        inRange: true,
        obsOk: true,
        tirPos: true,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: false,
        inRange: true,
        obsOk: true,
        tirPos: true,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: true,
        inRange: false,
        obsOk: true,
        tirPos: true,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: true,
        inRange: true,
        obsOk: false,
        tirPos: true,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: true,
        inRange: true,
        obsOk: true,
        tirPos: false,
        inputsKnown: true,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: true,
        inRange: true,
        obsOk: true,
        tirPos: true,
        inputsKnown: false,
        signedNeg: true,
      },
      {
        candidate: true,
        measured: true,
        inRange: true,
        obsOk: true,
        tirPos: true,
        inputsKnown: true,
        signedNeg: false,
      },
    ] as const;
    for (const v of boolVectors) {
      const expected =
        v.candidate &&
        v.measured &&
        v.inRange &&
        v.obsOk &&
        v.tirPos &&
        v.inputsKnown &&
        v.signedNeg;
      const lean = runLeanBool(
        `K.net_bleed_fires(${leanBool(v.candidate)}, ${leanBool(v.measured)}, ${leanBool(v.inRange)}, ${leanBool(v.obsOk)}, ${leanBool(v.tirPos)}, ${leanBool(v.inputsKnown)}, ${leanBool(v.signedNeg)})`,
      );
      expect(lean).toBe(expected);
    }
  });

  it("net-bleed complete gate parity on ETCHY/SOL and dummy scenarios", () => {
    const minObsMs = Math.min(43_200_000, DEFAULT_NET_BLEED_MIN_AGE_MS);
    expect(minObsMs).toBe(15 * 60_000);
    const scenarioVectors = [
      // fresh 2m in-range observed negative: candidate age grace blocks
      {
        ageMs: 2 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 1,
        signedNetPct: -5,
        expected: false,
      },
      // ETCHY/SOL above-range unfilled bid at 26.2m with observed/negative: range blocks
      {
        ageMs: 26.2 * 60_000,
        active: -198,
        lower: -216,
        upper: -206,
        timeInRangePct: 1,
        signedNetPct: -5,
        expected: false,
      },
      // below-range active < lower
      {
        ageMs: 16 * 60_000,
        active: -220,
        lower: -216,
        upper: -206,
        timeInRangePct: 1,
        signedNetPct: -5,
        expected: false,
      },
      // unknown realized observation
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: null,
        signedNetPct: -5,
        expected: false,
      },
      // zero realized time-in-range
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 0,
        signedNetPct: -5,
        expected: false,
      },
      // clamped zero net (old 0 < floor 1% bug)
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 1,
        signedNetPct: 0,
        expected: false,
      },
      // positive carry below floor (floor is ENTER/rotation only)
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 1,
        signedNetPct: 0.5,
        expected: false,
      },
      // unknown signed-net inputs
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 1,
        signedNetPct: null,
        expected: false,
      },
      // genuine in-range observed negative signed carry
      {
        ageMs: 16 * 60_000,
        active: -198,
        lower: -206,
        upper: -190,
        timeInRangePct: 1,
        signedNetPct: -5.75,
        expected: true,
      },
    ] as const;
    for (const v of scenarioVectors) {
      const candidate = isNetBleedCandidate(
        true,
        "launch",
        true,
        true,
        1_000,
        1_000,
        v.ageMs,
        minObsMs,
      );
      const inRange = isNetBleedInRange(v.active, v.lower, v.upper);
      const obsOk = v.timeInRangePct !== null;
      const tirPos =
        v.timeInRangePct !== null && Number.isFinite(v.timeInRangePct) && v.timeInRangePct > 0;
      const inputsKnown = v.signedNetPct !== null && Number.isFinite(v.signedNetPct);
      const signedNeg = inputsKnown && v.signedNetPct! < 0;
      const ts = netBleedFires({
        candidate,
        measured: true,
        inRange,
        observed: obsOk,
        timeInRangePct: v.timeInRangePct,
        signedNetPct: v.signedNetPct,
      });
      expect(ts).toBe(v.expected);
      const lean = runLeanBool(
        `K.net_bleed_fires(${leanBool(candidate)}, ${leanBool(true)}, ${leanBool(inRange)}, ${leanBool(obsOk)}, ${leanBool(tirPos)}, ${leanBool(inputsKnown)}, ${leanBool(signedNeg)})`,
      );
      expect(lean).toBe(ts);
    }
  });

  it("yield-regression predicate + dynamic maturity + expected-profit frontier (BR9/BR10)", () => {
    const H = 3_600_000;
    // BR9: yield-regression predicate + dynamic maturity core.
    // Small milli values keep unary products (≤100k nodes) far inside the
    // 60 s probe deadline — 10,000-milli vectors multiply to ~10M nodes.
    const yieldVectors = [
      { current: 40, entry: 100, pctMilli: 500 },
      { current: 50, entry: 100, pctMilli: 500 },
      { current: 1, entry: 0, pctMilli: 500 },
      { current: 0, entry: 100, pctMilli: 500 },
      { current: 90, entry: 100, pctMilli: 500 },
      { current: 99, entry: 100, pctMilli: 1000 },
      { current: 1, entry: 100, pctMilli: 0 },
    ] as const;
    for (const v of yieldVectors) {
      const ts = yieldRegressionFires({
        entryAprPct: v.entry / 1000,
        currentAprPct: v.current / 1000,
        regressionPct: v.pctMilli / 1000,
      });
      const lean = runLeanBool(
        `K.yield_regression_fires(${v.current}n, ${v.entry}n, ${v.pctMilli}n)`,
      );
      expect(lean).toBe(ts);
    }

    // Dynamic maturity core (resolveExitMaturityMs) vs ta_maturity_dynamic_h.
    // (accrued=0 is outside the dynamic kernel's domain — the composed
    // ta_maturity_h guards it via the coverage branch; TS null→fallback.)
    const dynVectors = [
      { accrued: 2.0, rt: 1.0, ageH: 6, fallbackH: 12 },
      { accrued: 1.0, rt: 1.0, ageH: 6, fallbackH: 12 },
      { accrued: 1.0, rt: 1.0, ageH: 0, fallbackH: 12 },
      { accrued: 1.0, rt: 0.0, ageH: 6, fallbackH: 12 },
    ] as const;
    for (const v of dynVectors) {
      const tsMs = resolveExitMaturityMs({
        ageMs: v.ageH * H,
        accruedFeesUsd: v.accrued,
        roundTripCostUsd: v.rt,
        fallbackMs: v.fallbackH * H,
      });
      const lean = runLeanNat(
        `K.ta_maturity_dynamic_h(${Math.round(v.accrued * 100)}n, ${Math.round(v.rt * 100)}n, ${v.ageH}n, ${v.fallbackH}n)`,
      );
      expect(Number(lean) * H).toBe(tsMs);
    }

    // BR10: expected-profit frontier (measurable ∧ gross ≤ cost + minNet).
    const profitVectors = [
      { measurable: false, grossC: 0, costC: 9999, minNetC: 0 },
      { measurable: true, grossC: 0, costC: 500, minNetC: 0 },
      { measurable: true, grossC: 1000, costC: 100, minNetC: 0 },
      { measurable: true, grossC: 600, costC: 500, minNetC: 100 },
      { measurable: true, grossC: 601, costC: 500, minNetC: 100 },
      { measurable: true, grossC: 550, costC: 500, minNetC: 100 },
    ] as const;
    for (const v of profitVectors) {
      const expectedC = v.grossC - v.costC;
      const ts = v.measurable && expectedC <= v.minNetC;
      const lean = runLeanBool(
        `K.expected_profit_blocks(${leanBool(v.measurable)}, ${v.grossC}n, ${v.costC}n, ${v.minNetC}n)`,
      );
      expect(lean).toBe(ts);
    }
  });

  it("fee-decay kernels match the frozen fixture rows and the Lean twins (#575)", () => {
    interface FeeDecayRow {
      readonly name: string;
      readonly enabled: boolean;
      readonly normal_lane: boolean;
      readonly measured: boolean;
      readonly hold_bias: boolean;
      readonly in_range_non_underwater: boolean;
      readonly age_ms: number;
      readonly min_age_ms: number;
      readonly prev_peak_cents: number;
      readonly current_cents: number;
      readonly decay_bps: number;
      readonly expected_peak_cents: number;
      readonly expected_fires: boolean;
    }
    // SAFETY: the committed fixture is generated by scripts/blood/gen-fee-decay-fixtures.ts
    // with this exact case shape; malformed rows fail the assertions below.
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/fee-decay-cases.json", import.meta.url),
        "utf8",
      ),
    ) as { readonly cases: ReadonlyArray<FeeDecayRow> };
    for (const c of fixtures.cases) {
      const peak = runLeanNat(
        `K.fee_decay_peak(${c.prev_peak_cents}n, ${c.current_cents}n, ${leanBool(c.measured)})`,
      );
      expect(Number(peak), `${c.name} peak`).toBe(c.expected_peak_cents);
      const fires = runLeanBool(
        `K.fee_decay_fires(${leanBool(c.enabled)}, ${leanBool(c.normal_lane)}, ${leanBool(c.measured)}, ${leanBool(c.hold_bias)}, ${leanBool(c.in_range_non_underwater)}, ${c.age_ms}n, ${c.min_age_ms}n, ${c.expected_peak_cents}n, ${c.current_cents}n, ${c.decay_bps}n)`,
      );
      expect(fires, `${c.name} fires`).toBe(c.expected_fires);
    }
  });

  it("trailing-tp kernels match the frozen fixture rows and the Lean twins", () => {
    interface TrailingTpRow {
      readonly name: string;
      readonly basis_usable: boolean;
      readonly min_net_known: boolean;
      readonly deposited_cents: number;
      readonly current_cents: number;
      readonly peak_cents: number;
      readonly activation_bps: number;
      readonly drop_bps: number;
      readonly min_net_cents: number;
      readonly expected_armed: boolean;
      readonly expected_exit: boolean;
    }
    // SAFETY: the committed fixture is generated by scripts/blood/gen-trailing-tp-fixtures.ts
    // with this exact case shape; malformed rows fail the assertions below.
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/trailing-tp-cases.json", import.meta.url),
        "utf8",
      ),
    ) as { readonly cases: ReadonlyArray<TrailingTpRow> };
    for (const c of fixtures.cases) {
      const armed = runLeanBool(
        `K.trailing_tp_armed(${c.deposited_cents}n, ${c.current_cents}n, ${c.peak_cents}n, ${c.activation_bps}n)`,
      );
      expect(armed, `${c.name} armed`).toBe(c.expected_armed);
      const exit = runLeanBool(
        `K.trailing_tp_fires(${leanBool(c.basis_usable)}, ${leanBool(c.min_net_known)}, ${c.deposited_cents}n, ${c.current_cents}n, ${c.peak_cents}n, ${c.activation_bps}n, ${c.drop_bps}n, ${c.min_net_cents}n)`,
      );
      expect(exit, `${c.name} exit`).toBe(c.expected_exit);
    }
  });

  it("expected-profit frontier bridges to the real expectedEnterProfitUsd (BR10)", () => {
    // gross = expected + roundTrip (fee-capture:510 formula replicated);
    // measurable ⇔ expected !== null. Vectors sit far from the frontier
    // (>>1c) so cent rounding cannot flip the side.
    const params = {
      positionSizeUsd: 1_000,
      poolTvlUsd: 100_000,
      rangeHalfWidthBins: 10,
      binStep: 10,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
      timeInRangePct: 1,
    } as const;
    const roundTripUsd =
      2 * Math.min(1, Math.max(0, params.swapCostPct)) * params.positionSizeUsd +
      2 * Math.max(params.txCostUsd, 0);
    const cases = [
      { dailyFeesUsd: 100, holdingDays: 1 },
      { dailyFeesUsd: 0.01, holdingDays: 1 },
      { dailyFeesUsd: 100, holdingDays: 0 },
    ] as const;
    for (const c of cases) {
      const expected = expectedEnterProfitUsd({ ...params, ...c });
      const tsBlocks = expected !== null && expected <= 0;
      const grossC = expected === null ? 0 : Math.round((expected + roundTripUsd) * 100);
      const lean = runLeanBool(
        `K.expected_profit_blocks(${leanBool(expected !== null)}, ${grossC}n, ${Math.round(roundTripUsd * 100)}n, 0n)`,
      );
      expect(lean).toBe(tsBlocks);
    }

    // BR11: volume-authenticity frontier.
    const authVectors = [
      { measured: true, authMilli: 650, thresholdMilli: 700 },
      { measured: true, authMilli: 700, thresholdMilli: 700 },
      { measured: false, authMilli: 0, thresholdMilli: 700 },
      { measured: true, authMilli: 900, thresholdMilli: 700 },
    ] as const;
    for (const v of authVectors) {
      const ts = v.measured && v.authMilli / 1000 < v.thresholdMilli / 1000;
      const lean = runLeanBool(
        `K.volume_auth_fires(${leanBool(v.measured)}, ${v.authMilli}n, ${v.thresholdMilli}n)`,
      );
      expect(lean).toBe(ts);
    }

    // AX-I: normal-lane cap frontier (cap 0 = unlimited).
    for (const v of POLICY_GUARD_FIXTURE.lane_cap) {
      const lean = runLeanBool(`K.lane_cap_allows(${v.open_count}n, ${v.lane_cap}n)`);
      expect(lean, v.name).toBe(v.expected_allows);
    }

    // AX-N: bear-market TA ENTER damper frontier (kernel existed, parity orphaned).
    const taBase: TaSignal = {
      percentB: 0.5,
      supertrendDirection: "up",
      supportPrice: 90,
      brokenSupport: false,
      atSupport: false,
      athProximity: null,
      extendedTop: false,
    };
    // The TypeScript `isTaEnterBlocked` predicate was retired in Phase 4
    // batch 1; these expected verdicts are the frozen oracle pinned by Blood
    // (`native/blood/fixtures/exit-ta-guard-cases.json`).
    const taVectors: ReadonlyArray<{
      readonly enabled: boolean;
      readonly signal: TaSignal | null;
      readonly top: boolean;
      readonly broken: boolean;
      readonly expected: boolean;
    }> = [
      {
        enabled: true,
        signal: { ...taBase, extendedTop: true },
        top: true,
        broken: false,
        expected: true,
      },
      {
        enabled: true,
        signal: { ...taBase, brokenSupport: true },
        top: false,
        broken: true,
        expected: true,
      },
      { enabled: true, signal: taBase, top: false, broken: false, expected: false },
      {
        enabled: false,
        signal: { ...taBase, extendedTop: true },
        top: true,
        broken: false,
        expected: false,
      },
      { enabled: true, signal: null, top: false, broken: false, expected: false },
    ];
    for (const v of taVectors) {
      const lean = runLeanBool(
        `K.ta_enter_blocked(${leanBool(v.enabled)}, ${leanBool(v.signal !== null)}, ${leanBool(v.top)}, ${leanBool(v.broken)})`,
      );
      expect(lean).toBe(v.expected);
    }
  });

  it("TA P&L gate matches the Lean profit-only gate (profit, loss, unknown) (#237)", () => {
    const cases = [
      { net: 1, lean: "K.ta_pnl_gate(True{}, 0n)" },
      { net: 0, lean: "K.ta_pnl_gate(True{}, 0n)" },
      { net: -1, lean: "K.ta_pnl_gate(True{}, 100n)" },
      { net: Number.NaN, lean: "K.ta_pnl_gate(False{}, 0n)" },
    ];
    for (const c of cases) {
      expect(runLeanBool(c.lean)).toBe(tsTaGate(c.net));
    }
  });

  it("TA reasoning label matches the Lean label kernel (#237)", () => {
    const cases = [
      { net: 1, lean: "K.ta_label(0n, True{})" },
      { net: 0, lean: "K.ta_label(0n, True{})" },
      { net: -1, lean: "K.ta_label(100n, True{})" },
      { net: Number.NaN, lean: "K.ta_label(0n, False{})" },
    ];
    for (const c of cases) {
      expect(runLeanNat(c.lean)).toBe(BigInt(tsTaLabelCode(c.net)));
    }
  });

  it("TA hold floor matches the Lean hold kernel (#237)", () => {
    const cases = [
      { age: 0, floor: 0, lean: "K.ta_hold_ok(0n, 0n)" },
      { age: 0, floor: 1, lean: "K.ta_hold_ok(0n, 1n)" },
      { age: 1, floor: 1, lean: "K.ta_hold_ok(1n, 1n)" },
      { age: 2, floor: 1, lean: "K.ta_hold_ok(2n, 1n)" },
    ];
    for (const c of cases) {
      expect(runLeanBool(c.lean)).toBe(tsTaHoldVotes(c.age, c.floor));
    }
  });

  it("TA RSI threshold matches the strict-overbought kernel (#237)", () => {
    const at90 = taExhaustionSignals(TA_TRIGGER_CLOSES, 90);
    const at100 = taExhaustionSignals(TA_TRIGGER_CLOSES, 100);
    expect(runLeanBool("K.ta_rsi_trips(100n, 90n)")).toBe(at90?.rsiOverbought);
    expect(runLeanBool("K.ta_rsi_trips(100n, 100n)")).toBe(at100?.rsiOverbought);
    expect(runLeanBool("K.ta_rsi_trips(90n, 90n)")).toBe(false);
    expect(runLeanBool("K.ta_rsi_trips(91n, 90n)")).toBe(true);
  });

  // Spec mirror of the decidePositionExit chain shape (program.ts:10959-10970
  // is 5-way with no 1n/2n/3n projection): TP-ladder hit wins over
  // TA-exhaustion, which wins over any loss-side signal; none ->
  // hold/scale-in (0n). Mirrors native exit_order_precedence.
  it("exit order picks TP(1n) over TA(2n) over loss(3n) over none (Kernels.lean:exit_order)", () => {
    expect(runLeanNat("K.exit_order(True{}, True{}, True{})")).toBe(
      BigInt(tsExitOrder(true, true, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, True{}, True{})")).toBe(
      BigInt(tsExitOrder(false, true, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, False{}, True{})")).toBe(
      BigInt(tsExitOrder(false, false, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, False{}, False{})")).toBe(
      BigInt(tsExitOrder(false, false, false)),
    );
    expect(runLeanNat("K.exit_order(True{}, False{}, False{})")).toBe(
      BigInt(tsExitOrder(true, false, false)),
    );
  });

  // Momentum credit and the normal-ENTER confidence (strategy-service.ts
  // entryMomentumBoost / normalEntryConfidence). Vectors span the thousandths
  // range, including sub-unit drift: 2 bins into a 20-bin reference at the
  // default 0.05 weight is 0.005, which a coarser fixed point truncated to zero.
  it("momentum boost is bounded and never credits a falling pool (Kernels.lean:momentum_scaled)", () => {
    for (const [drift, ref, weight] of [
      [-30, 20, 0.05],
      [0, 20, 0.05],
      [1, 20, 0.05],
      [1, 20, 0.1],
      [2, 20, 0.05],
      [5, 20, 0.2],
      [20, 20, 0.05],
      [500, 20, 0.05],
    ] as const) {
      const ts = entryMomentumBoost(drift, ref, weight);
      const sign = drift < 0 ? "True{}" : "False{}";
      expect(
        runLeanNat(`K.momentum_scaled(${sign}, ${Math.abs(drift)}n, ${ref}n, ${toMilli(weight)})`),
      ).toBe(BigInt(Math.round(ts * 1000)));
    }
  });

  it("normal-ENTER confidence floors, lifts, and caps at 0.85 (Kernels.lean:normal_conf_milli)", () => {
    const opts = { referenceBins: 20, confBoost: 0.05 };
    for (const [feeIl, drift] of [
      [0, 0],
      [2, 20],
      [2, -40],
      [1.2, 1],
      [1.2, 2],
      [1.25, 0],
      [1.25, 1],
      [10, 0],
      // Absurd fees for the ceiling pin. Keep the magnitude small: Lean's Nat is
      // unary, and `toMilli(20_000)` is a 20-million-successor literal that times
      // the prover out without testing anything the 40x case does not.
      [40, 20],
      [1.2, 0],
      [2.4, 0],
    ] as const) {
      const ts = normalEntryConfidence(feeIl, drift, opts);
      const sign = drift < 0 ? "True{}" : "False{}";
      expect(
        runLeanNat(
          `K.normal_conf_milli(${toMilli(feeIl)}, ${sign}, ${Math.abs(drift)}n, 20n, ${toMilli(
            opts.confBoost,
          )})`,
        ),
      ).toBe(BigInt(Math.round(ts * 1000)));
    }
  });
});

// ── AX-O: runner admission + risk halt/count/allocation parity ──────────────
// Real TS sources of truth: isMarketRunnerPool (engine/market-runner.ts),
// evaluateRisk gates 2a/3a (engine/risk-service.ts checkRollingPnlHaltGate /
// checkPerPoolPositionCapGate — not exported, so parity goes through the real
// evaluateRisk with fixtures patterned on bench/pnl-halt.test.ts +
// bench/multi-position.test.ts), and evaluatePerPoolAllocation (exported pure
// fn). Host projections: hundreds of a percent for APR, cents for money,
// signed (neg, mag) pairs for drift, datapi/admitted/known booleans
// (admitted = in the scan set via any managed path — watchlist, market
// top-K, autonomous candidates, or the launch radar);
// non-finite APR maps to 0c (the kernel's 0 < apr guard mirrors the TS
// positive-finite check) and negative proposed deposits map to 0c (Nat cents
// cannot carry a sign; the TS adjusted<=0 reject branch is equivalent).
describeIf("lean parity AX-O runner + risk gates", () => {
  const axoBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXO_POOL = "AxoPool1111111111111111111111111111111111111";

  function axoPosition(
    id: string,
    poolAddress: string,
    currentValueUsd: number,
    depositedUsd: number = currentValueUsd,
  ): Position {
    return {
      id,
      poolAddress,
      poolName: "AX-O parity",
      lowerBinId: 4990,
      upperBinId: 5010,
      liquidityShares: 0n,
      depositedUsd,
      currentValueUsd,
      unrealizedPnlUsd: currentValueUsd - depositedUsd,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  }

  const axoRiskConfig: RiskConfig = {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  };

  function axoContext(overrides: Partial<RiskContext> = {}): RiskContext {
    return {
      openPositions: [],
      portfolioValueUsd: 10_000,
      recentPnlUsd: 0,
      poolAddress: AXO_POOL,
      ...overrides,
    };
  }

  function axoDecision(action: ActionType, overrides: Partial<AgentDecision> = {}): AgentDecision {
    return {
      action,
      poolAddress: AXO_POOL,
      confidence: 0.9,
      reasoning: "axo parity",
      ...overrides,
    };
  }

  interface AxoRunnerVector {
    readonly enabled: boolean;
    readonly admitted: boolean;
    readonly datapi: boolean;
    readonly aprPct: number;
    readonly floorPct: number | undefined;
    readonly drift: number | null | undefined;
    readonly driftFloor: number | undefined;
    readonly changePct?: number | null;
    readonly hasNonMajorLeg?: boolean;
    readonly dropFloorPct?: number | undefined;
    readonly expected: boolean;
  }

  function axoRunnerTs(v: AxoRunnerVector): boolean {
    const params: Parameters<typeof isMarketRunnerPool>[0] = {
      enabled: v.enabled,
      admittedPools: new Set(v.admitted ? [AXO_POOL] : []),
      poolAddress: AXO_POOL,
      statsSource: v.datapi ? "datapi" : "geckoterminal",
      feeAprPct: v.aprPct,
      runnerMinFeeApr: v.floorPct,
      runnerMinDriftBins: v.driftFloor,
    };
    // exactOptionalPropertyTypes: omit the key rather than passing undefined.
    if (v.drift !== undefined) {
      params.netDriftBins = v.drift;
    }
    const driftKnown = Number.isFinite(v.drift);
    const knifeBlocked = isKnownFallingKnife({
      driftKnown,
      changePct: v.changePct ?? null,
      hasNonMajorLeg: v.hasNonMajorLeg ?? false,
      dropFloorPct: v.dropFloorPct,
    });
    return isMarketRunnerPool(params) && !knifeBlocked;
  }

  function axoRunnerLean(v: AxoRunnerVector): boolean {
    const aprC = Number.isFinite(v.aprPct) && v.aprPct > 0 ? Math.round(v.aprPct * 100) : 0;
    const floorC = Math.round((v.floorPct ?? DEFAULT_RUNNER_MIN_FEE_APR) * 100);
    const driftKnown = Number.isFinite(v.drift);
    const driftVal =
      v.drift !== null && v.drift !== undefined && Number.isFinite(v.drift) ? v.drift : 0;
    const driftFloorVal = v.driftFloor ?? DEFAULT_RUNNER_MIN_DRIFT_BINS;
    const changePct = v.changePct ?? null;
    const knifeBlocked = isKnownFallingKnife({
      driftKnown,
      changePct,
      hasNonMajorLeg: v.hasNonMajorLeg ?? false,
      dropFloorPct: v.dropFloorPct,
    });
    return runLeanBool(
      `K.runner_admitted(${axoBool(v.enabled)}, ${axoBool(v.admitted)}, ${axoBool(v.datapi)}, ${aprC}n, ${floorC}n, ${axoBool(driftKnown)}, ${axoBool(driftVal < 0)}, ${Math.abs(driftVal)}n, ${axoBool(driftFloorVal < 0)}, ${Math.abs(driftFloorVal)}n, ${axoBool(knifeBlocked)})`,
    );
  }

  it("falling-knife kernel matches isKnownFallingKnife boundaries", () => {
    for (const v of [
      { drift: null, changePct: -0.3, hasNonMajorLeg: true },
      { drift: null, changePct: -FALLING_KNIFE_DROP_PCT, hasNonMajorLeg: true },
      { drift: null, changePct: -0.5, hasNonMajorLeg: false },
      { drift: -2, changePct: -0.5, hasNonMajorLeg: true },
      { drift: null, changePct: null, hasNonMajorLeg: true },
    ] as const) {
      const driftKnown = Number.isFinite(v.drift);
      const changePct = v.changePct;
      const changeKnown = changePct !== null && Number.isFinite(changePct);
      const changeNeg = changeKnown && changePct < 0;
      const changeMag = changeKnown ? Math.round(Math.abs(changePct) * 10_000) : 0;
      const floorMag = Math.round(FALLING_KNIFE_DROP_PCT * 10_000);
      expect(
        runLeanBool(
          `K.falling_knife_blocks(${axoBool(driftKnown)}, ${axoBool(v.hasNonMajorLeg)}, ${axoBool(changeKnown)}, ${axoBool(changeNeg)}, ${changeMag}n, ${floorMag}n)`,
        ),
      ).toBe(
        isKnownFallingKnife({
          driftKnown,
          changePct,
          hasNonMajorLeg: v.hasNonMajorLeg,
        }),
      );
    }
  });

  it("runner admission matches isMarketRunnerPool incl. signed drift floors", () => {
    const vectors: AxoRunnerVector[] = [
      // Happy path + drift-floor boundaries (-8 default floor shape).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -5,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -8,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -20,
        driftFloor: -8,
        expected: false,
      },
      // Zero drift floor: -1 rejects, 0 admits (prompt boundary).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -1,
        driftFloor: 0,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: 0,
        expected: true,
      },
      // Unknown drift fails open at the TS call site (null / undefined / NaN).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: null,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: undefined,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: Number.NaN,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: null,
        driftFloor: -8,
        changePct: -0.3,
        hasNonMajorLeg: true,
        expected: false,
      },
      // Structural rejects.
      {
        enabled: false,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: false,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: false,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      // APR floor boundaries + the positive-finite guard (apr 0 / NaN reject).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 499,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 500,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 0,
        floorPct: 0,
        drift: null,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: Number.NaN,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      // Signed-compare quadrants beyond the usual negative floor.
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 5,
        driftFloor: 8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -1,
        driftFloor: 8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 3,
        driftFloor: -8,
        expected: true,
      },
      // Undefined floors fall back to the TS defaults (500% APR / -8 bins).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: undefined,
        drift: -9,
        driftFloor: undefined,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 499,
        floorPct: undefined,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
    ];
    for (const v of vectors) {
      const ts = axoRunnerTs(v);
      const lean = axoRunnerLean(v);
      expect(ts).toBe(v.expected);
      expect(lean).toBe(ts);
    }
  });

  it("rolling-PnL halt blocks ENTER only (real evaluateRisk gate 2a)", () => {
    const vectors: ReadonlyArray<{
      readonly action: ActionType;
      readonly halted: boolean;
      readonly expected: boolean;
    }> = [
      { action: "ENTER", halted: true, expected: true },
      { action: "ENTER", halted: false, expected: false },
      { action: "HOLD", halted: true, expected: false },
      { action: "REBALANCE", halted: true, expected: false },
      { action: "EXIT", halted: true, expected: false },
    ];
    for (const v of vectors) {
      const result = evaluateRisk(
        axoRiskConfig,
        axoDecision(v.action),
        axoContext({ rollingRealizedPnlHalted: v.halted }),
      );
      const tsBlocked = result.reason.includes("[rolling-pnl-halt]");
      const lean = runLeanBool(
        `K.halt_blocks_enter(${axoBool(v.action === "ENTER")}, ${axoBool(v.halted)})`,
      );
      expect(tsBlocked).toBe(v.expected);
      expect(lean).toBe(tsBlocked);
    }
    // Absent flag fails open in TS (legacy callers); host projects to false.
    const absent = evaluateRisk(axoRiskConfig, axoDecision("ENTER"), axoContext());
    expect(absent.reason.includes("[rolling-pnl-halt]")).toBe(false);
    expect(runLeanBool("K.halt_blocks_enter(True{}, False{})")).toBe(false);
  });

  it("per-pool count cap matches gate 3a incl. the zero-cap nuance", () => {
    interface CountVector {
      readonly action: ActionType;
      readonly poolPresent: boolean;
      readonly openInPool: number;
      readonly maxPerPool: number;
      readonly expected: boolean;
    }
    const vectors: CountVector[] = [
      { action: "ENTER", poolPresent: true, openInPool: 1, maxPerPool: 2, expected: false },
      { action: "ENTER", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: true },
      { action: "ENTER", poolPresent: true, openInPool: 3, maxPerPool: 2, expected: true },
      { action: "ENTER", poolPresent: true, openInPool: 0, maxPerPool: 1, expected: false },
      // No cap<=0 disable in gate 3a: 0 >= 0 blocks every ENTER.
      { action: "ENTER", poolPresent: true, openInPool: 0, maxPerPool: 0, expected: true },
      // Non-ENTER actions and an empty poolAddress pass the gate untouched.
      { action: "HOLD", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: false },
      { action: "REBALANCE", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: false },
      { action: "ENTER", poolPresent: false, openInPool: 2, maxPerPool: 2, expected: false },
    ];
    for (const v of vectors) {
      const positions = Array.from({ length: v.openInPool }, (_, i) =>
        axoPosition(`pos-${i}`, AXO_POOL, 100),
      );
      const result = evaluateRisk(
        { ...axoRiskConfig, maxPositionsPerPool: v.maxPerPool },
        axoDecision(v.action, v.poolPresent ? {} : { poolAddress: "" }),
        axoContext({ openPositions: positions }),
      );
      const tsBlocked = result.reason.includes("Per-pool position cap reached");
      const lean = runLeanBool(
        `K.pool_count_blocks_enter(${axoBool(v.action === "ENTER")}, ${axoBool(v.poolPresent)}, ${v.openInPool}n, ${v.maxPerPool}n)`,
      );
      expect(tsBlocked).toBe(v.expected);
      expect(lean).toBe(tsBlocked);
    }
  });

  it("per-pool allocation matches evaluatePerPoolAllocation branch-for-branch", () => {
    interface AllocVector {
      readonly proposedUsd: number;
      readonly portfolioUsd: number;
      readonly pct: number;
      readonly positions: ReadonlyArray<readonly [string, number]>;
      readonly maxOpen: number;
      readonly maxPerPool: number;
      readonly expectedApproved: boolean;
      readonly expectedAdjustedUsd: number;
    }
    const vectors: AllocVector[] = [
      // Within headroom: approved unchanged.
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 1000]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 500,
      },
      // Above headroom: capped to the remaining $500 of the $4,000 pool cap.
      {
        proposedUsd: 1000,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 3500]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 500,
      },
      // Oversized with no existing exposure: capped to the full $4,000 cap.
      {
        proposedUsd: 6000,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 4000,
      },
      // Branch 1: per-pool count cap.
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [
          [AXO_POOL, 1000],
          [AXO_POOL, 800],
        ],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 2: portfolio-wide count cap.
      {
        proposedUsd: 100,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [
          [AXO_POOL, 100],
          ["OtherPool", 100],
        ],
        maxOpen: 2,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 4: headroom exactly filled / over-filled (saturating floor).
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 4000]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 4500]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 4: zero proposed rounds to zero; negative maps to 0c host-side.
      {
        proposedUsd: 0,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      {
        proposedUsd: -50,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Zero portfolio: cap and headroom are both $0.
      {
        proposedUsd: 50,
        portfolioUsd: 0,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 3: non-finite proposed deposit refuses fail-closed.
      {
        proposedUsd: Number.NaN,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
    ];
    for (const v of vectors) {
      const openPositions = v.positions.map(([pool, value], i) =>
        axoPosition(`pos-${i}`, pool, value),
      );
      const ts = evaluatePerPoolAllocation({
        proposedDepositUsd: v.proposedUsd,
        portfolioValueUsd: v.portfolioUsd,
        openPositions,
        maxPerPoolAllocationPct: v.pct,
        maxOpenPositions: v.maxOpen,
        maxPositionsPerPool: v.maxPerPool,
        poolAddress: AXO_POOL,
      });
      const poolCount = openPositions.filter((p) => p.poolAddress === AXO_POOL).length;
      const exposureUsd = openPositions
        .filter((p) => p.poolAddress === AXO_POOL)
        .reduce((sum, p) => sum + p.currentValueUsd, 0);
      const finiteOk =
        Number.isFinite(v.proposedUsd) &&
        Number.isFinite(v.portfolioUsd) &&
        Number.isFinite(v.pct) &&
        Number.isFinite(exposureUsd);
      const proposedC = finiteOk ? Math.max(0, Math.round(v.proposedUsd * 100)) : 0;
      const capC = Math.round(Math.max(v.portfolioUsd * v.pct, 0) * 100);
      const exposureC = Math.round(exposureUsd * 100);
      const kernelArgs = `${poolCount}n, ${v.maxPerPool}n, ${openPositions.length}n, ${v.maxOpen}n, ${axoBool(finiteOk)}, ${proposedC}n, ${capC}n, ${exposureC}n`;
      const leanApproved = runLeanBool(`K.alloc_approved_c(${kernelArgs})`);
      const leanAdjusted = runLeanNat(`K.alloc_adjusted_c(${kernelArgs})`);
      expect(ts.approved).toBe(v.expectedApproved);
      expect(ts.adjustedDepositUsd).toBe(v.expectedAdjustedUsd);
      expect(leanApproved).toBe(ts.approved);
      expect(Number(leanAdjusted)).toBe(Math.round(ts.adjustedDepositUsd * 100));
    }
  });
});

// ── AX-P: risk gate 6 (checkPositionSizeGate) parity ─────────────────────────
// Real TS source of truth: evaluateRisk gate 6 (engine/risk-service.ts
// checkPositionSizeGate — not exported, so parity goes through the real
// evaluateRisk; fixtures patterned on AX-O above + bench/risk.test.ts
// "position size cap"). Earlier gates are kept passing (confidence 0.9,
// no halt, ≤1 position on the pool, recentPnlUsd 0) so every ENTER outcome
// below is gate 6's. Kernel codes: 0 approve unchanged (no adjustedSizeUsd),
// 1 approve adjusted (adjustedSizeUsd = headroom), 2 reject; the TS reason
// tag is asserted separately per vector, since all rejects share code 2.
// Host projections: capC = max(portfolio × pct, 0) in cents (the pct
// multiplication stays host-side, as in AX-O), finiteOk mirrors gate 6's
// finite check exactly (size/portfolio/exposure/pct/floor — AX-Q added
// pct+floor after finding NaN comparisons fell through to a NaN approval),
// and non-finite sizes map so the kernel's floor-first order matches the TS
// comparisons (-Infinity -> 0c floors, NaN/+Infinity -> floorC passes the
// floor leg into the finite reject; finite negatives clamp to 0c, the same
// floor-reject branch for positive floors). Not mirrored: a non-finite
// portfolio leg is unreachable through evaluateRisk (gate 4 rejects first).
describeIf("lean parity AX-P risk gate 6 (position size)", () => {
  const axpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXP_POOL = "AxpPool1111111111111111111111111111111111111";
  const AXP_OTHER_POOL = "AxpOtherPool111111111111111111111111111111";

  function axpPosition(id: string, poolAddress: string, currentValueUsd: number): Position {
    return {
      id,
      poolAddress,
      poolName: "AX-P parity",
      lowerBinId: 4990,
      upperBinId: 5010,
      liquidityShares: 0n,
      depositedUsd: currentValueUsd,
      currentValueUsd,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  }

  interface AxpVector {
    readonly action: ActionType;
    readonly sizeUsd?: number;
    readonly floorUsd?: number;
    readonly portfolioUsd: number;
    readonly pct: number;
    readonly positions: ReadonlyArray<readonly [string, number]>;
    readonly expectedCode: 0 | 1 | 2;
    readonly expectedApproved: boolean;
    readonly expectedAdjustedUsd?: number;
    readonly expectedAdjustedC: number;
    readonly reasonTag: string;
  }

  const vectors: AxpVector[] = [
    // Within cap: approved unchanged, no adjustedSizeUsd.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 50_000,
      reasonTag: "All risk checks passed",
    },
    // Size == cap boundary: size ≤ maxSize approves unchanged (no clamp).
    {
      action: "ENTER",
      sizeUsd: 4000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 400_000,
      reasonTag: "All risk checks passed",
    },
    // Size == remaining headroom boundary: unchanged.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3500]],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 50_000,
      reasonTag: "All risk checks passed",
    },
    // Size == floor boundary: strict < passes at the default $10 floor.
    {
      action: "ENTER",
      sizeUsd: 10,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 1000,
      reasonTag: "All risk checks passed",
    },
    // Size == configured micro floor ($5): approved unchanged.
    {
      action: "ENTER",
      sizeUsd: 5,
      floorUsd: 5,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 500,
      reasonTag: "All risk checks passed",
    },
    // Just below the floor: floor reject (checked before finite/headroom).
    {
      action: "ENTER",
      sizeUsd: 9.99,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Zero size floors; negative size takes the same floor branch (0c host-side).
    {
      action: "ENTER",
      sizeUsd: 0,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Zero size at a ZERO floor: the dust branch cannot catch it, so the
    // explicit non-positive guard rejects (kernel: size_c = 0).
    {
      action: "ENTER",
      sizeUsd: 0,
      floorUsd: 0,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "positive finite",
    },
    {
      action: "ENTER",
      sizeUsd: -50,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Above cap with no exposure: adjusted to the full $4,000 cap.
    {
      action: "ENTER",
      sizeUsd: 6000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 4000,
      expectedAdjustedC: 400_000,
      reasonTag: "Size capped to",
    },
    // Above headroom: adjusted to $500; the other pool's $9,999 is not
    // counted in this pool's exposure.
    {
      action: "ENTER",
      sizeUsd: 1000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [
        [AXP_POOL, 3500],
        [AXP_OTHER_POOL, 9999],
      ],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 500,
      expectedAdjustedC: 50_000,
      reasonTag: "Size capped to",
    },
    // Adjusted == floor boundary: strict dust < approves the $10 clamp.
    {
      action: "ENTER",
      sizeUsd: 1000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3990]],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 10,
      expectedAdjustedC: 1000,
      reasonTag: "Size capped to",
    },
    // Adjusted below floor: dust-clamp reject (headroom $5 < $10 floor).
    {
      action: "ENTER",
      sizeUsd: 100,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3995]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "skipping dust entry",
    },
    // Cap exactly filled / over-filled: saturating headroom 0 rejects.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 4000]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "already fills",
    },
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 4500]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "already fills",
    },
    // Non-applicable shapes pass gate 6 untouched (below-floor sizes included).
    {
      action: "HOLD",
      sizeUsd: 2,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 200,
      reasonTag: "All risk checks passed",
    },
    {
      action: "REBALANCE",
      sizeUsd: 2,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 200,
      reasonTag: "All risk checks passed",
    },
    // Missing ENTER size fails closed: no numeric branch can cap it, and the
    // kernel sees size_c = 0 < floor_c (its zero-size dust branch).
    {
      action: "ENTER",
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "positive finite",
    },
    // Non-finite size: NaN/+Infinity pass the floor leg (comparisons false)
    // and reject at the finite check; -Infinity floors first.
    {
      action: "ENTER",
      sizeUsd: Number.NaN,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    {
      action: "ENTER",
      sizeUsd: Number.POSITIVE_INFINITY,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    {
      action: "ENTER",
      sizeUsd: Number.NEGATIVE_INFINITY,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Non-finite aggregate pool exposure (a NaN mark on the pool) rejects.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, Number.NaN]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    // AX-Q: non-finite allocation pct rejects (was: NaN comparisons fell
    // through every branch to an adjusted approval carrying NaN size).
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: Number.NaN,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    // AX-Q: non-finite entry floor rejects the same way.
    {
      action: "ENTER",
      sizeUsd: 500,
      floorUsd: Number.NaN,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
  ];

  function axpTsCode(result: RiskResult): number {
    if (!result.approved) return 2;
    return result.adjustedSizeUsd === undefined ? 0 : 1;
  }

  function axpSizeC(sizeUsd: number | undefined, floorUsd: number): number {
    if (sizeUsd === undefined) return 0;
    if (sizeUsd === Number.NEGATIVE_INFINITY) return 0;
    if (!Number.isFinite(sizeUsd)) return Math.round(floorUsd * 100);
    return Math.max(0, Math.round(sizeUsd * 100));
  }

  function axpCapC(portfolioUsd: number, pct: number): number {
    return Number.isFinite(portfolioUsd * pct)
      ? Math.round(Math.max(portfolioUsd * pct, 0) * 100)
      : 0;
  }

  function axpFiniteOk(v: AxpVector, exposureUsd: number, floorUsd: number): boolean {
    return (
      Number.isFinite(v.sizeUsd) &&
      Number.isFinite(v.portfolioUsd) &&
      Number.isFinite(exposureUsd) &&
      Number.isFinite(v.pct) &&
      Number.isFinite(floorUsd)
    );
  }

  function axpCheckVector(v: AxpVector): void {
    const floorUsd = v.floorUsd ?? ENTRY_SIZE_FLOOR_USD;
    const riskConfig: RiskConfig = {
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: v.pct,
      maxPositionsPerPool: 2,
      ...(v.floorUsd !== undefined && { entrySizeFloorUsd: v.floorUsd }),
    };
    const decision: AgentDecision = {
      action: v.action,
      poolAddress: AXP_POOL,
      confidence: 0.9,
      reasoning: "axp parity",
      ...(v.sizeUsd !== undefined && { positionSizeUsd: v.sizeUsd }),
    };
    const openPositions = v.positions.map(([pool, value], i) =>
      axpPosition(`pos-${i}`, pool, value),
    );
    const ctx: RiskContext = {
      openPositions,
      portfolioValueUsd: v.portfolioUsd,
      recentPnlUsd: 0,
      poolAddress: AXP_POOL,
    };
    const result = evaluateRisk(riskConfig, decision, ctx);
    expect(result.approved).toBe(v.expectedApproved);
    expect(result.adjustedSizeUsd).toBe(v.expectedAdjustedUsd);
    expect(result.reason).toContain(v.reasonTag);
    expect(axpTsCode(result)).toBe(v.expectedCode);

    const exposureUsd = openPositions
      .filter((p) => p.poolAddress === AXP_POOL)
      .reduce((sum, p) => sum + p.currentValueUsd, 0);
    const applies = v.action === "ENTER";
    const finiteOk = axpFiniteOk(v, exposureUsd, floorUsd);
    const exposureC = Number.isFinite(exposureUsd) ? Math.max(0, Math.round(exposureUsd * 100)) : 0;
    // Non-finite floor has no Nat cents; project floorC = sizeC so the
    // kernel's floor leg passes and the finite reject decides (AX-Q).
    const floorC = Number.isFinite(floorUsd)
      ? Math.round(floorUsd * 100)
      : axpSizeC(v.sizeUsd, floorUsd);
    const kernelArgs = [
      axpBool(applies),
      axpBool(finiteOk),
      `${axpSizeC(v.sizeUsd, floorUsd)}n`,
      `${floorC}n`,
      `${axpCapC(v.portfolioUsd, v.pct)}n`,
      `${exposureC}n`,
    ].join(", ");
    expect(Number(runLeanNat(`K.size_gate_c(${kernelArgs})`))).toBe(v.expectedCode);
    expect(Number(runLeanNat(`K.size_gate_adjusted_c(${kernelArgs})`))).toBe(v.expectedAdjustedC);
  }

  it("gate 6 verdicts match checkPositionSizeGate branch-for-branch", () => {
    for (const v of vectors) {
      axpCheckVector(v);
    }
  });
});

describeIf("lean parity AX-X winner/dip scale-in + consecutive-loss breaker", () => {
  const axxBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXX_POOL = "AxxPool11111111111111111111111111111111111111";
  const AXX_PRICE_SCALE = 1_000_000;

  // Host projection for the scale-in kernels: a price is known iff finite
  // and positive (the TS guards in launch-position.ts); stepPct projects
  // to millionths. Known prices project with a COMMON pair scale starting
  // at AXX_PRICE_SCALE and escalating by decades (safe-integer capped) so
  // the smaller known price still lands near AXX_PRICE_SCALE: tiny prices
  // (1e-7 vs 9e-8) keep their relative movement instead of both rounding
  // to 0 under a fixed scale. Decimal escalation keeps short-decimal
  // prices exact, so exact-step boundaries are not perturbed by rounding.
  function axxPricePair(anchorPrice: number, currentPrice: number) {
    const isKnown = (price: number) => Number.isFinite(price) && price > 0;
    const anchorKnown = isKnown(anchorPrice);
    const currentKnown = isKnown(currentPrice);
    const knownPrices = [
      ...(anchorKnown ? [anchorPrice] : []),
      ...(currentKnown ? [currentPrice] : []),
    ];
    const minKnown = knownPrices.length > 0 ? Math.min(...knownPrices) : 0;
    const maxKnown = knownPrices.length > 0 ? Math.max(...knownPrices) : 0;
    let scale = AXX_PRICE_SCALE;
    while (minKnown > 0 && minKnown * scale < AXX_PRICE_SCALE && maxKnown * scale * 10 <= 9e15) {
      scale *= 10;
    }
    return {
      anchor: { known: anchorKnown, nat: anchorKnown ? Math.round(anchorPrice * scale) : 0 },
      current: { known: currentKnown, nat: currentKnown ? Math.round(currentPrice * scale) : 0 },
    };
  }

  interface AxxScaleVector {
    readonly anchorPrice: number;
    readonly currentPrice: number;
    readonly stepPct: number;
    readonly steps: number;
    readonly maxSteps: number;
    readonly equityPositive?: boolean;
    readonly expected: boolean;
  }

  const axxWinnerVectors: AxxScaleVector[] = [
    // Above / at / below the 5% step (boundary is inclusive in TS).
    { anchorPrice: 100, currentPrice: 106, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 105, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 104, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // No positive equity, no winner scale-in even on a big rise.
    {
      anchorPrice: 100,
      currentPrice: 110,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      equityPositive: false,
      expected: false,
    },
    // A drop never fires the winner trigger.
    {
      anchorPrice: 100,
      currentPrice: 94,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Step counter: at max blocks, one below max still fires.
    {
      anchorPrice: 100,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 3,
      maxSteps: 3,
      expected: false,
    },
    {
      anchorPrice: 100,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 2,
      maxSteps: 3,
      expected: true,
    },
    // Unknown prices never fire.
    { anchorPrice: 0, currentPrice: 120, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 0, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    {
      anchorPrice: Number.NaN,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    {
      anchorPrice: 100,
      currentPrice: Number.NaN,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Zero step: flat fires (rise 0 >= 0), any drop does not.
    { anchorPrice: 100, currentPrice: 100, stepPct: 0, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 99, stepPct: 0, steps: 0, maxSteps: 3, expected: false },
    // Non-default anchor/step: 8% < 10% quiet, exactly 10% fires.
    { anchorPrice: 50, currentPrice: 54, stepPct: 0.1, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 50, currentPrice: 55, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    // Float boundary (CodeRabbit #396): 100 -> 120 at exactly 20% fired
    // neither side under the old division form (120/100 - 1 = 0.19999…);
    // TS now cross-multiplies, matching the kernel's exact comparison.
    { anchorPrice: 100, currentPrice: 120, stepPct: 0.2, steps: 0, maxSteps: 3, expected: true },
    // Tiny prices keep relative movement under pair scaling: a 10% DECLINE
    // never fires winner, an 11% rise fires (fixed micro-scale rounded
    // both to 0 and the kernel fired spuriously on 0 <= 0).
    {
      anchorPrice: 1e-7,
      currentPrice: 9e-8,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    { anchorPrice: 9e-8, currentPrice: 1e-7, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
  ];

  it("winner scale-in kernel matches shouldScaleInWinner incl. step boundary", () => {
    for (const v of axxWinnerVectors) {
      const expected = shouldScaleInWinner({
        anchorPrice: v.anchorPrice,
        currentPrice: v.currentPrice,
        stepPct: v.stepPct,
        steps: v.steps,
        maxSteps: v.maxSteps,
        equityPositive: v.equityPositive ?? true,
      }).scale;
      expect(expected).toBe(v.expected);
      const { anchor, current } = axxPricePair(v.anchorPrice, v.currentPrice);
      const stepNum = Math.round(v.stepPct * AXX_PRICE_SCALE);
      const lean = runLeanBool(
        `K.winner_scale_fires(${axxBool(v.equityPositive ?? true)}, ${axxBool(anchor.known)}, ${axxBool(current.known)}, ${v.steps}n, ${v.maxSteps}n, ${anchor.nat}n, ${current.nat}n, ${stepNum}n, ${AXX_PRICE_SCALE}n)`,
      );
      expect(lean).toBe(expected);
    }
  });

  const axxDipVectors: AxxScaleVector[] = [
    // Below / at / above the 5% drop step (boundary inclusive).
    { anchorPrice: 100, currentPrice: 94, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 95, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 96, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // A rise never fires the dip trigger.
    { anchorPrice: 100, currentPrice: 106, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // Step counter: at max blocks, one below max still fires.
    { anchorPrice: 100, currentPrice: 90, stepPct: 0.05, steps: 3, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 90, stepPct: 0.05, steps: 2, maxSteps: 3, expected: true },
    // Unknown prices never fire.
    { anchorPrice: 0, currentPrice: 94, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 0, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    {
      anchorPrice: Number.NaN,
      currentPrice: 94,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Zero step: flat fires (drop 0 >= 0), any rise does not.
    { anchorPrice: 100, currentPrice: 100, stepPct: 0, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 101, stepPct: 0, steps: 0, maxSteps: 3, expected: false },
    // Non-default anchor/step: 44 is -12% (fires), 46 is -8% (quiet), and
    // the exact 10% boundary 45/50 fires on both sides now that TS
    // cross-multiplies (anchor - current >= stepPct * anchor) instead of
    // comparing the rounded float 1 - 0.9 = 0.09999… < 0.1.
    { anchorPrice: 50, currentPrice: 44, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 50, currentPrice: 45, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 50, currentPrice: 46, stepPct: 0.1, steps: 0, maxSteps: 3, expected: false },
    // Tiny prices under pair scaling: 11% rise never fires dip, 10% drop does.
    {
      anchorPrice: 9e-8,
      currentPrice: 1e-7,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    { anchorPrice: 1e-7, currentPrice: 9e-8, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
  ];

  it("dip scale-in kernel matches shouldScaleInRunner incl. step boundary", () => {
    for (const v of axxDipVectors) {
      const expected = shouldScaleInRunner({
        anchorPrice: v.anchorPrice,
        currentPrice: v.currentPrice,
        stepPct: v.stepPct,
        steps: v.steps,
        maxSteps: v.maxSteps,
      }).scale;
      expect(expected).toBe(v.expected);
      const { anchor, current } = axxPricePair(v.anchorPrice, v.currentPrice);
      const stepNum = Math.round(v.stepPct * AXX_PRICE_SCALE);
      const lean = runLeanBool(
        `K.dip_scale_fires(${axxBool(anchor.known)}, ${axxBool(current.known)}, ${v.steps}n, ${v.maxSteps}n, ${anchor.nat}n, ${current.nat}n, ${stepNum}n, ${AXX_PRICE_SCALE}n)`,
      );
      expect(lean).toBe(expected);
    }
  });

  // DOCUMENTED PARITY BAND (decision on CodeRabbit #396 thread, 2026-12-13):
  // at stepPct=0.14 the TS float threshold 0.14*50 = 7.000000000000001
  // exceeds the exact movement 7, so TS misses the exact-step trigger
  // while the exact-integer kernel fires. This is the accepted residual
  // divergence: the kernel encodes exact math (the spec), TS float
  // rounding is not encoded as spec, and no production change is made for
  // a band with no demonstrated trading impact (default stepPct=0.05 and
  // the cross-multiplied boundaries above all agree). Pinned here so the
  // divergence is explicit and bounded, not silent.
  it("pins the documented float parity band at stepPct=0.14 (TS misses, kernel fires)", () => {
    const dipTs = shouldScaleInRunner({
      anchorPrice: 50,
      currentPrice: 43,
      stepPct: 0.14,
      steps: 0,
      maxSteps: 3,
    }).scale;
    const winnerTs = shouldScaleInWinner({
      anchorPrice: 50,
      currentPrice: 57,
      stepPct: 0.14,
      steps: 0,
      maxSteps: 3,
      equityPositive: true,
    }).scale;
    expect(dipTs).toBe(false);
    expect(winnerTs).toBe(false);
    const dipPair = axxPricePair(50, 43);
    const dipLean = runLeanBool(
      `K.dip_scale_fires(${axxBool(dipPair.anchor.known)}, ${axxBool(dipPair.current.known)}, 0n, 3n, ${dipPair.anchor.nat}n, ${dipPair.current.nat}n, ${Math.round(0.14 * AXX_PRICE_SCALE)}n, ${AXX_PRICE_SCALE}n)`,
    );
    expect(dipLean).toBe(true);
    const winnerPair = axxPricePair(50, 57);
    const winnerLean = runLeanBool(
      `K.winner_scale_fires(${axxBool(true)}, ${axxBool(winnerPair.anchor.known)}, ${axxBool(winnerPair.current.known)}, 0n, 3n, ${winnerPair.anchor.nat}n, ${winnerPair.current.nat}n, ${Math.round(0.14 * AXX_PRICE_SCALE)}n, ${AXX_PRICE_SCALE}n)`,
    );
    expect(winnerLean).toBe(true);
  });

  it("runner provenance kernel matches the frozen truth table (issue #599)", () => {
    const provenance = (
      modeEnabled: boolean,
      isLaunch: boolean,
      inLaunchScan: boolean,
      runner: boolean,
    ): boolean => modeEnabled && isLaunch && (inLaunchScan || runner);
    for (const modeEnabled of [false, true]) {
      for (const isLaunch of [false, true]) {
        for (const inLaunchScan of [false, true]) {
          for (const runner of [false, true]) {
            const expected = provenance(modeEnabled, isLaunch, inLaunchScan, runner);
            const lean = runLeanBool(
              `K.runner_provenance(${axxBool(modeEnabled)}, ${axxBool(isLaunch)}, ${axxBool(inLaunchScan || runner)})`,
            );
            expect(lean).toBe(expected);
          }
        }
      }
    }
    // A normal-lane (non-launch) decision never stamps runner identity,
    // whatever the managed-lane membership — the #599 leak shape.
    expect(provenance(true, false, true, true)).toBe(false);
    expect(provenance(true, true, false, false)).toBe(false);
  });

  it("scale-in band leg + leg split kernels match the TS helpers (issue #600)", () => {
    const legCode = { y: 0n, x: 1n, both: 2n } as const;
    const bandVectors = [
      { newLowerBinId: 4872, newUpperBinId: 4882, activeBinId: 5000 }, // dip band
      { newLowerBinId: 5010, newUpperBinId: 5020, activeBinId: 5000 }, // above band
      { newLowerBinId: 4999, newUpperBinId: 5001, activeBinId: 5000 }, // winner band
      { newLowerBinId: 4990, newUpperBinId: 5000, activeBinId: 5000 }, // upper edge touches active: depositOnlyY
      { newLowerBinId: 5000, newUpperBinId: 5010, activeBinId: 5000 }, // lower edge at active: straddling
      { newLowerBinId: -216, newUpperBinId: -206, activeBinId: -200 }, // negative bins
    ];
    for (const v of bandVectors) {
      const expected = scaleInBandLeg(v);
      const lean = runLeanNat(
        `K.scale_in_band_side_c(${v.newLowerBinId}n, ${v.newUpperBinId}n, ${v.activeBinId}n)`,
      );
      expect(lean).toBe(legCode[expected]);
    }
    // Cent parity: even cent tops are exact; the odd-cent top pins the
    // documented floor quantization (kernel x = floor, y = remainder).
    for (const topC of [0n, 100n, 10_000n, 10_001n, 999_999n]) {
      for (const leg of ["y", "x", "both"] as const) {
        const ts = scaleInTopUpLegUsd(leg, Number(topC) / 100);
        const leanX = runLeanNat(`K.scale_in_topup_x_c(${legCode[leg]}n, ${topC}n)`);
        const leanY = runLeanNat(`K.scale_in_topup_y_c(${legCode[leg]}n, ${topC}n)`);
        expect(leanX).toBe(BigInt(Math.floor(ts.xUsd * 100)));
        expect(leanY).toBe(topC - leanX);
        expect(leanX + leanY).toBe(topC);
      }
    }
  });

  interface AxxConsecVector {
    readonly realized: readonly (number | null)[];
    readonly maxConsecLosses: number;
    readonly expectedStreak: number;
    readonly expectedTrip: boolean;
    /** Optional cost basis per observation for the percentage materiality floor. */
    readonly depositedUsd?: number;
    readonly minLossUsd?: number;
    readonly minLossPct?: number;
    /**
     * Hand-derived host projection used by the Lean kernel: 0 = unknown /
     * immaterial scratch (ignored, neither counts nor breaks), 1 = material
     * priced loss, 2 = priced non-loss (resets).
     */
    readonly codes?: readonly number[];
  }

  // Newest-first realized values; expectedStreak is the hand-derived
  // priced-loss prefix length (unknowns skipped, first priced >= 0 ends it).
  const axxConsecVectors: AxxConsecVector[] = [
    { realized: [-2, -2, -2], maxConsecLosses: 3, expectedStreak: 3, expectedTrip: true },
    { realized: [-2, -2], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [-2, null, -2, -2], maxConsecLosses: 3, expectedStreak: 3, expectedTrip: true },
    { realized: [-2, null, -2], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [-2, 1, -2, -2], maxConsecLosses: 3, expectedStreak: 1, expectedTrip: false },
    { realized: [-2, 0, -2, -2], maxConsecLosses: 3, expectedStreak: 1, expectedTrip: false },
    { realized: [1, -2, -2, -2], maxConsecLosses: 3, expectedStreak: 0, expectedTrip: false },
    { realized: [-2, -2, -2, -2], maxConsecLosses: 3, expectedStreak: 4, expectedTrip: true },
    { realized: [-2, -2, -2], maxConsecLosses: 0, expectedStreak: 3, expectedTrip: false },
    { realized: [-2, -2, -2], maxConsecLosses: -2, expectedStreak: 3, expectedTrip: false },
    {
      realized: [-2, Number.NaN, -2, -2],
      maxConsecLosses: 3,
      expectedStreak: 3,
      expectedTrip: true,
    },
    { realized: [null, null, -2, -2], maxConsecLosses: 2, expectedStreak: 2, expectedTrip: true },
    { realized: [-2, -2, null], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [], maxConsecLosses: 1, expectedStreak: 0, expectedTrip: false },
    { realized: [-2, -2], maxConsecLosses: 2.9, expectedStreak: 2, expectedTrip: true },
    // Materiality floor vectors: immaterial negative closes project to code 0
    // (skipped — neither count nor break), matching the Lean `consec_streak`
    // code-0 semantics.
    {
      realized: [-0.04, -0.04, -0.04],
      depositedUsd: 40,
      maxConsecLosses: 2,
      expectedStreak: 0,
      expectedTrip: false,
      codes: [0, 0, 0],
    },
    {
      realized: [-0.25, -0.25],
      depositedUsd: 20,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 1],
    },
    {
      realized: [-0.6, -0.04, -0.6],
      depositedUsd: 1000,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 0, 1],
    },
    {
      realized: [-0.1, -0.09],
      depositedUsd: 10,
      maxConsecLosses: 1,
      expectedStreak: 1,
      expectedTrip: true,
      codes: [1, 0],
    },
    {
      realized: [-0.01, -0.01],
      minLossUsd: 0,
      minLossPct: 0,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 1],
    },
    {
      realized: [-0.01, -0.01],
      minLossUsd: 0,
      minLossPct: 0.01,
      maxConsecLosses: 1,
      expectedStreak: 0,
      expectedTrip: false,
      codes: [0, 0],
    },
    {
      realized: [-0.5, -0.49],
      depositedUsd: 1000,
      maxConsecLosses: 1,
      expectedStreak: 1,
      expectedTrip: true,
      codes: [1, 0],
    },
  ];

  it("consecutive-loss kernel matches findConsecutiveLossTrips incl. NULL + materiality handling", () => {
    for (const v of axxConsecVectors) {
      const observations = v.realized.map((realizedPnlUsd, i) => ({
        positionId: `axx-${i}`,
        poolAddress: AXX_POOL,
        realizedPnlUsd,
        depositedUsd: v.depositedUsd,
      }));
      const trips = findConsecutiveLossTrips(observations, {
        maxConsecLosses: v.maxConsecLosses,
        minLossUsd: v.minLossUsd,
        minLossPct: v.minLossPct,
      });
      expect(trips.length > 0).toBe(v.expectedTrip);
      if (trips[0] !== undefined) {
        expect(trips[0].streakLength).toBe(v.expectedStreak);
      }
      // Host projection: 0 unknown/immaterial scratch (null/non-finite or
      // below the materiality floor), 1 material priced loss, 2 priced
      // non-loss; max is floored by TS and <= 0 disables (Nat 0).
      const codes =
        v.codes ?? v.realized.map((r) => (r === null || !Number.isFinite(r) ? 0 : r < 0 ? 1 : 2));
      expect(codes).toHaveLength(v.realized.length);
      const maxNat = v.maxConsecLosses > 0 ? Math.floor(v.maxConsecLosses) : 0;
      const codeArgs = codes.map((c) => `, ${c}n`).join("");
      expect(Number(runLeanNat(`K.consec_streak(${codes.map((c) => `${c}n`).join(", ")})`))).toBe(
        v.expectedStreak,
      );
      expect(runLeanBool(`K.consec_trip(${maxNat}n${codeArgs})`)).toBe(v.expectedTrip);
    }
  });
});

// ── HawkFi borrowings kernels (crystallization debit, launch TP, direction, reshape) ──
// Real sources of truth: blood-rebalance-force-kernels / rebalanceDirectionOk /
// redistributionDue (engine/rebalance-policy.ts) and
// launchEquityTakeProfitTriggered (engine/cycle/launch-helpers.ts).
// Host projections (Kernels.lean header): money in whole cents; factor in bps;
// negative crystallized clamps to 0 (TS Math.max(0, crystallized)); the kernel's
// saturating subtraction floors negative adjusted benefit at 0, matching the
// `<= minBenefit` comparison only when minBenefit >= 0 (vectors stay there).
// rebalanceDirectionOk maps "both" -> 0, "up" -> 1, "down" -> 2 and passes a
// signed delta. reshapeDue mirrors the inner predicate of redistributionDue
// after the host computes driftBins = |active - anchor| and in-range; the null
// anchor guard is host-side and asserted directly on the TS function.
describeIf("lean parity hawkfi rebalance/launch-TP kernels", () => {
  const hawkBool = (b: boolean): string => (b ? "True{}" : "False{}");

  it("crystallization debit kernel matches the Blood adjusted-benefit kernel", async () => {
    const vectors = [
      { net: 15, crystallized: 20, factor: 0.5 },
      { net: 15, crystallized: 20, factor: 1 },
      { net: 15, crystallized: 20, factor: 0 },
      { net: 15, crystallized: -50, factor: 1 },
      { net: 12.34, crystallized: 7.5, factor: 1 },
      { net: 10.01, crystallized: 10, factor: 1 },
      { net: 0, crystallized: 5, factor: 1 },
      { net: 100, crystallized: 33.33, factor: 2 },
    ] as const;
    for (const v of vectors) {
      const args = [
        toNat(v.net),
        `${Math.round(v.factor * 10_000)}n`,
        toNat(Math.max(0, v.crystallized)),
      ].join(", ");
      const cents = await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: v.net,
        crystallizedUsd: v.crystallized,
        crystallizationFactor: v.factor,
      });
      expect(cents, JSON.stringify(v)).toBe(
        Number(runLeanNat(`K.adjustedRebalanceBenefitCents(${args})`)),
      );
    }
  });

  it("rebalance benefit gate kernel matches adjusted > minBenefit (program.ts:14547)", async () => {
    // The gate is inline in buildPhase2RebalanceDecision: a non-force
    // rebalance holds when adjustedNetBenefitUsd <= minRebalanceNetBenefitUsd,
    // i.e. it is allowed iff adjusted > minBenefit. The kernel saturates
    // negative adjusted values to 0; vectors keep minBenefit >= 0 so the
    // saturating subtraction preserves the verdict.
    const vectors = [
      { net: 15, crystallized: 20, factor: 1, minBenefit: 0 },
      { net: 10.01, crystallized: 10, factor: 1, minBenefit: 0 },
      { net: 15, crystallized: 20, factor: 0.5, minBenefit: 4.99 },
      { net: 15, crystallized: 20, factor: 0.5, minBenefit: 5 },
      { net: 5, crystallized: 3, factor: 1, minBenefit: 2 },
      { net: 5, crystallized: 3, factor: 1, minBenefit: 1.99 },
      { net: 25, crystallized: 10, factor: 0.5, minBenefit: 10 },
      { net: 25, crystallized: 10, factor: 0.5, minBenefit: 20.01 },
    ] as const;
    for (const v of vectors) {
      const adjustedCents = await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: v.net,
        crystallizedUsd: v.crystallized,
        crystallizationFactor: v.factor,
      });
      const verdict = await rebalanceVerdictKernel({
        adjustedNetBenefitUsd: (adjustedCents ?? 0) / 100,
        effectiveMinNetBenefitUsd: v.minBenefit,
        recoveryProb: 1,
        forceThreshold: 0,
      });
      const tsAllowed = verdict === "benefit";
      const args = [
        toNat(v.net),
        `${Math.round(v.factor * 10_000)}n`,
        toNat(Math.max(0, v.crystallized)),
        toNat(v.minBenefit),
      ].join(", ");
      expect(runLeanBool(`K.rebalanceBenefitOk(${args})`), JSON.stringify(v)).toBe(tsAllowed);
    }
  });

  it("recovery-force rebalance guard matches positive-carry requirement", async () => {
    // TS: force-rebalance requires recoveryProb <= forceThreshold AND
    // adjustedNetBenefitUsd > 0; non-positive carry is withheld.
    const vectors = [
      { net: -5, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 0, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 0.01, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 5, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 5, recoveryProb: 0.5, forceThreshold: 0.3, forceEligible: false },
      { net: 0, recoveryProb: 0.5, forceThreshold: 0.3, forceEligible: false },
      // Threshold <= 0 disables the force path: probability 0 is NOT eligible.
      { net: 5, recoveryProb: 0, forceThreshold: 0, forceEligible: false },
      { net: 5, recoveryProb: 0, forceThreshold: -1, forceEligible: false },
    ] as const;
    for (const v of vectors) {
      const tsForce =
        (await rebalanceVerdictKernel({
          adjustedNetBenefitUsd: v.net,
          effectiveMinNetBenefitUsd: 10,
          recoveryProb: v.recoveryProb,
          forceThreshold: v.forceThreshold,
        })) === "force";
      const netCents = BigInt(Math.max(0, Math.round(v.net * 100)));
      const lean = runLeanBool(`K.rebalanceForceOk(${netCents}n, ${hawkBool(v.forceEligible)})`);
      expect(lean, JSON.stringify(v)).toBe(tsForce);
    }
  });

  it("launch equity TP kernel matches launchEquityTakeProfitTriggered (USD denomination)", () => {
    // Kernel covers the USD path only (proceeds = mark + claimed fees +
    // rewards, basis = deposit). SOL denomination converts through prices
    // host-side and is intentionally not projected into this kernel.
    const vectors = [
      { deposit: 100, current: 125, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 124.99, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 130, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 100, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 150, fees: 0, rewards: 0, threshold: 0.5 },
      { deposit: 100, current: 149.99, fees: 0, rewards: 0, threshold: 0.5 },
      { deposit: 100, current: 90, fees: 25, rewards: 15, threshold: 0.25 },
      { deposit: 100, current: 80, fees: 15, rewards: 5, threshold: 0.25 },
      { deposit: 100, current: 110.01, fees: 0, rewards: 0, threshold: 0.1 },
      { deposit: 100, current: 109.99, fees: 0, rewards: 0, threshold: 0.1 },
      { deposit: 100, current: 200, fees: 0, rewards: 0, threshold: 0 },
      { deposit: 0, current: 50, fees: 0, rewards: 0, threshold: 0.5 },
    ] as const;
    for (const v of vectors) {
      const ts = launchEquityTakeProfitTriggered({
        currentValueUsd: v.current,
        cumulativeFeesClaimedUsd: v.fees,
        cumulativeRewardsClaimedUsd: v.rewards,
        depositedUsd: v.deposit,
        thresholdPct: v.threshold,
        denomination: "usd",
      });
      const proceeds = v.current + v.fees + v.rewards;
      const args = [toNat(proceeds), toNat(v.deposit), `${Math.round(v.threshold * 10_000)}n`].join(
        ", ",
      );
      expect(runLeanBool(`K.launchTpTriggered(${args})`)).toBe(ts);
    }
  });

  it("SOL daily drawdown kernel matches solDailyDrawdownBreached (milli-SOL quantization)", () => {
    // Vectors are exact at milli-SOL / bps precision so the quantized Lean
    // kernel and the float TS helper must agree bit-for-bit.
    const vectors = [
      { baselineSol: 10, currentSol: 9, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.001, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 8, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 10, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 11, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 5, thresholdPct: 10, enabled: false, known: true },
      { baselineSol: 10, currentSol: 5, thresholdPct: 10, enabled: true, known: false },
      { baselineSol: 10, currentSol: 5, thresholdPct: 0, enabled: true, known: true },
      { baselineSol: 0, currentSol: 0, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 2.5, currentSol: 2.25, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 2.5, currentSol: 2.251, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.5, thresholdPct: 5, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.501, thresholdPct: 5, enabled: true, known: true },
    ] as const;
    for (const v of vectors) {
      const ts = solDailyDrawdownBreached({
        enabled: v.enabled,
        drawdownPctSol: v.known ? drawdownPct(v.baselineSol, v.currentSol) : null,
        maxDrawdownPctSol: v.thresholdPct,
      });
      const args = [
        toMilli(v.baselineSol),
        toMilli(v.currentSol),
        `${Math.round(v.thresholdPct * 100)}n`,
        hawkBool(v.enabled),
        hawkBool(v.known),
      ].join(", ");
      expect(runLeanBool(`K.solDailyDrawdownBreached(${args})`)).toBe(ts);
    }
  });

  it("directional rebalance kernel matches the frozen policy-guard fixture", () => {
    const dirCodes: Readonly<Record<"both" | "up" | "down", number>> = {
      both: 0,
      up: 1,
      down: 2,
    };
    for (const v of POLICY_GUARD_FIXTURE.rebalance_direction) {
      const lean = runLeanBool(
        `K.rebalanceDirectionOk(${dirCodes[v.direction]}n, ${v.delta_bins}n)`,
      );
      expect(lean, v.name).toBe(v.expected_ok);
    }
  });

  it("reshape kernel matches redistributionDue on absolute anchor-relative drift", () => {
    const base = { lowerBinId: 120, upperBinId: 130, triggerBins: 3 };
    const vectors: ReadonlyArray<{
      readonly active: number;
      readonly anchor: number;
      readonly trigger?: number;
    }> = [
      { active: 127, anchor: 124 },
      { active: 121, anchor: 124 },
      { active: 126, anchor: 124 },
      { active: 120, anchor: 124 },
      { active: 130, anchor: 124 },
      { active: 131, anchor: 124 },
      { active: 119, anchor: 124 },
      { active: 124, anchor: 124, trigger: 0 },
      { active: 127, anchor: 124, trigger: 0 },
      { active: 125, anchor: 121, trigger: 4 },
      { active: 125, anchor: 121, trigger: 3 },
    ];
    for (const v of vectors) {
      const triggerBins = v.trigger ?? base.triggerBins;
      const ts = redistributionDue({
        activeBinId: v.active,
        anchorBinId: v.anchor,
        lowerBinId: base.lowerBinId,
        upperBinId: base.upperBinId,
        triggerBins,
      });
      const driftBins = Math.abs(v.active - v.anchor);
      const inRange = v.active >= base.lowerBinId && v.active <= base.upperBinId;
      const lean = runLeanBool(
        `K.reshapeDue(${driftBins}n, ${triggerBins}n, ${hawkBool(inRange)})`,
      );
      expect(lean).toBe(ts);
    }
    // Null anchor is a host-side guard (redistributionAnchorBinId null) that
    // the Nat kernel deliberately does not model; redistribution must stay
    // quiet without an anchor.
    expect(
      redistributionDue({
        activeBinId: 127,
        anchorBinId: null,
        lowerBinId: base.lowerBinId,
        upperBinId: base.upperBinId,
        triggerBins: base.triggerBins,
      }),
    ).toBe(false);
  });
});

// ── Raydium paper-only CLMM lane parity ──────────────────────────────────────
// Real TS sources of truth: evaluateRaydiumPaperExit
// (engine/raydium-paper-service.ts) and paperCloseCostsUsd
// (engine/fee-capture.ts). The lane gate has no exported predicate —
// program.ts refreshRaydiumPaperLane returns early unless
// `config.raydiumPaperEnabled === true` and `config.paperTrading === true`
// (10185-10189), mirrored below; the real gate is e2e-covered in
// bench/raydium-paper-e2e.test.ts. Host projections (Kernels.lean header):
// money in cents, fee APR in hundredths of a percent, age in hundredths of
// an hour, exit fractions in bps; finitePositive guards project to bools and
// a null / non-finite / negative fee APR or age projects to known=false
// (rejection preserved for the non-negative floors used here).
describeIf("lean parity raydium paper lane", () => {
  const rayBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const RAY_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
  const RAY_NOW = 2_000_000;
  const rayFloors: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
  };
  const rayExitConfig: Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 43_200_000,
  };

  function rayFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function rayFiniteNonNegativeCents(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
  }

  function rayParsed<T>(raw: T): RaydiumPoolObservation {
    const parsed = parseRaydiumPool(raw, RAY_OBSERVED_AT);
    if (parsed === null) throw new Error("raydium parity fixture must parse");
    return parsed;
  }

  function rayObs(overrides: Partial<RaydiumPoolObservation> = {}): RaydiumPoolObservation {
    const base = rayParsed(RBLX_SOL_CLMM_POOL);
    // Mirror the enriched provider output (raydium-paper-service.test.ts):
    // CLMM openTime is 0 so DexScreener supplies the age in production.
    return { ...base, poolAgeHours: base.poolAgeHours ?? 96, ...overrides };
  }

  function rayPosition(
    overrides: Partial<RaydiumPaperPositionRecord> = {},
  ): RaydiumPaperPositionRecord {
    return {
      positionId: "raydium-paper-parity",
      poolAddress: RBLX_SOL_CLMM_POOL.id,
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tokenAMint: RBLX_SOL_CLMM_POOL.mintA.address,
      tokenASymbol: "RBLX",
      tokenADecimals: 6,
      tokenBMint: RBLX_SOL_CLMM_POOL.mintB.address,
      tokenBSymbol: "WSOL",
      tokenBDecimals: 9,
      entryPriceNative: 100,
      entryQuotePriceUsd: null,
      lowerPrice: 85,
      upperPrice: 115,
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      entryFeeAprPct: 800,
      entryTvlUsd: 20_831.87,
      entryFeeRate: 0.0015,
      entryPoolAgeHours: 96,
      openedAt: 1_000_000,
      lastAccruedAt: 1_000_000,
      closedAt: null,
      closeReason: null,
      realizedPnlUsd: null,
      ...overrides,
    };
  }

  function rayUsable(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function rayCents(value: number): number {
    return Number.isFinite(value) ? Math.round(Math.max(0, value) * 100) : 0;
  }

  function rayFiniteNonNegativeUsd(value: number): number {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function rayReasonCode(reason: string | null): number {
    return reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
  }

  function rayConfigFor(
    maxHoldMs: number | undefined,
  ): Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> {
    return maxHoldMs === undefined ? rayExitConfig : { ...rayExitConfig, maxHoldMs };
  }

  function rayCandidateLean(
    observation: RaydiumPoolObservation,
    config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
  ): boolean {
    const feeApr = observation.feeAprPct;
    const feeAprKnown = rayUsable(feeApr);
    const age = observation.poolAgeHours;
    const ageKnown = rayUsable(age);
    const args = [
      rayBool(observation.venue === "raydium-clmm"),
      rayBool(rayFinitePositive(observation.priceNative)),
      rayBool(rayFinitePositive(observation.tickSpacing)),
      rayBool(rayFinitePositive(observation.feeRate)),
      rayBool(observation.volume24hUsd > 0),
      rayBool(feeAprKnown),
      rayBool(ageKnown),
      `${rayCents(observation.tvlUsd)}n`,
      `${feeAprKnown && feeApr !== null ? Math.round(feeApr * 100) : 0}n`,
      `${ageKnown && age !== null ? Math.round(age * 100) : 0}n`,
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.raydium_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading (program.ts refreshRaydiumPaperLane)", () => {
    const tsRuns = (enabled: boolean, paper: boolean): boolean =>
      enabled === true && paper === true;
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.raydium_paper_runs(${rayBool(enabled)}, ${rayBool(paper)})`)).toBe(
        tsRuns(enabled, paper),
      );
    }
  });

  it("live gate runs iff enabled AND NOT paper AND wallet AND port (venue-execution.ts)", () => {
    for (const enabled of [true, false]) {
      for (const paper of [true, false]) {
        for (const wallet of [true, false]) {
          for (const port of [true, false]) {
            const ts = evaluateVenueLiveGate("raydium-clmm", {
              enabled,
              paperTrading: paper,
              hasWallet: wallet,
              executionPortAvailable: port,
            }).allowed;
            expect(
              runLeanBool(
                `K.raydium_live_runs(${rayBool(enabled)}, ${rayBool(paper)}, ${rayBool(wallet)}, ${rayBool(port)})`,
              ),
            ).toBe(ts);
          }
        }
      }
    }
  });

  it("close sequencing projects the real adapter order (decrease landed before NFT close)", async () => {
    const prices = new Map<string, number>([
      [FAKE_MINT_A, 100],
      [FAKE_MINT_B, 1],
    ]);
    const makeDeps = (fake: ReturnType<typeof createFakeRaydiumClmmPort>) => ({
      port: fake.port,
      gate: {
        enabled: true,
        paperTrading: false,
        hasWallet: true,
        executionPortAvailable: true,
      },
      ownerAddress: FAKE_OWNER,
      priceUsd: async (mint: string) => prices.get(mint) ?? null,
      solPriceUsd: async () => 100,
      stablecoinMints: new Set([FAKE_MINT_B]),
    });
    const reference = {
      kind: "position-nft",
      venue: "raydium-clmm",
      poolAddress: FAKE_POOL_ID,
      positionPubKey: "FakePersonalPos11111111111111111111111111111",
      nftMint: "FakeNftMint11111111111111111111111111111111111",
      nftTokenAccount: "FakeNftTokenAcct1111111111111111111111111111",
    } as const;

    // Happy close: decrease lands, then NFT close — sequenced kernel holds.
    const happyFake = createFakeRaydiumClmmPort();
    happyFake.positions.push(seedRawPosition());
    const happy = await createRaydiumClmmLiveAdapter(makeDeps(happyFake)).closePosition({
      reference,
      depositedUsd: 150,
      priorFeesUsd: 0,
      entryOverheadUsd: 12,
    });
    expect(happy.txSignatures).toHaveLength(2);
    expect(runLeanBool(`K.raydium_close_after_decrease(${rayBool(true)}, ${rayBool(true)})`)).toBe(
      true,
    );

    // Close without a landed decrease is the rejected projection.
    expect(runLeanBool(`K.raydium_close_after_decrease(${rayBool(false)}, ${rayBool(true)})`)).toBe(
      false,
    );
    expect(
      runLeanBool(`K.raydium_close_after_decrease(${rayBool(false)}, ${rayBool(false)})`),
    ).toBe(true);
  });

  it("candidate admission matches the frozen clmm-paper fixture incl. every floor", () => {
    const vectors: ReadonlyArray<{
      readonly observation: RaydiumPoolObservation;
      readonly expected: boolean;
    }> = [
      { observation: rayObs(), expected: true },
      { observation: rayObs({ venue: "raydium-amm-v4" }), expected: false },
      { observation: rayObs({ venue: "raydium-cpmm" }), expected: false },
      { observation: rayObs({ tvlUsd: 10_000 }), expected: false },
      { observation: rayObs({ tvlUsd: 19_999.99 }), expected: false },
      { observation: rayObs({ tvlUsd: 20_000 }), expected: true },
      { observation: rayObs({ feeAprPct: 10 }), expected: false },
      { observation: rayObs({ feeAprPct: 49.99 }), expected: false },
      { observation: rayObs({ feeAprPct: 50 }), expected: true },
      { observation: rayObs({ feeAprPct: null }), expected: false },
      { observation: rayObs({ poolAgeHours: 1 }), expected: false },
      { observation: rayObs({ poolAgeHours: 23.99 }), expected: false },
      { observation: rayObs({ poolAgeHours: 24 }), expected: true },
      { observation: rayObs({ poolAgeHours: null }), expected: false },
      { observation: rayObs({ volume24hUsd: 0 }), expected: false },
      { observation: rayObs({ priceNative: null }), expected: false },
      { observation: rayObs({ priceNative: 0 }), expected: false },
      { observation: rayObs({ tickSpacing: null }), expected: false },
      { observation: rayObs({ tickSpacing: 0 }), expected: false },
      { observation: rayObs({ feeRate: null }), expected: false },
      { observation: rayObs({ feeRate: 0 }), expected: false },
      { observation: rayParsed(SOL_USDC_AMM_V4_POOL), expected: false },
      { observation: rayParsed(ANTHROPIC_SKYNET_CPMM_POOL), expected: false },
    ];
    for (const v of vectors) {
      expect(rayCandidateLean(v.observation, rayFloors), JSON.stringify(v.observation.venue)).toBe(
        v.expected,
      );
    }
  });

  it("exit precedence + thresholds + realized identity match evaluateRaydiumPaperExit", () => {
    const vectors: ReadonlyArray<{
      readonly position: RaydiumPaperPositionRecord;
      readonly maxHoldMs?: number;
      readonly expectedReason: string | null;
    }> = [
      // Idle hold: equity at deposit, young position.
      { position: rayPosition(), expectedReason: null },
      // Stop-loss, and its exact inclusive boundary (85 = 100 × (1 − 0.15)).
      { position: rayPosition({ currentValueUsd: 80 }), expectedReason: "stop-loss" },
      { position: rayPosition({ currentValueUsd: 85 }), expectedReason: "stop-loss" },
      // Fees count toward equity: 80 + 10 = 90 clears the 85 stop line.
      {
        position: rayPosition({ currentValueUsd: 80, cumulativeFeesUsd: 10 }),
        expectedReason: null,
      },
      // Negative marks clamp to 0 in TS (finiteNonNegative) — still a stop-loss.
      { position: rayPosition({ currentValueUsd: -50 }), expectedReason: "stop-loss" },
      // Take-profit on value + fees (112 + 2 = 114 ≥ 110) and its exact
      // inclusive boundary (110 = 100 × (1 + 0.10)).
      {
        position: rayPosition({ currentValueUsd: 112, cumulativeFeesUsd: 2 }),
        expectedReason: "take-profit",
      },
      { position: rayPosition({ currentValueUsd: 110 }), expectedReason: "take-profit" },
      // Precedence: stop-loss and take-profit both win over an elapsed timebox.
      {
        position: rayPosition({ currentValueUsd: 80 }),
        maxHoldMs: 500_000,
        expectedReason: "stop-loss",
      },
      {
        position: rayPosition({ currentValueUsd: 112 }),
        maxHoldMs: 500_000,
        expectedReason: "take-profit",
      },
      // Timebox alone: flat round trip (a realized loss once close costs
      // debit) and flat-plus-fees (fees cover the close costs).
      { position: rayPosition(), maxHoldMs: 500_000, expectedReason: "timebox" },
      {
        position: rayPosition({ cumulativeFeesUsd: 5 }),
        maxHoldMs: 500_000,
        expectedReason: "timebox",
      },
      // Closed and zero-deposit positions never exit.
      {
        position: rayPosition({ closedAt: RAY_NOW, currentValueUsd: 10 }),
        expectedReason: null,
      },
      { position: rayPosition({ depositedUsd: 0, currentValueUsd: 0 }), expectedReason: null },
    ];
    for (const v of vectors) {
      const config = rayConfigFor(v.maxHoldMs);
      const ts = evaluateRaydiumPaperExit(v.position, RAY_NOW, config);
      expect(ts?.reason ?? null).toBe(v.expectedReason);

      const valueC = rayFiniteNonNegativeCents(v.position.currentValueUsd);
      const feesC = rayFiniteNonNegativeCents(v.position.cumulativeFeesUsd);
      const depositC = rayFiniteNonNegativeCents(v.position.depositedUsd);
      const equityC = valueC + feesC;
      const ageMs = Math.max(RAY_NOW - v.position.openedAt, 0);
      const exitArgs = [
        rayBool(v.position.closedAt !== null),
        `${equityC}n`,
        `${depositC}n`,
        `${Math.round(config.stopLossPct * 10_000)}n`,
        `${Math.round(config.takeProfitPct * 10_000)}n`,
        `${ageMs}n`,
        `${config.maxHoldMs}n`,
      ].join(", ");
      expect(Number(runLeanNat(`K.raydium_exit_c(${exitArgs})`))).toBe(
        rayReasonCode(ts?.reason ?? null),
      );

      // Precedence decomposition: float hit projections mirror the TS
      // comparisons. Skipped for never-eligible deposits, which the
      // precedence kernel does not model (raydium_exit_c above covers them).
      if (rayFinitePositive(v.position.depositedUsd)) {
        const equityUsd =
          rayFiniteNonNegativeUsd(v.position.currentValueUsd) +
          rayFiniteNonNegativeUsd(v.position.cumulativeFeesUsd);
        const toleranceUsd =
          Number.EPSILON * 8 * Math.max(1, Math.abs(v.position.depositedUsd), Math.abs(equityUsd));
        const slHit =
          equityUsd <= v.position.depositedUsd * (1 - config.stopLossPct) + toleranceUsd;
        const tpHit =
          equityUsd >= v.position.depositedUsd * (1 + config.takeProfitPct) - toleranceUsd;
        const timeHit = ageMs >= config.maxHoldMs;
        expect(
          Number(
            runLeanNat(
              `K.raydium_exit_reason(${rayBool(v.position.closedAt !== null)}, ${rayBool(slHit)}, ${rayBool(tpHit)}, ${rayBool(timeHit)})`,
            ),
          ),
        ).toBe(rayReasonCode(ts?.reason ?? null));
      }

      // Realized identity in cents: value + fees − deposited − close costs,
      // with close costs taken from the real exit decision (which debits
      // paperCloseCostsUsd under the lane's CLOSE_COST_MODEL).
      if (ts !== null) {
        const closeC = Math.round(ts.closeCostsUsd * 100);
        const realizedArgs = `${valueC}n, ${feesC}n, ${closeC}n, ${depositC}n`;
        const expectedGainC = BigInt(Math.max(0, Math.round(ts.realizedPnlUsd * 100)));
        const expectedLossC = BigInt(Math.max(0, -Math.round(ts.realizedPnlUsd * 100)));
        expect(runLeanNat(`K.raydium_realized_gain_c(${realizedArgs})`)).toBe(expectedGainC);
        expect(runLeanNat(`K.raydium_realized_loss_c(${realizedArgs})`)).toBe(expectedLossC);
      }
    }
  });

  // Precision-aware inclusive comparison in TS matches the exact
  // cross-multiplied kernel at the take-profit boundary (and the stop-loss
  // boundary above).
  it("matches the exact inclusive take-profit boundary", () => {
    expect(
      evaluateRaydiumPaperExit(rayPosition({ currentValueUsd: 110 }), RAY_NOW, rayExitConfig)
        ?.reason,
    ).toBe("take-profit");
    expect(
      runLeanNat("K.raydium_exit_c(False{}, 11000n, 10000n, 1500n, 1000n, 1000000n, 43200000n)"),
    ).toBe(2n);
  });

  it("close-cost composition matches paperCloseCostsUsd on exact-cent vectors", () => {
    // Rate constants replicate the lane's private CLOSE_COST_MODEL
    // (raydium-paper-service.ts) as in bench/raydium-paper-service.test.ts.
    // Vectors sit on exact divisions so the kernel's per-term floor equals
    // the TS float sum rounded to cents (documented quantization band).
    const vectors = [
      {
        sizeUsd: 100,
        feesUsd: 0,
        ageDays: 0,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 100,
        feesUsd: 4,
        ageDays: 2,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 100,
        feesUsd: 5,
        ageDays: 1,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 0,
        feesUsd: 5,
        ageDays: 1,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      { sizeUsd: 100, feesUsd: 0, ageDays: 0, swap: 0, harvest: 0, conversion: 0, tx: 0.01 },
    ] as const;
    for (const v of vectors) {
      const ts = paperCloseCostsUsd({
        positionSizeUsd: v.sizeUsd,
        ageDays: v.ageDays,
        cumulativeGrossFeesUsd: v.feesUsd,
        swapCostPct: v.swap,
        harvestCostUsd: v.harvest,
        conversionCostPct: v.conversion,
        txCostUsd: v.tx,
      });
      const args = [
        toNat(v.sizeUsd),
        toNat(v.feesUsd),
        `${Math.round(v.ageDays * 100)}n`,
        `${Math.round(v.harvest * 100)}n`,
        `${Math.round(v.swap * 10_000)}n`,
        `${Math.round(v.conversion * 10_000)}n`,
        `${Math.round(v.tx * 100_000)}n`,
      ].join(", ");
      expect(runLeanNat(`K.raydium_close_costs_c(${args})`)).toBe(BigInt(Math.round(ts * 100)));
    }
  });
});

// ── Orca paper-only Whirlpool lane parity ────────────────────────────────────
// Real TS sources of truth: evaluateOrcaPaperExit
// (engine/orca-paper-service.ts) against the orca_* kernels (gate, admission
// incl. known-decimals/active-liquidity/safety projections, exit precedence,
// close costs, realized gain/loss). The bookkeeping kernels deliberately
// mirror the Raydium lane; gate e2e coverage lives in
// bench/orca-paper-e2e.test.ts. Projections match the Raydium section.
describeIf("lean parity orca paper lane", () => {
  function hasPositiveActiveLiquidity(activeLiquidity: string | null): boolean {
    if (activeLiquidity === null || !/^\d+$/.test(activeLiquidity)) return false;
    try {
      return BigInt(activeLiquidity) > 0n;
    } catch {
      return false;
    }
  }

  const orBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const ORCA_NOW = 2_000_000;
  const orcaFloors: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
  };
  const orcaExitConfig: Pick<OrcaPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 43_200_000,
  };

  function orObs(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
    return {
      protocol: "orca",
      venue: "orca-whirlpool",
      poolAddress: "OrcaParityPool111111111111111111111111111111",
      pairName: "SOL/USDC",
      tokenX: { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9 },
      tokenY: {
        mint: USDC_MINT,
        symbol: "USDC",
        decimals: 6,
      },
      tvlUsd: 500_000,
      volume24hUsd: 100_000,
      fees24hUsd: 500,
      feeAprPct: 800,
      feeRatePpm: 400,
      tickSpacing: 4,
      currentTick: 0,
      sqrtPriceX64: "18446744073709551616",
      activeLiquidity: "253850031014081",
      adaptiveFee: false,
      hasWarning: false,
      warnings: [],
      priceNative: 100,
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 100,
      poolCreatedAtMs: null,
      poolAgeHours: 96,
      observedAt: ORCA_NOW,
      statsSource: "orca-api-v2",
      ...overrides,
    };
  }

  function orPosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
    return {
      positionId: "orca-paper-parity",
      poolAddress: "OrcaParityPool111111111111111111111111111111",
      venue: "orca-whirlpool",
      pairName: "SOL/USDC",
      tokenXMint: "So11111111111111111111111111111111111111112",
      tokenXSymbol: "SOL",
      tokenXDecimals: 9,
      tokenYMint: USDC_MINT,
      tokenYSymbol: "USDC",
      tokenYDecimals: 6,
      entryPriceNative: 100,
      entryQuotePriceUsd: null,
      entryTick: 0,
      lowerTick: null,
      upperTick: null,
      tickSpacing: 4,
      lowerPrice: 85,
      upperPrice: 115,
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      entryFeeAprPct: 800,
      entryTvlUsd: 500_000,
      entryFeeRatePpm: 400,
      entryPoolAgeHours: 96,
      openedAt: 1_000_000,
      lastAccruedAt: 1_000_000,
      closedAt: null,
      closeReason: null,
      realizedPnlUsd: null,
      ...overrides,
    };
  }

  function orFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function orUsable(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function orIsSafe(observation: OrcaPoolObservation): boolean {
    return (
      observation.hasWarning !== true && !observation.warnings.some((w) => w.includes("blocked"))
    );
  }

  function orTvlCents(observation: OrcaPoolObservation): number {
    return observation.tvlUsd !== null && Number.isFinite(observation.tvlUsd)
      ? Math.round(Math.max(0, observation.tvlUsd) * 100)
      : 0;
  }

  function orFeeRateUsable(observation: OrcaPoolObservation): boolean {
    return (
      observation.feeRatePpm !== null &&
      Number.isFinite(observation.feeRatePpm) &&
      observation.feeRatePpm >= 0
    );
  }

  function orCandidateLean(
    observation: OrcaPoolObservation,
    config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
  ): boolean {
    const feeApr = observation.feeAprPct;
    const feeAprKnown = orUsable(feeApr);
    const age = observation.poolAgeHours;
    const ageKnown = orUsable(age);
    const args = [
      orBool(observation.venue === "orca-whirlpool"),
      orBool(orFinitePositive(observation.priceNative)),
      orBool(orFinitePositive(observation.tickSpacing)),
      orBool(observation.currentTick !== null && Number.isSafeInteger(observation.currentTick)),
      orBool(orFeeRateUsable(observation)),
      orBool(observation.tokenX.decimals !== null && observation.tokenY.decimals !== null),
      orBool(hasPositiveActiveLiquidity(observation.activeLiquidity)),
      orBool(orIsSafe(observation)),
      orBool(observation.volume24hUsd !== null && observation.volume24hUsd > 0),
      orBool(feeAprKnown),
      orBool(ageKnown),
      `${orTvlCents(observation)}n`,
      `${feeAprKnown && feeApr !== null ? Math.round(feeApr * 100) : 0}n`,
      `${ageKnown && age !== null ? Math.round(age * 100) : 0}n`,
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.orca_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading", () => {
    const tsRuns = (enabled: boolean, paper: boolean): boolean =>
      enabled === true && paper === true;
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.orca_paper_runs(${orBool(enabled)}, ${orBool(paper)})`)).toBe(
        tsRuns(enabled, paper),
      );
    }
  });

  it("candidate admission matches the frozen clmm-paper fixture incl. Whirlpool guards", () => {
    const vectors: ReadonlyArray<{
      readonly observation: OrcaPoolObservation;
      readonly expected: boolean;
    }> = [
      { observation: orObs(), expected: true },
      { observation: orObs({ currentTick: 1.5 }), expected: false },
      { observation: orObs({ tvlUsd: 19_999.99 }), expected: false },
      { observation: orObs({ tvlUsd: 20_000 }), expected: true },
      { observation: orObs({ feeAprPct: 49.99 }), expected: false },
      { observation: orObs({ feeAprPct: null }), expected: false },
      { observation: orObs({ poolAgeHours: 23.99 }), expected: false },
      { observation: orObs({ poolAgeHours: null }), expected: false },
      { observation: orObs({ volume24hUsd: 0 }), expected: false },
      { observation: orObs({ priceNative: null }), expected: false },
      { observation: orObs({ tickSpacing: null }), expected: false },
      { observation: orObs({ currentTick: null }), expected: false },
      { observation: orObs({ feeRatePpm: null }), expected: false },
      {
        observation: orObs({ tokenX: { mint: "X", symbol: "SOL", decimals: null } }),
        expected: false,
      },
      { observation: orObs({ activeLiquidity: "0" }), expected: false },
      { observation: orObs({ hasWarning: true }), expected: false },
      {
        observation: orObs({ warnings: ["orca-api-v2 reports blocked=true"] }),
        expected: false,
      },
    ];
    for (const v of vectors) {
      expect(orCandidateLean(v.observation, orcaFloors)).toBe(v.expected);
    }
  });

  it("exit precedence + realized identity match evaluateOrcaPaperExit", () => {
    const reasonCode = (reason: string | null): number =>
      reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
    const cents = (value: number): number =>
      Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
    const vectors: ReadonlyArray<{
      readonly position: OrcaPaperPositionRecord;
      readonly maxHoldMs?: number;
      readonly expectedReason: string | null;
    }> = [
      { position: orPosition(), expectedReason: null },
      { position: orPosition({ currentValueUsd: 80 }), expectedReason: "stop-loss" },
      { position: orPosition({ currentValueUsd: 85 }), expectedReason: "stop-loss" },
      {
        position: orPosition({ currentValueUsd: 80, cumulativeFeesUsd: 10 }),
        expectedReason: null,
      },
      {
        position: orPosition({ currentValueUsd: 110 }),
        expectedReason: "take-profit",
      },
      {
        position: orPosition({ currentValueUsd: 80 }),
        maxHoldMs: 500_000,
        expectedReason: "stop-loss",
      },
      { position: orPosition(), maxHoldMs: 500_000, expectedReason: "timebox" },
      {
        position: orPosition({ closedAt: ORCA_NOW, currentValueUsd: 10 }),
        expectedReason: null,
      },
      { position: orPosition({ depositedUsd: 0, currentValueUsd: 0 }), expectedReason: null },
    ];
    for (const v of vectors) {
      const config =
        v.maxHoldMs === undefined ? orcaExitConfig : { ...orcaExitConfig, maxHoldMs: v.maxHoldMs };
      const ts = evaluateOrcaPaperExit(v.position, ORCA_NOW, config);
      expect(ts?.reason ?? null).toBe(v.expectedReason);
      const valueC = cents(v.position.currentValueUsd);
      const feesC = cents(v.position.cumulativeFeesUsd);
      const depositC = cents(v.position.depositedUsd);
      const ageMs = Math.max(ORCA_NOW - v.position.openedAt, 0);
      const exitArgs = [
        orBool(v.position.closedAt !== null),
        `${valueC + feesC}n`,
        `${depositC}n`,
        `${Math.round(config.stopLossPct * 10_000)}n`,
        `${Math.round(config.takeProfitPct * 10_000)}n`,
        `${ageMs}n`,
        `${config.maxHoldMs}n`,
      ].join(", ");
      expect(Number(runLeanNat(`K.orca_exit_c(${exitArgs})`))).toBe(reasonCode(ts?.reason ?? null));
      if (ts !== null) {
        const closeC = Math.round(ts.closeCostsUsd * 100);
        const realizedArgs = `${valueC}n, ${feesC}n, ${closeC}n, ${depositC}n`;
        expect(runLeanNat(`K.orca_realized_gain_c(${realizedArgs})`)).toBe(
          BigInt(Math.max(0, Math.round(ts.realizedPnlUsd * 100))),
        );
        expect(runLeanNat(`K.orca_realized_loss_c(${realizedArgs})`)).toBe(
          BigInt(Math.max(0, -Math.round(ts.realizedPnlUsd * 100))),
        );
      }
    }
    // Exact-cent close-cost vector (same CLOSE_COST_MODEL as the lane).
    const tsCosts = paperCloseCostsUsd({
      positionSizeUsd: 100,
      ageDays: 2,
      cumulativeGrossFeesUsd: 4,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
    });
    expect(runLeanNat("K.orca_close_costs_c(10000n, 400n, 200n, 1n, 50n, 500n, 100n)")).toBe(
      BigInt(Math.round(tsCosts * 100)),
    );
  });
});
function solBidBoolLit(value: boolean): string {
  return value ? "True{}" : "False{}";
}

describeIf("lean parity sol-bid research lane", () => {
  const gateVectors = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const;
  const widthVectors = [
    [0, 70],
    [1, 70],
    [63, 70],
    [70, 70],
    [71, 70],
    [3, 2],
  ] as const;
  const fillVectors = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, true],
  ] as const;
  const closeCostVectors = [
    {
      sizeUsd: 100,
      xLegUsd: 50,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
    {
      sizeUsd: 100,
      xLegUsd: 0,
      feesUsd: 0,
      ageDays: 0,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
    {
      sizeUsd: 100,
      xLegUsd: 0,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.3,
      conversionCostPct: 0.05,
      txCostUsd: 0,
    },
    {
      sizeUsd: 0,
      xLegUsd: 50,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
  ] as const;

  it("paper-only gate matches TS", () => {
    for (const [enabled, paper] of gateVectors) {
      const args = `${solBidBoolLit(enabled)}, ${solBidBoolLit(paper)}`;
      expect(runLeanBool(`K.sol_bid_research_active(${args})`)).toBe(
        solBidResearchActive(enabled, paper),
      );
    }
  });

  it("width feasibility matches TS", () => {
    for (const [required, maxWidth] of widthVectors) {
      expect(runLeanBool(`K.sol_bid_width_ok(${required}n, ${maxWidth}n)`)).toBe(
        frozenSolBidWidthFeasible(required, maxWidth),
      );
    }
  });

  // Issue #618: when the research lane is active, a band that TS resolves as
  // infeasible (too wide for the cap, or invalid inputs) blocks admission
  // outright — no normal-range fallback. Outside the lane the band is never
  // consulted.
  it("entry admission blocks an infeasible research band (no fallback)", () => {
    const bandCases = [
      { binStep: 200, depthPct: 0.71, maxWidthBins: 201 }, // feasible
      { binStep: 100, depthPct: 0.71, maxWidthBins: 201 }, // feasible (paper cap)
      { binStep: 100, depthPct: 0.71, maxWidthBins: 11 }, // width-exceeded
      { binStep: 10, depthPct: 0.71, maxWidthBins: 201 }, // width-exceeded
      { binStep: 0, depthPct: 0.71, maxWidthBins: 201 }, // invalid-input
      { binStep: 100, depthPct: 0, maxWidthBins: 201 }, // invalid-input (zero depth)
      { binStep: 100, depthPct: 1, maxWidthBins: 201 }, // invalid-input
    ] as const;
    for (const [enabled, paper] of gateVectors) {
      const researchActive = solBidResearchActive(enabled, paper);
      for (const bandInput of bandCases) {
        const bandOk = resolveSolBidBand(bandInput).feasible;
        const args = `${solBidBoolLit(researchActive)}, ${solBidBoolLit(bandOk)}`;
        expect(runLeanBool(`K.sol_bid_entry_admitted(${args})`)).toBe(!researchActive || bandOk);
      }
    }
    // The discriminating vectors: active lane + infeasible band must block.
    expect(
      runLeanBool(`K.sol_bid_entry_admitted(${solBidBoolLit(true)}, ${solBidBoolLit(false)})`),
    ).toBe(false);
    expect(
      runLeanBool(`K.sol_bid_entry_admitted(${solBidBoolLit(true)}, ${solBidBoolLit(true)})`),
    ).toBe(true);
  });

  it("fill evidence matches TS", () => {
    for (const [inBand, fees, observed] of fillVectors) {
      const args = [solBidBoolLit(inBand), solBidBoolLit(fees), solBidBoolLit(observed)].join(", ");
      expect(runLeanBool(`K.sol_bid_fill_evidence(${args})`)).toBe(
        solBidObservationIsFilled({
          activeBinId: inBand ? 4_000 : 5_100,
          upperBinId: 4_999,
          cumulativeFeesClaimedUsd: fees ? 0.01 : 0,
          inRangeObservedSinceAnchor: observed,
        }),
      );
    }
  });

  it("single-exit-leg close-cost kernel matches solBidPaperCloseCostsUsd on exact-cent vectors", () => {
    for (const v of closeCostVectors) {
      const ts = solBidPaperCloseCostsUsd({
        positionSizeUsd: v.sizeUsd,
        ageDays: v.ageDays,
        cumulativeGrossFeesUsd: v.feesUsd,
        exitSwapCostPct: v.exitSwapCostPct,
        xLegValueUsd: v.xLegUsd,
        harvestCostUsd: v.harvestCostUsd,
        conversionCostPct: v.conversionCostPct,
        txCostUsd: v.txCostUsd,
      });
      const args = [
        toNat(v.sizeUsd),
        toNat(v.xLegUsd),
        toNat(v.feesUsd),
        `${Math.round(v.ageDays * 100)}n`,
        `${Math.round(v.harvestCostUsd * 100)}n`,
        `${Math.round(v.exitSwapCostPct * 10_000)}n`,
        `${Math.round(v.conversionCostPct * 10_000)}n`,
        `${Math.round(v.txCostUsd * 100_000)}n`,
      ].join(", ");
      expect(runLeanNat(`K.sol_bid_close_cost_c(${args})`)).toBe(BigInt(Math.round(ts * 100)));
    }
  });
});

describeIf("lean parity support-anchored asymmetric range lane", () => {
  const srBool = (value: boolean): string => (value ? "True{}" : "False{}");

  const gateVectors = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const;

  const widthVectors = [
    [2, 2, 5],
    [2, 2, 4],
    [1, 2, 5],
    [2, 1, 5],
    [20, 20, 41],
    [20, 20, 40],
    [67, 2, 70],
    [68, 2, 70],
  ] as const;

  const targetConfig = {
    defaultLowerPct: 0.5,
    extendedLowerPct: 0.7,
    athExtremeProximity: 0.95,
  };

  const widenVectors = [
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: null },
    { enabled: true, signalKnown: true, taPeak: true, supportLevel: null },
    { enabled: true, signalKnown: false, taPeak: true, supportLevel: null },
    { enabled: false, signalKnown: true, taPeak: true, supportLevel: null },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 65 },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 40 },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 20 },
    { enabled: true, signalKnown: false, taPeak: false, supportLevel: 40 },
    { enabled: false, signalKnown: true, taPeak: false, supportLevel: 20 },
  ] as const;

  it("paper-only gate matches TS supportRangeActive", () => {
    for (const [enabled, paper] of gateVectors) {
      const args = `${srBool(enabled)}, ${srBool(paper)}`;
      expect(runLeanBool(`K.support_range_active(${args})`)).toBe(
        supportRangeActive(enabled, paper),
      );
    }
  });

  it("inclusive width invariant matches TS supportRangeWidthOk", () => {
    for (const [lower, upper, maxWidth] of widthVectors) {
      expect(runLeanBool(`K.support_range_width_ok(${lower}n, ${upper}n, ${maxWidth}n)`)).toBe(
        supportRangeWidthOk(lower, upper, maxWidth),
      );
    }
  });

  it("extended-band widening matches TS target resolution (fail-closed on unknown TA)", () => {
    for (const v of widenVectors) {
      const taSignal: TaSignal | null = v.signalKnown
        ? {
            percentB: v.taPeak ? 1.05 : 0.5,
            supertrendDirection: v.taPeak ? "down" : "up",
            supportPrice: null,
            brokenSupport: false,
            atSupport: false,
            athProximity: null,
            extendedTop: v.taPeak,
          }
        : null;
      const support =
        v.supportLevel === null ? null : { level: v.supportLevel, source: "daily-fib" };
      const decision = resolveSupportRangeTarget({
        currentPrice: 100,
        support,
        taSignal,
        config: targetConfig,
      });
      const supportFarBelow = v.supportLevel !== null && v.supportLevel < 50;
      const expected = v.enabled && (decision?.widened ?? false);
      const args = [
        srBool(v.enabled),
        srBool(v.signalKnown),
        srBool(v.taPeak),
        srBool(supportFarBelow),
      ].join(", ");
      expect(runLeanBool(`K.support_range_widen(${args})`)).toBe(expected);
    }
  });

  it("support-range invalidation/timebox lifecycle gate matches TS", () => {
    const plan = resolveSupportRangePlan({
      activeBinId: 5_000,
      binStep: 200,
      currentPrice: 100,
      support: selectNearestCredibleSupport({
        currentPrice: 100,
        dailySignal: {
          percentB: 0.5,
          supertrendDirection: "up",
          supportPrice: 70,
          brokenSupport: false,
          atSupport: false,
          athProximity: null,
          extendedTop: false,
        },
      }),
      taSignal: null,
      config: { ...targetConfig, upperPct: 0.05, maxWidthBins: 70 },
    });
    expect(plan).not.toBeNull();
    const meta = buildSupportRangeEntryMeta(plan!, 100, 1_000);
    const scenarios = [
      { label: "healthy", currentPrice: 80, maxHoldMs: 0, nowMs: 2_000 },
      { label: "invalidated", currentPrice: 60, maxHoldMs: 0, nowMs: 2_000 },
      { label: "timeboxed", currentPrice: 80, maxHoldMs: 500, nowMs: 2_000 },
      { label: "both", currentPrice: 60, maxHoldMs: 500, nowMs: 2_000 },
    ] as const;
    for (const enabled of [true, false]) {
      for (const metaKnown of [true, false]) {
        for (const s of scenarios) {
          const invalidated = metaKnown && s.currentPrice < meta.supportLevel! * (1 - 0.08);
          const timeboxed = metaKnown && s.maxHoldMs > 0 && s.nowMs - 1_000 >= s.maxHoldMs;
          const verdict = evaluateSupportRangeLifecycleExit({
            enabled,
            meta: metaKnown ? meta : null,
            positionTimestampMs: 1_000,
            currentPrice: s.currentPrice,
            nowMs: s.nowMs,
            invalidationStopPct: 0.08,
            maxHoldMs: s.maxHoldMs,
          });
          const args = [
            srBool(enabled),
            srBool(metaKnown),
            srBool(invalidated),
            srBool(timeboxed),
          ].join(", ");
          expect(runLeanBool(`K.support_range_exit(${args})`)).toBe(verdict.exit);
        }
      }
    }
  });
});

// ── P0 formal-verification wiring + placement kernels ───────────────────────
describeIf("lean parity formal P0 wiring + placement kernels", () => {
  const lb = (b: boolean): string => (b ? "True{}" : "False{}");

  const mkMetrics = (
    provenance: PoolMetrics["provenance"],
    feeIlRatio: number,
    overrides: Partial<PoolMetrics> = {},
  ): PoolMetrics => ({
    pool: {
      address: "ParityPool",
      tokenX: "X",
      tokenY: "Y",
      tokenXSymbol: "X",
      tokenYSymbol: "Y",
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 0,
      activeBinId: 5000,
      binStep: 10,
      currentPrice: 150,
      timestamp: 0,
    },
    binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
    tvlVelocity: 0,
    feeIlRatio,
    volumeAuthenticity: 0.9,
    binUtilization: 0.6,
    provenance,
    binUtilizationKnown: true,
    farmAprPct: null,
    netDriftBins: 0,
    ...overrides,
  });

  it("dynamic min/max ticket kernels match dynamicMinEntrySizeUsd/dynamicMaxEntrySizeUsd", () => {
    const vectors = [
      { equityUsd: 0, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 60.39, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 1000, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 2000, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 60.39, minUsd: 25, minPct: 0, maxUsd: 25, maxPct: 0 },
      { equityUsd: 100, minUsd: 0, minPct: 0.25, maxUsd: 100, maxPct: 0.25 },
      { equityUsd: Number.POSITIVE_INFINITY, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
    ] as const;
    for (const v of vectors) {
      const tsMin = dynamicMinEntrySizeUsd({
        equityUsd: v.equityUsd,
        minEntrySizeUsd: v.minUsd,
        minEntrySizePct: v.minPct,
      });
      const tsMax = dynamicMaxEntrySizeUsd({
        equityUsd: v.equityUsd,
        maxEntrySizeUsd: v.maxUsd,
        maxEntrySizePct: v.maxPct,
      });
      const equityC = Number.isFinite(v.equityUsd) ? Math.round(v.equityUsd * 100) : 0;
      const minC = Math.round(v.minUsd * 100);
      const maxC = Math.round(v.maxUsd * 100);
      const minBps = Math.round(v.minPct * 10_000);
      const maxBps = Math.round(v.maxPct * 10_000);
      // Kernel floors Nat cents; TS returns float dollars. Compare the floored
      // cent projections (exact on every vector except the documented 60.39*0.4
      // floor band: 24.156 -> 2415 cents).
      expect(runLeanNat(`K.dynamic_min_ticket_cents(${minC}n, ${equityC}n, ${minBps}n)`)).toBe(
        BigInt(Math.floor(tsMin * 100 + 1e-9)),
      );
      expect(runLeanNat(`K.dynamic_max_ticket_cents(${maxC}n, ${equityC}n, ${maxBps}n)`)).toBe(
        BigInt(Math.floor(tsMax * 100 + 1e-9)),
      );
    }
  });

  it("percentage ceiling cap matches applyEntryPercentageCeiling (non-raising)", () => {
    const vectors = [
      { size: 60, equity: 100, pct: 0.25 },
      { size: 10, equity: 100, pct: 0.25 },
      { size: 100, equity: 0, pct: 0.25 },
      { size: 100, equity: 100, pct: 0 },
      { size: 40, equity: 1000, pct: 0.4 },
      { size: 500, equity: 1000, pct: 0.4 },
      { size: 500, equity: 2000, pct: 0.4 },
    ] as const;
    for (const v of vectors) {
      const capped = applyEntryPercentageCeiling(v.size, v.equity, v.pct);
      expect(capped).toBeLessThanOrEqual(v.size);
      expect(
        runLeanNat(
          `K.cap_entry_size_pct_c(${Math.round(v.size * 100)}n, ${Math.round(v.equity * 100)}n, ${Math.round(v.pct * 10_000)}n)`,
        ),
      ).toBe(BigInt(Math.floor(capped * 100 + 1e-9)));
    }
  });

  it("supervisedHold matches the frozen policy-guard fixture across modes/actions", () => {
    for (const v of POLICY_GUARD_FIXTURE.supervised_hold) {
      expect(
        runLeanBool(`K.supervisedHold("${v.mode}", ${lb(v.approved_applied)}, "${v.action}")`),
        v.name,
      ).toBe(v.expected_holds);
    }
  });

  it("entryRangeCompatible matches resolveEntryRangeSupport across modes", () => {
    const rangeVectors = [
      { active: -269, lower: -282, upper: -272 },
      { active: 5000, lower: 4980, upper: 5020 },
      { active: 4970, lower: 4980, upper: 5020 },
      { active: 5030, lower: 4980, upper: 5020 },
      { active: 5000, lower: 5000, upper: 5020 },
      { active: 5000, lower: 4980, upper: 5000 },
    ] as const;
    const modeVectors = [
      { mode: 1, forcedSide: "y" as const, depositX: 0n, depositY: 1n },
      { mode: 2, forcedSide: "x" as const, depositX: 1n, depositY: 0n },
      { mode: 0, forcedSide: undefined, depositX: 1n, depositY: 1n },
      { mode: 3, forcedSide: undefined, depositX: 0n, depositY: 1n },
      { mode: 4, forcedSide: undefined, depositX: 1n, depositY: 0n },
    ] as const;
    for (const m of modeVectors) {
      for (const r of rangeVectors) {
        const ts = resolveEntryRangeSupport({
          activeBinId: r.active,
          lowerBinId: r.lower,
          upperBinId: r.upper,
          depositXAtomic: m.depositX,
          depositYAtomic: m.depositY,
          forcedSide: m.forcedSide,
        }).ok;
        expect(
          runLeanBool(`K.entryRangeCompatible(${m.mode}n, ${r.active}n, ${r.lower}n, ${r.upper}n)`),
        ).toBe(ts);
      }
    }
  });

  it("halt_armed_since matches rollingRealizedPnlHaltedFromCloses incl. override baseline", () => {
    const vectors = [
      {
        closes: [{ realizedPnlUsd: -1.2, closedAt: 200 }],
        window: 3,
        threshold: -1.0,
        sinceMs: undefined,
      },
      {
        closes: [
          { realizedPnlUsd: -2.0, closedAt: 300 },
          { realizedPnlUsd: null, closedAt: 250 },
        ],
        window: 3,
        threshold: -1.0,
        sinceMs: undefined,
      },
      {
        closes: [
          { realizedPnlUsd: -5, closedAt: 300 },
          { realizedPnlUsd: -5, closedAt: 100 },
        ],
        window: 3,
        threshold: -1.0,
        sinceMs: 200,
      },
      {
        closes: [{ realizedPnlUsd: -5, closedAt: 100 }],
        window: 3,
        threshold: -1.0,
        sinceMs: 200,
      },
      { closes: [], window: 3, threshold: -1.0, sinceMs: undefined },
      {
        closes: [
          { realizedPnlUsd: -0.5, closedAt: 300 },
          { realizedPnlUsd: -0.5, closedAt: 200 },
        ],
        window: 1,
        threshold: -0.75,
        sinceMs: undefined,
      },
    ] as const;
    for (const v of vectors) {
      const options = v.sinceMs === undefined ? undefined : { sinceClosedAtMs: v.sinceMs };
      const closes = v.closes.map((c) => ({
        realizedPnlUsd: c.realizedPnlUsd,
        closedAt: c.closedAt,
      }));
      const ts = rollingRealizedPnlHaltedFromCloses(closes, v.window, v.threshold, options);
      const sum = trailingRealizedPnlSumUsd(closes, v.window, options);
      const hasPost = sum !== null;
      const neg = sum !== null && sum < 0;
      const mag = sum === null ? 0 : Math.round(Math.abs(sum) * 100);
      const thresholdMag = Math.round(Math.abs(v.threshold) * 100);
      expect(
        runLeanBool(`K.halt_armed_since(${lb(hasPost)}, ${lb(neg)}, ${mag}n, ${thresholdMag}n)`),
      ).toBe(ts);
    }
  });

  it("enter_gate / mark_exit_fires match measured-provenance AND gates", () => {
    const provenances = ["datapi", "geckoterminal", "heuristic", "unknown"] as const;
    for (const provenance of provenances) {
      const m = mkMetrics(provenance, 2.5, { volumeAuthenticity: 0.9 });
      const enterTs = hasMeasuredFees(m) && m.feeIlRatio > 1.2;
      expect(
        runLeanBool(`K.enter_gate(${lb(hasMeasuredFees(m))}, ${lb(m.feeIlRatio > 1.2)})`),
      ).toBe(enterTs);
      const volEnterTs = hasMeasuredVolume(m) && m.volumeAuthenticity > 0.8;
      expect(
        runLeanBool(`K.enter_gate(${lb(hasMeasuredVolume(m))}, ${lb(m.volumeAuthenticity > 0.8)})`),
      ).toBe(volEnterTs);
      const exitTs = hasMeasuredFees(m) && m.feeIlRatio < 0.5;
      expect(
        runLeanBool(`K.mark_exit_fires(${lb(hasMeasuredFees(m))}, ${lb(m.feeIlRatio < 0.5)})`),
      ).toBe(exitTs);
      const lowVol = mkMetrics(provenance, 2.5, { volumeAuthenticity: 0.4 });
      const volExitTs = hasMeasuredVolume(lowVol) && lowVol.volumeAuthenticity < 0.7;
      expect(
        runLeanBool(
          `K.mark_exit_fires(${lb(hasMeasuredVolume(lowVol))}, ${lb(lowVol.volumeAuthenticity < 0.7)})`,
        ),
      ).toBe(volExitTs);
    }
  });

  it("venue capability/fee/lock kernels match real venue modules", () => {
    for (const cap of VENUE_CAPABILITIES) {
      expect(
        runLeanBool(`K.venue_can_rebalance(${lb(cap.ranged)}, ${lb(cap.atomicRebalance)})`),
      ).toBe(rebalanceAllowedForVenue(cap.id));
      expect(runLeanBool(`K.venue_can_select_range(${lb(cap.ranged)})`)).toBe(
        venueById(cap.id).ranged,
      );
      const known = venueByProgramId(cap.programId) !== null;
      expect(runLeanBool(`K.venue_capability_known(${lb(known)}, ${lb(cap.ranged)})`)).toBe(
        known && cap.ranged,
      );
      const claimable = paperFeeAccrualIsClaimable(cap.id);
      const embedded = !claimable;
      for (const [embeddedFees, claimedFees] of [
        [300, 500],
        [0, 0],
        [1234, 0],
      ] as const) {
        const expected = claimable ? claimedFees + embeddedFees : claimedFees;
        expect(
          runLeanNat(`K.prior_fee_credit(${lb(embedded)}, ${embeddedFees}n, ${claimedFees}n)`),
        ).toBe(BigInt(expected));
      }
      const gainVectors = [
        {
          gross: 2288,
          overhead: 300,
          embeddedFees: 300,
          claimedFees: 0,
          rewards: 0,
          deposit: 1500,
        },
        {
          gross: 3000,
          overhead: 200,
          embeddedFees: 300,
          claimedFees: 500,
          rewards: 100,
          deposit: 2000,
        },
      ] as const;
      for (const g of gainVectors) {
        const priorCents = claimable ? g.claimedFees + g.embeddedFees : g.claimedFees;
        const ts = computeVenueRealizedUsd({
          withdrawnNetUsd: (g.gross - g.overhead) / 100,
          priorFeesUsd: priorCents / 100,
          priorRewardsUsd: g.rewards / 100,
          depositedUsd: g.deposit / 100,
          closeCostsUsd: 0,
        });
        expect(ts).not.toBeNull();
        expect(
          runLeanNat(
            `K.venue_realized_gain_c(${lb(embedded)}, ${g.gross}n, ${g.overhead}n, ${g.embeddedFees}n, ${g.claimedFees}n, ${g.rewards}n, ${g.deposit}n)`,
          ),
        ).toBe(BigInt(Math.max(0, Math.round((ts ?? 0) * 100))));
      }
    }
    const unknownKnown = venueByProgramId("UnknownProgramId111111111111111111111111") !== null;
    expect(runLeanBool(`K.venue_capability_known(${lb(unknownKnown)}, True{})`)).toBe(false);

    for (const blocked of [false, true]) {
      for (const remaining of [false, true]) {
        const ts = positionClosable(blocked, remaining);
        expect(runLeanBool(`K.position_closable(${lb(blocked)}, ${lb(remaining)})`)).toBe(ts);
        expect(runLeanBool(`K.booked_closed(${lb(blocked)}, ${lb(remaining)})`)).toBe(ts);
      }
    }
  });

  it("weightedEntryScore unknown-fee exclusion matches weightedEntryScore", () => {
    const weights = {
      feeIlRatio: 1,
      volumeAuthenticity: 1,
      binUtilization: 1,
      tvlUsd: 1,
      tvlVelocity: 1,
      updatedAt: 0,
    };
    const momentum = { referenceBins: 20, scoreWeight: 0.15 };
    for (const ratio of [0, 1.2, 2.5, 20, 25]) {
      const datapi = mkMetrics("datapi", ratio);
      const gecko = mkMetrics("geckoterminal", ratio);
      const tsFeeTermMilli = Math.round(
        (weightedEntryScore(datapi, weights, momentum) -
          weightedEntryScore(gecko, weights, momentum)) *
          1000,
      );
      expect(
        runLeanNat(`K.fee_score_term_milli(True{}, ${Math.round(ratio * 1000)}n, 1000n)`),
      ).toBe(BigInt(tsFeeTermMilli));
    }
    expect(weightedEntryScore(mkMetrics("geckoterminal", 0.2), weights, momentum)).toBe(
      weightedEntryScore(mkMetrics("geckoterminal", 25), weights, momentum),
    );
    expect(weightedEntryScore(mkMetrics("heuristic", 0.2), weights, momentum)).toBe(
      weightedEntryScore(mkMetrics("heuristic", 25), weights, momentum),
    );
    expect(runLeanNat("K.weighted_entry_score_milli(False{}, 25000n, 1000n, 1234n)")).toBe(1234n);
    expect(runLeanNat("K.weighted_entry_score_milli(False{}, 200n, 1000n, 1234n)")).toBe(1234n);
  });

  it("settlementQuoteShortfallPct + dyadic chunk conservation match real TS helpers", () => {
    const quotes = [
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 252_900_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 2529,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 295_000_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 2950,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 400_000_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 4000,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0,
        outAmountAtomic: 252_900_000n,
        solPriceUsd: 100,
        spotC: 0,
        quotedC: 0,
        maxBps: 500,
      },
    ] as const;
    for (const q of quotes) {
      const tsPct = settlementQuoteShortfallPct({
        amountAtomic: q.amountAtomic,
        decimals: q.decimals,
        inputPriceUsd: q.inputPriceUsd,
        outAmountAtomic: q.outAmountAtomic,
        solPriceUsd: q.solPriceUsd,
      });
      expect(runLeanNat(`K.settlement_shortfall_bps(${q.spotC}n, ${q.quotedC}n)`)).toBe(
        BigInt(Math.floor(tsPct * 10_000 + 1e-9)),
      );
      expect(
        runLeanBool(`K.settlement_shortfall_blocks(${q.spotC}n, ${q.quotedC}n, ${q.maxBps}n)`),
      ).toBe(tsPct > q.maxBps / 10_000);
    }

    const amounts = [1_000_000_000n, 1_000_000_001n, 250_000_000n, 8n, 7n, 3n] as const;
    for (const amount of amounts) {
      let previous: bigint = amount;
      for (const divisor of SETTLEMENT_IMPACT_PROBE_DIVISORS) {
        const chunk = settlementProbeChunk(amount, divisor);
        const remainder = settlementProbeRemainder(amount, chunk);
        expect(chunk + remainder).toBe(amount);
        expect(runLeanNat(`K.dyadic_chunk(${amount}n, ${divisor}n)`)).toBe(chunk);
        expect(runLeanNat(`K.dyadic_remainder(${amount}n, ${divisor}n)`)).toBe(remainder);
        const usable = isUsableProbeChunk(chunk, amount, previous);
        expect(runLeanBool(`K.probe_chunk_usable(${chunk}n, ${amount}n, ${previous}n)`)).toBe(
          usable,
        );
        if (usable) previous = chunk;
      }
      const c2 = settlementProbeChunk(amount, 2);
      const c4 = settlementProbeChunk(amount, 4);
      const c8 = settlementProbeChunk(amount, 8);
      expect(c8 <= c4 && c4 <= c2).toBe(true);
    }
  });

  it("computeCooldownForExit / nextOorExitCount match Lean cooldown kernels", () => {
    const baseConfig = {
      oorCooldownMs: 14_400_000,
      repeatOorCooldownMs: 43_200_000,
      maxOorCooldownExits: 3,
      feeDensityCooldowns: true,
      feeDensityCooldownMinMs: 3_600_000,
      feeDensityHighPct: 0.005,
      feeDensityLowPct: 0.0005,
    };
    const vectors = [
      { trigger: "oor" as const, existing: 0, density: null, config: baseConfig },
      { trigger: "oor" as const, existing: 2, density: null, config: baseConfig },
      { trigger: "oor" as const, existing: 99, density: 0.5, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: null, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.005, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.0005, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.00275, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.001625, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: -0.1, config: baseConfig },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.27,
        config: { ...baseConfig, feeDensityCooldownMinMs: 14_400_000 },
      },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.5,
        config: { ...baseConfig, feeDensityCooldowns: false },
      },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.5,
        config: { ...baseConfig, feeDensityLowPct: 0.005, feeDensityHighPct: 0.005 },
      },
    ];
    for (const v of vectors) {
      const densityPpm =
        v.density === null
          ? null
          : Number.isFinite(v.density)
            ? Math.round(v.density * 1_000_000)
            : v.density;
      const ts = computeCooldownForExit({
        trigger: v.trigger,
        consecutiveOorExits: v.existing,
        config: v.config,
        feeDensityPpmPerDay: densityPpm,
      });
      const isOor = v.trigger === "oor";
      const densityKnown = v.density !== null && Number.isFinite(v.density);
      const densityUnits = densityKnown && v.density > 0 ? Math.round(v.density * 1_000_000) : 0;
      expect(
        runLeanNat(
          `K.cooldown_ms(${lb(isOor)}, ${v.existing}n, ${v.config.oorCooldownMs}n, ${v.config.repeatOorCooldownMs}n, ${v.config.maxOorCooldownExits}n, ${lb(v.config.feeDensityCooldowns)}, ${lb(densityKnown)}, ${densityUnits}n, ${v.config.feeDensityCooldownMinMs}n, ${Math.round(v.config.feeDensityHighPct * 1_000_000)}n, ${Math.round(v.config.feeDensityLowPct * 1_000_000)}n)`,
        ),
      ).toBe(BigInt(Math.round(ts)));
      expect(runLeanNat(`K.next_oor_exit_count(${lb(isOor)}, ${v.existing}n)`)).toBe(
        BigInt(nextOorExitCount(v.trigger, v.existing)),
      );
    }
  });

  it("applyMinReentryFloor matches Lean cooldown_min_reentry_floor kernel", () => {
    const cases = [
      { triggerMs: 3_600_000, minReentryMs: 7_200_000 },
      { triggerMs: 14_400_000, minReentryMs: 7_200_000 },
      { triggerMs: 43_200_000, minReentryMs: 7_200_000 },
      { triggerMs: 0, minReentryMs: 7_200_000 },
      { triggerMs: 3_600_000, minReentryMs: 0 },
      { triggerMs: 0, minReentryMs: 0 },
      { triggerMs: 7_200_000, minReentryMs: 7_200_000 },
    ];
    for (const c of cases) {
      expect(runLeanNat(`K.cooldown_min_reentry_floor(${c.triggerMs}n, ${c.minReentryMs}n)`)).toBe(
        BigInt(applyMinReentryFloor(c.triggerMs, c.minReentryMs)),
      );
    }
  });

  it("Lean cooldown_win_reentry_ms matches the frozen cooldown-win fixture rows", () => {
    interface WinCase {
      readonly exitReason: string | null;
      readonly realizedPnlUsd: number | null;
      readonly winReentryCooldownMs: number;
      readonly winReentryMinNetUsd: number;
      readonly minReentryCooldownMs: number;
      readonly winEligible: boolean;
      readonly expectedWinReentryMs: number;
    }
    // SAFETY: the committed fixture is generated by scripts/blood/gen-cooldown-win-fixtures.ts
    // with this exact case shape; malformed rows fail the assertions below.
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/cooldown-win-cases.json", import.meta.url),
        "utf8",
      ),
    ) as {
      readonly cases: ReadonlyArray<{
        readonly exit_reason: string | null;
        readonly realized_pnl_usd: number | null;
        readonly win_reentry_cooldown_ms: number;
        readonly win_reentry_min_net_usd: number;
        readonly min_reentry_cooldown_ms: number;
        readonly win_eligible: boolean;
        readonly expectedWinReentryMs: number;
      }>;
    };
    const cases: WinCase[] = fixtures.cases.map((c) => ({
      exitReason: c.exit_reason,
      realizedPnlUsd: c.realized_pnl_usd,
      winReentryCooldownMs: c.win_reentry_cooldown_ms,
      winReentryMinNetUsd: c.win_reentry_min_net_usd,
      minReentryCooldownMs: c.min_reentry_cooldown_ms,
      winEligible: c.win_eligible,
      expectedWinReentryMs: c.expectedWinReentryMs,
    }));
    for (const c of cases) {
      const eligible = isWinReentryEligible(c.exitReason, c.realizedPnlUsd, c.winReentryMinNetUsd);
      expect(eligible, String(c.exitReason)).toBe(c.winEligible);
      expect(
        runLeanNat(
          `K.cooldown_win_reentry_ms(${lb(eligible)}, ${c.winReentryCooldownMs}n, ${c.minReentryCooldownMs}n)`,
        ),
      ).toBe(BigInt(c.expectedWinReentryMs));
    }
  });

  it("mergePoolCooldown matches Lean cooldown merge kernels", () => {
    const mergeCases = [
      { existing: null, candidateUntil: 100, candidateCount: 1 },
      {
        existing: { cooldownUntil: 100, consecutiveOorExits: 2 },
        candidateUntil: 60,
        candidateCount: 1,
      },
      {
        existing: { cooldownUntil: 60, consecutiveOorExits: 1 },
        candidateUntil: 300,
        candidateCount: 2,
      },
      {
        existing: { cooldownUntil: 43_200_000, consecutiveOorExits: 3 },
        candidateUntil: 3_600_000,
        candidateCount: 3,
      },
      {
        existing: { cooldownUntil: 0, consecutiveOorExits: 0 },
        candidateUntil: 0,
        candidateCount: 0,
      },
    ];
    for (const c of mergeCases) {
      const existing =
        c.existing === null
          ? null
          : {
              poolAddress: "pool-parity",
              cooldownUntil: c.existing.cooldownUntil,
              reason: "existing",
              consecutiveOorExits: c.existing.consecutiveOorExits,
            };
      const merged = mergePoolCooldown(existing, {
        poolAddress: "pool-parity",
        cooldownUntil: c.candidateUntil,
        reason: "candidate",
        consecutiveOorExits: c.candidateCount,
      });
      expect(
        runLeanNat(
          `K.cooldown_merge_until(${existing?.cooldownUntil ?? 0}n, ${c.candidateUntil}n)`,
        ),
      ).toBe(BigInt(merged.cooldownUntil));
      expect(
        runLeanNat(
          `K.cooldown_merge_oor_count(${existing?.consecutiveOorExits ?? 0}n, ${c.candidateCount}n)`,
        ),
      ).toBe(BigInt(merged.consecutiveOorExits));
      // The reason follows the horizon winner; a TIE keeps the persisted one.
      expect(
        runLeanBool(
          `K.cooldown_merge_keeps_existing_reason(${existing?.cooldownUntil ?? 0}n, ${c.candidateUntil}n)`,
        ),
      ).toBe(merged.reason === "existing");
    }
  });
});

// ── Below-market entry-band margin contract vs engine/entry-range-guard.ts ──
// PR #761 is the field failure: a dip band ending at `active - 1` is "wholly
// below market" by the letter but leaves the guard no active-bin slippage
// margin, and a single-sided-X deposit into a below-market band landed 0/0
// tokens on-chain. `minDipOffsetBins` is the shared floor three planners clamp
// against; the fit predicate is the frozen reference below and the Blood
// `entry-band` kernel fixture.
describeIf("lean parity entry-band margin contract", () => {
  const fitsBelowMarketRef = (offset: number, halfWidth: number): boolean =>
    Number.isFinite(offset) &&
    Number.isFinite(halfWidth) &&
    -offset - Math.floor(halfWidth) >= 1 + MIN_ENTRY_EMPTY_BIN_MARGIN;

  it("min_dip_offset_bins matches minDipOffsetBins for every half width", () => {
    for (const halfWidth of [0, 1, 2, 3, 5, 20, 100]) {
      expect(runLeanText(`K.min_dip_offset_bins(${halfWidth}n)`)).toBe(
        String(minDipOffsetBins(halfWidth)),
      );
    }
  });

  it("fits_below_market_band agrees with the guard clause (margin included)", () => {
    let rejectedAtFloor = 0;
    for (const halfWidth of [0, 1, 2, 3, 5, 20]) {
      const floor = minDipOffsetBins(halfWidth);
      for (let offset = floor - 4; offset <= 2; offset += 1) {
        const fits = fitsBelowMarketRef(offset, halfWidth);
        expect(runLeanBool(`K.fits_below_market_band(${offset}n, ${halfWidth}n)`)).toBe(fits);
        expect(runLeanBool(`K.guard_accepts_below_market_band(${offset}n, ${halfWidth}n)`)).toBe(
          fits,
        );
        // The clamp can never emit a rejected band, and the guard floor always fits.
        const clamped = Math.min(offset, minDipOffsetBins(halfWidth));
        expect(runLeanText(`K.clamp_dip_offset_to_guard(${offset}n, ${halfWidth}n)`)).toBe(
          String(clamped),
        );
        expect(fitsBelowMarketRef(clamped, halfWidth)).toBe(true);
        expect(runLeanBool(`K.fits_below_market_band(${clamped}n, ${halfWidth}n)`)).toBe(true);
        if (!fits) rejectedAtFloor += 1;
      }
    }
    // The margin is load-bearing, not decorative: shallower bands DO get rejected.
    expect(rejectedAtFloor).toBeGreaterThan(0);
    // One bin shallower than the floor is the shape PR #761 shipped.
    expect(fitsBelowMarketRef(minDipOffsetBins(2) + 1, 2)).toBe(false);
    expect(MIN_ENTRY_EMPTY_BIN_MARGIN).toBe(1);
  });

  it("settlement_probe_quote_budget matches the probe divisor list length", () => {
    expect(runLeanNat("K.settlement_probe_quote_budget()")).toBe(
      BigInt(SETTLEMENT_IMPACT_PROBE_DIVISORS.length),
    );
  });
});

// ── P0-1 funded single-sided entry bounds + OOR side vs engine/entry-range-guard.ts ──
// PR #887: a single-sided deposit funds only the side of the active bin that
// holds its leg, so the planned band clamps to the funded bins; a FORCED
// single-sided band that overhangs the active bin clamps with the one empty-bin
// margin the range guard requires, while bands already strictly below/above the
// active bin stay untouched. `classifyOorSide` reports above/below/in-range.
describeIf("lean parity funded single-sided bounds + oor side", () => {
  const lb = (value: boolean): string => (value ? "True{}" : "False{}");
  const MODE_CODE: Readonly<Record<"two-sided" | "single-sided-y" | "single-sided-x", number>> = {
    "two-sided": 0,
    "single-sided-y": 1,
    "single-sided-x": 2,
  };
  const vectors: ReadonlyArray<{
    readonly name: string;
    readonly lower: number;
    readonly upper: number;
    readonly active: number;
    readonly mode: "two-sided" | "single-sided-y" | "single-sided-x";
    readonly forcedSide?: "x" | "y";
  }> = [
    { name: "two-sided", lower: 4966, upper: 5034, active: 5000, mode: "two-sided" },
    {
      name: "two-sided-forced-ignored",
      lower: 4966,
      upper: 5034,
      active: 5000,
      mode: "two-sided",
      forcedSide: "y",
    },
    {
      name: "single-sided-y-pilly",
      lower: -484,
      upper: -416,
      active: -450,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-already-below",
      lower: 4970,
      upper: 4978,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-upper-edge",
      lower: 4980,
      upper: 5000,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-wholly-above",
      lower: 5006,
      upper: 5016,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-x-symmetric",
      lower: 4966,
      upper: 5034,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-already-above",
      lower: 5002,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-lower-edge",
      lower: 5000,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-wholly-below",
      lower: 4980,
      upper: 4994,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "forced-y-overhang",
      lower: 4980,
      upper: 5020,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-already-below",
      lower: 4970,
      upper: 4978,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-no-room",
      lower: 4999,
      upper: 5020,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-upper-edge",
      lower: 4980,
      upper: 5000,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-x-overhang",
      lower: 4980,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-already-above",
      lower: 5002,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-no-room",
      lower: 4980,
      upper: 5001,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-lower-edge",
      lower: 5000,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    { name: "inverted-two-sided", lower: 5020, upper: 4980, active: 5000, mode: "two-sided" },
    { name: "negative-two-sided", lower: -200, upper: -100, active: -150, mode: "two-sided" },
    {
      name: "negative-forced-y-overhang",
      lower: -490,
      upper: -400,
      active: -450,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "negative-forced-x-overhang",
      lower: -490,
      upper: -400,
      active: -450,
      mode: "single-sided-x",
      forcedSide: "x",
    },
  ];

  it("frozen resolveFundedBinBoundsClamped ok + clamped bounds match Lean kernels", () => {
    for (const v of vectors) {
      const mode = MODE_CODE[v.mode];
      const forced = v.forcedSide === "y" || v.forcedSide === "x";
      const ts = frozenResolveFundedBinBoundsClamped(
        v.lower,
        v.upper,
        v.active,
        v.mode,
        v.forcedSide,
      );
      expect(
        runLeanBool(
          `K.funded_bounds_valid(${mode}n, ${lb(forced)}, ${v.lower}n, ${v.upper}n, ${v.active}n)`,
        ),
        v.name,
      ).toBe(ts.ok);
      if (!ts.ok) continue;
      expect(
        runLeanText(`K.funded_lower_bin(${mode}n, ${lb(forced)}, ${v.lower}n, ${v.active}n)`),
        `${v.name} lower`,
      ).toBe(String(ts.lowerBinId));
      expect(
        runLeanText(`K.funded_upper_bin(${mode}n, ${lb(forced)}, ${v.upper}n, ${v.active}n)`),
        `${v.name} upper`,
      ).toBe(String(ts.upperBinId));
      if (v.forcedSide !== undefined && v.mode !== "two-sided") {
        const support = resolveEntryRangeSupport({
          activeBinId: v.active,
          lowerBinId: ts.lowerBinId,
          upperBinId: ts.upperBinId,
          depositXAtomic: v.forcedSide === "x" ? 1n : 0n,
          depositYAtomic: v.forcedSide === "y" ? 1n : 0n,
          forcedSide: v.forcedSide,
        });
        expect(support.ok, `${v.name} passes the range guard`).toBe(true);
      }
    }
  });

  it("classify_oor_side matches classifyOorSide above/below/in-range", () => {
    const sideVectors: ReadonlyArray<{
      readonly lower: number;
      readonly upper: number;
      readonly active: number;
    }> = [
      { lower: -484, upper: -450, active: -427 },
      { lower: -484, upper: -450, active: -450 },
      { lower: -484, upper: -450, active: -460 },
      { lower: -484, upper: -450, active: -485 },
      { lower: 4980, upper: 5020, active: 5021 },
      { lower: 4980, upper: 5020, active: 4979 },
      { lower: 4980, upper: 5020, active: 5000 },
      { lower: 4980, upper: 5020, active: 4980 },
      { lower: 4980, upper: 5020, active: 5020 },
      { lower: 5020, upper: 4980, active: 5000 },
      { lower: 0, upper: 0, active: 0 },
      { lower: 0, upper: 0, active: 1 },
      { lower: 0, upper: 0, active: -1 },
    ];
    for (const v of sideVectors) {
      const ts = classifyOorSide(v.lower, v.upper, v.active);
      const code = ts === "above" ? 1 : ts === "below" ? 2 : 0;
      expect(
        runLeanNat(`K.classify_oor_side(${v.lower}n, ${v.upper}n, ${v.active}n)`),
        `${v.lower}..${v.upper}@${v.active} -> ${String(ts)}`,
      ).toBe(BigInt(code));
    }
    // At least one of each classification is exercised, so a constant kernel cannot pass.
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === "above")).toBe(
      true,
    );
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === "below")).toBe(
      true,
    );
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === null)).toBe(
      true,
    );
  });
});

// ── Shadow hedge (#493) formal kernels vs engine/hedge-model.ts ─────────────
describeIf("lean parity shadow hedge #493", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("hedged_net_pnl_c matches computeHedgedNetPnl identity and fail-closed none", () => {
    const optSignedArg = (value: number | null | undefined): string =>
      value == null || !Number.isFinite(value) ? '"none"' : `${Math.round(value * 100)}n`;
    const vectors = [
      { lp: 12.34, hr: -2.5, hu: 1.25, fn: -0.75, hc: 0.42 },
      { lp: -100, hr: 50, hu: -25, fn: 10, hc: 5 },
      { lp: 0, hr: 0, hu: 0, fn: 0, hc: 0 },
    ] as const;
    for (const v of vectors) {
      const ts = computeHedgedNetPnl({
        lpPnlUsd: v.lp,
        hedgeRealizedPnlUsd: v.hr,
        hedgeUnrealizedPnlUsd: v.hu,
        fundingNetUsd: v.fn,
        hedgeCostsUsd: v.hc,
      });
      expect(ts).not.toBeNull();
      const lean = runLeanText(
        `K.hedged_net_pnl_c(${optSignedArg(v.lp)}, ${optSignedArg(v.hr)}, ${optSignedArg(v.hu)}, ${optSignedArg(v.fn)}, ${optSignedArg(v.hc)})`,
      );
      expect(lean).toBe(String(Math.round((ts ?? 0) * 100)));
    }
    const full = [10, 2, -1, 0.5, 0.25] as const;
    for (let missing = 0; missing < full.length; missing += 1) {
      const values: Array<number | null> = full.map((value, index) =>
        index === missing ? null : value,
      );
      const ts = computeHedgedNetPnl({
        lpPnlUsd: values[0],
        hedgeRealizedPnlUsd: values[1],
        hedgeUnrealizedPnlUsd: values[2],
        fundingNetUsd: values[3],
        hedgeCostsUsd: values[4],
      });
      expect(ts).toBeNull();
      const args = values.map((value) => optSignedArg(value)).join(", ");
      expect(runLeanText(`K.hedged_net_pnl_c(${args})`)).toBe("none");
    }
    // Non-finite component also fails closed in both.
    expect(
      computeHedgedNetPnl({
        lpPnlUsd: Number.NaN,
        hedgeRealizedPnlUsd: 1,
        hedgeUnrealizedPnlUsd: 1,
        fundingNetUsd: 1,
        hedgeCostsUsd: 1,
      }),
    ).toBeNull();
    expect(runLeanText(`K.hedged_net_pnl_c("none", 100n, 100n, 100n, 100n)`)).toBe("none");
  });

  it("hedge_shadow_active is paper-only across all bool combinations", () => {
    for (const enabled of [false, true]) {
      for (const paper of [false, true]) {
        expect(runLeanBool(`K.hedge_shadow_active(${boolLit(enabled)}, ${boolLit(paper)})`)).toBe(
          hedgeShadowActive(enabled, paper),
        );
      }
    }
  });

  it("target_short_qty_no_overhedge matches computeTargetShortTokenQty", () => {
    const vectors = [
      [10000, 0],
      [10000, 2500],
      [10000, 5000],
      [10000, 7500],
      [10000, 10000],
      [10000, 15000],
      [0, 5000],
      [12345, 2500],
      [10000, 3333],
    ] as const;
    for (const [qty, bps] of vectors) {
      const ts = computeTargetShortTokenQty(qty, bps / 10_000);
      const lean = Number(runLeanNat(`K.target_short_qty_no_overhedge(${qty}n, ${bps}n)`));
      expect(lean).toBe(Math.floor(ts + 1e-9));
      expect(lean).toBeLessThanOrEqual(qty);
    }
  });

  it("hedge rebalance trigger/cost matches evaluateHedgeRebalance", () => {
    const config: HedgeShadowConfig = {
      hedgeRatio: 1,
      rebalanceBandPct: 0.1,
      fundingAprPct: 0,
      feeBps: 4,
      slippageBps: 5,
      minNotionalUsd: 5,
    };
    const base = createHedgeShadowState({ positionId: "pos-1", mint: "mint-1", nowMs: 0 });
    const openState: HedgeShadowState = {
      ...base,
      currentShortQty: 1000,
      avgEntryPriceUsd: 1,
      orderCount: 1,
      tradedNotionalUsd: 1000,
      maxShortNotionalUsd: 1000,
      hedgeCostsUsd: 0,
    };
    const vectors = [
      { target: 900, mark: 1, min: 5 }, // exactly at band: strict > holds
      { target: 800, mark: 1, min: 5 }, // beyond band, cost 18 cents
      { target: 800, mark: 1, min: 500 }, // min-notional blocks non-closing
      { target: 0, mark: 1, min: 5000 }, // close-to-zero bypasses min notional
      { target: 1500, mark: 2, min: 5 }, // increase leg, cost 90 cents
    ] as const;
    for (const v of vectors) {
      const next = evaluateHedgeRebalance(openState, v.target, v.mark, {
        ...config,
        minNotionalUsd: v.min,
      });
      const triggered = next.orderCount > openState.orderCount;
      const costCents = Math.round((next.hedgeCostsUsd - openState.hedgeCostsUsd) * 100);
      const lean = runLeanText(
        `K.hedge_rebalance_cost_and_trigger(${openState.currentShortQty}n, ${v.target}n, ${Math.round(v.mark * 100)}n, ${Math.round(config.rebalanceBandPct * 10_000)}n, ${config.feeBps}n, ${config.slippageBps}n, ${Math.round(v.min * 100)}n)`,
      );
      expect(lean).toBe(`${triggered}:${costCents}`);
      if (triggered) {
        expect(next.hedgeCostsUsd).toBeGreaterThan(openState.hedgeCostsUsd);
      }
    }
  });
});

// ── #490/#491 merged invariants formal kernels vs real TS helpers ───────────
const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0;
const isFiniteNonNegative = (value: number): boolean => Number.isFinite(value) && value >= 0;
const finiteCents = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 100) : 0;

interface HotWindowDepthInput {
  readonly entrySizeUsd: number;
  readonly minPoolTvlUsd: number;
  readonly maxPoolTvlUsd?: number | undefined;
  readonly minSharePct: number;
}

function hotDepthLeanArgs(v: HotWindowDepthInput) {
  const guardsOk =
    isPositiveFinite(v.entrySizeUsd) &&
    isPositiveFinite(v.minSharePct) &&
    isFiniteNonNegative(v.minPoolTvlUsd);
  const maxPresent = v.maxPoolTvlUsd !== undefined && Number.isFinite(v.maxPoolTvlUsd);
  const entryC = finiteCents(v.entrySizeUsd);
  const minC = finiteCents(v.minPoolTvlUsd);
  const maxC = v.maxPoolTvlUsd === undefined ? 0 : finiteCents(v.maxPoolTvlUsd);
  const shareBps = isPositiveFinite(v.minSharePct) ? Math.round(v.minSharePct * 10_000) : 0;
  return { guardsOk, maxPresent, entryC, minC, maxC, shareBps };
}

interface UniversePageCase {
  readonly active: number;
  readonly configured?: number | undefined;
  readonly requests?: number | undefined;
}

function tsResolveUniversePageSize(c: UniversePageCase): number {
  if (c.configured !== undefined) {
    return c.requests === undefined
      ? resolveUniversePageSize(c.active, c.configured)
      : resolveUniversePageSize(c.active, c.configured, c.requests);
  }
  return c.requests === undefined
    ? resolveUniversePageSize(c.active, undefined)
    : resolveUniversePageSize(c.active, undefined, c.requests);
}

function resolveUniverseLeanArgs(c: UniversePageCase) {
  const configuredPositive = c.configured !== undefined && c.configured > 0;
  const configuredFloor = configuredPositive ? Math.floor(c.configured ?? 0) : 0;
  const expectedFloor = c.requests === undefined ? 1 : Math.max(0, Math.floor(c.requests));
  const activeFloor = Math.max(0, Math.floor(c.active));
  return { activeFloor, configuredPositive, configuredFloor, expectedFloor };
}

describeIf("lean parity #490/#491 merged invariants", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("ta_pnl_gate_min matches taExhaustionPnlGateSatisfied buffer semantics", () => {
    const nets = [Number.NaN, Number.POSITIVE_INFINITY, -5, -0.01, 0, 0.49, 0.5, 1, 2.5] as const;
    const buffers = [undefined, 0, -1, 0.5, 1.25, Number.NaN] as const;
    for (const net of nets) {
      for (const minNet of buffers) {
        const ts =
          minNet === undefined
            ? taExhaustionPnlGateSatisfied(net)
            : taExhaustionPnlGateSatisfied(net, minNet);
        const known = Number.isFinite(net);
        const neg = known && net < 0;
        const mag = known ? Math.round(Math.abs(net) * 100) : 0;
        const minC = Number.isFinite(minNet ?? 0)
          ? Math.max(0, Math.round((minNet ?? 0) * 100))
          : 0;
        const lean = runLeanBool(
          `K.ta_pnl_gate_min(${boolLit(known)}, ${boolLit(neg)}, ${mag}n, ${minC}n)`,
        );
        expect(lean).toBe(ts);
      }
    }
  });

  it("stable_daily_fees matches stableDailyFeesUsd over the six windows", () => {
    const vectors: ReadonlyArray<{
      readonly tvl: number;
      readonly windows: Readonly<Record<string, number | null | undefined>>;
    }> = [
      {
        tvl: 100_000,
        windows: { "30m": 2, "1h": 1.5, "2h": 1.2, "4h": 1, "12h": 0.8, "24h": 0.5 },
      },
      { tvl: 50_000, windows: { "30m": 2, "24h": 0.25 } },
      { tvl: 100_000, windows: { "1h": 3 } },
      { tvl: 100_000, windows: { "12h": 0 } },
      { tvl: 100_000, windows: { "30m": -1, "1h": Number.NaN, "2h": null } },
      {
        tvl: 100_000,
        windows: {
          "30m": 0.1,
          "1h": 0.2,
          "2h": 0.05,
          "4h": 0.03,
          "12h": 0.02,
          "24h": 0.01,
          extra: 99,
        },
      },
      { tvl: 0, windows: { "1h": 1 } },
      { tvl: -5, windows: { "1h": 1 } },
      { tvl: Number.NaN, windows: { "1h": 1 } },
    ];
    const labels = ["30m", "1h", "2h", "4h", "12h", "24h"] as const;
    const ratioArg = (value: number | null | undefined): string =>
      value == null || !Number.isFinite(value) || value < 0
        ? '"none"'
        : `${Math.round(value * 100)}n`;
    const tvlArg = (tvl: number): string =>
      Number.isFinite(tvl) && tvl > 0 ? `${Math.round(tvl * 100)}n` : "0n";
    for (const v of vectors) {
      const ts = stableDailyFeesUsd(v.windows, v.tvl);
      const args = labels.map((label) => ratioArg(v.windows[label])).join(", ");
      const lean = runLeanText(`K.stable_daily_fees(${tvlArg(v.tvl)}, ${args})`);
      expect(lean).toBe(ts === null ? "none" : String(Math.round(ts * 100)));
    }
  });

  it("scale_entry_legs matches scaleEntryLegsToAnchor conservation + zero legs", () => {
    const vectors = [
      { x: 0, y: 500, anchor: 250 },
      { x: 500, y: 0, anchor: 250 },
      { x: 250, y: 250, anchor: 600 },
      { x: 100, y: 300, anchor: 800 },
      { x: 1000, y: 3000, anchor: 10000 },
      { x: 10000, y: 20000, anchor: 60000 },
      { x: 0, y: 0, anchor: 100 },
      { x: 250, y: 250, anchor: 0 },
    ] as const;
    for (const v of vectors) {
      const ts = scaleEntryLegsToAnchor({ xUsd: v.x / 100, yUsd: v.y / 100 }, v.anchor / 100);
      const tsText =
        ts.entryAmountXUsd === undefined || ts.entryAmountYUsd === undefined
          ? "none"
          : `${Math.round(ts.entryAmountXUsd * 100)}:${Math.round(ts.entryAmountYUsd * 100)}`;
      const lean = runLeanText(`K.scale_entry_legs(${v.x}n, ${v.y}n, ${v.anchor}n)`);
      expect(lean).toBe(tsText);
      if (lean !== "none") {
        const [sx, sy] = lean.split(":").map(Number);
        expect((sx ?? 0) + (sy ?? 0)).toBe(v.anchor);
        if (v.x === 0) expect(sx).toBe(0);
        if (v.y === 0) expect(sy).toBe(0);
      }
    }
  });

  it("hot_window_depth_band_empty matches hotWindowEmptyDepthBandReason", () => {
    const vectors: ReadonlyArray<HotWindowDepthInput> = [
      { entrySizeUsd: 30, minPoolTvlUsd: 1000, minSharePct: 0.01 },
      { entrySizeUsd: 30, minPoolTvlUsd: 5000, minSharePct: 0.01 },
      { entrySizeUsd: 10, minPoolTvlUsd: 1000, minSharePct: 0.01 },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: 50, minSharePct: 0.01 },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: 150, minSharePct: 0.01 },
      {
        entrySizeUsd: 5,
        minPoolTvlUsd: 100,
        maxPoolTvlUsd: Number.NaN,
        minSharePct: 0.01,
      },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: -5, minSharePct: 0.01 },
      { entrySizeUsd: 0, minPoolTvlUsd: 100, minSharePct: 0.01 },
      { entrySizeUsd: 30, minPoolTvlUsd: 100, minSharePct: 0 },
      { entrySizeUsd: 30, minPoolTvlUsd: -1, minSharePct: 0.01 },
      { entrySizeUsd: Number.NaN, minPoolTvlUsd: 100, minSharePct: 0.01 },
      {
        entrySizeUsd: 30,
        minPoolTvlUsd: 1000,
        maxPoolTvlUsd: undefined,
        minSharePct: 0.01,
      },
    ];
    for (const v of vectors) {
      const ts = hotWindowEmptyDepthBandReason(v);
      const a = hotDepthLeanArgs(v);
      const lean = runLeanBool(
        `K.hot_window_depth_band_empty(${boolLit(a.guardsOk)}, ${boolLit(a.maxPresent)}, ${a.entryC}n, ${a.minC}n, ${a.maxC}n, ${a.shareBps}n)`,
      );
      expect(lean).toBe(ts !== null);
    }
  });

  it("needs_hot_window_stats_refresh matches strict max-age and null semantics", () => {
    const now = 1_000_000;
    const cases: ReadonlyArray<{
      readonly observed: number | null;
      readonly maxAge?: number | undefined;
    }> = [
      { observed: null },
      { observed: now - HOT_WINDOW_FRESH_STATS_MAX_AGE_MS - 1 },
      { observed: now - HOT_WINDOW_FRESH_STATS_MAX_AGE_MS },
      { observed: now - 60_000 },
      { observed: now + 5_000 },
      { observed: Number.NaN },
      { observed: now - 501, maxAge: 500 },
      { observed: now - 500, maxAge: 500 },
    ];
    for (const c of cases) {
      const ts =
        c.maxAge === undefined
          ? needsHotWindowStatsRefresh(c.observed, now)
          : needsHotWindowStatsRefresh(c.observed, now, c.maxAge);
      const observed = c.observed;
      const known = observed !== null && Number.isFinite(observed);
      const observedNat = observed !== null && Number.isFinite(observed) ? Math.round(observed) : 0;
      const maxAge = c.maxAge ?? HOT_WINDOW_FRESH_STATS_MAX_AGE_MS;
      const lean = runLeanBool(
        `K.needs_hot_window_stats_refresh(${boolLit(known)}, ${observedNat}n, ${now}n, ${maxAge}n)`,
      );
      expect(lean).toBe(ts);
    }
  });

  it("resolve_universe_page_size matches resolveUniversePageSize within bounds", () => {
    const cases: ReadonlyArray<UniversePageCase> = [
      { active: 30 },
      { active: 30, configured: 0 },
      { active: 30, configured: 0.5 },
      { active: 30, configured: 250 },
      { active: 30, configured: 250.9 },
      { active: 30, configured: 5000 },
      { active: 30, configured: 250, requests: 7 },
      { active: 40, requests: 3 },
      { active: 30, requests: 7 },
      { active: 100, requests: 7 },
      { active: 200, requests: 7 },
      { active: 300, requests: 7 },
      { active: 500, requests: 7 },
      { active: 60, requests: 9 },
      { active: 0, requests: 0 },
      { active: 0, requests: -2 },
      { active: 30, configured: -5 },
      { active: 100, configured: 100 },
      { active: 200 },
      { active: 500 },
    ];
    for (const c of cases) {
      const ts = tsResolveUniversePageSize(c);
      const a = resolveUniverseLeanArgs(c);
      const lean = Number(
        runLeanNat(
          `K.resolve_universe_page_size(${a.activeFloor}n, ${boolLit(a.configuredPositive)}, ${a.configuredFloor}n, ${a.expectedFloor}n)`,
        ),
      );
      expect(lean).toBe(ts);
      expect(lean).toBeLessThanOrEqual(1000);
      if (!a.configuredPositive) expect(lean).toBeGreaterThanOrEqual(100);
    }
  });
});

interface Token2022DecodedEntry {
  readonly kind: number;
  readonly configUnsafe: boolean;
}

/** Decoded payload condition of a TLV entry, read from the raw bytes the
 * fixture builder wrote (DefaultAccountState != Initialized, PausableConfig
 * paused/authority, TransferFeeConfig charging or holding a live authority). */
const TOKEN2022_UNSAFE_PAYLOAD_READERS = new Map<number, (data: Buffer) => boolean>([
  [
    EXTENSION_TYPE_NUMBERS.DefaultAccountState,
    (data: Buffer) => data.length < 1 || data.readUInt8(0) !== 1,
  ],
  [
    EXTENSION_TYPE_NUMBERS.PausableConfig,
    (data: Buffer) =>
      data.length < 33 || data.subarray(0, 32).some((b) => b !== 0) || data.readUInt8(32) !== 0,
  ],
  [
    EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
    (data: Buffer) => {
      if (data.length < 108) return true;
      const authorityLive = data.subarray(0, 32).some((b) => b !== 0);
      return (
        authorityLive ||
        data.readUInt16LE(88) > 0 ||
        data.readUInt16LE(106) > 0 ||
        data.readBigUInt64LE(80) > 0n ||
        data.readBigUInt64LE(98) > 0n
      );
    },
  ],
]);

function token2022ConfigUnsafe(kind: number, data: Buffer): boolean {
  return TOKEN2022_UNSAFE_PAYLOAD_READERS.get(kind)?.(data) ?? false;
}

/** Walk the raw TLV section (82-byte header + padding + account type = 166). */
function decodeToken2022Entries(bytes: Buffer): Token2022DecodedEntry[] {
  const tlv = bytes.subarray(166);
  const entries: Token2022DecodedEntry[] = [];
  let offset = 0;
  while (offset + 4 <= tlv.length) {
    const kind = tlv.readUInt16LE(offset);
    const length = tlv.readUInt16LE(offset + 2);
    if (kind === 0 && length === 0) {
      offset += 4;
      continue;
    }
    const data = tlv.subarray(offset + 4, offset + 4 + length);
    entries.push({ kind, configUnsafe: token2022ConfigUnsafe(kind, data) });
    offset += 4 + length;
  }
  return entries;
}

// ── Wave 3/4 merged financial & safety invariants (#504/#506/#509/#511/#514) ──
// Each vector drives the real exported TS helper beside the Lean kernel in
// native/lean/PrismFormal/Kernels.lean; universal laws live in Laws.lean.
describeIf("lean parity wave3/wave4 financial & safety invariants", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const cents = (value: number): string => `${Math.round(value * 100)}n`;

  it("time_in_range_bps matches computeTimeInRangePct (bounds + monotonicity)", () => {
    const DAY = 86_400_000;
    const now = 100 * DAY;
    const cases: ReadonlyArray<{ age: number; oorSince: number | null }> = [
      { age: 0, oorSince: null },
      { age: 10 * DAY, oorSince: null },
      { age: 10 * DAY, oorSince: now - 5 * DAY },
      { age: 10 * DAY, oorSince: now - (10 * DAY) / 4 },
      { age: 10 * DAY, oorSince: now - 2 * DAY },
      { age: 10 * DAY, oorSince: now + 5 * DAY },
      { age: 10 * DAY, oorSince: 0 },
      { age: 3 * DAY, oorSince: now - DAY },
    ];
    for (const c of cases) {
      const ts = computeTimeInRangePct(c.age, c.oorSince, now);
      const oor = c.oorSince === null ? 0 : Math.max(0, now - c.oorSince);
      const leanText = runLeanText(
        `K.time_in_range_bps(${Math.round(c.age)}n, ${Math.round(oor)}n)`,
      );
      if (ts === null) {
        expect(leanText).toBe("none");
        continue;
      }
      const lean = Number(leanText);
      // The kernel floors the ratio while TS rounds the float to hundredths.
      expect(Math.abs(lean - Math.round(ts * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeGreaterThanOrEqual(0);
      expect(lean).toBeLessThanOrEqual(10000);
      if (c.oorSince === null) expect(lean).toBe(10000);
      if (oor >= c.age) expect(lean).toBe(0);
    }
    // Monotonicity in in-range duration: a shorter OOR stint never reads lower.
    const age = 1000;
    const pcts = [1000, 900, 500, 250, 0].map((oor) =>
      Number(runLeanText(`K.time_in_range_bps(${age}n, ${oor}n)`)),
    );
    for (let i = 1; i < pcts.length; i += 1) {
      expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1] ?? 0);
    }
    expect(pcts.at(-1)).toBe(10000);
    expect(computeTimeInRangePct(age, now - 250, now)).toBeCloseTo(75, 6);
  });

  it("range_half_width_bins matches resolveRangeHalfWidth under the 70-bin ceiling", () => {
    const cases = [
      { binStep: 4, configured: 0, adaptive: false, vol: 0, maxFull: 200 },
      { binStep: 10, configured: 0, adaptive: false, vol: 0, maxFull: 200 },
      { binStep: 200, configured: 0, adaptive: true, vol: 2, maxFull: 200 },
      { binStep: 10, configured: 20, adaptive: true, vol: 4, maxFull: 200 },
      { binStep: 10, configured: 20, adaptive: true, vol: 0.5, maxFull: 200 },
      { binStep: 4, configured: 30, adaptive: true, vol: 0.5, maxFull: 200 },
      { binStep: 200, configured: 0, adaptive: false, vol: 0, maxFull: 10 },
      { binStep: 200, configured: 0, adaptive: false, vol: 0, maxFull: 1000 },
      { binStep: 125, configured: 0, adaptive: true, vol: 100, maxFull: 1000 },
      { binStep: 1, configured: 25, adaptive: true, vol: 1, maxFull: 200 },
    ] as const;
    for (const c of cases) {
      const ts = resolveRangeHalfWidth({
        binStep: c.binStep,
        configuredBaseHalfWidth: c.configured,
        adaptiveEnabled: c.adaptive,
        volatilityStddev: c.vol,
        maxFullRangeBins: c.maxFull,
      });
      const base = c.configured > 0 ? c.configured : baselineHalfWidthForBinStep(c.binStep);
      const lean = Number(
        runLeanText(
          `K.range_half_width_bins(${base}n, ${Math.round(c.vol * 1000)}n, ${Math.round(ADAPTIVE_RANGE_REFERENCE_STDDEV * 1000)}n, ${c.maxFull}n, 0n)`,
        ),
      );
      expect(lean).toBe(ts);
      // The 70-bin single-position ceiling: width 2h+1 tops out at 69 bins.
      expect(ts).toBeLessThanOrEqual(34);
      expect(2 * ts + 1).toBeLessThanOrEqual(MAX_SINGLE_POSITION_WIDTH_BINS - 1);
      expect(Number(runLeanNat(`K.range_total_width_bins(${lean}n)`))).toBe(2 * lean + 1);
    }
    expect(Number(runLeanNat("K.max_single_position_half_width()"))).toBe(34);
    expect(Number(runLeanNat("K.max_single_position_width_bins()"))).toBe(
      MAX_SINGLE_POSITION_WIDTH_BINS,
    );
  });

  it("slot_aware_size_c matches computeSlotAwareEntrySizeUsd within its caps", () => {
    const cases: ReadonlyArray<{
      readonly wallet: number;
      readonly gas: number;
      readonly slots: number;
      readonly ticket: number;
      readonly maxEntry: number;
      readonly poolCap: number | null;
      readonly tvlCap: number | null;
    }> = [
      { wallet: 120, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 60, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 90, gas: 0, slots: 4, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 24, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 120, gas: 20, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 500, gas: 0, slots: 5, ticket: 10, maxEntry: 50, poolCap: null, tvlCap: null },
      { wallet: 500, gas: 0, slots: 5, ticket: 10, maxEntry: 50, poolCap: null, tvlCap: 20 },
      { wallet: 110, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: 36, tvlCap: null },
      { wallet: 1000, gas: 0, slots: 4, ticket: 25, maxEntry: 200, poolCap: 100, tvlCap: null },
    ];
    for (const c of cases) {
      const ts = computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: c.wallet,
        gasReserveUsd: c.gas,
        remainingSlots: c.slots,
        minTicketUsd: c.ticket,
        maxEntryUsd: c.maxEntry,
        maxPoolAllocationUsd: c.poolCap,
        tvlCapUsd: c.tvlCap,
      });
      // Unbounded pool/TVL caps project onto the entry ceiling (min is exact).
      const bounded = [c.poolCap, c.tvlCap].filter((v): v is number => v !== null);
      const cap = bounded.length > 0 ? Math.min(...bounded) : c.maxEntry;
      const spendable = Math.max(0, c.wallet - c.gas);
      const lean = Number(
        runLeanNat(
          `K.slot_aware_size_c(${Math.round(c.wallet * 100)}n, ${Math.round(c.gas * 100)}n, ${c.slots}n, ${Math.round(c.ticket * 100)}n, ${Math.round(cap * 100)}n, ${Math.round(c.maxEntry * 100)}n)`,
        ),
      );
      // TS keeps the float slot budget; the kernel floors it to cents.
      expect(Math.abs(lean - Math.round(ts * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeGreaterThanOrEqual(0);
      expect(lean).toBeLessThanOrEqual(Math.round(c.maxEntry * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(cap * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(spendable * 100));
      if (c.wallet < c.ticket) expect(lean).toBe(0);
    }
  });

  it("active_depth_cap_cents matches activeBandDepthCapUsd / entry sizing within its cents cap", () => {
    const cases: ReadonlyArray<{
      readonly rawCents: number;
      readonly depthCents: number;
      readonly capBps: number;
    }> = [
      { rawCents: 50_000, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 5_000, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 100_000, capBps: 0 },
      { rawCents: 50_000, depthCents: 0, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 10_000, capBps: 1_000 },
      { rawCents: 30_000, depthCents: 25_000, capBps: 1_000 },
      { rawCents: 1_234, depthCents: 99_999, capBps: 1_500 },
      { rawCents: 999_999, depthCents: 1_000_000, capBps: 10_000 },
      { rawCents: 0, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 1, capBps: 1_500 },
    ];
    for (const c of cases) {
      const rawUsd = c.rawCents / 100;
      const depthUsd = c.depthCents / 100;
      const capUsd = activeBandDepthCapUsd(depthUsd, c.capBps / 10_000);
      const tsUsd = capUsd === null ? rawUsd : Math.min(rawUsd, capUsd);
      const lean = Number(
        runLeanNat(`K.active_depth_cap_cents(${c.rawCents}n, ${c.depthCents}n, ${c.capBps}n)`),
      );
      // TS keeps float cents; the kernel floors to whole cents.
      expect(Math.abs(lean - Math.round(tsUsd * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeLessThanOrEqual(c.rawCents);
      if (c.depthCents > 0 && c.capBps > 0) {
        expect(lean).toBeLessThanOrEqual(Math.floor((c.depthCents * c.capBps) / 10_000));
      }
      // Disabled dimensions are the identity on the raw ticket.
      if (c.capBps === 0 || c.depthCents === 0) expect(lean).toBe(c.rawCents);
    }
  });

  it("priority_fee_micro_lamports never exceeds the configured lamport cap", () => {
    const cases = [
      { cu: 200_000, max: 100_000, requested: 1_000, expected: 1_000 },
      { cu: 1_400_000, max: 100_000, requested: 10_000_000, expected: 71_428 },
      { cu: 200_000, max: 100_000, requested: 10_000_000, expected: 500_000 },
      { cu: 200_000, max: 100_000, requested: 0, expected: 0 },
      { cu: 0, max: 100_000, requested: 1_000, expected: 0 },
      { cu: 200_000, max: 0, requested: 1_000, expected: 0 },
      { cu: 1_000_000, max: 1, requested: 5, expected: 1 },
      { cu: 5, max: 1_000_000_000, requested: 1, expected: 1 },
      { cu: 100_000, max: 100_000, requested: 4_000, expected: 4_000 },
    ] as const;
    for (const c of cases) {
      const lean = Number(
        runLeanNat(`K.priority_fee_micro_lamports(${c.cu}n, ${c.max}n, ${c.requested}n)`),
      );
      expect(lean).toBe(c.expected);
      expect(lean).toBeLessThanOrEqual(c.requested);
      // Hard cap: the implied worst-case transaction fee never exceeds maxFee.
      const worstLamports = Number(runLeanNat(`K.priority_fee_lamports(${c.cu}n, ${lean}n)`));
      expect(BigInt(worstLamports)).toBeLessThanOrEqual(BigInt(c.max));
      expect((BigInt(lean) * BigInt(c.cu)) / 1_000_000n).toBeLessThanOrEqual(BigInt(c.max));
      if (c.requested === 0 || c.cu === 0 || c.max === 0) expect(lean).toBe(0);
    }
    // A priority estimate far above the cap clamps, never overshoots.
    expect(Number(runLeanNat("K.priority_fee_lamports(1400000n, 71428n)"))).toBe(99_999);
  });

  it("compound headroom/target never exceed the per-pool allocation cap", () => {
    const cases = [
      { portfolio: 1000, pct: 0.4, exposure: 100 },
      { portfolio: 1000, pct: 0.4, exposure: 400 },
      { portfolio: 1000, pct: 0.4, exposure: 5000 },
      { portfolio: 0, pct: 0.4, exposure: 0 },
      { portfolio: 1000, pct: 0, exposure: 100 },
      { portfolio: 1000, pct: 0.25, exposure: -5 },
      { portfolio: 250, pct: 0.2, exposure: 0 },
    ] as const;
    for (const c of cases) {
      const ts = compoundAllocationHeadroomUsd({
        portfolioValueUsd: c.portfolio,
        maxPerPoolAllocationPct: c.pct,
        poolExposureUsd: c.exposure,
      });
      const guardsOk = c.portfolio > 0 && c.pct > 0;
      const lean = Number(
        runLeanNat(
          `K.compound_headroom_c(${boolLit(guardsOk)}, ${cents(c.portfolio)}, ${Math.round(c.pct * 10_000)}n, ${cents(Math.max(0, c.exposure))})`,
        ),
      );
      expect(lean).toBe(Math.round(ts * 100));
      const capCents = (Math.round(c.portfolio * 100) * Math.round(c.pct * 10_000)) / 10_000;
      expect(BigInt(lean)).toBeLessThanOrEqual(BigInt(Math.round(capCents)));
    }
    const feeCases = [
      [5, 3],
      [3, 5],
      [0, 5],
      [5, 0],
      [2.5, 10],
    ] as const;
    for (const [fees, headroom] of feeCases) {
      const ts = resolveCompoundTargetUsd({ netFeesUsd: fees, headroomUsd: headroom });
      const lean = Number(runLeanNat(`K.compound_target_c(${cents(fees)}, ${cents(headroom)})`));
      expect(lean).toBe(Math.round(ts * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(headroom * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(fees * 100));
    }
    // A top-up derived from the headroom never breaches the cap.
    expect(Number(runLeanNat("K.compound_target_c(5000n, 3000n)"))).toBe(3000);
  });

  it("liquid_fee_cash_c conserves claimed fees without double-crediting compounds", () => {
    // TS mirror of the private paperLiquidFeesUsd (engine/program.ts):
    // max(0, cumulativeFeesClaimedUsd - paperCompoundedFeesUsd).
    const tsLiquid = (claimed: number, compounded: number): number =>
      Math.max(claimed - compounded, 0);
    const cases = [
      [10, 0],
      [10, 4],
      [10, 10],
      [10, 15],
      [0, 0],
      [0, 5],
      [2.5, 0.5],
    ] as const;
    for (const [claimed, compounded] of cases) {
      const lean = Number(
        runLeanNat(`K.liquid_fee_cash_c(${cents(claimed)}, ${cents(compounded)})`),
      );
      expect(lean).toBe(Math.round(tsLiquid(claimed, compounded) * 100));
      // Conservation: liquid cash + the capped compounded share == claimed.
      expect(lean + Math.round(Math.min(compounded, claimed) * 100)).toBe(
        Math.round(claimed * 100),
      );
    }
    expect(Number(runLeanNat("K.liquid_fee_cash_c(1000n, 1000n)"))).toBe(0);
    expect(Number(runLeanNat("K.liquid_fee_cash_c(500n, 900n)"))).toBe(0);
  });

  it("decompose_net_c matches decomposePnl's 4-part invariant", () => {
    const vectors = [
      { gross: 12, il: -4, slippage: 1.5, gas: 0.5 },
      { gross: 0, il: 0, slippage: 0, gas: 0 },
      { gross: 100, il: -250, slippage: 3.25, gas: 1.75 },
      { gross: 7.77, il: 2.23, slippage: 0, gas: 0 },
      { gross: 0.5, il: -0.25, slippage: 0.1, gas: 0.05 },
    ] as const;
    for (const v of vectors) {
      const ts = decomposePnl({
        grossFeesUsd: v.gross,
        ilAndLvrUsd: v.il,
        slippageAndShortfallUsd: v.slippage,
        gasAndRentUsd: v.gas,
      });
      expect(pnlDecompositionInvariantHolds(ts)).toBe(true);
      const lean = Number(
        runLeanText(
          `K.decompose_net_c(${cents(v.gross)}, ${cents(v.il)}, ${cents(v.slippage)}, ${cents(v.gas)})`,
        ),
      );
      expect(lean).toBe(Math.round(ts.netPnlUsd * 100));
      expect(lean).toBe(Math.round((v.gross + v.il - v.slippage - v.gas) * 100));
    }
    // Componentwise additivity, mirroring sumPnlDecompositions.
    const a = { gross: 3, il: -1, slippage: 0.25, gas: 0.5 };
    const b = { gross: 2, il: -0.5, slippage: 0.75, gas: 0.25 };
    const summed = sumPnlDecompositions([
      decomposePnl({
        grossFeesUsd: a.gross,
        ilAndLvrUsd: a.il,
        slippageAndShortfallUsd: a.slippage,
        gasAndRentUsd: a.gas,
      }),
      decomposePnl({
        grossFeesUsd: b.gross,
        ilAndLvrUsd: b.il,
        slippageAndShortfallUsd: b.slippage,
        gasAndRentUsd: b.gas,
      }),
    ]);
    const leanSum = Number(
      runLeanText(
        `K.decompose_net_c(${cents(a.gross + b.gross)}, ${cents(a.il + b.il)}, ${cents(a.slippage + b.slippage)}, ${cents(a.gas + b.gas)})`,
      ),
    );
    expect(leanSum).toBe(Math.round(summed.netPnlUsd * 100));
    const partsSum =
      Number(
        runLeanText(
          `K.decompose_net_c(${cents(a.gross)}, ${cents(a.il)}, ${cents(a.slippage)}, ${cents(a.gas)})`,
        ),
      ) +
      Number(
        runLeanText(
          `K.decompose_net_c(${cents(b.gross)}, ${cents(b.il)}, ${cents(b.slippage)}, ${cents(b.gas)})`,
        ),
      );
    expect(leanSum).toBe(partsSum);
  });

  it("B1 rebalance rebase conserves equity and never mints capital", () => {
    const vectors = [
      { size: 1000, lp: 900, cost: 1 },
      { size: 900, lp: 900, cost: 0.5 },
      { size: 500, lp: 700, cost: 0.25 },
      { size: 1000, lp: 100, cost: 2 },
      { size: 1000, lp: 0, cost: 5 },
    ] as const;
    let pre = 10_000;
    for (const v of vectors) {
      const ts = rebaseAfterEconomicRebalance({
        positionSizeUsd: v.size,
        lpValueUsd: v.lp,
        costUsd: v.cost,
      });
      const leanNew = Number(
        runLeanNat(`K.rebalance_new_size_c(${cents(v.lp)}, ${cents(v.cost)})`),
      );
      const leanDelta = Number(
        runLeanText(
          `K.rebalance_equity_delta_c(${cents(v.size)}, ${cents(v.lp)}, ${cents(v.cost)})`,
        ),
      );
      const leanPost = Number(
        runLeanText(
          `K.rebalance_post_equity_c(${cents(pre)}, ${cents(v.size)}, ${cents(v.lp)}, ${cents(v.cost)})`,
        ),
      );
      expect(leanNew).toBe(Math.round(ts.newPositionSizeUsd * 100));
      expect(leanDelta).toBe(Math.round(ts.equityDeltaUsd * 100));
      expect(leanPost).toBe(Math.round((pre + ts.equityDeltaUsd) * 100));
      // B1: postEquity = preEquity + markDelta − cost ≤ preEquity + markDelta.
      expect(leanPost).toBeLessThanOrEqual(
        Math.round(pre * 100) + Math.round(ts.markDeltaUsd * 100),
      );
      if (v.lp <= v.size) expect(leanPost).toBeLessThanOrEqual(Math.round(pre * 100));
      if (v.lp === v.size) expect(leanDelta).toBe(-Math.round(v.cost * 100));
      pre += ts.equityDeltaUsd;
    }
    // Two consecutive −10% rebalances compound the loss instead of erasing it.
    expect(Number(runLeanText("K.rebalance_post_equity_c(989950n, 89950n, 80910n, 45n)"))).toBe(
      980865,
    );
  });

  it("token2022 screen rejects every forbidden extension (fail-closed)", () => {
    const owner = TOKEN_2022_PROGRAM_ID;
    const authority = new PublicKey(Uint8Array.from({ length: 32 }, () => 8));
    const fixtures: ReadonlyArray<{
      readonly name: string;
      readonly bytes: Buffer;
      readonly forbidden: boolean;
      readonly feeConfigOptIn?: boolean;
    }> = [
      {
        name: "PermanentDelegate",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
            data: permanentDelegateData(PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "NonTransferable",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.NonTransferable, data: nonTransferableData() },
        ]),
        forbidden: true,
      },
      {
        name: "DefaultAccountState(Frozen)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.DefaultAccountState, data: defaultAccountStateData(2) },
        ]),
        forbidden: true,
      },
      {
        name: "TransferHook",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferHook,
            data: transferHookData(PublicKey.default, PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "PausableConfig(paused)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PausableConfig,
            data: pausableConfigData(PublicKey.default, true),
          },
        ]),
        forbidden: true,
      },
      {
        name: "PausableConfig(authority)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PausableConfig,
            data: pausableConfigData(authority, false),
          },
        ]),
        forbidden: true,
      },
      {
        name: "TransferFeeConfig(fee)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
            data: transferFeeConfigData({ newerBps: 100, newerMaxFee: 1_000_000n }),
          },
        ]),
        forbidden: true,
        feeConfigOptIn: true,
      },
      {
        name: "TransferFeeConfig(live authority)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
            data: transferFeeConfigData({ configAuthority: authority }),
          },
        ]),
        forbidden: true,
        feeConfigOptIn: true,
      },
      {
        name: "ConfidentialTransferMint",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint,
            data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint),
          },
        ]),
        forbidden: true,
      },
      {
        name: "MintCloseAuthority",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.MintCloseAuthority,
            data: mintCloseAuthorityData(PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "unknown TLV type",
        bytes: token2022MintBytes([{ type: 99, data: Buffer.alloc(0) }]),
        forbidden: true,
      },
      {
        name: "benign DefaultAccountState(Initialized)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.DefaultAccountState, data: defaultAccountStateData(1) },
        ]),
        forbidden: false,
      },
      {
        name: "benign TransferFeeConfig(no fee)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig, data: transferFeeConfigData() },
        ]),
        forbidden: false,
      },
      {
        name: "benign MetadataPointer",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.MetadataPointer,
            data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.MetadataPointer),
          },
        ]),
        forbidden: false,
      },
      {
        name: "benign TokenMetadata",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.TokenMetadata, data: Buffer.alloc(16) },
        ]),
        forbidden: false,
      },
      { name: "benign empty stream", bytes: token2022MintBytes([]), forbidden: false },
      { name: "benign bare header", bytes: plainMintHeader(), forbidden: false },
    ];
    const entryArgs = (entries: ReadonlyArray<{ kind: number; configUnsafe: boolean }>): string[] =>
      entries.flatMap((e) => [`${e.kind}n`, boolLit(e.configUnsafe)]);
    // The TypeScript `screenToken2022Mint` predicate was retired in Phase 4
    // batch 14; these vectors pin the frozen fixture law
    // (`native/blood/fixtures/token2022-cases.json`) against the Lean twin.
    for (const f of fixtures) {
      expect(decodeToken2022Mint({ owner, data: f.bytes }).decodable).toBe(true);
      const entries = decodeToken2022Entries(f.bytes);
      const baseArgs = [boolLit(false), ...entryArgs(entries)];
      const leanRejects = runLeanBool(`K.token2022_tlv_rejects(${baseArgs.join(", ")})`);
      const leanSafe = runLeanBool(
        `K.token2022_screen_safe(${boolLit(true)}, ${baseArgs.join(", ")})`,
      );
      expect(leanRejects).toBe(f.forbidden);
      expect(leanSafe).toBe(!f.forbidden);
      const allowArgs = [boolLit(true), ...entryArgs(entries)];
      const expectedAllowSafe = f.feeConfigOptIn === true ? true : !f.forbidden;
      expect(
        runLeanBool(`K.token2022_screen_safe(${boolLit(true)}, ${allowArgs.join(", ")})`),
      ).toBe(expectedAllowSafe);
    }
    // Undecodable raw accounts fail closed in both.
    expect(decodeToken2022Mint({ owner, data: Buffer.alloc(12) }).terminal?.safe).toBe(false);
    expect(runLeanBool("K.token2022_screen_safe(False{}, False{})")).toBe(false);
  });
});

// ── DLMM Pro paper-only scheduled-fee lane parity ───────────────────────────
// Real TS sources of truth: expectedAverageFeePct / feePctAt
// (engine/pool-kind.ts) against dlmm_pro_period_fee / dlmm_pro_avg_fee, and
// evaluateDlmmProPaperLane (engine/dlmm-pro-paper-service.ts) against
// dlmm_pro_access_open / dlmm_pro_candidate_admitted. Covers activation
// boundaries (pre-activation rejects), floor/ceiling bounds + monotonicity
// across horizons beyond the decay floor, unknown/tripped breaker fail-closed,
// and nowMs evaluation of a cached decaying-fee observation.
describeIf("lean parity dlmm pro paper lane", () => {
  const dpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const DP_NOW = 2_000_000;
  const DP_SCHEDULE: FeeSchedule = {
    mode: "time_linear",
    cliffFeePct: 10,
    floorFeePct: 1,
    periodSeconds: 10,
    decayPerPeriodPct: 1.5,
  };
  const dpConfig = (overrides: Partial<DlmmProPaperConfig> = {}): DlmmProPaperConfig => ({
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 1,
    refreshIntervalMs: 10_000,
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    rangeHalfWidthPct: 0.15,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 12 * 3_600_000,
    holdHorizonMs: 12 * 3_600_000,
    ...overrides,
  });

  function dpObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
    return {
      protocol: "dlmm-pro",
      venue: "meteora-dlmm-pro",
      poolAddress: "DlmmProParityPool111111111111111111111111",
      pairName: "SOL/USDC",
      tokenX: {
        mint: "So11111111111111111111111111111111111111112",
        symbol: "SOL",
        decimals: 9,
      },
      tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
      priceNative: 100,
      currentTick: 0,
      tickSpacing: 4,
      spacingBps: 4,
      tvlUsd: 500_000,
      volume24hUsd: 100_000,
      fees24hUsd: 500,
      feeSchedule: { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 },
      activationTimeMs: DP_NOW - 60_000,
      isActive: true,
      circuitBreakerTripped: false,
      actionsDisabled: false,
      poolEnterEligibility: { eligible: true, reasons: [] },
      supportsNativeLimitOrders: true,
      feePctNow: 1,
      expectedAverageFeePct: 1,
      expectedFeeAprPct: 73,
      expectedFees24hUsd: 1_000,
      tokenXPriceUsd: 100,
      tokenYPriceUsd: 1,
      poolCreatedAtMs: DP_NOW - 96 * 3_600_000,
      poolAgeHours: 96,
      observedAt: DP_NOW - 30_000,
      holdHorizonMs: 12 * 3_600_000,
      statsSource: "dlmm-pro-api",
      warnings: [],
      ...overrides,
    };
  }

  function dpFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function dpFiniteNonNegative(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function dpScaledNat(value: number | null, scale: number): string {
    if (value === null || !Number.isFinite(value) || value < 0) return "0n";
    return `${Math.round(value * scale)}n`;
  }

  function dpTickKnown(observation: DlmmProPoolObservation): boolean {
    return (
      dpFinitePositive(observation.tickSpacing) &&
      observation.currentTick !== null &&
      Number.isSafeInteger(observation.currentTick) &&
      observation.tokenX.decimals !== null &&
      observation.tokenY.decimals !== null
    );
  }

  function dpExpectedFeeApr(
    observation: DlmmProPoolObservation,
    config: DlmmProPaperConfig,
    now: number,
  ): number | null {
    const average =
      observation.feeSchedule === null
        ? null
        : expectedAverageFeePctFromNow(
            observation.feeSchedule,
            observation.activationTimeMs,
            now,
            config.holdHorizonMs,
          );
    if (average === null || observation.volume24hUsd === null) return null;
    const fees = (average / 100) * observation.volume24hUsd;
    if (!Number.isFinite(fees) || fees < 0) return null;
    return feeAprPctFrom24h(fees, observation.tvlUsd);
  }

  function dpCandidateLean(
    observation: DlmmProPoolObservation,
    config: DlmmProPaperConfig,
    now: number,
  ): boolean {
    const feeApr = dpExpectedFeeApr(observation, config, now);
    const args = [
      dpBool(observation.venue === "meteora-dlmm-pro"),
      dpBool(dpFinitePositive(observation.priceNative)),
      dpBool(dpTickKnown(observation)),
      dpBool(observation.feeSchedule !== null),
      dpBool(observation.isActive === true),
      dpBool(observation.poolEnterEligibility.eligible === true),
      dpBool(observation.activationTimeMs !== null),
      dpBool(observation.circuitBreakerTripped !== null),
      dpBool(observation.circuitBreakerTripped === true),
      dpBool(observation.actionsDisabled !== null),
      dpBool(observation.actionsDisabled === true),
      dpBool(dpFiniteNonNegative(observation.tvlUsd)),
      dpBool(dpFinitePositive(observation.volume24hUsd)),
      dpBool(dpFiniteNonNegative(feeApr)),
      dpBool(dpFiniteNonNegative(observation.poolAgeHours)),
      `${now}n`,
      dpScaledNat(observation.activationTimeMs, 1),
      dpScaledNat(observation.tvlUsd, 100),
      dpScaledNat(feeApr, 100),
      dpScaledNat(observation.poolAgeHours, 100),
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.dlmm_pro_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading", () => {
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.dlmm_pro_paper_runs(${dpBool(enabled)}, ${dpBool(paper)})`)).toBe(
        enabled && paper,
      );
    }
  });

  it("linear scheduled fee parity: floor/ceiling bounds and monotone horizons beyond the floor", () => {
    const cliffC = 1000;
    const floorC = 100;
    const decayC = 150;
    let previous: bigint | null = null;
    for (const periods of [0, 1, 2, 3, 4, 5, 6, 10, 20]) {
      const leanAvg = runLeanNat(
        `K.dlmm_pro_avg_fee(${cliffC}n, ${floorC}n, ${decayC}n, ${periods}n)`,
      );
      const tsAvg =
        periods === 0
          ? 10
          : (expectedAverageFeePct(DP_SCHEDULE, periods * DP_SCHEDULE.periodSeconds!) ??
            Number.NaN);
      expect(Number(leanAvg)).toBe(Math.floor(tsAvg * 100 + 1e-9));
      expect(leanAvg).toBeGreaterThanOrEqual(BigInt(floorC));
      expect(leanAvg).toBeLessThanOrEqual(BigInt(cliffC));
      if (previous !== null) expect(leanAvg).toBeLessThanOrEqual(previous);
      previous = leanAvg;
    }
    for (let k = 0; k <= 12; k += 1) {
      const leanFee = runLeanNat(
        `K.dlmm_pro_period_fee(${cliffC}n, ${floorC}n, ${decayC}n, ${k}n)`,
      );
      const tsFee = feePctAt(DP_SCHEDULE, k * DP_SCHEDULE.periodSeconds!) ?? Number.NaN;
      expect(Number(leanFee)).toBe(Math.round(tsFee * 100));
      expect(leanFee).toBeGreaterThanOrEqual(BigInt(floorC));
      expect(leanFee).toBeLessThanOrEqual(BigInt(cliffC));
    }
    // Past the decay floor (kFloor = ceil(9 / 1.5) = 6 periods) the fee is
    // stable at the floor forever.
    expect(runLeanNat("K.dlmm_pro_period_fee(1000n, 100n, 150n, 10n)")).toBe(100n);
    expect(runLeanNat("K.dlmm_pro_period_fee(1000n, 100n, 150n, 100n)")).toBe(100n);
  });

  it("activation boundary and fail-closed access/breaker parity with the frozen clmm-paper admission fixture", () => {
    const vectors: ReadonlyArray<{
      readonly name: string;
      readonly observation: DlmmProPoolObservation;
      readonly now?: number;
      readonly config?: Partial<DlmmProPaperConfig>;
      readonly expected: boolean;
    }> = [
      { name: "healthy fixed schedule", observation: dpObservation(), expected: true },
      {
        name: "activation exactly now",
        observation: dpObservation({ activationTimeMs: DP_NOW }),
        expected: true,
      },
      {
        name: "pre-activation rejects",
        observation: dpObservation({
          activationTimeMs: DP_NOW + 1,
          feeSchedule: DP_SCHEDULE,
        }),
        expected: false,
      },
      {
        name: "unknown activation rejects",
        observation: dpObservation({ activationTimeMs: null, feeSchedule: DP_SCHEDULE }),
        expected: false,
      },
      {
        name: "inactive rejects",
        observation: dpObservation({ isActive: false }),
        expected: false,
      },
      {
        name: "isActive unknown rejects",
        observation: dpObservation({ isActive: null }),
        expected: false,
      },
      {
        name: "eligibility false rejects",
        observation: dpObservation({
          poolEnterEligibility: { eligible: false, reasons: ["deposits not confirmed open"] },
        }),
        expected: false,
      },
      {
        name: "breaker tripped rejects",
        observation: dpObservation({
          circuitBreakerTripped: true,
          poolEnterEligibility: { eligible: false, reasons: ["circuit breaker"] },
        }),
        expected: false,
      },
      {
        name: "breaker unknown rejects",
        observation: dpObservation({ circuitBreakerTripped: null }),
        expected: false,
      },
      {
        name: "actions disabled rejects",
        observation: dpObservation({ actionsDisabled: true }),
        expected: false,
      },
      {
        name: "actions unknown rejects",
        observation: dpObservation({ actionsDisabled: null }),
        expected: false,
      },
      {
        name: "TVL below floor rejects",
        observation: dpObservation({ tvlUsd: 19_999 }),
        expected: false,
      },
      {
        name: "TVL unknown rejects",
        observation: dpObservation({ tvlUsd: null }),
        expected: false,
      },
      {
        name: "age below floor rejects",
        observation: dpObservation({ poolAgeHours: 1 }),
        expected: false,
      },
      {
        name: "age unknown rejects",
        observation: dpObservation({ poolAgeHours: null }),
        expected: false,
      },
      {
        name: "volume zero rejects",
        observation: dpObservation({ volume24hUsd: 0 }),
        expected: false,
      },
      {
        name: "price unknown rejects",
        observation: dpObservation({ priceNative: null }),
        expected: false,
      },
      {
        name: "tick spacing unknown rejects",
        observation: dpObservation({ tickSpacing: null }),
        expected: false,
      },
      {
        name: "fee schedule missing rejects",
        observation: dpObservation({ feeSchedule: null }),
        expected: false,
      },
      {
        name: "decimals unknown rejects",
        observation: dpObservation({
          tokenX: {
            mint: "So11111111111111111111111111111111111111112",
            symbol: "SOL",
            decimals: null,
          },
        }),
        expected: false,
      },
      {
        name: "fee APR below floor rejects",
        observation: dpObservation({
          tvlUsd: 500_000,
          volume24hUsd: 1_000,
          activationTimeMs: DP_NOW - 60_000,
        }),
        expected: false,
      },
      {
        // 30s-old cached decaying observation evaluates via nowMs: the stale
        // observation-time average clears 300% APR but the nowMs average does not.
        name: "cached decaying observation evaluates at nowMs",
        observation: dpObservation({
          feeSchedule: DP_SCHEDULE,
          activationTimeMs: DP_NOW - 30_000,
          observedAt: DP_NOW - 30_000,
          holdHorizonMs: 60_000,
        }),
        now: DP_NOW,
        config: { holdHorizonMs: 60_000, minFeeAprPct: 300 },
        expected: false,
      },
    ];
    for (const vector of vectors) {
      const config = dpConfig(vector.config);
      const now = vector.now ?? DP_NOW;
      expect(dpCandidateLean(vector.observation, config, now), vector.name).toBe(vector.expected);
    }
    // Explicit activation pre-boundary assertion (independent of schedule).
    // The Lean candidate kernel rejects strictly before activation.
    expect(
      runLeanBool(
        "K.dlmm_pro_candidate_admitted(True{}, True{}, True{}, True{}, True{}, True{}, True{}, True{}, False{}, True{}, False{}, True{}, True{}, True{}, True{}, 99n, 100n, 30000n, 9000n, 2400n, 20000n, 5000n, 2400n)",
      ),
    ).toBe(false);
    // Unknown activation rejects in the standalone activation kernel.
    expect(runLeanBool("K.dlmm_pro_activation_ready(False{}, 100n, 50n)")).toBe(false);
    // Unknown/tripped breaker rejects in the standalone access kernel.
    expect(
      runLeanBool(
        "K.dlmm_pro_access_open(True{}, True{}, True{}, False{}, False{}, True{}, False{}, 10n, 5n)",
      ),
    ).toBe(false);
    expect(
      runLeanBool(
        "K.dlmm_pro_access_open(True{}, True{}, True{}, True{}, True{}, True{}, False{}, 10n, 5n)",
      ),
    ).toBe(false);
  });
});

describeIf("lean parity clmm-paper dlmm pro admission", () => {
  const lpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const readClmmPaperFixture = (): {
    readonly dlmm_pro_candidates: ReadonlyArray<{
      readonly name: string;
      readonly expected_admitted: boolean;
    }>;
  } => {
    // SAFETY: the committed clmm-paper fixture schema matches the rows read here.
    const parsed = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/clmm-paper-cases.json", import.meta.url),
        "utf8",
      ),
    ) as {
      readonly dlmm_pro_candidates: ReadonlyArray<{
        readonly name: string;
        readonly expected_admitted: boolean;
      }>;
    };
    return parsed;
  };

  function clmmDlmmProLean(vector: (typeof DLMM_PRO_CANDIDATE_VECTORS)[number]): boolean {
    const p = projectDlmmProCandidateKernel(vector.observation, vector.config, vector.now);
    const args = [
      "2n",
      lpBool(p.is_venue),
      lpBool(p.price_pos),
      lpBool(p.tick_pos),
      lpBool(p.tick_int),
      lpBool(p.decimals_known),
      lpBool(p.schedule_known),
      lpBool(p.is_active),
      lpBool(p.eligible),
      lpBool(p.activation_known),
      lpBool(p.breaker_clear),
      lpBool(p.actions_clear),
      lpBool(p.safe),
      lpBool(p.tvl_known),
      lpBool(p.volume_pos),
      lpBool(p.fee_apr_known),
      lpBool(p.age_known),
      lpBool(p.sol_quote),
      lpBool(p.sol_quote_only),
      lpBool(p.volume30m_known),
      lpBool(p.fee_tvl30m_known),
      lpBool(p.fee_tvl1h_known),
      lpBool(p.base_fee_known),
      lpBool(p.launchpad_present),
      lpBool(p.require_launchpad),
      lpBool(p.has_fee_scheduler),
      lpBool(p.require_fee_scheduler),
      `${p.tvl_cents}n`,
      `${p.fee_apr_hundredths}n`,
      `${p.age_seconds}n`,
      `${p.volume30m_cents}n`,
      `${p.fee_tvl30m_ppm}n`,
      `${p.fee_tvl1h_ppm}n`,
      `${p.base_fee_ppm}n`,
      `${p.now_ms}n`,
      `${p.activation_ms}n`,
      `${p.min_tvl_cents}n`,
      `${p.min_fee_apr_hundredths}n`,
      `${p.min_pool_age_seconds}n`,
      `${p.max_pool_age_seconds}n`,
      `${p.min_volume30m_cents}n`,
      `${p.min_fee_tvl30m_ppm}n`,
      `${p.min_fee_tvl1h_ppm}n`,
      `${p.min_base_fee_ppm}n`,
    ].join(", ");
    return runLeanBool(`K.clmm_dlmm_pro_candidate_admitted(${args})`);
  }

  it("candidate admission matches the frozen clmm-paper fixture across the filter matrix", () => {
    const fixture = readClmmPaperFixture();
    for (const vector of DLMM_PRO_CANDIDATE_VECTORS) {
      const row = fixture.dlmm_pro_candidates.find((candidate) => candidate.name === vector.name);
      expect(row, vector.name).toBeDefined();
      expect(clmmDlmmProLean(vector), vector.name).toBe(row?.expected_admitted);
    }
  });

  it("max-hold timebox boundary matches the TS comparison", () => {
    for (const vector of DLMM_PRO_MAX_HOLD_VECTORS) {
      const lean = runLeanBool(`K.dlmm_pro_timebox_hit(${vector.ageMs}n, ${vector.maxHoldMs}n)`);
      expect(lean, vector.name).toBe(vector.maxHoldMs <= vector.ageMs);
    }
  });
});

describeIf("lean parity version policy #499 (enter-only halt)", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 2_000_000_000_000;
  const ACTION_CODES: ReadonlyArray<readonly [number, string]> = [
    [1, "ENTER"],
    [2, "EXIT"],
    [3, "REBALANCE"],
    [4, "HOLD"],
    [5, "SETTLEMENT"],
    [6, "CLAIM"],
    [7, "RECONCILE"],
    [8, "CLOSE"],
    [9, "UNKNOWN_ACTION"],
  ];

  function policyFor(inGrace: boolean): string {
    return JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      minSupported: "2.0.0",
      recommended: "2.1.0",
      graceDays: inGrace ? 1 : 0,
      publishedAt: new Date(NOW - 1_000).toISOString(),
    });
  }

  function evaluationInput(state: {
    readonly enabled: boolean;
    readonly override: boolean;
    readonly valid: boolean;
    readonly fresh: boolean;
    readonly verified: boolean;
    readonly inGrace: boolean;
    readonly versionBelow: boolean;
  }): EvaluateVersionPolicyInput {
    return {
      currentVersion: state.versionBelow ? "1.0.0" : "2.0.0",
      nowMs: NOW,
      enabled: state.enabled,
      override: state.override,
      raw: state.valid ? policyFor(state.inGrace) : "{not-valid-json",
      signature: null,
      cachedAtMs: state.fresh ? NOW : NOW - 300_000_000,
      firstObservedAtMs: NOW,
      cacheMaxAgeMs: 259_200_000,
      requireSignature: !state.verified,
      publicKeyPem: "",
      forceHalt: null,
    };
  }

  it("versionPolicyBlocksAction matches Lean for every action code and halt state", () => {
    for (const [code, action] of ACTION_CODES) {
      for (const blocksEnter of [false, true]) {
        const lean = runLeanBool(`K.versionPolicyBlocksAction(${code}n, ${boolLit(blocksEnter)})`);
        expect(lean).toBe(action === "ENTER" && blocksEnter);
      }
    }
  });

  it("versionPolicyBlocksEnter matches evaluateVersionPolicy over all 128 policy states", () => {
    for (let mask = 0; mask < 128; mask++) {
      const bit = (index: number): boolean => ((mask >> index) & 1) === 1;
      const state = {
        enabled: bit(0),
        override: bit(1),
        valid: bit(2),
        fresh: bit(3),
        verified: bit(4),
        inGrace: bit(5),
        versionBelow: bit(6),
      };
      const lean = runLeanBool(
        `K.versionPolicyBlocksEnter(${boolLit(state.enabled)}, ${boolLit(state.override)}, ${boolLit(state.valid)}, ${boolLit(state.fresh)}, ${boolLit(state.verified)}, ${boolLit(state.inGrace)}, ${boolLit(state.versionBelow)})`,
      );
      expect(evaluateVersionPolicy(evaluationInput(state)).blocksEnter, `state=${mask}`).toBe(lean);
      expect(lean).toBe(
        state.enabled &&
          !state.override &&
          state.valid &&
          state.fresh &&
          state.verified &&
          !state.inGrace &&
          state.versionBelow,
      );
    }
  });

  it("Lean non-ENTER never-blocked and halted-blocks-ENTER laws match the frozen rule", () => {
    for (const code of [2, 3, 4, 5, 6, 7, 8]) {
      expect(runLeanBool(`K.versionPolicyBlocksAction(${code}n, True{})`)).toBe(false);
    }
    expect(runLeanBool("K.versionPolicyBlocksAction(1n, True{})")).toBe(true);
    expect(
      runLeanBool(
        "K.versionPolicyBlocksEnter(True{}, False{}, True{}, True{}, True{}, False{}, True{})",
      ),
    ).toBe(true);
  });
});

describeIf("lean parity market stage posture #574", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const STAGE_CODES: ReadonlyArray<readonly [MarketStage, number]> = [
    ["unknown", 0],
    ["growth", 1],
    ["reversal", 2],
    ["thin", 3],
    ["crash", 4],
  ];
  const ACTION_CODES = { none: 0, throttle: 1, block: 2 } as const;

  it("resolveMarketStageEntryPolicy matches action, block, fee-floor and size kernels over every stage × enabled × mult", () => {
    for (const enabled of [false, true]) {
      for (const [stage, code] of STAGE_CODES) {
        for (const multBps of [100, 500, 5000, 10000, 20000, 999999]) {
          const mult = multBps / 10_000;
          const decision = resolveMarketStageEntryPolicy({
            enabled,
            stage,
            feeFloorMult: mult,
            sizeMult: mult,
          });
          const leanAction = runLeanNat(
            `K.market_stage_entry_action(${boolLit(enabled)}, ${code}n)`,
          );
          expect(ACTION_CODES[decision.action], `${enabled}/${stage}/action`).toBe(
            Number(leanAction),
          );
          const leanBlocks = runLeanBool(
            `K.market_stage_blocks_enter(${boolLit(enabled)}, ${code}n)`,
          );
          expect(decision.blockEnter, `${enabled}/${stage}/block`).toBe(leanBlocks);
          const leanFloor = runLeanNat(
            `K.market_stage_fee_floor_mult_bps(${boolLit(enabled)}, ${code}n, ${multBps}n)`,
          );
          expect(Math.round(decision.feeFloorMult * 10_000), `${enabled}/${stage}/floor`).toBe(
            Number(leanFloor),
          );
          const leanSize = runLeanNat(
            `K.market_stage_size_mult_bps(${boolLit(enabled)}, ${code}n, ${multBps}n)`,
          );
          expect(Math.round(decision.sizeMult * 10_000), `${enabled}/${stage}/size`).toBe(
            Number(leanSize),
          );
        }
      }
    }
  });

  it("Lean fail-open, crash-block and thin-throttle laws match TS", () => {
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 0n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 1n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 2n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 3n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 4n)")).toBe(true);
    expect(runLeanNat("K.market_stage_fee_floor_mult_bps(True{}, 3n, 20000n)")).toBe(20_000n);
    expect(runLeanNat("K.market_stage_size_mult_bps(True{}, 3n, 5000n)")).toBe(5_000n);
    expect(resolveMarketStageEntryPolicy({ enabled: false, stage: "crash" })).toEqual({
      action: "none",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "unknown" })).toEqual({
      action: "none",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "crash" }).blockEnter).toBe(true);
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "thin" })).toMatchObject({
      action: "throttle",
      blockEnter: false,
      feeFloorMult: 2,
      sizeMult: 0.5,
    });
  });
});

describeIf("lean parity Jupiter Swap V2 route + fail-closed verifier gates", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const actionCode = (action: ReturnType<typeof resolveJupiterV2ModeRoute>): number => {
    switch (action) {
      case "v1":
        return 0;
      case "fallback-v1":
        return 1;
      case "shadow":
        return 2;
      case "v2-live":
        return 3;
    }
  };
  const modeCode = (mode: string): number =>
    mode === "off" ? 0 : mode === "shadow" ? 1 : mode === "canary" ? 2 : mode === "live" ? 3 : 4;

  it("resolveJupiterV2ModeRoute matches jupiter_v2_route_action over the full table", () => {
    for (const mode of ["off", "shadow", "canary", "live", "unknown"]) {
      for (const quoteAvailable of [false, true]) {
        for (const verificationOk of [false, true]) {
          for (const improvesV1 of [false, true]) {
            const ts = resolveJupiterV2ModeRoute({
              mode,
              quoteAvailable,
              verificationOk,
              improvesV1,
            });
            const lean = runLeanNat(
              `K.jupiter_v2_route_action(${modeCode(mode)}n, ${boolLit(quoteAvailable)}, ${boolLit(verificationOk)}, ${boolLit(improvesV1)})`,
            );
            expect(
              Number(lean),
              `mode=${mode} available=${String(quoteAvailable)} verified=${String(verificationOk)} improves=${String(improvesV1)}`,
            ).toBe(actionCode(ts));
          }
        }
      }
    }
  });

  it("fail-closed simulation + JupiterZ RFQ gates match the Lean kernels", () => {
    const tsSimGate = (requireSimulation: boolean, complete: boolean): boolean =>
      !requireSimulation || complete;
    for (const requireSimulation of [false, true]) {
      for (const complete of [false, true]) {
        expect(
          runLeanBool(`K.jupiter_v2_sim_gate(${boolLit(requireSimulation)}, ${boolLit(complete)})`),
        ).toBe(tsSimGate(requireSimulation, complete));
      }
    }
    expect(runLeanBool("K.jupiter_v2_sim_gate(True{}, False{})")).toBe(false);
    expect(runLeanBool("K.jupiter_v2_sim_gate(True{}, True{})")).toBe(true);

    const tsRfqGate = (isJupiterz: boolean, hasOriginal: boolean): boolean =>
      !isJupiterz || hasOriginal;
    for (const isJupiterz of [false, true]) {
      for (const hasOriginal of [false, true]) {
        expect(
          runLeanBool(`K.jupiter_v2_rfq_gate(${boolLit(isJupiterz)}, ${boolLit(hasOriginal)})`),
        ).toBe(tsRfqGate(isJupiterz, hasOriginal));
      }
    }
    expect(runLeanBool("K.jupiter_v2_rfq_gate(True{}, False{})")).toBe(false);
    expect(runLeanBool("K.jupiter_v2_rfq_gate(True{}, True{})")).toBe(true);
  });
});

describeIf(
  "lean parity Jupiter Swap V2 net output, route selection, fee caps, and RFQ gates",
  () => {
    const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
    const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
    const TEST_BLOCKHASH = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
    const NOW_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
    const WALLET = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, index) => index + 1));

    const swapInstruction = (): TransactionInstruction =>
      new TransactionInstruction({
        programId: new PublicKey(JUPITER_PROGRAM_ID),
        keys: [{ pubkey: WALLET.publicKey, isSigner: true, isWritable: true }],
        data: Buffer.from([1, 2, 3, 4]),
      });

    const buildV0 = (instructions: ReadonlyArray<TransactionInstruction>): VersionedTransaction => {
      const message = new TransactionMessage({
        payerKey: WALLET.publicKey,
        recentBlockhash: TEST_BLOCKHASH,
        instructions: [...instructions],
      }).compileToV0Message();
      return new VersionedTransaction(message);
    };

    const buildV1 = (
      instructions: ReadonlyArray<TransactionInstruction>,
      transactionConfig: TransactionConfig,
    ): VersionedTransaction => {
      const legacy = new TransactionMessage({
        payerKey: WALLET.publicKey,
        recentBlockhash: TEST_BLOCKHASH,
        instructions: [...instructions],
      }).compileToLegacyMessage();
      const message = new MessageV1({
        header: legacy.header,
        staticAccountKeys: legacy.staticAccountKeys,
        recentBlockhash: legacy.recentBlockhash,
        compiledInstructions: legacy.compiledInstructions,
        transactionConfig,
      });
      return new VersionedTransaction(message);
    };

    const baseVerifyInput = (transaction: VersionedTransaction) => ({
      transaction,
      wallet: WALLET.publicKey,
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      inAmountAtomic: 1_000_000n,
      minimumOutAmountAtomic: 1_000_000n,
      maxPriorityFeeLamports: 500_000,
      maxComputeUnitPriceMicroLamports: 500_000,
      nowMs: NOW_MS,
    });

    const fnv1a64 = (bytes: Uint8Array): bigint => {
      let hash = 0xcbf29ce484222325n;
      const prime = 0x100000001b3n;
      const mask = (1n << 64n) - 1n;
      for (const byte of bytes) {
        hash = ((hash ^ BigInt(byte)) * prime) & mask;
      }
      return hash;
    };

    it("jupiter_v2_net_out matches computeJupiterV2NetOutputBreakdown netOutAtomic", () => {
      const vectors = [
        { gross: 6_666_666_667n, feeBps: 0, extra: 0n, priority: 5_000n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 500n, priority: 1_000n, landing: 500_000 },
        { gross: 10_000n, feeBps: 1, extra: 0n, priority: 0n, landing: 250_000 },
        { gross: 1_234_567n, feeBps: 25, extra: 1_000n, priority: 2_000n, landing: 750_000 },
        { gross: 0n, feeBps: 100, extra: 100n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 10_000, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 10_001, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 20_000n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 0n, landing: 0 },
        { gross: 10_000n, feeBps: 0, extra: 20_000n, priority: 0n, landing: 1_000_000 },
      ] as const;
      for (const v of vectors) {
        const breakdown = computeJupiterV2NetOutputBreakdown(
          {
            outAmount: v.gross,
            feeBps: v.feeBps,
            prioritizationFeeLamports: Number(v.priority),
            outputMint: SOL_MINT,
          },
          {
            priorityFeeLamports: Number(v.priority),
            landingProbability: v.landing / 1_000_000,
            extraFeeOutAtomic: v.extra,
            outputAtomicPerLamport: 1,
          },
        );
        const lean = runLeanNat(
          `K.jupiter_v2_net_out(${v.gross}n, ${v.feeBps}n, ${v.extra}n, ${v.priority}n, ${v.landing}n)`,
        );
        expect(
          lean,
          `gross=${v.gross.toString()} fee=${v.feeBps} extra=${v.extra.toString()} priority=${v.priority.toString()} landing=${v.landing}`,
        ).toBe(breakdown.netOutAtomic);
      }

      // Fee and priority-fee monotonicity (kernel laws: fee/priority increase can
      // never increase net out; tie or lower net never prefers V2).
      const feeLo = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 0n, 1000000n)");
      const feeHi = runLeanNat("K.jupiter_v2_net_out(1000000n, 250n, 0n, 0n, 1000000n)");
      expect(feeHi <= feeLo).toBe(true);
      const prioLo = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 100n, 1000000n)");
      const prioHi = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 5000n, 1000000n)");
      expect(prioHi <= prioLo).toBe(true);
    });

    // oxlint-disable-next-line complexity -- exhaustive mode × fail-closed gate table.
    it("jupiter_v2_route_select matches compare + resolveJupiterV2ModeRoute fail-closed table", () => {
      const modeCode = (mode: string): number =>
        mode === "off"
          ? 0
          : mode === "shadow"
            ? 1
            : mode === "canary"
              ? 2
              : mode === "live"
                ? 3
                : 4;
      const actionCode = (decision: ReturnType<typeof resolveJupiterV2ModeRoute>): number => {
        switch (decision) {
          case "v1":
            return 0;
          case "fallback-v1":
            return 1;
          case "shadow":
            return 2;
          case "v2-live":
            return 3;
        }
      };
      const modes = ["off", "shadow", "canary", "live", "unknown"] as const;
      for (const mode of modes) {
        for (const quoteAvailable of [false, true]) {
          for (const verificationOk of [false, true]) {
            for (const feeKnown of [false, true]) {
              for (const expiryOk of [false, true]) {
                for (const improvesV1 of [false, true]) {
                  const baseQuote = {
                    inputMint: USDC_MINT,
                    outputMint: SOL_MINT,
                    inAmount: "1000000",
                    outAmount: improvesV1 ? "1100000" : "1000000",
                    otherAmountThreshold: "1000",
                    slippageBps: 10,
                    prioritizationFeeLamports: 0,
                    priceImpactBps: 0,
                    expireAt: expiryOk ? "2099-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z",
                  };
                  const quoteWithFee = feeKnown ? { ...baseQuote, feeBps: 0 } : baseQuote;
                  const quote = quoteAvailable ? quoteWithFee : null;
                  const verification = verificationOk
                    ? { ok: true, violations: [] }
                    : {
                        ok: false,
                        violations: [{ code: "disallowed_program", message: "test" }],
                      };
                  const comparison = compareV2AgainstV1Route(
                    quote,
                    { outAmountAtomic: 1_000_000n },
                    {
                      nowMs: NOW_MS,
                      verification,
                      maxPriorityFeeLamports: 500_000,
                      maxSlippageBps: 50,
                      maxPriceImpactBps: 100,
                    },
                  );
                  const route = resolveJupiterV2ModeRoute({
                    mode,
                    quoteAvailable,
                    verificationOk,
                    improvesV1: comparison.decision === "v2",
                  });
                  const lean = runLeanNat(
                    `K.jupiter_v2_route_select(${modeCode(mode)}n, ${boolLit(quoteAvailable)}, ${boolLit(verificationOk)}, ${boolLit(feeKnown)}, ${boolLit(expiryOk)}, ${boolLit(improvesV1)})`,
                  );
                  expect(
                    Number(lean),
                    `mode=${mode} available=${String(quoteAvailable)} verified=${String(verificationOk)} feeKnown=${String(feeKnown)} expiryOk=${String(expiryOk)} improves=${String(improvesV1)}`,
                  ).toBe(actionCode(route));
                }
              }
            }
          }
        }
      }
    });

    it("jupiter_v2_prefers_v2 matches compareV2AgainstV1Route net-output preference", () => {
      const tsPrefersV2 = (v2Net: bigint, v1Net: bigint, minImprovementBps: number): boolean => {
        const result = compareV2AgainstV1Route(
          {
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            inAmount: 1_000n,
            outAmount: v2Net,
            otherAmountThreshold: 1n,
            slippageBps: 10,
            feeBps: 0,
            prioritizationFeeLamports: 0,
            priceImpactBps: 0,
            expireAt: "2099-01-01T00:00:00.000Z",
          },
          v1Net > 0n ? { outAmountAtomic: v1Net } : { outAmountAtomic: 1n },
          {
            nowMs: NOW_MS,
            verification: { ok: true, violations: [] },
            maxPriorityFeeLamports: 500_000,
            maxSlippageBps: 50,
            maxPriceImpactBps: 100,
            minImprovementBps,
            v1PriorityFeeLamports: v1Net > 0n ? 0 : 1,
          },
        );
        return result.decision === "v2";
      };
      const vectors = [
        [1100n, 1000n, 0],
        [1100n, 1100n, 0],
        [1000n, 1100n, 0],
        [1100n, 1000n, 1000],
        [1101n, 1000n, 1000],
        [1099n, 1000n, 1000],
        [101n, 100n, 99],
        [100n, 100n, 100],
        [1n, 0n, 0],
        [100n, 0n, 0],
        [5000n, 5000n, 1],
        [1_000_001n, 1_000_000n, 0],
      ] as const;
      for (const [v2Net, v1Net, minBps] of vectors) {
        const expected = tsPrefersV2(v2Net, v1Net, minBps);
        const lean = runLeanBool(`K.jupiter_v2_prefers_v2(${v2Net}n, ${v1Net}n, ${minBps}n)`);
        expect(lean, `v2=${v2Net.toString()} v1=${v1Net.toString()} minBps=${minBps}`).toBe(
          expected,
        );
      }
    });

    it("jupiter_v2 fee-cap gates match verifyJupiterV2Transaction (V1 ComputeBudget rejection + legacy cap)", () => {
      const feeCapCodes = new Set([
        "priority_fee_exceeded",
        "compute_budget_invalid",
        "compute_unit_price_exceeded",
      ]);
      const instructionValidityCodes = new Set([
        "compute_budget_invalid",
        "compute_unit_price_exceeded",
      ]);
      const tsFeeCapOk = (result: ReturnType<typeof verifyJupiterV2Transaction>): boolean =>
        !result.violations.some((violation) => feeCapCodes.has(violation.code));

      const validConfig: TransactionConfig = {
        computeUnitLimit: 200_000,
        heapSize: null,
        loadedAccountsDataSizeLimit: null,
        priorityFee: 5_000,
      };
      const v1Vectors: ReadonlyArray<{
        readonly label: string;
        readonly instructions: ReadonlyArray<TransactionInstruction>;
        readonly config: TransactionConfig;
        readonly configFeeOk: boolean;
        readonly expectedInstructionsValid: boolean;
        readonly expectedAccepted: boolean;
      }> = [
        {
          label: "v1-valid-config",
          instructions: [swapInstruction()],
          config: validConfig,
          configFeeOk: true,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v1-priority-over-cap",
          instructions: [swapInstruction()],
          config: { ...validConfig, priorityFee: 600_000 },
          configFeeOk: false,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
        {
          label: "v1-invalid-compute-limit",
          instructions: [swapInstruction()],
          config: { ...validConfig, computeUnitLimit: 2_000_000 },
          configFeeOk: false,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v1-hostile-compute-budget-instruction",
          instructions: [
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000n }),
            swapInstruction(),
          ],
          config: { ...validConfig, priorityFee: 0 },
          configFeeOk: true,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
      ];
      for (const v of v1Vectors) {
        const hasComputeBudgetInstruction = v.instructions.some((instruction) =>
          instruction.programId.equals(ComputeBudgetProgram.programId),
        );
        const result = verifyJupiterV2Transaction({
          ...baseVerifyInput(buildV1(v.instructions, v.config)),
        });
        const actualInstructionsValid = !result.violations.some((violation) =>
          instructionValidityCodes.has(violation.code),
        );
        expect(actualInstructionsValid, `${v.label} instructionsValid`).toBe(
          v.expectedInstructionsValid,
        );
        expect(result.ok, `${v.label} accepted`).toBe(v.expectedAccepted);
        expect(tsFeeCapOk(result), `${v.label} feeCapOk`).toBe(v.expectedAccepted);
        const kernelV1 = runLeanBool(
          `K.jupiter_v2_v1_fee_cap_ok(${boolLit(v.configFeeOk)}, ${boolLit(hasComputeBudgetInstruction)})`,
        );
        expect(kernelV1, v.label).toBe(v.expectedAccepted);
        const kernelUnified = runLeanBool(
          `K.jupiter_v2_fee_cap_ok(True{}, ${boolLit(v.configFeeOk)}, ${boolLit(hasComputeBudgetInstruction)}, ${boolLit(v.expectedInstructionsValid)}, 0n, 0n, 0n)`,
        );
        expect(kernelUnified, v.label).toBe(v.expectedAccepted);
      }

      const legacyVectors: ReadonlyArray<{
        readonly label: string;
        readonly instructions: ReadonlyArray<TransactionInstruction>;
        readonly maxFeeLamports: number;
        readonly maxUnitPrice: number;
        readonly effectiveLimit: number;
        readonly maxPrice: number;
        readonly expectedInstructionsValid: boolean;
        readonly expectedAccepted: boolean;
      }> = [
        {
          label: "v0-valid",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 1_000,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v0-total-priority-fee-over-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 2_000_000,
          effectiveLimit: 1_000_000,
          maxPrice: 1_000_000,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
        {
          label: "v0-unit-price-over-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 1_000_000,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v0-duplicate-limit-instructions",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 400_000,
          maxPrice: 1_000,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v0-exact-fee-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 100_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 500_000,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v0-one-below-fee-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 99_999,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 500_000,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
      ];
      for (const v of legacyVectors) {
        const result = verifyJupiterV2Transaction({
          ...baseVerifyInput(buildV0(v.instructions)),
          maxPriorityFeeLamports: v.maxFeeLamports,
          maxComputeUnitPriceMicroLamports: v.maxUnitPrice,
        });
        const actualInstructionsValid = !result.violations.some((violation) =>
          instructionValidityCodes.has(violation.code),
        );
        expect(actualInstructionsValid, `${v.label} instructionsValid`).toBe(
          v.expectedInstructionsValid,
        );
        expect(result.ok, `${v.label} accepted`).toBe(v.expectedAccepted);
        expect(tsFeeCapOk(result), `${v.label} feeCapOk`).toBe(v.expectedAccepted);
        const kernelLegacy = runLeanBool(
          `K.jupiter_v2_legacy_fee_cap_ok(${boolLit(v.expectedInstructionsValid)}, ${v.effectiveLimit}n, ${v.maxPrice}n, ${v.maxFeeLamports}n)`,
        );
        expect(kernelLegacy, v.label).toBe(v.expectedAccepted);
        const kernelUnified = runLeanBool(
          `K.jupiter_v2_fee_cap_ok(False{}, True{}, False{}, ${boolLit(v.expectedInstructionsValid)}, ${v.effectiveLimit}n, ${v.maxPrice}n, ${v.maxFeeLamports}n)`,
        );
        expect(kernelUnified, v.label).toBe(v.expectedAccepted);
      }
    });

    // oxlint-disable-next-line complexity -- original/mutated × router × mode × signed matrix.
    it("jupiter_v2 RFQ immutability + submit gate match verify/assertRfqTransactionUnmodified", () => {
      const original = buildV0([swapInstruction()]);
      const originalBase64 = Buffer.from(original.serialize()).toString("base64");
      const signed = new VersionedTransaction(original.message);
      signed.sign([WALLET]);
      const mutated = buildV0([
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: WALLET.publicKey, isSigner: true, isWritable: true }],
          data: Buffer.from([9, 9, 9]),
        }),
      ]);

      expect(() => assertRfqTransactionUnmodified(originalBase64, signed)).not.toThrow();
      let thrown: unknown;
      try {
        assertRfqTransactionUnmodified(originalBase64, mutated);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(JupiterV2VerificationError);
      const thrownCodes =
        thrown instanceof JupiterV2VerificationError
          ? thrown.violations.map((violation) => violation.code)
          : [];
      expect(thrownCodes).toEqual(["rfq_transaction_modified"]);

      const originalDigest = fnv1a64(original.message.serialize());
      const signedDigest = fnv1a64(signed.message.serialize());
      const mutatedDigest = fnv1a64(mutated.message.serialize());
      expect(signedDigest).toBe(originalDigest);
      expect(mutatedDigest).not.toBe(originalDigest);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${originalDigest}n)`),
      ).toBe(true);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${signedDigest}n)`),
      ).toBe(true);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${mutatedDigest}n)`),
      ).toBe(false);
      expect(
        runLeanBool("K.jupiter_v2_rfq_submit_ok(3n, True{}, True{}, True{}, 111n, 222n)"),
      ).toBe(false);

      const mutatedVerify = verifyJupiterV2Transaction({
        ...baseVerifyInput(mutated),
        router: "jupiterz",
        originalOrderTransactionBase64: originalBase64,
      });
      expect(mutatedVerify.ok).toBe(false);
      expect(
        mutatedVerify.violations.some((violation) => violation.code === "rfq_transaction_modified"),
      ).toBe(true);
      const originalVerify = verifyJupiterV2Transaction({
        ...baseVerifyInput(signed),
        router: "jupiterz",
        originalOrderTransactionBase64: originalBase64,
      });
      expect(originalVerify.ok).toBe(true);

      const candidateCases: ReadonlyArray<{
        readonly label: string;
        readonly tx: VersionedTransaction;
        readonly router: string;
        readonly original: string | undefined;
        readonly requiresImmutability: boolean;
      }> = [
        {
          label: "rfq-original",
          tx: signed,
          router: "jupiterz",
          original: originalBase64,
          requiresImmutability: true,
        },
        {
          label: "rfq-mutated",
          tx: mutated,
          router: "jupiterz",
          original: originalBase64,
          requiresImmutability: true,
        },
        {
          label: "non-rfq-mutated-no-original",
          tx: mutated,
          router: "metis",
          original: undefined,
          requiresImmutability: false,
        },
        {
          label: "non-rfq-mutated-with-original",
          tx: mutated,
          router: "metis",
          original: originalBase64,
          requiresImmutability: false,
        },
        {
          label: "rfq-original-without-verification-source",
          tx: signed,
          router: "jupiterz",
          original: undefined,
          requiresImmutability: true,
        },
      ];
      const modeCode = (mode: string): number =>
        mode === "off"
          ? 0
          : mode === "shadow"
            ? 1
            : mode === "canary"
              ? 2
              : mode === "live"
                ? 3
                : 4;
      for (const c of candidateCases) {
        const verifyBase = { ...baseVerifyInput(c.tx), router: c.router };
        const verifyResult =
          c.original === undefined
            ? verifyJupiterV2Transaction(verifyBase)
            : verifyJupiterV2Transaction({
                ...verifyBase,
                originalOrderTransactionBase64: c.original,
              });
        const candidateDigest = fnv1a64(c.tx.message.serialize());
        for (const mode of ["off", "shadow", "canary", "live", "unknown"] as const) {
          for (const signedFlag of [false, true]) {
            const expected =
              mode === "live" &&
              signedFlag &&
              verifyResult.ok &&
              (!c.requiresImmutability || originalDigest === candidateDigest);
            const lean = runLeanBool(
              `K.jupiter_v2_rfq_submit_ok(${modeCode(mode)}n, ${boolLit(c.requiresImmutability)}, ${boolLit(signedFlag)}, ${boolLit(verifyResult.ok)}, ${originalDigest}n, ${candidateDigest}n)`,
            );
            expect(
              lean,
              `${c.label} mode=${mode} signed=${String(signedFlag)} verified=${String(verifyResult.ok)}`,
            ).toBe(expected);
          }
        }
      }
    });
  },
);

describeIf("lean parity marketplace config packs + copy-signal v2 (#500)", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 1_800_000_000_000;
  const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
  const FEED_ID = "sol-runner-feed";
  const keys = generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const ACTIONS = ["ENTER", "HOLD", "REBALANCE", "EXIT"] as const;
  const ACTION_CODES: Readonly<Record<(typeof ACTIONS)[number], number>> = {
    ENTER: 1,
    HOLD: 2,
    REBALANCE: 3,
    EXIT: 4,
  };
  const actionCode = (action: (typeof ACTIONS)[number] | null): number =>
    action === null ? 0 : ACTION_CODES[action];
  const payload = (overrides: Partial<CopySignalV2Payload> = {}): CopySignalV2Payload => ({
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq: 1,
    creatorHandle: "@alice",
    creatorWallet: WALLET,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    ...overrides,
  });
  const signed = (overrides: Partial<CopySignalV2Payload> = {}) =>
    signCopySignalV2(payload(overrides), keys.privateKey);

  it("copy_signal_v2_effective_cap matches compileFollowerCopySignalV2 cap scaling", async () => {
    for (const localCapUsd of [300, 500]) {
      for (const weight of [0.01, 0.25, 0.5, 1]) {
        const verdict = verifyCopySignalV2(signed({ weight }), {
          nowMs: NOW,
          publicKeyPem,
        });
        expect(verdict.ok).toBe(true);
        const candidate = await compileFollowerCopySignalV2(verdict, {
          localMaxEntrySizeUsd: localCapUsd,
          localExit: false,
          nowMs: NOW,
          publicKeyPem,
        });
        expect(candidate.action).toBe("ENTER");
        const weightBps = Math.round(weight * 10000);
        const localCapC = Math.round(localCapUsd * 100);
        const lean = runLeanNat(
          `K.copy_signal_v2_effective_cap(True{}, ${localCapC}n, ${weightBps}n)`,
        );
        expect(Number(lean), `cap=${localCapUsd} weight=${weight}`).toBe(
          Math.round(candidate.effectiveCapUsd * 100),
        );
        expect(Number(lean)).toBeLessThanOrEqual(localCapC);
      }
    }

    for (const badWeight of [0, 1.5]) {
      const candidate = await compileFollowerCopySignalV2(
        { ...signed(), weight: badWeight },
        {
          localMaxEntrySizeUsd: 500,
          localExit: false,
          nowMs: NOW,
          publicKeyPem,
        },
      );
      expect(candidate.action).toBeNull();
      expect(candidate.effectiveCapUsd).toBe(0);
      const weightBps = Math.round(badWeight * 10000);
      expect(
        Number(runLeanNat(`K.copy_signal_v2_effective_cap(True{}, 50000n, ${weightBps}n)`)),
      ).toBe(0);
    }

    const unverified = await compileFollowerCopySignalV2(
      { ...signed(), confidence: 0.5 },
      {
        localMaxEntrySizeUsd: 500,
        localExit: false,
        nowMs: NOW,
        publicKeyPem,
      },
    );
    expect(unverified.action).toBeNull();
    expect(unverified.effectiveCapUsd).toBe(0);
    expect(Number(runLeanNat("K.copy_signal_v2_effective_cap(False{}, 50000n, 5000n)"))).toBe(0);
  });

  it("copy_signal_v2_follower_action matches compileFollowerCopySignalV2 sovereignty/fail-open", async () => {
    for (const action of ACTIONS) {
      const verdict = verifyCopySignalV2(signed({ action }), {
        nowMs: NOW,
        publicKeyPem,
      });
      expect(verdict.ok).toBe(true);
      for (const localExit of [false, true]) {
        const candidate = await compileFollowerCopySignalV2(verdict, {
          localMaxEntrySizeUsd: 500,
          localExit,
          nowMs: NOW,
          publicKeyPem,
        });
        const lean = runLeanNat(
          `K.copy_signal_v2_follower_action(${boolLit(localExit)}, True{}, ${ACTION_CODES[action]}n)`,
        );
        expect(Number(lean), `localExit=${String(localExit)} action=${action}`).toBe(
          actionCode(candidate.action),
        );
        if (localExit) expect(candidate.action).toBe("EXIT");
      }
    }

    const invalidInputs: ReadonlyArray<{ label: string; input: FollowerCopySignalV2Input }> = [
      {
        label: "expired",
        input: {
          ok: true,
          envelope: signed({ observedAt: NOW - 120_000, expiresAt: NOW - 1_000 }),
        },
      },
      {
        label: "replayed",
        input: { ok: false, code: "replay_or_out_of_order", reason: "replayed" },
      },
      {
        label: "unverified",
        input: { ...signed(), confidence: 0.99 },
      },
    ];
    for (const { label, input } of invalidInputs) {
      for (const localExit of [false, true]) {
        const candidate = await compileFollowerCopySignalV2(input, {
          localMaxEntrySizeUsd: 500,
          localExit,
          nowMs: NOW,
          publicKeyPem,
        });
        const lean = runLeanNat(
          `K.copy_signal_v2_follower_action(${boolLit(localExit)}, False{}, 4n)`,
        );
        expect(Number(lean), `${label} localExit=${String(localExit)}`).toBe(
          actionCode(candidate.action),
        );
        expect(candidate.action).toBe(localExit ? "EXIT" : null);
      }
    }
  });

  it("config_pack_install_ok matches pack acceptance and forced PAPER_TRADING", () => {
    const base: Omit<ConfigPackInput, "profileToml"> = {
      packId: "sol-runner-conservative",
      version: "1.0.0",
      title: "Conservative SOL runner",
      creatorHandle: "@alice",
      minEngineVersion: "0.8.0",
      createdAt: "2026-12-20T00:00:00.000Z",
    };
    const profile = "SCAN_INTERVAL_MS = 60000\nMAX_OPEN_POSITIONS = 4\n";
    const cases = [
      {
        label: "clean",
        forbidden: false,
        nonpaper: false,
        paperFalse: false,
        profileToml: profile,
      },
      {
        label: "forbidden-key",
        forbidden: true,
        nonpaper: false,
        paperFalse: false,
        profileToml: `${profile}WALLET_PRIVATE_KEY = "secret"\n`,
      },
      {
        label: "nonpaper-token-mode",
        forbidden: false,
        nonpaper: true,
        paperFalse: false,
        profileToml: `${profile}AUTONOMOUS_TOKEN_MODE = "live"\n`,
      },
      {
        label: "paper-trading-false",
        forbidden: false,
        nonpaper: false,
        paperFalse: true,
        profileToml: `${profile}PAPER_TRADING = false\n`,
      },
    ] as const;

    for (const c of cases) {
      let accepted = false;
      let forcedPaper: string | null = null;
      try {
        const built = buildConfigPack({ ...base, profileToml: c.profileToml }, keys.privateKey);
        accepted = true;
        const installToml = preparePackInstallToml(built);
        forcedPaper = parseConfigTomlText(installToml).values.get("PAPER_TRADING") ?? null;
      } catch {
        accepted = false;
      }
      if (accepted) expect(forcedPaper, c.label).toBe("true");
      if (c.paperFalse) {
        const rawForced = parseConfigTomlText(preparePackInstallToml(c.profileToml));
        expect(rawForced.values.get("PAPER_TRADING"), c.label).toBe("true");
      }
      const lean = runLeanText(
        `K.config_pack_install_ok(${boolLit(c.forbidden)}, ${boolLit(c.nonpaper)}, ${boolLit(c.paperFalse)})`,
      );
      expect(lean, c.label).toBe(`${accepted}:true`);
    }
  });

  it("blizz_verdict_disqualifies + blizz_boost_included match the Blood kernel helpers", async () => {
    const verdictCodes: ReadonlyArray<{
      readonly label: string;
      readonly verdict: BlizzVerdictCode | null;
      readonly code: number;
    }> = [
      { label: "unknown", verdict: null, code: 0 },
      { label: "copy_small", verdict: "copy_small", code: 1 },
      { label: "copy_buys_set_stops", verdict: "copy_buys_set_stops", code: 2 },
      { label: "watch", verdict: "watch", code: 3 },
      { label: "do_not_copy", verdict: "do_not_copy", code: 4 },
      { label: "no_data", verdict: "no_data", code: 5 },
    ];
    for (const { label, verdict, code } of verdictCodes) {
      expect(runLeanBool(`K.blizz_verdict_disqualifies(${code}n)`), label).toBe(
        await isBlizzDisqualifiedKernel(verdict),
      );
      for (const allowlisted of [false, true]) {
        expect(
          runLeanBool(`K.blizz_boost_included(${boolLit(allowlisted)}, ${code}n)`),
          `${label} allowlisted=${String(allowlisted)}`,
        ).toBe(await blizzBoostIncludedKernel(allowlisted, verdict));
      }
    }
    // Kernel-side unknown codes beyond the enumerated set fail open exactly
    // like the unknown (null) verdict.
    expect(runLeanBool("K.blizz_verdict_disqualifies(99n)")).toBe(
      await isBlizzDisqualifiedKernel(null),
    );
    expect(runLeanBool("K.blizz_boost_included(True{}, 99n)")).toBe(
      await blizzBoostIncludedKernel(true, null),
    );
  });
});

describeIf("lean parity runner dip-entry lifecycle + observation-window floors", () => {
  const bool = (value: boolean): string => (value ? "True{}" : "False{}");

  it("provably_unfilled_single_sided_y matches isProvablyUnfilledSingleSidedY on fill-evidence vectors", () => {
    const vectors = [
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: false,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 1,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 1,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 4882,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 4800,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 500,
        entryY: 500,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 0,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 0,
        liveY: 100,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 10,
        liveY: 90,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 0,
        liveY: 0,
      },
      // Paper ignores live holdings: paperNeverInRange is the paper proof.
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 10,
        liveY: 0,
      },
    ] as const;
    for (const v of vectors) {
      const ts = isProvablyUnfilledSingleSidedY({
        entryAmountXUsd: v.entryX / 100,
        entryAmountYUsd: v.entryY / 100,
        cumulativeFeesClaimedUsd: v.fees / 100,
        cumulativeRewardsClaimedUsd: v.rewards / 100,
        activeBinId: v.active,
        upperBinId: v.upper,
        paperTrading: v.paper,
        paperNeverInRange: v.neverRange,
        liveAmountXAtomic: BigInt(v.liveX),
        liveAmountYAtomic: BigInt(v.liveY),
      });
      const lean = runLeanBool(
        `K.provably_unfilled_single_sided_y(${v.entryX}n, ${v.entryY}n, ${v.fees}n, ${v.rewards}n, ${v.active}n, ${v.upper}n, ${bool(v.paper)}, ${bool(v.neverRange)}, ${v.liveX}n, ${v.liveY}n)`,
      );
      expect(lean, JSON.stringify(v)).toBe(ts);
    }
  });

  it("plan_chase_up_band matches planChaseUpRange on signed Int bin vectors", () => {
    const vectors = [
      { active: 5000, dip: -13, half: 5 },
      { active: -198, dip: -13, half: 5 },
      { active: -17, dip: -25, half: 4 },
      { active: 5000, dip: 0, half: 5 },
      { active: 5000, dip: 10, half: 5 },
      { active: 5000, dip: -5, half: 5 },
      { active: 5000, dip: -13, half: 0 },
      { active: 5000, dip: -13, half: -2 },
      { active: 0, dip: -1, half: 1 },
      { active: 0, dip: -2, half: 1 },
      { active: 10, dip: -100, half: 100 },
      { active: 10, dip: -101, half: 100 },
    ] as const;
    for (const v of vectors) {
      const ts = planChaseUpRange({
        activeBinId: v.active,
        dipOffsetBins: v.dip,
        halfWidthBins: v.half,
      });
      const expected = ts === null ? "none" : `${ts.newLowerBinId}:${ts.newUpperBinId}`;
      const lean = runLeanText(`K.plan_chase_up_band(${v.active}n, ${v.dip}n, ${v.half}n)`);
      expect(lean, JSON.stringify(v)).toBe(expected);
    }
  });

  it("runner_relist_action matches evaluateRunnerRelist 0/1/2 truth table", () => {
    const vectors = [
      { filled: false, paper: true, forceable: true, active: 5010, lower: 4980, upper: 5000 },
      { filled: false, paper: false, forceable: true, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4980, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4990, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 5000, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: true, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: -198, lower: -216, upper: -206 },
      { filled: true, paper: true, forceable: false, active: -198, lower: -216, upper: -206 },
    ] as const;
    for (const v of vectors) {
      const verdict = evaluateRunnerRelist({
        filled: v.filled,
        activeBinId: v.active,
        lowerBinId: v.lower,
        upperBinId: v.upper,
        paperTrading: v.paper,
        legForceableLive: v.forceable,
      });
      const actionable = v.paper || v.forceable;
      const expectedAction = !v.filled
        ? "hold"
        : v.active < v.lower
          ? "dump"
          : v.active > v.upper
            ? actionable
              ? "relist"
              : "blocked-live"
            : "hold";
      const code = expectedAction === "relist" ? 2 : expectedAction === "dump" ? 1 : 0;
      const lean = runLeanNat(
        `K.runner_relist_action(${bool(v.filled)}, ${bool(actionable)}, ${v.active}n, ${v.lower}n, ${v.upper}n)`,
      );
      expect(verdict.action, JSON.stringify(v)).toBe(expectedAction);
      expect(Number(lean), JSON.stringify(v)).toBe(code);
    }
  });

  it("realized_tir_min_tracked_ms + net_bleed_min_age_ms match observation-window floors", () => {
    const tirVectors = [
      { scan: 60000, floor: 900000, hasOverride: false, override: 0 },
      { scan: 600000, floor: 900000, hasOverride: false, override: 43200000 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 0 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 60000 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 43200000 },
      { scan: 600000, floor: 900000, hasOverride: true, override: 43200000 },
      { scan: 0, floor: 0, hasOverride: false, override: 0 },
      { scan: 1000, floor: 0, hasOverride: true, override: 2000 },
      { scan: 1000, floor: 0, hasOverride: true, override: 1000 },
    ] as const;
    for (const v of tirVectors) {
      const ts = resolveRealizedTimeInRangeMinTrackedMs({
        scanIntervalMs: v.scan,
        defaultFloorMs: v.floor,
        overrideMs: v.hasOverride ? v.override : undefined,
      });
      const lean = runLeanNat(
        `K.realized_tir_min_tracked_ms(${v.scan}n, ${v.floor}n, ${bool(v.hasOverride)}, ${v.override}n)`,
      );
      expect(Number(lean), JSON.stringify(v)).toBe(ts);
    }
    expect(DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS).toBe(900000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000 })).toBe(900000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 600000 })).toBe(3000000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000, overrideMs: 0 })).toBe(
      0,
    );
    expect(
      resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000, overrideMs: 43200000 }),
    ).toBe(900000);

    const netAgeVectors = [
      { floor: 900000, hasOverride: false, override: 0 },
      { floor: 900000, hasOverride: true, override: 0 },
      { floor: 900000, hasOverride: true, override: 60000 },
      { floor: 900000, hasOverride: true, override: 43200000 },
      { floor: 0, hasOverride: true, override: 0 },
      { floor: 1000, hasOverride: true, override: 500 },
    ] as const;
    for (const v of netAgeVectors) {
      const ts = resolveNetBleedMinAgeMs(v.hasOverride ? v.override : undefined, v.floor);
      const lean = runLeanNat(
        `K.net_bleed_min_age_ms(${v.floor}n, ${bool(v.hasOverride)}, ${v.override}n)`,
      );
      expect(Number(lean), JSON.stringify(v)).toBe(ts);
    }
    expect(DEFAULT_NET_BLEED_MIN_AGE_MS).toBe(900000);
    expect(resolveNetBleedMinAgeMs(undefined)).toBe(900000);
    expect(resolveNetBleedMinAgeMs(0)).toBe(0);
    expect(resolveNetBleedMinAgeMs(43200000)).toBe(900000);
  });

  it("systemone_promotion_ready matches the frozen systemone fixture incl. 1-vs-29 split", () => {
    for (const v of SYSTEMONE_FIXTURE.floor) {
      const lean = runLeanNat(`K.systemone_cohort_floor(${v.min_samples}n)`);
      expect(Number(lean), v.name).toBe(v.expected_floor);
    }
    for (const v of SYSTEMONE_FIXTURE.promotion) {
      const lean = runLeanBool(
        `K.systemone_promotion_ready(${v.total}n, ${v.high}n, ${v.low}n, ${v.min_samples}n, ` +
          `${bool(v.avg_lift)}, ${bool(v.high_avg_pos)}, ${bool(v.win_rate_nonneg)}, ` +
          `${bool(v.pf_lift)}, ${bool(v.calibration)}, ${bool(v.brier_beats)}, ` +
          `${bool(v.single_provider)})`,
      );
      expect(lean, v.name).toBe(v.expected_ready);
    }
  });

  it("rwa market-hours ENTER-block + EXIT kernels match evaluateRwaMarketHoursGate", () => {
    const rwaMint = "RwaMint1111111111111111111111111111111111111";
    const otherMint = "OtherMint111111111111111111111111111111111111";
    const times = [
      Date.UTC(2026, 0, 15, 15, 0), // Thu 10:00 EST → open
      Date.UTC(2026, 0, 17, 15, 0), // Sat → closed
      Date.UTC(2026, 0, 15, 20, 50), // Thu 15:50 EST → inside 15m pre-close buffer
      Date.UTC(2026, 10, 26, 15, 0), // Thanksgiving (NYSE holiday) → closed
    ] as const;
    for (const enabled of [false, true]) {
      for (const isRwa of [false, true]) {
        for (const nowMs of times) {
          for (const hasOpenPosition of [false, true]) {
            const tokenXMint = isRwa ? rwaMint : otherMint;
            const gate = evaluateRwaMarketHoursGate({
              nowMs,
              tokenXMint,
              tokenYMint: otherMint,
              rwaMints: new Set([rwaMint]),
              enabled,
              preCloseBufferMinutes: 15,
              hasOpenPosition,
            });
            const probe = evaluateRwaMarketHoursGate({
              nowMs,
              tokenXMint: rwaMint,
              tokenYMint: otherMint,
              rwaMints: new Set([rwaMint]),
              enabled: true,
              preCloseBufferMinutes: 15,
              hasOpenPosition: false,
            });
            const marketOpen = !probe.blockEnter;
            const label = JSON.stringify({ enabled, isRwa, nowMs, hasOpenPosition, marketOpen });
            expect(
              runLeanBool(
                `K.rwa_market_hours_blocks_enter(${bool(enabled)}, ${bool(isRwa)}, ${bool(marketOpen)})`,
              ),
              label,
            ).toBe(gate.blockEnter);
            expect(
              runLeanBool(
                `K.rwa_market_hours_exits(${bool(enabled)}, ${bool(isRwa)}, ${bool(marketOpen)}, ${bool(hasOpenPosition)})`,
              ),
              label,
            ).toBe(gate.recommendExit);
          }
        }
      }
    }
  });
});

// ── Anchors for previously unanchored kernels (B1/B5) ────────────────────────
// stats_source_measured/comparable and settlement_retry_state had Lean laws
// but no Main.lean dispatch and no TS parity probe, so TS-side drift was
// invisible; alloc_headroom_c was dispatched but only exercised indirectly
// through alloc_approved_c/size_gate_c composites and had no direct law.
describeIf("lean parity stats-source + settlement-retry + alloc-headroom anchors", () => {
  const anchorBool = (b: boolean): string => (b ? "True{}" : "False{}");

  // Host encoding pinned in Kernels.lean: datapi -> 1, geckoterminal -> 2,
  // every unmeasured source -> 0 (heuristic, and undefined = unknown/legacy).
  // The 0-conflation cannot drift invisibly: isMeasuredStatsSource is false
  // for both heuristic and undefined, comparability requires measured, so
  // every (0, *) pairing is false on both sides (exhaustive below).
  const statsSourceId = (source: StatsSource | undefined): number =>
    source === "datapi" ? 1 : source === "geckoterminal" ? 2 : 0;

  it("stats_source_measured/comparable match isMeasuredStatsSource + hasCompatibleMeasuredStatsSource (all pairings + invalid ids)", () => {
    const sources: ReadonlyArray<StatsSource | undefined> = [
      undefined,
      "heuristic",
      "datapi",
      "geckoterminal",
    ];
    for (const source of sources) {
      expect(
        runLeanBool(`K.stats_source_measured(${statsSourceId(source)}n)`),
        JSON.stringify(source),
      ).toBe(isMeasuredStatsSource(source));
    }
    for (const current of sources) {
      for (const reference of sources) {
        const label = JSON.stringify([current, reference]);
        expect(
          runLeanBool(
            `K.stats_source_comparable(${statsSourceId(current)}n, ${statsSourceId(reference)}n)`,
          ),
          label,
        ).toBe(
          // The kernel encodes the TAG only, so it pins the legacy/providerless
          // branch: an unrecorded producer is compared by tag alone (the
          // producer dimension is pinned by bench/stats-provider-provenance.test.ts).
          hasCompatibleMeasuredStatsSource(
            { source: current, provider: undefined },
            { source: reference, provider: undefined },
          ),
        );
      }
    }
    // Invalid ids (>2) are never emitted by the host encoding, but the kernel
    // fails closed: unmeasured and never comparable, even to itself — the
    // same verdict TS gives heuristic-vs-heuristic.
    for (const invalid of [3, 99]) {
      expect(runLeanBool(`K.stats_source_measured(${invalid}n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(${invalid}n, ${invalid}n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(${invalid}n, 1n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(1n, ${invalid}n)`)).toBe(false);
    }
  });

  it("settlement_retry_state matches retryableJob over every input combo (expiry boundary + signed prepared)", async () => {
    // Kernel labels: 0 terminal, 1 retryable, 2 prepared-no-signature.
    const statusCode = (status: SettlementJobRecord["status"]): number => {
      if (status === "terminal") return 0;
      if (status === "retryable") return 1;
      if (status === "prepared") return 2;
      throw new Error(`unexpected retryableJob status: ${status}`);
    };
    const EXPIRES_AT = 1_000_000;
    const makeJob = (
      status: SettlementJobRecord["status"],
      txSignature: string | null,
    ): SettlementJobRecord => ({
      id: "parity-job",
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      positionId: "pos-1",
      poolAddress: "pool-1",
      tokenMint: "mint-1",
      amountAtomic: "1000",
      destinationAsset: "SOL",
      status,
      attempts: 1,
      nextRetryAt: null,
      txSignature,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
      expiresAt: EXPIRES_AT,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    });
    const transientError = new Error("HTTP 429 too many requests");
    const deterministicError = new Error("insufficient funds for swap");
    expect(isTransientSettlementError(transientError)).toBe(true);
    expect(isTransientSettlementError(deterministicError)).toBe(false);

    // prepared_no_sig=true has exactly one physical realization (prepared +
    // no signature); false is realized by every other shape retryableJob
    // accepts — including a prepared job WITH a signature, which must NOT
    // take the ambiguous branch. Expiry sits on the now >= expiresAt
    // boundary (expired) vs one ms before it (not expired).
    const realizations: ReadonlyArray<{
      readonly preparedNoSig: boolean;
      readonly status: SettlementJobRecord["status"];
      readonly txSignature: string | null;
    }> = [
      { preparedNoSig: true, status: "prepared", txSignature: null },
      { preparedNoSig: false, status: "prepared", txSignature: "sig-1" },
      { preparedNoSig: false, status: "pending", txSignature: null },
      { preparedNoSig: false, status: "retryable", txSignature: null },
    ];
    for (const realization of realizations) {
      for (const transient of [false, true]) {
        for (const expired of [false, true]) {
          const now = expired ? EXPIRES_AT : EXPIRES_AT - 1;
          const result = await retryableJob(
            makeJob(realization.status, realization.txSignature),
            now,
            transient ? transientError : deterministicError,
          );
          const label = JSON.stringify({ ...realization, transient, expired });
          expect(
            runLeanNat(
              `K.settlement_retry_state(${anchorBool(realization.preparedNoSig)}, ${anchorBool(transient)}, ${anchorBool(expired)})`,
            ),
            label,
          ).toBe(BigInt(statusCode(result.status)));
        }
      }
    }
  });

  it("alloc_headroom_c matches max(cap-exposure, 0) directly incl. filled/overfilled caps", () => {
    // [capUsd, exposureUsd] — exact cents; cap<=exposure (filled/overfilled)
    // saturates to 0, zero cap saturates to 0.
    const vectors = [
      [4000, 1000],
      [4000, 3500],
      [4000, 4000],
      [4000, 4500],
      [0, 0],
      [0, 500],
      [4000, 0],
      [0.01, 0.01],
      [0.01, 0.02],
      [250.75, 100.25],
    ] as const;
    for (const [capUsd, exposureUsd] of vectors) {
      const expectedC = Math.max(Math.round(capUsd * 100) - Math.round(exposureUsd * 100), 0);
      // Direct TS anchor: at pct=1 the compound-headroom helper computes
      // Math.max(capUsd - max(exposureUsd, 0), 0) (fee-capture.ts), the same
      // formula risk-service.ts applies to perPoolCapUsd - exposureUsd.
      const tsHeadroomUsd = compoundAllocationHeadroomUsd({
        portfolioValueUsd: capUsd,
        maxPerPoolAllocationPct: 1,
        poolExposureUsd: exposureUsd,
      });
      expect(Math.round(tsHeadroomUsd * 100), JSON.stringify([capUsd, exposureUsd])).toBe(
        expectedC,
      );
      expect(
        Number(
          runLeanNat(
            `K.alloc_headroom_c(${Math.round(capUsd * 100)}n, ${Math.round(exposureUsd * 100)}n)`,
          ),
        ),
        JSON.stringify([capUsd, exposureUsd]),
      ).toBe(Math.round(tsHeadroomUsd * 100));
    }
    // Negative exposure has no Nat form: the host clamps it to 0c.
    expect(
      compoundAllocationHeadroomUsd({
        portfolioValueUsd: 1000,
        maxPerPoolAllocationPct: 1,
        poolExposureUsd: -50,
      }),
    ).toBe(1000);
    expect(Number(runLeanNat("K.alloc_headroom_c(100000n, 0n)"))).toBe(100000);
    // Monotonicity spot-checks on the probe surface (proved generally by
    // alloc_headroom_mono_cap / alloc_headroom_antitone_exposure).
    const headroom = (capC: number, exposureC: number): number =>
      Number(runLeanNat(`K.alloc_headroom_c(${capC}n, ${exposureC}n)`));
    expect(headroom(1000, 500)).toBeLessThanOrEqual(headroom(2000, 500));
    expect(headroom(2000, 500)).toBeGreaterThanOrEqual(headroom(2000, 1500));
    expect(headroom(2000, 2000)).toBe(0);
    expect(headroom(2000, 2500)).toBe(0);
  });
});

describeIf("lean parity launch stale out-of-range no-fee exit", () => {
  const NOW_MS = 1_200_000;
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("launch_stale_no_fee_fires matches launchPositionExit boundary vectors", () => {
    const vectors = [
      {
        label: "disabled threshold",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 0,
        feeCents: 0,
        expected: false,
      },
      {
        label: "in range",
        outOfRange: false,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "just under threshold",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_199_999,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "exact threshold zero fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: true,
      },
      {
        label: "unknown fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: false,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "stale/non-datapi state",
        outOfRange: true,
        feesFresh: false,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "at dust floor",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 1,
        expected: true,
      },
      {
        label: "above dust floor",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 2,
        expected: false,
      },
      {
        label: "healthy fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 500,
        expected: false,
      },
      {
        label: "one-minute threshold met",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 60_000,
        staleMinutes: 1,
        feeCents: 0,
        expected: true,
      },
    ] as const;
    for (const v of vectors) {
      const oorSince = v.outOfRange ? NOW_MS - v.oorAgeMs : null;
      const result = launchPositionExit({
        createdAtMs: 0,
        now: NOW_MS,
        timeboxHours: 6,
        volumeDecayExitPct: 0.1,
        drawdownPct: 0.25,
        currentFees1hUsd: v.feesKnown ? v.feeCents / 100 : null,
        peakFees1hUsd: null,
        currentValueUsd: 100,
        peakValueUsd: 100,
        // The fee/IL exit verdict is supplied by the caller (Blood fee-il
        // kernel); the launch stale-no-fee vectors keep it quiet.
        feeIlExitFires: false,
        staleExitMinutes: v.staleMinutes,
        outOfRangeSinceMs: oorSince,
        feesMeasuredFresh: v.feesFresh,
      });
      const expected = result.exit && result.reason === "stale-no-fee";
      expect(expected, v.label).toBe(v.expected);
      const lean = runLeanBool(
        `K.launch_stale_no_fee_fires(${boolLit(v.outOfRange)}, ${boolLit(v.feesFresh)}, ${boolLit(v.feesKnown)}, ${oorSince ?? 0}n, ${NOW_MS}n, ${v.staleMinutes}n, ${v.feeCents}n)`,
      );
      expect(lean, v.label).toBe(expected);
    }
    expect(LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD).toBe(0.01);
  });
});

// ── Issue #888 Phase 2 config unit kernels vs engine unit modules ──────────
describeIf("lean parity config unit kernels", () => {
  it("volatility price-bps normalization matches binStep=1 vs 100 equivalence and boundaries", async () => {
    const vectors = [
      { name: "zero-price", stddevMilli: 0, binStep: 100, threshold: 0 },
      { name: "zero-stddev-positive-threshold", stddevMilli: 0, binStep: 100, threshold: 5 },
      { name: "equality", stddevMilli: 50_000, binStep: 1, threshold: 50 },
      { name: "below-equality", stddevMilli: 49_999, binStep: 1, threshold: 50 },
      { name: "binstep1-100bps", stddevMilli: 100_000, binStep: 1, threshold: 100 },
      { name: "binstep100-100bps", stddevMilli: 1_000, binStep: 100, threshold: 100 },
      { name: "binstep1-101bps", stddevMilli: 100_000, binStep: 1, threshold: 101 },
      { name: "binstep100-101bps", stddevMilli: 1_000, binStep: 100, threshold: 101 },
      { name: "legacy-5bins-binstep1", stddevMilli: 5_000, binStep: 1, threshold: 500 },
      { name: "legacy-5bins-binstep100", stddevMilli: 5_000, binStep: 100, threshold: 500 },
    ];
    for (const v of vectors) {
      const expectedPrice = volatilityPriceBpsMilli(v.stddevMilli, v.binStep);
      expect(expectedPrice, v.name).not.toBeNull();
      expect(
        Number(runLeanNat(`K.volatility_price_bps_milli(${v.stddevMilli}n, ${v.binStep}n)`)),
        v.name,
      ).toBe(expectedPrice);
      const expectedHigh = isHighVolatilityPriceBpsMilli(v.stddevMilli, v.binStep, v.threshold);
      expect(
        runLeanBool(
          `K.is_high_volatility_price_bps(${v.stddevMilli}n, ${v.binStep}n, ${v.threshold}n)`,
        ),
        v.name,
      ).toBe(expectedHigh);
    }
    // Bin-step 1 with 100-bin stddev and bin-step 100 with 1-bin stddev agree.
    expect(await isHighVolatilityPriceBps(100, 1, 100), "binstep1-100-bin-equivalence").toBe(true);
    expect(await isHighVolatilityPriceBps(1, 100, 100), "binstep100-1-bin-equivalence").toBe(true);
    expect(await binVolatilityPriceBps(100, 1)).toBe(100);
    expect(await binVolatilityPriceBps(1, 100)).toBe(100);
    expect(
      await isHighVolatilityForPool({ stddevBins: 100, binStep: 1, volatilityExitPriceBps: 100 }),
    ).toBe(true);
    expect(
      await isHighVolatilityForPool({ stddevBins: 1, binStep: 100, volatilityExitPriceBps: 100 }),
    ).toBe(true);
    expect(
      await isHighVolatilityForPool({
        stddevBins: 1,
        binStep: 100,
        volatilityExitPriceBps: 100,
        volatilityExitStddev: 5,
      }),
      "explicit legacy override keeps raw-bin semantics",
    ).toBe(false);
  });

  it("effective cycle windows match wall-clock derivation, 2-cycle floor, and legacy override", async () => {
    const vectors: ReadonlyArray<readonly [number, number]> = [
      [0, 600_000],
      [0, 0],
      [1, 600_000],
      [1, 0],
      [600_000, 600_000],
      [1_200_000, 600_000],
      [1_800_000, 600_000],
      [2_400_000, 600_000],
      [6_000_000, 600_000],
      [1_200_000, 60_000],
      [1_800_000, 10_000],
      [6_000_000, 10_000],
      [1_200_000, 1_800_000],
      [600_000, 1],
      [86_400_000, 3_600_000],
    ];
    for (const [durationMs, cycleMs] of vectors) {
      const expected = effectiveCyclesForDuration(durationMs, cycleMs);
      expect(
        Number(runLeanNat(`K.effective_cycles_for_duration(${durationMs}n, ${cycleMs}n)`)),
        `${durationMs}/${cycleMs}`,
      ).toBe(expected);
    }
    // Default durations preserve the legacy cycle defaults at the default cadence.
    const trailing = cycleKnobDefinition("trailingStopConfirm");
    const derivedDefault = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 2,
      legacyProvided: false,
      scanIntervalMs: 600_000,
    });
    expect(derivedDefault.effectiveCycles).toBe(2);
    expect(derivedDefault.durationSource).toBe("default");
    const fasterCadence = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 2,
      legacyProvided: false,
      scanIntervalMs: 60_000,
    });
    expect(fasterCadence.effectiveCycles).toBe(20);
    const legacyOverride = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 1,
      legacyProvided: true,
      scanIntervalMs: 60_000,
    });
    expect(legacyOverride.effectiveCycles).toBe(1);
    expect(legacyOverride.durationSource).toBe("legacy-cycles");
  });
});

// ── W13 profitability kernels: falling-knife hysteresis, below-spot BidAsk
// bounds and TA-exhaustion relative profit floor ───────────────────────────
describeIf("lean parity W13 profitability kernels", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  interface FallingKnifeScenario {
    readonly hasNonMajor: boolean;
    readonly driftKnown: boolean;
    readonly changeKnown: boolean;
    readonly hasLastTrip: boolean;
    readonly lastTripAtMs: number;
    readonly nowMs: number;
    readonly cooldownMs: number;
  }

  const bit = (value: boolean): string => (value ? "1" : "0");
  const fallingKnifeModeCode = (mode: "none" | "fresh" | "active"): number => {
    if (mode === "fresh") return 1;
    if (mode === "active") return 2;
    return 0;
  };
  const optNatText = (value: number | null): string => {
    if (value === null) return "none";
    return String(value);
  };

  function checkFallingKnifeVector(
    dropBps: number,
    hystBps: number,
    changeBps: number,
    scenario: FallingKnifeScenario,
  ): void {
    const recovery = Math.max(dropBps - hystBps, 0);
    const label = `d${dropBps}-h${hystBps}-c${changeBps}-nm${bit(scenario.hasNonMajor)}-dk${bit(scenario.driftKnown)}-ck${bit(scenario.changeKnown)}-lt${bit(scenario.hasLastTrip)}-now${scenario.nowMs}`;
    const verdict = evaluateFallingKnifeHysteresis({
      driftKnown: scenario.driftKnown,
      changePct: scenario.changeKnown ? changeBps / 10_000 : null,
      hasNonMajorLeg: scenario.hasNonMajor,
      dropFloorPct: dropBps / 10_000,
      hysteresisPct: hystBps / 10_000,
      cooldownMs: scenario.cooldownMs,
      nowMs: scenario.nowMs,
      lastTripAtMs: scenario.hasLastTrip ? scenario.lastTripAtMs : undefined,
    });
    const args = `${boolLit(scenario.hasNonMajor)}, ${boolLit(scenario.driftKnown)}, ${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n, ${boolLit(scenario.hasLastTrip)}, ${scenario.lastTripAtMs}n, ${scenario.nowMs}n, ${scenario.cooldownMs}n`;
    expect(Number(runLeanNat(`K.falling_knife_mode(${args})`)), label).toBe(
      fallingKnifeModeCode(verdict.mode),
    );
    expect(runLeanBool(`K.falling_knife_blocked(${args})`), label).toBe(verdict.blocked);
    expect(
      runLeanBool(
        `K.falling_knife_recovered(${boolLit(scenario.hasNonMajor)}, ${boolLit(scenario.hasLastTrip)}, ${scenario.lastTripAtMs}n, ${scenario.nowMs}n, ${scenario.cooldownMs}n, ${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n)`,
      ),
      label,
    ).toBe(verdict.recovered);
    expect(runLeanText(`K.falling_knife_tripped_at(${args})`), label).toBe(
      optNatText(verdict.trippedAtMs),
    );
    expect(
      Number(runLeanNat(`K.falling_knife_recovery_floor_bps(${dropBps}n, ${hystBps}n)`)),
      label,
    ).toBe(recovery);
    expect(
      runLeanBool(
        `K.falling_knife_change_recovered(${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n)`,
      ),
      label,
    ).toBe(scenario.changeKnown && changeBps > -recovery);
  }

  it("falling-knife hysteresis matches evaluateFallingKnifeHysteresis on integer bps", () => {
    const T0 = 1_000_000_000;
    const COOLDOWN = 1_800_000;
    const pairs = [
      [2_500, 500],
      [2_500, 0],
      [3_000, 500],
      [5_000, 1_000],
    ] as const;
    const scenarios: ReadonlyArray<FallingKnifeScenario> = [
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: false,
        lastTripAtMs: 0,
        nowMs: T0,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + COOLDOWN,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: true,
        changeKnown: true,
        hasLastTrip: false,
        lastTripAtMs: 0,
        nowMs: T0,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: false,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: false,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
    ];
    for (const [dropBps, hystBps] of pairs) {
      const recovery = Math.max(dropBps - hystBps, 0);
      const changes = [-recovery - 1, -recovery, -recovery + 1, -dropBps - 1, 0, 100];
      for (const changeBps of changes) {
        for (const scenario of scenarios) {
          checkFallingKnifeVector(dropBps, hystBps, changeBps, scenario);
        }
      }
    }
  });

  it("normal-bidask eligibility and bin bounds match resolveNormalBelowSpotBidAskPlan", () => {
    const vectors = [
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: -450,
        binStepMilli: 100_000,
        dipPctMicros: 120_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 0,
        binStepMilli: 250_000,
        dipPctMicros: 250_000,
        halfWidthBins: 99,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 1_000,
        dipPctMicros: 1_000,
        halfWidthBins: 1,
        maxBins: 2,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 500_000,
        halfWidthBins: 120,
        maxBins: 140,
      },
      {
        enabled: false,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: true,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 0,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 0,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 1_000_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 0,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 1,
      },
    ] as const;
    for (const v of vectors) {
      const label = `e${v.enabled ? 1 : 0}-m${v.isMajor ? 1 : 0}-a${v.activeBinId}-bs${v.binStepMilli}-dip${v.dipPctMicros}-hw${v.halfWidthBins}-mb${v.maxBins}`;
      const binStep = v.binStepMilli / 1_000;
      const dipOffsetPct = v.dipPctMicros / 1_000_000;
      const rawDip = Math.abs(dipOffsetBinsForPct(binStep, dipOffsetPct));
      const dipOffsetBins = Math.max(1, Number.isFinite(rawDip) ? rawDip : 1);
      const plan = resolveNormalBelowSpotBidAskPlan({
        activeBinId: v.activeBinId,
        binStep,
        halfWidthBins: v.halfWidthBins,
        dipOffsetPct,
        maxBins: v.maxBins,
        minBandBins: 60,
        isMajor: v.isMajor,
        enabled: v.enabled,
      });
      expect(
        runLeanBool(
          `K.normal_bidask_eligible(${boolLit(v.enabled)}, ${boolLit(v.isMajor)}, ${v.binStepMilli}n, ${v.dipPctMicros}n, ${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
        ),
        label,
      ).toBe(plan !== null);
      const maxBand = Math.max(v.maxBins - 1, 0);
      const floorBand = Math.min(60, maxBand);
      const fullSpan = 2 * v.halfWidthBins + 1;
      const expectedBand = Math.min(
        Math.max(fullSpan - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins, floorBand),
        maxBand,
      );
      expect(
        Number(
          runLeanNat(
            `K.normal_bidask_band_bins(${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
          ),
        ),
        label,
      ).toBe(expectedBand);
      if (plan !== null) {
        expect(
          Number(
            runLeanText(
              `K.normal_bidask_upper_bin(${v.activeBinId}n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
            ),
          ),
          label,
        ).toBe(plan.upperBinId);
        expect(
          Number(
            runLeanText(
              `K.normal_bidask_lower_bin(${v.activeBinId}n, ${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
            ),
          ),
          label,
        ).toBe(plan.lowerBinId);
        expect(plan.upperBinId, label).toBeLessThan(v.activeBinId);
        expect(plan.lowerBinId, label).toBeLessThanOrEqual(plan.upperBinId);
      }
    }
  });

  it("ta-profit-floor relative floor and gate match taExhaustionEffectiveMinNetUsd", () => {
    const floors = [
      [5_000, 0, 100],
      [100_000, 200, 100],
      [5_000, 200, 100],
      [50, 0, 100],
      [49, 0, 100],
      [12_345, 0, 250],
      [0, 77, 100],
      [5_000, 77, 0],
      [1_000_000, 0, 5_000],
    ] as const;
    for (const [deployedCents, minNetUsdCents, minNetBps] of floors) {
      const label = `d${deployedCents}-u${minNetUsdCents}-b${minNetBps}`;
      const pctUsd = taExhaustionEffectiveMinNetUsd(
        { minNetUsd: 0, minNetPct: minNetBps / 10_000 },
        deployedCents / 100,
      );
      const effectiveUsd = taExhaustionEffectiveMinNetUsd(
        { minNetUsd: minNetUsdCents / 100, minNetPct: minNetBps / 10_000 },
        deployedCents / 100,
      );
      const pctCents = Math.round(pctUsd * 100);
      const effectiveCents = Math.round(effectiveUsd * 100);
      expect(
        Number(runLeanNat(`K.ta_min_net_pct_cents(${deployedCents}n, ${minNetBps}n)`)),
        label,
      ).toBe(pctCents);
      expect(
        Number(
          runLeanNat(
            `K.ta_effective_min_net_cents(${deployedCents}n, ${minNetUsdCents}n, ${minNetBps}n)`,
          ),
        ),
        label,
      ).toBe(effectiveCents);
      expect(effectiveCents, label).toBeGreaterThanOrEqual(minNetUsdCents);
      expect(effectiveCents, label).toBeGreaterThanOrEqual(pctCents);
      for (const netMagCents of [
        0,
        Math.max(effectiveCents - 1, 0),
        effectiveCents,
        effectiveCents + 1,
      ]) {
        for (const known of [true, false]) {
          for (const netNeg of [false, true]) {
            const netUsd = known ? (netNeg ? -(netMagCents / 100) : netMagCents / 100) : Number.NaN;
            const expected = taExhaustionPnlGateSatisfied(netUsd, effectiveUsd);
            expect(
              runLeanBool(
                `K.ta_pnl_gate_relative(${boolLit(known)}, ${boolLit(netNeg)}, ${netMagCents}n, ${deployedCents}n, ${minNetUsdCents}n, ${minNetBps}n)`,
              ),
              `${label}-net${netMagCents}-k${known ? 1 : 0}-neg${netNeg ? 1 : 0}`,
            ).toBe(expected);
          }
        }
      }
    }
  });
});

// ── W14 downtrend + micro-cap entry guard and repeated-tremor bounce exit ──
describeIf("lean parity W14 downtrend and tremor kernels", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  function projectBps(value: number | null) {
    const bps = fractionToBps(value);
    return { known: bps !== null, bps: bps ?? 0 };
  }

  function positiveFinite(value: number | null): number | null {
    if (value === null || !Number.isFinite(value) || value <= 0) return null;
    return value;
  }

  it("downtrend-guard chart kernel matches downtrendGuardVerdictBps on thresholds and unknowns", () => {
    const vectors: ReadonlyArray<readonly [boolean, number | null, number | null, number | null]> =
      [
        [true, 0.35, -0.15, null],
        [true, 0.3499, -0.15, null],
        [true, 0.35, -0.1499, null],
        [true, 0.45, -0.18, null],
        [true, null, -0.1, 0.12],
        [true, null, -0.0999, 0.12],
        [true, null, -0.1, 0.1199],
        [true, null, -0.15, 0.12],
        [true, 0.45, -0.18, 0.16],
        [true, null, null, null],
        [true, 0.05, 0.25, 0.08],
        [false, 0.45, -0.18, 0.16],
        [true, 0.35005, -0.15, null],
        [true, 0.34995, -0.15, null],
      ];
    for (const [guardEnabled, drawdownPct, change24hPct, change1hPct] of vectors) {
      const label = `g${guardEnabled ? 1 : 0}-d${String(drawdownPct)}-c24-${String(change24hPct)}-c1-${String(change1hPct)}`;
      const expected = downtrendGuardVerdictBps(
        fractionToBps(drawdownPct),
        fractionToBps(change24hPct),
        fractionToBps(change1hPct),
        guardEnabled,
      );
      const dd = projectBps(drawdownPct);
      const c24 = projectBps(change24hPct);
      const c1 = projectBps(change1hPct);
      const lean = Number(
        runLeanNat(
          `K.downtrend_guard_verdict_bps(${boolLit(guardEnabled)}, ${boolLit(dd.known)}, ${dd.bps}n, ${boolLit(c24.known)}, ${c24.bps}n, ${boolLit(c1.known)}, ${c1.bps}n)`,
        ),
      );
      expect(lean, label).toBe(expected);
    }
    // Integer bps boundary grid (all three inputs known).
    for (const guardEnabled of [true, false]) {
      for (const drawdownBps of [0, 3_499, 3_500, 3_501, 4_500]) {
        for (const change24hBps of [-1_501, -1_500, -1_499, -1_001, -1_000, -999, 0]) {
          for (const change1hBps of [-500, 1_199, 1_200, 1_201, 1_600]) {
            const label = `g${guardEnabled ? 1 : 0}-d${drawdownBps}-c24-${change24hBps}-c1-${change1hBps}`;
            const expected = downtrendGuardVerdictBps(
              drawdownBps,
              change24hBps,
              change1hBps,
              guardEnabled,
            );
            const lean = Number(
              runLeanNat(
                `K.downtrend_guard_verdict_bps(${boolLit(guardEnabled)}, True{}, ${drawdownBps}n, True{}, ${change24hBps}n, True{}, ${change1hBps}n)`,
              ),
            );
            expect(lean, label).toBe(expected);
          }
        }
      }
    }
  });

  it("mcap-floor kernel matches mcapFloorVerdictMicro incl. unknown and non-positive fail-open", () => {
    const micros = [
      -5, 0, 1, 400_000_000_000, 999_999_999_999, 1_000_000_000_000, 1_000_000_000_001,
      5_000_000_000_000,
    ] as const;
    for (const tokenKnown of [true, false]) {
      for (const floorKnown of [true, false]) {
        for (const tokenMicro of micros) {
          for (const floorMicro of micros) {
            const label = `tk${tokenKnown ? 1 : 0}-fk${floorKnown ? 1 : 0}-t${tokenMicro}-f${floorMicro}`;
            const expected = mcapFloorVerdictMicro(
              tokenKnown ? BigInt(tokenMicro) : null,
              floorKnown ? BigInt(floorMicro) : null,
            );
            const lean = Number(
              runLeanNat(
                `K.mcap_floor_verdict_micro(${boolLit(tokenKnown)}, ${tokenMicro}n, ${boolLit(floorKnown)}, ${floorMicro}n)`,
              ),
            );
            expect(lean, label).toBe(expected);
          }
        }
      }
    }
  });

  it("combined guard matches evaluateDowntrendAndMcapGuard on projected inputs", () => {
    const cases: ReadonlyArray<{
      readonly isMajor: boolean;
      readonly guardEnabled: boolean;
      readonly tokenMcapUsd: number | null;
      readonly tokenFdvUsd: number | null;
      readonly minTokenMcapUsd: number | null;
      readonly drawdownPct: number | null;
      readonly change24hPct: number | null;
      readonly change1hPct: number | null;
    }> = [
      {
        isMajor: true,
        guardEnabled: true,
        tokenMcapUsd: 1,
        tokenFdvUsd: null,
        minTokenMcapUsd: 10_000_000,
        drawdownPct: 0.9,
        change24hPct: -0.9,
        change1hPct: 0.9,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: null,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 900_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: null,
        drawdownPct: null,
        change24hPct: -0.15,
        change1hPct: 0.15,
      },
      {
        isMajor: false,
        guardEnabled: false,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: null,
        tokenFdvUsd: 500_000,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: null,
        change24hPct: null,
        change1hPct: null,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: null,
        tokenFdvUsd: 5_000_000,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.05,
        change24hPct: 0.25,
        change1hPct: 0.08,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 0,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: null,
        change24hPct: null,
        change1hPct: null,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 5_000_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.05,
        change24hPct: 0.25,
        change1hPct: 0.08,
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const label = `combined-${i}`;
      const expected = evaluateDowntrendAndMcapGuard({
        isMajor: c.isMajor,
        tokenMcapUsd: c.tokenMcapUsd,
        tokenFdvUsd: c.tokenFdvUsd,
        minTokenMcapUsd: c.minTokenMcapUsd ?? undefined,
        drawdownFrom24hHighPct: c.drawdownPct,
        priceChange24hPct: c.change24hPct,
        priceChange1hPct: c.change1hPct,
        deadCatBounceGuardEnabled: c.guardEnabled,
      });
      const minFloor = positiveFinite(c.minTokenMcapUsd);
      const tokenCap = positiveFinite(c.tokenMcapUsd) ?? positiveFinite(c.tokenFdvUsd);
      const tokenMicro = tokenCap !== null ? usdToMicroUsd(tokenCap) : null;
      const floorMicro = minFloor !== null ? usdToMicroUsd(minFloor) : null;
      const dd = projectBps(c.drawdownPct);
      const c24 = projectBps(c.change24hPct);
      const c1 = projectBps(c.change1hPct);
      const lean = Number(
        runLeanNat(
          `K.downtrend_and_mcap_guard_verdict(${boolLit(c.isMajor)}, ${boolLit(c.guardEnabled)}, ${boolLit(tokenCap !== null)}, ${Number(tokenMicro ?? 0n)}n, ${boolLit(minFloor !== null)}, ${Number(floorMicro ?? 0n)}n, ${boolLit(dd.known)}, ${dd.bps}n, ${boolLit(c24.known)}, ${c24.bps}n, ${boolLit(c1.known)}, ${c1.bps}n)`,
        ),
      );
      expect(lean, label).toBe(expected.verdict);
    }
  });

  interface TremorFixtureCase {
    readonly name: string;
    readonly valid: boolean;
    readonly invalid_input: "none" | "pnl" | "now";
    readonly min_drops: number;
    readonly pnl_bps: number;
    readonly now_ms: number;
    readonly window_ms: number;
    readonly drop_bps: number;
    readonly severe_drop_bps: number;
    readonly rearm_bps: number;
    readonly bounce_exit_bps: number;
    readonly rebreak_bps: number;
    readonly prior_timestamps_ms: readonly number[];
    readonly prior_in_dip: boolean;
    readonly prior_severe_known: boolean;
    readonly prior_severe_hit_at_ms: number;
    readonly prior_has_recovered_since_arm: boolean;
    readonly expected_exit: boolean;
    readonly expected_reason: number;
    readonly expected_tremor_count: number;
    readonly expected_armed: boolean;
    readonly expected_next_timestamps_ms: readonly number[];
    readonly expected_next_in_dip: boolean;
    readonly expected_next_severe_known: boolean;
    readonly expected_next_severe_hit_at_ms: number;
    readonly expected_next_has_recovered_since_arm: boolean;
  }

  interface LeanTremorStep {
    readonly exit: boolean;
    readonly reason: number;
    readonly tremorCount: number;
    readonly armed: boolean;
    readonly state: TremorPositionState;
  }

  function parseBoolToken(raw: string): boolean {
    return raw === "true";
  }

  function parseOptionalInt(raw: string): number | null {
    return raw === "none" ? null : Number(raw);
  }

  function parseIntList(raw: string): number[] {
    return raw === "" ? [] : raw.split(",").map((v) => Number(v));
  }

  function parseLeanTremor(text: string): LeanTremorStep {
    const parts = text.split("|");
    if (parts.length !== 8) throw new Error(`unparseable tremor result: ${JSON.stringify(text)}`);
    return {
      exit: parseBoolToken(parts[0]!),
      reason: Number(parts[1]!),
      tremorCount: Number(parts[2]!),
      armed: parseBoolToken(parts[3]!),
      state: {
        tremorTimestampsMs: parseIntList(parts[7]!),
        inDip: parseBoolToken(parts[4]!),
        severeHitAtMs: parseOptionalInt(parts[5]!),
        hasRecoveredSinceArm: parseBoolToken(parts[6]!),
      },
    };
  }

  const TREMOR_FIXTURE_PATH = new URL(
    "../native/blood/fixtures/tremor-exit-cases.json",
    import.meta.url,
  );
  // SAFETY: the committed tremor-exit fixture schema matches TremorFixtureCase
  // (generated by gen-tremor-exit-fixtures.ts and validated by parity).
  const tremorFixture = JSON.parse(readFileSync(TREMOR_FIXTURE_PATH, "utf8")) as {
    readonly cases: ReadonlyArray<TremorFixtureCase>;
  };

  function checkFrozenTremorCase(c: TremorFixtureCase): void {
    const leanArgs = [
      boolLit(c.valid),
      `${c.min_drops}n`,
      `${c.pnl_bps}n`,
      `${c.now_ms}n`,
      `${c.window_ms}n`,
      `${c.drop_bps}n`,
      `${c.severe_drop_bps}n`,
      `${c.rearm_bps}n`,
      `${c.bounce_exit_bps}n`,
      `${c.rebreak_bps}n`,
      boolLit(c.prior_in_dip),
      boolLit(c.prior_has_recovered_since_arm),
      boolLit(c.prior_severe_known),
      `${c.prior_severe_hit_at_ms}n`,
      ...c.prior_timestamps_ms.map((t) => `${t}n`),
    ];
    const lean = parseLeanTremor(runLeanText(`K.tremor_step(${leanArgs.join(", ")})`));
    expect(lean.exit, `${c.name}.exit`).toBe(c.expected_exit);
    expect(lean.reason, `${c.name}.reason`).toBe(c.expected_reason);
    expect(lean.tremorCount, `${c.name}.tremorCount`).toBe(c.expected_tremor_count);
    expect(lean.armed, `${c.name}.armed`).toBe(c.expected_armed);
    expect(lean.state.tremorTimestampsMs, `${c.name}.timestamps`).toEqual([
      ...c.expected_next_timestamps_ms,
    ]);
    expect(lean.state.inDip, `${c.name}.inDip`).toBe(c.expected_next_in_dip);
    expect(lean.state.severeHitAtMs, `${c.name}.severeHitAtMs`).toBe(
      c.expected_next_severe_known ? c.expected_next_severe_hit_at_ms : null,
    );
    expect(lean.state.hasRecoveredSinceArm, `${c.name}.hasRecoveredSinceArm`).toBe(
      c.expected_next_has_recovered_since_arm,
    );
  }

  it("tremor-exit Lean twin matches the frozen fixture oracle", () => {
    const leanCases = tremorFixture.cases.filter((c) => c.name.startsWith("lean-"));
    expect(leanCases.length).toBeGreaterThanOrEqual(20);
    for (const c of leanCases) checkFrozenTremorCase(c);
  });

  it("tremor-exit Lean twin matches the frozen config-grid oracle", () => {
    const gridCases = tremorFixture.cases.filter(
      (c) => c.name.startsWith("cfg") && c.name.includes("-prior"),
    );
    expect(gridCases.length).toBeGreaterThan(100);
    for (const c of gridCases) checkFrozenTremorCase(c);
  });
});

// ── W15 maker-unwind policy (loss cap, timeout, Ask geometry, edge, gas) ──
describeIf("lean parity W15 maker-unwind policy", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  interface VerdictCase extends MakerUnwindCaseRow {
    readonly oor_code: number;
    readonly position_size_micro: number;
    readonly relist_gas_cost_micro: number;
    readonly started_known: boolean;
    readonly unwind_started_at_ms: number;
    readonly unwind_started_at_ms_raw: number | null;
    readonly expected_action: number;
    readonly expected_reason: number;
    readonly expected_lower_bin_id: number;
    readonly expected_upper_bin_id: number;
    readonly expected_edge_bps: number;
    readonly expected_timeout_at_ms: number;
    readonly expected_remaining_ms: number;
  }

  interface GasCase {
    readonly name: string;
    readonly position_size_usd: number;
    readonly relist_gas_cost_usd: number;
    readonly size_micro: number;
    readonly gas_micro: number;
    readonly expected_known: boolean;
    readonly expected_gas_bps: number;
  }

  const MAKER_UNWIND_FIXTURE_PATH = new URL(
    "../native/blood/fixtures/maker-unwind-cases.json",
    import.meta.url,
  );
  // SAFETY: the committed maker-unwind fixture schema matches these rows
  // (validated by gen-maker-unwind-fixtures.ts and parity-maker-unwind.ts).
  const makerUnwindFixture = JSON.parse(readFileSync(MAKER_UNWIND_FIXTURE_PATH, "utf8")) as {
    readonly gas: ReadonlyArray<GasCase>;
    readonly cases: ReadonlyArray<VerdictCase>;
  };

  function leanCall(row: VerdictCase): string {
    const projection = projectMakerUnwindRow({
      ...row,
      unwind_started_at_ms: row.unwind_started_at_ms_raw,
    });
    const startedKnown = row.unwind_started_at_ms_raw !== null;
    const started = row.unwind_started_at_ms_raw ?? 0;
    return [
      `K.evaluate_maker_unwind(${projection.oorCode}, ${row.active_bin_id}, ${row.bin_step},`,
      `${boolLit(row.has_token_x)}, ${boolLit(row.is_quote_stable_or_sol_x)},`,
      `${projection.positionSizeMicro}, ${row.unrealized_pnl_bps},`,
      `${row.recent_drift_bps}, ${row.estimated_taker_impact_bps},`,
      `${row.base_fee_rate_bps}, ${projection.relistGasCostMicro},`,
      `${boolLit(startedKnown)}, ${started}, ${row.now_ms},`,
      `${boolLit(row.loss_cap_breached)}, ${boolLit(row.enabled)},`,
      `${row.width_bins}, ${row.min_offset_bins}, ${row.max_timeout_ms},`,
      `${row.max_loss_bps}, ${row.min_expected_save_bps}, ${row.max_downtrend_bps})`,
    ].join(" ");
  }

  interface LeanVerdict {
    readonly action: number;
    readonly reason: number;
    readonly lowerBinId: number;
    readonly upperBinId: number;
    readonly edgeBps: number;
    readonly timeoutAtMs: number;
    readonly remainingMs: number;
  }

  function parseVerdict(text: string): LeanVerdict {
    const parts = text.trim().split("|");
    if (parts.length !== 7) throw new Error(`unparseable maker-unwind verdict: ${text}`);
    return {
      action: Number(parts[0]),
      reason: Number(parts[1]),
      lowerBinId: Number(parts[2]),
      upperBinId: Number(parts[3]),
      edgeBps: Number(parts[4]),
      timeoutAtMs: Number(parts[5]),
      remainingMs: Number(parts[6]),
    };
  }

  function checkFrozenVerdictCase(c: VerdictCase): void {
    const expected = makerUnwindExpectation(c);
    const lean = parseVerdict(runLeanText(leanCall(c)));
    expect(lean, c.name).toEqual(expected);
  }

  it("maker-unwind Lean twin matches the frozen fixture safety and OOR axes", () => {
    const cases = makerUnwindFixture.cases.filter(
      (c) => c.name.startsWith("lean-") || c.name.startsWith("sweep-oor-"),
    );
    expect(cases.length).toBeGreaterThan(30);
    for (const c of cases) checkFrozenVerdictCase(c);
  });

  it("maker-unwind Lean twin matches the frozen fixture edge, band and config axes", () => {
    const cases = makerUnwindFixture.cases.filter(
      (c) =>
        c.name.startsWith("sweep-pnl-") ||
        c.name.startsWith("sweep-drift-") ||
        c.name.startsWith("sweep-minsave-") ||
        c.name.startsWith("sweep-band-") ||
        c.name.startsWith("sweep-window-") ||
        c.name.startsWith("sweep-edge-") ||
        c.name.startsWith("sweep-enabled-") ||
        c.name.startsWith("sweep-config-") ||
        c.name.startsWith("sweep-maxloss-"),
    );
    expect(cases.length).toBeGreaterThan(30);
    for (const c of cases) checkFrozenVerdictCase(c);
  });

  it("maker-unwind gas ceiling Lean twin matches the frozen fixture", () => {
    const rows = makerUnwindFixture.gas;
    expect(rows.length).toBeGreaterThan(50);
    for (const row of rows) {
      const projection = projectMakerUnwindGas(row.position_size_usd, row.relist_gas_cost_usd);
      const lean = runLeanText(
        `K.maker_unwind_gas_bps(${projection.sizeMicro}n, ${projection.gasMicro}n)`,
      ).trim();
      const expected = row.expected_known ? String(row.expected_gas_bps) : "none";
      expect(lean, `gas ${row.name}`).toBe(expected);
    }
  });
});

// ── W16 companion command guard (chat allowlist, read-only default, key class, expiry) ──
describeIf("lean parity W16 companion command guard", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 1_760_000_000_000;
  const TTL = 60_000;

  function row(overrides: Partial<CompanionGuardCaseInput>): CompanionGuardCaseInput {
    return {
      name: "parity",
      chat_id: "424242",
      allowlisted_chat_ids: ["424242", "1001"],
      command: "status",
      command_code_override: null,
      mutations_enabled: false,
      config_key: null,
      confirmed: false,
      now_ms: NOW,
      expires_at_ms: NOW + TTL,
      ttl_ms: TTL,
      ...overrides,
    };
  }

  function leanCall(candidate: CompanionGuardCaseInput): string {
    const projection = projectCompanionGuardRow(candidate);
    return [
      `K.companion_cmd_guard(${boolLit(projection.chatAllowlisted)}, ${projection.commandCode}n,`,
      `${boolLit(candidate.mutations_enabled)}, ${boolLit(projection.sensitiveKey)},`,
      `${boolLit(candidate.confirmed)}, ${candidate.now_ms}, ${candidate.expires_at_ms},`,
      `${candidate.ttl_ms})`,
    ].join(" ");
  }

  function checkRow(label: string, candidate: CompanionGuardCaseInput): void {
    const expected = companionGuardExpectation(candidate);
    const lean = Number(runLeanText(leanCall(candidate)));
    expect(lean, label).toBe(expected.code);
  }

  const COMMANDS = [
    "open",
    "scan",
    "status",
    "pnl",
    "audit",
    "config-show",
    "proposals",
    "issue",
    "propose",
    "approve",
    "reject",
    "close",
    "pause",
    "resume",
    "config-set",
  ] as const;

  it("matches the TS oracle across every command, allowlist and mutation axis", () => {
    for (const command of COMMANDS) {
      for (const allowed of [true, false]) {
        for (const mutations of [true, false]) {
          checkRow(
            `${command}-chat${allowed ? 1 : 0}-mut${mutations ? 1 : 0}`,
            row({
              command,
              chat_id: allowed ? "424242" : "999999",
              mutations_enabled: mutations,
              confirmed: true,
            }),
          );
        }
      }
    }
    checkRow("empty-chat", row({ chat_id: "" }));
    checkRow("empty-allowlist", row({ allowlisted_chat_ids: [] }));
    checkRow("second-allowlisted", row({ chat_id: "1001", command: "pnl" }));
  });

  it("matches the TS oracle on approval confirmation and expiry boundaries", () => {
    for (const command of ["approve", "reject", "close"] as const) {
      for (const confirmed of [true, false]) {
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-deadline-equal`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW + TTL,
            expires_at_ms: NOW + TTL,
            ttl_ms: TTL,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-ttl-one`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW,
            expires_at_ms: NOW + 1,
            ttl_ms: 1,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-past-deadline`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW + TTL + 1,
            expires_at_ms: NOW + TTL,
            ttl_ms: TTL,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-zero-ttl`,
          row({ command, mutations_enabled: true, confirmed, ttl_ms: 0 }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-negative-ttl`,
          row({ command, mutations_enabled: true, confirmed, ttl_ms: -1 }),
        );
      }
    }
  });

  it("matches the TS oracle on the sensitive config-key classes", () => {
    for (const key of [
      "MAX_OPEN_POSITIONS",
      "WALLET_PRIVATE_KEY",
      "SOLANA_RPC_URL",
      "PAPER_TRADING",
      "DLMM_PRO_LIVE_ENABLED",
      "TELEGRAM_BOT_TOKEN",
      "JUPITER_API_KEY",
      "TOTALLY_UNKNOWN_KEY",
      "",
      "max_open_positions",
    ]) {
      for (const mutations of [true, false]) {
        checkRow(
          `config-${key.length === 0 ? "empty" : key}-mut${mutations ? 1 : 0}`,
          row({ command: "config-set", config_key: key, mutations_enabled: mutations }),
        );
      }
    }
  });

  it("matches the TS oracle on unknown command codes", () => {
    for (const code of [0, 16, 99]) {
      checkRow(
        `unknown-${code}`,
        row({ command: null, command_code_override: code, mutations_enabled: true }),
      );
    }
  });

  it("replays the Lean fail-closed laws", () => {
    // Unallowlisted chat denies every command, even reads with mutations enabled.
    for (const command of COMMANDS) {
      checkRow(
        `law-unallowlisted-${command}`,
        row({ command, chat_id: "999999", mutations_enabled: true, confirmed: true }),
      );
    }
    // The read-only default denies every mutation.
    for (const command of [
      "propose",
      "approve",
      "reject",
      "close",
      "pause",
      "resume",
      "config-set",
    ] as const) {
      checkRow(
        `law-mutations-disabled-${command}`,
        row({ command, mutations_enabled: false, confirmed: true }),
      );
    }
    // A sensitive key is blocked even with mutations enabled.
    checkRow(
      "law-sensitive-blocked",
      row({
        command: "config-set",
        config_key: "WALLET_PRIVATE_KEY",
        mutations_enabled: true,
        confirmed: true,
      }),
    );
    // An expired confirmation is denied even when confirmed.
    checkRow(
      "law-expired-confirmed",
      row({
        command: "approve",
        mutations_enabled: true,
        confirmed: true,
        now_ms: NOW + TTL + 1,
        expires_at_ms: NOW + TTL,
      }),
    );
    // An unconfirmed approval is never allowed-mutation.
    for (const command of ["approve", "reject", "close"] as const) {
      checkRow(
        `law-unconfirmed-${command}`,
        row({ command, mutations_enabled: true, confirmed: false }),
      );
    }
  });
});

  it("launch-exit fixture rows match the Lean launch_exit_reason kernel", () => {
    interface LaunchExitRow {
      readonly name: string;
      readonly peak_fees_known: boolean;
      readonly current_fees_known: boolean;
      readonly drawdown_peak_known: boolean;
      readonly fee_il_exit_fires: boolean;
      readonly stale_out_of_range: boolean;
      readonly stale_fees_fresh: boolean;
      readonly now_ms: number;
      readonly created_at_ms: number;
      readonly timebox_ms: number;
      readonly peak_fees_cents: number;
      readonly current_fees_cents: number;
      readonly volume_decay_bps: number;
      readonly peak_value_cents: number;
      readonly current_value_cents: number;
      readonly drawdown_bps: number;
      readonly stale_oor_since_ms: number;
      readonly stale_exit_minutes: number;
      readonly expected_reason: number;
    }
    // SAFETY: the committed fixture is generated by scripts/blood/gen-launch-exit-fixtures.ts
    // with this exact case shape; malformed rows fail the assertions below.
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/launch-exit-cases.json", import.meta.url),
        "utf8",
      ),
    ) as { readonly cases: ReadonlyArray<LaunchExitRow> };
    for (const c of fixtures.cases) {
      const reason = runLeanNat(
        `K.launch_exit_reason(${leanBool(c.peak_fees_known)}, ${leanBool(c.current_fees_known)}, ${leanBool(c.drawdown_peak_known)}, ${leanBool(c.fee_il_exit_fires)}, ${leanBool(c.stale_out_of_range)}, ${leanBool(c.stale_fees_fresh)}, ${c.now_ms}n, ${c.created_at_ms}n, ${c.timebox_ms}n, ${c.peak_fees_cents}n, ${c.current_fees_cents}n, ${c.volume_decay_bps}n, ${c.peak_value_cents}n, ${c.current_value_cents}n, ${c.drawdown_bps}n, ${c.stale_oor_since_ms}n, ${c.stale_exit_minutes}n)`,
      );
      expect(Number(reason), `${c.name} reason`).toBe(c.expected_reason);
    }
  });

  it("expected-profit frontier bridges to the real expectedEnterProfitUsd (BR10)", () => {
    // gross = expected + roundTrip (fee-capture:510 formula replicated);
    // measurable ⇔ expected !== null. Vectors sit far from the frontier
    // (>>1c) so cent rounding cannot flip the side.
    const params = {
      positionSizeUsd: 1_000,
      poolTvlUsd: 100_000,
      rangeHalfWidthBins: 10,
      binStep: 10,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
      timeInRangePct: 1,
    } as const;
    const roundTripUsd =
      2 * Math.min(1, Math.max(0, params.swapCostPct)) * params.positionSizeUsd +
      2 * Math.max(params.txCostUsd, 0);
    const cases = [
      { dailyFeesUsd: 100, holdingDays: 1 },
      { dailyFeesUsd: 0.01, holdingDays: 1 },
      { dailyFeesUsd: 100, holdingDays: 0 },
    ] as const;
    for (const c of cases) {
      const expected = expectedEnterProfitUsd({ ...params, ...c });
      const tsBlocks = expected !== null && expected <= 0;
      const grossC = expected === null ? 0 : Math.round((expected + roundTripUsd) * 100);
      const lean = runLeanBool(
        `K.expected_profit_blocks(${leanBool(expected !== null)}, ${grossC}n, ${Math.round(roundTripUsd * 100)}n, 0n)`,
      );
      expect(lean).toBe(tsBlocks);
    }

    // BR11: volume-authenticity frontier.
    const authVectors = [
      { measured: true, authMilli: 650, thresholdMilli: 700 },
      { measured: true, authMilli: 700, thresholdMilli: 700 },
      { measured: false, authMilli: 0, thresholdMilli: 700 },
      { measured: true, authMilli: 900, thresholdMilli: 700 },
    ] as const;
    for (const v of authVectors) {
      const ts = v.measured && v.authMilli / 1000 < v.thresholdMilli / 1000;
      const lean = runLeanBool(
        `K.volume_auth_fires(${leanBool(v.measured)}, ${v.authMilli}n, ${v.thresholdMilli}n)`,
      );
      expect(lean).toBe(ts);
    }

    // AX-I: normal-lane cap frontier (cap 0 = unlimited).
    for (const v of POLICY_GUARD_FIXTURE.lane_cap) {
      const lean = runLeanBool(`K.lane_cap_allows(${v.open_count}n, ${v.lane_cap}n)`);
      expect(lean, v.name).toBe(v.expected_allows);
    }

    // AX-N: bear-market TA ENTER damper frontier (kernel existed, parity orphaned).
    const taBase: TaSignal = {
      percentB: 0.5,
      supertrendDirection: "up",
      supportPrice: 90,
      brokenSupport: false,
      atSupport: false,
      athProximity: null,
      extendedTop: false,
    };
    // The TypeScript `isTaEnterBlocked` predicate was retired in Phase 4
    // batch 1; these expected verdicts are the frozen oracle pinned by Blood
    // (`native/blood/fixtures/exit-ta-guard-cases.json`).
    const taVectors: ReadonlyArray<{
      readonly enabled: boolean;
      readonly signal: TaSignal | null;
      readonly top: boolean;
      readonly broken: boolean;
      readonly expected: boolean;
    }> = [
      {
        enabled: true,
        signal: { ...taBase, extendedTop: true },
        top: true,
        broken: false,
        expected: true,
      },
      {
        enabled: true,
        signal: { ...taBase, brokenSupport: true },
        top: false,
        broken: true,
        expected: true,
      },
      { enabled: true, signal: taBase, top: false, broken: false, expected: false },
      {
        enabled: false,
        signal: { ...taBase, extendedTop: true },
        top: true,
        broken: false,
        expected: false,
      },
      { enabled: true, signal: null, top: false, broken: false, expected: false },
    ];
    for (const v of taVectors) {
      const lean = runLeanBool(
        `K.ta_enter_blocked(${leanBool(v.enabled)}, ${leanBool(v.signal !== null)}, ${leanBool(v.top)}, ${leanBool(v.broken)})`,
      );
      expect(lean).toBe(v.expected);
    }
  });

  it("TA P&L gate matches the Lean profit-only gate (profit, loss, unknown) (#237)", () => {
    const cases = [
      { net: 1, lean: "K.ta_pnl_gate(True{}, 0n)" },
      { net: 0, lean: "K.ta_pnl_gate(True{}, 0n)" },
      { net: -1, lean: "K.ta_pnl_gate(True{}, 100n)" },
      { net: Number.NaN, lean: "K.ta_pnl_gate(False{}, 0n)" },
    ];
    for (const c of cases) {
      expect(runLeanBool(c.lean)).toBe(tsTaGate(c.net));
    }
  });

  it("TA reasoning label matches the Lean label kernel (#237)", () => {
    const cases = [
      { net: 1, lean: "K.ta_label(0n, True{})" },
      { net: 0, lean: "K.ta_label(0n, True{})" },
      { net: -1, lean: "K.ta_label(100n, True{})" },
      { net: Number.NaN, lean: "K.ta_label(0n, False{})" },
    ];
    for (const c of cases) {
      expect(runLeanNat(c.lean)).toBe(BigInt(tsTaLabelCode(c.net)));
    }
  });

  it("TA hold floor matches the Lean hold kernel (#237)", () => {
    const cases = [
      { age: 0, floor: 0, lean: "K.ta_hold_ok(0n, 0n)" },
      { age: 0, floor: 1, lean: "K.ta_hold_ok(0n, 1n)" },
      { age: 1, floor: 1, lean: "K.ta_hold_ok(1n, 1n)" },
      { age: 2, floor: 1, lean: "K.ta_hold_ok(2n, 1n)" },
    ];
    for (const c of cases) {
      expect(runLeanBool(c.lean)).toBe(tsTaHoldVotes(c.age, c.floor));
    }
  });

  it("TA RSI threshold matches the strict-overbought kernel (#237)", () => {
    const at90 = taExhaustionSignals(TA_TRIGGER_CLOSES, 90);
    const at100 = taExhaustionSignals(TA_TRIGGER_CLOSES, 100);
    expect(runLeanBool("K.ta_rsi_trips(100n, 90n)")).toBe(at90?.rsiOverbought);
    expect(runLeanBool("K.ta_rsi_trips(100n, 100n)")).toBe(at100?.rsiOverbought);
    expect(runLeanBool("K.ta_rsi_trips(90n, 90n)")).toBe(false);
    expect(runLeanBool("K.ta_rsi_trips(91n, 90n)")).toBe(true);
  });

  // Spec mirror of the decidePositionExit chain shape (program.ts:10959-10970
  // is 5-way with no 1n/2n/3n projection): TP-ladder hit wins over
  // TA-exhaustion, which wins over any loss-side signal; none ->
  // hold/scale-in (0n). Mirrors native exit_order_precedence.
  it("exit order picks TP(1n) over TA(2n) over loss(3n) over none (Kernels.lean:exit_order)", () => {
    expect(runLeanNat("K.exit_order(True{}, True{}, True{})")).toBe(
      BigInt(tsExitOrder(true, true, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, True{}, True{})")).toBe(
      BigInt(tsExitOrder(false, true, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, False{}, True{})")).toBe(
      BigInt(tsExitOrder(false, false, true)),
    );
    expect(runLeanNat("K.exit_order(False{}, False{}, False{})")).toBe(
      BigInt(tsExitOrder(false, false, false)),
    );
    expect(runLeanNat("K.exit_order(True{}, False{}, False{})")).toBe(
      BigInt(tsExitOrder(true, false, false)),
    );
  });

  // Momentum credit and the normal-ENTER confidence (strategy-service.ts
  // entryMomentumBoost / normalEntryConfidence). Vectors span the thousandths
  // range, including sub-unit drift: 2 bins into a 20-bin reference at the
  // default 0.05 weight is 0.005, which a coarser fixed point truncated to zero.
  it("momentum boost is bounded and never credits a falling pool (Kernels.lean:momentum_scaled)", () => {
    for (const [drift, ref, weight] of [
      [-30, 20, 0.05],
      [0, 20, 0.05],
      [1, 20, 0.05],
      [1, 20, 0.1],
      [2, 20, 0.05],
      [5, 20, 0.2],
      [20, 20, 0.05],
      [500, 20, 0.05],
    ] as const) {
      const ts = entryMomentumBoost(drift, ref, weight);
      const sign = drift < 0 ? "True{}" : "False{}";
      expect(
        runLeanNat(`K.momentum_scaled(${sign}, ${Math.abs(drift)}n, ${ref}n, ${toMilli(weight)})`),
      ).toBe(BigInt(Math.round(ts * 1000)));
    }
  });

  it("normal-ENTER confidence floors, lifts, and caps at 0.85 (Kernels.lean:normal_conf_milli)", () => {
    const opts = { referenceBins: 20, confBoost: 0.05 };
    for (const [feeIl, drift] of [
      [0, 0],
      [2, 20],
      [2, -40],
      [1.2, 1],
      [1.2, 2],
      [1.25, 0],
      [1.25, 1],
      [10, 0],
      // Absurd fees for the ceiling pin. Keep the magnitude small: Lean's Nat is
      // unary, and `toMilli(20_000)` is a 20-million-successor literal that times
      // the prover out without testing anything the 40x case does not.
      [40, 20],
      [1.2, 0],
      [2.4, 0],
    ] as const) {
      const ts = normalEntryConfidence(feeIl, drift, opts);
      const sign = drift < 0 ? "True{}" : "False{}";
      expect(
        runLeanNat(
          `K.normal_conf_milli(${toMilli(feeIl)}, ${sign}, ${Math.abs(drift)}n, 20n, ${toMilli(
            opts.confBoost,
          )})`,
        ),
      ).toBe(BigInt(Math.round(ts * 1000)));
    }
  });
});

// ── AX-O: runner admission + risk halt/count/allocation parity ──────────────
// Real TS sources of truth: isMarketRunnerPool (engine/market-runner.ts),
// evaluateRisk gates 2a/3a (engine/risk-service.ts checkRollingPnlHaltGate /
// checkPerPoolPositionCapGate — not exported, so parity goes through the real
// evaluateRisk with fixtures patterned on bench/pnl-halt.test.ts +
// bench/multi-position.test.ts), and evaluatePerPoolAllocation (exported pure
// fn). Host projections: hundreds of a percent for APR, cents for money,
// signed (neg, mag) pairs for drift, datapi/admitted/known booleans
// (admitted = in the scan set via any managed path — watchlist, market
// top-K, autonomous candidates, or the launch radar);
// non-finite APR maps to 0c (the kernel's 0 < apr guard mirrors the TS
// positive-finite check) and negative proposed deposits map to 0c (Nat cents
// cannot carry a sign; the TS adjusted<=0 reject branch is equivalent).
describeIf("lean parity AX-O runner + risk gates", () => {
  const axoBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXO_POOL = "AxoPool1111111111111111111111111111111111111";

  function axoPosition(
    id: string,
    poolAddress: string,
    currentValueUsd: number,
    depositedUsd: number = currentValueUsd,
  ): Position {
    return {
      id,
      poolAddress,
      poolName: "AX-O parity",
      lowerBinId: 4990,
      upperBinId: 5010,
      liquidityShares: 0n,
      depositedUsd,
      currentValueUsd,
      unrealizedPnlUsd: currentValueUsd - depositedUsd,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  }

  const axoRiskConfig: RiskConfig = {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  };

  function axoContext(overrides: Partial<RiskContext> = {}): RiskContext {
    return {
      openPositions: [],
      portfolioValueUsd: 10_000,
      recentPnlUsd: 0,
      poolAddress: AXO_POOL,
      ...overrides,
    };
  }

  function axoDecision(action: ActionType, overrides: Partial<AgentDecision> = {}): AgentDecision {
    return {
      action,
      poolAddress: AXO_POOL,
      confidence: 0.9,
      reasoning: "axo parity",
      ...overrides,
    };
  }

  interface AxoRunnerVector {
    readonly enabled: boolean;
    readonly admitted: boolean;
    readonly datapi: boolean;
    readonly aprPct: number;
    readonly floorPct: number | undefined;
    readonly drift: number | null | undefined;
    readonly driftFloor: number | undefined;
    readonly changePct?: number | null;
    readonly hasNonMajorLeg?: boolean;
    readonly dropFloorPct?: number | undefined;
    readonly expected: boolean;
  }

  function axoRunnerTs(v: AxoRunnerVector): boolean {
    const params: Parameters<typeof isMarketRunnerPool>[0] = {
      enabled: v.enabled,
      admittedPools: new Set(v.admitted ? [AXO_POOL] : []),
      poolAddress: AXO_POOL,
      statsSource: v.datapi ? "datapi" : "geckoterminal",
      feeAprPct: v.aprPct,
      runnerMinFeeApr: v.floorPct,
      runnerMinDriftBins: v.driftFloor,
    };
    // exactOptionalPropertyTypes: omit the key rather than passing undefined.
    if (v.drift !== undefined) {
      params.netDriftBins = v.drift;
    }
    const driftKnown = Number.isFinite(v.drift);
    const knifeBlocked = isKnownFallingKnife({
      driftKnown,
      changePct: v.changePct ?? null,
      hasNonMajorLeg: v.hasNonMajorLeg ?? false,
      dropFloorPct: v.dropFloorPct,
    });
    return isMarketRunnerPool(params) && !knifeBlocked;
  }

  function axoRunnerLean(v: AxoRunnerVector): boolean {
    const aprC = Number.isFinite(v.aprPct) && v.aprPct > 0 ? Math.round(v.aprPct * 100) : 0;
    const floorC = Math.round((v.floorPct ?? DEFAULT_RUNNER_MIN_FEE_APR) * 100);
    const driftKnown = Number.isFinite(v.drift);
    const driftVal =
      v.drift !== null && v.drift !== undefined && Number.isFinite(v.drift) ? v.drift : 0;
    const driftFloorVal = v.driftFloor ?? DEFAULT_RUNNER_MIN_DRIFT_BINS;
    const changePct = v.changePct ?? null;
    const knifeBlocked = isKnownFallingKnife({
      driftKnown,
      changePct,
      hasNonMajorLeg: v.hasNonMajorLeg ?? false,
      dropFloorPct: v.dropFloorPct,
    });
    return runLeanBool(
      `K.runner_admitted(${axoBool(v.enabled)}, ${axoBool(v.admitted)}, ${axoBool(v.datapi)}, ${aprC}n, ${floorC}n, ${axoBool(driftKnown)}, ${axoBool(driftVal < 0)}, ${Math.abs(driftVal)}n, ${axoBool(driftFloorVal < 0)}, ${Math.abs(driftFloorVal)}n, ${axoBool(knifeBlocked)})`,
    );
  }

  it("falling-knife kernel matches isKnownFallingKnife boundaries", () => {
    for (const v of [
      { drift: null, changePct: -0.3, hasNonMajorLeg: true },
      { drift: null, changePct: -FALLING_KNIFE_DROP_PCT, hasNonMajorLeg: true },
      { drift: null, changePct: -0.5, hasNonMajorLeg: false },
      { drift: -2, changePct: -0.5, hasNonMajorLeg: true },
      { drift: null, changePct: null, hasNonMajorLeg: true },
    ] as const) {
      const driftKnown = Number.isFinite(v.drift);
      const changePct = v.changePct;
      const changeKnown = changePct !== null && Number.isFinite(changePct);
      const changeNeg = changeKnown && changePct < 0;
      const changeMag = changeKnown ? Math.round(Math.abs(changePct) * 10_000) : 0;
      const floorMag = Math.round(FALLING_KNIFE_DROP_PCT * 10_000);
      expect(
        runLeanBool(
          `K.falling_knife_blocks(${axoBool(driftKnown)}, ${axoBool(v.hasNonMajorLeg)}, ${axoBool(changeKnown)}, ${axoBool(changeNeg)}, ${changeMag}n, ${floorMag}n)`,
        ),
      ).toBe(
        isKnownFallingKnife({
          driftKnown,
          changePct,
          hasNonMajorLeg: v.hasNonMajorLeg,
        }),
      );
    }
  });

  it("runner admission matches isMarketRunnerPool incl. signed drift floors", () => {
    const vectors: AxoRunnerVector[] = [
      // Happy path + drift-floor boundaries (-8 default floor shape).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -5,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -8,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -20,
        driftFloor: -8,
        expected: false,
      },
      // Zero drift floor: -1 rejects, 0 admits (prompt boundary).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -1,
        driftFloor: 0,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: 0,
        expected: true,
      },
      // Unknown drift fails open at the TS call site (null / undefined / NaN).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: null,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: undefined,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: Number.NaN,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: null,
        driftFloor: -8,
        changePct: -0.3,
        hasNonMajorLeg: true,
        expected: false,
      },
      // Structural rejects.
      {
        enabled: false,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: false,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: false,
        aprPct: 600,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      // APR floor boundaries + the positive-finite guard (apr 0 / NaN reject).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 499,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 500,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: true,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 0,
        floorPct: 0,
        drift: null,
        driftFloor: -8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: Number.NaN,
        floorPct: 500,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
      // Signed-compare quadrants beyond the usual negative floor.
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 5,
        driftFloor: 8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: -1,
        driftFloor: 8,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: 500,
        drift: 3,
        driftFloor: -8,
        expected: true,
      },
      // Undefined floors fall back to the TS defaults (500% APR / -8 bins).
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 600,
        floorPct: undefined,
        drift: -9,
        driftFloor: undefined,
        expected: false,
      },
      {
        enabled: true,
        admitted: true,
        datapi: true,
        aprPct: 499,
        floorPct: undefined,
        drift: 0,
        driftFloor: -8,
        expected: false,
      },
    ];
    for (const v of vectors) {
      const ts = axoRunnerTs(v);
      const lean = axoRunnerLean(v);
      expect(ts).toBe(v.expected);
      expect(lean).toBe(ts);
    }
  });

  it("rolling-PnL halt blocks ENTER only (real evaluateRisk gate 2a)", () => {
    const vectors: ReadonlyArray<{
      readonly action: ActionType;
      readonly halted: boolean;
      readonly expected: boolean;
    }> = [
      { action: "ENTER", halted: true, expected: true },
      { action: "ENTER", halted: false, expected: false },
      { action: "HOLD", halted: true, expected: false },
      { action: "REBALANCE", halted: true, expected: false },
      { action: "EXIT", halted: true, expected: false },
    ];
    for (const v of vectors) {
      const result = evaluateRisk(
        axoRiskConfig,
        axoDecision(v.action),
        axoContext({ rollingRealizedPnlHalted: v.halted }),
      );
      const tsBlocked = result.reason.includes("[rolling-pnl-halt]");
      const lean = runLeanBool(
        `K.halt_blocks_enter(${axoBool(v.action === "ENTER")}, ${axoBool(v.halted)})`,
      );
      expect(tsBlocked).toBe(v.expected);
      expect(lean).toBe(tsBlocked);
    }
    // Absent flag fails open in TS (legacy callers); host projects to false.
    const absent = evaluateRisk(axoRiskConfig, axoDecision("ENTER"), axoContext());
    expect(absent.reason.includes("[rolling-pnl-halt]")).toBe(false);
    expect(runLeanBool("K.halt_blocks_enter(True{}, False{})")).toBe(false);
  });

  it("per-pool count cap matches gate 3a incl. the zero-cap nuance", () => {
    interface CountVector {
      readonly action: ActionType;
      readonly poolPresent: boolean;
      readonly openInPool: number;
      readonly maxPerPool: number;
      readonly expected: boolean;
    }
    const vectors: CountVector[] = [
      { action: "ENTER", poolPresent: true, openInPool: 1, maxPerPool: 2, expected: false },
      { action: "ENTER", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: true },
      { action: "ENTER", poolPresent: true, openInPool: 3, maxPerPool: 2, expected: true },
      { action: "ENTER", poolPresent: true, openInPool: 0, maxPerPool: 1, expected: false },
      // No cap<=0 disable in gate 3a: 0 >= 0 blocks every ENTER.
      { action: "ENTER", poolPresent: true, openInPool: 0, maxPerPool: 0, expected: true },
      // Non-ENTER actions and an empty poolAddress pass the gate untouched.
      { action: "HOLD", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: false },
      { action: "REBALANCE", poolPresent: true, openInPool: 2, maxPerPool: 2, expected: false },
      { action: "ENTER", poolPresent: false, openInPool: 2, maxPerPool: 2, expected: false },
    ];
    for (const v of vectors) {
      const positions = Array.from({ length: v.openInPool }, (_, i) =>
        axoPosition(`pos-${i}`, AXO_POOL, 100),
      );
      const result = evaluateRisk(
        { ...axoRiskConfig, maxPositionsPerPool: v.maxPerPool },
        axoDecision(v.action, v.poolPresent ? {} : { poolAddress: "" }),
        axoContext({ openPositions: positions }),
      );
      const tsBlocked = result.reason.includes("Per-pool position cap reached");
      const lean = runLeanBool(
        `K.pool_count_blocks_enter(${axoBool(v.action === "ENTER")}, ${axoBool(v.poolPresent)}, ${v.openInPool}n, ${v.maxPerPool}n)`,
      );
      expect(tsBlocked).toBe(v.expected);
      expect(lean).toBe(tsBlocked);
    }
  });

  it("per-pool allocation matches evaluatePerPoolAllocation branch-for-branch", () => {
    interface AllocVector {
      readonly proposedUsd: number;
      readonly portfolioUsd: number;
      readonly pct: number;
      readonly positions: ReadonlyArray<readonly [string, number]>;
      readonly maxOpen: number;
      readonly maxPerPool: number;
      readonly expectedApproved: boolean;
      readonly expectedAdjustedUsd: number;
    }
    const vectors: AllocVector[] = [
      // Within headroom: approved unchanged.
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 1000]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 500,
      },
      // Above headroom: capped to the remaining $500 of the $4,000 pool cap.
      {
        proposedUsd: 1000,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 3500]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 500,
      },
      // Oversized with no existing exposure: capped to the full $4,000 cap.
      {
        proposedUsd: 6000,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: true,
        expectedAdjustedUsd: 4000,
      },
      // Branch 1: per-pool count cap.
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [
          [AXO_POOL, 1000],
          [AXO_POOL, 800],
        ],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 2: portfolio-wide count cap.
      {
        proposedUsd: 100,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [
          [AXO_POOL, 100],
          ["OtherPool", 100],
        ],
        maxOpen: 2,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 4: headroom exactly filled / over-filled (saturating floor).
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 4000]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      {
        proposedUsd: 500,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [[AXO_POOL, 4500]],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 4: zero proposed rounds to zero; negative maps to 0c host-side.
      {
        proposedUsd: 0,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      {
        proposedUsd: -50,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Zero portfolio: cap and headroom are both $0.
      {
        proposedUsd: 50,
        portfolioUsd: 0,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
      // Branch 3: non-finite proposed deposit refuses fail-closed.
      {
        proposedUsd: Number.NaN,
        portfolioUsd: 10_000,
        pct: 0.4,
        positions: [],
        maxOpen: 5,
        maxPerPool: 2,
        expectedApproved: false,
        expectedAdjustedUsd: 0,
      },
    ];
    for (const v of vectors) {
      const openPositions = v.positions.map(([pool, value], i) =>
        axoPosition(`pos-${i}`, pool, value),
      );
      const ts = evaluatePerPoolAllocation({
        proposedDepositUsd: v.proposedUsd,
        portfolioValueUsd: v.portfolioUsd,
        openPositions,
        maxPerPoolAllocationPct: v.pct,
        maxOpenPositions: v.maxOpen,
        maxPositionsPerPool: v.maxPerPool,
        poolAddress: AXO_POOL,
      });
      const poolCount = openPositions.filter((p) => p.poolAddress === AXO_POOL).length;
      const exposureUsd = openPositions
        .filter((p) => p.poolAddress === AXO_POOL)
        .reduce((sum, p) => sum + p.currentValueUsd, 0);
      const finiteOk =
        Number.isFinite(v.proposedUsd) &&
        Number.isFinite(v.portfolioUsd) &&
        Number.isFinite(v.pct) &&
        Number.isFinite(exposureUsd);
      const proposedC = finiteOk ? Math.max(0, Math.round(v.proposedUsd * 100)) : 0;
      const capC = Math.round(Math.max(v.portfolioUsd * v.pct, 0) * 100);
      const exposureC = Math.round(exposureUsd * 100);
      const kernelArgs = `${poolCount}n, ${v.maxPerPool}n, ${openPositions.length}n, ${v.maxOpen}n, ${axoBool(finiteOk)}, ${proposedC}n, ${capC}n, ${exposureC}n`;
      const leanApproved = runLeanBool(`K.alloc_approved_c(${kernelArgs})`);
      const leanAdjusted = runLeanNat(`K.alloc_adjusted_c(${kernelArgs})`);
      expect(ts.approved).toBe(v.expectedApproved);
      expect(ts.adjustedDepositUsd).toBe(v.expectedAdjustedUsd);
      expect(leanApproved).toBe(ts.approved);
      expect(Number(leanAdjusted)).toBe(Math.round(ts.adjustedDepositUsd * 100));
    }
  });
});

// ── AX-P: risk gate 6 (checkPositionSizeGate) parity ─────────────────────────
// Real TS source of truth: evaluateRisk gate 6 (engine/risk-service.ts
// checkPositionSizeGate — not exported, so parity goes through the real
// evaluateRisk; fixtures patterned on AX-O above + bench/risk.test.ts
// "position size cap"). Earlier gates are kept passing (confidence 0.9,
// no halt, ≤1 position on the pool, recentPnlUsd 0) so every ENTER outcome
// below is gate 6's. Kernel codes: 0 approve unchanged (no adjustedSizeUsd),
// 1 approve adjusted (adjustedSizeUsd = headroom), 2 reject; the TS reason
// tag is asserted separately per vector, since all rejects share code 2.
// Host projections: capC = max(portfolio × pct, 0) in cents (the pct
// multiplication stays host-side, as in AX-O), finiteOk mirrors gate 6's
// finite check exactly (size/portfolio/exposure/pct/floor — AX-Q added
// pct+floor after finding NaN comparisons fell through to a NaN approval),
// and non-finite sizes map so the kernel's floor-first order matches the TS
// comparisons (-Infinity -> 0c floors, NaN/+Infinity -> floorC passes the
// floor leg into the finite reject; finite negatives clamp to 0c, the same
// floor-reject branch for positive floors). Not mirrored: a non-finite
// portfolio leg is unreachable through evaluateRisk (gate 4 rejects first).
describeIf("lean parity AX-P risk gate 6 (position size)", () => {
  const axpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXP_POOL = "AxpPool1111111111111111111111111111111111111";
  const AXP_OTHER_POOL = "AxpOtherPool111111111111111111111111111111";

  function axpPosition(id: string, poolAddress: string, currentValueUsd: number): Position {
    return {
      id,
      poolAddress,
      poolName: "AX-P parity",
      lowerBinId: 4990,
      upperBinId: 5010,
      liquidityShares: 0n,
      depositedUsd: currentValueUsd,
      currentValueUsd,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  }

  interface AxpVector {
    readonly action: ActionType;
    readonly sizeUsd?: number;
    readonly floorUsd?: number;
    readonly portfolioUsd: number;
    readonly pct: number;
    readonly positions: ReadonlyArray<readonly [string, number]>;
    readonly expectedCode: 0 | 1 | 2;
    readonly expectedApproved: boolean;
    readonly expectedAdjustedUsd?: number;
    readonly expectedAdjustedC: number;
    readonly reasonTag: string;
  }

  const vectors: AxpVector[] = [
    // Within cap: approved unchanged, no adjustedSizeUsd.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 50_000,
      reasonTag: "All risk checks passed",
    },
    // Size == cap boundary: size ≤ maxSize approves unchanged (no clamp).
    {
      action: "ENTER",
      sizeUsd: 4000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 400_000,
      reasonTag: "All risk checks passed",
    },
    // Size == remaining headroom boundary: unchanged.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3500]],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 50_000,
      reasonTag: "All risk checks passed",
    },
    // Size == floor boundary: strict < passes at the default $10 floor.
    {
      action: "ENTER",
      sizeUsd: 10,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 1000,
      reasonTag: "All risk checks passed",
    },
    // Size == configured micro floor ($5): approved unchanged.
    {
      action: "ENTER",
      sizeUsd: 5,
      floorUsd: 5,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 500,
      reasonTag: "All risk checks passed",
    },
    // Just below the floor: floor reject (checked before finite/headroom).
    {
      action: "ENTER",
      sizeUsd: 9.99,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Zero size floors; negative size takes the same floor branch (0c host-side).
    {
      action: "ENTER",
      sizeUsd: 0,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Zero size at a ZERO floor: the dust branch cannot catch it, so the
    // explicit non-positive guard rejects (kernel: size_c = 0).
    {
      action: "ENTER",
      sizeUsd: 0,
      floorUsd: 0,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "positive finite",
    },
    {
      action: "ENTER",
      sizeUsd: -50,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Above cap with no exposure: adjusted to the full $4,000 cap.
    {
      action: "ENTER",
      sizeUsd: 6000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 4000,
      expectedAdjustedC: 400_000,
      reasonTag: "Size capped to",
    },
    // Above headroom: adjusted to $500; the other pool's $9,999 is not
    // counted in this pool's exposure.
    {
      action: "ENTER",
      sizeUsd: 1000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [
        [AXP_POOL, 3500],
        [AXP_OTHER_POOL, 9999],
      ],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 500,
      expectedAdjustedC: 50_000,
      reasonTag: "Size capped to",
    },
    // Adjusted == floor boundary: strict dust < approves the $10 clamp.
    {
      action: "ENTER",
      sizeUsd: 1000,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3990]],
      expectedCode: 1,
      expectedApproved: true,
      expectedAdjustedUsd: 10,
      expectedAdjustedC: 1000,
      reasonTag: "Size capped to",
    },
    // Adjusted below floor: dust-clamp reject (headroom $5 < $10 floor).
    {
      action: "ENTER",
      sizeUsd: 100,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 3995]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "skipping dust entry",
    },
    // Cap exactly filled / over-filled: saturating headroom 0 rejects.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 4000]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "already fills",
    },
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, 4500]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "already fills",
    },
    // Non-applicable shapes pass gate 6 untouched (below-floor sizes included).
    {
      action: "HOLD",
      sizeUsd: 2,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 200,
      reasonTag: "All risk checks passed",
    },
    {
      action: "REBALANCE",
      sizeUsd: 2,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 0,
      expectedApproved: true,
      expectedAdjustedC: 200,
      reasonTag: "All risk checks passed",
    },
    // Missing ENTER size fails closed: no numeric branch can cap it, and the
    // kernel sees size_c = 0 < floor_c (its zero-size dust branch).
    {
      action: "ENTER",
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "positive finite",
    },
    // Non-finite size: NaN/+Infinity pass the floor leg (comparisons false)
    // and reject at the finite check; -Infinity floors first.
    {
      action: "ENTER",
      sizeUsd: Number.NaN,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    {
      action: "ENTER",
      sizeUsd: Number.POSITIVE_INFINITY,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    {
      action: "ENTER",
      sizeUsd: Number.NEGATIVE_INFINITY,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "is below the",
    },
    // Non-finite aggregate pool exposure (a NaN mark on the pool) rejects.
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [[AXP_POOL, Number.NaN]],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    // AX-Q: non-finite allocation pct rejects (was: NaN comparisons fell
    // through every branch to an adjusted approval carrying NaN size).
    {
      action: "ENTER",
      sizeUsd: 500,
      portfolioUsd: 10_000,
      pct: Number.NaN,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
    // AX-Q: non-finite entry floor rejects the same way.
    {
      action: "ENTER",
      sizeUsd: 500,
      floorUsd: Number.NaN,
      portfolioUsd: 10_000,
      pct: 0.4,
      positions: [],
      expectedCode: 2,
      expectedApproved: false,
      expectedAdjustedC: 0,
      reasonTag: "refusing entry",
    },
  ];

  function axpTsCode(result: RiskResult): number {
    if (!result.approved) return 2;
    return result.adjustedSizeUsd === undefined ? 0 : 1;
  }

  function axpSizeC(sizeUsd: number | undefined, floorUsd: number): number {
    if (sizeUsd === undefined) return 0;
    if (sizeUsd === Number.NEGATIVE_INFINITY) return 0;
    if (!Number.isFinite(sizeUsd)) return Math.round(floorUsd * 100);
    return Math.max(0, Math.round(sizeUsd * 100));
  }

  function axpCapC(portfolioUsd: number, pct: number): number {
    return Number.isFinite(portfolioUsd * pct)
      ? Math.round(Math.max(portfolioUsd * pct, 0) * 100)
      : 0;
  }

  function axpFiniteOk(v: AxpVector, exposureUsd: number, floorUsd: number): boolean {
    return (
      Number.isFinite(v.sizeUsd) &&
      Number.isFinite(v.portfolioUsd) &&
      Number.isFinite(exposureUsd) &&
      Number.isFinite(v.pct) &&
      Number.isFinite(floorUsd)
    );
  }

  function axpCheckVector(v: AxpVector): void {
    const floorUsd = v.floorUsd ?? ENTRY_SIZE_FLOOR_USD;
    const riskConfig: RiskConfig = {
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: v.pct,
      maxPositionsPerPool: 2,
      ...(v.floorUsd !== undefined && { entrySizeFloorUsd: v.floorUsd }),
    };
    const decision: AgentDecision = {
      action: v.action,
      poolAddress: AXP_POOL,
      confidence: 0.9,
      reasoning: "axp parity",
      ...(v.sizeUsd !== undefined && { positionSizeUsd: v.sizeUsd }),
    };
    const openPositions = v.positions.map(([pool, value], i) =>
      axpPosition(`pos-${i}`, pool, value),
    );
    const ctx: RiskContext = {
      openPositions,
      portfolioValueUsd: v.portfolioUsd,
      recentPnlUsd: 0,
      poolAddress: AXP_POOL,
    };
    const result = evaluateRisk(riskConfig, decision, ctx);
    expect(result.approved).toBe(v.expectedApproved);
    expect(result.adjustedSizeUsd).toBe(v.expectedAdjustedUsd);
    expect(result.reason).toContain(v.reasonTag);
    expect(axpTsCode(result)).toBe(v.expectedCode);

    const exposureUsd = openPositions
      .filter((p) => p.poolAddress === AXP_POOL)
      .reduce((sum, p) => sum + p.currentValueUsd, 0);
    const applies = v.action === "ENTER";
    const finiteOk = axpFiniteOk(v, exposureUsd, floorUsd);
    const exposureC = Number.isFinite(exposureUsd) ? Math.max(0, Math.round(exposureUsd * 100)) : 0;
    // Non-finite floor has no Nat cents; project floorC = sizeC so the
    // kernel's floor leg passes and the finite reject decides (AX-Q).
    const floorC = Number.isFinite(floorUsd)
      ? Math.round(floorUsd * 100)
      : axpSizeC(v.sizeUsd, floorUsd);
    const kernelArgs = [
      axpBool(applies),
      axpBool(finiteOk),
      `${axpSizeC(v.sizeUsd, floorUsd)}n`,
      `${floorC}n`,
      `${axpCapC(v.portfolioUsd, v.pct)}n`,
      `${exposureC}n`,
    ].join(", ");
    expect(Number(runLeanNat(`K.size_gate_c(${kernelArgs})`))).toBe(v.expectedCode);
    expect(Number(runLeanNat(`K.size_gate_adjusted_c(${kernelArgs})`))).toBe(v.expectedAdjustedC);
  }

  it("gate 6 verdicts match checkPositionSizeGate branch-for-branch", () => {
    for (const v of vectors) {
      axpCheckVector(v);
    }
  });
});

describeIf("lean parity AX-X winner/dip scale-in + consecutive-loss breaker", () => {
  const axxBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const AXX_POOL = "AxxPool11111111111111111111111111111111111111";
  const AXX_PRICE_SCALE = 1_000_000;

  // Host projection for the scale-in kernels: a price is known iff finite
  // and positive (the TS guards in launch-position.ts); stepPct projects
  // to millionths. Known prices project with a COMMON pair scale starting
  // at AXX_PRICE_SCALE and escalating by decades (safe-integer capped) so
  // the smaller known price still lands near AXX_PRICE_SCALE: tiny prices
  // (1e-7 vs 9e-8) keep their relative movement instead of both rounding
  // to 0 under a fixed scale. Decimal escalation keeps short-decimal
  // prices exact, so exact-step boundaries are not perturbed by rounding.
  function axxPricePair(anchorPrice: number, currentPrice: number) {
    const isKnown = (price: number) => Number.isFinite(price) && price > 0;
    const anchorKnown = isKnown(anchorPrice);
    const currentKnown = isKnown(currentPrice);
    const knownPrices = [
      ...(anchorKnown ? [anchorPrice] : []),
      ...(currentKnown ? [currentPrice] : []),
    ];
    const minKnown = knownPrices.length > 0 ? Math.min(...knownPrices) : 0;
    const maxKnown = knownPrices.length > 0 ? Math.max(...knownPrices) : 0;
    let scale = AXX_PRICE_SCALE;
    while (minKnown > 0 && minKnown * scale < AXX_PRICE_SCALE && maxKnown * scale * 10 <= 9e15) {
      scale *= 10;
    }
    return {
      anchor: { known: anchorKnown, nat: anchorKnown ? Math.round(anchorPrice * scale) : 0 },
      current: { known: currentKnown, nat: currentKnown ? Math.round(currentPrice * scale) : 0 },
    };
  }

  interface AxxScaleVector {
    readonly anchorPrice: number;
    readonly currentPrice: number;
    readonly stepPct: number;
    readonly steps: number;
    readonly maxSteps: number;
    readonly equityPositive?: boolean;
    readonly expected: boolean;
  }

  const axxWinnerVectors: AxxScaleVector[] = [
    // Above / at / below the 5% step (boundary is inclusive in TS).
    { anchorPrice: 100, currentPrice: 106, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 105, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 104, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // No positive equity, no winner scale-in even on a big rise.
    {
      anchorPrice: 100,
      currentPrice: 110,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      equityPositive: false,
      expected: false,
    },
    // A drop never fires the winner trigger.
    {
      anchorPrice: 100,
      currentPrice: 94,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Step counter: at max blocks, one below max still fires.
    {
      anchorPrice: 100,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 3,
      maxSteps: 3,
      expected: false,
    },
    {
      anchorPrice: 100,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 2,
      maxSteps: 3,
      expected: true,
    },
    // Unknown prices never fire.
    { anchorPrice: 0, currentPrice: 120, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 0, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    {
      anchorPrice: Number.NaN,
      currentPrice: 120,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    {
      anchorPrice: 100,
      currentPrice: Number.NaN,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Zero step: flat fires (rise 0 >= 0), any drop does not.
    { anchorPrice: 100, currentPrice: 100, stepPct: 0, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 99, stepPct: 0, steps: 0, maxSteps: 3, expected: false },
    // Non-default anchor/step: 8% < 10% quiet, exactly 10% fires.
    { anchorPrice: 50, currentPrice: 54, stepPct: 0.1, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 50, currentPrice: 55, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    // Float boundary (CodeRabbit #396): 100 -> 120 at exactly 20% fired
    // neither side under the old division form (120/100 - 1 = 0.19999…);
    // TS now cross-multiplies, matching the kernel's exact comparison.
    { anchorPrice: 100, currentPrice: 120, stepPct: 0.2, steps: 0, maxSteps: 3, expected: true },
    // Tiny prices keep relative movement under pair scaling: a 10% DECLINE
    // never fires winner, an 11% rise fires (fixed micro-scale rounded
    // both to 0 and the kernel fired spuriously on 0 <= 0).
    {
      anchorPrice: 1e-7,
      currentPrice: 9e-8,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    { anchorPrice: 9e-8, currentPrice: 1e-7, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
  ];

  it("winner scale-in kernel matches shouldScaleInWinner incl. step boundary", () => {
    for (const v of axxWinnerVectors) {
      const expected = shouldScaleInWinner({
        anchorPrice: v.anchorPrice,
        currentPrice: v.currentPrice,
        stepPct: v.stepPct,
        steps: v.steps,
        maxSteps: v.maxSteps,
        equityPositive: v.equityPositive ?? true,
      }).scale;
      expect(expected).toBe(v.expected);
      const { anchor, current } = axxPricePair(v.anchorPrice, v.currentPrice);
      const stepNum = Math.round(v.stepPct * AXX_PRICE_SCALE);
      const lean = runLeanBool(
        `K.winner_scale_fires(${axxBool(v.equityPositive ?? true)}, ${axxBool(anchor.known)}, ${axxBool(current.known)}, ${v.steps}n, ${v.maxSteps}n, ${anchor.nat}n, ${current.nat}n, ${stepNum}n, ${AXX_PRICE_SCALE}n)`,
      );
      expect(lean).toBe(expected);
    }
  });

  const axxDipVectors: AxxScaleVector[] = [
    // Below / at / above the 5% drop step (boundary inclusive).
    { anchorPrice: 100, currentPrice: 94, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 95, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 96, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // A rise never fires the dip trigger.
    { anchorPrice: 100, currentPrice: 106, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    // Step counter: at max blocks, one below max still fires.
    { anchorPrice: 100, currentPrice: 90, stepPct: 0.05, steps: 3, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 90, stepPct: 0.05, steps: 2, maxSteps: 3, expected: true },
    // Unknown prices never fire.
    { anchorPrice: 0, currentPrice: 94, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    { anchorPrice: 100, currentPrice: 0, stepPct: 0.05, steps: 0, maxSteps: 3, expected: false },
    {
      anchorPrice: Number.NaN,
      currentPrice: 94,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    // Zero step: flat fires (drop 0 >= 0), any rise does not.
    { anchorPrice: 100, currentPrice: 100, stepPct: 0, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 100, currentPrice: 101, stepPct: 0, steps: 0, maxSteps: 3, expected: false },
    // Non-default anchor/step: 44 is -12% (fires), 46 is -8% (quiet), and
    // the exact 10% boundary 45/50 fires on both sides now that TS
    // cross-multiplies (anchor - current >= stepPct * anchor) instead of
    // comparing the rounded float 1 - 0.9 = 0.09999… < 0.1.
    { anchorPrice: 50, currentPrice: 44, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 50, currentPrice: 45, stepPct: 0.1, steps: 0, maxSteps: 3, expected: true },
    { anchorPrice: 50, currentPrice: 46, stepPct: 0.1, steps: 0, maxSteps: 3, expected: false },
    // Tiny prices under pair scaling: 11% rise never fires dip, 10% drop does.
    {
      anchorPrice: 9e-8,
      currentPrice: 1e-7,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
      expected: false,
    },
    { anchorPrice: 1e-7, currentPrice: 9e-8, stepPct: 0.05, steps: 0, maxSteps: 3, expected: true },
  ];

  it("dip scale-in kernel matches shouldScaleInRunner incl. step boundary", () => {
    for (const v of axxDipVectors) {
      const expected = shouldScaleInRunner({
        anchorPrice: v.anchorPrice,
        currentPrice: v.currentPrice,
        stepPct: v.stepPct,
        steps: v.steps,
        maxSteps: v.maxSteps,
      }).scale;
      expect(expected).toBe(v.expected);
      const { anchor, current } = axxPricePair(v.anchorPrice, v.currentPrice);
      const stepNum = Math.round(v.stepPct * AXX_PRICE_SCALE);
      const lean = runLeanBool(
        `K.dip_scale_fires(${axxBool(anchor.known)}, ${axxBool(current.known)}, ${v.steps}n, ${v.maxSteps}n, ${anchor.nat}n, ${current.nat}n, ${stepNum}n, ${AXX_PRICE_SCALE}n)`,
      );
      expect(lean).toBe(expected);
    }
  });

  // DOCUMENTED PARITY BAND (decision on CodeRabbit #396 thread, 2026-12-13):
  // at stepPct=0.14 the TS float threshold 0.14*50 = 7.000000000000001
  // exceeds the exact movement 7, so TS misses the exact-step trigger
  // while the exact-integer kernel fires. This is the accepted residual
  // divergence: the kernel encodes exact math (the spec), TS float
  // rounding is not encoded as spec, and no production change is made for
  // a band with no demonstrated trading impact (default stepPct=0.05 and
  // the cross-multiplied boundaries above all agree). Pinned here so the
  // divergence is explicit and bounded, not silent.
  it("pins the documented float parity band at stepPct=0.14 (TS misses, kernel fires)", () => {
    const dipTs = shouldScaleInRunner({
      anchorPrice: 50,
      currentPrice: 43,
      stepPct: 0.14,
      steps: 0,
      maxSteps: 3,
    }).scale;
    const winnerTs = shouldScaleInWinner({
      anchorPrice: 50,
      currentPrice: 57,
      stepPct: 0.14,
      steps: 0,
      maxSteps: 3,
      equityPositive: true,
    }).scale;
    expect(dipTs).toBe(false);
    expect(winnerTs).toBe(false);
    const dipPair = axxPricePair(50, 43);
    const dipLean = runLeanBool(
      `K.dip_scale_fires(${axxBool(dipPair.anchor.known)}, ${axxBool(dipPair.current.known)}, 0n, 3n, ${dipPair.anchor.nat}n, ${dipPair.current.nat}n, ${Math.round(0.14 * AXX_PRICE_SCALE)}n, ${AXX_PRICE_SCALE}n)`,
    );
    expect(dipLean).toBe(true);
    const winnerPair = axxPricePair(50, 57);
    const winnerLean = runLeanBool(
      `K.winner_scale_fires(${axxBool(true)}, ${axxBool(winnerPair.anchor.known)}, ${axxBool(winnerPair.current.known)}, 0n, 3n, ${winnerPair.anchor.nat}n, ${winnerPair.current.nat}n, ${Math.round(0.14 * AXX_PRICE_SCALE)}n, ${AXX_PRICE_SCALE}n)`,
    );
    expect(winnerLean).toBe(true);
  });

  it("runner provenance kernel matches the frozen truth table (issue #599)", () => {
    const provenance = (
      modeEnabled: boolean,
      isLaunch: boolean,
      inLaunchScan: boolean,
      runner: boolean,
    ): boolean => modeEnabled && isLaunch && (inLaunchScan || runner);
    for (const modeEnabled of [false, true]) {
      for (const isLaunch of [false, true]) {
        for (const inLaunchScan of [false, true]) {
          for (const runner of [false, true]) {
            const expected = provenance(modeEnabled, isLaunch, inLaunchScan, runner);
            const lean = runLeanBool(
              `K.runner_provenance(${axxBool(modeEnabled)}, ${axxBool(isLaunch)}, ${axxBool(inLaunchScan || runner)})`,
            );
            expect(lean).toBe(expected);
          }
        }
      }
    }
    // A normal-lane (non-launch) decision never stamps runner identity,
    // whatever the managed-lane membership — the #599 leak shape.
    expect(provenance(true, false, true, true)).toBe(false);
    expect(provenance(true, true, false, false)).toBe(false);
  });

  it("scale-in band leg + leg split kernels match the TS helpers (issue #600)", () => {
    const legCode = { y: 0n, x: 1n, both: 2n } as const;
    const bandVectors = [
      { newLowerBinId: 4872, newUpperBinId: 4882, activeBinId: 5000 }, // dip band
      { newLowerBinId: 5010, newUpperBinId: 5020, activeBinId: 5000 }, // above band
      { newLowerBinId: 4999, newUpperBinId: 5001, activeBinId: 5000 }, // winner band
      { newLowerBinId: 4990, newUpperBinId: 5000, activeBinId: 5000 }, // upper edge touches active: depositOnlyY
      { newLowerBinId: 5000, newUpperBinId: 5010, activeBinId: 5000 }, // lower edge at active: straddling
      { newLowerBinId: -216, newUpperBinId: -206, activeBinId: -200 }, // negative bins
    ];
    for (const v of bandVectors) {
      const expected = scaleInBandLeg(v);
      const lean = runLeanNat(
        `K.scale_in_band_side_c(${v.newLowerBinId}n, ${v.newUpperBinId}n, ${v.activeBinId}n)`,
      );
      expect(lean).toBe(legCode[expected]);
    }
    // Cent parity: even cent tops are exact; the odd-cent top pins the
    // documented floor quantization (kernel x = floor, y = remainder).
    for (const topC of [0n, 100n, 10_000n, 10_001n, 999_999n]) {
      for (const leg of ["y", "x", "both"] as const) {
        const ts = scaleInTopUpLegUsd(leg, Number(topC) / 100);
        const leanX = runLeanNat(`K.scale_in_topup_x_c(${legCode[leg]}n, ${topC}n)`);
        const leanY = runLeanNat(`K.scale_in_topup_y_c(${legCode[leg]}n, ${topC}n)`);
        expect(leanX).toBe(BigInt(Math.floor(ts.xUsd * 100)));
        expect(leanY).toBe(topC - leanX);
        expect(leanX + leanY).toBe(topC);
      }
    }
  });

  interface AxxConsecVector {
    readonly realized: readonly (number | null)[];
    readonly maxConsecLosses: number;
    readonly expectedStreak: number;
    readonly expectedTrip: boolean;
    /** Optional cost basis per observation for the percentage materiality floor. */
    readonly depositedUsd?: number;
    readonly minLossUsd?: number;
    readonly minLossPct?: number;
    /**
     * Hand-derived host projection used by the Lean kernel: 0 = unknown /
     * immaterial scratch (ignored, neither counts nor breaks), 1 = material
     * priced loss, 2 = priced non-loss (resets).
     */
    readonly codes?: readonly number[];
  }

  // Newest-first realized values; expectedStreak is the hand-derived
  // priced-loss prefix length (unknowns skipped, first priced >= 0 ends it).
  const axxConsecVectors: AxxConsecVector[] = [
    { realized: [-2, -2, -2], maxConsecLosses: 3, expectedStreak: 3, expectedTrip: true },
    { realized: [-2, -2], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [-2, null, -2, -2], maxConsecLosses: 3, expectedStreak: 3, expectedTrip: true },
    { realized: [-2, null, -2], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [-2, 1, -2, -2], maxConsecLosses: 3, expectedStreak: 1, expectedTrip: false },
    { realized: [-2, 0, -2, -2], maxConsecLosses: 3, expectedStreak: 1, expectedTrip: false },
    { realized: [1, -2, -2, -2], maxConsecLosses: 3, expectedStreak: 0, expectedTrip: false },
    { realized: [-2, -2, -2, -2], maxConsecLosses: 3, expectedStreak: 4, expectedTrip: true },
    { realized: [-2, -2, -2], maxConsecLosses: 0, expectedStreak: 3, expectedTrip: false },
    { realized: [-2, -2, -2], maxConsecLosses: -2, expectedStreak: 3, expectedTrip: false },
    {
      realized: [-2, Number.NaN, -2, -2],
      maxConsecLosses: 3,
      expectedStreak: 3,
      expectedTrip: true,
    },
    { realized: [null, null, -2, -2], maxConsecLosses: 2, expectedStreak: 2, expectedTrip: true },
    { realized: [-2, -2, null], maxConsecLosses: 3, expectedStreak: 2, expectedTrip: false },
    { realized: [], maxConsecLosses: 1, expectedStreak: 0, expectedTrip: false },
    { realized: [-2, -2], maxConsecLosses: 2.9, expectedStreak: 2, expectedTrip: true },
    // Materiality floor vectors: immaterial negative closes project to code 0
    // (skipped — neither count nor break), matching the Lean `consec_streak`
    // code-0 semantics.
    {
      realized: [-0.04, -0.04, -0.04],
      depositedUsd: 40,
      maxConsecLosses: 2,
      expectedStreak: 0,
      expectedTrip: false,
      codes: [0, 0, 0],
    },
    {
      realized: [-0.25, -0.25],
      depositedUsd: 20,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 1],
    },
    {
      realized: [-0.6, -0.04, -0.6],
      depositedUsd: 1000,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 0, 1],
    },
    {
      realized: [-0.1, -0.09],
      depositedUsd: 10,
      maxConsecLosses: 1,
      expectedStreak: 1,
      expectedTrip: true,
      codes: [1, 0],
    },
    {
      realized: [-0.01, -0.01],
      minLossUsd: 0,
      minLossPct: 0,
      maxConsecLosses: 2,
      expectedStreak: 2,
      expectedTrip: true,
      codes: [1, 1],
    },
    {
      realized: [-0.01, -0.01],
      minLossUsd: 0,
      minLossPct: 0.01,
      maxConsecLosses: 1,
      expectedStreak: 0,
      expectedTrip: false,
      codes: [0, 0],
    },
    {
      realized: [-0.5, -0.49],
      depositedUsd: 1000,
      maxConsecLosses: 1,
      expectedStreak: 1,
      expectedTrip: true,
      codes: [1, 0],
    },
  ];

  it("consecutive-loss kernel matches findConsecutiveLossTrips incl. NULL + materiality handling", () => {
    for (const v of axxConsecVectors) {
      const observations = v.realized.map((realizedPnlUsd, i) => ({
        positionId: `axx-${i}`,
        poolAddress: AXX_POOL,
        realizedPnlUsd,
        depositedUsd: v.depositedUsd,
      }));
      const trips = findConsecutiveLossTrips(observations, {
        maxConsecLosses: v.maxConsecLosses,
        minLossUsd: v.minLossUsd,
        minLossPct: v.minLossPct,
      });
      expect(trips.length > 0).toBe(v.expectedTrip);
      if (trips[0] !== undefined) {
        expect(trips[0].streakLength).toBe(v.expectedStreak);
      }
      // Host projection: 0 unknown/immaterial scratch (null/non-finite or
      // below the materiality floor), 1 material priced loss, 2 priced
      // non-loss; max is floored by TS and <= 0 disables (Nat 0).
      const codes =
        v.codes ?? v.realized.map((r) => (r === null || !Number.isFinite(r) ? 0 : r < 0 ? 1 : 2));
      expect(codes).toHaveLength(v.realized.length);
      const maxNat = v.maxConsecLosses > 0 ? Math.floor(v.maxConsecLosses) : 0;
      const codeArgs = codes.map((c) => `, ${c}n`).join("");
      expect(Number(runLeanNat(`K.consec_streak(${codes.map((c) => `${c}n`).join(", ")})`))).toBe(
        v.expectedStreak,
      );
      expect(runLeanBool(`K.consec_trip(${maxNat}n${codeArgs})`)).toBe(v.expectedTrip);
    }
  });
});

// ── HawkFi borrowings kernels (crystallization debit, launch TP, direction, reshape) ──
// Real sources of truth: blood-rebalance-force-kernels / rebalanceDirectionOk /
// redistributionDue (engine/rebalance-policy.ts) and
// launchEquityTakeProfitTriggered (engine/cycle/launch-helpers.ts).
// Host projections (Kernels.lean header): money in whole cents; factor in bps;
// negative crystallized clamps to 0 (TS Math.max(0, crystallized)); the kernel's
// saturating subtraction floors negative adjusted benefit at 0, matching the
// `<= minBenefit` comparison only when minBenefit >= 0 (vectors stay there).
// rebalanceDirectionOk maps "both" -> 0, "up" -> 1, "down" -> 2 and passes a
// signed delta. reshapeDue mirrors the inner predicate of redistributionDue
// after the host computes driftBins = |active - anchor| and in-range; the null
// anchor guard is host-side and asserted directly on the TS function.
describeIf("lean parity hawkfi rebalance/launch-TP kernels", () => {
  const hawkBool = (b: boolean): string => (b ? "True{}" : "False{}");

  it("crystallization debit kernel matches the Blood adjusted-benefit kernel", async () => {
    const vectors = [
      { net: 15, crystallized: 20, factor: 0.5 },
      { net: 15, crystallized: 20, factor: 1 },
      { net: 15, crystallized: 20, factor: 0 },
      { net: 15, crystallized: -50, factor: 1 },
      { net: 12.34, crystallized: 7.5, factor: 1 },
      { net: 10.01, crystallized: 10, factor: 1 },
      { net: 0, crystallized: 5, factor: 1 },
      { net: 100, crystallized: 33.33, factor: 2 },
    ] as const;
    for (const v of vectors) {
      const args = [
        toNat(v.net),
        `${Math.round(v.factor * 10_000)}n`,
        toNat(Math.max(0, v.crystallized)),
      ].join(", ");
      const cents = await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: v.net,
        crystallizedUsd: v.crystallized,
        crystallizationFactor: v.factor,
      });
      expect(cents, JSON.stringify(v)).toBe(
        Number(runLeanNat(`K.adjustedRebalanceBenefitCents(${args})`)),
      );
    }
  });

  it("rebalance benefit gate kernel matches adjusted > minBenefit (program.ts:14547)", async () => {
    // The gate is inline in buildPhase2RebalanceDecision: a non-force
    // rebalance holds when adjustedNetBenefitUsd <= minRebalanceNetBenefitUsd,
    // i.e. it is allowed iff adjusted > minBenefit. The kernel saturates
    // negative adjusted values to 0; vectors keep minBenefit >= 0 so the
    // saturating subtraction preserves the verdict.
    const vectors = [
      { net: 15, crystallized: 20, factor: 1, minBenefit: 0 },
      { net: 10.01, crystallized: 10, factor: 1, minBenefit: 0 },
      { net: 15, crystallized: 20, factor: 0.5, minBenefit: 4.99 },
      { net: 15, crystallized: 20, factor: 0.5, minBenefit: 5 },
      { net: 5, crystallized: 3, factor: 1, minBenefit: 2 },
      { net: 5, crystallized: 3, factor: 1, minBenefit: 1.99 },
      { net: 25, crystallized: 10, factor: 0.5, minBenefit: 10 },
      { net: 25, crystallized: 10, factor: 0.5, minBenefit: 20.01 },
    ] as const;
    for (const v of vectors) {
      const adjustedCents = await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: v.net,
        crystallizedUsd: v.crystallized,
        crystallizationFactor: v.factor,
      });
      const verdict = await rebalanceVerdictKernel({
        adjustedNetBenefitUsd: (adjustedCents ?? 0) / 100,
        effectiveMinNetBenefitUsd: v.minBenefit,
        recoveryProb: 1,
        forceThreshold: 0,
      });
      const tsAllowed = verdict === "benefit";
      const args = [
        toNat(v.net),
        `${Math.round(v.factor * 10_000)}n`,
        toNat(Math.max(0, v.crystallized)),
        toNat(v.minBenefit),
      ].join(", ");
      expect(runLeanBool(`K.rebalanceBenefitOk(${args})`), JSON.stringify(v)).toBe(tsAllowed);
    }
  });

  it("recovery-force rebalance guard matches positive-carry requirement", async () => {
    // TS: force-rebalance requires recoveryProb <= forceThreshold AND
    // adjustedNetBenefitUsd > 0; non-positive carry is withheld.
    const vectors = [
      { net: -5, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 0, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 0.01, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 5, recoveryProb: 0.2, forceThreshold: 0.3, forceEligible: true },
      { net: 5, recoveryProb: 0.5, forceThreshold: 0.3, forceEligible: false },
      { net: 0, recoveryProb: 0.5, forceThreshold: 0.3, forceEligible: false },
      // Threshold <= 0 disables the force path: probability 0 is NOT eligible.
      { net: 5, recoveryProb: 0, forceThreshold: 0, forceEligible: false },
      { net: 5, recoveryProb: 0, forceThreshold: -1, forceEligible: false },
    ] as const;
    for (const v of vectors) {
      const tsForce =
        (await rebalanceVerdictKernel({
          adjustedNetBenefitUsd: v.net,
          effectiveMinNetBenefitUsd: 10,
          recoveryProb: v.recoveryProb,
          forceThreshold: v.forceThreshold,
        })) === "force";
      const netCents = BigInt(Math.max(0, Math.round(v.net * 100)));
      const lean = runLeanBool(`K.rebalanceForceOk(${netCents}n, ${hawkBool(v.forceEligible)})`);
      expect(lean, JSON.stringify(v)).toBe(tsForce);
    }
  });

  it("launch equity TP kernel matches launchEquityTakeProfitTriggered (USD denomination)", () => {
    // Kernel covers the USD path only (proceeds = mark + claimed fees +
    // rewards, basis = deposit). SOL denomination converts through prices
    // host-side and is intentionally not projected into this kernel.
    const vectors = [
      { deposit: 100, current: 125, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 124.99, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 130, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 100, fees: 0, rewards: 0, threshold: 0.25 },
      { deposit: 100, current: 150, fees: 0, rewards: 0, threshold: 0.5 },
      { deposit: 100, current: 149.99, fees: 0, rewards: 0, threshold: 0.5 },
      { deposit: 100, current: 90, fees: 25, rewards: 15, threshold: 0.25 },
      { deposit: 100, current: 80, fees: 15, rewards: 5, threshold: 0.25 },
      { deposit: 100, current: 110.01, fees: 0, rewards: 0, threshold: 0.1 },
      { deposit: 100, current: 109.99, fees: 0, rewards: 0, threshold: 0.1 },
      { deposit: 100, current: 200, fees: 0, rewards: 0, threshold: 0 },
      { deposit: 0, current: 50, fees: 0, rewards: 0, threshold: 0.5 },
    ] as const;
    for (const v of vectors) {
      const ts = launchEquityTakeProfitTriggered({
        currentValueUsd: v.current,
        cumulativeFeesClaimedUsd: v.fees,
        cumulativeRewardsClaimedUsd: v.rewards,
        depositedUsd: v.deposit,
        thresholdPct: v.threshold,
        denomination: "usd",
      });
      const proceeds = v.current + v.fees + v.rewards;
      const args = [toNat(proceeds), toNat(v.deposit), `${Math.round(v.threshold * 10_000)}n`].join(
        ", ",
      );
      expect(runLeanBool(`K.launchTpTriggered(${args})`)).toBe(ts);
    }
  });

  it("SOL daily drawdown kernel matches solDailyDrawdownBreached (milli-SOL quantization)", () => {
    // Vectors are exact at milli-SOL / bps precision so the quantized Lean
    // kernel and the float TS helper must agree bit-for-bit.
    const vectors = [
      { baselineSol: 10, currentSol: 9, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.001, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 8, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 10, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 11, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 5, thresholdPct: 10, enabled: false, known: true },
      { baselineSol: 10, currentSol: 5, thresholdPct: 10, enabled: true, known: false },
      { baselineSol: 10, currentSol: 5, thresholdPct: 0, enabled: true, known: true },
      { baselineSol: 0, currentSol: 0, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 2.5, currentSol: 2.25, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 2.5, currentSol: 2.251, thresholdPct: 10, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.5, thresholdPct: 5, enabled: true, known: true },
      { baselineSol: 10, currentSol: 9.501, thresholdPct: 5, enabled: true, known: true },
    ] as const;
    for (const v of vectors) {
      const ts = solDailyDrawdownBreached({
        enabled: v.enabled,
        drawdownPctSol: v.known ? drawdownPct(v.baselineSol, v.currentSol) : null,
        maxDrawdownPctSol: v.thresholdPct,
      });
      const args = [
        toMilli(v.baselineSol),
        toMilli(v.currentSol),
        `${Math.round(v.thresholdPct * 100)}n`,
        hawkBool(v.enabled),
        hawkBool(v.known),
      ].join(", ");
      expect(runLeanBool(`K.solDailyDrawdownBreached(${args})`)).toBe(ts);
    }
  });

  it("directional rebalance kernel matches the frozen policy-guard fixture", () => {
    const dirCodes: Readonly<Record<"both" | "up" | "down", number>> = {
      both: 0,
      up: 1,
      down: 2,
    };
    for (const v of POLICY_GUARD_FIXTURE.rebalance_direction) {
      const lean = runLeanBool(
        `K.rebalanceDirectionOk(${dirCodes[v.direction]}n, ${v.delta_bins}n)`,
      );
      expect(lean, v.name).toBe(v.expected_ok);
    }
  });

  it("reshape kernel matches redistributionDue on absolute anchor-relative drift", () => {
    const base = { lowerBinId: 120, upperBinId: 130, triggerBins: 3 };
    const vectors: ReadonlyArray<{
      readonly active: number;
      readonly anchor: number;
      readonly trigger?: number;
    }> = [
      { active: 127, anchor: 124 },
      { active: 121, anchor: 124 },
      { active: 126, anchor: 124 },
      { active: 120, anchor: 124 },
      { active: 130, anchor: 124 },
      { active: 131, anchor: 124 },
      { active: 119, anchor: 124 },
      { active: 124, anchor: 124, trigger: 0 },
      { active: 127, anchor: 124, trigger: 0 },
      { active: 125, anchor: 121, trigger: 4 },
      { active: 125, anchor: 121, trigger: 3 },
    ];
    for (const v of vectors) {
      const triggerBins = v.trigger ?? base.triggerBins;
      const ts = redistributionDue({
        activeBinId: v.active,
        anchorBinId: v.anchor,
        lowerBinId: base.lowerBinId,
        upperBinId: base.upperBinId,
        triggerBins,
      });
      const driftBins = Math.abs(v.active - v.anchor);
      const inRange = v.active >= base.lowerBinId && v.active <= base.upperBinId;
      const lean = runLeanBool(
        `K.reshapeDue(${driftBins}n, ${triggerBins}n, ${hawkBool(inRange)})`,
      );
      expect(lean).toBe(ts);
    }
    // Null anchor is a host-side guard (redistributionAnchorBinId null) that
    // the Nat kernel deliberately does not model; redistribution must stay
    // quiet without an anchor.
    expect(
      redistributionDue({
        activeBinId: 127,
        anchorBinId: null,
        lowerBinId: base.lowerBinId,
        upperBinId: base.upperBinId,
        triggerBins: base.triggerBins,
      }),
    ).toBe(false);
  });
});

// ── Raydium paper-only CLMM lane parity ──────────────────────────────────────
// Real TS sources of truth: evaluateRaydiumPaperExit
// (engine/raydium-paper-service.ts) and paperCloseCostsUsd
// (engine/fee-capture.ts). The lane gate has no exported predicate —
// program.ts refreshRaydiumPaperLane returns early unless
// `config.raydiumPaperEnabled === true` and `config.paperTrading === true`
// (10185-10189), mirrored below; the real gate is e2e-covered in
// bench/raydium-paper-e2e.test.ts. Host projections (Kernels.lean header):
// money in cents, fee APR in hundredths of a percent, age in hundredths of
// an hour, exit fractions in bps; finitePositive guards project to bools and
// a null / non-finite / negative fee APR or age projects to known=false
// (rejection preserved for the non-negative floors used here).
describeIf("lean parity raydium paper lane", () => {
  const rayBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const RAY_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
  const RAY_NOW = 2_000_000;
  const rayFloors: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
  };
  const rayExitConfig: Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 43_200_000,
  };

  function rayFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function rayFiniteNonNegativeCents(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
  }

  function rayParsed<T>(raw: T): RaydiumPoolObservation {
    const parsed = parseRaydiumPool(raw, RAY_OBSERVED_AT);
    if (parsed === null) throw new Error("raydium parity fixture must parse");
    return parsed;
  }

  function rayObs(overrides: Partial<RaydiumPoolObservation> = {}): RaydiumPoolObservation {
    const base = rayParsed(RBLX_SOL_CLMM_POOL);
    // Mirror the enriched provider output (raydium-paper-service.test.ts):
    // CLMM openTime is 0 so DexScreener supplies the age in production.
    return { ...base, poolAgeHours: base.poolAgeHours ?? 96, ...overrides };
  }

  function rayPosition(
    overrides: Partial<RaydiumPaperPositionRecord> = {},
  ): RaydiumPaperPositionRecord {
    return {
      positionId: "raydium-paper-parity",
      poolAddress: RBLX_SOL_CLMM_POOL.id,
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tokenAMint: RBLX_SOL_CLMM_POOL.mintA.address,
      tokenASymbol: "RBLX",
      tokenADecimals: 6,
      tokenBMint: RBLX_SOL_CLMM_POOL.mintB.address,
      tokenBSymbol: "WSOL",
      tokenBDecimals: 9,
      entryPriceNative: 100,
      entryQuotePriceUsd: null,
      lowerPrice: 85,
      upperPrice: 115,
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      entryFeeAprPct: 800,
      entryTvlUsd: 20_831.87,
      entryFeeRate: 0.0015,
      entryPoolAgeHours: 96,
      openedAt: 1_000_000,
      lastAccruedAt: 1_000_000,
      closedAt: null,
      closeReason: null,
      realizedPnlUsd: null,
      ...overrides,
    };
  }

  function rayUsable(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function rayCents(value: number): number {
    return Number.isFinite(value) ? Math.round(Math.max(0, value) * 100) : 0;
  }

  function rayFiniteNonNegativeUsd(value: number): number {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function rayReasonCode(reason: string | null): number {
    return reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
  }

  function rayConfigFor(
    maxHoldMs: number | undefined,
  ): Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> {
    return maxHoldMs === undefined ? rayExitConfig : { ...rayExitConfig, maxHoldMs };
  }

  function rayCandidateLean(
    observation: RaydiumPoolObservation,
    config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
  ): boolean {
    const feeApr = observation.feeAprPct;
    const feeAprKnown = rayUsable(feeApr);
    const age = observation.poolAgeHours;
    const ageKnown = rayUsable(age);
    const args = [
      rayBool(observation.venue === "raydium-clmm"),
      rayBool(rayFinitePositive(observation.priceNative)),
      rayBool(rayFinitePositive(observation.tickSpacing)),
      rayBool(rayFinitePositive(observation.feeRate)),
      rayBool(observation.volume24hUsd > 0),
      rayBool(feeAprKnown),
      rayBool(ageKnown),
      `${rayCents(observation.tvlUsd)}n`,
      `${feeAprKnown && feeApr !== null ? Math.round(feeApr * 100) : 0}n`,
      `${ageKnown && age !== null ? Math.round(age * 100) : 0}n`,
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.raydium_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading (program.ts refreshRaydiumPaperLane)", () => {
    const tsRuns = (enabled: boolean, paper: boolean): boolean =>
      enabled === true && paper === true;
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.raydium_paper_runs(${rayBool(enabled)}, ${rayBool(paper)})`)).toBe(
        tsRuns(enabled, paper),
      );
    }
  });

  it("live gate runs iff enabled AND NOT paper AND wallet AND port (venue-execution.ts)", () => {
    for (const enabled of [true, false]) {
      for (const paper of [true, false]) {
        for (const wallet of [true, false]) {
          for (const port of [true, false]) {
            const ts = evaluateVenueLiveGate("raydium-clmm", {
              enabled,
              paperTrading: paper,
              hasWallet: wallet,
              executionPortAvailable: port,
            }).allowed;
            expect(
              runLeanBool(
                `K.raydium_live_runs(${rayBool(enabled)}, ${rayBool(paper)}, ${rayBool(wallet)}, ${rayBool(port)})`,
              ),
            ).toBe(ts);
          }
        }
      }
    }
  });

  it("close sequencing projects the real adapter order (decrease landed before NFT close)", async () => {
    const prices = new Map<string, number>([
      [FAKE_MINT_A, 100],
      [FAKE_MINT_B, 1],
    ]);
    const makeDeps = (fake: ReturnType<typeof createFakeRaydiumClmmPort>) => ({
      port: fake.port,
      gate: {
        enabled: true,
        paperTrading: false,
        hasWallet: true,
        executionPortAvailable: true,
      },
      ownerAddress: FAKE_OWNER,
      priceUsd: async (mint: string) => prices.get(mint) ?? null,
      solPriceUsd: async () => 100,
      stablecoinMints: new Set([FAKE_MINT_B]),
    });
    const reference = {
      kind: "position-nft",
      venue: "raydium-clmm",
      poolAddress: FAKE_POOL_ID,
      positionPubKey: "FakePersonalPos11111111111111111111111111111",
      nftMint: "FakeNftMint11111111111111111111111111111111111",
      nftTokenAccount: "FakeNftTokenAcct1111111111111111111111111111",
    } as const;

    // Happy close: decrease lands, then NFT close — sequenced kernel holds.
    const happyFake = createFakeRaydiumClmmPort();
    happyFake.positions.push(seedRawPosition());
    const happy = await createRaydiumClmmLiveAdapter(makeDeps(happyFake)).closePosition({
      reference,
      depositedUsd: 150,
      priorFeesUsd: 0,
      entryOverheadUsd: 12,
    });
    expect(happy.txSignatures).toHaveLength(2);
    expect(runLeanBool(`K.raydium_close_after_decrease(${rayBool(true)}, ${rayBool(true)})`)).toBe(
      true,
    );

    // Close without a landed decrease is the rejected projection.
    expect(runLeanBool(`K.raydium_close_after_decrease(${rayBool(false)}, ${rayBool(true)})`)).toBe(
      false,
    );
    expect(
      runLeanBool(`K.raydium_close_after_decrease(${rayBool(false)}, ${rayBool(false)})`),
    ).toBe(true);
  });

  it("candidate admission matches the frozen clmm-paper fixture incl. every floor", () => {
    const vectors: ReadonlyArray<{
      readonly observation: RaydiumPoolObservation;
      readonly expected: boolean;
    }> = [
      { observation: rayObs(), expected: true },
      { observation: rayObs({ venue: "raydium-amm-v4" }), expected: false },
      { observation: rayObs({ venue: "raydium-cpmm" }), expected: false },
      { observation: rayObs({ tvlUsd: 10_000 }), expected: false },
      { observation: rayObs({ tvlUsd: 19_999.99 }), expected: false },
      { observation: rayObs({ tvlUsd: 20_000 }), expected: true },
      { observation: rayObs({ feeAprPct: 10 }), expected: false },
      { observation: rayObs({ feeAprPct: 49.99 }), expected: false },
      { observation: rayObs({ feeAprPct: 50 }), expected: true },
      { observation: rayObs({ feeAprPct: null }), expected: false },
      { observation: rayObs({ poolAgeHours: 1 }), expected: false },
      { observation: rayObs({ poolAgeHours: 23.99 }), expected: false },
      { observation: rayObs({ poolAgeHours: 24 }), expected: true },
      { observation: rayObs({ poolAgeHours: null }), expected: false },
      { observation: rayObs({ volume24hUsd: 0 }), expected: false },
      { observation: rayObs({ priceNative: null }), expected: false },
      { observation: rayObs({ priceNative: 0 }), expected: false },
      { observation: rayObs({ tickSpacing: null }), expected: false },
      { observation: rayObs({ tickSpacing: 0 }), expected: false },
      { observation: rayObs({ feeRate: null }), expected: false },
      { observation: rayObs({ feeRate: 0 }), expected: false },
      { observation: rayParsed(SOL_USDC_AMM_V4_POOL), expected: false },
      { observation: rayParsed(ANTHROPIC_SKYNET_CPMM_POOL), expected: false },
    ];
    for (const v of vectors) {
      expect(rayCandidateLean(v.observation, rayFloors), JSON.stringify(v.observation.venue)).toBe(
        v.expected,
      );
    }
  });

  it("exit precedence + thresholds + realized identity match evaluateRaydiumPaperExit", () => {
    const vectors: ReadonlyArray<{
      readonly position: RaydiumPaperPositionRecord;
      readonly maxHoldMs?: number;
      readonly expectedReason: string | null;
    }> = [
      // Idle hold: equity at deposit, young position.
      { position: rayPosition(), expectedReason: null },
      // Stop-loss, and its exact inclusive boundary (85 = 100 × (1 − 0.15)).
      { position: rayPosition({ currentValueUsd: 80 }), expectedReason: "stop-loss" },
      { position: rayPosition({ currentValueUsd: 85 }), expectedReason: "stop-loss" },
      // Fees count toward equity: 80 + 10 = 90 clears the 85 stop line.
      {
        position: rayPosition({ currentValueUsd: 80, cumulativeFeesUsd: 10 }),
        expectedReason: null,
      },
      // Negative marks clamp to 0 in TS (finiteNonNegative) — still a stop-loss.
      { position: rayPosition({ currentValueUsd: -50 }), expectedReason: "stop-loss" },
      // Take-profit on value + fees (112 + 2 = 114 ≥ 110) and its exact
      // inclusive boundary (110 = 100 × (1 + 0.10)).
      {
        position: rayPosition({ currentValueUsd: 112, cumulativeFeesUsd: 2 }),
        expectedReason: "take-profit",
      },
      { position: rayPosition({ currentValueUsd: 110 }), expectedReason: "take-profit" },
      // Precedence: stop-loss and take-profit both win over an elapsed timebox.
      {
        position: rayPosition({ currentValueUsd: 80 }),
        maxHoldMs: 500_000,
        expectedReason: "stop-loss",
      },
      {
        position: rayPosition({ currentValueUsd: 112 }),
        maxHoldMs: 500_000,
        expectedReason: "take-profit",
      },
      // Timebox alone: flat round trip (a realized loss once close costs
      // debit) and flat-plus-fees (fees cover the close costs).
      { position: rayPosition(), maxHoldMs: 500_000, expectedReason: "timebox" },
      {
        position: rayPosition({ cumulativeFeesUsd: 5 }),
        maxHoldMs: 500_000,
        expectedReason: "timebox",
      },
      // Closed and zero-deposit positions never exit.
      {
        position: rayPosition({ closedAt: RAY_NOW, currentValueUsd: 10 }),
        expectedReason: null,
      },
      { position: rayPosition({ depositedUsd: 0, currentValueUsd: 0 }), expectedReason: null },
    ];
    for (const v of vectors) {
      const config = rayConfigFor(v.maxHoldMs);
      const ts = evaluateRaydiumPaperExit(v.position, RAY_NOW, config);
      expect(ts?.reason ?? null).toBe(v.expectedReason);

      const valueC = rayFiniteNonNegativeCents(v.position.currentValueUsd);
      const feesC = rayFiniteNonNegativeCents(v.position.cumulativeFeesUsd);
      const depositC = rayFiniteNonNegativeCents(v.position.depositedUsd);
      const equityC = valueC + feesC;
      const ageMs = Math.max(RAY_NOW - v.position.openedAt, 0);
      const exitArgs = [
        rayBool(v.position.closedAt !== null),
        `${equityC}n`,
        `${depositC}n`,
        `${Math.round(config.stopLossPct * 10_000)}n`,
        `${Math.round(config.takeProfitPct * 10_000)}n`,
        `${ageMs}n`,
        `${config.maxHoldMs}n`,
      ].join(", ");
      expect(Number(runLeanNat(`K.raydium_exit_c(${exitArgs})`))).toBe(
        rayReasonCode(ts?.reason ?? null),
      );

      // Precedence decomposition: float hit projections mirror the TS
      // comparisons. Skipped for never-eligible deposits, which the
      // precedence kernel does not model (raydium_exit_c above covers them).
      if (rayFinitePositive(v.position.depositedUsd)) {
        const equityUsd =
          rayFiniteNonNegativeUsd(v.position.currentValueUsd) +
          rayFiniteNonNegativeUsd(v.position.cumulativeFeesUsd);
        const toleranceUsd =
          Number.EPSILON * 8 * Math.max(1, Math.abs(v.position.depositedUsd), Math.abs(equityUsd));
        const slHit =
          equityUsd <= v.position.depositedUsd * (1 - config.stopLossPct) + toleranceUsd;
        const tpHit =
          equityUsd >= v.position.depositedUsd * (1 + config.takeProfitPct) - toleranceUsd;
        const timeHit = ageMs >= config.maxHoldMs;
        expect(
          Number(
            runLeanNat(
              `K.raydium_exit_reason(${rayBool(v.position.closedAt !== null)}, ${rayBool(slHit)}, ${rayBool(tpHit)}, ${rayBool(timeHit)})`,
            ),
          ),
        ).toBe(rayReasonCode(ts?.reason ?? null));
      }

      // Realized identity in cents: value + fees − deposited − close costs,
      // with close costs taken from the real exit decision (which debits
      // paperCloseCostsUsd under the lane's CLOSE_COST_MODEL).
      if (ts !== null) {
        const closeC = Math.round(ts.closeCostsUsd * 100);
        const realizedArgs = `${valueC}n, ${feesC}n, ${closeC}n, ${depositC}n`;
        const expectedGainC = BigInt(Math.max(0, Math.round(ts.realizedPnlUsd * 100)));
        const expectedLossC = BigInt(Math.max(0, -Math.round(ts.realizedPnlUsd * 100)));
        expect(runLeanNat(`K.raydium_realized_gain_c(${realizedArgs})`)).toBe(expectedGainC);
        expect(runLeanNat(`K.raydium_realized_loss_c(${realizedArgs})`)).toBe(expectedLossC);
      }
    }
  });

  // Precision-aware inclusive comparison in TS matches the exact
  // cross-multiplied kernel at the take-profit boundary (and the stop-loss
  // boundary above).
  it("matches the exact inclusive take-profit boundary", () => {
    expect(
      evaluateRaydiumPaperExit(rayPosition({ currentValueUsd: 110 }), RAY_NOW, rayExitConfig)
        ?.reason,
    ).toBe("take-profit");
    expect(
      runLeanNat("K.raydium_exit_c(False{}, 11000n, 10000n, 1500n, 1000n, 1000000n, 43200000n)"),
    ).toBe(2n);
  });

  it("close-cost composition matches paperCloseCostsUsd on exact-cent vectors", () => {
    // Rate constants replicate the lane's private CLOSE_COST_MODEL
    // (raydium-paper-service.ts) as in bench/raydium-paper-service.test.ts.
    // Vectors sit on exact divisions so the kernel's per-term floor equals
    // the TS float sum rounded to cents (documented quantization band).
    const vectors = [
      {
        sizeUsd: 100,
        feesUsd: 0,
        ageDays: 0,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 100,
        feesUsd: 4,
        ageDays: 2,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 100,
        feesUsd: 5,
        ageDays: 1,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      {
        sizeUsd: 0,
        feesUsd: 5,
        ageDays: 1,
        swap: 0.005,
        harvest: 0.01,
        conversion: 0.05,
        tx: 0.001,
      },
      { sizeUsd: 100, feesUsd: 0, ageDays: 0, swap: 0, harvest: 0, conversion: 0, tx: 0.01 },
    ] as const;
    for (const v of vectors) {
      const ts = paperCloseCostsUsd({
        positionSizeUsd: v.sizeUsd,
        ageDays: v.ageDays,
        cumulativeGrossFeesUsd: v.feesUsd,
        swapCostPct: v.swap,
        harvestCostUsd: v.harvest,
        conversionCostPct: v.conversion,
        txCostUsd: v.tx,
      });
      const args = [
        toNat(v.sizeUsd),
        toNat(v.feesUsd),
        `${Math.round(v.ageDays * 100)}n`,
        `${Math.round(v.harvest * 100)}n`,
        `${Math.round(v.swap * 10_000)}n`,
        `${Math.round(v.conversion * 10_000)}n`,
        `${Math.round(v.tx * 100_000)}n`,
      ].join(", ");
      expect(runLeanNat(`K.raydium_close_costs_c(${args})`)).toBe(BigInt(Math.round(ts * 100)));
    }
  });
});

// ── Orca paper-only Whirlpool lane parity ────────────────────────────────────
// Real TS sources of truth: evaluateOrcaPaperExit
// (engine/orca-paper-service.ts) against the orca_* kernels (gate, admission
// incl. known-decimals/active-liquidity/safety projections, exit precedence,
// close costs, realized gain/loss). The bookkeeping kernels deliberately
// mirror the Raydium lane; gate e2e coverage lives in
// bench/orca-paper-e2e.test.ts. Projections match the Raydium section.
describeIf("lean parity orca paper lane", () => {
  function hasPositiveActiveLiquidity(activeLiquidity: string | null): boolean {
    if (activeLiquidity === null || !/^\d+$/.test(activeLiquidity)) return false;
    try {
      return BigInt(activeLiquidity) > 0n;
    } catch {
      return false;
    }
  }

  const orBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const ORCA_NOW = 2_000_000;
  const orcaFloors: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
  };
  const orcaExitConfig: Pick<OrcaPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 43_200_000,
  };

  function orObs(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
    return {
      protocol: "orca",
      venue: "orca-whirlpool",
      poolAddress: "OrcaParityPool111111111111111111111111111111",
      pairName: "SOL/USDC",
      tokenX: { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9 },
      tokenY: {
        mint: USDC_MINT,
        symbol: "USDC",
        decimals: 6,
      },
      tvlUsd: 500_000,
      volume24hUsd: 100_000,
      fees24hUsd: 500,
      feeAprPct: 800,
      feeRatePpm: 400,
      tickSpacing: 4,
      currentTick: 0,
      sqrtPriceX64: "18446744073709551616",
      activeLiquidity: "253850031014081",
      adaptiveFee: false,
      hasWarning: false,
      warnings: [],
      priceNative: 100,
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 100,
      poolCreatedAtMs: null,
      poolAgeHours: 96,
      observedAt: ORCA_NOW,
      statsSource: "orca-api-v2",
      ...overrides,
    };
  }

  function orPosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
    return {
      positionId: "orca-paper-parity",
      poolAddress: "OrcaParityPool111111111111111111111111111111",
      venue: "orca-whirlpool",
      pairName: "SOL/USDC",
      tokenXMint: "So11111111111111111111111111111111111111112",
      tokenXSymbol: "SOL",
      tokenXDecimals: 9,
      tokenYMint: USDC_MINT,
      tokenYSymbol: "USDC",
      tokenYDecimals: 6,
      entryPriceNative: 100,
      entryQuotePriceUsd: null,
      entryTick: 0,
      lowerTick: null,
      upperTick: null,
      tickSpacing: 4,
      lowerPrice: 85,
      upperPrice: 115,
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      entryFeeAprPct: 800,
      entryTvlUsd: 500_000,
      entryFeeRatePpm: 400,
      entryPoolAgeHours: 96,
      openedAt: 1_000_000,
      lastAccruedAt: 1_000_000,
      closedAt: null,
      closeReason: null,
      realizedPnlUsd: null,
      ...overrides,
    };
  }

  function orFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function orUsable(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function orIsSafe(observation: OrcaPoolObservation): boolean {
    return (
      observation.hasWarning !== true && !observation.warnings.some((w) => w.includes("blocked"))
    );
  }

  function orTvlCents(observation: OrcaPoolObservation): number {
    return observation.tvlUsd !== null && Number.isFinite(observation.tvlUsd)
      ? Math.round(Math.max(0, observation.tvlUsd) * 100)
      : 0;
  }

  function orFeeRateUsable(observation: OrcaPoolObservation): boolean {
    return (
      observation.feeRatePpm !== null &&
      Number.isFinite(observation.feeRatePpm) &&
      observation.feeRatePpm >= 0
    );
  }

  function orCandidateLean(
    observation: OrcaPoolObservation,
    config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
  ): boolean {
    const feeApr = observation.feeAprPct;
    const feeAprKnown = orUsable(feeApr);
    const age = observation.poolAgeHours;
    const ageKnown = orUsable(age);
    const args = [
      orBool(observation.venue === "orca-whirlpool"),
      orBool(orFinitePositive(observation.priceNative)),
      orBool(orFinitePositive(observation.tickSpacing)),
      orBool(observation.currentTick !== null && Number.isSafeInteger(observation.currentTick)),
      orBool(orFeeRateUsable(observation)),
      orBool(observation.tokenX.decimals !== null && observation.tokenY.decimals !== null),
      orBool(hasPositiveActiveLiquidity(observation.activeLiquidity)),
      orBool(orIsSafe(observation)),
      orBool(observation.volume24hUsd !== null && observation.volume24hUsd > 0),
      orBool(feeAprKnown),
      orBool(ageKnown),
      `${orTvlCents(observation)}n`,
      `${feeAprKnown && feeApr !== null ? Math.round(feeApr * 100) : 0}n`,
      `${ageKnown && age !== null ? Math.round(age * 100) : 0}n`,
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.orca_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading", () => {
    const tsRuns = (enabled: boolean, paper: boolean): boolean =>
      enabled === true && paper === true;
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.orca_paper_runs(${orBool(enabled)}, ${orBool(paper)})`)).toBe(
        tsRuns(enabled, paper),
      );
    }
  });

  it("candidate admission matches the frozen clmm-paper fixture incl. Whirlpool guards", () => {
    const vectors: ReadonlyArray<{
      readonly observation: OrcaPoolObservation;
      readonly expected: boolean;
    }> = [
      { observation: orObs(), expected: true },
      { observation: orObs({ currentTick: 1.5 }), expected: false },
      { observation: orObs({ tvlUsd: 19_999.99 }), expected: false },
      { observation: orObs({ tvlUsd: 20_000 }), expected: true },
      { observation: orObs({ feeAprPct: 49.99 }), expected: false },
      { observation: orObs({ feeAprPct: null }), expected: false },
      { observation: orObs({ poolAgeHours: 23.99 }), expected: false },
      { observation: orObs({ poolAgeHours: null }), expected: false },
      { observation: orObs({ volume24hUsd: 0 }), expected: false },
      { observation: orObs({ priceNative: null }), expected: false },
      { observation: orObs({ tickSpacing: null }), expected: false },
      { observation: orObs({ currentTick: null }), expected: false },
      { observation: orObs({ feeRatePpm: null }), expected: false },
      {
        observation: orObs({ tokenX: { mint: "X", symbol: "SOL", decimals: null } }),
        expected: false,
      },
      { observation: orObs({ activeLiquidity: "0" }), expected: false },
      { observation: orObs({ hasWarning: true }), expected: false },
      {
        observation: orObs({ warnings: ["orca-api-v2 reports blocked=true"] }),
        expected: false,
      },
    ];
    for (const v of vectors) {
      expect(orCandidateLean(v.observation, orcaFloors)).toBe(v.expected);
    }
  });

  it("exit precedence + realized identity match evaluateOrcaPaperExit", () => {
    const reasonCode = (reason: string | null): number =>
      reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
    const cents = (value: number): number =>
      Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
    const vectors: ReadonlyArray<{
      readonly position: OrcaPaperPositionRecord;
      readonly maxHoldMs?: number;
      readonly expectedReason: string | null;
    }> = [
      { position: orPosition(), expectedReason: null },
      { position: orPosition({ currentValueUsd: 80 }), expectedReason: "stop-loss" },
      { position: orPosition({ currentValueUsd: 85 }), expectedReason: "stop-loss" },
      {
        position: orPosition({ currentValueUsd: 80, cumulativeFeesUsd: 10 }),
        expectedReason: null,
      },
      {
        position: orPosition({ currentValueUsd: 110 }),
        expectedReason: "take-profit",
      },
      {
        position: orPosition({ currentValueUsd: 80 }),
        maxHoldMs: 500_000,
        expectedReason: "stop-loss",
      },
      { position: orPosition(), maxHoldMs: 500_000, expectedReason: "timebox" },
      {
        position: orPosition({ closedAt: ORCA_NOW, currentValueUsd: 10 }),
        expectedReason: null,
      },
      { position: orPosition({ depositedUsd: 0, currentValueUsd: 0 }), expectedReason: null },
    ];
    for (const v of vectors) {
      const config =
        v.maxHoldMs === undefined ? orcaExitConfig : { ...orcaExitConfig, maxHoldMs: v.maxHoldMs };
      const ts = evaluateOrcaPaperExit(v.position, ORCA_NOW, config);
      expect(ts?.reason ?? null).toBe(v.expectedReason);
      const valueC = cents(v.position.currentValueUsd);
      const feesC = cents(v.position.cumulativeFeesUsd);
      const depositC = cents(v.position.depositedUsd);
      const ageMs = Math.max(ORCA_NOW - v.position.openedAt, 0);
      const exitArgs = [
        orBool(v.position.closedAt !== null),
        `${valueC + feesC}n`,
        `${depositC}n`,
        `${Math.round(config.stopLossPct * 10_000)}n`,
        `${Math.round(config.takeProfitPct * 10_000)}n`,
        `${ageMs}n`,
        `${config.maxHoldMs}n`,
      ].join(", ");
      expect(Number(runLeanNat(`K.orca_exit_c(${exitArgs})`))).toBe(reasonCode(ts?.reason ?? null));
      if (ts !== null) {
        const closeC = Math.round(ts.closeCostsUsd * 100);
        const realizedArgs = `${valueC}n, ${feesC}n, ${closeC}n, ${depositC}n`;
        expect(runLeanNat(`K.orca_realized_gain_c(${realizedArgs})`)).toBe(
          BigInt(Math.max(0, Math.round(ts.realizedPnlUsd * 100))),
        );
        expect(runLeanNat(`K.orca_realized_loss_c(${realizedArgs})`)).toBe(
          BigInt(Math.max(0, -Math.round(ts.realizedPnlUsd * 100))),
        );
      }
    }
    // Exact-cent close-cost vector (same CLOSE_COST_MODEL as the lane).
    const tsCosts = paperCloseCostsUsd({
      positionSizeUsd: 100,
      ageDays: 2,
      cumulativeGrossFeesUsd: 4,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
    });
    expect(runLeanNat("K.orca_close_costs_c(10000n, 400n, 200n, 1n, 50n, 500n, 100n)")).toBe(
      BigInt(Math.round(tsCosts * 100)),
    );
  });
});
function solBidBoolLit(value: boolean): string {
  return value ? "True{}" : "False{}";
}

describeIf("lean parity sol-bid research lane", () => {
  const gateVectors = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const;
  const widthVectors = [
    [0, 70],
    [1, 70],
    [63, 70],
    [70, 70],
    [71, 70],
    [3, 2],
  ] as const;
  const fillVectors = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, true],
  ] as const;
  const closeCostVectors = [
    {
      sizeUsd: 100,
      xLegUsd: 50,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
    {
      sizeUsd: 100,
      xLegUsd: 0,
      feesUsd: 0,
      ageDays: 0,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
    {
      sizeUsd: 100,
      xLegUsd: 0,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.3,
      conversionCostPct: 0.05,
      txCostUsd: 0,
    },
    {
      sizeUsd: 0,
      xLegUsd: 50,
      feesUsd: 4,
      ageDays: 2,
      harvestCostUsd: 0.01,
      exitSwapCostPct: 0.03,
      conversionCostPct: 0.05,
      txCostUsd: 0.005,
    },
  ] as const;

  it("paper-only gate matches TS", () => {
    for (const [enabled, paper] of gateVectors) {
      const args = `${solBidBoolLit(enabled)}, ${solBidBoolLit(paper)}`;
      expect(runLeanBool(`K.sol_bid_research_active(${args})`)).toBe(
        solBidResearchActive(enabled, paper),
      );
    }
  });

  it("width feasibility matches TS", () => {
    for (const [required, maxWidth] of widthVectors) {
      expect(runLeanBool(`K.sol_bid_width_ok(${required}n, ${maxWidth}n)`)).toBe(
        frozenSolBidWidthFeasible(required, maxWidth),
      );
    }
  });

  // Issue #618: when the research lane is active, a band that TS resolves as
  // infeasible (too wide for the cap, or invalid inputs) blocks admission
  // outright — no normal-range fallback. Outside the lane the band is never
  // consulted.
  it("entry admission blocks an infeasible research band (no fallback)", () => {
    const bandCases = [
      { binStep: 200, depthPct: 0.71, maxWidthBins: 201 }, // feasible
      { binStep: 100, depthPct: 0.71, maxWidthBins: 201 }, // feasible (paper cap)
      { binStep: 100, depthPct: 0.71, maxWidthBins: 11 }, // width-exceeded
      { binStep: 10, depthPct: 0.71, maxWidthBins: 201 }, // width-exceeded
      { binStep: 0, depthPct: 0.71, maxWidthBins: 201 }, // invalid-input
      { binStep: 100, depthPct: 0, maxWidthBins: 201 }, // invalid-input (zero depth)
      { binStep: 100, depthPct: 1, maxWidthBins: 201 }, // invalid-input
    ] as const;
    for (const [enabled, paper] of gateVectors) {
      const researchActive = solBidResearchActive(enabled, paper);
      for (const bandInput of bandCases) {
        const bandOk = resolveSolBidBand(bandInput).feasible;
        const args = `${solBidBoolLit(researchActive)}, ${solBidBoolLit(bandOk)}`;
        expect(runLeanBool(`K.sol_bid_entry_admitted(${args})`)).toBe(!researchActive || bandOk);
      }
    }
    // The discriminating vectors: active lane + infeasible band must block.
    expect(
      runLeanBool(`K.sol_bid_entry_admitted(${solBidBoolLit(true)}, ${solBidBoolLit(false)})`),
    ).toBe(false);
    expect(
      runLeanBool(`K.sol_bid_entry_admitted(${solBidBoolLit(true)}, ${solBidBoolLit(true)})`),
    ).toBe(true);
  });

  it("fill evidence matches TS", () => {
    for (const [inBand, fees, observed] of fillVectors) {
      const args = [solBidBoolLit(inBand), solBidBoolLit(fees), solBidBoolLit(observed)].join(", ");
      expect(runLeanBool(`K.sol_bid_fill_evidence(${args})`)).toBe(
        solBidObservationIsFilled({
          activeBinId: inBand ? 4_000 : 5_100,
          upperBinId: 4_999,
          cumulativeFeesClaimedUsd: fees ? 0.01 : 0,
          inRangeObservedSinceAnchor: observed,
        }),
      );
    }
  });

  it("single-exit-leg close-cost kernel matches solBidPaperCloseCostsUsd on exact-cent vectors", () => {
    for (const v of closeCostVectors) {
      const ts = solBidPaperCloseCostsUsd({
        positionSizeUsd: v.sizeUsd,
        ageDays: v.ageDays,
        cumulativeGrossFeesUsd: v.feesUsd,
        exitSwapCostPct: v.exitSwapCostPct,
        xLegValueUsd: v.xLegUsd,
        harvestCostUsd: v.harvestCostUsd,
        conversionCostPct: v.conversionCostPct,
        txCostUsd: v.txCostUsd,
      });
      const args = [
        toNat(v.sizeUsd),
        toNat(v.xLegUsd),
        toNat(v.feesUsd),
        `${Math.round(v.ageDays * 100)}n`,
        `${Math.round(v.harvestCostUsd * 100)}n`,
        `${Math.round(v.exitSwapCostPct * 10_000)}n`,
        `${Math.round(v.conversionCostPct * 10_000)}n`,
        `${Math.round(v.txCostUsd * 100_000)}n`,
      ].join(", ");
      expect(runLeanNat(`K.sol_bid_close_cost_c(${args})`)).toBe(BigInt(Math.round(ts * 100)));
    }
  });
});

describeIf("lean parity support-anchored asymmetric range lane", () => {
  const srBool = (value: boolean): string => (value ? "True{}" : "False{}");

  const gateVectors = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const;

  const widthVectors = [
    [2, 2, 5],
    [2, 2, 4],
    [1, 2, 5],
    [2, 1, 5],
    [20, 20, 41],
    [20, 20, 40],
    [67, 2, 70],
    [68, 2, 70],
  ] as const;

  const targetConfig = {
    defaultLowerPct: 0.5,
    extendedLowerPct: 0.7,
    athExtremeProximity: 0.95,
  };

  const widenVectors = [
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: null },
    { enabled: true, signalKnown: true, taPeak: true, supportLevel: null },
    { enabled: true, signalKnown: false, taPeak: true, supportLevel: null },
    { enabled: false, signalKnown: true, taPeak: true, supportLevel: null },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 65 },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 40 },
    { enabled: true, signalKnown: true, taPeak: false, supportLevel: 20 },
    { enabled: true, signalKnown: false, taPeak: false, supportLevel: 40 },
    { enabled: false, signalKnown: true, taPeak: false, supportLevel: 20 },
  ] as const;

  it("paper-only gate matches TS supportRangeActive", () => {
    for (const [enabled, paper] of gateVectors) {
      const args = `${srBool(enabled)}, ${srBool(paper)}`;
      expect(runLeanBool(`K.support_range_active(${args})`)).toBe(
        supportRangeActive(enabled, paper),
      );
    }
  });

  it("inclusive width invariant matches TS supportRangeWidthOk", () => {
    for (const [lower, upper, maxWidth] of widthVectors) {
      expect(runLeanBool(`K.support_range_width_ok(${lower}n, ${upper}n, ${maxWidth}n)`)).toBe(
        supportRangeWidthOk(lower, upper, maxWidth),
      );
    }
  });

  it("extended-band widening matches TS target resolution (fail-closed on unknown TA)", () => {
    for (const v of widenVectors) {
      const taSignal: TaSignal | null = v.signalKnown
        ? {
            percentB: v.taPeak ? 1.05 : 0.5,
            supertrendDirection: v.taPeak ? "down" : "up",
            supportPrice: null,
            brokenSupport: false,
            atSupport: false,
            athProximity: null,
            extendedTop: v.taPeak,
          }
        : null;
      const support =
        v.supportLevel === null ? null : { level: v.supportLevel, source: "daily-fib" };
      const decision = resolveSupportRangeTarget({
        currentPrice: 100,
        support,
        taSignal,
        config: targetConfig,
      });
      const supportFarBelow = v.supportLevel !== null && v.supportLevel < 50;
      const expected = v.enabled && (decision?.widened ?? false);
      const args = [
        srBool(v.enabled),
        srBool(v.signalKnown),
        srBool(v.taPeak),
        srBool(supportFarBelow),
      ].join(", ");
      expect(runLeanBool(`K.support_range_widen(${args})`)).toBe(expected);
    }
  });

  it("support-range invalidation/timebox lifecycle gate matches TS", () => {
    const plan = resolveSupportRangePlan({
      activeBinId: 5_000,
      binStep: 200,
      currentPrice: 100,
      support: selectNearestCredibleSupport({
        currentPrice: 100,
        dailySignal: {
          percentB: 0.5,
          supertrendDirection: "up",
          supportPrice: 70,
          brokenSupport: false,
          atSupport: false,
          athProximity: null,
          extendedTop: false,
        },
      }),
      taSignal: null,
      config: { ...targetConfig, upperPct: 0.05, maxWidthBins: 70 },
    });
    expect(plan).not.toBeNull();
    const meta = buildSupportRangeEntryMeta(plan!, 100, 1_000);
    const scenarios = [
      { label: "healthy", currentPrice: 80, maxHoldMs: 0, nowMs: 2_000 },
      { label: "invalidated", currentPrice: 60, maxHoldMs: 0, nowMs: 2_000 },
      { label: "timeboxed", currentPrice: 80, maxHoldMs: 500, nowMs: 2_000 },
      { label: "both", currentPrice: 60, maxHoldMs: 500, nowMs: 2_000 },
    ] as const;
    for (const enabled of [true, false]) {
      for (const metaKnown of [true, false]) {
        for (const s of scenarios) {
          const invalidated = metaKnown && s.currentPrice < meta.supportLevel! * (1 - 0.08);
          const timeboxed = metaKnown && s.maxHoldMs > 0 && s.nowMs - 1_000 >= s.maxHoldMs;
          const verdict = evaluateSupportRangeLifecycleExit({
            enabled,
            meta: metaKnown ? meta : null,
            positionTimestampMs: 1_000,
            currentPrice: s.currentPrice,
            nowMs: s.nowMs,
            invalidationStopPct: 0.08,
            maxHoldMs: s.maxHoldMs,
          });
          const args = [
            srBool(enabled),
            srBool(metaKnown),
            srBool(invalidated),
            srBool(timeboxed),
          ].join(", ");
          expect(runLeanBool(`K.support_range_exit(${args})`)).toBe(verdict.exit);
        }
      }
    }
  });
});

// ── P0 formal-verification wiring + placement kernels ───────────────────────
describeIf("lean parity formal P0 wiring + placement kernels", () => {
  const lb = (b: boolean): string => (b ? "True{}" : "False{}");

  const mkMetrics = (
    provenance: PoolMetrics["provenance"],
    feeIlRatio: number,
    overrides: Partial<PoolMetrics> = {},
  ): PoolMetrics => ({
    pool: {
      address: "ParityPool",
      tokenX: "X",
      tokenY: "Y",
      tokenXSymbol: "X",
      tokenYSymbol: "Y",
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 0,
      activeBinId: 5000,
      binStep: 10,
      currentPrice: 150,
      timestamp: 0,
    },
    binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
    tvlVelocity: 0,
    feeIlRatio,
    volumeAuthenticity: 0.9,
    binUtilization: 0.6,
    provenance,
    binUtilizationKnown: true,
    farmAprPct: null,
    netDriftBins: 0,
    ...overrides,
  });

  it("dynamic min/max ticket kernels match dynamicMinEntrySizeUsd/dynamicMaxEntrySizeUsd", () => {
    const vectors = [
      { equityUsd: 0, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 60.39, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 1000, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 2000, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
      { equityUsd: 60.39, minUsd: 25, minPct: 0, maxUsd: 25, maxPct: 0 },
      { equityUsd: 100, minUsd: 0, minPct: 0.25, maxUsd: 100, maxPct: 0.25 },
      { equityUsd: Number.POSITIVE_INFINITY, minUsd: 10, minPct: 0.1, maxUsd: 500, maxPct: 0.4 },
    ] as const;
    for (const v of vectors) {
      const tsMin = dynamicMinEntrySizeUsd({
        equityUsd: v.equityUsd,
        minEntrySizeUsd: v.minUsd,
        minEntrySizePct: v.minPct,
      });
      const tsMax = dynamicMaxEntrySizeUsd({
        equityUsd: v.equityUsd,
        maxEntrySizeUsd: v.maxUsd,
        maxEntrySizePct: v.maxPct,
      });
      const equityC = Number.isFinite(v.equityUsd) ? Math.round(v.equityUsd * 100) : 0;
      const minC = Math.round(v.minUsd * 100);
      const maxC = Math.round(v.maxUsd * 100);
      const minBps = Math.round(v.minPct * 10_000);
      const maxBps = Math.round(v.maxPct * 10_000);
      // Kernel floors Nat cents; TS returns float dollars. Compare the floored
      // cent projections (exact on every vector except the documented 60.39*0.4
      // floor band: 24.156 -> 2415 cents).
      expect(runLeanNat(`K.dynamic_min_ticket_cents(${minC}n, ${equityC}n, ${minBps}n)`)).toBe(
        BigInt(Math.floor(tsMin * 100 + 1e-9)),
      );
      expect(runLeanNat(`K.dynamic_max_ticket_cents(${maxC}n, ${equityC}n, ${maxBps}n)`)).toBe(
        BigInt(Math.floor(tsMax * 100 + 1e-9)),
      );
    }
  });

  it("percentage ceiling cap matches applyEntryPercentageCeiling (non-raising)", () => {
    const vectors = [
      { size: 60, equity: 100, pct: 0.25 },
      { size: 10, equity: 100, pct: 0.25 },
      { size: 100, equity: 0, pct: 0.25 },
      { size: 100, equity: 100, pct: 0 },
      { size: 40, equity: 1000, pct: 0.4 },
      { size: 500, equity: 1000, pct: 0.4 },
      { size: 500, equity: 2000, pct: 0.4 },
    ] as const;
    for (const v of vectors) {
      const capped = applyEntryPercentageCeiling(v.size, v.equity, v.pct);
      expect(capped).toBeLessThanOrEqual(v.size);
      expect(
        runLeanNat(
          `K.cap_entry_size_pct_c(${Math.round(v.size * 100)}n, ${Math.round(v.equity * 100)}n, ${Math.round(v.pct * 10_000)}n)`,
        ),
      ).toBe(BigInt(Math.floor(capped * 100 + 1e-9)));
    }
  });

  it("supervisedHold matches the frozen policy-guard fixture across modes/actions", () => {
    for (const v of POLICY_GUARD_FIXTURE.supervised_hold) {
      expect(
        runLeanBool(`K.supervisedHold("${v.mode}", ${lb(v.approved_applied)}, "${v.action}")`),
        v.name,
      ).toBe(v.expected_holds);
    }
  });

  it("entryRangeCompatible matches resolveEntryRangeSupport across modes", () => {
    const rangeVectors = [
      { active: -269, lower: -282, upper: -272 },
      { active: 5000, lower: 4980, upper: 5020 },
      { active: 4970, lower: 4980, upper: 5020 },
      { active: 5030, lower: 4980, upper: 5020 },
      { active: 5000, lower: 5000, upper: 5020 },
      { active: 5000, lower: 4980, upper: 5000 },
    ] as const;
    const modeVectors = [
      { mode: 1, forcedSide: "y" as const, depositX: 0n, depositY: 1n },
      { mode: 2, forcedSide: "x" as const, depositX: 1n, depositY: 0n },
      { mode: 0, forcedSide: undefined, depositX: 1n, depositY: 1n },
      { mode: 3, forcedSide: undefined, depositX: 0n, depositY: 1n },
      { mode: 4, forcedSide: undefined, depositX: 1n, depositY: 0n },
    ] as const;
    for (const m of modeVectors) {
      for (const r of rangeVectors) {
        const ts = resolveEntryRangeSupport({
          activeBinId: r.active,
          lowerBinId: r.lower,
          upperBinId: r.upper,
          depositXAtomic: m.depositX,
          depositYAtomic: m.depositY,
          forcedSide: m.forcedSide,
        }).ok;
        expect(
          runLeanBool(`K.entryRangeCompatible(${m.mode}n, ${r.active}n, ${r.lower}n, ${r.upper}n)`),
        ).toBe(ts);
      }
    }
  });

  it("halt_armed_since matches rollingRealizedPnlHaltedFromCloses incl. override baseline", () => {
    const vectors = [
      {
        closes: [{ realizedPnlUsd: -1.2, closedAt: 200 }],
        window: 3,
        threshold: -1.0,
        sinceMs: undefined,
      },
      {
        closes: [
          { realizedPnlUsd: -2.0, closedAt: 300 },
          { realizedPnlUsd: null, closedAt: 250 },
        ],
        window: 3,
        threshold: -1.0,
        sinceMs: undefined,
      },
      {
        closes: [
          { realizedPnlUsd: -5, closedAt: 300 },
          { realizedPnlUsd: -5, closedAt: 100 },
        ],
        window: 3,
        threshold: -1.0,
        sinceMs: 200,
      },
      {
        closes: [{ realizedPnlUsd: -5, closedAt: 100 }],
        window: 3,
        threshold: -1.0,
        sinceMs: 200,
      },
      { closes: [], window: 3, threshold: -1.0, sinceMs: undefined },
      {
        closes: [
          { realizedPnlUsd: -0.5, closedAt: 300 },
          { realizedPnlUsd: -0.5, closedAt: 200 },
        ],
        window: 1,
        threshold: -0.75,
        sinceMs: undefined,
      },
    ] as const;
    for (const v of vectors) {
      const options = v.sinceMs === undefined ? undefined : { sinceClosedAtMs: v.sinceMs };
      const closes = v.closes.map((c) => ({
        realizedPnlUsd: c.realizedPnlUsd,
        closedAt: c.closedAt,
      }));
      const ts = rollingRealizedPnlHaltedFromCloses(closes, v.window, v.threshold, options);
      const sum = trailingRealizedPnlSumUsd(closes, v.window, options);
      const hasPost = sum !== null;
      const neg = sum !== null && sum < 0;
      const mag = sum === null ? 0 : Math.round(Math.abs(sum) * 100);
      const thresholdMag = Math.round(Math.abs(v.threshold) * 100);
      expect(
        runLeanBool(`K.halt_armed_since(${lb(hasPost)}, ${lb(neg)}, ${mag}n, ${thresholdMag}n)`),
      ).toBe(ts);
    }
  });

  it("enter_gate / mark_exit_fires match measured-provenance AND gates", () => {
    const provenances = ["datapi", "geckoterminal", "heuristic", "unknown"] as const;
    for (const provenance of provenances) {
      const m = mkMetrics(provenance, 2.5, { volumeAuthenticity: 0.9 });
      const enterTs = hasMeasuredFees(m) && m.feeIlRatio > 1.2;
      expect(
        runLeanBool(`K.enter_gate(${lb(hasMeasuredFees(m))}, ${lb(m.feeIlRatio > 1.2)})`),
      ).toBe(enterTs);
      const volEnterTs = hasMeasuredVolume(m) && m.volumeAuthenticity > 0.8;
      expect(
        runLeanBool(`K.enter_gate(${lb(hasMeasuredVolume(m))}, ${lb(m.volumeAuthenticity > 0.8)})`),
      ).toBe(volEnterTs);
      const exitTs = hasMeasuredFees(m) && m.feeIlRatio < 0.5;
      expect(
        runLeanBool(`K.mark_exit_fires(${lb(hasMeasuredFees(m))}, ${lb(m.feeIlRatio < 0.5)})`),
      ).toBe(exitTs);
      const lowVol = mkMetrics(provenance, 2.5, { volumeAuthenticity: 0.4 });
      const volExitTs = hasMeasuredVolume(lowVol) && lowVol.volumeAuthenticity < 0.7;
      expect(
        runLeanBool(
          `K.mark_exit_fires(${lb(hasMeasuredVolume(lowVol))}, ${lb(lowVol.volumeAuthenticity < 0.7)})`,
        ),
      ).toBe(volExitTs);
    }
  });

  it("venue capability/fee/lock kernels match real venue modules", () => {
    for (const cap of VENUE_CAPABILITIES) {
      expect(
        runLeanBool(`K.venue_can_rebalance(${lb(cap.ranged)}, ${lb(cap.atomicRebalance)})`),
      ).toBe(rebalanceAllowedForVenue(cap.id));
      expect(runLeanBool(`K.venue_can_select_range(${lb(cap.ranged)})`)).toBe(
        venueById(cap.id).ranged,
      );
      const known = venueByProgramId(cap.programId) !== null;
      expect(runLeanBool(`K.venue_capability_known(${lb(known)}, ${lb(cap.ranged)})`)).toBe(
        known && cap.ranged,
      );
      const claimable = paperFeeAccrualIsClaimable(cap.id);
      const embedded = !claimable;
      for (const [embeddedFees, claimedFees] of [
        [300, 500],
        [0, 0],
        [1234, 0],
      ] as const) {
        const expected = claimable ? claimedFees + embeddedFees : claimedFees;
        expect(
          runLeanNat(`K.prior_fee_credit(${lb(embedded)}, ${embeddedFees}n, ${claimedFees}n)`),
        ).toBe(BigInt(expected));
      }
      const gainVectors = [
        {
          gross: 2288,
          overhead: 300,
          embeddedFees: 300,
          claimedFees: 0,
          rewards: 0,
          deposit: 1500,
        },
        {
          gross: 3000,
          overhead: 200,
          embeddedFees: 300,
          claimedFees: 500,
          rewards: 100,
          deposit: 2000,
        },
      ] as const;
      for (const g of gainVectors) {
        const priorCents = claimable ? g.claimedFees + g.embeddedFees : g.claimedFees;
        const ts = computeVenueRealizedUsd({
          withdrawnNetUsd: (g.gross - g.overhead) / 100,
          priorFeesUsd: priorCents / 100,
          priorRewardsUsd: g.rewards / 100,
          depositedUsd: g.deposit / 100,
          closeCostsUsd: 0,
        });
        expect(ts).not.toBeNull();
        expect(
          runLeanNat(
            `K.venue_realized_gain_c(${lb(embedded)}, ${g.gross}n, ${g.overhead}n, ${g.embeddedFees}n, ${g.claimedFees}n, ${g.rewards}n, ${g.deposit}n)`,
          ),
        ).toBe(BigInt(Math.max(0, Math.round((ts ?? 0) * 100))));
      }
    }
    const unknownKnown = venueByProgramId("UnknownProgramId111111111111111111111111") !== null;
    expect(runLeanBool(`K.venue_capability_known(${lb(unknownKnown)}, True{})`)).toBe(false);

    for (const blocked of [false, true]) {
      for (const remaining of [false, true]) {
        const ts = positionClosable(blocked, remaining);
        expect(runLeanBool(`K.position_closable(${lb(blocked)}, ${lb(remaining)})`)).toBe(ts);
        expect(runLeanBool(`K.booked_closed(${lb(blocked)}, ${lb(remaining)})`)).toBe(ts);
      }
    }
  });

  it("weightedEntryScore unknown-fee exclusion matches weightedEntryScore", () => {
    const weights = {
      feeIlRatio: 1,
      volumeAuthenticity: 1,
      binUtilization: 1,
      tvlUsd: 1,
      tvlVelocity: 1,
      updatedAt: 0,
    };
    const momentum = { referenceBins: 20, scoreWeight: 0.15 };
    for (const ratio of [0, 1.2, 2.5, 20, 25]) {
      const datapi = mkMetrics("datapi", ratio);
      const gecko = mkMetrics("geckoterminal", ratio);
      const tsFeeTermMilli = Math.round(
        (weightedEntryScore(datapi, weights, momentum) -
          weightedEntryScore(gecko, weights, momentum)) *
          1000,
      );
      expect(
        runLeanNat(`K.fee_score_term_milli(True{}, ${Math.round(ratio * 1000)}n, 1000n)`),
      ).toBe(BigInt(tsFeeTermMilli));
    }
    expect(weightedEntryScore(mkMetrics("geckoterminal", 0.2), weights, momentum)).toBe(
      weightedEntryScore(mkMetrics("geckoterminal", 25), weights, momentum),
    );
    expect(weightedEntryScore(mkMetrics("heuristic", 0.2), weights, momentum)).toBe(
      weightedEntryScore(mkMetrics("heuristic", 25), weights, momentum),
    );
    expect(runLeanNat("K.weighted_entry_score_milli(False{}, 25000n, 1000n, 1234n)")).toBe(1234n);
    expect(runLeanNat("K.weighted_entry_score_milli(False{}, 200n, 1000n, 1234n)")).toBe(1234n);
  });

  it("settlementQuoteShortfallPct + dyadic chunk conservation match real TS helpers", () => {
    const quotes = [
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 252_900_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 2529,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 295_000_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 2950,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0.03,
        outAmountAtomic: 400_000_000n,
        solPriceUsd: 100,
        spotC: 3000,
        quotedC: 4000,
        maxBps: 500,
      },
      {
        amountAtomic: 1_000_000_000n,
        decimals: 6,
        inputPriceUsd: 0,
        outAmountAtomic: 252_900_000n,
        solPriceUsd: 100,
        spotC: 0,
        quotedC: 0,
        maxBps: 500,
      },
    ] as const;
    for (const q of quotes) {
      const tsPct = settlementQuoteShortfallPct({
        amountAtomic: q.amountAtomic,
        decimals: q.decimals,
        inputPriceUsd: q.inputPriceUsd,
        outAmountAtomic: q.outAmountAtomic,
        solPriceUsd: q.solPriceUsd,
      });
      expect(runLeanNat(`K.settlement_shortfall_bps(${q.spotC}n, ${q.quotedC}n)`)).toBe(
        BigInt(Math.floor(tsPct * 10_000 + 1e-9)),
      );
      expect(
        runLeanBool(`K.settlement_shortfall_blocks(${q.spotC}n, ${q.quotedC}n, ${q.maxBps}n)`),
      ).toBe(tsPct > q.maxBps / 10_000);
    }

    const amounts = [1_000_000_000n, 1_000_000_001n, 250_000_000n, 8n, 7n, 3n] as const;
    for (const amount of amounts) {
      let previous: bigint = amount;
      for (const divisor of SETTLEMENT_IMPACT_PROBE_DIVISORS) {
        const chunk = settlementProbeChunk(amount, divisor);
        const remainder = settlementProbeRemainder(amount, chunk);
        expect(chunk + remainder).toBe(amount);
        expect(runLeanNat(`K.dyadic_chunk(${amount}n, ${divisor}n)`)).toBe(chunk);
        expect(runLeanNat(`K.dyadic_remainder(${amount}n, ${divisor}n)`)).toBe(remainder);
        const usable = isUsableProbeChunk(chunk, amount, previous);
        expect(runLeanBool(`K.probe_chunk_usable(${chunk}n, ${amount}n, ${previous}n)`)).toBe(
          usable,
        );
        if (usable) previous = chunk;
      }
      const c2 = settlementProbeChunk(amount, 2);
      const c4 = settlementProbeChunk(amount, 4);
      const c8 = settlementProbeChunk(amount, 8);
      expect(c8 <= c4 && c4 <= c2).toBe(true);
    }
  });

  it("computeCooldownForExit / nextOorExitCount match Lean cooldown kernels", () => {
    const baseConfig = {
      oorCooldownMs: 14_400_000,
      repeatOorCooldownMs: 43_200_000,
      maxOorCooldownExits: 3,
      feeDensityCooldowns: true,
      feeDensityCooldownMinMs: 3_600_000,
      feeDensityHighPct: 0.005,
      feeDensityLowPct: 0.0005,
    };
    const vectors = [
      { trigger: "oor" as const, existing: 0, density: null, config: baseConfig },
      { trigger: "oor" as const, existing: 2, density: null, config: baseConfig },
      { trigger: "oor" as const, existing: 99, density: 0.5, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: null, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.005, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.0005, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.00275, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: 0.001625, config: baseConfig },
      { trigger: "low-yield" as const, existing: 2, density: -0.1, config: baseConfig },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.27,
        config: { ...baseConfig, feeDensityCooldownMinMs: 14_400_000 },
      },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.5,
        config: { ...baseConfig, feeDensityCooldowns: false },
      },
      {
        trigger: "low-yield" as const,
        existing: 2,
        density: 0.5,
        config: { ...baseConfig, feeDensityLowPct: 0.005, feeDensityHighPct: 0.005 },
      },
    ];
    for (const v of vectors) {
      const densityPpm =
        v.density === null
          ? null
          : Number.isFinite(v.density)
            ? Math.round(v.density * 1_000_000)
            : v.density;
      const ts = computeCooldownForExit({
        trigger: v.trigger,
        consecutiveOorExits: v.existing,
        config: v.config,
        feeDensityPpmPerDay: densityPpm,
      });
      const isOor = v.trigger === "oor";
      const densityKnown = v.density !== null && Number.isFinite(v.density);
      const densityUnits = densityKnown && v.density > 0 ? Math.round(v.density * 1_000_000) : 0;
      expect(
        runLeanNat(
          `K.cooldown_ms(${lb(isOor)}, ${v.existing}n, ${v.config.oorCooldownMs}n, ${v.config.repeatOorCooldownMs}n, ${v.config.maxOorCooldownExits}n, ${lb(v.config.feeDensityCooldowns)}, ${lb(densityKnown)}, ${densityUnits}n, ${v.config.feeDensityCooldownMinMs}n, ${Math.round(v.config.feeDensityHighPct * 1_000_000)}n, ${Math.round(v.config.feeDensityLowPct * 1_000_000)}n)`,
        ),
      ).toBe(BigInt(Math.round(ts)));
      expect(runLeanNat(`K.next_oor_exit_count(${lb(isOor)}, ${v.existing}n)`)).toBe(
        BigInt(nextOorExitCount(v.trigger, v.existing)),
      );
    }
  });

  it("applyMinReentryFloor matches Lean cooldown_min_reentry_floor kernel", () => {
    const cases = [
      { triggerMs: 3_600_000, minReentryMs: 7_200_000 },
      { triggerMs: 14_400_000, minReentryMs: 7_200_000 },
      { triggerMs: 43_200_000, minReentryMs: 7_200_000 },
      { triggerMs: 0, minReentryMs: 7_200_000 },
      { triggerMs: 3_600_000, minReentryMs: 0 },
      { triggerMs: 0, minReentryMs: 0 },
      { triggerMs: 7_200_000, minReentryMs: 7_200_000 },
    ];
    for (const c of cases) {
      expect(runLeanNat(`K.cooldown_min_reentry_floor(${c.triggerMs}n, ${c.minReentryMs}n)`)).toBe(
        BigInt(applyMinReentryFloor(c.triggerMs, c.minReentryMs)),
      );
    }
  });

  it("Lean cooldown_win_reentry_ms matches the frozen cooldown-win fixture rows", () => {
    interface WinCase {
      readonly exitReason: string | null;
      readonly realizedPnlUsd: number | null;
      readonly winReentryCooldownMs: number;
      readonly winReentryMinNetUsd: number;
      readonly minReentryCooldownMs: number;
      readonly winEligible: boolean;
      readonly expectedWinReentryMs: number;
    }
    // SAFETY: the committed fixture is generated by scripts/blood/gen-cooldown-win-fixtures.ts
    // with this exact case shape; malformed rows fail the assertions below.
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/cooldown-win-cases.json", import.meta.url),
        "utf8",
      ),
    ) as {
      readonly cases: ReadonlyArray<{
        readonly exit_reason: string | null;
        readonly realized_pnl_usd: number | null;
        readonly win_reentry_cooldown_ms: number;
        readonly win_reentry_min_net_usd: number;
        readonly min_reentry_cooldown_ms: number;
        readonly win_eligible: boolean;
        readonly expectedWinReentryMs: number;
      }>;
    };
    const cases: WinCase[] = fixtures.cases.map((c) => ({
      exitReason: c.exit_reason,
      realizedPnlUsd: c.realized_pnl_usd,
      winReentryCooldownMs: c.win_reentry_cooldown_ms,
      winReentryMinNetUsd: c.win_reentry_min_net_usd,
      minReentryCooldownMs: c.min_reentry_cooldown_ms,
      winEligible: c.win_eligible,
      expectedWinReentryMs: c.expectedWinReentryMs,
    }));
    for (const c of cases) {
      const eligible = isWinReentryEligible(c.exitReason, c.realizedPnlUsd, c.winReentryMinNetUsd);
      expect(eligible, String(c.exitReason)).toBe(c.winEligible);
      expect(
        runLeanNat(
          `K.cooldown_win_reentry_ms(${lb(eligible)}, ${c.winReentryCooldownMs}n, ${c.minReentryCooldownMs}n)`,
        ),
      ).toBe(BigInt(c.expectedWinReentryMs));
    }
  });

  it("mergePoolCooldown matches Lean cooldown merge kernels", () => {
    const mergeCases = [
      { existing: null, candidateUntil: 100, candidateCount: 1 },
      {
        existing: { cooldownUntil: 100, consecutiveOorExits: 2 },
        candidateUntil: 60,
        candidateCount: 1,
      },
      {
        existing: { cooldownUntil: 60, consecutiveOorExits: 1 },
        candidateUntil: 300,
        candidateCount: 2,
      },
      {
        existing: { cooldownUntil: 43_200_000, consecutiveOorExits: 3 },
        candidateUntil: 3_600_000,
        candidateCount: 3,
      },
      {
        existing: { cooldownUntil: 0, consecutiveOorExits: 0 },
        candidateUntil: 0,
        candidateCount: 0,
      },
    ];
    for (const c of mergeCases) {
      const existing =
        c.existing === null
          ? null
          : {
              poolAddress: "pool-parity",
              cooldownUntil: c.existing.cooldownUntil,
              reason: "existing",
              consecutiveOorExits: c.existing.consecutiveOorExits,
            };
      const merged = mergePoolCooldown(existing, {
        poolAddress: "pool-parity",
        cooldownUntil: c.candidateUntil,
        reason: "candidate",
        consecutiveOorExits: c.candidateCount,
      });
      expect(
        runLeanNat(
          `K.cooldown_merge_until(${existing?.cooldownUntil ?? 0}n, ${c.candidateUntil}n)`,
        ),
      ).toBe(BigInt(merged.cooldownUntil));
      expect(
        runLeanNat(
          `K.cooldown_merge_oor_count(${existing?.consecutiveOorExits ?? 0}n, ${c.candidateCount}n)`,
        ),
      ).toBe(BigInt(merged.consecutiveOorExits));
      // The reason follows the horizon winner; a TIE keeps the persisted one.
      expect(
        runLeanBool(
          `K.cooldown_merge_keeps_existing_reason(${existing?.cooldownUntil ?? 0}n, ${c.candidateUntil}n)`,
        ),
      ).toBe(merged.reason === "existing");
    }
  });
});

// ── Below-market entry-band margin contract vs engine/entry-range-guard.ts ──
// PR #761 is the field failure: a dip band ending at `active - 1` is "wholly
// below market" by the letter but leaves the guard no active-bin slippage
// margin, and a single-sided-X deposit into a below-market band landed 0/0
// tokens on-chain. `minDipOffsetBins` is the shared floor three planners clamp
// against; the fit predicate is the frozen reference below and the Blood
// `entry-band` kernel fixture.
describeIf("lean parity entry-band margin contract", () => {
  const fitsBelowMarketRef = (offset: number, halfWidth: number): boolean =>
    Number.isFinite(offset) &&
    Number.isFinite(halfWidth) &&
    -offset - Math.floor(halfWidth) >= 1 + MIN_ENTRY_EMPTY_BIN_MARGIN;

  it("min_dip_offset_bins matches minDipOffsetBins for every half width", () => {
    for (const halfWidth of [0, 1, 2, 3, 5, 20, 100]) {
      expect(runLeanText(`K.min_dip_offset_bins(${halfWidth}n)`)).toBe(
        String(minDipOffsetBins(halfWidth)),
      );
    }
  });

  it("fits_below_market_band agrees with the guard clause (margin included)", () => {
    let rejectedAtFloor = 0;
    for (const halfWidth of [0, 1, 2, 3, 5, 20]) {
      const floor = minDipOffsetBins(halfWidth);
      for (let offset = floor - 4; offset <= 2; offset += 1) {
        const fits = fitsBelowMarketRef(offset, halfWidth);
        expect(runLeanBool(`K.fits_below_market_band(${offset}n, ${halfWidth}n)`)).toBe(fits);
        expect(runLeanBool(`K.guard_accepts_below_market_band(${offset}n, ${halfWidth}n)`)).toBe(
          fits,
        );
        // The clamp can never emit a rejected band, and the guard floor always fits.
        const clamped = Math.min(offset, minDipOffsetBins(halfWidth));
        expect(runLeanText(`K.clamp_dip_offset_to_guard(${offset}n, ${halfWidth}n)`)).toBe(
          String(clamped),
        );
        expect(fitsBelowMarketRef(clamped, halfWidth)).toBe(true);
        expect(runLeanBool(`K.fits_below_market_band(${clamped}n, ${halfWidth}n)`)).toBe(true);
        if (!fits) rejectedAtFloor += 1;
      }
    }
    // The margin is load-bearing, not decorative: shallower bands DO get rejected.
    expect(rejectedAtFloor).toBeGreaterThan(0);
    // One bin shallower than the floor is the shape PR #761 shipped.
    expect(fitsBelowMarketRef(minDipOffsetBins(2) + 1, 2)).toBe(false);
    expect(MIN_ENTRY_EMPTY_BIN_MARGIN).toBe(1);
  });

  it("settlement_probe_quote_budget matches the probe divisor list length", () => {
    expect(runLeanNat("K.settlement_probe_quote_budget()")).toBe(
      BigInt(SETTLEMENT_IMPACT_PROBE_DIVISORS.length),
    );
  });
});

// ── P0-1 funded single-sided entry bounds + OOR side vs engine/entry-range-guard.ts ──
// PR #887: a single-sided deposit funds only the side of the active bin that
// holds its leg, so the planned band clamps to the funded bins; a FORCED
// single-sided band that overhangs the active bin clamps with the one empty-bin
// margin the range guard requires, while bands already strictly below/above the
// active bin stay untouched. `classifyOorSide` reports above/below/in-range.
describeIf("lean parity funded single-sided bounds + oor side", () => {
  const lb = (value: boolean): string => (value ? "True{}" : "False{}");
  const MODE_CODE: Readonly<Record<"two-sided" | "single-sided-y" | "single-sided-x", number>> = {
    "two-sided": 0,
    "single-sided-y": 1,
    "single-sided-x": 2,
  };
  const vectors: ReadonlyArray<{
    readonly name: string;
    readonly lower: number;
    readonly upper: number;
    readonly active: number;
    readonly mode: "two-sided" | "single-sided-y" | "single-sided-x";
    readonly forcedSide?: "x" | "y";
  }> = [
    { name: "two-sided", lower: 4966, upper: 5034, active: 5000, mode: "two-sided" },
    {
      name: "two-sided-forced-ignored",
      lower: 4966,
      upper: 5034,
      active: 5000,
      mode: "two-sided",
      forcedSide: "y",
    },
    {
      name: "single-sided-y-pilly",
      lower: -484,
      upper: -416,
      active: -450,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-already-below",
      lower: 4970,
      upper: 4978,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-upper-edge",
      lower: 4980,
      upper: 5000,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-y-wholly-above",
      lower: 5006,
      upper: 5016,
      active: 5000,
      mode: "single-sided-y",
    },
    {
      name: "single-sided-x-symmetric",
      lower: 4966,
      upper: 5034,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-already-above",
      lower: 5002,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-lower-edge",
      lower: 5000,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "single-sided-x-wholly-below",
      lower: 4980,
      upper: 4994,
      active: 5000,
      mode: "single-sided-x",
    },
    {
      name: "forced-y-overhang",
      lower: 4980,
      upper: 5020,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-already-below",
      lower: 4970,
      upper: 4978,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-no-room",
      lower: 4999,
      upper: 5020,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-y-upper-edge",
      lower: 4980,
      upper: 5000,
      active: 5000,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "forced-x-overhang",
      lower: 4980,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-already-above",
      lower: 5002,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-no-room",
      lower: 4980,
      upper: 5001,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    {
      name: "forced-x-lower-edge",
      lower: 5000,
      upper: 5020,
      active: 5000,
      mode: "single-sided-x",
      forcedSide: "x",
    },
    { name: "inverted-two-sided", lower: 5020, upper: 4980, active: 5000, mode: "two-sided" },
    { name: "negative-two-sided", lower: -200, upper: -100, active: -150, mode: "two-sided" },
    {
      name: "negative-forced-y-overhang",
      lower: -490,
      upper: -400,
      active: -450,
      mode: "single-sided-y",
      forcedSide: "y",
    },
    {
      name: "negative-forced-x-overhang",
      lower: -490,
      upper: -400,
      active: -450,
      mode: "single-sided-x",
      forcedSide: "x",
    },
  ];

  it("frozen resolveFundedBinBoundsClamped ok + clamped bounds match Lean kernels", () => {
    for (const v of vectors) {
      const mode = MODE_CODE[v.mode];
      const forced = v.forcedSide === "y" || v.forcedSide === "x";
      const ts = frozenResolveFundedBinBoundsClamped(
        v.lower,
        v.upper,
        v.active,
        v.mode,
        v.forcedSide,
      );
      expect(
        runLeanBool(
          `K.funded_bounds_valid(${mode}n, ${lb(forced)}, ${v.lower}n, ${v.upper}n, ${v.active}n)`,
        ),
        v.name,
      ).toBe(ts.ok);
      if (!ts.ok) continue;
      expect(
        runLeanText(`K.funded_lower_bin(${mode}n, ${lb(forced)}, ${v.lower}n, ${v.active}n)`),
        `${v.name} lower`,
      ).toBe(String(ts.lowerBinId));
      expect(
        runLeanText(`K.funded_upper_bin(${mode}n, ${lb(forced)}, ${v.upper}n, ${v.active}n)`),
        `${v.name} upper`,
      ).toBe(String(ts.upperBinId));
      if (v.forcedSide !== undefined && v.mode !== "two-sided") {
        const support = resolveEntryRangeSupport({
          activeBinId: v.active,
          lowerBinId: ts.lowerBinId,
          upperBinId: ts.upperBinId,
          depositXAtomic: v.forcedSide === "x" ? 1n : 0n,
          depositYAtomic: v.forcedSide === "y" ? 1n : 0n,
          forcedSide: v.forcedSide,
        });
        expect(support.ok, `${v.name} passes the range guard`).toBe(true);
      }
    }
  });

  it("classify_oor_side matches classifyOorSide above/below/in-range", () => {
    const sideVectors: ReadonlyArray<{
      readonly lower: number;
      readonly upper: number;
      readonly active: number;
    }> = [
      { lower: -484, upper: -450, active: -427 },
      { lower: -484, upper: -450, active: -450 },
      { lower: -484, upper: -450, active: -460 },
      { lower: -484, upper: -450, active: -485 },
      { lower: 4980, upper: 5020, active: 5021 },
      { lower: 4980, upper: 5020, active: 4979 },
      { lower: 4980, upper: 5020, active: 5000 },
      { lower: 4980, upper: 5020, active: 4980 },
      { lower: 4980, upper: 5020, active: 5020 },
      { lower: 5020, upper: 4980, active: 5000 },
      { lower: 0, upper: 0, active: 0 },
      { lower: 0, upper: 0, active: 1 },
      { lower: 0, upper: 0, active: -1 },
    ];
    for (const v of sideVectors) {
      const ts = classifyOorSide(v.lower, v.upper, v.active);
      const code = ts === "above" ? 1 : ts === "below" ? 2 : 0;
      expect(
        runLeanNat(`K.classify_oor_side(${v.lower}n, ${v.upper}n, ${v.active}n)`),
        `${v.lower}..${v.upper}@${v.active} -> ${String(ts)}`,
      ).toBe(BigInt(code));
    }
    // At least one of each classification is exercised, so a constant kernel cannot pass.
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === "above")).toBe(
      true,
    );
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === "below")).toBe(
      true,
    );
    expect(sideVectors.some((v) => classifyOorSide(v.lower, v.upper, v.active) === null)).toBe(
      true,
    );
  });
});

// ── Shadow hedge (#493) formal kernels vs engine/hedge-model.ts ─────────────
describeIf("lean parity shadow hedge #493", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("hedged_net_pnl_c matches computeHedgedNetPnl identity and fail-closed none", () => {
    const optSignedArg = (value: number | null | undefined): string =>
      value == null || !Number.isFinite(value) ? '"none"' : `${Math.round(value * 100)}n`;
    const vectors = [
      { lp: 12.34, hr: -2.5, hu: 1.25, fn: -0.75, hc: 0.42 },
      { lp: -100, hr: 50, hu: -25, fn: 10, hc: 5 },
      { lp: 0, hr: 0, hu: 0, fn: 0, hc: 0 },
    ] as const;
    for (const v of vectors) {
      const ts = computeHedgedNetPnl({
        lpPnlUsd: v.lp,
        hedgeRealizedPnlUsd: v.hr,
        hedgeUnrealizedPnlUsd: v.hu,
        fundingNetUsd: v.fn,
        hedgeCostsUsd: v.hc,
      });
      expect(ts).not.toBeNull();
      const lean = runLeanText(
        `K.hedged_net_pnl_c(${optSignedArg(v.lp)}, ${optSignedArg(v.hr)}, ${optSignedArg(v.hu)}, ${optSignedArg(v.fn)}, ${optSignedArg(v.hc)})`,
      );
      expect(lean).toBe(String(Math.round((ts ?? 0) * 100)));
    }
    const full = [10, 2, -1, 0.5, 0.25] as const;
    for (let missing = 0; missing < full.length; missing += 1) {
      const values: Array<number | null> = full.map((value, index) =>
        index === missing ? null : value,
      );
      const ts = computeHedgedNetPnl({
        lpPnlUsd: values[0],
        hedgeRealizedPnlUsd: values[1],
        hedgeUnrealizedPnlUsd: values[2],
        fundingNetUsd: values[3],
        hedgeCostsUsd: values[4],
      });
      expect(ts).toBeNull();
      const args = values.map((value) => optSignedArg(value)).join(", ");
      expect(runLeanText(`K.hedged_net_pnl_c(${args})`)).toBe("none");
    }
    // Non-finite component also fails closed in both.
    expect(
      computeHedgedNetPnl({
        lpPnlUsd: Number.NaN,
        hedgeRealizedPnlUsd: 1,
        hedgeUnrealizedPnlUsd: 1,
        fundingNetUsd: 1,
        hedgeCostsUsd: 1,
      }),
    ).toBeNull();
    expect(runLeanText(`K.hedged_net_pnl_c("none", 100n, 100n, 100n, 100n)`)).toBe("none");
  });

  it("hedge_shadow_active is paper-only across all bool combinations", () => {
    for (const enabled of [false, true]) {
      for (const paper of [false, true]) {
        expect(runLeanBool(`K.hedge_shadow_active(${boolLit(enabled)}, ${boolLit(paper)})`)).toBe(
          hedgeShadowActive(enabled, paper),
        );
      }
    }
  });

  it("target_short_qty_no_overhedge matches computeTargetShortTokenQty", () => {
    const vectors = [
      [10000, 0],
      [10000, 2500],
      [10000, 5000],
      [10000, 7500],
      [10000, 10000],
      [10000, 15000],
      [0, 5000],
      [12345, 2500],
      [10000, 3333],
    ] as const;
    for (const [qty, bps] of vectors) {
      const ts = computeTargetShortTokenQty(qty, bps / 10_000);
      const lean = Number(runLeanNat(`K.target_short_qty_no_overhedge(${qty}n, ${bps}n)`));
      expect(lean).toBe(Math.floor(ts + 1e-9));
      expect(lean).toBeLessThanOrEqual(qty);
    }
  });

  it("hedge rebalance trigger/cost matches evaluateHedgeRebalance", () => {
    const config: HedgeShadowConfig = {
      hedgeRatio: 1,
      rebalanceBandPct: 0.1,
      fundingAprPct: 0,
      feeBps: 4,
      slippageBps: 5,
      minNotionalUsd: 5,
    };
    const base = createHedgeShadowState({ positionId: "pos-1", mint: "mint-1", nowMs: 0 });
    const openState: HedgeShadowState = {
      ...base,
      currentShortQty: 1000,
      avgEntryPriceUsd: 1,
      orderCount: 1,
      tradedNotionalUsd: 1000,
      maxShortNotionalUsd: 1000,
      hedgeCostsUsd: 0,
    };
    const vectors = [
      { target: 900, mark: 1, min: 5 }, // exactly at band: strict > holds
      { target: 800, mark: 1, min: 5 }, // beyond band, cost 18 cents
      { target: 800, mark: 1, min: 500 }, // min-notional blocks non-closing
      { target: 0, mark: 1, min: 5000 }, // close-to-zero bypasses min notional
      { target: 1500, mark: 2, min: 5 }, // increase leg, cost 90 cents
    ] as const;
    for (const v of vectors) {
      const next = evaluateHedgeRebalance(openState, v.target, v.mark, {
        ...config,
        minNotionalUsd: v.min,
      });
      const triggered = next.orderCount > openState.orderCount;
      const costCents = Math.round((next.hedgeCostsUsd - openState.hedgeCostsUsd) * 100);
      const lean = runLeanText(
        `K.hedge_rebalance_cost_and_trigger(${openState.currentShortQty}n, ${v.target}n, ${Math.round(v.mark * 100)}n, ${Math.round(config.rebalanceBandPct * 10_000)}n, ${config.feeBps}n, ${config.slippageBps}n, ${Math.round(v.min * 100)}n)`,
      );
      expect(lean).toBe(`${triggered}:${costCents}`);
      if (triggered) {
        expect(next.hedgeCostsUsd).toBeGreaterThan(openState.hedgeCostsUsd);
      }
    }
  });
});

// ── #490/#491 merged invariants formal kernels vs real TS helpers ───────────
const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0;
const isFiniteNonNegative = (value: number): boolean => Number.isFinite(value) && value >= 0;
const finiteCents = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 100) : 0;

interface HotWindowDepthInput {
  readonly entrySizeUsd: number;
  readonly minPoolTvlUsd: number;
  readonly maxPoolTvlUsd?: number | undefined;
  readonly minSharePct: number;
}

function hotDepthLeanArgs(v: HotWindowDepthInput) {
  const guardsOk =
    isPositiveFinite(v.entrySizeUsd) &&
    isPositiveFinite(v.minSharePct) &&
    isFiniteNonNegative(v.minPoolTvlUsd);
  const maxPresent = v.maxPoolTvlUsd !== undefined && Number.isFinite(v.maxPoolTvlUsd);
  const entryC = finiteCents(v.entrySizeUsd);
  const minC = finiteCents(v.minPoolTvlUsd);
  const maxC = v.maxPoolTvlUsd === undefined ? 0 : finiteCents(v.maxPoolTvlUsd);
  const shareBps = isPositiveFinite(v.minSharePct) ? Math.round(v.minSharePct * 10_000) : 0;
  return { guardsOk, maxPresent, entryC, minC, maxC, shareBps };
}

interface UniversePageCase {
  readonly active: number;
  readonly configured?: number | undefined;
  readonly requests?: number | undefined;
}

function tsResolveUniversePageSize(c: UniversePageCase): number {
  if (c.configured !== undefined) {
    return c.requests === undefined
      ? resolveUniversePageSize(c.active, c.configured)
      : resolveUniversePageSize(c.active, c.configured, c.requests);
  }
  return c.requests === undefined
    ? resolveUniversePageSize(c.active, undefined)
    : resolveUniversePageSize(c.active, undefined, c.requests);
}

function resolveUniverseLeanArgs(c: UniversePageCase) {
  const configuredPositive = c.configured !== undefined && c.configured > 0;
  const configuredFloor = configuredPositive ? Math.floor(c.configured ?? 0) : 0;
  const expectedFloor = c.requests === undefined ? 1 : Math.max(0, Math.floor(c.requests));
  const activeFloor = Math.max(0, Math.floor(c.active));
  return { activeFloor, configuredPositive, configuredFloor, expectedFloor };
}

describeIf("lean parity #490/#491 merged invariants", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("ta_pnl_gate_min matches taExhaustionPnlGateSatisfied buffer semantics", () => {
    const nets = [Number.NaN, Number.POSITIVE_INFINITY, -5, -0.01, 0, 0.49, 0.5, 1, 2.5] as const;
    const buffers = [undefined, 0, -1, 0.5, 1.25, Number.NaN] as const;
    for (const net of nets) {
      for (const minNet of buffers) {
        const ts =
          minNet === undefined
            ? taExhaustionPnlGateSatisfied(net)
            : taExhaustionPnlGateSatisfied(net, minNet);
        const known = Number.isFinite(net);
        const neg = known && net < 0;
        const mag = known ? Math.round(Math.abs(net) * 100) : 0;
        const minC = Number.isFinite(minNet ?? 0)
          ? Math.max(0, Math.round((minNet ?? 0) * 100))
          : 0;
        const lean = runLeanBool(
          `K.ta_pnl_gate_min(${boolLit(known)}, ${boolLit(neg)}, ${mag}n, ${minC}n)`,
        );
        expect(lean).toBe(ts);
      }
    }
  });

  it("stable_daily_fees matches stableDailyFeesUsd over the six windows", () => {
    const vectors: ReadonlyArray<{
      readonly tvl: number;
      readonly windows: Readonly<Record<string, number | null | undefined>>;
    }> = [
      {
        tvl: 100_000,
        windows: { "30m": 2, "1h": 1.5, "2h": 1.2, "4h": 1, "12h": 0.8, "24h": 0.5 },
      },
      { tvl: 50_000, windows: { "30m": 2, "24h": 0.25 } },
      { tvl: 100_000, windows: { "1h": 3 } },
      { tvl: 100_000, windows: { "12h": 0 } },
      { tvl: 100_000, windows: { "30m": -1, "1h": Number.NaN, "2h": null } },
      {
        tvl: 100_000,
        windows: {
          "30m": 0.1,
          "1h": 0.2,
          "2h": 0.05,
          "4h": 0.03,
          "12h": 0.02,
          "24h": 0.01,
          extra: 99,
        },
      },
      { tvl: 0, windows: { "1h": 1 } },
      { tvl: -5, windows: { "1h": 1 } },
      { tvl: Number.NaN, windows: { "1h": 1 } },
    ];
    const labels = ["30m", "1h", "2h", "4h", "12h", "24h"] as const;
    const ratioArg = (value: number | null | undefined): string =>
      value == null || !Number.isFinite(value) || value < 0
        ? '"none"'
        : `${Math.round(value * 100)}n`;
    const tvlArg = (tvl: number): string =>
      Number.isFinite(tvl) && tvl > 0 ? `${Math.round(tvl * 100)}n` : "0n";
    for (const v of vectors) {
      const ts = stableDailyFeesUsd(v.windows, v.tvl);
      const args = labels.map((label) => ratioArg(v.windows[label])).join(", ");
      const lean = runLeanText(`K.stable_daily_fees(${tvlArg(v.tvl)}, ${args})`);
      expect(lean).toBe(ts === null ? "none" : String(Math.round(ts * 100)));
    }
  });

  it("scale_entry_legs matches scaleEntryLegsToAnchor conservation + zero legs", () => {
    const vectors = [
      { x: 0, y: 500, anchor: 250 },
      { x: 500, y: 0, anchor: 250 },
      { x: 250, y: 250, anchor: 600 },
      { x: 100, y: 300, anchor: 800 },
      { x: 1000, y: 3000, anchor: 10000 },
      { x: 10000, y: 20000, anchor: 60000 },
      { x: 0, y: 0, anchor: 100 },
      { x: 250, y: 250, anchor: 0 },
    ] as const;
    for (const v of vectors) {
      const ts = scaleEntryLegsToAnchor({ xUsd: v.x / 100, yUsd: v.y / 100 }, v.anchor / 100);
      const tsText =
        ts.entryAmountXUsd === undefined || ts.entryAmountYUsd === undefined
          ? "none"
          : `${Math.round(ts.entryAmountXUsd * 100)}:${Math.round(ts.entryAmountYUsd * 100)}`;
      const lean = runLeanText(`K.scale_entry_legs(${v.x}n, ${v.y}n, ${v.anchor}n)`);
      expect(lean).toBe(tsText);
      if (lean !== "none") {
        const [sx, sy] = lean.split(":").map(Number);
        expect((sx ?? 0) + (sy ?? 0)).toBe(v.anchor);
        if (v.x === 0) expect(sx).toBe(0);
        if (v.y === 0) expect(sy).toBe(0);
      }
    }
  });

  it("hot_window_depth_band_empty matches hotWindowEmptyDepthBandReason", () => {
    const vectors: ReadonlyArray<HotWindowDepthInput> = [
      { entrySizeUsd: 30, minPoolTvlUsd: 1000, minSharePct: 0.01 },
      { entrySizeUsd: 30, minPoolTvlUsd: 5000, minSharePct: 0.01 },
      { entrySizeUsd: 10, minPoolTvlUsd: 1000, minSharePct: 0.01 },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: 50, minSharePct: 0.01 },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: 150, minSharePct: 0.01 },
      {
        entrySizeUsd: 5,
        minPoolTvlUsd: 100,
        maxPoolTvlUsd: Number.NaN,
        minSharePct: 0.01,
      },
      { entrySizeUsd: 5, minPoolTvlUsd: 100, maxPoolTvlUsd: -5, minSharePct: 0.01 },
      { entrySizeUsd: 0, minPoolTvlUsd: 100, minSharePct: 0.01 },
      { entrySizeUsd: 30, minPoolTvlUsd: 100, minSharePct: 0 },
      { entrySizeUsd: 30, minPoolTvlUsd: -1, minSharePct: 0.01 },
      { entrySizeUsd: Number.NaN, minPoolTvlUsd: 100, minSharePct: 0.01 },
      {
        entrySizeUsd: 30,
        minPoolTvlUsd: 1000,
        maxPoolTvlUsd: undefined,
        minSharePct: 0.01,
      },
    ];
    for (const v of vectors) {
      const ts = hotWindowEmptyDepthBandReason(v);
      const a = hotDepthLeanArgs(v);
      const lean = runLeanBool(
        `K.hot_window_depth_band_empty(${boolLit(a.guardsOk)}, ${boolLit(a.maxPresent)}, ${a.entryC}n, ${a.minC}n, ${a.maxC}n, ${a.shareBps}n)`,
      );
      expect(lean).toBe(ts !== null);
    }
  });

  it("needs_hot_window_stats_refresh matches strict max-age and null semantics", () => {
    const now = 1_000_000;
    const cases: ReadonlyArray<{
      readonly observed: number | null;
      readonly maxAge?: number | undefined;
    }> = [
      { observed: null },
      { observed: now - HOT_WINDOW_FRESH_STATS_MAX_AGE_MS - 1 },
      { observed: now - HOT_WINDOW_FRESH_STATS_MAX_AGE_MS },
      { observed: now - 60_000 },
      { observed: now + 5_000 },
      { observed: Number.NaN },
      { observed: now - 501, maxAge: 500 },
      { observed: now - 500, maxAge: 500 },
    ];
    for (const c of cases) {
      const ts =
        c.maxAge === undefined
          ? needsHotWindowStatsRefresh(c.observed, now)
          : needsHotWindowStatsRefresh(c.observed, now, c.maxAge);
      const observed = c.observed;
      const known = observed !== null && Number.isFinite(observed);
      const observedNat = observed !== null && Number.isFinite(observed) ? Math.round(observed) : 0;
      const maxAge = c.maxAge ?? HOT_WINDOW_FRESH_STATS_MAX_AGE_MS;
      const lean = runLeanBool(
        `K.needs_hot_window_stats_refresh(${boolLit(known)}, ${observedNat}n, ${now}n, ${maxAge}n)`,
      );
      expect(lean).toBe(ts);
    }
  });

  it("resolve_universe_page_size matches resolveUniversePageSize within bounds", () => {
    const cases: ReadonlyArray<UniversePageCase> = [
      { active: 30 },
      { active: 30, configured: 0 },
      { active: 30, configured: 0.5 },
      { active: 30, configured: 250 },
      { active: 30, configured: 250.9 },
      { active: 30, configured: 5000 },
      { active: 30, configured: 250, requests: 7 },
      { active: 40, requests: 3 },
      { active: 30, requests: 7 },
      { active: 100, requests: 7 },
      { active: 200, requests: 7 },
      { active: 300, requests: 7 },
      { active: 500, requests: 7 },
      { active: 60, requests: 9 },
      { active: 0, requests: 0 },
      { active: 0, requests: -2 },
      { active: 30, configured: -5 },
      { active: 100, configured: 100 },
      { active: 200 },
      { active: 500 },
    ];
    for (const c of cases) {
      const ts = tsResolveUniversePageSize(c);
      const a = resolveUniverseLeanArgs(c);
      const lean = Number(
        runLeanNat(
          `K.resolve_universe_page_size(${a.activeFloor}n, ${boolLit(a.configuredPositive)}, ${a.configuredFloor}n, ${a.expectedFloor}n)`,
        ),
      );
      expect(lean).toBe(ts);
      expect(lean).toBeLessThanOrEqual(1000);
      if (!a.configuredPositive) expect(lean).toBeGreaterThanOrEqual(100);
    }
  });
});

interface Token2022DecodedEntry {
  readonly kind: number;
  readonly configUnsafe: boolean;
}

/** Decoded payload condition of a TLV entry, read from the raw bytes the
 * fixture builder wrote (DefaultAccountState != Initialized, PausableConfig
 * paused/authority, TransferFeeConfig charging or holding a live authority). */
const TOKEN2022_UNSAFE_PAYLOAD_READERS = new Map<number, (data: Buffer) => boolean>([
  [
    EXTENSION_TYPE_NUMBERS.DefaultAccountState,
    (data: Buffer) => data.length < 1 || data.readUInt8(0) !== 1,
  ],
  [
    EXTENSION_TYPE_NUMBERS.PausableConfig,
    (data: Buffer) =>
      data.length < 33 || data.subarray(0, 32).some((b) => b !== 0) || data.readUInt8(32) !== 0,
  ],
  [
    EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
    (data: Buffer) => {
      if (data.length < 108) return true;
      const authorityLive = data.subarray(0, 32).some((b) => b !== 0);
      return (
        authorityLive ||
        data.readUInt16LE(88) > 0 ||
        data.readUInt16LE(106) > 0 ||
        data.readBigUInt64LE(80) > 0n ||
        data.readBigUInt64LE(98) > 0n
      );
    },
  ],
]);

function token2022ConfigUnsafe(kind: number, data: Buffer): boolean {
  return TOKEN2022_UNSAFE_PAYLOAD_READERS.get(kind)?.(data) ?? false;
}

/** Walk the raw TLV section (82-byte header + padding + account type = 166). */
function decodeToken2022Entries(bytes: Buffer): Token2022DecodedEntry[] {
  const tlv = bytes.subarray(166);
  const entries: Token2022DecodedEntry[] = [];
  let offset = 0;
  while (offset + 4 <= tlv.length) {
    const kind = tlv.readUInt16LE(offset);
    const length = tlv.readUInt16LE(offset + 2);
    if (kind === 0 && length === 0) {
      offset += 4;
      continue;
    }
    const data = tlv.subarray(offset + 4, offset + 4 + length);
    entries.push({ kind, configUnsafe: token2022ConfigUnsafe(kind, data) });
    offset += 4 + length;
  }
  return entries;
}

// ── Wave 3/4 merged financial & safety invariants (#504/#506/#509/#511/#514) ──
// Each vector drives the real exported TS helper beside the Lean kernel in
// native/lean/PrismFormal/Kernels.lean; universal laws live in Laws.lean.
describeIf("lean parity wave3/wave4 financial & safety invariants", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const cents = (value: number): string => `${Math.round(value * 100)}n`;

  it("time_in_range_bps matches computeTimeInRangePct (bounds + monotonicity)", () => {
    const DAY = 86_400_000;
    const now = 100 * DAY;
    const cases: ReadonlyArray<{ age: number; oorSince: number | null }> = [
      { age: 0, oorSince: null },
      { age: 10 * DAY, oorSince: null },
      { age: 10 * DAY, oorSince: now - 5 * DAY },
      { age: 10 * DAY, oorSince: now - (10 * DAY) / 4 },
      { age: 10 * DAY, oorSince: now - 2 * DAY },
      { age: 10 * DAY, oorSince: now + 5 * DAY },
      { age: 10 * DAY, oorSince: 0 },
      { age: 3 * DAY, oorSince: now - DAY },
    ];
    for (const c of cases) {
      const ts = computeTimeInRangePct(c.age, c.oorSince, now);
      const oor = c.oorSince === null ? 0 : Math.max(0, now - c.oorSince);
      const leanText = runLeanText(
        `K.time_in_range_bps(${Math.round(c.age)}n, ${Math.round(oor)}n)`,
      );
      if (ts === null) {
        expect(leanText).toBe("none");
        continue;
      }
      const lean = Number(leanText);
      // The kernel floors the ratio while TS rounds the float to hundredths.
      expect(Math.abs(lean - Math.round(ts * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeGreaterThanOrEqual(0);
      expect(lean).toBeLessThanOrEqual(10000);
      if (c.oorSince === null) expect(lean).toBe(10000);
      if (oor >= c.age) expect(lean).toBe(0);
    }
    // Monotonicity in in-range duration: a shorter OOR stint never reads lower.
    const age = 1000;
    const pcts = [1000, 900, 500, 250, 0].map((oor) =>
      Number(runLeanText(`K.time_in_range_bps(${age}n, ${oor}n)`)),
    );
    for (let i = 1; i < pcts.length; i += 1) {
      expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1] ?? 0);
    }
    expect(pcts.at(-1)).toBe(10000);
    expect(computeTimeInRangePct(age, now - 250, now)).toBeCloseTo(75, 6);
  });

  it("range_half_width_bins matches resolveRangeHalfWidth under the 70-bin ceiling", () => {
    const cases = [
      { binStep: 4, configured: 0, adaptive: false, vol: 0, maxFull: 200 },
      { binStep: 10, configured: 0, adaptive: false, vol: 0, maxFull: 200 },
      { binStep: 200, configured: 0, adaptive: true, vol: 2, maxFull: 200 },
      { binStep: 10, configured: 20, adaptive: true, vol: 4, maxFull: 200 },
      { binStep: 10, configured: 20, adaptive: true, vol: 0.5, maxFull: 200 },
      { binStep: 4, configured: 30, adaptive: true, vol: 0.5, maxFull: 200 },
      { binStep: 200, configured: 0, adaptive: false, vol: 0, maxFull: 10 },
      { binStep: 200, configured: 0, adaptive: false, vol: 0, maxFull: 1000 },
      { binStep: 125, configured: 0, adaptive: true, vol: 100, maxFull: 1000 },
      { binStep: 1, configured: 25, adaptive: true, vol: 1, maxFull: 200 },
    ] as const;
    for (const c of cases) {
      const ts = resolveRangeHalfWidth({
        binStep: c.binStep,
        configuredBaseHalfWidth: c.configured,
        adaptiveEnabled: c.adaptive,
        volatilityStddev: c.vol,
        maxFullRangeBins: c.maxFull,
      });
      const base = c.configured > 0 ? c.configured : baselineHalfWidthForBinStep(c.binStep);
      const lean = Number(
        runLeanText(
          `K.range_half_width_bins(${base}n, ${Math.round(c.vol * 1000)}n, ${Math.round(ADAPTIVE_RANGE_REFERENCE_STDDEV * 1000)}n, ${c.maxFull}n, 0n)`,
        ),
      );
      expect(lean).toBe(ts);
      // The 70-bin single-position ceiling: width 2h+1 tops out at 69 bins.
      expect(ts).toBeLessThanOrEqual(34);
      expect(2 * ts + 1).toBeLessThanOrEqual(MAX_SINGLE_POSITION_WIDTH_BINS - 1);
      expect(Number(runLeanNat(`K.range_total_width_bins(${lean}n)`))).toBe(2 * lean + 1);
    }
    expect(Number(runLeanNat("K.max_single_position_half_width()"))).toBe(34);
    expect(Number(runLeanNat("K.max_single_position_width_bins()"))).toBe(
      MAX_SINGLE_POSITION_WIDTH_BINS,
    );
  });

  it("slot_aware_size_c matches computeSlotAwareEntrySizeUsd within its caps", () => {
    const cases: ReadonlyArray<{
      readonly wallet: number;
      readonly gas: number;
      readonly slots: number;
      readonly ticket: number;
      readonly maxEntry: number;
      readonly poolCap: number | null;
      readonly tvlCap: number | null;
    }> = [
      { wallet: 120, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 60, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 90, gas: 0, slots: 4, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 24, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 120, gas: 20, slots: 3, ticket: 25, maxEntry: 500, poolCap: null, tvlCap: null },
      { wallet: 500, gas: 0, slots: 5, ticket: 10, maxEntry: 50, poolCap: null, tvlCap: null },
      { wallet: 500, gas: 0, slots: 5, ticket: 10, maxEntry: 50, poolCap: null, tvlCap: 20 },
      { wallet: 110, gas: 0, slots: 3, ticket: 25, maxEntry: 500, poolCap: 36, tvlCap: null },
      { wallet: 1000, gas: 0, slots: 4, ticket: 25, maxEntry: 200, poolCap: 100, tvlCap: null },
    ];
    for (const c of cases) {
      const ts = computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: c.wallet,
        gasReserveUsd: c.gas,
        remainingSlots: c.slots,
        minTicketUsd: c.ticket,
        maxEntryUsd: c.maxEntry,
        maxPoolAllocationUsd: c.poolCap,
        tvlCapUsd: c.tvlCap,
      });
      // Unbounded pool/TVL caps project onto the entry ceiling (min is exact).
      const bounded = [c.poolCap, c.tvlCap].filter((v): v is number => v !== null);
      const cap = bounded.length > 0 ? Math.min(...bounded) : c.maxEntry;
      const spendable = Math.max(0, c.wallet - c.gas);
      const lean = Number(
        runLeanNat(
          `K.slot_aware_size_c(${Math.round(c.wallet * 100)}n, ${Math.round(c.gas * 100)}n, ${c.slots}n, ${Math.round(c.ticket * 100)}n, ${Math.round(cap * 100)}n, ${Math.round(c.maxEntry * 100)}n)`,
        ),
      );
      // TS keeps the float slot budget; the kernel floors it to cents.
      expect(Math.abs(lean - Math.round(ts * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeGreaterThanOrEqual(0);
      expect(lean).toBeLessThanOrEqual(Math.round(c.maxEntry * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(cap * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(spendable * 100));
      if (c.wallet < c.ticket) expect(lean).toBe(0);
    }
  });

  it("active_depth_cap_cents matches activeBandDepthCapUsd / entry sizing within its cents cap", () => {
    const cases: ReadonlyArray<{
      readonly rawCents: number;
      readonly depthCents: number;
      readonly capBps: number;
    }> = [
      { rawCents: 50_000, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 5_000, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 100_000, capBps: 0 },
      { rawCents: 50_000, depthCents: 0, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 10_000, capBps: 1_000 },
      { rawCents: 30_000, depthCents: 25_000, capBps: 1_000 },
      { rawCents: 1_234, depthCents: 99_999, capBps: 1_500 },
      { rawCents: 999_999, depthCents: 1_000_000, capBps: 10_000 },
      { rawCents: 0, depthCents: 100_000, capBps: 1_500 },
      { rawCents: 50_000, depthCents: 1, capBps: 1_500 },
    ];
    for (const c of cases) {
      const rawUsd = c.rawCents / 100;
      const depthUsd = c.depthCents / 100;
      const capUsd = activeBandDepthCapUsd(depthUsd, c.capBps / 10_000);
      const tsUsd = capUsd === null ? rawUsd : Math.min(rawUsd, capUsd);
      const lean = Number(
        runLeanNat(`K.active_depth_cap_cents(${c.rawCents}n, ${c.depthCents}n, ${c.capBps}n)`),
      );
      // TS keeps float cents; the kernel floors to whole cents.
      expect(Math.abs(lean - Math.round(tsUsd * 100))).toBeLessThanOrEqual(1);
      expect(lean).toBeLessThanOrEqual(c.rawCents);
      if (c.depthCents > 0 && c.capBps > 0) {
        expect(lean).toBeLessThanOrEqual(Math.floor((c.depthCents * c.capBps) / 10_000));
      }
      // Disabled dimensions are the identity on the raw ticket.
      if (c.capBps === 0 || c.depthCents === 0) expect(lean).toBe(c.rawCents);
    }
  });

  it("priority_fee_micro_lamports never exceeds the configured lamport cap", () => {
    const cases = [
      { cu: 200_000, max: 100_000, requested: 1_000, expected: 1_000 },
      { cu: 1_400_000, max: 100_000, requested: 10_000_000, expected: 71_428 },
      { cu: 200_000, max: 100_000, requested: 10_000_000, expected: 500_000 },
      { cu: 200_000, max: 100_000, requested: 0, expected: 0 },
      { cu: 0, max: 100_000, requested: 1_000, expected: 0 },
      { cu: 200_000, max: 0, requested: 1_000, expected: 0 },
      { cu: 1_000_000, max: 1, requested: 5, expected: 1 },
      { cu: 5, max: 1_000_000_000, requested: 1, expected: 1 },
      { cu: 100_000, max: 100_000, requested: 4_000, expected: 4_000 },
    ] as const;
    for (const c of cases) {
      const lean = Number(
        runLeanNat(`K.priority_fee_micro_lamports(${c.cu}n, ${c.max}n, ${c.requested}n)`),
      );
      expect(lean).toBe(c.expected);
      expect(lean).toBeLessThanOrEqual(c.requested);
      // Hard cap: the implied worst-case transaction fee never exceeds maxFee.
      const worstLamports = Number(runLeanNat(`K.priority_fee_lamports(${c.cu}n, ${lean}n)`));
      expect(BigInt(worstLamports)).toBeLessThanOrEqual(BigInt(c.max));
      expect((BigInt(lean) * BigInt(c.cu)) / 1_000_000n).toBeLessThanOrEqual(BigInt(c.max));
      if (c.requested === 0 || c.cu === 0 || c.max === 0) expect(lean).toBe(0);
    }
    // A priority estimate far above the cap clamps, never overshoots.
    expect(Number(runLeanNat("K.priority_fee_lamports(1400000n, 71428n)"))).toBe(99_999);
  });

  it("compound headroom/target never exceed the per-pool allocation cap", () => {
    const cases = [
      { portfolio: 1000, pct: 0.4, exposure: 100 },
      { portfolio: 1000, pct: 0.4, exposure: 400 },
      { portfolio: 1000, pct: 0.4, exposure: 5000 },
      { portfolio: 0, pct: 0.4, exposure: 0 },
      { portfolio: 1000, pct: 0, exposure: 100 },
      { portfolio: 1000, pct: 0.25, exposure: -5 },
      { portfolio: 250, pct: 0.2, exposure: 0 },
    ] as const;
    for (const c of cases) {
      const ts = compoundAllocationHeadroomUsd({
        portfolioValueUsd: c.portfolio,
        maxPerPoolAllocationPct: c.pct,
        poolExposureUsd: c.exposure,
      });
      const guardsOk = c.portfolio > 0 && c.pct > 0;
      const lean = Number(
        runLeanNat(
          `K.compound_headroom_c(${boolLit(guardsOk)}, ${cents(c.portfolio)}, ${Math.round(c.pct * 10_000)}n, ${cents(Math.max(0, c.exposure))})`,
        ),
      );
      expect(lean).toBe(Math.round(ts * 100));
      const capCents = (Math.round(c.portfolio * 100) * Math.round(c.pct * 10_000)) / 10_000;
      expect(BigInt(lean)).toBeLessThanOrEqual(BigInt(Math.round(capCents)));
    }
    const feeCases = [
      [5, 3],
      [3, 5],
      [0, 5],
      [5, 0],
      [2.5, 10],
    ] as const;
    for (const [fees, headroom] of feeCases) {
      const ts = resolveCompoundTargetUsd({ netFeesUsd: fees, headroomUsd: headroom });
      const lean = Number(runLeanNat(`K.compound_target_c(${cents(fees)}, ${cents(headroom)})`));
      expect(lean).toBe(Math.round(ts * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(headroom * 100));
      expect(lean).toBeLessThanOrEqual(Math.round(fees * 100));
    }
    // A top-up derived from the headroom never breaches the cap.
    expect(Number(runLeanNat("K.compound_target_c(5000n, 3000n)"))).toBe(3000);
  });

  it("liquid_fee_cash_c conserves claimed fees without double-crediting compounds", () => {
    // TS mirror of the private paperLiquidFeesUsd (engine/program.ts):
    // max(0, cumulativeFeesClaimedUsd - paperCompoundedFeesUsd).
    const tsLiquid = (claimed: number, compounded: number): number =>
      Math.max(claimed - compounded, 0);
    const cases = [
      [10, 0],
      [10, 4],
      [10, 10],
      [10, 15],
      [0, 0],
      [0, 5],
      [2.5, 0.5],
    ] as const;
    for (const [claimed, compounded] of cases) {
      const lean = Number(
        runLeanNat(`K.liquid_fee_cash_c(${cents(claimed)}, ${cents(compounded)})`),
      );
      expect(lean).toBe(Math.round(tsLiquid(claimed, compounded) * 100));
      // Conservation: liquid cash + the capped compounded share == claimed.
      expect(lean + Math.round(Math.min(compounded, claimed) * 100)).toBe(
        Math.round(claimed * 100),
      );
    }
    expect(Number(runLeanNat("K.liquid_fee_cash_c(1000n, 1000n)"))).toBe(0);
    expect(Number(runLeanNat("K.liquid_fee_cash_c(500n, 900n)"))).toBe(0);
  });

  it("decompose_net_c matches decomposePnl's 4-part invariant", () => {
    const vectors = [
      { gross: 12, il: -4, slippage: 1.5, gas: 0.5 },
      { gross: 0, il: 0, slippage: 0, gas: 0 },
      { gross: 100, il: -250, slippage: 3.25, gas: 1.75 },
      { gross: 7.77, il: 2.23, slippage: 0, gas: 0 },
      { gross: 0.5, il: -0.25, slippage: 0.1, gas: 0.05 },
    ] as const;
    for (const v of vectors) {
      const ts = decomposePnl({
        grossFeesUsd: v.gross,
        ilAndLvrUsd: v.il,
        slippageAndShortfallUsd: v.slippage,
        gasAndRentUsd: v.gas,
      });
      expect(pnlDecompositionInvariantHolds(ts)).toBe(true);
      const lean = Number(
        runLeanText(
          `K.decompose_net_c(${cents(v.gross)}, ${cents(v.il)}, ${cents(v.slippage)}, ${cents(v.gas)})`,
        ),
      );
      expect(lean).toBe(Math.round(ts.netPnlUsd * 100));
      expect(lean).toBe(Math.round((v.gross + v.il - v.slippage - v.gas) * 100));
    }
    // Componentwise additivity, mirroring sumPnlDecompositions.
    const a = { gross: 3, il: -1, slippage: 0.25, gas: 0.5 };
    const b = { gross: 2, il: -0.5, slippage: 0.75, gas: 0.25 };
    const summed = sumPnlDecompositions([
      decomposePnl({
        grossFeesUsd: a.gross,
        ilAndLvrUsd: a.il,
        slippageAndShortfallUsd: a.slippage,
        gasAndRentUsd: a.gas,
      }),
      decomposePnl({
        grossFeesUsd: b.gross,
        ilAndLvrUsd: b.il,
        slippageAndShortfallUsd: b.slippage,
        gasAndRentUsd: b.gas,
      }),
    ]);
    const leanSum = Number(
      runLeanText(
        `K.decompose_net_c(${cents(a.gross + b.gross)}, ${cents(a.il + b.il)}, ${cents(a.slippage + b.slippage)}, ${cents(a.gas + b.gas)})`,
      ),
    );
    expect(leanSum).toBe(Math.round(summed.netPnlUsd * 100));
    const partsSum =
      Number(
        runLeanText(
          `K.decompose_net_c(${cents(a.gross)}, ${cents(a.il)}, ${cents(a.slippage)}, ${cents(a.gas)})`,
        ),
      ) +
      Number(
        runLeanText(
          `K.decompose_net_c(${cents(b.gross)}, ${cents(b.il)}, ${cents(b.slippage)}, ${cents(b.gas)})`,
        ),
      );
    expect(leanSum).toBe(partsSum);
  });

  it("B1 rebalance rebase conserves equity and never mints capital", () => {
    const vectors = [
      { size: 1000, lp: 900, cost: 1 },
      { size: 900, lp: 900, cost: 0.5 },
      { size: 500, lp: 700, cost: 0.25 },
      { size: 1000, lp: 100, cost: 2 },
      { size: 1000, lp: 0, cost: 5 },
    ] as const;
    let pre = 10_000;
    for (const v of vectors) {
      const ts = rebaseAfterEconomicRebalance({
        positionSizeUsd: v.size,
        lpValueUsd: v.lp,
        costUsd: v.cost,
      });
      const leanNew = Number(
        runLeanNat(`K.rebalance_new_size_c(${cents(v.lp)}, ${cents(v.cost)})`),
      );
      const leanDelta = Number(
        runLeanText(
          `K.rebalance_equity_delta_c(${cents(v.size)}, ${cents(v.lp)}, ${cents(v.cost)})`,
        ),
      );
      const leanPost = Number(
        runLeanText(
          `K.rebalance_post_equity_c(${cents(pre)}, ${cents(v.size)}, ${cents(v.lp)}, ${cents(v.cost)})`,
        ),
      );
      expect(leanNew).toBe(Math.round(ts.newPositionSizeUsd * 100));
      expect(leanDelta).toBe(Math.round(ts.equityDeltaUsd * 100));
      expect(leanPost).toBe(Math.round((pre + ts.equityDeltaUsd) * 100));
      // B1: postEquity = preEquity + markDelta − cost ≤ preEquity + markDelta.
      expect(leanPost).toBeLessThanOrEqual(
        Math.round(pre * 100) + Math.round(ts.markDeltaUsd * 100),
      );
      if (v.lp <= v.size) expect(leanPost).toBeLessThanOrEqual(Math.round(pre * 100));
      if (v.lp === v.size) expect(leanDelta).toBe(-Math.round(v.cost * 100));
      pre += ts.equityDeltaUsd;
    }
    // Two consecutive −10% rebalances compound the loss instead of erasing it.
    expect(Number(runLeanText("K.rebalance_post_equity_c(989950n, 89950n, 80910n, 45n)"))).toBe(
      980865,
    );
  });

  it("token2022 screen rejects every forbidden extension (fail-closed)", () => {
    const owner = TOKEN_2022_PROGRAM_ID;
    const authority = new PublicKey(Uint8Array.from({ length: 32 }, () => 8));
    const fixtures: ReadonlyArray<{
      readonly name: string;
      readonly bytes: Buffer;
      readonly forbidden: boolean;
      readonly feeConfigOptIn?: boolean;
    }> = [
      {
        name: "PermanentDelegate",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
            data: permanentDelegateData(PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "NonTransferable",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.NonTransferable, data: nonTransferableData() },
        ]),
        forbidden: true,
      },
      {
        name: "DefaultAccountState(Frozen)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.DefaultAccountState, data: defaultAccountStateData(2) },
        ]),
        forbidden: true,
      },
      {
        name: "TransferHook",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferHook,
            data: transferHookData(PublicKey.default, PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "PausableConfig(paused)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PausableConfig,
            data: pausableConfigData(PublicKey.default, true),
          },
        ]),
        forbidden: true,
      },
      {
        name: "PausableConfig(authority)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.PausableConfig,
            data: pausableConfigData(authority, false),
          },
        ]),
        forbidden: true,
      },
      {
        name: "TransferFeeConfig(fee)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
            data: transferFeeConfigData({ newerBps: 100, newerMaxFee: 1_000_000n }),
          },
        ]),
        forbidden: true,
        feeConfigOptIn: true,
      },
      {
        name: "TransferFeeConfig(live authority)",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
            data: transferFeeConfigData({ configAuthority: authority }),
          },
        ]),
        forbidden: true,
        feeConfigOptIn: true,
      },
      {
        name: "ConfidentialTransferMint",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint,
            data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint),
          },
        ]),
        forbidden: true,
      },
      {
        name: "MintCloseAuthority",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.MintCloseAuthority,
            data: mintCloseAuthorityData(PublicKey.default),
          },
        ]),
        forbidden: true,
      },
      {
        name: "unknown TLV type",
        bytes: token2022MintBytes([{ type: 99, data: Buffer.alloc(0) }]),
        forbidden: true,
      },
      {
        name: "benign DefaultAccountState(Initialized)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.DefaultAccountState, data: defaultAccountStateData(1) },
        ]),
        forbidden: false,
      },
      {
        name: "benign TransferFeeConfig(no fee)",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig, data: transferFeeConfigData() },
        ]),
        forbidden: false,
      },
      {
        name: "benign MetadataPointer",
        bytes: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.MetadataPointer,
            data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.MetadataPointer),
          },
        ]),
        forbidden: false,
      },
      {
        name: "benign TokenMetadata",
        bytes: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.TokenMetadata, data: Buffer.alloc(16) },
        ]),
        forbidden: false,
      },
      { name: "benign empty stream", bytes: token2022MintBytes([]), forbidden: false },
      { name: "benign bare header", bytes: plainMintHeader(), forbidden: false },
    ];
    const entryArgs = (entries: ReadonlyArray<{ kind: number; configUnsafe: boolean }>): string[] =>
      entries.flatMap((e) => [`${e.kind}n`, boolLit(e.configUnsafe)]);
    // The TypeScript `screenToken2022Mint` predicate was retired in Phase 4
    // batch 14; these vectors pin the frozen fixture law
    // (`native/blood/fixtures/token2022-cases.json`) against the Lean twin.
    for (const f of fixtures) {
      expect(decodeToken2022Mint({ owner, data: f.bytes }).decodable).toBe(true);
      const entries = decodeToken2022Entries(f.bytes);
      const baseArgs = [boolLit(false), ...entryArgs(entries)];
      const leanRejects = runLeanBool(`K.token2022_tlv_rejects(${baseArgs.join(", ")})`);
      const leanSafe = runLeanBool(
        `K.token2022_screen_safe(${boolLit(true)}, ${baseArgs.join(", ")})`,
      );
      expect(leanRejects).toBe(f.forbidden);
      expect(leanSafe).toBe(!f.forbidden);
      const allowArgs = [boolLit(true), ...entryArgs(entries)];
      const expectedAllowSafe = f.feeConfigOptIn === true ? true : !f.forbidden;
      expect(
        runLeanBool(`K.token2022_screen_safe(${boolLit(true)}, ${allowArgs.join(", ")})`),
      ).toBe(expectedAllowSafe);
    }
    // Undecodable raw accounts fail closed in both.
    expect(decodeToken2022Mint({ owner, data: Buffer.alloc(12) }).terminal?.safe).toBe(false);
    expect(runLeanBool("K.token2022_screen_safe(False{}, False{})")).toBe(false);
  });
});

// ── DLMM Pro paper-only scheduled-fee lane parity ───────────────────────────
// Real TS sources of truth: expectedAverageFeePct / feePctAt
// (engine/pool-kind.ts) against dlmm_pro_period_fee / dlmm_pro_avg_fee, and
// evaluateDlmmProPaperLane (engine/dlmm-pro-paper-service.ts) against
// dlmm_pro_access_open / dlmm_pro_candidate_admitted. Covers activation
// boundaries (pre-activation rejects), floor/ceiling bounds + monotonicity
// across horizons beyond the decay floor, unknown/tripped breaker fail-closed,
// and nowMs evaluation of a cached decaying-fee observation.
describeIf("lean parity dlmm pro paper lane", () => {
  const dpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const DP_NOW = 2_000_000;
  const DP_SCHEDULE: FeeSchedule = {
    mode: "time_linear",
    cliffFeePct: 10,
    floorFeePct: 1,
    periodSeconds: 10,
    decayPerPeriodPct: 1.5,
  };
  const dpConfig = (overrides: Partial<DlmmProPaperConfig> = {}): DlmmProPaperConfig => ({
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 1,
    refreshIntervalMs: 10_000,
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    rangeHalfWidthPct: 0.15,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 12 * 3_600_000,
    holdHorizonMs: 12 * 3_600_000,
    ...overrides,
  });

  function dpObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
    return {
      protocol: "dlmm-pro",
      venue: "meteora-dlmm-pro",
      poolAddress: "DlmmProParityPool111111111111111111111111",
      pairName: "SOL/USDC",
      tokenX: {
        mint: "So11111111111111111111111111111111111111112",
        symbol: "SOL",
        decimals: 9,
      },
      tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
      priceNative: 100,
      currentTick: 0,
      tickSpacing: 4,
      spacingBps: 4,
      tvlUsd: 500_000,
      volume24hUsd: 100_000,
      fees24hUsd: 500,
      feeSchedule: { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 },
      activationTimeMs: DP_NOW - 60_000,
      isActive: true,
      circuitBreakerTripped: false,
      actionsDisabled: false,
      poolEnterEligibility: { eligible: true, reasons: [] },
      supportsNativeLimitOrders: true,
      feePctNow: 1,
      expectedAverageFeePct: 1,
      expectedFeeAprPct: 73,
      expectedFees24hUsd: 1_000,
      tokenXPriceUsd: 100,
      tokenYPriceUsd: 1,
      poolCreatedAtMs: DP_NOW - 96 * 3_600_000,
      poolAgeHours: 96,
      observedAt: DP_NOW - 30_000,
      holdHorizonMs: 12 * 3_600_000,
      statsSource: "dlmm-pro-api",
      warnings: [],
      ...overrides,
    };
  }

  function dpFinitePositive(value: number | null | undefined): boolean {
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
  }

  function dpFiniteNonNegative(value: number | null): boolean {
    return value !== null && Number.isFinite(value) && value >= 0;
  }

  function dpScaledNat(value: number | null, scale: number): string {
    if (value === null || !Number.isFinite(value) || value < 0) return "0n";
    return `${Math.round(value * scale)}n`;
  }

  function dpTickKnown(observation: DlmmProPoolObservation): boolean {
    return (
      dpFinitePositive(observation.tickSpacing) &&
      observation.currentTick !== null &&
      Number.isSafeInteger(observation.currentTick) &&
      observation.tokenX.decimals !== null &&
      observation.tokenY.decimals !== null
    );
  }

  function dpExpectedFeeApr(
    observation: DlmmProPoolObservation,
    config: DlmmProPaperConfig,
    now: number,
  ): number | null {
    const average =
      observation.feeSchedule === null
        ? null
        : expectedAverageFeePctFromNow(
            observation.feeSchedule,
            observation.activationTimeMs,
            now,
            config.holdHorizonMs,
          );
    if (average === null || observation.volume24hUsd === null) return null;
    const fees = (average / 100) * observation.volume24hUsd;
    if (!Number.isFinite(fees) || fees < 0) return null;
    return feeAprPctFrom24h(fees, observation.tvlUsd);
  }

  function dpCandidateLean(
    observation: DlmmProPoolObservation,
    config: DlmmProPaperConfig,
    now: number,
  ): boolean {
    const feeApr = dpExpectedFeeApr(observation, config, now);
    const args = [
      dpBool(observation.venue === "meteora-dlmm-pro"),
      dpBool(dpFinitePositive(observation.priceNative)),
      dpBool(dpTickKnown(observation)),
      dpBool(observation.feeSchedule !== null),
      dpBool(observation.isActive === true),
      dpBool(observation.poolEnterEligibility.eligible === true),
      dpBool(observation.activationTimeMs !== null),
      dpBool(observation.circuitBreakerTripped !== null),
      dpBool(observation.circuitBreakerTripped === true),
      dpBool(observation.actionsDisabled !== null),
      dpBool(observation.actionsDisabled === true),
      dpBool(dpFiniteNonNegative(observation.tvlUsd)),
      dpBool(dpFinitePositive(observation.volume24hUsd)),
      dpBool(dpFiniteNonNegative(feeApr)),
      dpBool(dpFiniteNonNegative(observation.poolAgeHours)),
      `${now}n`,
      dpScaledNat(observation.activationTimeMs, 1),
      dpScaledNat(observation.tvlUsd, 100),
      dpScaledNat(feeApr, 100),
      dpScaledNat(observation.poolAgeHours, 100),
      `${Math.round(config.minTvlUsd * 100)}n`,
      `${Math.round(config.minFeeAprPct * 100)}n`,
      `${Math.round(config.minPoolAgeHours * 100)}n`,
    ].join(", ");
    return runLeanBool(`K.dlmm_pro_candidate_admitted(${args})`);
  }

  it("lane gate runs iff enabled AND paper trading", () => {
    for (const [enabled, paper] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(runLeanBool(`K.dlmm_pro_paper_runs(${dpBool(enabled)}, ${dpBool(paper)})`)).toBe(
        enabled && paper,
      );
    }
  });

  it("linear scheduled fee parity: floor/ceiling bounds and monotone horizons beyond the floor", () => {
    const cliffC = 1000;
    const floorC = 100;
    const decayC = 150;
    let previous: bigint | null = null;
    for (const periods of [0, 1, 2, 3, 4, 5, 6, 10, 20]) {
      const leanAvg = runLeanNat(
        `K.dlmm_pro_avg_fee(${cliffC}n, ${floorC}n, ${decayC}n, ${periods}n)`,
      );
      const tsAvg =
        periods === 0
          ? 10
          : (expectedAverageFeePct(DP_SCHEDULE, periods * DP_SCHEDULE.periodSeconds!) ??
            Number.NaN);
      expect(Number(leanAvg)).toBe(Math.floor(tsAvg * 100 + 1e-9));
      expect(leanAvg).toBeGreaterThanOrEqual(BigInt(floorC));
      expect(leanAvg).toBeLessThanOrEqual(BigInt(cliffC));
      if (previous !== null) expect(leanAvg).toBeLessThanOrEqual(previous);
      previous = leanAvg;
    }
    for (let k = 0; k <= 12; k += 1) {
      const leanFee = runLeanNat(
        `K.dlmm_pro_period_fee(${cliffC}n, ${floorC}n, ${decayC}n, ${k}n)`,
      );
      const tsFee = feePctAt(DP_SCHEDULE, k * DP_SCHEDULE.periodSeconds!) ?? Number.NaN;
      expect(Number(leanFee)).toBe(Math.round(tsFee * 100));
      expect(leanFee).toBeGreaterThanOrEqual(BigInt(floorC));
      expect(leanFee).toBeLessThanOrEqual(BigInt(cliffC));
    }
    // Past the decay floor (kFloor = ceil(9 / 1.5) = 6 periods) the fee is
    // stable at the floor forever.
    expect(runLeanNat("K.dlmm_pro_period_fee(1000n, 100n, 150n, 10n)")).toBe(100n);
    expect(runLeanNat("K.dlmm_pro_period_fee(1000n, 100n, 150n, 100n)")).toBe(100n);
  });

  it("activation boundary and fail-closed access/breaker parity with the frozen clmm-paper admission fixture", () => {
    const vectors: ReadonlyArray<{
      readonly name: string;
      readonly observation: DlmmProPoolObservation;
      readonly now?: number;
      readonly config?: Partial<DlmmProPaperConfig>;
      readonly expected: boolean;
    }> = [
      { name: "healthy fixed schedule", observation: dpObservation(), expected: true },
      {
        name: "activation exactly now",
        observation: dpObservation({ activationTimeMs: DP_NOW }),
        expected: true,
      },
      {
        name: "pre-activation rejects",
        observation: dpObservation({
          activationTimeMs: DP_NOW + 1,
          feeSchedule: DP_SCHEDULE,
        }),
        expected: false,
      },
      {
        name: "unknown activation rejects",
        observation: dpObservation({ activationTimeMs: null, feeSchedule: DP_SCHEDULE }),
        expected: false,
      },
      {
        name: "inactive rejects",
        observation: dpObservation({ isActive: false }),
        expected: false,
      },
      {
        name: "isActive unknown rejects",
        observation: dpObservation({ isActive: null }),
        expected: false,
      },
      {
        name: "eligibility false rejects",
        observation: dpObservation({
          poolEnterEligibility: { eligible: false, reasons: ["deposits not confirmed open"] },
        }),
        expected: false,
      },
      {
        name: "breaker tripped rejects",
        observation: dpObservation({
          circuitBreakerTripped: true,
          poolEnterEligibility: { eligible: false, reasons: ["circuit breaker"] },
        }),
        expected: false,
      },
      {
        name: "breaker unknown rejects",
        observation: dpObservation({ circuitBreakerTripped: null }),
        expected: false,
      },
      {
        name: "actions disabled rejects",
        observation: dpObservation({ actionsDisabled: true }),
        expected: false,
      },
      {
        name: "actions unknown rejects",
        observation: dpObservation({ actionsDisabled: null }),
        expected: false,
      },
      {
        name: "TVL below floor rejects",
        observation: dpObservation({ tvlUsd: 19_999 }),
        expected: false,
      },
      {
        name: "TVL unknown rejects",
        observation: dpObservation({ tvlUsd: null }),
        expected: false,
      },
      {
        name: "age below floor rejects",
        observation: dpObservation({ poolAgeHours: 1 }),
        expected: false,
      },
      {
        name: "age unknown rejects",
        observation: dpObservation({ poolAgeHours: null }),
        expected: false,
      },
      {
        name: "volume zero rejects",
        observation: dpObservation({ volume24hUsd: 0 }),
        expected: false,
      },
      {
        name: "price unknown rejects",
        observation: dpObservation({ priceNative: null }),
        expected: false,
      },
      {
        name: "tick spacing unknown rejects",
        observation: dpObservation({ tickSpacing: null }),
        expected: false,
      },
      {
        name: "fee schedule missing rejects",
        observation: dpObservation({ feeSchedule: null }),
        expected: false,
      },
      {
        name: "decimals unknown rejects",
        observation: dpObservation({
          tokenX: {
            mint: "So11111111111111111111111111111111111111112",
            symbol: "SOL",
            decimals: null,
          },
        }),
        expected: false,
      },
      {
        name: "fee APR below floor rejects",
        observation: dpObservation({
          tvlUsd: 500_000,
          volume24hUsd: 1_000,
          activationTimeMs: DP_NOW - 60_000,
        }),
        expected: false,
      },
      {
        // 30s-old cached decaying observation evaluates via nowMs: the stale
        // observation-time average clears 300% APR but the nowMs average does not.
        name: "cached decaying observation evaluates at nowMs",
        observation: dpObservation({
          feeSchedule: DP_SCHEDULE,
          activationTimeMs: DP_NOW - 30_000,
          observedAt: DP_NOW - 30_000,
          holdHorizonMs: 60_000,
        }),
        now: DP_NOW,
        config: { holdHorizonMs: 60_000, minFeeAprPct: 300 },
        expected: false,
      },
    ];
    for (const vector of vectors) {
      const config = dpConfig(vector.config);
      const now = vector.now ?? DP_NOW;
      expect(dpCandidateLean(vector.observation, config, now), vector.name).toBe(vector.expected);
    }
    // Explicit activation pre-boundary assertion (independent of schedule).
    // The Lean candidate kernel rejects strictly before activation.
    expect(
      runLeanBool(
        "K.dlmm_pro_candidate_admitted(True{}, True{}, True{}, True{}, True{}, True{}, True{}, True{}, False{}, True{}, False{}, True{}, True{}, True{}, True{}, 99n, 100n, 30000n, 9000n, 2400n, 20000n, 5000n, 2400n)",
      ),
    ).toBe(false);
    // Unknown activation rejects in the standalone activation kernel.
    expect(runLeanBool("K.dlmm_pro_activation_ready(False{}, 100n, 50n)")).toBe(false);
    // Unknown/tripped breaker rejects in the standalone access kernel.
    expect(
      runLeanBool(
        "K.dlmm_pro_access_open(True{}, True{}, True{}, False{}, False{}, True{}, False{}, 10n, 5n)",
      ),
    ).toBe(false);
    expect(
      runLeanBool(
        "K.dlmm_pro_access_open(True{}, True{}, True{}, True{}, True{}, True{}, False{}, 10n, 5n)",
      ),
    ).toBe(false);
  });
});

describeIf("lean parity clmm-paper dlmm pro admission", () => {
  const lpBool = (b: boolean): string => (b ? "True{}" : "False{}");
  const readClmmPaperFixture = (): {
    readonly dlmm_pro_candidates: ReadonlyArray<{
      readonly name: string;
      readonly expected_admitted: boolean;
    }>;
  } => {
    // SAFETY: the committed clmm-paper fixture schema matches the rows read here.
    const parsed = JSON.parse(
      readFileSync(
        new URL("../native/blood/fixtures/clmm-paper-cases.json", import.meta.url),
        "utf8",
      ),
    ) as {
      readonly dlmm_pro_candidates: ReadonlyArray<{
        readonly name: string;
        readonly expected_admitted: boolean;
      }>;
    };
    return parsed;
  };

  function clmmDlmmProLean(vector: (typeof DLMM_PRO_CANDIDATE_VECTORS)[number]): boolean {
    const p = projectDlmmProCandidateKernel(vector.observation, vector.config, vector.now);
    const args = [
      "2n",
      lpBool(p.is_venue),
      lpBool(p.price_pos),
      lpBool(p.tick_pos),
      lpBool(p.tick_int),
      lpBool(p.decimals_known),
      lpBool(p.schedule_known),
      lpBool(p.is_active),
      lpBool(p.eligible),
      lpBool(p.activation_known),
      lpBool(p.breaker_clear),
      lpBool(p.actions_clear),
      lpBool(p.safe),
      lpBool(p.tvl_known),
      lpBool(p.volume_pos),
      lpBool(p.fee_apr_known),
      lpBool(p.age_known),
      lpBool(p.sol_quote),
      lpBool(p.sol_quote_only),
      lpBool(p.volume30m_known),
      lpBool(p.fee_tvl30m_known),
      lpBool(p.fee_tvl1h_known),
      lpBool(p.base_fee_known),
      lpBool(p.launchpad_present),
      lpBool(p.require_launchpad),
      lpBool(p.has_fee_scheduler),
      lpBool(p.require_fee_scheduler),
      `${p.tvl_cents}n`,
      `${p.fee_apr_hundredths}n`,
      `${p.age_seconds}n`,
      `${p.volume30m_cents}n`,
      `${p.fee_tvl30m_ppm}n`,
      `${p.fee_tvl1h_ppm}n`,
      `${p.base_fee_ppm}n`,
      `${p.now_ms}n`,
      `${p.activation_ms}n`,
      `${p.min_tvl_cents}n`,
      `${p.min_fee_apr_hundredths}n`,
      `${p.min_pool_age_seconds}n`,
      `${p.max_pool_age_seconds}n`,
      `${p.min_volume30m_cents}n`,
      `${p.min_fee_tvl30m_ppm}n`,
      `${p.min_fee_tvl1h_ppm}n`,
      `${p.min_base_fee_ppm}n`,
    ].join(", ");
    return runLeanBool(`K.clmm_dlmm_pro_candidate_admitted(${args})`);
  }

  it("candidate admission matches the frozen clmm-paper fixture across the filter matrix", () => {
    const fixture = readClmmPaperFixture();
    for (const vector of DLMM_PRO_CANDIDATE_VECTORS) {
      const row = fixture.dlmm_pro_candidates.find((candidate) => candidate.name === vector.name);
      expect(row, vector.name).toBeDefined();
      expect(clmmDlmmProLean(vector), vector.name).toBe(row?.expected_admitted);
    }
  });

  it("max-hold timebox boundary matches the TS comparison", () => {
    for (const vector of DLMM_PRO_MAX_HOLD_VECTORS) {
      const lean = runLeanBool(`K.dlmm_pro_timebox_hit(${vector.ageMs}n, ${vector.maxHoldMs}n)`);
      expect(lean, vector.name).toBe(vector.maxHoldMs <= vector.ageMs);
    }
  });
});

describeIf("lean parity version policy #499 (enter-only halt)", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 2_000_000_000_000;
  const ACTION_CODES: ReadonlyArray<readonly [number, string]> = [
    [1, "ENTER"],
    [2, "EXIT"],
    [3, "REBALANCE"],
    [4, "HOLD"],
    [5, "SETTLEMENT"],
    [6, "CLAIM"],
    [7, "RECONCILE"],
    [8, "CLOSE"],
    [9, "UNKNOWN_ACTION"],
  ];

  function policyFor(inGrace: boolean): string {
    return JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      minSupported: "2.0.0",
      recommended: "2.1.0",
      graceDays: inGrace ? 1 : 0,
      publishedAt: new Date(NOW - 1_000).toISOString(),
    });
  }

  function evaluationInput(state: {
    readonly enabled: boolean;
    readonly override: boolean;
    readonly valid: boolean;
    readonly fresh: boolean;
    readonly verified: boolean;
    readonly inGrace: boolean;
    readonly versionBelow: boolean;
  }): EvaluateVersionPolicyInput {
    return {
      currentVersion: state.versionBelow ? "1.0.0" : "2.0.0",
      nowMs: NOW,
      enabled: state.enabled,
      override: state.override,
      raw: state.valid ? policyFor(state.inGrace) : "{not-valid-json",
      signature: null,
      cachedAtMs: state.fresh ? NOW : NOW - 300_000_000,
      firstObservedAtMs: NOW,
      cacheMaxAgeMs: 259_200_000,
      requireSignature: !state.verified,
      publicKeyPem: "",
      forceHalt: null,
    };
  }

  it("versionPolicyBlocksAction matches Lean for every action code and halt state", () => {
    for (const [code, action] of ACTION_CODES) {
      for (const blocksEnter of [false, true]) {
        const lean = runLeanBool(`K.versionPolicyBlocksAction(${code}n, ${boolLit(blocksEnter)})`);
        expect(lean).toBe(action === "ENTER" && blocksEnter);
      }
    }
  });

  it("versionPolicyBlocksEnter matches evaluateVersionPolicy over all 128 policy states", () => {
    for (let mask = 0; mask < 128; mask++) {
      const bit = (index: number): boolean => ((mask >> index) & 1) === 1;
      const state = {
        enabled: bit(0),
        override: bit(1),
        valid: bit(2),
        fresh: bit(3),
        verified: bit(4),
        inGrace: bit(5),
        versionBelow: bit(6),
      };
      const lean = runLeanBool(
        `K.versionPolicyBlocksEnter(${boolLit(state.enabled)}, ${boolLit(state.override)}, ${boolLit(state.valid)}, ${boolLit(state.fresh)}, ${boolLit(state.verified)}, ${boolLit(state.inGrace)}, ${boolLit(state.versionBelow)})`,
      );
      expect(evaluateVersionPolicy(evaluationInput(state)).blocksEnter, `state=${mask}`).toBe(lean);
      expect(lean).toBe(
        state.enabled &&
          !state.override &&
          state.valid &&
          state.fresh &&
          state.verified &&
          !state.inGrace &&
          state.versionBelow,
      );
    }
  });

  it("Lean non-ENTER never-blocked and halted-blocks-ENTER laws match the frozen rule", () => {
    for (const code of [2, 3, 4, 5, 6, 7, 8]) {
      expect(runLeanBool(`K.versionPolicyBlocksAction(${code}n, True{})`)).toBe(false);
    }
    expect(runLeanBool("K.versionPolicyBlocksAction(1n, True{})")).toBe(true);
    expect(
      runLeanBool(
        "K.versionPolicyBlocksEnter(True{}, False{}, True{}, True{}, True{}, False{}, True{})",
      ),
    ).toBe(true);
  });
});

describeIf("lean parity market stage posture #574", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const STAGE_CODES: ReadonlyArray<readonly [MarketStage, number]> = [
    ["unknown", 0],
    ["growth", 1],
    ["reversal", 2],
    ["thin", 3],
    ["crash", 4],
  ];
  const ACTION_CODES = { none: 0, throttle: 1, block: 2 } as const;

  it("resolveMarketStageEntryPolicy matches action, block, fee-floor and size kernels over every stage × enabled × mult", () => {
    for (const enabled of [false, true]) {
      for (const [stage, code] of STAGE_CODES) {
        for (const multBps of [100, 500, 5000, 10000, 20000, 999999]) {
          const mult = multBps / 10_000;
          const decision = resolveMarketStageEntryPolicy({
            enabled,
            stage,
            feeFloorMult: mult,
            sizeMult: mult,
          });
          const leanAction = runLeanNat(
            `K.market_stage_entry_action(${boolLit(enabled)}, ${code}n)`,
          );
          expect(ACTION_CODES[decision.action], `${enabled}/${stage}/action`).toBe(
            Number(leanAction),
          );
          const leanBlocks = runLeanBool(
            `K.market_stage_blocks_enter(${boolLit(enabled)}, ${code}n)`,
          );
          expect(decision.blockEnter, `${enabled}/${stage}/block`).toBe(leanBlocks);
          const leanFloor = runLeanNat(
            `K.market_stage_fee_floor_mult_bps(${boolLit(enabled)}, ${code}n, ${multBps}n)`,
          );
          expect(Math.round(decision.feeFloorMult * 10_000), `${enabled}/${stage}/floor`).toBe(
            Number(leanFloor),
          );
          const leanSize = runLeanNat(
            `K.market_stage_size_mult_bps(${boolLit(enabled)}, ${code}n, ${multBps}n)`,
          );
          expect(Math.round(decision.sizeMult * 10_000), `${enabled}/${stage}/size`).toBe(
            Number(leanSize),
          );
        }
      }
    }
  });

  it("Lean fail-open, crash-block and thin-throttle laws match TS", () => {
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 0n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 1n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 2n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 3n)")).toBe(false);
    expect(runLeanBool("K.market_stage_blocks_enter(True{}, 4n)")).toBe(true);
    expect(runLeanNat("K.market_stage_fee_floor_mult_bps(True{}, 3n, 20000n)")).toBe(20_000n);
    expect(runLeanNat("K.market_stage_size_mult_bps(True{}, 3n, 5000n)")).toBe(5_000n);
    expect(resolveMarketStageEntryPolicy({ enabled: false, stage: "crash" })).toEqual({
      action: "none",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "unknown" })).toEqual({
      action: "none",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
    });
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "crash" }).blockEnter).toBe(true);
    expect(resolveMarketStageEntryPolicy({ enabled: true, stage: "thin" })).toMatchObject({
      action: "throttle",
      blockEnter: false,
      feeFloorMult: 2,
      sizeMult: 0.5,
    });
  });
});

describeIf("lean parity Jupiter Swap V2 route + fail-closed verifier gates", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const actionCode = (action: ReturnType<typeof resolveJupiterV2ModeRoute>): number => {
    switch (action) {
      case "v1":
        return 0;
      case "fallback-v1":
        return 1;
      case "shadow":
        return 2;
      case "v2-live":
        return 3;
    }
  };
  const modeCode = (mode: string): number =>
    mode === "off" ? 0 : mode === "shadow" ? 1 : mode === "canary" ? 2 : mode === "live" ? 3 : 4;

  it("resolveJupiterV2ModeRoute matches jupiter_v2_route_action over the full table", () => {
    for (const mode of ["off", "shadow", "canary", "live", "unknown"]) {
      for (const quoteAvailable of [false, true]) {
        for (const verificationOk of [false, true]) {
          for (const improvesV1 of [false, true]) {
            const ts = resolveJupiterV2ModeRoute({
              mode,
              quoteAvailable,
              verificationOk,
              improvesV1,
            });
            const lean = runLeanNat(
              `K.jupiter_v2_route_action(${modeCode(mode)}n, ${boolLit(quoteAvailable)}, ${boolLit(verificationOk)}, ${boolLit(improvesV1)})`,
            );
            expect(
              Number(lean),
              `mode=${mode} available=${String(quoteAvailable)} verified=${String(verificationOk)} improves=${String(improvesV1)}`,
            ).toBe(actionCode(ts));
          }
        }
      }
    }
  });

  it("fail-closed simulation + JupiterZ RFQ gates match the Lean kernels", () => {
    const tsSimGate = (requireSimulation: boolean, complete: boolean): boolean =>
      !requireSimulation || complete;
    for (const requireSimulation of [false, true]) {
      for (const complete of [false, true]) {
        expect(
          runLeanBool(`K.jupiter_v2_sim_gate(${boolLit(requireSimulation)}, ${boolLit(complete)})`),
        ).toBe(tsSimGate(requireSimulation, complete));
      }
    }
    expect(runLeanBool("K.jupiter_v2_sim_gate(True{}, False{})")).toBe(false);
    expect(runLeanBool("K.jupiter_v2_sim_gate(True{}, True{})")).toBe(true);

    const tsRfqGate = (isJupiterz: boolean, hasOriginal: boolean): boolean =>
      !isJupiterz || hasOriginal;
    for (const isJupiterz of [false, true]) {
      for (const hasOriginal of [false, true]) {
        expect(
          runLeanBool(`K.jupiter_v2_rfq_gate(${boolLit(isJupiterz)}, ${boolLit(hasOriginal)})`),
        ).toBe(tsRfqGate(isJupiterz, hasOriginal));
      }
    }
    expect(runLeanBool("K.jupiter_v2_rfq_gate(True{}, False{})")).toBe(false);
    expect(runLeanBool("K.jupiter_v2_rfq_gate(True{}, True{})")).toBe(true);
  });
});

describeIf(
  "lean parity Jupiter Swap V2 net output, route selection, fee caps, and RFQ gates",
  () => {
    const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
    const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
    const TEST_BLOCKHASH = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
    const NOW_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
    const WALLET = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, index) => index + 1));

    const swapInstruction = (): TransactionInstruction =>
      new TransactionInstruction({
        programId: new PublicKey(JUPITER_PROGRAM_ID),
        keys: [{ pubkey: WALLET.publicKey, isSigner: true, isWritable: true }],
        data: Buffer.from([1, 2, 3, 4]),
      });

    const buildV0 = (instructions: ReadonlyArray<TransactionInstruction>): VersionedTransaction => {
      const message = new TransactionMessage({
        payerKey: WALLET.publicKey,
        recentBlockhash: TEST_BLOCKHASH,
        instructions: [...instructions],
      }).compileToV0Message();
      return new VersionedTransaction(message);
    };

    const buildV1 = (
      instructions: ReadonlyArray<TransactionInstruction>,
      transactionConfig: TransactionConfig,
    ): VersionedTransaction => {
      const legacy = new TransactionMessage({
        payerKey: WALLET.publicKey,
        recentBlockhash: TEST_BLOCKHASH,
        instructions: [...instructions],
      }).compileToLegacyMessage();
      const message = new MessageV1({
        header: legacy.header,
        staticAccountKeys: legacy.staticAccountKeys,
        recentBlockhash: legacy.recentBlockhash,
        compiledInstructions: legacy.compiledInstructions,
        transactionConfig,
      });
      return new VersionedTransaction(message);
    };

    const baseVerifyInput = (transaction: VersionedTransaction) => ({
      transaction,
      wallet: WALLET.publicKey,
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      inAmountAtomic: 1_000_000n,
      minimumOutAmountAtomic: 1_000_000n,
      maxPriorityFeeLamports: 500_000,
      maxComputeUnitPriceMicroLamports: 500_000,
      nowMs: NOW_MS,
    });

    const fnv1a64 = (bytes: Uint8Array): bigint => {
      let hash = 0xcbf29ce484222325n;
      const prime = 0x100000001b3n;
      const mask = (1n << 64n) - 1n;
      for (const byte of bytes) {
        hash = ((hash ^ BigInt(byte)) * prime) & mask;
      }
      return hash;
    };

    it("jupiter_v2_net_out matches computeJupiterV2NetOutputBreakdown netOutAtomic", () => {
      const vectors = [
        { gross: 6_666_666_667n, feeBps: 0, extra: 0n, priority: 5_000n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 500n, priority: 1_000n, landing: 500_000 },
        { gross: 10_000n, feeBps: 1, extra: 0n, priority: 0n, landing: 250_000 },
        { gross: 1_234_567n, feeBps: 25, extra: 1_000n, priority: 2_000n, landing: 750_000 },
        { gross: 0n, feeBps: 100, extra: 100n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 10_000, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 10_001, extra: 0n, priority: 0n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 20_000n, landing: 1_000_000 },
        { gross: 10_000n, feeBps: 100, extra: 0n, priority: 0n, landing: 0 },
        { gross: 10_000n, feeBps: 0, extra: 20_000n, priority: 0n, landing: 1_000_000 },
      ] as const;
      for (const v of vectors) {
        const breakdown = computeJupiterV2NetOutputBreakdown(
          {
            outAmount: v.gross,
            feeBps: v.feeBps,
            prioritizationFeeLamports: Number(v.priority),
            outputMint: SOL_MINT,
          },
          {
            priorityFeeLamports: Number(v.priority),
            landingProbability: v.landing / 1_000_000,
            extraFeeOutAtomic: v.extra,
            outputAtomicPerLamport: 1,
          },
        );
        const lean = runLeanNat(
          `K.jupiter_v2_net_out(${v.gross}n, ${v.feeBps}n, ${v.extra}n, ${v.priority}n, ${v.landing}n)`,
        );
        expect(
          lean,
          `gross=${v.gross.toString()} fee=${v.feeBps} extra=${v.extra.toString()} priority=${v.priority.toString()} landing=${v.landing}`,
        ).toBe(breakdown.netOutAtomic);
      }

      // Fee and priority-fee monotonicity (kernel laws: fee/priority increase can
      // never increase net out; tie or lower net never prefers V2).
      const feeLo = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 0n, 1000000n)");
      const feeHi = runLeanNat("K.jupiter_v2_net_out(1000000n, 250n, 0n, 0n, 1000000n)");
      expect(feeHi <= feeLo).toBe(true);
      const prioLo = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 100n, 1000000n)");
      const prioHi = runLeanNat("K.jupiter_v2_net_out(1000000n, 10n, 0n, 5000n, 1000000n)");
      expect(prioHi <= prioLo).toBe(true);
    });

    // oxlint-disable-next-line complexity -- exhaustive mode × fail-closed gate table.
    it("jupiter_v2_route_select matches compare + resolveJupiterV2ModeRoute fail-closed table", () => {
      const modeCode = (mode: string): number =>
        mode === "off"
          ? 0
          : mode === "shadow"
            ? 1
            : mode === "canary"
              ? 2
              : mode === "live"
                ? 3
                : 4;
      const actionCode = (decision: ReturnType<typeof resolveJupiterV2ModeRoute>): number => {
        switch (decision) {
          case "v1":
            return 0;
          case "fallback-v1":
            return 1;
          case "shadow":
            return 2;
          case "v2-live":
            return 3;
        }
      };
      const modes = ["off", "shadow", "canary", "live", "unknown"] as const;
      for (const mode of modes) {
        for (const quoteAvailable of [false, true]) {
          for (const verificationOk of [false, true]) {
            for (const feeKnown of [false, true]) {
              for (const expiryOk of [false, true]) {
                for (const improvesV1 of [false, true]) {
                  const baseQuote = {
                    inputMint: USDC_MINT,
                    outputMint: SOL_MINT,
                    inAmount: "1000000",
                    outAmount: improvesV1 ? "1100000" : "1000000",
                    otherAmountThreshold: "1000",
                    slippageBps: 10,
                    prioritizationFeeLamports: 0,
                    priceImpactBps: 0,
                    expireAt: expiryOk ? "2099-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z",
                  };
                  const quoteWithFee = feeKnown ? { ...baseQuote, feeBps: 0 } : baseQuote;
                  const quote = quoteAvailable ? quoteWithFee : null;
                  const verification = verificationOk
                    ? { ok: true, violations: [] }
                    : {
                        ok: false,
                        violations: [{ code: "disallowed_program", message: "test" }],
                      };
                  const comparison = compareV2AgainstV1Route(
                    quote,
                    { outAmountAtomic: 1_000_000n },
                    {
                      nowMs: NOW_MS,
                      verification,
                      maxPriorityFeeLamports: 500_000,
                      maxSlippageBps: 50,
                      maxPriceImpactBps: 100,
                    },
                  );
                  const route = resolveJupiterV2ModeRoute({
                    mode,
                    quoteAvailable,
                    verificationOk,
                    improvesV1: comparison.decision === "v2",
                  });
                  const lean = runLeanNat(
                    `K.jupiter_v2_route_select(${modeCode(mode)}n, ${boolLit(quoteAvailable)}, ${boolLit(verificationOk)}, ${boolLit(feeKnown)}, ${boolLit(expiryOk)}, ${boolLit(improvesV1)})`,
                  );
                  expect(
                    Number(lean),
                    `mode=${mode} available=${String(quoteAvailable)} verified=${String(verificationOk)} feeKnown=${String(feeKnown)} expiryOk=${String(expiryOk)} improves=${String(improvesV1)}`,
                  ).toBe(actionCode(route));
                }
              }
            }
          }
        }
      }
    });

    it("jupiter_v2_prefers_v2 matches compareV2AgainstV1Route net-output preference", () => {
      const tsPrefersV2 = (v2Net: bigint, v1Net: bigint, minImprovementBps: number): boolean => {
        const result = compareV2AgainstV1Route(
          {
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            inAmount: 1_000n,
            outAmount: v2Net,
            otherAmountThreshold: 1n,
            slippageBps: 10,
            feeBps: 0,
            prioritizationFeeLamports: 0,
            priceImpactBps: 0,
            expireAt: "2099-01-01T00:00:00.000Z",
          },
          v1Net > 0n ? { outAmountAtomic: v1Net } : { outAmountAtomic: 1n },
          {
            nowMs: NOW_MS,
            verification: { ok: true, violations: [] },
            maxPriorityFeeLamports: 500_000,
            maxSlippageBps: 50,
            maxPriceImpactBps: 100,
            minImprovementBps,
            v1PriorityFeeLamports: v1Net > 0n ? 0 : 1,
          },
        );
        return result.decision === "v2";
      };
      const vectors = [
        [1100n, 1000n, 0],
        [1100n, 1100n, 0],
        [1000n, 1100n, 0],
        [1100n, 1000n, 1000],
        [1101n, 1000n, 1000],
        [1099n, 1000n, 1000],
        [101n, 100n, 99],
        [100n, 100n, 100],
        [1n, 0n, 0],
        [100n, 0n, 0],
        [5000n, 5000n, 1],
        [1_000_001n, 1_000_000n, 0],
      ] as const;
      for (const [v2Net, v1Net, minBps] of vectors) {
        const expected = tsPrefersV2(v2Net, v1Net, minBps);
        const lean = runLeanBool(`K.jupiter_v2_prefers_v2(${v2Net}n, ${v1Net}n, ${minBps}n)`);
        expect(lean, `v2=${v2Net.toString()} v1=${v1Net.toString()} minBps=${minBps}`).toBe(
          expected,
        );
      }
    });

    it("jupiter_v2 fee-cap gates match verifyJupiterV2Transaction (V1 ComputeBudget rejection + legacy cap)", () => {
      const feeCapCodes = new Set([
        "priority_fee_exceeded",
        "compute_budget_invalid",
        "compute_unit_price_exceeded",
      ]);
      const instructionValidityCodes = new Set([
        "compute_budget_invalid",
        "compute_unit_price_exceeded",
      ]);
      const tsFeeCapOk = (result: ReturnType<typeof verifyJupiterV2Transaction>): boolean =>
        !result.violations.some((violation) => feeCapCodes.has(violation.code));

      const validConfig: TransactionConfig = {
        computeUnitLimit: 200_000,
        heapSize: null,
        loadedAccountsDataSizeLimit: null,
        priorityFee: 5_000,
      };
      const v1Vectors: ReadonlyArray<{
        readonly label: string;
        readonly instructions: ReadonlyArray<TransactionInstruction>;
        readonly config: TransactionConfig;
        readonly configFeeOk: boolean;
        readonly expectedInstructionsValid: boolean;
        readonly expectedAccepted: boolean;
      }> = [
        {
          label: "v1-valid-config",
          instructions: [swapInstruction()],
          config: validConfig,
          configFeeOk: true,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v1-priority-over-cap",
          instructions: [swapInstruction()],
          config: { ...validConfig, priorityFee: 600_000 },
          configFeeOk: false,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
        {
          label: "v1-invalid-compute-limit",
          instructions: [swapInstruction()],
          config: { ...validConfig, computeUnitLimit: 2_000_000 },
          configFeeOk: false,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v1-hostile-compute-budget-instruction",
          instructions: [
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000n }),
            swapInstruction(),
          ],
          config: { ...validConfig, priorityFee: 0 },
          configFeeOk: true,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
      ];
      for (const v of v1Vectors) {
        const hasComputeBudgetInstruction = v.instructions.some((instruction) =>
          instruction.programId.equals(ComputeBudgetProgram.programId),
        );
        const result = verifyJupiterV2Transaction({
          ...baseVerifyInput(buildV1(v.instructions, v.config)),
        });
        const actualInstructionsValid = !result.violations.some((violation) =>
          instructionValidityCodes.has(violation.code),
        );
        expect(actualInstructionsValid, `${v.label} instructionsValid`).toBe(
          v.expectedInstructionsValid,
        );
        expect(result.ok, `${v.label} accepted`).toBe(v.expectedAccepted);
        expect(tsFeeCapOk(result), `${v.label} feeCapOk`).toBe(v.expectedAccepted);
        const kernelV1 = runLeanBool(
          `K.jupiter_v2_v1_fee_cap_ok(${boolLit(v.configFeeOk)}, ${boolLit(hasComputeBudgetInstruction)})`,
        );
        expect(kernelV1, v.label).toBe(v.expectedAccepted);
        const kernelUnified = runLeanBool(
          `K.jupiter_v2_fee_cap_ok(True{}, ${boolLit(v.configFeeOk)}, ${boolLit(hasComputeBudgetInstruction)}, ${boolLit(v.expectedInstructionsValid)}, 0n, 0n, 0n)`,
        );
        expect(kernelUnified, v.label).toBe(v.expectedAccepted);
      }

      const legacyVectors: ReadonlyArray<{
        readonly label: string;
        readonly instructions: ReadonlyArray<TransactionInstruction>;
        readonly maxFeeLamports: number;
        readonly maxUnitPrice: number;
        readonly effectiveLimit: number;
        readonly maxPrice: number;
        readonly expectedInstructionsValid: boolean;
        readonly expectedAccepted: boolean;
      }> = [
        {
          label: "v0-valid",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 1_000,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v0-total-priority-fee-over-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 2_000_000,
          effectiveLimit: 1_000_000,
          maxPrice: 1_000_000,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
        {
          label: "v0-unit-price-over-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 1_000_000,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v0-duplicate-limit-instructions",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 500_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 400_000,
          maxPrice: 1_000,
          expectedInstructionsValid: false,
          expectedAccepted: false,
        },
        {
          label: "v0-exact-fee-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 100_000,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 500_000,
          expectedInstructionsValid: true,
          expectedAccepted: true,
        },
        {
          label: "v0-one-below-fee-cap",
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500_000 }),
            swapInstruction(),
          ],
          maxFeeLamports: 99_999,
          maxUnitPrice: 500_000,
          effectiveLimit: 200_000,
          maxPrice: 500_000,
          expectedInstructionsValid: true,
          expectedAccepted: false,
        },
      ];
      for (const v of legacyVectors) {
        const result = verifyJupiterV2Transaction({
          ...baseVerifyInput(buildV0(v.instructions)),
          maxPriorityFeeLamports: v.maxFeeLamports,
          maxComputeUnitPriceMicroLamports: v.maxUnitPrice,
        });
        const actualInstructionsValid = !result.violations.some((violation) =>
          instructionValidityCodes.has(violation.code),
        );
        expect(actualInstructionsValid, `${v.label} instructionsValid`).toBe(
          v.expectedInstructionsValid,
        );
        expect(result.ok, `${v.label} accepted`).toBe(v.expectedAccepted);
        expect(tsFeeCapOk(result), `${v.label} feeCapOk`).toBe(v.expectedAccepted);
        const kernelLegacy = runLeanBool(
          `K.jupiter_v2_legacy_fee_cap_ok(${boolLit(v.expectedInstructionsValid)}, ${v.effectiveLimit}n, ${v.maxPrice}n, ${v.maxFeeLamports}n)`,
        );
        expect(kernelLegacy, v.label).toBe(v.expectedAccepted);
        const kernelUnified = runLeanBool(
          `K.jupiter_v2_fee_cap_ok(False{}, True{}, False{}, ${boolLit(v.expectedInstructionsValid)}, ${v.effectiveLimit}n, ${v.maxPrice}n, ${v.maxFeeLamports}n)`,
        );
        expect(kernelUnified, v.label).toBe(v.expectedAccepted);
      }
    });

    // oxlint-disable-next-line complexity -- original/mutated × router × mode × signed matrix.
    it("jupiter_v2 RFQ immutability + submit gate match verify/assertRfqTransactionUnmodified", () => {
      const original = buildV0([swapInstruction()]);
      const originalBase64 = Buffer.from(original.serialize()).toString("base64");
      const signed = new VersionedTransaction(original.message);
      signed.sign([WALLET]);
      const mutated = buildV0([
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: WALLET.publicKey, isSigner: true, isWritable: true }],
          data: Buffer.from([9, 9, 9]),
        }),
      ]);

      expect(() => assertRfqTransactionUnmodified(originalBase64, signed)).not.toThrow();
      let thrown: unknown;
      try {
        assertRfqTransactionUnmodified(originalBase64, mutated);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(JupiterV2VerificationError);
      const thrownCodes =
        thrown instanceof JupiterV2VerificationError
          ? thrown.violations.map((violation) => violation.code)
          : [];
      expect(thrownCodes).toEqual(["rfq_transaction_modified"]);

      const originalDigest = fnv1a64(original.message.serialize());
      const signedDigest = fnv1a64(signed.message.serialize());
      const mutatedDigest = fnv1a64(mutated.message.serialize());
      expect(signedDigest).toBe(originalDigest);
      expect(mutatedDigest).not.toBe(originalDigest);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${originalDigest}n)`),
      ).toBe(true);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${signedDigest}n)`),
      ).toBe(true);
      expect(
        runLeanBool(`K.jupiter_v2_rfq_bytes_immutable(${originalDigest}n, ${mutatedDigest}n)`),
      ).toBe(false);
      expect(
        runLeanBool("K.jupiter_v2_rfq_submit_ok(3n, True{}, True{}, True{}, 111n, 222n)"),
      ).toBe(false);

      const mutatedVerify = verifyJupiterV2Transaction({
        ...baseVerifyInput(mutated),
        router: "jupiterz",
        originalOrderTransactionBase64: originalBase64,
      });
      expect(mutatedVerify.ok).toBe(false);
      expect(
        mutatedVerify.violations.some((violation) => violation.code === "rfq_transaction_modified"),
      ).toBe(true);
      const originalVerify = verifyJupiterV2Transaction({
        ...baseVerifyInput(signed),
        router: "jupiterz",
        originalOrderTransactionBase64: originalBase64,
      });
      expect(originalVerify.ok).toBe(true);

      const candidateCases: ReadonlyArray<{
        readonly label: string;
        readonly tx: VersionedTransaction;
        readonly router: string;
        readonly original: string | undefined;
        readonly requiresImmutability: boolean;
      }> = [
        {
          label: "rfq-original",
          tx: signed,
          router: "jupiterz",
          original: originalBase64,
          requiresImmutability: true,
        },
        {
          label: "rfq-mutated",
          tx: mutated,
          router: "jupiterz",
          original: originalBase64,
          requiresImmutability: true,
        },
        {
          label: "non-rfq-mutated-no-original",
          tx: mutated,
          router: "metis",
          original: undefined,
          requiresImmutability: false,
        },
        {
          label: "non-rfq-mutated-with-original",
          tx: mutated,
          router: "metis",
          original: originalBase64,
          requiresImmutability: false,
        },
        {
          label: "rfq-original-without-verification-source",
          tx: signed,
          router: "jupiterz",
          original: undefined,
          requiresImmutability: true,
        },
      ];
      const modeCode = (mode: string): number =>
        mode === "off"
          ? 0
          : mode === "shadow"
            ? 1
            : mode === "canary"
              ? 2
              : mode === "live"
                ? 3
                : 4;
      for (const c of candidateCases) {
        const verifyBase = { ...baseVerifyInput(c.tx), router: c.router };
        const verifyResult =
          c.original === undefined
            ? verifyJupiterV2Transaction(verifyBase)
            : verifyJupiterV2Transaction({
                ...verifyBase,
                originalOrderTransactionBase64: c.original,
              });
        const candidateDigest = fnv1a64(c.tx.message.serialize());
        for (const mode of ["off", "shadow", "canary", "live", "unknown"] as const) {
          for (const signedFlag of [false, true]) {
            const expected =
              mode === "live" &&
              signedFlag &&
              verifyResult.ok &&
              (!c.requiresImmutability || originalDigest === candidateDigest);
            const lean = runLeanBool(
              `K.jupiter_v2_rfq_submit_ok(${modeCode(mode)}n, ${boolLit(c.requiresImmutability)}, ${boolLit(signedFlag)}, ${boolLit(verifyResult.ok)}, ${originalDigest}n, ${candidateDigest}n)`,
            );
            expect(
              lean,
              `${c.label} mode=${mode} signed=${String(signedFlag)} verified=${String(verifyResult.ok)}`,
            ).toBe(expected);
          }
        }
      }
    });
  },
);

describeIf("lean parity marketplace config packs + copy-signal v2 (#500)", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 1_800_000_000_000;
  const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
  const FEED_ID = "sol-runner-feed";
  const keys = generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const ACTIONS = ["ENTER", "HOLD", "REBALANCE", "EXIT"] as const;
  const ACTION_CODES: Readonly<Record<(typeof ACTIONS)[number], number>> = {
    ENTER: 1,
    HOLD: 2,
    REBALANCE: 3,
    EXIT: 4,
  };
  const actionCode = (action: (typeof ACTIONS)[number] | null): number =>
    action === null ? 0 : ACTION_CODES[action];
  const payload = (overrides: Partial<CopySignalV2Payload> = {}): CopySignalV2Payload => ({
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq: 1,
    creatorHandle: "@alice",
    creatorWallet: WALLET,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    ...overrides,
  });
  const signed = (overrides: Partial<CopySignalV2Payload> = {}) =>
    signCopySignalV2(payload(overrides), keys.privateKey);

  it("copy_signal_v2_effective_cap matches compileFollowerCopySignalV2 cap scaling", async () => {
    for (const localCapUsd of [300, 500]) {
      for (const weight of [0.01, 0.25, 0.5, 1]) {
        const verdict = verifyCopySignalV2(signed({ weight }), {
          nowMs: NOW,
          publicKeyPem,
        });
        expect(verdict.ok).toBe(true);
        const candidate = await compileFollowerCopySignalV2(verdict, {
          localMaxEntrySizeUsd: localCapUsd,
          localExit: false,
          nowMs: NOW,
          publicKeyPem,
        });
        expect(candidate.action).toBe("ENTER");
        const weightBps = Math.round(weight * 10000);
        const localCapC = Math.round(localCapUsd * 100);
        const lean = runLeanNat(
          `K.copy_signal_v2_effective_cap(True{}, ${localCapC}n, ${weightBps}n)`,
        );
        expect(Number(lean), `cap=${localCapUsd} weight=${weight}`).toBe(
          Math.round(candidate.effectiveCapUsd * 100),
        );
        expect(Number(lean)).toBeLessThanOrEqual(localCapC);
      }
    }

    for (const badWeight of [0, 1.5]) {
      const candidate = await compileFollowerCopySignalV2(
        { ...signed(), weight: badWeight },
        {
          localMaxEntrySizeUsd: 500,
          localExit: false,
          nowMs: NOW,
          publicKeyPem,
        },
      );
      expect(candidate.action).toBeNull();
      expect(candidate.effectiveCapUsd).toBe(0);
      const weightBps = Math.round(badWeight * 10000);
      expect(
        Number(runLeanNat(`K.copy_signal_v2_effective_cap(True{}, 50000n, ${weightBps}n)`)),
      ).toBe(0);
    }

    const unverified = await compileFollowerCopySignalV2(
      { ...signed(), confidence: 0.5 },
      {
        localMaxEntrySizeUsd: 500,
        localExit: false,
        nowMs: NOW,
        publicKeyPem,
      },
    );
    expect(unverified.action).toBeNull();
    expect(unverified.effectiveCapUsd).toBe(0);
    expect(Number(runLeanNat("K.copy_signal_v2_effective_cap(False{}, 50000n, 5000n)"))).toBe(0);
  });

  it("copy_signal_v2_follower_action matches compileFollowerCopySignalV2 sovereignty/fail-open", async () => {
    for (const action of ACTIONS) {
      const verdict = verifyCopySignalV2(signed({ action }), {
        nowMs: NOW,
        publicKeyPem,
      });
      expect(verdict.ok).toBe(true);
      for (const localExit of [false, true]) {
        const candidate = await compileFollowerCopySignalV2(verdict, {
          localMaxEntrySizeUsd: 500,
          localExit,
          nowMs: NOW,
          publicKeyPem,
        });
        const lean = runLeanNat(
          `K.copy_signal_v2_follower_action(${boolLit(localExit)}, True{}, ${ACTION_CODES[action]}n)`,
        );
        expect(Number(lean), `localExit=${String(localExit)} action=${action}`).toBe(
          actionCode(candidate.action),
        );
        if (localExit) expect(candidate.action).toBe("EXIT");
      }
    }

    const invalidInputs: ReadonlyArray<{ label: string; input: FollowerCopySignalV2Input }> = [
      {
        label: "expired",
        input: {
          ok: true,
          envelope: signed({ observedAt: NOW - 120_000, expiresAt: NOW - 1_000 }),
        },
      },
      {
        label: "replayed",
        input: { ok: false, code: "replay_or_out_of_order", reason: "replayed" },
      },
      {
        label: "unverified",
        input: { ...signed(), confidence: 0.99 },
      },
    ];
    for (const { label, input } of invalidInputs) {
      for (const localExit of [false, true]) {
        const candidate = await compileFollowerCopySignalV2(input, {
          localMaxEntrySizeUsd: 500,
          localExit,
          nowMs: NOW,
          publicKeyPem,
        });
        const lean = runLeanNat(
          `K.copy_signal_v2_follower_action(${boolLit(localExit)}, False{}, 4n)`,
        );
        expect(Number(lean), `${label} localExit=${String(localExit)}`).toBe(
          actionCode(candidate.action),
        );
        expect(candidate.action).toBe(localExit ? "EXIT" : null);
      }
    }
  });

  it("config_pack_install_ok matches pack acceptance and forced PAPER_TRADING", () => {
    const base: Omit<ConfigPackInput, "profileToml"> = {
      packId: "sol-runner-conservative",
      version: "1.0.0",
      title: "Conservative SOL runner",
      creatorHandle: "@alice",
      minEngineVersion: "0.8.0",
      createdAt: "2026-12-20T00:00:00.000Z",
    };
    const profile = "SCAN_INTERVAL_MS = 60000\nMAX_OPEN_POSITIONS = 4\n";
    const cases = [
      {
        label: "clean",
        forbidden: false,
        nonpaper: false,
        paperFalse: false,
        profileToml: profile,
      },
      {
        label: "forbidden-key",
        forbidden: true,
        nonpaper: false,
        paperFalse: false,
        profileToml: `${profile}WALLET_PRIVATE_KEY = "secret"\n`,
      },
      {
        label: "nonpaper-token-mode",
        forbidden: false,
        nonpaper: true,
        paperFalse: false,
        profileToml: `${profile}AUTONOMOUS_TOKEN_MODE = "live"\n`,
      },
      {
        label: "paper-trading-false",
        forbidden: false,
        nonpaper: false,
        paperFalse: true,
        profileToml: `${profile}PAPER_TRADING = false\n`,
      },
    ] as const;

    for (const c of cases) {
      let accepted = false;
      let forcedPaper: string | null = null;
      try {
        const built = buildConfigPack({ ...base, profileToml: c.profileToml }, keys.privateKey);
        accepted = true;
        const installToml = preparePackInstallToml(built);
        forcedPaper = parseConfigTomlText(installToml).values.get("PAPER_TRADING") ?? null;
      } catch {
        accepted = false;
      }
      if (accepted) expect(forcedPaper, c.label).toBe("true");
      if (c.paperFalse) {
        const rawForced = parseConfigTomlText(preparePackInstallToml(c.profileToml));
        expect(rawForced.values.get("PAPER_TRADING"), c.label).toBe("true");
      }
      const lean = runLeanText(
        `K.config_pack_install_ok(${boolLit(c.forbidden)}, ${boolLit(c.nonpaper)}, ${boolLit(c.paperFalse)})`,
      );
      expect(lean, c.label).toBe(`${accepted}:true`);
    }
  });

  it("blizz_verdict_disqualifies + blizz_boost_included match the Blood kernel helpers", async () => {
    const verdictCodes: ReadonlyArray<{
      readonly label: string;
      readonly verdict: BlizzVerdictCode | null;
      readonly code: number;
    }> = [
      { label: "unknown", verdict: null, code: 0 },
      { label: "copy_small", verdict: "copy_small", code: 1 },
      { label: "copy_buys_set_stops", verdict: "copy_buys_set_stops", code: 2 },
      { label: "watch", verdict: "watch", code: 3 },
      { label: "do_not_copy", verdict: "do_not_copy", code: 4 },
      { label: "no_data", verdict: "no_data", code: 5 },
    ];
    for (const { label, verdict, code } of verdictCodes) {
      expect(runLeanBool(`K.blizz_verdict_disqualifies(${code}n)`), label).toBe(
        await isBlizzDisqualifiedKernel(verdict),
      );
      for (const allowlisted of [false, true]) {
        expect(
          runLeanBool(`K.blizz_boost_included(${boolLit(allowlisted)}, ${code}n)`),
          `${label} allowlisted=${String(allowlisted)}`,
        ).toBe(await blizzBoostIncludedKernel(allowlisted, verdict));
      }
    }
    // Kernel-side unknown codes beyond the enumerated set fail open exactly
    // like the unknown (null) verdict.
    expect(runLeanBool("K.blizz_verdict_disqualifies(99n)")).toBe(
      await isBlizzDisqualifiedKernel(null),
    );
    expect(runLeanBool("K.blizz_boost_included(True{}, 99n)")).toBe(
      await blizzBoostIncludedKernel(true, null),
    );
  });
});

describeIf("lean parity runner dip-entry lifecycle + observation-window floors", () => {
  const bool = (value: boolean): string => (value ? "True{}" : "False{}");

  it("provably_unfilled_single_sided_y matches isProvablyUnfilledSingleSidedY on fill-evidence vectors", () => {
    const vectors = [
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: false,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 1,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 1,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 4882,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 4800,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 500,
        entryY: 500,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 0,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 0,
        liveY: 0,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 0,
        liveY: 100,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 10,
        liveY: 90,
      },
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: -198,
        upper: -206,
        paper: false,
        neverRange: false,
        liveX: 0,
        liveY: 0,
      },
      // Paper ignores live holdings: paperNeverInRange is the paper proof.
      {
        entryX: 0,
        entryY: 1000,
        fees: 0,
        rewards: 0,
        active: 5000,
        upper: 4882,
        paper: true,
        neverRange: true,
        liveX: 10,
        liveY: 0,
      },
    ] as const;
    for (const v of vectors) {
      const ts = isProvablyUnfilledSingleSidedY({
        entryAmountXUsd: v.entryX / 100,
        entryAmountYUsd: v.entryY / 100,
        cumulativeFeesClaimedUsd: v.fees / 100,
        cumulativeRewardsClaimedUsd: v.rewards / 100,
        activeBinId: v.active,
        upperBinId: v.upper,
        paperTrading: v.paper,
        paperNeverInRange: v.neverRange,
        liveAmountXAtomic: BigInt(v.liveX),
        liveAmountYAtomic: BigInt(v.liveY),
      });
      const lean = runLeanBool(
        `K.provably_unfilled_single_sided_y(${v.entryX}n, ${v.entryY}n, ${v.fees}n, ${v.rewards}n, ${v.active}n, ${v.upper}n, ${bool(v.paper)}, ${bool(v.neverRange)}, ${v.liveX}n, ${v.liveY}n)`,
      );
      expect(lean, JSON.stringify(v)).toBe(ts);
    }
  });

  it("plan_chase_up_band matches planChaseUpRange on signed Int bin vectors", () => {
    const vectors = [
      { active: 5000, dip: -13, half: 5 },
      { active: -198, dip: -13, half: 5 },
      { active: -17, dip: -25, half: 4 },
      { active: 5000, dip: 0, half: 5 },
      { active: 5000, dip: 10, half: 5 },
      { active: 5000, dip: -5, half: 5 },
      { active: 5000, dip: -13, half: 0 },
      { active: 5000, dip: -13, half: -2 },
      { active: 0, dip: -1, half: 1 },
      { active: 0, dip: -2, half: 1 },
      { active: 10, dip: -100, half: 100 },
      { active: 10, dip: -101, half: 100 },
    ] as const;
    for (const v of vectors) {
      const ts = planChaseUpRange({
        activeBinId: v.active,
        dipOffsetBins: v.dip,
        halfWidthBins: v.half,
      });
      const expected = ts === null ? "none" : `${ts.newLowerBinId}:${ts.newUpperBinId}`;
      const lean = runLeanText(`K.plan_chase_up_band(${v.active}n, ${v.dip}n, ${v.half}n)`);
      expect(lean, JSON.stringify(v)).toBe(expected);
    }
  });

  it("runner_relist_action matches evaluateRunnerRelist 0/1/2 truth table", () => {
    const vectors = [
      { filled: false, paper: true, forceable: true, active: 5010, lower: 4980, upper: 5000 },
      { filled: false, paper: false, forceable: true, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: 4900, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4980, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 4990, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 5000, lower: 4980, upper: 5000 },
      { filled: true, paper: true, forceable: false, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: true, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: 5010, lower: 4980, upper: 5000 },
      { filled: true, paper: false, forceable: false, active: -198, lower: -216, upper: -206 },
      { filled: true, paper: true, forceable: false, active: -198, lower: -216, upper: -206 },
    ] as const;
    for (const v of vectors) {
      const verdict = evaluateRunnerRelist({
        filled: v.filled,
        activeBinId: v.active,
        lowerBinId: v.lower,
        upperBinId: v.upper,
        paperTrading: v.paper,
        legForceableLive: v.forceable,
      });
      const actionable = v.paper || v.forceable;
      const expectedAction = !v.filled
        ? "hold"
        : v.active < v.lower
          ? "dump"
          : v.active > v.upper
            ? actionable
              ? "relist"
              : "blocked-live"
            : "hold";
      const code = expectedAction === "relist" ? 2 : expectedAction === "dump" ? 1 : 0;
      const lean = runLeanNat(
        `K.runner_relist_action(${bool(v.filled)}, ${bool(actionable)}, ${v.active}n, ${v.lower}n, ${v.upper}n)`,
      );
      expect(verdict.action, JSON.stringify(v)).toBe(expectedAction);
      expect(Number(lean), JSON.stringify(v)).toBe(code);
    }
  });

  it("realized_tir_min_tracked_ms + net_bleed_min_age_ms match observation-window floors", () => {
    const tirVectors = [
      { scan: 60000, floor: 900000, hasOverride: false, override: 0 },
      { scan: 600000, floor: 900000, hasOverride: false, override: 43200000 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 0 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 60000 },
      { scan: 60000, floor: 900000, hasOverride: true, override: 43200000 },
      { scan: 600000, floor: 900000, hasOverride: true, override: 43200000 },
      { scan: 0, floor: 0, hasOverride: false, override: 0 },
      { scan: 1000, floor: 0, hasOverride: true, override: 2000 },
      { scan: 1000, floor: 0, hasOverride: true, override: 1000 },
    ] as const;
    for (const v of tirVectors) {
      const ts = resolveRealizedTimeInRangeMinTrackedMs({
        scanIntervalMs: v.scan,
        defaultFloorMs: v.floor,
        overrideMs: v.hasOverride ? v.override : undefined,
      });
      const lean = runLeanNat(
        `K.realized_tir_min_tracked_ms(${v.scan}n, ${v.floor}n, ${bool(v.hasOverride)}, ${v.override}n)`,
      );
      expect(Number(lean), JSON.stringify(v)).toBe(ts);
    }
    expect(DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS).toBe(900000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000 })).toBe(900000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 600000 })).toBe(3000000);
    expect(resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000, overrideMs: 0 })).toBe(
      0,
    );
    expect(
      resolveRealizedTimeInRangeMinTrackedMs({ scanIntervalMs: 60000, overrideMs: 43200000 }),
    ).toBe(900000);

    const netAgeVectors = [
      { floor: 900000, hasOverride: false, override: 0 },
      { floor: 900000, hasOverride: true, override: 0 },
      { floor: 900000, hasOverride: true, override: 60000 },
      { floor: 900000, hasOverride: true, override: 43200000 },
      { floor: 0, hasOverride: true, override: 0 },
      { floor: 1000, hasOverride: true, override: 500 },
    ] as const;
    for (const v of netAgeVectors) {
      const ts = resolveNetBleedMinAgeMs(v.hasOverride ? v.override : undefined, v.floor);
      const lean = runLeanNat(
        `K.net_bleed_min_age_ms(${v.floor}n, ${bool(v.hasOverride)}, ${v.override}n)`,
      );
      expect(Number(lean), JSON.stringify(v)).toBe(ts);
    }
    expect(DEFAULT_NET_BLEED_MIN_AGE_MS).toBe(900000);
    expect(resolveNetBleedMinAgeMs(undefined)).toBe(900000);
    expect(resolveNetBleedMinAgeMs(0)).toBe(0);
    expect(resolveNetBleedMinAgeMs(43200000)).toBe(900000);
  });

  it("systemone_promotion_ready matches the frozen systemone fixture incl. 1-vs-29 split", () => {
    for (const v of SYSTEMONE_FIXTURE.floor) {
      const lean = runLeanNat(`K.systemone_cohort_floor(${v.min_samples}n)`);
      expect(Number(lean), v.name).toBe(v.expected_floor);
    }
    for (const v of SYSTEMONE_FIXTURE.promotion) {
      const lean = runLeanBool(
        `K.systemone_promotion_ready(${v.total}n, ${v.high}n, ${v.low}n, ${v.min_samples}n, ` +
          `${bool(v.avg_lift)}, ${bool(v.high_avg_pos)}, ${bool(v.win_rate_nonneg)}, ` +
          `${bool(v.pf_lift)}, ${bool(v.calibration)}, ${bool(v.brier_beats)}, ` +
          `${bool(v.single_provider)})`,
      );
      expect(lean, v.name).toBe(v.expected_ready);
    }
  });

  it("rwa market-hours ENTER-block + EXIT kernels match evaluateRwaMarketHoursGate", () => {
    const rwaMint = "RwaMint1111111111111111111111111111111111111";
    const otherMint = "OtherMint111111111111111111111111111111111111";
    const times = [
      Date.UTC(2026, 0, 15, 15, 0), // Thu 10:00 EST → open
      Date.UTC(2026, 0, 17, 15, 0), // Sat → closed
      Date.UTC(2026, 0, 15, 20, 50), // Thu 15:50 EST → inside 15m pre-close buffer
      Date.UTC(2026, 10, 26, 15, 0), // Thanksgiving (NYSE holiday) → closed
    ] as const;
    for (const enabled of [false, true]) {
      for (const isRwa of [false, true]) {
        for (const nowMs of times) {
          for (const hasOpenPosition of [false, true]) {
            const tokenXMint = isRwa ? rwaMint : otherMint;
            const gate = evaluateRwaMarketHoursGate({
              nowMs,
              tokenXMint,
              tokenYMint: otherMint,
              rwaMints: new Set([rwaMint]),
              enabled,
              preCloseBufferMinutes: 15,
              hasOpenPosition,
            });
            const probe = evaluateRwaMarketHoursGate({
              nowMs,
              tokenXMint: rwaMint,
              tokenYMint: otherMint,
              rwaMints: new Set([rwaMint]),
              enabled: true,
              preCloseBufferMinutes: 15,
              hasOpenPosition: false,
            });
            const marketOpen = !probe.blockEnter;
            const label = JSON.stringify({ enabled, isRwa, nowMs, hasOpenPosition, marketOpen });
            expect(
              runLeanBool(
                `K.rwa_market_hours_blocks_enter(${bool(enabled)}, ${bool(isRwa)}, ${bool(marketOpen)})`,
              ),
              label,
            ).toBe(gate.blockEnter);
            expect(
              runLeanBool(
                `K.rwa_market_hours_exits(${bool(enabled)}, ${bool(isRwa)}, ${bool(marketOpen)}, ${bool(hasOpenPosition)})`,
              ),
              label,
            ).toBe(gate.recommendExit);
          }
        }
      }
    }
  });
});

// ── Anchors for previously unanchored kernels (B1/B5) ────────────────────────
// stats_source_measured/comparable and settlement_retry_state had Lean laws
// but no Main.lean dispatch and no TS parity probe, so TS-side drift was
// invisible; alloc_headroom_c was dispatched but only exercised indirectly
// through alloc_approved_c/size_gate_c composites and had no direct law.
describeIf("lean parity stats-source + settlement-retry + alloc-headroom anchors", () => {
  const anchorBool = (b: boolean): string => (b ? "True{}" : "False{}");

  // Host encoding pinned in Kernels.lean: datapi -> 1, geckoterminal -> 2,
  // every unmeasured source -> 0 (heuristic, and undefined = unknown/legacy).
  // The 0-conflation cannot drift invisibly: isMeasuredStatsSource is false
  // for both heuristic and undefined, comparability requires measured, so
  // every (0, *) pairing is false on both sides (exhaustive below).
  const statsSourceId = (source: StatsSource | undefined): number =>
    source === "datapi" ? 1 : source === "geckoterminal" ? 2 : 0;

  it("stats_source_measured/comparable match isMeasuredStatsSource + hasCompatibleMeasuredStatsSource (all pairings + invalid ids)", () => {
    const sources: ReadonlyArray<StatsSource | undefined> = [
      undefined,
      "heuristic",
      "datapi",
      "geckoterminal",
    ];
    for (const source of sources) {
      expect(
        runLeanBool(`K.stats_source_measured(${statsSourceId(source)}n)`),
        JSON.stringify(source),
      ).toBe(isMeasuredStatsSource(source));
    }
    for (const current of sources) {
      for (const reference of sources) {
        const label = JSON.stringify([current, reference]);
        expect(
          runLeanBool(
            `K.stats_source_comparable(${statsSourceId(current)}n, ${statsSourceId(reference)}n)`,
          ),
          label,
        ).toBe(
          // The kernel encodes the TAG only, so it pins the legacy/providerless
          // branch: an unrecorded producer is compared by tag alone (the
          // producer dimension is pinned by bench/stats-provider-provenance.test.ts).
          hasCompatibleMeasuredStatsSource(
            { source: current, provider: undefined },
            { source: reference, provider: undefined },
          ),
        );
      }
    }
    // Invalid ids (>2) are never emitted by the host encoding, but the kernel
    // fails closed: unmeasured and never comparable, even to itself — the
    // same verdict TS gives heuristic-vs-heuristic.
    for (const invalid of [3, 99]) {
      expect(runLeanBool(`K.stats_source_measured(${invalid}n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(${invalid}n, ${invalid}n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(${invalid}n, 1n)`)).toBe(false);
      expect(runLeanBool(`K.stats_source_comparable(1n, ${invalid}n)`)).toBe(false);
    }
  });

  it("settlement_retry_state matches retryableJob over every input combo (expiry boundary + signed prepared)", async () => {
    // Kernel labels: 0 terminal, 1 retryable, 2 prepared-no-signature.
    const statusCode = (status: SettlementJobRecord["status"]): number => {
      if (status === "terminal") return 0;
      if (status === "retryable") return 1;
      if (status === "prepared") return 2;
      throw new Error(`unexpected retryableJob status: ${status}`);
    };
    const EXPIRES_AT = 1_000_000;
    const makeJob = (
      status: SettlementJobRecord["status"],
      txSignature: string | null,
    ): SettlementJobRecord => ({
      id: "parity-job",
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      positionId: "pos-1",
      poolAddress: "pool-1",
      tokenMint: "mint-1",
      amountAtomic: "1000",
      destinationAsset: "SOL",
      status,
      attempts: 1,
      nextRetryAt: null,
      txSignature,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
      expiresAt: EXPIRES_AT,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    });
    const transientError = new Error("HTTP 429 too many requests");
    const deterministicError = new Error("insufficient funds for swap");
    expect(isTransientSettlementError(transientError)).toBe(true);
    expect(isTransientSettlementError(deterministicError)).toBe(false);

    // prepared_no_sig=true has exactly one physical realization (prepared +
    // no signature); false is realized by every other shape retryableJob
    // accepts — including a prepared job WITH a signature, which must NOT
    // take the ambiguous branch. Expiry sits on the now >= expiresAt
    // boundary (expired) vs one ms before it (not expired).
    const realizations: ReadonlyArray<{
      readonly preparedNoSig: boolean;
      readonly status: SettlementJobRecord["status"];
      readonly txSignature: string | null;
    }> = [
      { preparedNoSig: true, status: "prepared", txSignature: null },
      { preparedNoSig: false, status: "prepared", txSignature: "sig-1" },
      { preparedNoSig: false, status: "pending", txSignature: null },
      { preparedNoSig: false, status: "retryable", txSignature: null },
    ];
    for (const realization of realizations) {
      for (const transient of [false, true]) {
        for (const expired of [false, true]) {
          const now = expired ? EXPIRES_AT : EXPIRES_AT - 1;
          const result = await retryableJob(
            makeJob(realization.status, realization.txSignature),
            now,
            transient ? transientError : deterministicError,
          );
          const label = JSON.stringify({ ...realization, transient, expired });
          expect(
            runLeanNat(
              `K.settlement_retry_state(${anchorBool(realization.preparedNoSig)}, ${anchorBool(transient)}, ${anchorBool(expired)})`,
            ),
            label,
          ).toBe(BigInt(statusCode(result.status)));
        }
      }
    }
  });

  it("alloc_headroom_c matches max(cap-exposure, 0) directly incl. filled/overfilled caps", () => {
    // [capUsd, exposureUsd] — exact cents; cap<=exposure (filled/overfilled)
    // saturates to 0, zero cap saturates to 0.
    const vectors = [
      [4000, 1000],
      [4000, 3500],
      [4000, 4000],
      [4000, 4500],
      [0, 0],
      [0, 500],
      [4000, 0],
      [0.01, 0.01],
      [0.01, 0.02],
      [250.75, 100.25],
    ] as const;
    for (const [capUsd, exposureUsd] of vectors) {
      const expectedC = Math.max(Math.round(capUsd * 100) - Math.round(exposureUsd * 100), 0);
      // Direct TS anchor: at pct=1 the compound-headroom helper computes
      // Math.max(capUsd - max(exposureUsd, 0), 0) (fee-capture.ts), the same
      // formula risk-service.ts applies to perPoolCapUsd - exposureUsd.
      const tsHeadroomUsd = compoundAllocationHeadroomUsd({
        portfolioValueUsd: capUsd,
        maxPerPoolAllocationPct: 1,
        poolExposureUsd: exposureUsd,
      });
      expect(Math.round(tsHeadroomUsd * 100), JSON.stringify([capUsd, exposureUsd])).toBe(
        expectedC,
      );
      expect(
        Number(
          runLeanNat(
            `K.alloc_headroom_c(${Math.round(capUsd * 100)}n, ${Math.round(exposureUsd * 100)}n)`,
          ),
        ),
        JSON.stringify([capUsd, exposureUsd]),
      ).toBe(Math.round(tsHeadroomUsd * 100));
    }
    // Negative exposure has no Nat form: the host clamps it to 0c.
    expect(
      compoundAllocationHeadroomUsd({
        portfolioValueUsd: 1000,
        maxPerPoolAllocationPct: 1,
        poolExposureUsd: -50,
      }),
    ).toBe(1000);
    expect(Number(runLeanNat("K.alloc_headroom_c(100000n, 0n)"))).toBe(100000);
    // Monotonicity spot-checks on the probe surface (proved generally by
    // alloc_headroom_mono_cap / alloc_headroom_antitone_exposure).
    const headroom = (capC: number, exposureC: number): number =>
      Number(runLeanNat(`K.alloc_headroom_c(${capC}n, ${exposureC}n)`));
    expect(headroom(1000, 500)).toBeLessThanOrEqual(headroom(2000, 500));
    expect(headroom(2000, 500)).toBeGreaterThanOrEqual(headroom(2000, 1500));
    expect(headroom(2000, 2000)).toBe(0);
    expect(headroom(2000, 2500)).toBe(0);
  });
});

describeIf("lean parity launch stale out-of-range no-fee exit", () => {
  const NOW_MS = 1_200_000;
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  it("launch_stale_no_fee_fires matches launchPositionExit boundary vectors", () => {
    const vectors = [
      {
        label: "disabled threshold",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 0,
        feeCents: 0,
        expected: false,
      },
      {
        label: "in range",
        outOfRange: false,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "just under threshold",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_199_999,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "exact threshold zero fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: true,
      },
      {
        label: "unknown fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: false,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "stale/non-datapi state",
        outOfRange: true,
        feesFresh: false,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 0,
        expected: false,
      },
      {
        label: "at dust floor",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 1,
        expected: true,
      },
      {
        label: "above dust floor",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 2,
        expected: false,
      },
      {
        label: "healthy fees",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 1_200_000,
        staleMinutes: 20,
        feeCents: 500,
        expected: false,
      },
      {
        label: "one-minute threshold met",
        outOfRange: true,
        feesFresh: true,
        feesKnown: true,
        oorAgeMs: 60_000,
        staleMinutes: 1,
        feeCents: 0,
        expected: true,
      },
    ] as const;
    for (const v of vectors) {
      const oorSince = v.outOfRange ? NOW_MS - v.oorAgeMs : null;
      const result = launchPositionExit({
        createdAtMs: 0,
        now: NOW_MS,
        timeboxHours: 6,
        volumeDecayExitPct: 0.1,
        drawdownPct: 0.25,
        currentFees1hUsd: v.feesKnown ? v.feeCents / 100 : null,
        peakFees1hUsd: null,
        currentValueUsd: 100,
        peakValueUsd: 100,
        // The fee/IL exit verdict is supplied by the caller (Blood fee-il
        // kernel); the launch stale-no-fee vectors keep it quiet.
        feeIlExitFires: false,
        staleExitMinutes: v.staleMinutes,
        outOfRangeSinceMs: oorSince,
        feesMeasuredFresh: v.feesFresh,
      });
      const expected = result.exit && result.reason === "stale-no-fee";
      expect(expected, v.label).toBe(v.expected);
      const lean = runLeanBool(
        `K.launch_stale_no_fee_fires(${boolLit(v.outOfRange)}, ${boolLit(v.feesFresh)}, ${boolLit(v.feesKnown)}, ${oorSince ?? 0}n, ${NOW_MS}n, ${v.staleMinutes}n, ${v.feeCents}n)`,
      );
      expect(lean, v.label).toBe(expected);
    }
    expect(LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD).toBe(0.01);
  });
});

// ── Issue #888 Phase 2 config unit kernels vs engine unit modules ──────────
describeIf("lean parity config unit kernels", () => {
  it("volatility price-bps normalization matches binStep=1 vs 100 equivalence and boundaries", async () => {
    const vectors = [
      { name: "zero-price", stddevMilli: 0, binStep: 100, threshold: 0 },
      { name: "zero-stddev-positive-threshold", stddevMilli: 0, binStep: 100, threshold: 5 },
      { name: "equality", stddevMilli: 50_000, binStep: 1, threshold: 50 },
      { name: "below-equality", stddevMilli: 49_999, binStep: 1, threshold: 50 },
      { name: "binstep1-100bps", stddevMilli: 100_000, binStep: 1, threshold: 100 },
      { name: "binstep100-100bps", stddevMilli: 1_000, binStep: 100, threshold: 100 },
      { name: "binstep1-101bps", stddevMilli: 100_000, binStep: 1, threshold: 101 },
      { name: "binstep100-101bps", stddevMilli: 1_000, binStep: 100, threshold: 101 },
      { name: "legacy-5bins-binstep1", stddevMilli: 5_000, binStep: 1, threshold: 500 },
      { name: "legacy-5bins-binstep100", stddevMilli: 5_000, binStep: 100, threshold: 500 },
    ];
    for (const v of vectors) {
      const expectedPrice = volatilityPriceBpsMilli(v.stddevMilli, v.binStep);
      expect(expectedPrice, v.name).not.toBeNull();
      expect(
        Number(runLeanNat(`K.volatility_price_bps_milli(${v.stddevMilli}n, ${v.binStep}n)`)),
        v.name,
      ).toBe(expectedPrice);
      const expectedHigh = isHighVolatilityPriceBpsMilli(v.stddevMilli, v.binStep, v.threshold);
      expect(
        runLeanBool(
          `K.is_high_volatility_price_bps(${v.stddevMilli}n, ${v.binStep}n, ${v.threshold}n)`,
        ),
        v.name,
      ).toBe(expectedHigh);
    }
    // Bin-step 1 with 100-bin stddev and bin-step 100 with 1-bin stddev agree.
    expect(await isHighVolatilityPriceBps(100, 1, 100), "binstep1-100-bin-equivalence").toBe(true);
    expect(await isHighVolatilityPriceBps(1, 100, 100), "binstep100-1-bin-equivalence").toBe(true);
    expect(await binVolatilityPriceBps(100, 1)).toBe(100);
    expect(await binVolatilityPriceBps(1, 100)).toBe(100);
    expect(
      await isHighVolatilityForPool({ stddevBins: 100, binStep: 1, volatilityExitPriceBps: 100 }),
    ).toBe(true);
    expect(
      await isHighVolatilityForPool({ stddevBins: 1, binStep: 100, volatilityExitPriceBps: 100 }),
    ).toBe(true);
    expect(
      await isHighVolatilityForPool({
        stddevBins: 1,
        binStep: 100,
        volatilityExitPriceBps: 100,
        volatilityExitStddev: 5,
      }),
      "explicit legacy override keeps raw-bin semantics",
    ).toBe(false);
  });

  it("effective cycle windows match wall-clock derivation, 2-cycle floor, and legacy override", async () => {
    const vectors: ReadonlyArray<readonly [number, number]> = [
      [0, 600_000],
      [0, 0],
      [1, 600_000],
      [1, 0],
      [600_000, 600_000],
      [1_200_000, 600_000],
      [1_800_000, 600_000],
      [2_400_000, 600_000],
      [6_000_000, 600_000],
      [1_200_000, 60_000],
      [1_800_000, 10_000],
      [6_000_000, 10_000],
      [1_200_000, 1_800_000],
      [600_000, 1],
      [86_400_000, 3_600_000],
    ];
    for (const [durationMs, cycleMs] of vectors) {
      const expected = effectiveCyclesForDuration(durationMs, cycleMs);
      expect(
        Number(runLeanNat(`K.effective_cycles_for_duration(${durationMs}n, ${cycleMs}n)`)),
        `${durationMs}/${cycleMs}`,
      ).toBe(expected);
    }
    // Default durations preserve the legacy cycle defaults at the default cadence.
    const trailing = cycleKnobDefinition("trailingStopConfirm");
    const derivedDefault = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 2,
      legacyProvided: false,
      scanIntervalMs: 600_000,
    });
    expect(derivedDefault.effectiveCycles).toBe(2);
    expect(derivedDefault.durationSource).toBe("default");
    const fasterCadence = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 2,
      legacyProvided: false,
      scanIntervalMs: 60_000,
    });
    expect(fasterCadence.effectiveCycles).toBe(20);
    const legacyOverride = await resolveCycleKnobResolution({
      definition: trailing,
      msValue: trailing.defaultMs,
      msProvided: false,
      legacyCyclesValue: 1,
      legacyProvided: true,
      scanIntervalMs: 60_000,
    });
    expect(legacyOverride.effectiveCycles).toBe(1);
    expect(legacyOverride.durationSource).toBe("legacy-cycles");
  });
});

// ── W13 profitability kernels: falling-knife hysteresis, below-spot BidAsk
// bounds and TA-exhaustion relative profit floor ───────────────────────────
describeIf("lean parity W13 profitability kernels", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  interface FallingKnifeScenario {
    readonly hasNonMajor: boolean;
    readonly driftKnown: boolean;
    readonly changeKnown: boolean;
    readonly hasLastTrip: boolean;
    readonly lastTripAtMs: number;
    readonly nowMs: number;
    readonly cooldownMs: number;
  }

  const bit = (value: boolean): string => (value ? "1" : "0");
  const fallingKnifeModeCode = (mode: "none" | "fresh" | "active"): number => {
    if (mode === "fresh") return 1;
    if (mode === "active") return 2;
    return 0;
  };
  const optNatText = (value: number | null): string => {
    if (value === null) return "none";
    return String(value);
  };

  function checkFallingKnifeVector(
    dropBps: number,
    hystBps: number,
    changeBps: number,
    scenario: FallingKnifeScenario,
  ): void {
    const recovery = Math.max(dropBps - hystBps, 0);
    const label = `d${dropBps}-h${hystBps}-c${changeBps}-nm${bit(scenario.hasNonMajor)}-dk${bit(scenario.driftKnown)}-ck${bit(scenario.changeKnown)}-lt${bit(scenario.hasLastTrip)}-now${scenario.nowMs}`;
    const verdict = evaluateFallingKnifeHysteresis({
      driftKnown: scenario.driftKnown,
      changePct: scenario.changeKnown ? changeBps / 10_000 : null,
      hasNonMajorLeg: scenario.hasNonMajor,
      dropFloorPct: dropBps / 10_000,
      hysteresisPct: hystBps / 10_000,
      cooldownMs: scenario.cooldownMs,
      nowMs: scenario.nowMs,
      lastTripAtMs: scenario.hasLastTrip ? scenario.lastTripAtMs : undefined,
    });
    const args = `${boolLit(scenario.hasNonMajor)}, ${boolLit(scenario.driftKnown)}, ${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n, ${boolLit(scenario.hasLastTrip)}, ${scenario.lastTripAtMs}n, ${scenario.nowMs}n, ${scenario.cooldownMs}n`;
    expect(Number(runLeanNat(`K.falling_knife_mode(${args})`)), label).toBe(
      fallingKnifeModeCode(verdict.mode),
    );
    expect(runLeanBool(`K.falling_knife_blocked(${args})`), label).toBe(verdict.blocked);
    expect(
      runLeanBool(
        `K.falling_knife_recovered(${boolLit(scenario.hasNonMajor)}, ${boolLit(scenario.hasLastTrip)}, ${scenario.lastTripAtMs}n, ${scenario.nowMs}n, ${scenario.cooldownMs}n, ${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n)`,
      ),
      label,
    ).toBe(verdict.recovered);
    expect(runLeanText(`K.falling_knife_tripped_at(${args})`), label).toBe(
      optNatText(verdict.trippedAtMs),
    );
    expect(
      Number(runLeanNat(`K.falling_knife_recovery_floor_bps(${dropBps}n, ${hystBps}n)`)),
      label,
    ).toBe(recovery);
    expect(
      runLeanBool(
        `K.falling_knife_change_recovered(${boolLit(scenario.changeKnown)}, ${changeBps}n, ${dropBps}n, ${hystBps}n)`,
      ),
      label,
    ).toBe(scenario.changeKnown && changeBps > -recovery);
  }

  it("falling-knife hysteresis matches evaluateFallingKnifeHysteresis on integer bps", () => {
    const T0 = 1_000_000_000;
    const COOLDOWN = 1_800_000;
    const pairs = [
      [2_500, 500],
      [2_500, 0],
      [3_000, 500],
      [5_000, 1_000],
    ] as const;
    const scenarios: ReadonlyArray<FallingKnifeScenario> = [
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: false,
        lastTripAtMs: 0,
        nowMs: T0,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + COOLDOWN,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: true,
        changeKnown: true,
        hasLastTrip: false,
        lastTripAtMs: 0,
        nowMs: T0,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: true,
        driftKnown: false,
        changeKnown: false,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
      {
        hasNonMajor: false,
        driftKnown: false,
        changeKnown: true,
        hasLastTrip: true,
        lastTripAtMs: T0,
        nowMs: T0 + 600_000,
        cooldownMs: COOLDOWN,
      },
    ];
    for (const [dropBps, hystBps] of pairs) {
      const recovery = Math.max(dropBps - hystBps, 0);
      const changes = [-recovery - 1, -recovery, -recovery + 1, -dropBps - 1, 0, 100];
      for (const changeBps of changes) {
        for (const scenario of scenarios) {
          checkFallingKnifeVector(dropBps, hystBps, changeBps, scenario);
        }
      }
    }
  });

  it("normal-bidask eligibility and bin bounds match resolveNormalBelowSpotBidAskPlan", () => {
    const vectors = [
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: -450,
        binStepMilli: 100_000,
        dipPctMicros: 120_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 0,
        binStepMilli: 250_000,
        dipPctMicros: 250_000,
        halfWidthBins: 99,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 1_000,
        dipPctMicros: 1_000,
        halfWidthBins: 1,
        maxBins: 2,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 500_000,
        halfWidthBins: 120,
        maxBins: 140,
      },
      {
        enabled: false,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: true,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 0,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 0,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 1_000_000,
        halfWidthBins: 20,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 0,
        maxBins: 70,
      },
      {
        enabled: true,
        isMajor: false,
        activeBinId: 5_000,
        binStepMilli: 100_000,
        dipPctMicros: 30_000,
        halfWidthBins: 20,
        maxBins: 1,
      },
    ] as const;
    for (const v of vectors) {
      const label = `e${v.enabled ? 1 : 0}-m${v.isMajor ? 1 : 0}-a${v.activeBinId}-bs${v.binStepMilli}-dip${v.dipPctMicros}-hw${v.halfWidthBins}-mb${v.maxBins}`;
      const binStep = v.binStepMilli / 1_000;
      const dipOffsetPct = v.dipPctMicros / 1_000_000;
      const rawDip = Math.abs(dipOffsetBinsForPct(binStep, dipOffsetPct));
      const dipOffsetBins = Math.max(1, Number.isFinite(rawDip) ? rawDip : 1);
      const plan = resolveNormalBelowSpotBidAskPlan({
        activeBinId: v.activeBinId,
        binStep,
        halfWidthBins: v.halfWidthBins,
        dipOffsetPct,
        maxBins: v.maxBins,
        minBandBins: 60,
        isMajor: v.isMajor,
        enabled: v.enabled,
      });
      expect(
        runLeanBool(
          `K.normal_bidask_eligible(${boolLit(v.enabled)}, ${boolLit(v.isMajor)}, ${v.binStepMilli}n, ${v.dipPctMicros}n, ${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
        ),
        label,
      ).toBe(plan !== null);
      const maxBand = Math.max(v.maxBins - 1, 0);
      const floorBand = Math.min(60, maxBand);
      const fullSpan = 2 * v.halfWidthBins + 1;
      const expectedBand = Math.min(
        Math.max(fullSpan - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins, floorBand),
        maxBand,
      );
      expect(
        Number(
          runLeanNat(
            `K.normal_bidask_band_bins(${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
          ),
        ),
        label,
      ).toBe(expectedBand);
      if (plan !== null) {
        expect(
          Number(
            runLeanText(
              `K.normal_bidask_upper_bin(${v.activeBinId}n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
            ),
          ),
          label,
        ).toBe(plan.upperBinId);
        expect(
          Number(
            runLeanText(
              `K.normal_bidask_lower_bin(${v.activeBinId}n, ${v.halfWidthBins}n, ${v.maxBins}n, 60n, ${MIN_ENTRY_EMPTY_BIN_MARGIN}n, ${dipOffsetBins}n)`,
            ),
          ),
          label,
        ).toBe(plan.lowerBinId);
        expect(plan.upperBinId, label).toBeLessThan(v.activeBinId);
        expect(plan.lowerBinId, label).toBeLessThanOrEqual(plan.upperBinId);
      }
    }
  });

  it("ta-profit-floor relative floor and gate match taExhaustionEffectiveMinNetUsd", () => {
    const floors = [
      [5_000, 0, 100],
      [100_000, 200, 100],
      [5_000, 200, 100],
      [50, 0, 100],
      [49, 0, 100],
      [12_345, 0, 250],
      [0, 77, 100],
      [5_000, 77, 0],
      [1_000_000, 0, 5_000],
    ] as const;
    for (const [deployedCents, minNetUsdCents, minNetBps] of floors) {
      const label = `d${deployedCents}-u${minNetUsdCents}-b${minNetBps}`;
      const pctUsd = taExhaustionEffectiveMinNetUsd(
        { minNetUsd: 0, minNetPct: minNetBps / 10_000 },
        deployedCents / 100,
      );
      const effectiveUsd = taExhaustionEffectiveMinNetUsd(
        { minNetUsd: minNetUsdCents / 100, minNetPct: minNetBps / 10_000 },
        deployedCents / 100,
      );
      const pctCents = Math.round(pctUsd * 100);
      const effectiveCents = Math.round(effectiveUsd * 100);
      expect(
        Number(runLeanNat(`K.ta_min_net_pct_cents(${deployedCents}n, ${minNetBps}n)`)),
        label,
      ).toBe(pctCents);
      expect(
        Number(
          runLeanNat(
            `K.ta_effective_min_net_cents(${deployedCents}n, ${minNetUsdCents}n, ${minNetBps}n)`,
          ),
        ),
        label,
      ).toBe(effectiveCents);
      expect(effectiveCents, label).toBeGreaterThanOrEqual(minNetUsdCents);
      expect(effectiveCents, label).toBeGreaterThanOrEqual(pctCents);
      for (const netMagCents of [
        0,
        Math.max(effectiveCents - 1, 0),
        effectiveCents,
        effectiveCents + 1,
      ]) {
        for (const known of [true, false]) {
          for (const netNeg of [false, true]) {
            const netUsd = known ? (netNeg ? -(netMagCents / 100) : netMagCents / 100) : Number.NaN;
            const expected = taExhaustionPnlGateSatisfied(netUsd, effectiveUsd);
            expect(
              runLeanBool(
                `K.ta_pnl_gate_relative(${boolLit(known)}, ${boolLit(netNeg)}, ${netMagCents}n, ${deployedCents}n, ${minNetUsdCents}n, ${minNetBps}n)`,
              ),
              `${label}-net${netMagCents}-k${known ? 1 : 0}-neg${netNeg ? 1 : 0}`,
            ).toBe(expected);
          }
        }
      }
    }
  });
});

// ── W14 downtrend + micro-cap entry guard and repeated-tremor bounce exit ──
describeIf("lean parity W14 downtrend and tremor kernels", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  function projectBps(value: number | null) {
    const bps = fractionToBps(value);
    return { known: bps !== null, bps: bps ?? 0 };
  }

  function positiveFinite(value: number | null): number | null {
    if (value === null || !Number.isFinite(value) || value <= 0) return null;
    return value;
  }

  it("downtrend-guard chart kernel matches downtrendGuardVerdictBps on thresholds and unknowns", () => {
    const vectors: ReadonlyArray<readonly [boolean, number | null, number | null, number | null]> =
      [
        [true, 0.35, -0.15, null],
        [true, 0.3499, -0.15, null],
        [true, 0.35, -0.1499, null],
        [true, 0.45, -0.18, null],
        [true, null, -0.1, 0.12],
        [true, null, -0.0999, 0.12],
        [true, null, -0.1, 0.1199],
        [true, null, -0.15, 0.12],
        [true, 0.45, -0.18, 0.16],
        [true, null, null, null],
        [true, 0.05, 0.25, 0.08],
        [false, 0.45, -0.18, 0.16],
        [true, 0.35005, -0.15, null],
        [true, 0.34995, -0.15, null],
      ];
    for (const [guardEnabled, drawdownPct, change24hPct, change1hPct] of vectors) {
      const label = `g${guardEnabled ? 1 : 0}-d${String(drawdownPct)}-c24-${String(change24hPct)}-c1-${String(change1hPct)}`;
      const expected = downtrendGuardVerdictBps(
        fractionToBps(drawdownPct),
        fractionToBps(change24hPct),
        fractionToBps(change1hPct),
        guardEnabled,
      );
      const dd = projectBps(drawdownPct);
      const c24 = projectBps(change24hPct);
      const c1 = projectBps(change1hPct);
      const lean = Number(
        runLeanNat(
          `K.downtrend_guard_verdict_bps(${boolLit(guardEnabled)}, ${boolLit(dd.known)}, ${dd.bps}n, ${boolLit(c24.known)}, ${c24.bps}n, ${boolLit(c1.known)}, ${c1.bps}n)`,
        ),
      );
      expect(lean, label).toBe(expected);
    }
    // Integer bps boundary grid (all three inputs known).
    for (const guardEnabled of [true, false]) {
      for (const drawdownBps of [0, 3_499, 3_500, 3_501, 4_500]) {
        for (const change24hBps of [-1_501, -1_500, -1_499, -1_001, -1_000, -999, 0]) {
          for (const change1hBps of [-500, 1_199, 1_200, 1_201, 1_600]) {
            const label = `g${guardEnabled ? 1 : 0}-d${drawdownBps}-c24-${change24hBps}-c1-${change1hBps}`;
            const expected = downtrendGuardVerdictBps(
              drawdownBps,
              change24hBps,
              change1hBps,
              guardEnabled,
            );
            const lean = Number(
              runLeanNat(
                `K.downtrend_guard_verdict_bps(${boolLit(guardEnabled)}, True{}, ${drawdownBps}n, True{}, ${change24hBps}n, True{}, ${change1hBps}n)`,
              ),
            );
            expect(lean, label).toBe(expected);
          }
        }
      }
    }
  });

  it("mcap-floor kernel matches mcapFloorVerdictMicro incl. unknown and non-positive fail-open", () => {
    const micros = [
      -5, 0, 1, 400_000_000_000, 999_999_999_999, 1_000_000_000_000, 1_000_000_000_001,
      5_000_000_000_000,
    ] as const;
    for (const tokenKnown of [true, false]) {
      for (const floorKnown of [true, false]) {
        for (const tokenMicro of micros) {
          for (const floorMicro of micros) {
            const label = `tk${tokenKnown ? 1 : 0}-fk${floorKnown ? 1 : 0}-t${tokenMicro}-f${floorMicro}`;
            const expected = mcapFloorVerdictMicro(
              tokenKnown ? BigInt(tokenMicro) : null,
              floorKnown ? BigInt(floorMicro) : null,
            );
            const lean = Number(
              runLeanNat(
                `K.mcap_floor_verdict_micro(${boolLit(tokenKnown)}, ${tokenMicro}n, ${boolLit(floorKnown)}, ${floorMicro}n)`,
              ),
            );
            expect(lean, label).toBe(expected);
          }
        }
      }
    }
  });

  it("combined guard matches evaluateDowntrendAndMcapGuard on projected inputs", () => {
    const cases: ReadonlyArray<{
      readonly isMajor: boolean;
      readonly guardEnabled: boolean;
      readonly tokenMcapUsd: number | null;
      readonly tokenFdvUsd: number | null;
      readonly minTokenMcapUsd: number | null;
      readonly drawdownPct: number | null;
      readonly change24hPct: number | null;
      readonly change1hPct: number | null;
    }> = [
      {
        isMajor: true,
        guardEnabled: true,
        tokenMcapUsd: 1,
        tokenFdvUsd: null,
        minTokenMcapUsd: 10_000_000,
        drawdownPct: 0.9,
        change24hPct: -0.9,
        change1hPct: 0.9,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: null,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 900_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: null,
        drawdownPct: null,
        change24hPct: -0.15,
        change1hPct: 0.15,
      },
      {
        isMajor: false,
        guardEnabled: false,
        tokenMcapUsd: 400_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.45,
        change24hPct: -0.18,
        change1hPct: 0.16,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: null,
        tokenFdvUsd: 500_000,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: null,
        change24hPct: null,
        change1hPct: null,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: null,
        tokenFdvUsd: 5_000_000,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.05,
        change24hPct: 0.25,
        change1hPct: 0.08,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 0,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: null,
        change24hPct: null,
        change1hPct: null,
      },
      {
        isMajor: false,
        guardEnabled: true,
        tokenMcapUsd: 5_000_000,
        tokenFdvUsd: null,
        minTokenMcapUsd: 1_000_000,
        drawdownPct: 0.05,
        change24hPct: 0.25,
        change1hPct: 0.08,
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const label = `combined-${i}`;
      const expected = evaluateDowntrendAndMcapGuard({
        isMajor: c.isMajor,
        tokenMcapUsd: c.tokenMcapUsd,
        tokenFdvUsd: c.tokenFdvUsd,
        minTokenMcapUsd: c.minTokenMcapUsd ?? undefined,
        drawdownFrom24hHighPct: c.drawdownPct,
        priceChange24hPct: c.change24hPct,
        priceChange1hPct: c.change1hPct,
        deadCatBounceGuardEnabled: c.guardEnabled,
      });
      const minFloor = positiveFinite(c.minTokenMcapUsd);
      const tokenCap = positiveFinite(c.tokenMcapUsd) ?? positiveFinite(c.tokenFdvUsd);
      const tokenMicro = tokenCap !== null ? usdToMicroUsd(tokenCap) : null;
      const floorMicro = minFloor !== null ? usdToMicroUsd(minFloor) : null;
      const dd = projectBps(c.drawdownPct);
      const c24 = projectBps(c.change24hPct);
      const c1 = projectBps(c.change1hPct);
      const lean = Number(
        runLeanNat(
          `K.downtrend_and_mcap_guard_verdict(${boolLit(c.isMajor)}, ${boolLit(c.guardEnabled)}, ${boolLit(tokenCap !== null)}, ${Number(tokenMicro ?? 0n)}n, ${boolLit(minFloor !== null)}, ${Number(floorMicro ?? 0n)}n, ${boolLit(dd.known)}, ${dd.bps}n, ${boolLit(c24.known)}, ${c24.bps}n, ${boolLit(c1.known)}, ${c1.bps}n)`,
        ),
      );
      expect(lean, label).toBe(expected.verdict);
    }
  });

  interface TremorFixtureCase {
    readonly name: string;
    readonly valid: boolean;
    readonly invalid_input: "none" | "pnl" | "now";
    readonly min_drops: number;
    readonly pnl_bps: number;
    readonly now_ms: number;
    readonly window_ms: number;
    readonly drop_bps: number;
    readonly severe_drop_bps: number;
    readonly rearm_bps: number;
    readonly bounce_exit_bps: number;
    readonly rebreak_bps: number;
    readonly prior_timestamps_ms: readonly number[];
    readonly prior_in_dip: boolean;
    readonly prior_severe_known: boolean;
    readonly prior_severe_hit_at_ms: number;
    readonly prior_has_recovered_since_arm: boolean;
    readonly expected_exit: boolean;
    readonly expected_reason: number;
    readonly expected_tremor_count: number;
    readonly expected_armed: boolean;
    readonly expected_next_timestamps_ms: readonly number[];
    readonly expected_next_in_dip: boolean;
    readonly expected_next_severe_known: boolean;
    readonly expected_next_severe_hit_at_ms: number;
    readonly expected_next_has_recovered_since_arm: boolean;
  }

  interface LeanTremorStep {
    readonly exit: boolean;
    readonly reason: number;
    readonly tremorCount: number;
    readonly armed: boolean;
    readonly state: TremorPositionState;
  }

  function parseBoolToken(raw: string): boolean {
    return raw === "true";
  }

  function parseOptionalInt(raw: string): number | null {
    return raw === "none" ? null : Number(raw);
  }

  function parseIntList(raw: string): number[] {
    return raw === "" ? [] : raw.split(",").map((v) => Number(v));
  }

  function parseLeanTremor(text: string): LeanTremorStep {
    const parts = text.split("|");
    if (parts.length !== 8) throw new Error(`unparseable tremor result: ${JSON.stringify(text)}`);
    return {
      exit: parseBoolToken(parts[0]!),
      reason: Number(parts[1]!),
      tremorCount: Number(parts[2]!),
      armed: parseBoolToken(parts[3]!),
      state: {
        tremorTimestampsMs: parseIntList(parts[7]!),
        inDip: parseBoolToken(parts[4]!),
        severeHitAtMs: parseOptionalInt(parts[5]!),
        hasRecoveredSinceArm: parseBoolToken(parts[6]!),
      },
    };
  }

  const TREMOR_FIXTURE_PATH = new URL(
    "../native/blood/fixtures/tremor-exit-cases.json",
    import.meta.url,
  );
  // SAFETY: the committed tremor-exit fixture schema matches TremorFixtureCase
  // (generated by gen-tremor-exit-fixtures.ts and validated by parity).
  const tremorFixture = JSON.parse(readFileSync(TREMOR_FIXTURE_PATH, "utf8")) as {
    readonly cases: ReadonlyArray<TremorFixtureCase>;
  };

  function checkFrozenTremorCase(c: TremorFixtureCase): void {
    const leanArgs = [
      boolLit(c.valid),
      `${c.min_drops}n`,
      `${c.pnl_bps}n`,
      `${c.now_ms}n`,
      `${c.window_ms}n`,
      `${c.drop_bps}n`,
      `${c.severe_drop_bps}n`,
      `${c.rearm_bps}n`,
      `${c.bounce_exit_bps}n`,
      `${c.rebreak_bps}n`,
      boolLit(c.prior_in_dip),
      boolLit(c.prior_has_recovered_since_arm),
      boolLit(c.prior_severe_known),
      `${c.prior_severe_hit_at_ms}n`,
      ...c.prior_timestamps_ms.map((t) => `${t}n`),
    ];
    const lean = parseLeanTremor(runLeanText(`K.tremor_step(${leanArgs.join(", ")})`));
    expect(lean.exit, `${c.name}.exit`).toBe(c.expected_exit);
    expect(lean.reason, `${c.name}.reason`).toBe(c.expected_reason);
    expect(lean.tremorCount, `${c.name}.tremorCount`).toBe(c.expected_tremor_count);
    expect(lean.armed, `${c.name}.armed`).toBe(c.expected_armed);
    expect(lean.state.tremorTimestampsMs, `${c.name}.timestamps`).toEqual([
      ...c.expected_next_timestamps_ms,
    ]);
    expect(lean.state.inDip, `${c.name}.inDip`).toBe(c.expected_next_in_dip);
    expect(lean.state.severeHitAtMs, `${c.name}.severeHitAtMs`).toBe(
      c.expected_next_severe_known ? c.expected_next_severe_hit_at_ms : null,
    );
    expect(lean.state.hasRecoveredSinceArm, `${c.name}.hasRecoveredSinceArm`).toBe(
      c.expected_next_has_recovered_since_arm,
    );
  }

  it("tremor-exit Lean twin matches the frozen fixture oracle", () => {
    const leanCases = tremorFixture.cases.filter((c) => c.name.startsWith("lean-"));
    expect(leanCases.length).toBeGreaterThanOrEqual(20);
    for (const c of leanCases) checkFrozenTremorCase(c);
  });

  it("tremor-exit Lean twin matches the frozen config-grid oracle", () => {
    const gridCases = tremorFixture.cases.filter(
      (c) => c.name.startsWith("cfg") && c.name.includes("-prior"),
    );
    expect(gridCases.length).toBeGreaterThan(100);
    for (const c of gridCases) checkFrozenTremorCase(c);
  });
});

// ── W15 maker-unwind policy (loss cap, timeout, Ask geometry, edge, gas) ──
describeIf("lean parity W15 maker-unwind policy", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");

  interface VerdictCase extends MakerUnwindCaseRow {
    readonly oor_code: number;
    readonly position_size_micro: number;
    readonly relist_gas_cost_micro: number;
    readonly started_known: boolean;
    readonly unwind_started_at_ms: number;
    readonly unwind_started_at_ms_raw: number | null;
    readonly expected_action: number;
    readonly expected_reason: number;
    readonly expected_lower_bin_id: number;
    readonly expected_upper_bin_id: number;
    readonly expected_edge_bps: number;
    readonly expected_timeout_at_ms: number;
    readonly expected_remaining_ms: number;
  }

  interface GasCase {
    readonly name: string;
    readonly position_size_usd: number;
    readonly relist_gas_cost_usd: number;
    readonly size_micro: number;
    readonly gas_micro: number;
    readonly expected_known: boolean;
    readonly expected_gas_bps: number;
  }

  const MAKER_UNWIND_FIXTURE_PATH = new URL(
    "../native/blood/fixtures/maker-unwind-cases.json",
    import.meta.url,
  );
  // SAFETY: the committed maker-unwind fixture schema matches these rows
  // (validated by gen-maker-unwind-fixtures.ts and parity-maker-unwind.ts).
  const makerUnwindFixture = JSON.parse(readFileSync(MAKER_UNWIND_FIXTURE_PATH, "utf8")) as {
    readonly gas: ReadonlyArray<GasCase>;
    readonly cases: ReadonlyArray<VerdictCase>;
  };

  function leanCall(row: VerdictCase): string {
    const projection = projectMakerUnwindRow({
      ...row,
      unwind_started_at_ms: row.unwind_started_at_ms_raw,
    });
    const startedKnown = row.unwind_started_at_ms_raw !== null;
    const started = row.unwind_started_at_ms_raw ?? 0;
    return [
      `K.evaluate_maker_unwind(${projection.oorCode}, ${row.active_bin_id}, ${row.bin_step},`,
      `${boolLit(row.has_token_x)}, ${boolLit(row.is_quote_stable_or_sol_x)},`,
      `${projection.positionSizeMicro}, ${row.unrealized_pnl_bps},`,
      `${row.recent_drift_bps}, ${row.estimated_taker_impact_bps},`,
      `${row.base_fee_rate_bps}, ${projection.relistGasCostMicro},`,
      `${boolLit(startedKnown)}, ${started}, ${row.now_ms},`,
      `${boolLit(row.loss_cap_breached)}, ${boolLit(row.enabled)},`,
      `${row.width_bins}, ${row.min_offset_bins}, ${row.max_timeout_ms},`,
      `${row.max_loss_bps}, ${row.min_expected_save_bps}, ${row.max_downtrend_bps})`,
    ].join(" ");
  }

  interface LeanVerdict {
    readonly action: number;
    readonly reason: number;
    readonly lowerBinId: number;
    readonly upperBinId: number;
    readonly edgeBps: number;
    readonly timeoutAtMs: number;
    readonly remainingMs: number;
  }

  function parseVerdict(text: string): LeanVerdict {
    const parts = text.trim().split("|");
    if (parts.length !== 7) throw new Error(`unparseable maker-unwind verdict: ${text}`);
    return {
      action: Number(parts[0]),
      reason: Number(parts[1]),
      lowerBinId: Number(parts[2]),
      upperBinId: Number(parts[3]),
      edgeBps: Number(parts[4]),
      timeoutAtMs: Number(parts[5]),
      remainingMs: Number(parts[6]),
    };
  }

  function checkFrozenVerdictCase(c: VerdictCase): void {
    const expected = makerUnwindExpectation(c);
    const lean = parseVerdict(runLeanText(leanCall(c)));
    expect(lean, c.name).toEqual(expected);
  }

  it("maker-unwind Lean twin matches the frozen fixture safety and OOR axes", () => {
    const cases = makerUnwindFixture.cases.filter(
      (c) => c.name.startsWith("lean-") || c.name.startsWith("sweep-oor-"),
    );
    expect(cases.length).toBeGreaterThan(30);
    for (const c of cases) checkFrozenVerdictCase(c);
  });

  it("maker-unwind Lean twin matches the frozen fixture edge, band and config axes", () => {
    const cases = makerUnwindFixture.cases.filter(
      (c) =>
        c.name.startsWith("sweep-pnl-") ||
        c.name.startsWith("sweep-drift-") ||
        c.name.startsWith("sweep-minsave-") ||
        c.name.startsWith("sweep-band-") ||
        c.name.startsWith("sweep-window-") ||
        c.name.startsWith("sweep-edge-") ||
        c.name.startsWith("sweep-enabled-") ||
        c.name.startsWith("sweep-config-") ||
        c.name.startsWith("sweep-maxloss-"),
    );
    expect(cases.length).toBeGreaterThan(30);
    for (const c of cases) checkFrozenVerdictCase(c);
  });

  it("maker-unwind gas ceiling Lean twin matches the frozen fixture", () => {
    const rows = makerUnwindFixture.gas;
    expect(rows.length).toBeGreaterThan(50);
    for (const row of rows) {
      const projection = projectMakerUnwindGas(row.position_size_usd, row.relist_gas_cost_usd);
      const lean = runLeanText(
        `K.maker_unwind_gas_bps(${projection.sizeMicro}n, ${projection.gasMicro}n)`,
      ).trim();
      const expected = row.expected_known ? String(row.expected_gas_bps) : "none";
      expect(lean, `gas ${row.name}`).toBe(expected);
    }
  });
});

// ── W16 companion command guard (chat allowlist, read-only default, key class, expiry) ──
describeIf("lean parity W16 companion command guard", () => {
  const boolLit = (value: boolean): string => (value ? "True{}" : "False{}");
  const NOW = 1_760_000_000_000;
  const TTL = 60_000;

  function row(overrides: Partial<CompanionGuardCaseInput>): CompanionGuardCaseInput {
    return {
      name: "parity",
      chat_id: "424242",
      allowlisted_chat_ids: ["424242", "1001"],
      command: "status",
      command_code_override: null,
      mutations_enabled: false,
      config_key: null,
      confirmed: false,
      now_ms: NOW,
      expires_at_ms: NOW + TTL,
      ttl_ms: TTL,
      ...overrides,
    };
  }

  function leanCall(candidate: CompanionGuardCaseInput): string {
    const projection = projectCompanionGuardRow(candidate);
    return [
      `K.companion_cmd_guard(${boolLit(projection.chatAllowlisted)}, ${projection.commandCode}n,`,
      `${boolLit(candidate.mutations_enabled)}, ${boolLit(projection.sensitiveKey)},`,
      `${boolLit(candidate.confirmed)}, ${candidate.now_ms}, ${candidate.expires_at_ms},`,
      `${candidate.ttl_ms})`,
    ].join(" ");
  }

  function checkRow(label: string, candidate: CompanionGuardCaseInput): void {
    const expected = companionGuardExpectation(candidate);
    const lean = Number(runLeanText(leanCall(candidate)));
    expect(lean, label).toBe(expected.code);
  }

  const COMMANDS = [
    "open",
    "scan",
    "status",
    "pnl",
    "audit",
    "config-show",
    "proposals",
    "issue",
    "propose",
    "approve",
    "reject",
    "close",
    "pause",
    "resume",
    "config-set",
  ] as const;

  it("matches the TS oracle across every command, allowlist and mutation axis", () => {
    for (const command of COMMANDS) {
      for (const allowed of [true, false]) {
        for (const mutations of [true, false]) {
          checkRow(
            `${command}-chat${allowed ? 1 : 0}-mut${mutations ? 1 : 0}`,
            row({
              command,
              chat_id: allowed ? "424242" : "999999",
              mutations_enabled: mutations,
              confirmed: true,
            }),
          );
        }
      }
    }
    checkRow("empty-chat", row({ chat_id: "" }));
    checkRow("empty-allowlist", row({ allowlisted_chat_ids: [] }));
    checkRow("second-allowlisted", row({ chat_id: "1001", command: "pnl" }));
  });

  it("matches the TS oracle on approval confirmation and expiry boundaries", () => {
    for (const command of ["approve", "reject", "close"] as const) {
      for (const confirmed of [true, false]) {
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-deadline-equal`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW + TTL,
            expires_at_ms: NOW + TTL,
            ttl_ms: TTL,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-ttl-one`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW,
            expires_at_ms: NOW + 1,
            ttl_ms: 1,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-past-deadline`,
          row({
            command,
            mutations_enabled: true,
            confirmed,
            now_ms: NOW + TTL + 1,
            expires_at_ms: NOW + TTL,
            ttl_ms: TTL,
          }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-zero-ttl`,
          row({ command, mutations_enabled: true, confirmed, ttl_ms: 0 }),
        );
        checkRow(
          `${command}-confirmed${confirmed ? 1 : 0}-negative-ttl`,
          row({ command, mutations_enabled: true, confirmed, ttl_ms: -1 }),
        );
      }
    }
  });

  it("matches the TS oracle on the sensitive config-key classes", () => {
    for (const key of [
      "MAX_OPEN_POSITIONS",
      "WALLET_PRIVATE_KEY",
      "SOLANA_RPC_URL",
      "PAPER_TRADING",
      "DLMM_PRO_LIVE_ENABLED",
      "TELEGRAM_BOT_TOKEN",
      "JUPITER_API_KEY",
      "TOTALLY_UNKNOWN_KEY",
      "",
      "max_open_positions",
    ]) {
      for (const mutations of [true, false]) {
        checkRow(
          `config-${key.length === 0 ? "empty" : key}-mut${mutations ? 1 : 0}`,
          row({ command: "config-set", config_key: key, mutations_enabled: mutations }),
        );
      }
    }
  });

  it("matches the TS oracle on unknown command codes", () => {
    for (const code of [0, 16, 99]) {
      checkRow(
        `unknown-${code}`,
        row({ command: null, command_code_override: code, mutations_enabled: true }),
      );
    }
  });

  it("replays the Lean fail-closed laws", () => {
    // Unallowlisted chat denies every command, even reads with mutations enabled.
    for (const command of COMMANDS) {
      checkRow(
        `law-unallowlisted-${command}`,
        row({ command, chat_id: "999999", mutations_enabled: true, confirmed: true }),
      );
    }
    // The read-only default denies every mutation.
    for (const command of [
      "propose",
      "approve",
      "reject",
      "close",
      "pause",
      "resume",
      "config-set",
    ] as const) {
      checkRow(
        `law-mutations-disabled-${command}`,
        row({ command, mutations_enabled: false, confirmed: true }),
      );
    }
    // A sensitive key is blocked even with mutations enabled.
    checkRow(
      "law-sensitive-blocked",
      row({
        command: "config-set",
        config_key: "WALLET_PRIVATE_KEY",
        mutations_enabled: true,
        confirmed: true,
      }),
    );
    // An expired confirmation is denied even when confirmed.
    checkRow(
      "law-expired-confirmed",
      row({
        command: "approve",
        mutations_enabled: true,
        confirmed: true,
        now_ms: NOW + TTL + 1,
        expires_at_ms: NOW + TTL,
      }),
    );
    // An unconfirmed approval is never allowed-mutation.
    for (const command of ["approve", "reject", "close"] as const) {
      checkRow(
        `law-unconfirmed-${command}`,
        row({ command, mutations_enabled: true, confirmed: false }),
      );
    }
  });
});
