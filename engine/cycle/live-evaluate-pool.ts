/**
 * Top-level per-pool evaluation orchestrator extracted from program.ts. The
 * ordered statement sequence is preserved verbatim; cohesive helper modules
 * under engine/cycle/* implement the individual gates and phases.
 */

import { decideDailyDrawdownPass } from "../daily-drawdown-pause.js";
import { positionsForPool } from "../execution-helpers.js";
import { isStableOrSol } from "../market-gate.js";
import { EntryPrepService } from "../services.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { failOpenPromise } from "../promise-seam.js";
import { drawdownPct, usdToSol } from "../sol-equity.js";
import { riskConfigFromAppConfig } from "../risk-service.js";
import { DEFAULT_MAX_NEGATIVE_DRIFT_BINS } from "../strategy-service.js";
import { isHighVolatility, resolveRangeHalfWidth } from "../strategy-service.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  withQuantizedAccount,
  withQuantizedPolicy,
} from "./quantized-pool-context.js";
import { matchStrategyLane } from "./strategy-lane.js";
import {
  DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
  isHighVolatilityPriceBps,
} from "../volatility-units.js";
import { volumeAuthMilliOf } from "../volume-auth-floor.js";
import { AgentCycle, AgentDecision } from "../types.js";
import { dynamicFeeRegimeGateConfig, observeDynamicFeeRegime } from "./dynamic-fee-regime.js";
import {
  flushPendingDailyBaselineWrite,
  queueDailyBaselinePersist,
} from "./daily-baseline-stage.js";
import { createDecisionExecutionHelpers } from "./live-decision-execution.js";
import { createDecisionRiskHelpers } from "./live-decision-risk.js";
import {
  createEntryGateHelpers,
  loadBloodEntryGeometryKernelDecisions,
  needsBloodEntryGeometry,
} from "./live-entry-gates.js";
import { runEnterSlotPhase } from "./live-entry-lanes.js";
import { createExitEvaluationHelpers } from "./live-exit-evaluation.js";
import { createPoolSignalsHelpers } from "./live-pool-signals.js";
import { createPoolValuationHelpers } from "./live-pool-valuation.js";
import { createRebalanceEvaluationHelpers } from "./live-rebalance-evaluation.js";
import { toRiskPosition } from "./position-reconcile.js";
import { computeDailyDrawdownPct, resolveRedeployPortfolioValueUsd } from "./program-policy.js";
import {
  evaluateSiblingGuard,
  rememberSiblingVampTick,
  siblingGuardGateConfig,
  siblingVampHistoryFor,
} from "./sibling-guard.js";
import * as Effect from "effect/Effect";
import type { BonusStageVerdict } from "../bonus-stage.js";
import type { DailyDrawdownPauseStatus } from "../daily-drawdown-pause.js";
import { createPoolAdvisoryFrame, type LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { buildDailySeedContributions, prospectiveLaneFor } from "./runtime-lane-helpers.js";

type EvaluatePoolHelpers = Pick<LivePoolFrame, "evaluateDailyDrawdown">;

function createEvaluatePoolHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): EvaluatePoolHelpers {
  // Daily drawdown: rollover reset + safety-pause arm/resolve.
  function evaluateDailyDrawdown(): Effect.Effect<{ dailyDrawdownPct: number }, Error> {
    return Effect.gen(function* () {
      // Live equity is only trustworthy when this cycle's coherent wallet
      // valuation succeeded. A stale/unmeasured wallet (RPC outage, partial
      // snapshot) must never seed a baseline, arm/resolve a pause, or
      // fabricate a drawdown; keep existing pause latches untouched until a
      // clean read returns.
      if (!rt.config.paperTrading && rt.cycleWalletValuationMeasured !== true) {
        rt.dailyDrawdownPct = 0;
        rt.dailyDrawdownPctSol = 0;
        return { dailyDrawdownPct: 0 };
      }
      const dayRolledOver = rt.dailyBaselineDay !== frame.dayKey;
      if (dayRolledOver) {
        rt.dailyBaselineDay = frame.dayKey;
        const realizedTodayUsd = yield* rt.db
          .getDailyRealizedPnlSum(frame.dayStart)
          .pipe(Effect.catch(() => Effect.succeed(0)));
        rt.dailyBaselineEquityUsd = frame.portfolioValueUsd - realizedTodayUsd;
        // SOL twin seed, mirroring the USD seed exactly:
        // baselineSol = equitySol(now) − Σ realized_pnl_sol(closed today).
        // Unknown price or unavailable SOL realized sum → SOL baseline
        // unknown today (persisted as the empty sentinel); never seeded
        // mid-day later, which would understate the day's drawdown.
        const solPriceForSeed = rt.effectiveSolPriceForEquity();
        const equitySolAtSeed = usdToSol(frame.portfolioValueUsd, solPriceForSeed);
        let realizedTodaySol: number | null = null;
        if (equitySolAtSeed !== null && rt.db.getDailyRealizedPnlSumSol !== undefined) {
          realizedTodaySol = yield* rt.db
            .getDailyRealizedPnlSumSol(frame.dayStart)
            .pipe(Effect.catch(() => Effect.succeed<number | null>(null)));
        }
        rt.dailyBaselineEquitySol =
          equitySolAtSeed !== null && realizedTodaySol !== null
            ? equitySolAtSeed - realizedTodaySol
            : null;
        rt.dailyBaselineSolPriceUsd = rt.dailyBaselineEquitySol !== null ? solPriceForSeed : null;
        rt.dailyBaselineSeedContributions = buildDailySeedContributions(rt, frame.dayKey);
        rt.pendingDailyBaselineWrite = yield* queueDailyBaselinePersist(
          rt,
          rt.dailyBaselineSeedContributions,
        );
      } else {
        rt.pendingDailyBaselineWrite = yield* flushPendingDailyBaselineWrite(rt);
      }
      rt.dailyDrawdownPct = computeDailyDrawdownPct(
        rt.dailyBaselineEquityUsd,
        frame.portfolioValueUsd,
      );
      rt.dailyDrawdownPctSol = drawdownPct(
        rt.dailyBaselineEquitySol,
        usdToSol(frame.portfolioValueUsd, rt.effectiveSolPriceForEquity()),
      );
      // Issue #148: a latched daily_drawdown pause must not outlive the
      // condition that raised it. The daily baseline re-seeds on rollover but
      // the pause itself only cleared via `prism resume` — auto-resolve it
      // mode-aware so a fresh-day baseline (or a recovered drawdown) does not
      // leave the agent silently paused. Resolution and arming are ONE
      // mutually exclusive decision: the old resolve→arm sequence re-armed a
      // still-breached pause in the same pass, hiding the breach behind a
      // fresh trigger timestamp. A later pass may still re-arm a real breach.
      function applyDailyDrawdownLatch(dayRolledOver: boolean): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (rt.autonomousExecution === null) return;
          const pauseStatus: DailyDrawdownPauseStatus =
            rt.activeSafetyPause === null || rt.activeSafetyPause.resolvedAt !== null
              ? "none"
              : rt.activeSafetyPause.reason === "daily_drawdown"
                ? "daily_drawdown"
                : "other";
          const decision = decideDailyDrawdownPass({
            pauseStatus,
            mode: rt.autonomousExecution.mode,
            dailyDrawdownPct: rt.dailyDrawdownPct,
            maxDailyDrawdownPct: rt.config.maxDailyDrawdownPct,
            dayRolledOver,
            solDailyDrawdownPct: rt.dailyDrawdownPctSol,
            maxSolDailyDrawdownPct: rt.config.maxSolDailyDrawdownPct,
            solDailyDrawdownEnabled: rt.config.solDailyDrawdownEnabled,
          });
          if (decision.resolve) {
            if (rt.activeSafetyPause === null) return;
            rt.activeSafetyPause = { ...rt.activeSafetyPause, resolvedAt: Date.now() };
          } else if (decision.arm) {
            rt.activeSafetyPause = {
              walletAddress: rt.autonomousExecution.walletAddress,
              agentInstanceId: rt.autonomousExecution.agentInstanceId,
              reason: "daily_drawdown",
              triggeredAt: Date.now(),
              resolvedAt: null,
            };
          } else {
            return;
          }
          yield* rt.db.saveSafetyPause(rt.activeSafetyPause).pipe(Effect.catch(() => Effect.void));
        });
      }

      yield* applyDailyDrawdownLatch(dayRolledOver);
      return { dailyDrawdownPct: rt.dailyDrawdownPct };
    });
  }
  return { evaluateDailyDrawdown };
}

