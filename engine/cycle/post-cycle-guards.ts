/**
 * Cycle-level guards before/after the scan: closed-ledger snapshot, regime
 * herding assessment, rolling PnL halt, pool kill switch, settlement phase,
 * safety-pause arm/resolve and core-data availability accounting extracted
 * from post-cycle-maintenance.ts.
 */

import {
  CORE_DATA_PAUSE_FAILURE_THRESHOLD,
  mergePersistedOrphanJobs,
  oldestActiveSettlementAgeMs,
  persistSweptSettlementJobs,
  processSettlementJobsWithAlerts,
  settlementOverduePauseAction,
  type SettlementOverduePauseAction,
  shouldAutoResolveCoreDataPause,
  shouldAutoResolveExecutionFailuresPause,
  sweepOrphanSettlementPlans,
} from "../autonomous-runtime.js";
import {
  REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY,
  parseRealizedPnlHaltOverrideBaseline,
  trailingRealizedPnlSumSol,
  trailingRealizedPnlSumUsd,
} from "../pnl-halt.js";
import { rollingPnlHaltKernel } from "../blood-ops-market-guards-kernels.js";
import { readClosedLedgerForCycle as readClosedLedgerCycle } from "./closed-ledger-read.js";
import { assessHerding, herdingBlocksEntry } from "../regime-gate.js";
import { failOpenPromise } from "../promise-seam.js";
import { SafetyPauseRecord, SettlementJobRecord } from "../types.js";
import { logger } from "./cycle-support.js";
import {
  armConsecutiveLossCooldowns,
  armTrailingPnlCooldowns,
  isSafetyPauseArmed,
  updateCoreDataFailureCounter,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { PoolPnlObservation } from "../pool-pnl-kill-switch.js";
import type { ReturnSeries } from "../regime-gate.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type PostCycleGuardHelpers = Pick<
  LiveProgramRuntime,
  | "readClosedLedgerForCycle"
  | "assessCycleHerding"
  | "evaluateCycleRealizedPnlHalt"
  | "runPoolPnlKillSwitch"
  | "runCycleSettlementPhase"
  | "maybeReclaimEmptyAtaRent"
  | "resolveCycleExecutionFailuresPause"
  | "resolveCycleCoreDataPause"
  | "expectsPoolsToScan"
  | "accountCoreDataAvailability"
>;

export function createPostCycleGuardHelpers(rt: LiveProgramRuntime): PostCycleGuardHelpers {
  /** Once-per-cycle closed-ledger snapshot for the PnL guards (fail-open read). */
  function readClosedLedgerForCycle(): ReturnType<typeof readClosedLedgerCycle> {
    return readClosedLedgerCycle({
      db: rt.db,
      config: rt.config,
      poolsToScan: rt.poolsToScan,
      advisoryNeedsLedger: rt.advisoryHost?.needsClosedLedger(rt) ?? false,
    });
  }
  // ── Regime gate: once-per-cycle herding assessment ──────────────────
  // ORCA (arXiv:2604.17251): systemic stress shows up as cross-asset
  // correlation collapse into lockstep BEFORE price indicators react.
  // Computed from the in-memory per-pool bin history (bin ids map
  // monotonically to price, so deltaBins × ln(1+binStep/1e4) is the
  // per-cycle return — no oracle needed). Advisory-only: an unknown or
  // sub-threshold regime changes nothing; a herding regime blocks NEW
  // ENTERs for THIS cycle only (exits are never touched). Fail-open by
  // construction: too few comparable pools → known:false → no block.
  function assessCycleHerding(): void {
    rt.cycleHerdingBlock = false;
    const seriesByPool = new Map<string, ReturnSeries>();
    for (const [addr, bins] of rt.binHistory) {
      const bs = rt.binStepByAddress.get(addr) ?? 0;
      if (!Number.isFinite(bs) || bs <= 0 || bins.length < 2) continue;
      const factor = Math.log(1 + bs / 10_000);
      seriesByPool.set(
        addr,
        bins.slice(1).map((b, i) => (b - bins[i]!) * factor),
      );
    }
    // The bin-history ring caps at max(VOLATILITY_LOOKBACK_SNAPSHOTS,
    // OOR_RECOVERY_LOOKBACK_MS, 2) entries = cap−1 return points per
    // pool. Derive the minimum from the REAL cap — demanding more points
    // than the ring can ever hold would keep the assessment permanently
    // unknown (silent fail-open dead code). Floor 6: fewer points make
    // pairwise correlation noise; below that stay unknown instead.
    const herdingMinPoints = Math.min(12, Math.max(6, rt.binHistoryCap - 1));
    const herding = assessHerding(seriesByPool, { minPoints: herdingMinPoints });
    rt.cycleHerdingAssessment = herding.known ? herding : null;
    if (rt.config.regimeHerdingGateEnabled !== true) return;
    rt.cycleHerdingBlock =
      herding.known &&
      herdingBlocksEntry(herding, {
        edgeDensityThreshold: rt.config.regimeHerdingEdgeThreshold,
        meanCorrThreshold: rt.config.regimeHerdingCorrThreshold,
      });
    if (herding.known) {
      logger.info(
        `[regime-gate] herding known: pairs=${herding.pairCount} meanCorr=${herding.meanCorrelation.toFixed(3)} edgeDensity=${herding.edgeDensity.toFixed(2)} block=${rt.cycleHerdingBlock}`,
      );
    }
  }
  // Rolling realized-PnL loss halt (REALIZED_PNL_HALT_*): computed ONCE per
  // cycle from the closed-position ledger so a single cycle shares one
  // consistent verdict across every ENTER lane (the risk gate consumes it
  // for normal/market/runner/launch/fallen-angel/proposals).
  // The anti-bleed breaker for churn lanes that burn swap/spread cost + IL
  // faster than fee capture. Recomputed next cycle → auto-lifts when the
  // strategy nets back above the threshold. Fail-open on a DB read failure
  // (leaves the flag false — no unexpected freeze) with a warning.
  //
  // Operator override (`prism resume --pnl-halt`): a persisted baseline
  // timestamp excludes closes at/before it from the window, so a halt that
  // deadlocked at 0 open positions (no new closes can net it back up) lifts
  // immediately and only fresh post-override losses can re-arm it. A missing
  // or unreadable baseline fails open to the legacy whole-ledger window.
  function evaluateCycleRealizedPnlHalt(): Effect.Effect<boolean, never> {
    if (!(rt.config.realizedPnLHaltEnabled ?? false)) return Effect.succeed(false);
    return Effect.gen(function* () {
      const rawOverride = yield* rt.db
        .getMetadata(REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const sinceClosedAtMs = parseRealizedPnlHaltOverrideBaseline(rawOverride);
      // AX-R denomination switch: a negative SOL threshold sums SOL-denominated
      // closes instead of USD (SOL beta never trips/clears the halt); 0 keeps
      // the USD path byte-identical.
      const solThreshold = rt.config.realizedPnLHaltThresholdSol ?? 0;
      const useSol = solThreshold < 0;
      const haltWindow = rt.config.realizedPnLHaltWindow ?? 100;
      // AX-PERF: newest-window known realizations from SQL (baseline +
      // null/finite filtering SQL-side, identical ordering semantics);
      // the JS rolling functions re-apply the same filters idempotently.
      const closesForHalt = yield* rt.db
        .getRecentClosedRealizations({ limit: haltWindow, useSol, sinceClosedAtMs })
        .pipe(Effect.catch(() => Effect.succeed([])));
      const thresholdUsd = rt.config.realizedPnLHaltThresholdUsd ?? -20;
      const rollingSum = useSol
        ? trailingRealizedPnlSumSol(closesForHalt, haltWindow, { sinceClosedAtMs })
        : trailingRealizedPnlSumUsd(closesForHalt, haltWindow, { sinceClosedAtMs });
      const haltVerdict = yield* failOpenPromise(
        "cycle.rolling-pnl-halt-blood",
        () =>
          rollingPnlHaltKernel({
            sum: rollingSum,
            threshold: useSol ? solThreshold : thresholdUsd,
            scale: useSol ? 1_000_000 : 100,
          }),
        () => null,
      );
      // Fail SAFE: an unavailable kernel never freezes the engine.
      const halted = haltVerdict ?? false;
      if (halted) {
        const thresholdText = useSol
          ? `${solThreshold.toFixed(4)} SOL`
          : `$${(rt.config.realizedPnLHaltThresholdUsd ?? -20).toFixed(0)}`;
        logger.warn(
          `[rolling-pnl-halt] trailing realized PnL across last ${haltWindow} closes < ${thresholdText} — pausing new ENTERs; EXIT/REBALANCE remain free${sinceClosedAtMs !== undefined ? ` (post-override window since ${new Date(sinceClosedAtMs).toISOString()})` : ""}`,
        );
      }
      return halted;
    });
  }
  // Pool-local realized-PnL kill switch. This only arms a persisted
  // ENTER cooldown; open positions remain in the active scan set and
  // continue through the normal EXIT/REBALANCE path. The latest position
  // id is included in the reason so an expired cooldown is not repeatedly
  // re-armed from the exact same stale ledger observation.
  function runPoolPnlKillSwitch(
    closedPositionsForCycle: ReadonlyArray<PoolPnlObservation>,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (rt.config.poolPnlKillSwitchEnabled ?? false) {
        yield* armTrailingPnlCooldowns({
          db: rt.db,
          closedPositions: closedPositionsForCycle,
          minClosedPositions: rt.config.poolPnlKillSwitchMinClosedPositions ?? 10,
          thresholdUsd: rt.config.poolPnlKillSwitchThresholdUsd ?? -15,
          cooldownMs: rt.config.poolPnlKillSwitchCooldownMs ?? 48 * 60 * 60 * 1000,
        });
      }
      const consecArm = resolveConsecutiveLossArmArgs(rt.config);
      if (consecArm !== null) {
        yield* armConsecutiveLossCooldowns({
          db: rt.db,
          closedPositions: closedPositionsForCycle,
          ...consecArm,
        });
      }
    });
  }
  function persistSafetyPause(pause: SafetyPauseRecord): Effect.Effect<boolean, never> {
    return rt.db.saveSafetyPause(pause).pipe(
      Effect.map(() => true),
      Effect.catch(() => Effect.succeed(false)),
    );
  }

  /** Retry persisting an armed pause whose earlier write failed; returns
   * true when the in-memory pause must be kept over the DB re-read. */
  function retryPendingSettlementPause(args: {
    readonly walletAddress: string;
    readonly agentInstanceId: string;
  }): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      const pendingPause = rt.activeSafetyPause;
      if (
        pendingPause === null ||
        pendingPause.reason !== "settlement_overdue" ||
        pendingPause.resolvedAt !== null
      ) {
        rt.settlementPauseWritePending = false;
        return false;
      }
      const dbPause = yield* rt.db
        .getSafetyPause(args.walletAddress, args.agentInstanceId)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (
        dbPause !== null &&
        dbPause.resolvedAt !== null &&
        dbPause.resolvedAt > pendingPause.triggeredAt
      ) {
        // Resolved externally (e.g. `prism resume`) after our failed arm:
        // operator intent wins over the stale pending write.
        rt.activeSafetyPause = dbPause;
        rt.settlementPauseWritePending = false;
        return false;
      }
      const persisted = yield* persistSafetyPause(pendingPause);
      if (!persisted) {
        logger.warn(
          "[settlement_overdue] safety-pause arm persistence retry failed — keeping the pause armed in memory (fail-closed)",
          {
            walletAddress: args.walletAddress,
            agentInstanceId: args.agentInstanceId,
            triggeredAt: pendingPause.triggeredAt,
          },
        );
        return true;
      }
      rt.settlementPauseWritePending = false;
      return false;
    });
  }

  /**
   * Apply the settlement_overdue arm/resolve decision without ever letting
   * a DB re-read overwrite an in-memory pause whose write failed (issue
   * #598): a failed arm stays armed fail-closed in memory and is retried
   * next cycle; a failed resolve reverts to armed (an unpersisted resolve
   * must not lift the pause) and is retried next cycle via the armed +
   * unstuck resolve path.
   */
  function applySettlementOverduePauseAction(args: {
    readonly pauseAction: SettlementOverduePauseAction;
    readonly settlementNow: number;
    readonly walletAddress: string;
    readonly agentInstanceId: string;
  }): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const { pauseAction, settlementNow, walletAddress, agentInstanceId } = args;
      let keepInMemoryPause = false;
      if (pauseAction.kind === "arm") {
        rt.activeSafetyPause = {
          walletAddress,
          agentInstanceId,
          reason: "settlement_overdue",
          triggeredAt: settlementNow,
          resolvedAt: null,
        };
        const persisted = yield* persistSafetyPause(rt.activeSafetyPause);
        if (!persisted) {
          keepInMemoryPause = true;
          rt.settlementPauseWritePending = true;
          logger.warn(
            "[settlement_overdue] safety-pause arm could not be persisted — keeping the pause armed in memory (fail-closed) and retrying next cycle",
            { walletAddress, agentInstanceId, triggeredAt: settlementNow },
          );
        } else {
          rt.settlementPauseWritePending = false;
        }
      } else if (pauseAction.kind === "resolve" && rt.activeSafetyPause !== null) {
        const armedPause = rt.activeSafetyPause;
        const resolvedPause = { ...armedPause, resolvedAt: settlementNow };
        rt.activeSafetyPause = resolvedPause;
        const persisted = yield* persistSafetyPause(resolvedPause);
        if (!persisted) {
          rt.activeSafetyPause = armedPause;
          keepInMemoryPause = true;
          logger.warn(
            "[settlement_overdue] safety-pause resolve could not be persisted — keeping the pause armed (fail-closed) and retrying next cycle",
            { walletAddress, agentInstanceId, triggeredAt: armedPause.triggeredAt },
          );
        } else {
          rt.settlementPauseWritePending = false;
        }
      } else if (rt.settlementPauseWritePending) {
        keepInMemoryPause = yield* retryPendingSettlementPause({ walletAddress, agentInstanceId });
      }
      if (!keepInMemoryPause) {
        rt.activeSafetyPause = yield* rt.db
          .getSafetyPause(walletAddress, agentInstanceId)
          .pipe(Effect.catch(() => Effect.succeed(rt.activeSafetyPause)));
      }
    });
  }

  /** Autonomous settlement phase: orphan sweep, job processing, overdue pause.
   * Returns the oldest stuck-settlement age for the cycle safety evaluation. */
  function runCycleSettlementPhase(): Effect.Effect<number, never> {
    if (!rt.autonomousExecution) return Effect.succeed(0);
    const autonomousExecution = rt.autonomousExecution;
    // Live close costs the settlement finalize debits (gas + claim txs), built once here.
    const settlementCloseCosts = {
      liveCloseTxCostUsd: rt.config.harvestTxCostUsdEst,
      ...(rt.config.feeCaptureHarvestCostUsd !== undefined
        ? { liveClaimTxCostUsd: rt.config.feeCaptureHarvestCostUsd }
        : undefined),
    };
    return Effect.gen(function* () {
      const settlementNow = Date.now();
      const listedSettlementJobs = yield* rt.db
        .listSettlementJobs(autonomousExecution.walletAddress, autonomousExecution.agentInstanceId)
        .pipe(
          Effect.map((jobs) => ({ available: true as const, jobs })),
          Effect.catch(() => Effect.succeed({ available: false as const, jobs: [] })),
        );
      let settlementJobs: SettlementJobRecord[] = [...listedSettlementJobs.jobs];
      // Issue #166: sweep unbacked wallet tokens into fresh sell jobs so a
      // stranded token is re-queued automatically; new jobs process this cycle.
      if (autonomousExecution.mode !== "shadow") {
        const orphanPlans = yield* sweepOrphanSettlementPlans({
          adapter: rt.adapter,
          db: rt.db,
          walletAddress: autonomousExecution.walletAddress,
          agentInstanceId: autonomousExecution.agentInstanceId,
          settlementMaxPendingMs: autonomousExecution.settlementMaxPendingMs,
          settlementDustUsd: autonomousExecution.settlementDustUsd,
          now: settlementNow,
          stablecoinMints: rt.config.stablecoinMints,
          ...(listedSettlementJobs.available
            ? { existingJobs: listedSettlementJobs.jobs }
            : undefined),
        });
        const persistedOrphanJobs = yield* persistSweptSettlementJobs(rt.db, orphanPlans);
        settlementJobs = mergePersistedOrphanJobs(settlementJobs, persistedOrphanJobs);
      }
      const processedJobs = yield* processSettlementJobsWithAlerts({
        adapter: rt.adapter,
        db: rt.db,
        jobs: settlementJobs,
        mode: autonomousExecution.mode,
        now: settlementNow,
        maxSwapSlippageBps: rt.config.maxSwapSlippageBps,
        settlementMaxImpactPct: rt.config.settlementMaxImpactPct,
        exitSettlementMaxImpactBps: rt.config.exitSettlementMaxImpactBps,
        settlementDustUsd: autonomousExecution.settlementDustUsd,
        // AX-R / #620: exit SOL price for the settlement-fill realized twin —
        // the full validated live cycle price, never the budget-capped
        // reserve estimate or the config fallback. Absent → SOL twin NULL.
        ...(rt.liveCycleSolPriceUsd !== null
          ? { solPriceUsd: rt.liveCycleSolPriceUsd }
          : undefined),
        ...settlementCloseCosts,
        alertSvc: rt.alertSvc,
      });
      // Issue #196 (clock skew): evaluate the overdue age against the SAME
      // clock the retry scheduling used (settlementNow) — a retry stamped
      // this cycle must never read as already-past against a fresher clock.
      const oldestSettlementAgeMs = oldestActiveSettlementAgeMs(
        processedJobs,
        settlementNow,
        rt.config.settlementMaxPendingMs,
      );
      const pauseAction = settlementOverduePauseAction({
        oldestStuckAgeMs: oldestSettlementAgeMs,
        settlementMaxPendingMs: rt.config.settlementMaxPendingMs,
        activePauseReason: rt.activeSafetyPause?.reason ?? null,
        activePauseResolved:
          rt.activeSafetyPause === null || rt.activeSafetyPause.resolvedAt !== null,
      });
      // Issue #166/#196: a settlement_overdue pause must not outlive the
      // settlements that raised it — auto-resolve once nothing is in
      // flight or every job is still progressing per policy. Issue #598:
      // the arm/resolve apply tracks write success so a failed persist
      // keeps the fail-closed in-memory latch instead of being overwritten
      // by the DB re-read.
      yield* applySettlementOverduePauseAction({
        pauseAction,
        settlementNow,
        walletAddress: autonomousExecution.walletAddress,
        agentInstanceId: autonomousExecution.agentInstanceId,
      });
      return oldestSettlementAgeMs;
    });
  }
  /**
   * Periodic + post-settlement empty-ATA rent reclaim sweep. Live-only
   * (paper mode no-op), fail-open, never touches trading PnL/loss halts.
   * Runs once per scan cycle after the settlement phase.
   */
  function maybeReclaimEmptyAtaRent(): Effect.Effect<void, never> {
    const reclaim = rt.adapter.reclaimAtaRent;
    if (reclaim === undefined) return Effect.void;
    if (rt.config.paperTrading === true) return Effect.void;
    if (rt.config.ataRentReclaimEnabled === false) return Effect.void;
    return reclaim().pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (
            !result.skipped &&
            (result.reclaimedAccounts.length > 0 || result.burnedAccounts.length > 0)
          ) {
            logger.info("empty-ATA rent reclaim sweep complete", {
              accounts: result.reclaimedAccounts.length,
              batches: result.batchCount,
              lamportsReclaimed: result.reclaimedLamports,
              txSignatures: result.txSignatures,
              dustBurnEnabled: result.dustBurnEnabled,
              dustBurnedAccounts: result.burnedAccounts.length,
              dustBurnedLamports: result.burnedLamports,
              dustUnresolvedBurns: Array.isArray(result.unresolvedBurns)
                ? result.unresolvedBurns.length
                : 0,
            });
          }
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("empty-ATA rent reclaim sweep failed (fail-open)", {
            error: String(cause),
          });
        }),
      ),
      Effect.asVoid,
    );
  }
  // Issue #182: an armed execution_failures pause must not outlive the
  // failure spike that raised it. Runs at the TOP of the cycle, before
  // any pool is decided — a resolved latch must not block the very cycle
  // that clears it. `prism resume` remains an operator override.
  function resolveCycleExecutionFailuresPause(): Effect.Effect<void, never> {
    const pause = rt.activeSafetyPause;
    if (
      rt.autonomousExecution &&
      pause !== null &&
      pause.resolvedAt === null &&
      pause.reason === "execution_failures" &&
      shouldAutoResolveExecutionFailuresPause({
        mode: rt.autonomousExecution.mode,
        consecutiveExecutionFailures: rt.consecutiveExecutionFailures,
        maxConsecutiveExecutionFailures: rt.config.maxConsecutiveExecutionFailures,
      })
    ) {
      return Effect.gen(function* () {
        rt.activeSafetyPause = { ...pause, resolvedAt: Date.now() };
        yield* rt.db.saveSafetyPause(rt.activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      });
    }
    return Effect.void;
  }
  // A latched `core_data_unavailable` pause must not outlive the outage that
  // raised it: it has no other resolver, so a single all-pools-failed cycle
  // (RPC outage, rate-limit ban) used to block ENTER/REBALANCE until an
  // operator ran `prism resume`. Mode-aware, like the execution-failures
  // resolver — but evaluated at the cycle TAIL, right after the failure
  // counter is recomputed, because the resolver needs two facts only the
  // finished cycle has: the fresh counter and whether the cycle actually
  // scanned anything. Clearing on an empty scan set would un-pause the agent
  // during an ongoing outage that produced no pools to fail.
  function resolveCycleCoreDataPause(poolsScannedThisCycle: number): Effect.Effect<void, never> {
    const pause = rt.activeSafetyPause;
    if (
      rt.autonomousExecution &&
      pause !== null &&
      pause.resolvedAt === null &&
      pause.reason === "core_data_unavailable" &&
      shouldAutoResolveCoreDataPause({
        mode: rt.autonomousExecution.mode,
        consecutiveCoreDataFailures: rt.consecutiveCoreDataFailures,
        poolsScannedThisCycle,
      })
    ) {
      return Effect.gen(function* () {
        rt.activeSafetyPause = { ...pause, resolvedAt: Date.now() };
        yield* rt.db.saveSafetyPause(rt.activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      });
    }
    return Effect.void;
  }
  /** True when the engine is configured to source pools from somewhere. */
  function expectsPoolsToScan(): boolean {
    return (
      rt.config.watchlistPools.length > 0 ||
      rt.config.marketScanEnabled === true ||
      rt.config.enablePoolDiscovery === true ||
      rt.config.autonomousTokenMode !== "off"
    );
  }
  /**
   * Core-data accounting for one cycle: advance the consecutive-failure
   * counter, then resolve or arm the `core_data_unavailable` pause.
   *
   * Called from BOTH cycle paths. A cycle that scans nothing returns before
   * `finalizeScanCycle`, so the counter was never advanced for the one outage
   * shape it exists to catch — discovery returning no pools at all. The pause
   * it arms blocks only ENTER/REBALANCE; EXIT stays free.
   */
  function accountCoreDataAvailability(
    poolsScanned: number,
    expectedPools: number,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.consecutiveCoreDataFailures = updateCoreDataFailureCounter(
        rt.consecutiveCoreDataFailures,
        poolsScanned,
        rt.coreDataFailuresThisCycle,
        expectedPools,
      );
      yield* rt.resolveCycleCoreDataPause(poolsScanned);
      if (
        rt.autonomousExecution &&
        !isSafetyPauseArmed(rt.activeSafetyPause) &&
        rt.consecutiveCoreDataFailures >= CORE_DATA_PAUSE_FAILURE_THRESHOLD
      ) {
        rt.activeSafetyPause = {
          walletAddress: rt.autonomousExecution.walletAddress,
          agentInstanceId: rt.autonomousExecution.agentInstanceId,
          reason: "core_data_unavailable",
          triggeredAt: Date.now(),
          resolvedAt: null,
        };
        yield* rt.db.saveSafetyPause(rt.activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      }
    });
  }
  function resolveConsecutiveLossArmArgs(config: LiveProgramRuntime["config"]) {
    const maxConsecLosses = config.poolPnlKillSwitchMaxConsecLosses ?? 0;
    if (!(maxConsecLosses > 0)) return null;
    return {
      maxConsecLosses,
      cooldownMs:
        config.poolPnlKillSwitchConsecCooldownMs ??
        config.poolPnlKillSwitchCooldownMs ??
        48 * 60 * 60 * 1000,
      minLossUsd: config.poolPnlKillSwitchMinLossUsd ?? 0.5,
      minLossPct: config.poolPnlKillSwitchMinLossPct ?? 0.01,
    };
  }

  return {
    readClosedLedgerForCycle,
    assessCycleHerding,
    evaluateCycleRealizedPnlHalt,
    runPoolPnlKillSwitch,
    runCycleSettlementPhase,
    maybeReclaimEmptyAtaRent,
    resolveCycleExecutionFailuresPause,
    resolveCycleCoreDataPause,
    expectsPoolsToScan,
    accountCoreDataAvailability,
  };
}
