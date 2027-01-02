/**
 * Cycle telemetry, wallet/settlement orchestration, pause handling, scan-loop
 * scheduling helpers and post-cycle maintenance extracted from program.ts.
 */

import { announceSafetyPauseTransition, emitCycleCompleteFrom } from "./cycle-signal.js";
import { decayExecutionFailureCounter } from "../autonomous-runtime.js";
import { EPOCH_REGRESSION_CHECK_CYCLES, watchCurrentEpochRegression } from "../epoch-regression.js";
import { dlmmProLiveCycleHookInput, runDlmmProLiveCycleHook } from "./dlmm-pro-live-cycle-hook.js";
import { recordConfigHistory } from "../config-history.js";
import { reloadConfigAtCycleBoundary } from "../config/hot-reload.js";
import { logCycleComplete } from "./cycle-rpc-telemetry.js";
import { createLogger } from "../logger.js";
import { consecutiveLossStreaksByPool } from "../pool-pnl-kill-switch.js";
import { refreshMarketStageTelemetry } from "./market-stage-telemetry.js";
import { EntryPrepService } from "../services.js";
import { AgentCycle } from "../types.js";
import { settleWireMeterResponses, snapshotAndResetWireBytes } from "../wire-meter.js";
import { recordCyclePolicyAuditRows } from "./cycle-policy-audit.js";
import { logger } from "./cycle-support.js";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { createPostCycleAgentStateHelpers } from "./post-cycle-agent-state.js";
import { createPostCycleGuardHelpers } from "./post-cycle-guards.js";
import { createPostCycleWalletHelpers } from "./post-cycle-wallet.js";
import { createPostCycleScanTailHelpers } from "./post-cycle-scan-tail.js";
import { createPostCyclePrefetchHelpers } from "./post-cycle-prefetch.js";
import { recordCycleEquitySnapshot } from "./equity-snapshot-stage.js";
import { refreshDerivedMoney } from "./derived-money-audit.js";
import { flushPendingDailyBaselineWrite } from "./daily-baseline-stage.js";
import { refreshThresholdsAfterReload } from "./lane-evolution-stage.js";
import { updateBloodOrchestratorShadowCadence } from "./blood-orchestrator-shadow.js";

const wireBytesLogger = createLogger("wire-bytes");

/**
 * Run diagnostics persistence (audit + pool snapshots) inside one SQLite
 * transaction when the DB layer exposes a batch seam; fail-open flush (a
 * failed diagnostic write never aborts the cycle) and pass-through otherwise.
 */
function withDiagnosticPersistenceBatch<A, E, R>(
  rt: LiveProgramRuntime,
  cycleId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const begin = rt.db.beginPersistenceBatch;
  const flush = rt.db.flushPersistenceBatch;
  if (begin === undefined || flush === undefined) return effect;
  return begin().pipe(
    Effect.andThen(effect),
    Effect.ensuring(
      flush().pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logger.warn("Batched audit/snapshot persistence failed", {
              cycleId,
              error: String(cause),
            });
          }),
        ),
      ),
    ),
  );
}

type PostCycleHelpers = ReturnType<typeof createPostCycleAgentStateHelpers> &
  ReturnType<typeof createPostCycleGuardHelpers> &
  ReturnType<typeof createPostCycleWalletHelpers> &
  ReturnType<typeof createPostCycleScanTailHelpers> &
  ReturnType<typeof createPostCyclePrefetchHelpers> &
  Pick<LiveProgramRuntime, "runScanCycle">;

