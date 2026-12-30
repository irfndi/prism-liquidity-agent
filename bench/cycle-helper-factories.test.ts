// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- test-side synthetic runtime/frame stubs: the factories read only the config fields each case supplies.
/**
 * Typed value-out factories for the per-pool cycle helper bundles
 * (issue #889 slices 4, 5 and 6). Each former install*Helpers(rt, frame) mutator
 * now returns a `Pick<LivePoolFrame, …>` (or `Pick<LiveProgramRuntime, …>` for
 * the runtime-side bundles) that the caller Object.assigns onto the runtime;
 * the factory itself must not mutate its receiver and must expose exactly the
 * helper set the contract expects.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { createClaimFeesHelpers } from "../engine/cycle/live-claim-fees.js";
import { createDecisionRiskHelpers } from "../engine/cycle/live-decision-risk.js";
import { createEntryGateHelpers } from "../engine/cycle/live-entry-gates.js";
import { createExitEvaluationHelpers } from "../engine/cycle/live-exit-evaluation.js";
import { createRebalanceEvaluationHelpers } from "../engine/cycle/live-rebalance-evaluation.js";
import { createPoolScreeningHelpers } from "../engine/cycle/live-pool-screening.js";
import { createPoolSignalsHelpers } from "../engine/cycle/live-pool-signals.js";
import { createPoolSupportHelpers } from "../engine/cycle/live-pool-support.js";
import { createPoolValuationHelpers } from "../engine/cycle/live-pool-valuation.js";
import { createPostCycleHelpers } from "../engine/cycle/post-cycle-maintenance.js";
import { createScanUniverseHelpers } from "../engine/cycle/scan-universe.js";
import { createStartupHelpers } from "../engine/cycle/startup-and-hydration.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AgentDecision } from "../engine/types.js";

const RISK_KEYS = [
  "resolveQueuedProposal",
  "applyDecisionProposal",
  "checkSupervisedHold",
  "applyCopySignalBoostStep",
  "evaluateDecisionRisk",
  "prepareEnterExecution",
] as const;

const EXIT_KEYS = [
  "computePositionHodlUsd",
  "computeIlDominance",
  "evaluateFallenAngelExit",
  "evaluateTpTargetExit",
  "measureLaunchFees1h",
  "describeLaunchExitReason",
  "evaluateLaunchTpExit",
  "launchExitEvaluation",
  "evaluateLaunchExit",
  "sizeScaleInTopUp",
  "emitScaleInDecision",
  "maybeScaleInRunner",
  "conf1PositionExit",
  "maybePositionLossCapExit",
  "checkDeterministicExits",
  "checkVolumeAuthExit",
  "economicExitMature",
  "checkFeeDecayExit",
  "checkFeeDeathExit",
  "checkFeeIlExit",
  "checkYieldRegressionExit",
  "checkTrailingTpExit",
  "checkTrailingStopExit",
  "maybeScaleInRunnerForDecision",
  "firstEconomicExit",
  "decidePositionExit",
  "alertW15Signals",
  "evaluateLaunchLifecycleForPosition",
  "resolvePoolStateExitContext",
  "runPhase1ExitEvaluation",
  "pushHotBidSovereignExits",
] as const;

const REBALANCE_KEYS = [
  "evaluateRunnerNetBleed",
  "volatilitySignalVerified",
  "volatilityExitEligible",
  "volatilityExitDecision",
  "decidePhase2Exit",
  "runPhase2Rebalance",
  "decidePhase2Hold",
  "paperNeverInRangeSinceEntry",
  "paperInRangeObservedFromSnapshots",
  "paperSolBidFilled",
  "proveLiveUnfilledForChase",
  "chaseRunnerEligible",
  "researchChaseBlockedByFill",
  "maybeChaseUpRunner",
  "runnerRelistEligible",
  "maybeRelistRunner",
  "maybeRedistributePosition",
  "phase2RebalanceDue",
  "maybeRunnerReposition",
  "maybeRunnerRepositionUnlessStale",
  "bidaskFlipHalfWidth",
  "buildBidaskFlipFacts",
  "bidaskFlipDecision",
  "maybeBidaskFlip",
  "maybeRunnerRepositionOrFlip",
  "bonusStageForPosition",
  "bonusStageHoldDecision",
  "maybePhase2GenericRebalance",
  "decidePhase2Position",
  "runPhase2Evaluation",
  "pushDefaultHold",
] as const;

const POOL_SIGNALS_KEYS = [
  "isStaleRead",
  "poolHasStaleRead",
  "isManagedPoolForEnter",
  "resolveExitCooldown",
  "loadPoolPriceOhlcv",
  "loadTaSignal",
  "barsOfSignal",
  "ascendingBars",
  "timeframeFromBars",
  "buildBonusStageTimeframes",
  "resolveIntradayTimeframes",
  "loadIntradaySignals",
  "assembleBonusStageSupport",
  "loadBonusStageSupport",
  "loadSupportRangeTaContext",
  "resolveSupportRangePlanForPool",
  "resolveSupportRangeLifecycleExitForPosition",
  "parsePositiveMetaNumber",
  "bonusStageLevelKey",
  "clearBonusStageMetadata",
  "clearBonusStageIfStored",
  "updateBonusStageMetadata",
  "computeBonusStageVerdictForPosition",
  "resolveBonusStageForPosition",
  "resolveExitFeeDensity",
  "existingOorExitCount",
  "maybeArmTpRearm",
] as const;

const POOL_VALUATION_KEYS = [
  "resolveTvlDropOnChainTvl",
  "knownPairSiblings",
  "trackPositionRange",
  "reconcileExternalCloses",
  "recordChainReadOutcome",
  "refreshPositionValue",
  "maintainHeldPositionsAfterGateFailure",
  "buildDegradedEntryGates",
  "runEntryGatesWithPositionMaintenance",
  "pruneLaunchPeakFees",
  "pruneFeeDecayPeaks",
  "logToxicGapShadow",
  "runPoolEntryGates",
] as const;

const ENTRY_GATE_KEYS = [
  "normalLaneEntryEligible",
  "checkEnterPoolEligibility",
  "checkEnterWalletReadGate",
  "checkEnterWalletRefreshGate",
  "checkEnterBackoffGate",
  "checkEnterCooldownGate",
  "checkEnterUtcSessionGate",
  "checkEnterPoolLossMemoryGate",
  "checkEnterChurnGate",
  "checkEnterTokenBlockGate",
  "checkEnterWashGate",
  "removeRawEnterDecisions",
  "gateHotWindowEntry",
  "evaluateFallenAngelEnter",
  "checkEnterQualityGates",
  "evaluateEnterCandidate",
] as const;

const POOL_SUPPORT_KEYS = [
  "readHotWindowDayState",
  "hotWindowEffectiveTvlUsd",
  "evaluateHotWindowExits",
  "qualifyHotWindowEnter",
  "buildHotWindowShortWindowVolume",
  "buildHotWindowConfig",
  "runHotWindowLane",
  "resolvePoolDriftMetrics",
  "resolveEntryStrategySpec",
  "resolveTailPosition",
  "recordEnteredPositionForSystemOne",
  "processDecisionTail",
] as const;

const STARTUP_KEYS = [
  "entryFloorUsd",
  "derivedMoney",
  "derivedMoneySnapshot",
  "refreshDerivedMoney",
  "derivedHoldingDays",
  "expectedProfitMinNetUsdFor",
  "capitalPolicyFor",
  "currentEquityUsd",
  "capitalPolicyForCycle",
  "effectiveMaxOpenPositions",
  "capitalMinTicketUsd",
  "minEntrySizeUsdFor",
  "maxEntrySizeUsdFor",
  "percentageEntryCeilingPctFor",
  "launchPositionMaxSizeUsdFor",
  "runnerMaxSizeUsdFor",
  "handleShutdownSignal",
  "onSigint",
  "onSigterm",
  "removeShutdownListeners",
  "coldStartInRangePrior",
  "resolveEmpiricalTimeInRangePct",
  "resolvePositionRealizedTimeInRangePct",
  "correctDailyBaselineForEmptyReap",
  "recordExecutionOutcome",
  "findBlockedToken",
  "readRouteProbeCache",
  "pruneRouteProbeCache",
  "writeRouteProbeCache",
  "pushBinHistory",
  "todayIso",
  "configThresholdsFrom",
  "evolveLaneThresholds",
  "evolveLaneSignalWeights",
  "flushPendingDailyBaselineWrite",
  "queueDailyBaselinePersist",
  "buildDailySeedContributions",
  "solBaselineAfterEmptyReapCorrection",
  "laneIdOf",
  "prospectiveLaneFor",
  "refreshThresholdsAfterReload",
  "thresholdsFor",
  "readFiniteLaneNumber",
  "parseLaneThresholdsJson",
  "parseSignalWeightsJson",
] as const;

const SCAN_UNIVERSE_KEYS = [
  "runnerDispatchDeps",
  "harvestDispatchDeps",
  "liveCostDispatchDeps",
  "rugDispatchDeps",
  "paperCostDispatchDeps",
  "runnerAdmittedPoolSet",
  "rebuildPoolsToScan",
  "refreshPoolsToScan",
  "refreshAutonomousCandidates",
  "refreshFallenAngelCandidates",
  "refreshMarketUniverse",
  "refreshLaunchScan",
  "refreshRaydiumRadar",
  "refreshRaydiumPaperLane",
  "scheduleRaydiumPaperRefresh",
  "refreshOrcaPaperLane",
  "scheduleOrcaPaperRefresh",
  "refreshDlmmProPaperLane",
  "scheduleDlmmProPaperRefresh",
  "rejectCandidatesForPool",
  "loadUniverseSafetyExclusions",
  "recordUniverseSafetyExclusion",
  "clearUniverseSafetyExclusion",
  "pruneClosedPaperFeeAccruals",
  "shouldKeepLastUniverse",
  "resolveRaydiumPaperObservations",
  "persistRaydiumPaperRows",
  "logRaydiumPaperChanges",
  "resolveOrcaPaperObservations",
  "persistOrcaPaperRows",
  "logOrcaPaperChanges",
  "resolveDlmmProPaperObservations",
  "persistDlmmProPaperRows",
  "logDlmmProPaperChanges",
] as const;

const POOL_SCREENING_KEYS = [
  "findPendingProposal",
  "parseAprObsRing",
  "runnerAprMaxGapMs",
  "recordRunnerAprObservation",
  "trackRunnerApr",
  "shouldPreserveCachedBlacklist",
  "readDatapiObservation",
  "resolveDatapiStats",
  "lowestEnabledLaneTvlFloorUsd",
  "resolveSecondaryPoolStats",
  "prefetchColdPathCachesForCycle",
  "secondaryFeeRateForPool",
  "resolvePoolStats",
  "capturePoolSnapshot",
  "classifyFreezeTrust",
  "screenPoolSafety",
  "screenHolderClusters",
  "recordHolderClusterRejection",
  "screenFreezeAuthority",
  "classifyFreezeLegs",
  "describeFreezeLegs",
  "resolveUnknownFreezeLegs",
  "gatePoolQuality",
] as const;

const POST_CYCLE_KEYS = [
  "refreshAgentState",
  "persistCycleHealth",
  "pruneSystemOneReservationsIfSupported",
  "runDueSnapshotRetention",
  "persistSystemOneGateStateIfReady",
  "reserveSystemOneBudget",
  "discardSystemOneBudgetReservation",
  "flushSystemOneBatchQueue",
  "logPendingSystemOneFailure",
  "persistAndLinkFlushedVerdict",
  "logFlushedSystemOneSuccess",
  "readClosedLedgerForCycle",
  "assessCycleHerding",
  "evaluateCycleRealizedPnlHalt",
  "runPoolPnlKillSwitch",
  "runCycleSettlementPhase",
  "maybeReclaimEmptyAtaRent",
  "resolveCycleExecutionFailuresPause",
  "resolveCycleCoreDataPause",
  "expectsPoolsToScan",
  "accountCoreDataAvailability",
  "solEquityTracksEnabled",
  "effectiveSolPriceForEquity",
  "readLiveSolPriceForEquity",
  "readCoherentLiveWalletValuation",
  "markWalletValuationMeasured",
  "markWalletValuationUnmeasured",
  "readLiveCycleWalletValuation",
  "reconcileCycleWalletBalance",
  "applyRefreshedWalletValuation",
  "reconcileCycleWallet",
  "refreshCycleSolBudget",
  "logWalletComposition",
  "decidePoolsInCycle",
  "finalizeScanCycle",
  "appendPoolLegMints",
  "collectMarketRiskMints",
  "collectLaunchRiskMints",
  "collectHeldPoolRiskMints",
  "forkScanSetTokenRiskPrefetch",
  "prefetchDatapiDetailsForCycle",
  "runScanCycle",
] as const;

function minimalRuntime(config: Partial<LiveProgramRuntime["config"]>): LiveProgramRuntime {
  return { config } as unknown as LiveProgramRuntime;
}

describe("cycle helper factories (#889 slice 4)", () => {
  it("createDecisionRiskHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createDecisionRiskHelpers(
      minimalRuntime({ agentProposalMode: "autonomous" }),
      frame,
    );
    expect(Object.keys(helpers).sort()).toEqual([...RISK_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createExitEvaluationHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createExitEvaluationHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...EXIT_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createRebalanceEvaluationHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createRebalanceEvaluationHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...REBALANCE_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("Object.assign attaches the risk helpers and resolveQueuedProposal returns null outside supervised mode", async () => {
    const frame = {} as LivePoolFrame;
    Object.assign(
      frame,
      createDecisionRiskHelpers(minimalRuntime({ agentProposalMode: "autonomous" }), frame),
    );
    const proposal = await Effect.runPromise(frame.resolveQueuedProposal(Date.now()));
    expect(proposal).toBeNull();
    expect(frame.resolveQueuedProposal).toBeTypeOf("function");
  });

  it("Object.assign attaches the exit helpers and computeIlDominance skips a blind mark", () => {
    const frame = { isStaleRead: () => false } as unknown as LivePoolFrame;
    Object.assign(frame, createExitEvaluationHelpers(minimalRuntime({}), frame));
    const pos = { valueMarkKnown: false, positionId: "pos-1" } as unknown as PositionRecord;
    expect(frame.computeIlDominance(pos)).toBeNull();
  });

  it("Object.assign attaches the rebalance helpers and bidaskFlipHalfWidth resolves its width", () => {
    const frame = { rangeHalfWidth: 12 } as unknown as LivePoolFrame;
    Object.assign(
      frame,
      createRebalanceEvaluationHelpers(
        minimalRuntime({ maxRebalanceRangeBins: 200, bidaskFlipHalfWidthBins: 0 }),
        frame,
      ),
    );
    expect(frame.bidaskFlipHalfWidth()).toBe(12);

    const configuredFrame = { rangeHalfWidth: 12 } as unknown as LivePoolFrame;
    Object.assign(
      configuredFrame,
      createRebalanceEvaluationHelpers(
        minimalRuntime({ maxRebalanceRangeBins: 200, bidaskFlipHalfWidthBins: 4 }),
        configuredFrame,
      ),
    );
    expect(configuredFrame.bidaskFlipHalfWidth()).toBe(4);
  });

  it("createPoolSignalsHelpers exposes the exact helper set without adding frame keys", () => {
    const frame = { advisory: {} } as unknown as LivePoolFrame;
    const helpers = createPoolSignalsHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...POOL_SIGNALS_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual(["advisory"]);
    // The System One shadow log stays a nested advisory field, never a frame key.
    expect(frame.advisory.runShadowLog).toBeTypeOf("function");
  });

  it("createPoolValuationHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createPoolValuationHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...POOL_VALUATION_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createEntryGateHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createEntryGateHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...ENTRY_GATE_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createPoolSupportHelpers exposes the exact helper set without mutating the runtime", () => {
    const rt = minimalRuntime({});
    const helpers = createPoolSupportHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual([...POOL_SUPPORT_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(rt)).toEqual(["config"]);
  });

  it("Object.assign attaches the signals helpers and parsePositiveMetaNumber parses metadata", () => {
    const frame = {
      advisory: {},
      stalePositionIds: new Set(["pos-1"]),
    } as unknown as LivePoolFrame;
    Object.assign(frame, createPoolSignalsHelpers(minimalRuntime({}), frame));
    expect(frame.isStaleRead({ positionId: "pos-1" } as unknown as PositionRecord)).toBe(true);
    expect(frame.isStaleRead({ positionId: "pos-2" } as unknown as PositionRecord)).toBe(false);
    expect(frame.parsePositiveMetaNumber("12.5")).toBe(12.5);
    expect(frame.parsePositiveMetaNumber("0")).toBeNull();
    expect(frame.parsePositiveMetaNumber(null)).toBeNull();
  });

  it("Object.assign attaches the valuation helpers and knownPairSiblings fails open when the guard is off", () => {
    const rt = minimalRuntime({ siblingPoolGuardEnabled: false });
    const frame = {} as LivePoolFrame;
    Object.assign(frame, createPoolValuationHelpers(rt, frame));
    const candidate = { statsSource: "datapi", tokenX: "A", tokenY: "B" } as unknown as Parameters<
      LivePoolFrame["knownPairSiblings"]
    >[0];
    expect(frame.knownPairSiblings(candidate)).toBeNull();
  });

  it("Object.assign attaches the entry-gate helpers and normalLaneEntryEligible follows the lane", () => {
    const frame = { entryEligible: true, hotLane: null } as unknown as LivePoolFrame;
    Object.assign(frame, createEntryGateHelpers(minimalRuntime({}), frame));
    expect(frame.normalLaneEntryEligible()).toBe(true);
    const hotFrame = { entryEligible: true, hotLane: {} } as unknown as LivePoolFrame;
    Object.assign(hotFrame, createEntryGateHelpers(minimalRuntime({}), hotFrame));
    expect(hotFrame.normalLaneEntryEligible()).toBe(false);
  });

  it("Object.assign attaches the pool-support helpers and resolveTailPosition reads the tracked map", () => {
    const rt = minimalRuntime({});
    Object.assign(rt, createPoolSupportHelpers(rt));
    const decision = { action: "HOLD" } as unknown as AgentDecision;
    const tail = rt.resolveTailPosition(new Map(), decision, "pool-1");
    expect(tail).toEqual({ pos: undefined, hasOpenPosition: false });
  });

  it("createClaimFeesHelpers exposes claimAllFees without mutating the runtime", () => {
    const rt = minimalRuntime({});
    const helpers = createClaimFeesHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual(["claimAllFees"]);
    expect(helpers.claimAllFees).toBeTypeOf("function");
    expect(Object.keys(rt)).toEqual(["config"]);
  });

  it("createPoolScreeningHelpers exposes the exact helper set without mutating the runtime", () => {
    const rt = minimalRuntime({});
    const helpers = createPoolScreeningHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual([...POOL_SCREENING_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(rt)).toEqual(["config"]);
    expect(helpers.findPendingProposal([], "pool-1", 1000, 0)).toBeUndefined();
    expect(helpers.parseAprObsRing(null)).toEqual([]);
  });

  it("createScanUniverseHelpers exposes the exact helper set without mutating the runtime", () => {
    const rt = minimalRuntime({});
    const helpers = createScanUniverseHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual([...SCAN_UNIVERSE_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(rt)).toEqual(["config"]);
  });

  it("createPostCycleHelpers merges the post-cycle bundles without mutating the runtime", () => {
    const rt = minimalRuntime({});
    const helpers = createPostCycleHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual([...POST_CYCLE_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(rt)).toEqual(["config"]);
  });

  it("createStartupHelpers exposes the runtime surface without mutating the runtime", () => {
    const rt = minimalRuntime({ entrySizeFloorUsd: 42 });
    const helpers = createStartupHelpers(rt);
    expect(Object.keys(helpers).sort()).toEqual([...STARTUP_KEYS].sort());
    expect(Object.keys(rt)).toEqual(["config"]);
    expect(helpers.derivedMoney).toBeTypeOf("object");
    expect(helpers.derivedMoneySnapshot).toBeTypeOf("object");
    Object.assign(rt, helpers);
    expect(rt.entryFloorUsd()).toBe(42);
    expect(rt.todayIso()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