export function installEvaluatePool(rt: LiveProgramRuntime): void {
  rt.evaluatePool = (
    poolAddress: string,
    cycle: AgentCycle,
    executedExitPools: Set<string>,
    systemOneLossStreaks: ReadonlyMap<string, number> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision>, Error, EntryPrepService> =>
    runEvaluatePool(rt, poolAddress, cycle, executedExitPools, systemOneLossStreaks);
}

function runEvaluatePool(
  rt: LiveProgramRuntime,
  poolAddress: string,
  cycle: AgentCycle,
  executedExitPools: Set<string>,
  systemOneLossStreaks: ReadonlyMap<string, number> | null,
): Effect.Effect<ReadonlyArray<AgentDecision>, Error, EntryPrepService> {
  // oxlint-disable-next-line complexity -- ordered per-pool setup/gate sequence preserved from program.ts.
  return Effect.gen(function* () {
    // SAFETY: the frame is populated by the ordered setup statements below and the
    // installed helpers before any read; mirrors the original closure bindings.
    const frame = {} as LivePoolFrame;
    frame.poolAddress = poolAddress;
    frame.cycle = cycle;
    frame.executedExitPools = executedExitPools;
    frame.advisory = createPoolAdvisoryFrame(systemOneLossStreaks);
    Object.assign(frame, createPoolValuationHelpers(rt, frame));
    Object.assign(frame, createExitEvaluationHelpers(rt, frame));
    Object.assign(frame, createPoolSignalsHelpers(rt, frame));
    Object.assign(frame, createRebalanceEvaluationHelpers(rt, frame));
    Object.assign(frame, createEntryGateHelpers(rt, frame));
    Object.assign(frame, createDecisionRiskHelpers(rt, frame));
    Object.assign(frame, createDecisionExecutionHelpers(rt, frame));
    Object.assign(frame, createEvaluatePoolHelpers(rt, frame));
    frame.cycleId = frame.cycle.cycleId;
    // Defined before the gate-phase call: maintenance refresh closures below
    // run when the gate phase throws (issue #232), before `entryGates` exists.
    frame.solBidResearch = solBidResearchActive(
      rt.config.solBidResearchEnabled,
      rt.config.paperTrading,
    );
    frame.advisory.lossStreak =
      frame.advisory.lossStreaks === null
        ? null
        : (frame.advisory.lossStreaks.get(frame.poolAddress) ?? 0);
    // True when entry gates failed on a pool with held positions and this
    // cycle runs the minimal exit-only context (no ENTER/REBALANCE/hot lane).
    frame.gateDegraded = false;
    const entryGatesOutcome = yield* frame.runEntryGatesWithPositionMaintenance();
    if (entryGatesOutcome.halt) return entryGatesOutcome.halt;
    frame.entryGates = entryGatesOutcome;
    frame.metrics = frame.entryGates.metrics;
    frame.hasRecentWarning = frame.entryGates.quality.hasRecentWarning;
    frame.entryEligible = frame.entryGates.quality.entryEligible;
    frame.safetyRejected = frame.entryGates.safetyRejected;
    frame.known24hPriceChangePct = frame.entryGates.known24hPriceChangePct;
    frame.previousTvlUsd = frame.entryGates.previousSnapshot?.tvlUsd ?? null;
    frame.freshPoolStateTvlUsd = frame.entryGates.rawPoolTvlUsd;
    // Per-pool-cycle memo for the TVL-drop corroboration fallback read (only
    // used when the fresh cycle pool read carried no on-chain TVL).
    frame.tvlDropCorroborationRead = undefined;
    frame.pool = frame.entryGates.pool;
    // Normal gate path returns freshly fetched state; the degraded path
    // reports false when it had to reuse a cached/snapshot pool.
    frame.poolStateFresh =
      "poolStateFresh" in frame.entryGates ? frame.entryGates.poolStateFresh : true;
    frame.datapiStats = frame.entryGates.datapiStats;
    frame.datapiStatsObservedAtMs = frame.entryGates.datapiStatsObservedAtMs;
    frame.datapiStatsPreservedDiscoveryFallback =
      frame.entryGates.datapiStatsPreservedDiscoveryFallback;
    frame.poolFeeAprPct = frame.entryGates.poolFeeAprPct;
    frame.runnerAprOutlier = frame.entryGates.runnerAprOutlier;
    frame.isMarketRunner = frame.entryGates.isMarketRunner;
    frame.isMarketRunnerCandidate = frame.entryGates.isMarketRunnerCandidate;
    frame.w15Signals = frame.entryGates.w15Signals;
    frame.mintAuthorityRunnerExempt = frame.entryGates.mintAuthorityRunnerExempt;
    // Fetched this cycle for metrics; paper accrual (#324) values its bin
    // reserves for the measured fee share — captured here because the
    // gate-phase union only narrows at this site.
    frame.cycleBinArray = frame.entryGates.binArray;
    // ─── v0.8 opt-in quality signals (computed once per pool-cycle) ───────
    // Dynamic-fee regime: the per-pool ratio ring is advanced here (one
    // observation per cycle) so the ENTER burst damper and the fee-death
    // signal read the same print. Disabled → inert (no ring writes).
    // A DEGRADED cycle reuses cached/snapshot pool state: its fee prints are
    // not a fresh observation, so they pass through as unknown (a break in
    // the fee-death streak) instead of being appended as a new tick — a
    // repeated stale low print could otherwise satisfy the confirmation run
    // and force mature positions to exit on the next fresh cycle.
    frame.dynamicFeeRegime = observeDynamicFeeRegime({
      config: dynamicFeeRegimeGateConfig(rt.config),
      poolAddress: frame.poolAddress,
      dynamicFeePct: frame.poolStateFresh
        ? (frame.pool.dynamicFeePct ?? frame.datapiStats?.dynamicFeePct ?? null)
        : null,
      baseFeePct: frame.poolStateFresh
        ? (frame.pool.baseFeePct ?? frame.datapiStats?.baseFeePct ?? null)
        : null,
      // Source-print identity: a positionless pool reuses a cached discovery
      // row for up to the refresh interval, so the SAME fee print can be
      // read on consecutive scan cycles. `poolStateFresh` only vouches for
      // the pool read, not for the fee print — dedupe by the Data API
      // observation time so repeated reads never satisfy the confirmation run
      // (null = detail fetch, a genuinely new print).
      observedAtMs: frame.datapiStatsObservedAtMs,
    });
    frame.siblingCandidate = {
      address: frame.poolAddress,
      tvlUsd: frame.pool.tvlUsd,
      volume24hUsd: frame.pool.volume24hUsd,
      fees24hUsd: frame.pool.fees24hUsd,
    };
    frame.siblingPeers = frame.knownPairSiblings(frame.pool);
    frame.siblingObservedAtMs = Date.now();
    frame.siblingGuard = evaluateSiblingGuard({
      config: siblingGuardGateConfig(rt.config),
      candidate: frame.siblingCandidate,
      siblings: frame.siblingPeers,
      // Vampire confirmation is tick-counted: without the persisted ring
      // every cycle would start the streak at 1 and the warning could never
      // fire. Read the PRIOR ticks, evaluate, then record this observation.
      vampHistory:
        frame.siblingPeers === null ? undefined : siblingVampHistoryFor(frame.poolAddress),
      nowMs: frame.siblingObservedAtMs,
    });
    if (frame.siblingPeers !== null) {
      rememberSiblingVampTick({
        poolAddress: frame.poolAddress,
        candidate: frame.siblingCandidate,
        siblings: frame.siblingPeers,
        observedAtMs: frame.siblingObservedAtMs,
      });
    }
    // Decision rules
    frame.feeIlRatio = frame.metrics.feeIlRatio;
    frame.volumeAuth = frame.metrics.volumeAuthenticity;
    frame.volumeAuthMilli = volumeAuthMilliOf(frame.metrics);
    frame.tvlVelocity = frame.metrics.tvlVelocity;
    frame.binUtilization = frame.metrics.binUtilization;
    // Bonus-stage verdicts computed in Phase 1 (keyed by positionId) and
    // consumed in Phase 2 to hold the token side instead of repositioning.
    frame.bonusStageByPosition = new Map<string, BonusStageVerdict>();
    // ── Per-position tracking ───────────────────────────────────────────
    // A pool may hold several positions (tight+wide pairs). Every position
    // gets independent OOR tracking, value estimation, and its own
    // EXIT/REBALANCE/HOLD decision; the pool gets at most one ENTER.
    frame.poolPositions = positionsForPool(rt.trackedPositions, frame.poolAddress).sort(
      (a, b) => a.timestamp - b.timestamp || a.positionId.localeCompare(b.positionId),
    );
    // Stale-read sets for this pool-cycle (populated after the value
    // refresh loop below; the gate closures above read them at call time).
    // A stale position's currentValueUsd is the blind fallback mark:
    // mark-projection exits must not vote on it, adds on the pool are
    // blocked, and past the hard limit the position is force-exited.
    frame.stalePositionIds = new Set<string>();
    frame.staleForcedExitIds = new Set<string>();
    frame.staleSinceMsByPosition = new Map<string, number>();
    // OOR tracking must run before EXIT conditions so that out-of-range
    // cycle counts accumulate even when fee/IL triggers an EXIT. A cached
    // active bin is not current market state — mutating OOR/range counters
    // from it would fabricate a position leaving/entering range.
    if (frame.poolStateFresh) {
      for (const pos of frame.poolPositions) {
        yield* frame.trackPositionRange(pos, frame.pool);
      }
    }
    // Per-cycle external-close reconcile: one position fetch per pool,
    // matched per position pubkey so a sibling's external close only
    // removes its own record.
    frame.poolPositions = yield* frame.reconcileExternalCloses(frame.poolPositions);
    const __poolDriftMetrics = rt.resolvePoolDriftMetrics(
      rt.binHistory,
      frame.poolAddress,
      rt.config.volatilityLookbackSnapshots,
    );
    frame.netDriftBins = __poolDriftMetrics.netDriftBins;
    frame.volatilityStddev = __poolDriftMetrics.volatilityStddev;
    frame.volatilityBins = __poolDriftMetrics.volatilityBins;
    frame.recentBins = __poolDriftMetrics.recentBins;
    // Single edge-quantized pool context (Slice 1 ABI): built once after the
    // hydrated metrics/drift inputs are known; every covered gate reads it.
    frame.quantizedPool = buildQuantizedPoolFacts({
      poolAddress: frame.poolAddress,
      pool: frame.pool,
      metrics: frame.metrics,
      netDriftBins: frame.netDriftBins,
      activeBinId: frame.pool.activeBinId,
      feeAprPct: frame.poolFeeAprPct,
    });
    frame.advisory.idleConsult = {
      judgments: null,
      fromCache: false,
      cacheAgeMs: null,
      verdictId: null,
    };
    frame.advisory.oorState = null;
    frame.advisory.cooldownActive = false;
    frame.advisory.onChainFreezeEnabled = null;
    frame.advisory.cacheKey = "";
    // Wave 9: resolve the entry/rebalance range half-width once per
    // pool-cycle — static baseline (ENTRY_RANGE_HALF_WIDTH_BINS or the
    // binStep tier), scaled by σ when VOLATILITY_ADAPTIVE_RANGES is on.
    // σ=0 (cold start, <2 snapshots) yields the bounded baseline.
    frame.rangeHalfWidth = resolveRangeHalfWidth({
      binStep: frame.pool.binStep,
      configuredBaseHalfWidth: rt.config.entryRangeHalfWidthBins,
      adaptiveEnabled: rt.config.volatilityAdaptiveRanges,
      volatilityStddev: frame.volatilityStddev,
      maxFullRangeBins: rt.config.maxRebalanceRangeBins,
      minPriceCoveragePct: rt.config.minRangeHalfWidthPct,
    });
    // Bear-lane TA state for this pool-cycle: loaded lazily by the
    // [ta-gate] ENTER check (Gecko daily bars primary, measured snapshot
    // closes fallback) and consumed by the normal ENTER push + idle
    // redeploy capture. Null = unknown (cold/junk/disabled) — fail-open.
    frame.poolTaSignal = null;
    frame.poolTaDip = null;
    // AX-X falling-knife input: whether either leg is non-major (the
    // known ~24h change arrives via entryGates). Consumed only by the
    // runner/launch drift gates when bin drift is unknown.
    frame.poolHasNonMajorLeg = !(
      isStableOrSol(frame.pool.tokenX, rt.config.stablecoinMints ?? new Set<string>()) &&
      isStableOrSol(frame.pool.tokenY, rt.config.stablecoinMints ?? new Set<string>())
    );
    frame.bonusStageSupportCache = null;
    frame.supportRangeTaCache = null;
    // Value estimation per position (feeds the trailing stop and the
    // REBALANCE gas gate); OOR counters above are persisted by the same save.
    //
    // PRIMARY mark: the real on-chain position value (adapter reads the
    // position's actual X/Y bin holdings and prices them — captures genuine
    // IL). FALLBACK: the HODL-anchored mark (price revaluation of the
    // recorded entry legs) or, when entry legs are unknown, the cost basis.
    // The old bin-drift heuristic is gone: it fabricated 10-40% drawdowns
    // from sub-1% price moves, so the trailing stop fired every cycle and
    // churned positions open/closed with ~zero realized P&L (live
    // deployments saw 340+ positions in 2.5 weeks and −$218 of churn).
    // getPositionValueUsd is optional in the service contract (test mocks)
    // and never fails — null falls through to the price-anchored mark.
    for (const pos of frame.poolPositions) {
      yield* frame.refreshPositionValue(pos, frame.pool, frame.poolStateFresh);
    }
    // Derive this cycle's stale set from the tracker (live mode only —
    // paper marks are local, so the guard is a no-op in paper trading).
    rt.stalePositionReads.prune(new Set(rt.trackedPositions.keys()));
    if (!rt.config.paperTrading) {
      for (const pos of frame.poolPositions) {
        const staleStatus = rt.stalePositionReads.status(
          pos.positionId,
          Date.now(),
          rt.staleReadThresholds,
        );
        if (!staleStatus.stale) continue;
        frame.stalePositionIds.add(pos.positionId);
        frame.staleSinceMsByPosition.set(pos.positionId, staleStatus.sinceLastSuccessMs);
        if (staleStatus.forcedExit) frame.staleForcedExitIds.add(pos.positionId);
      }
    }
    // Hot-window exits must see the range/value state refreshed above. The
    // earlier gate pass only admits the lane; evaluating it before refresh
    // let a newly out-of-range position wait one extra cycle.
    frame.hotLane = frame.gateDegraded
      ? null
      : yield* rt.runHotWindowLane(
          frame.poolAddress,
          frame.pool,
          frame.datapiStats,
          frame.safetyRejected,
          frame.datapiStatsObservedAtMs,
        );
    // ── Phase 1: EXIT evaluation per position ───────────────────────────
    // Pool-level degradation (TVL drop, fake volume, low fee/IL) exits
    // every position on the pool; the trailing stop is per position.
    frame.rawDecisions = [...(frame.hotLane ?? [])];
    // Below-market SOL bids are still capital-protection territory even though
    // the hot lane owns their lifecycle: re-arm depeg/drain, IL dominance and
    // the position loss cap (symmetric hot positions are untouched).
    if (frame.hotLane !== null) yield* frame.pushHotBidSovereignExits();
    frame.advisory.sizingVerdictIdForEnter = null;
    frame.poolExitFired = frame.rawDecisions.some((decision) => decision.action === "EXIT");
    yield* frame.alertW15Signals();
    // Launch peak-fee pruning (Launch Mode v2): drop entries whose position
    // closed or left the launch lane (EXIT execution deletes the row from
    // trackedPositions in the decision tail). In-memory only — the time-box
    // exit backstops a restart.
    frame.pruneLaunchPeakFees();
    frame.pruneFeeDecayPeaks();
    yield* frame.runPhase1ExitEvaluation();
    // SystemOne shadow consult AFTER capital-protecting EXITs: poolExitFired is
    // now assigned, and advisory latency never delays an EXIT or W15
    // alert. ENTER-candidate pools only. Judgments feed the paper-only
    // stress soft gate at the normal ENTER slot below (fresh re-consult
    // there when the shadow verdict came from cache — the validated gate
    // keeps today's inputs).
    frame.advisory.consult = yield* frame.advisory.runShadowLog();
    frame.advisory.judgments = frame.advisory.consult.judgments;
    // Paper entries spend the same liquid cash that backs portfolio equity;
    // otherwise the original seed can size new entries after it has already
    // been deployed. Live entries keep the reconciled chain balance.
    frame.walletBalanceUsd = rt.config.paperTrading
      ? Math.max(rt.paperCashUsd, 0)
      : rt.lastWalletBalanceUsd;
    // Paper portfolio value = cash ledger + open marks. Live portfolio
    // value = reconciled wallet + open marks.
    frame.openPositions = Array.from(rt.trackedPositions.values()).map(toRiskPosition);
    frame.portfolioValueUsd = resolveRedeployPortfolioValueUsd(
      rt.config.paperTrading,
      rt.adapter.hasWallet(),
      rt.paperCashUsd + rt.paperRentLockedUsd,
      frame.walletBalanceUsd,
      frame.openPositions,
      rt.dlmmProLiveOpenEquityUsd,
    );
    frame.dayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
    frame.dayKey = new Date(frame.dayStart).toISOString().slice(0, 10);
    frame.drawdownOutcome = yield* frame.evaluateDailyDrawdown();
    rt.dailyDrawdownPct = frame.drawdownOutcome.dailyDrawdownPct;
    frame.recentPnlUsd = frame.openPositions.reduce((sum, pos) => sum + pos.unrealizedPnlUsd, 0);
    // ── Phase 2: REBALANCE / HOLD per surviving position ────────────────
    frame.decidedPositionIds = new Set(
      frame.rawDecisions.map((d) => d.positionId).filter((id): id is string => id !== undefined),
    );
    frame.recoveryLookback = Math.max(2, rt.config.oorRecoveryLookbackCycles);
    // F4: slice the history to the configured recovery lookback window.
    // The full ring buffer is sized to hold at least
    // max(volatilityLookbackSnapshots, oorRecoveryLookbackCycles); volatility
    // uses the full buffer while recovery slices to its own window.
    frame.recoveryBins =
      frame.recentBins.length > frame.recoveryLookback
        ? frame.recentBins.slice(frame.recentBins.length - frame.recoveryLookback)
        : frame.recentBins;
    frame.highVol =
      rt.config.volatilityExitStddev !== undefined
        ? isHighVolatility(frame.volatilityStddev, rt.config.volatilityExitStddev)
        : yield* failOpenPromise(
            "cycle.high-volatility-blood",
            () =>
              isHighVolatilityPriceBps(
                frame.volatilityStddev,
                frame.pool.binStep,
                rt.config.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
              ),
            () => false,
          );
    if (!frame.gateDegraded) {
      if (needsBloodEntryGeometry(rt, frame)) {
        yield* loadBloodEntryGeometryKernelDecisions(rt, frame);
      }
      yield* frame.runPhase2Evaluation();
    }
    // Momentum-aware metrics for the weighted score: the momentum term reads
    // netDriftBins, which is only known after metrics construction, so it
    // rides on a derived copy (audit rows keep the original metrics).
    frame.momentumMetrics = { ...frame.metrics, netDriftBins: frame.netDriftBins };
    // Prospective lane for ENTER-side gates (AX-L): branch precedence
    // classifier over facts already computed for this pool-cycle.
    frame.prospectiveLane = prospectiveLaneFor(
      rt,
      frame.poolAddress,
      frame.hotLane !== null,
      frame.isMarketRunner(frame.poolAddress),
    );
    const liveLane = frame.prospectiveLane;
    frame.quantized = withQuantizedPolicy(
      withQuantizedAccount(
        buildQuantizedPoolContext({ pool: frame.quantizedPool, position: null }),
        buildQuantizedAccountFacts(
          {
            portfolioValueUsd: frame.portfolioValueUsd,
            walletBalanceUsd: frame.walletBalanceUsd,
            recentPnlUsd: frame.recentPnlUsd,
            openPositions: frame.openPositions.map((position) => ({
              positionId: position.id,
              poolAddress: position.poolAddress,
              lowerBinId: position.lowerBinId,
              upperBinId: position.upperBinId,
              depositedUsd: position.depositedUsd,
              currentValueUsd: position.currentValueUsd,
            })),
            activeBinId: frame.pool.activeBinId,
          },
          frame.poolAddress,
        ),
      ),
      buildQuantizedDecisionPolicy({
        lane: liveLane,
        ilProtectionEnabled: rt.config.ilProtectionEnabled === true,
        minFeeIlRatio: rt.laneThresholds[liveLane].minFeeIlRatio,
        feeIlHardFloor: rt.config.minFeeIlRatio,
        entryVolumeAuthMin: rt.config.entryVolumeAuthMin,
        volumeAuthThreshold: rt.laneThresholds[liveLane].volumeAuthThreshold,
        maxNegativeDriftBins:
          rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
        weightedEntryScoreThreshold: rt.config.weightedEntryScoreThreshold,
        momentumReferenceBins: rt.config.entryMomentumReferenceBins,
        momentumConfBoost: rt.config.entryMomentumConfBoost,
        momentumScoreWeight: rt.config.entryMomentumScoreWeight,
        signalWeights: rt.laneSignalWeights[liveLane],
        minPoolTvlUsd: rt.config.minPoolTvlUsd,
        laneMinTvlUsd: liveLane === "launch" ? (rt.config.launchScanMinTvlUsd ?? 5_000) : undefined,
        risk: riskConfigFromAppConfig(rt.config),
      }),
    );
    // Resolve the prospective lane through the typed StrategyLane contract
    // (Slice 1 adapter): behavior-identical to the classifier result above.
    frame.prospectiveLane = matchStrategyLane(frame.quantized).id;
    yield* frame.gateHotWindowEntry();
    frame.enterGateRejected =
      frame.gateDegraded || frame.safetyRejected || !frame.checkEnterPoolEligibility(false);
    frame.enterGateRejected = yield* frame.checkEnterWalletReadGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterTokenBlockGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterWalletRefreshGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterBackoffGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterCooldownGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterUtcSessionGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterPoolLossMemoryGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterChurnGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.checkEnterWashGate(frame.enterGateRejected);
    frame.enterGateRejected = yield* frame.evaluateFallenAngelEnter(frame.enterGateRejected);
    // (quality gates moved above; dispatch continues below)
    frame.enterGateRejected = yield* frame.checkEnterQualityGates(frame.enterGateRejected);
    frame.enterCandidate = yield* frame.evaluateEnterCandidate(frame.enterGateRejected);
    frame.enterGateRejected = frame.enterCandidate.rejected;
    yield* runEnterSlotPhase(rt, frame);
    // An empty hold needs no short-circuit: the tail below iterates
    // rawDecisions and yields [] when there is nothing to decide.
    yield* frame.pushDefaultHold(frame.enterGateRejected);
    // ── Per-decision tail: overlay → supervised → risk → execution → audit.
    // Decisions run sequentially so a queued proposal consumed by one
    // decision is gone for the next, and so executions mutate tracking in
    // a deterministic order (per-position decisions first, ENTER last).
    frame.finalDecisions = [];
    frame.entryPrep = yield* EntryPrepService;
    // Resolve the deposit distribution for entries: a concrete configured
    // shape is used as-is; `auto` picks per pool from the recent volatility
    // regime (see recommendStrategy). `spot` is the default.
    frame.entryStrategySpec = yield* failOpenPromise(
      "cycle.entry-strategy-spec-blood",
      () =>
        rt.resolveEntryStrategySpec(
          rt.config.entryStrategyType,
          frame.volatilityStddev,
          rt.config.volatilityExitStddev,
          frame.netDriftBins,
          undefined,
          undefined,
          frame.pool.binStep,
          rt.config.volatilityExitPriceBps,
          rt.config.volatilityExitStddev,
        ),
      () => "spot" as const,
    );
    yield* rt.processDecisionTail(
      frame.rawDecisions,
      frame.poolAddress,
      rt.trackedPositions,
      frame.finalDecisions,
      frame.runDecisionPreRisk,
      frame.evaluateDecisionRisk,
      frame.executeDecisionTail,
      frame.refreshPostExecutionWallet,
      frame.recordPostExecutionAudit,
      frame.updatePostExecutionBookkeeping,
      frame.cycleId,
      frame.advisory.sizingVerdictIdForEnter,
    );
    // Stored drawdown must reflect post-execution equity: an empty-reap
    // baseline correction or a live close can change both baseline and
    // portfolio after the pre-dispatch computation, and the cycle-tail
    // pause check reads dailyDrawdownPct.
    frame.postOpenPositions = Array.from(rt.trackedPositions.values()).map(toRiskPosition);
    frame.postWalletBalanceUsd = rt.config.paperTrading
      ? Math.max(rt.paperCashUsd, 0)
      : rt.lastWalletBalanceUsd;
    frame.postPortfolioValueUsd = resolveRedeployPortfolioValueUsd(
      rt.config.paperTrading,
      rt.adapter.hasWallet(),
      rt.paperCashUsd + rt.paperRentLockedUsd,
      frame.postWalletBalanceUsd,
      frame.postOpenPositions,
      rt.dlmmProLiveOpenEquityUsd,
    );
    if (rt.config.paperTrading || rt.cycleWalletValuationMeasured) {
      rt.dailyDrawdownPct = computeDailyDrawdownPct(
        rt.dailyBaselineEquityUsd,
        frame.postPortfolioValueUsd,
      );
      rt.dailyDrawdownPctSol = drawdownPct(
        rt.dailyBaselineEquitySol,
        usdToSol(frame.postPortfolioValueUsd, rt.effectiveSolPriceForEquity()),
      );
    } else {
      // A post-execution wallet refresh failed (or the exit left valuation
      // unmeasured): never feed a stale/incomplete wallet into drawdown
      // arming. Entries are blocked by [wallet-read] until a clean read.
      rt.dailyDrawdownPct = 0;
      rt.dailyDrawdownPctSol = 0;
    }
    return frame.finalDecisions;
  });
}