export function createPostCycleHelpers(rt: LiveProgramRuntime): PostCycleHelpers {
  let lastEpochRegressionCheckCycle = Number.NEGATIVE_INFINITY;

  const runScanCycle = (): Effect.Effect<void, never, EntryPrepService> => {
    const cycleId = randomUUID();
    let completedCycle: AgentCycle | null = null;
    let cycleCompleted = false;
    // oxlint-disable-next-line complexity -- one long cycle coordinator; the epoch-regression check is a single guard.
    return Effect.gen(function* () {
      const configReloadApplied = yield* reloadConfigAtCycleBoundary(rt.config);
      if (configReloadApplied) {
        // Only an applied SIGHUP reload records a hot-reload config event;
        // a no-op cycle must not replay/parse the whole config-history ledger.
        yield* recordConfigHistory({ db: rt.db, source: "hot-reload" });
        const riskPollMs = rt.config.positionRiskPollMs ?? 0;
        updateBloodOrchestratorShadowCadence({
          scanIntervalMs: rt.config.scanIntervalMs,
          riskSubTickMs: riskPollMs > 0 && riskPollMs < rt.config.scanIntervalMs ? riskPollMs : 0,
        });
      }
      const refreshedThresholds = refreshThresholdsAfterReload(rt);
      rt.evolvedThresholds = refreshedThresholds.evolvedThresholds;
      rt.laneThresholds = refreshedThresholds.laneThresholds;
      // Slice 4: EXIT-sovereign DLMM Pro reconcile/monitor runs FIRST; a default-off empty book is a no-op.
      yield* runDlmmProLiveCycleHook(dlmmProLiveCycleHookInput(rt));
      yield* refreshDerivedMoney(rt); // AX-DERIVE (re-run below once the SOL price lands)
      rt.coreDataFailuresThisCycle = 0;
      rt.cycleAppliedProposalIds = new Set<string>();
      rt.pendingDailyBaselineWrite = yield* flushPendingDailyBaselineWrite(rt);
      // Prune APR observations older than the previous cycle: rotation
      // consumers may read an incumbent not yet re-scanned this cycle, so
      // last-cycle entries must survive — but entries from pools that left
      // the scan set must not validate rotation arms or yield baselines
      // forever.
      for (const [addr, entry] of rt.poolFeeAprByAddress) {
        if (entry.scanCount < rt.scanCount - 1) rt.poolFeeAprByAddress.delete(addr);
      }
      rt.assessCycleHerding();
      // Advisory plugin state: default-off host is null (no storage I/O).
      if (rt.advisoryHost !== null) {
        yield* rt.advisoryHost.hydrate(rt);
        rt.advisoryHost.clearCycleBookkeeping(rt);
      }
      const closedLedgerForCycle = yield* rt.readClosedLedgerForCycle();
      const systemOneLossStreaks = closedLedgerForCycle.available
        ? yield* Effect.tryPromise(() =>
            consecutiveLossStreaksByPool(closedLedgerForCycle.rows),
          ).pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
      const cycleRealizedPnlHalted = yield* rt.evaluateCycleRealizedPnlHalt();
      yield* rt.runPoolPnlKillSwitch(closedLedgerForCycle.rows);

      const cycle: AgentCycle = {
        cycleId,
        startedAt: Date.now(),
        poolsScanned: 0,
        poolsDecided: 0,
        poolsExecuted: 0,
        poolsFailed: 0,
        decisions: [],
        totalGasCostSol: 0,
        paperTrading: rt.config.paperTrading,
        rollingRealizedPnlHalted: cycleRealizedPnlHalted,
        kellySizeInputs: closedLedgerForCycle.kellyInputs,
      };
      completedCycle = cycle;
      // Capture the opening PnL-audit boundary on the first cycle, before any
      // early return can skip past it (see firstPnlAuditBoundary).
      if (rt.firstPnlAuditBoundary === 0) rt.firstPnlAuditBoundary = cycle.startedAt;

      logger.info("Scan cycle started", { cycleId: cycle.cycleId });

      // Settlement recovery runs before optional scan warmups so a cold
      // Meteora/DLMM batch cannot delay orphan recovery, settlement jobs, or
      // the overdue-settlement check.
      const oldestSettlementAgeMs = yield* rt.runCycleSettlementPhase();
      // Post-settlement + periodic empty-ATA rent sweep (live only, fail-open).
      yield* rt.maybeReclaimEmptyAtaRent();

      yield* rt.refreshAutonomousCandidates(rt.scanCount);
      yield* rt.refreshFallenAngelCandidates(rt.scanCount);
      yield* rt.refreshMarketUniverse(Date.now());
      yield* rt.refreshLaunchScan(Date.now());
      // The universe refresh may have rebuilt the market top-K — make the
      // fresh active set visible to the "no pools" check and the scan loop.
      yield* Effect.tryPromise(() => rt.rebuildPoolsToScan()).pipe(Effect.catch(() => Effect.void));
      yield* rt.forkScanSetTokenRiskPrefetch();
      yield* rt.prefetchDatapiDetailsForCycle();
      yield* rt.prefetchColdPathCachesForCycle();
      // BR19b: one batched 6 B active-bin slice read for the whole scan set
      // (≤100 pools per getMultipleAccounts) instead of one per pool inside
      // the sequential loop. Optional on AdapterApi so test doubles stay
      // valid; the adapter method itself is fail-open.
      const prefetchActiveSlices = rt.adapter.prefetchActiveSlices;
      if (prefetchActiveSlices !== undefined) {
        yield* prefetchActiveSlices(rt.poolsToScan).pipe(Effect.catchCause(() => Effect.void));
      }

      yield* rt.resolveCycleExecutionFailuresPause();
      if (rt.poolsToScan.length === 0) {
        logger.info(
          "No pools configured — skipping cycle (run 'prism setup', set WATCHLIST_POOLS, or enable MARKET_SCAN_ENABLED=true)",
        );
        // Issue #182: a skipped cycle is a quiet cycle — no execution failure
        // was possible, so the consecutive counter decays like any other
        // quiet cycle (otherwise recovery lags behind skipped cycles).
        rt.executionFailuresThisCycle = 0;
        rt.consecutiveExecutionFailures = decayExecutionFailureCounter(
          rt.consecutiveExecutionFailures,
          rt.executionFailuresThisCycle,
        );
        // The one path where an expected-but-empty scan set is observable:
        // this return skips finalizeScanCycle, so without this the
        // core_data_unavailable breaker could never see a discovery outage.
        yield* rt.accountCoreDataAvailability(0, rt.expectsPoolsToScan() ? 1 : 0);
        yield* refreshMarketStageTelemetry(rt, cycleId);
        yield* rt.runDueSnapshotRetention(Date.now());
        yield* rt.refreshRaydiumRadar(Date.now());
        yield* rt.scheduleRaydiumPaperRefresh(Date.now());
        yield* rt.scheduleOrcaPaperRefresh(Date.now());
        yield* rt.scheduleDlmmProPaperRefresh(Date.now());
        cycle.completedAt = Date.now();
        yield* rt.persistCycleHealth(cycle);
        yield* recordCycleEquitySnapshot(rt, cycle.cycleId);
        yield* announceSafetyPauseTransition(rt.alertSvc, rt.activeSafetyPause);
        cycleCompleted = true;
        return;
      }

      // F6: tick paper-trading day counter once per cycle.
      if (rt.config.paperTrading) {
        yield* rt.tickPaperDays;
      }

      yield* rt.reconcileCycleWallet();
      yield* rt.refreshCycleSolBudget();
      yield* refreshMarketStageTelemetry(rt, cycleId);
      yield* rt.logWalletComposition();

      // Follow-up 3655404926: every pool whose EXIT actually executes this cycle
      // (paper + live, deterministic or agent-adjusted). The redeploy pass
      // excludes these so an exit can never be followed by a same-cycle re-entry
      // — the no-exit-and-reenter invariant (AGENTS.md §multiple-positions).
      const executedExitPools = new Set<string>();
      // Reset AFTER the issue #182 resolve block above: the resolver reads the
      // PREVIOUS cycle's failure count, and this cycle's failures start counting
      // from here (recordExecutionOutcome increments it during the pool loop).
      rt.executionFailuresThisCycle = 0;
      rt.cycleWalletPositionHeads = null;

      yield* withDiagnosticPersistenceBatch(
        rt,
        cycle.cycleId,
        rt.decidePoolsInCycle(cycle, executedExitPools, systemOneLossStreaks),
      );

      yield* rt.finalizeScanCycle(cycle, oldestSettlementAgeMs);
      yield* recordCycleEquitySnapshot(rt, cycle.cycleId);
      if (rt.scanCount - lastEpochRegressionCheckCycle >= EPOCH_REGRESSION_CHECK_CYCLES) {
        lastEpochRegressionCheckCycle = rt.scanCount;
        yield* watchCurrentEpochRegression({
          db: rt.db,
          memory: rt.memory,
          alert: rt.alertSvc,
        });
      }
      // Observability-only refresh runs after settlement, pool decisions, and
      // finalization so a slow Raydium request can never delay trading work or
      // consume the new-pool scan-cycle budget.
      yield* rt.refreshRaydiumRadar(Date.now());
      yield* rt.scheduleRaydiumPaperRefresh(Date.now());
      yield* rt.scheduleOrcaPaperRefresh(Date.now());
      yield* rt.scheduleDlmmProPaperRefresh(Date.now());
      cycleCompleted = true;
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          recordCyclePolicyAuditRows(rt, cycleId),
          // Teardown is telemetry: its failure must never replace the cycle's result.
          Effect.tryPromise(async () => {
            await settleWireMeterResponses();
            const wireSnapshot = snapshotAndResetWireBytes();
            const hasWire =
              wireSnapshot.totals.count > 0 ||
              wireSnapshot.totals.totalBytes > 0 ||
              wireSnapshot.local.totalBytes > 0 ||
              wireSnapshot.wireCredits > 0;
            if (hasWire) {
              wireBytesLogger.info("cycle", { cycleId, ...wireSnapshot });
            }
            rt.pruneClosedPaperFeeAccruals();
            if (!cycleCompleted || completedCycle === null) return;
            const cycle = completedCycle;
            const completedAt = cycle.completedAt ?? Date.now();
            // In-process observers (record-and-replay) take the completion edge here.
            emitCycleCompleteFrom(cycle);
            logCycleComplete(rt, cycle, wireSnapshot, completedAt);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() =>
                logger.warn("Cycle teardown telemetry failed", { cause: String(cause) }),
              ),
            ),
          ),
        ),
      ),
    );
  };
  return {
    ...createPostCycleAgentStateHelpers(rt),
    ...createPostCycleGuardHelpers(rt),
    ...createPostCycleWalletHelpers(rt),
    ...createPostCycleScanTailHelpers(rt),
    ...createPostCyclePrefetchHelpers(rt),
    runScanCycle,
  };
}
