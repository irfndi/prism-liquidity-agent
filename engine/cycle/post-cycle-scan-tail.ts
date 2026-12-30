/**
 * Per-pool decision loop and cycle-tail finalization extracted from
 * post-cycle-maintenance.ts.
 */

import { announceSafetyPauseTransition } from "./cycle-signal.js";
import { decayExecutionFailureCounter, shouldTriggerSafetyPause } from "../autonomous-runtime.js";
import { errorReporter } from "../error-reporter.js";
import { reportPnlAuditAlarm } from "./pnl-audit-alert.js";
import {
  expectedPoolsAfterBudgetSkips,
  nextPendingTail,
  shouldSkipNewPoolForCycleBudget,
  shouldSkipNewPoolForRpcReserve,
} from "../scan-set.js";
import { EntryPrepService } from "../services.js";
import { AgentCycle } from "../types.js";
import { logger } from "./cycle-support.js";
import { computeCycleUnrealizedPnl, isSafetyPauseArmed } from "./program-policy.js";
import { postEngineStatus } from "./proposal-dispatch.js";
import {
  createSystemOneBatchQueue,
  systemOneSizingConsumesFreshVerdicts,
} from "./systemone-runtime.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { prefetchTrackedPositionPrices } from "./post-cycle-prefetch.js";

type PostCycleScanTailHelpers = Pick<
  LiveProgramRuntime,
  "decidePoolsInCycle" | "finalizeScanCycle"
>;

export function createPostCycleScanTailHelpers(rt: LiveProgramRuntime): PostCycleScanTailHelpers {
  // Per-pool decision loop: one decision per held position plus at most one
  // ENTER per pool. A processing failure fails the pool, never the cycle.
  function decidePoolsInCycle(
    cycle: AgentCycle,
    executedExitPools: Set<string>,
    systemOneLossStreaks: ReadonlyMap<string, number> | null,
  ): Effect.Effect<void, never, EntryPrepService> {
    // AX-X cycle budget: poolsToScan is held-first (buildActiveScanSet), so
    // EXIT-relevant work on open positions runs before the new-candidate
    // tail. Once SCAN_CYCLE_BUDGET_MS (0 = disabled) is exhausted, remaining
    // NEW pools are skipped this cycle — held pools never are. Pools stay
    // sequential: evaluatePool mutates trackedPositions / paper cash / fee
    // APR rings / cycle counters and writes DB rows, so a read-only
    // prefetch split is not a safe concurrency win without restructuring it.
    const heldPoolAddresses = new Set<string>();
    for (const pos of rt.trackedPositions.values()) heldPoolAddresses.add(pos.poolAddress);
    const recordBudgetSkips = (count: number): void => {
      if (count <= 0) return;
      logger.info("[cycle-budget] Skipped new-pool evaluations past SCAN_CYCLE_BUDGET_MS", {
        cycleId: cycle.cycleId,
        skipped: count,
        budgetMs: rt.config.scanCycleBudgetMs ?? 0,
        elapsedMs: Date.now() - cycle.startedAt,
        heldPools: heldPoolAddresses.size,
      });
    };
    const recordRpcReserveSkips = (count: number, remainingFraction: number | null): void => {
      if (count <= 0) return;
      logger.info("[rpc-budget] Skipped new-pool evaluations inside the held-position reserve", {
        cycleId: cycle.cycleId,
        skipped: count,
        reservePct: rt.config.rpcHeldReservePct ?? 0,
        remainingFraction: remainingFraction === null ? null : Number(remainingFraction.toFixed(4)),
        heldPools: heldPoolAddresses.size,
      });
    };
    let cycleBudgetSkipped = 0;
    let rpcReserveSkipped = 0;
    let reserveFractionAtTrip: number | null = null;
    /**
     * One pool's skip decision, counted in the skip totals: the cycle time
     * budget first, then the RPC held-position reserve for a positionless
     * pool. Held pools are never skipped by either.
     */
    const shouldSkipPoolThisCycle = (isHeldPool: boolean, nowMs: number): boolean => {
      if (
        shouldSkipNewPoolForCycleBudget({
          budgetMs: rt.config.scanCycleBudgetMs ?? 0,
          cycleStartedAtMs: cycle.startedAt,
          nowMs,
          isHeldPool,
        })
      ) {
        cycleBudgetSkipped += 1;
        return true;
      }
      if (isHeldPool) return false;
      const remainingFraction = rt.adapter.getRpcBudgetRemainingFraction?.() ?? null;
      if (
        shouldSkipNewPoolForRpcReserve({
          reservePct: rt.config.rpcHeldReservePct ?? 0,
          remainingFraction,
          isHeldPool,
          hasHeldPositions: heldPoolAddresses.size > 0,
        })
      ) {
        if (rpcReserveSkipped === 0) reserveFractionAtTrip = remainingFraction;
        rpcReserveSkipped += 1;
        return true;
      }
      return false;
    };
    return Effect.gen(function* () {
      yield* prefetchTrackedPositionPrices(rt);
      // Single-pool scans keep the immediate consult (same-cycle soft gate);
      // multi-pool scans batch eligible cache misses at the scan boundary.
      // Deferred batch verdicts arrive AFTER sizing; a sizing-enabled scan
      // must consult inline per pool so the halve applies the same cycle.
      rt.systemOneBatchQueue = createSystemOneBatchQueue(
        rt.poolsToScan.length,
        systemOneSizingConsumesFreshVerdicts(rt.config),
      );
      const candidatePoolAddresses = rt.poolsToScan.filter(
        (poolAddress) => !heldPoolAddresses.has(poolAddress),
      );
      // Speculative DLMM prefetch for new candidates runs only after the
      // held-position pass, never on held-position EXIT decisions.
      let candidateDlmmPrefetchStarted = false;
      const prefetchCandidateDlmms = (): Effect.Effect<void, never> => {
        if (candidateDlmmPrefetchStarted) return Effect.void;
        candidateDlmmPrefetchStarted = true;
        const prefetchDlmms = rt.adapter.prefetchDlmms;
        if (prefetchDlmms === undefined || candidatePoolAddresses.length === 0) return Effect.void;
        return prefetchDlmms(candidatePoolAddresses).pipe(Effect.catchCause(() => Effect.void));
      };
      const evaluatedPositionlessPools = new Set<string>();
      for (const poolAddress of rt.poolsToScan) {
        const isHeldPool = heldPoolAddresses.has(poolAddress);
        if (shouldSkipPoolThisCycle(isHeldPool, Date.now())) continue;
        if (!isHeldPool) {
          yield* prefetchCandidateDlmms();
          evaluatedPositionlessPools.add(poolAddress);
        }
        // The claim is consumed by this pool's own evaluation; a deferral re-opens it.
        rt.runnerSlotClaims.delete(poolAddress);
        // A pool yields one decision per held position plus at most one ENTER.
        const decisions = yield* rt
          .evaluatePool(poolAddress, cycle, executedExitPools, systemOneLossStreaks)
          .pipe(
            Effect.catch((err) => {
              cycle.poolsFailed++;
              rt.coreDataFailuresThisCycle++;
              logger.error("Error processing pool", { poolAddress, err: String(err) });
              return Effect.try({
                try: () => {
                  errorReporter.report(err instanceof Error ? err : new Error(String(err)), {
                    severity: "medium",
                    cycleId: cycle.cycleId,
                    poolAddress,
                  });
                },
                catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
              }).pipe(
                Effect.catch((telemetryError) =>
                  Effect.sync(() => {
                    logger.warn("Error reporter failed while recording pool failure", {
                      poolAddress,
                      error: String(telemetryError),
                    });
                  }),
                ),
                Effect.as(null),
              );
            }),
          );
        if (decisions && decisions.length > 0) {
          cycle.decisions.push(...decisions);
          cycle.poolsDecided++;
        }
        cycle.poolsScanned++;
      }
      // Record the sweep remainder by POOL IDENTITY: the next rebuild leads
      // with it, so a truncated sweep finishes despite the APR re-sort.
      rt.positionlessPendingTail = nextPendingTail({
        scanOrder: rt.poolsToScan,
        heldPoolAddresses,
        evaluatedPoolAddresses: evaluatedPositionlessPools,
        budgetSkipped: cycleBudgetSkipped + rpcReserveSkipped,
      });
      // Scan-boundary batch flush: all deterministic exits/decisions for this
      // cycle have run; one batched request covers every eligible cache miss
      // and each result is cached, persisted, and linked back to its pool.
      yield* rt.flushSystemOneBatchQueue(cycle.cycleId);
      // Both skip reasons are capacity, not data failures: a skipped new pool
      // leaves the core-data denominator and leads the next cycle's tail.
      cycle.poolsBudgetSkipped = cycleBudgetSkipped + rpcReserveSkipped;
      cycle.poolsRpcReserveSkipped = rpcReserveSkipped;
      recordBudgetSkips(cycleBudgetSkipped);
      recordRpcReserveSkips(rpcReserveSkipped, reserveFractionAtTrip);
    });
  }
  // Cycle tail: redeploy pass, failure counters, safety-pause arm, pruning,
  // status report, and check-in/refresh for the next cycle.
  function finalizeScanCycle(
    cycle: AgentCycle,
    oldestSettlementAgeMs: number,
  ): Effect.Effect<void, never, EntryPrepService> {
    // Runtime ledger invariant: re-derive realized PnL for every close since
    // the last completed audit and alarm immediately when a writer breaks the
    // identity (the 2026-08 rent bug ran three months because only a manual
    // `prism audit-pnl` could see it). The window advances per completed
    // audit (not per cycle) so settlement-finalized closes from cycles that
    // return early (empty scan set) are caught by the next finalizing cycle;
    // a crash before the first finalize of a process still leaves those
    // closes to the manual audit. Fail-open twice over: the method is
    // optional on DbApi (test doubles without it skip the check) and any
    // defect in the audit itself is caught so it can never abort the cycle
    // tail (pruning, check-in, counters).
    function auditCycleCloses(): Effect.Effect<void, never> {
      const audit = Effect.gen(function* () {
        const auditRecentCloses = rt.db.auditRecentCloses;
        if (!auditRecentCloses) return;
        const sinceMs =
          rt.lastPnlAuditAt > 0
            ? rt.lastPnlAuditAt
            : rt.firstPnlAuditBoundary > 0
              ? rt.firstPnlAuditBoundary
              : cycle.startedAt;
        const recentClosesAudit = yield* auditRecentCloses(sinceMs);
        // Null = the read failed (already logged by DbLive). Retain the
        // watermark so the next cycle retries this exact window instead of
        // advancing past closes that were never checked.
        if (recentClosesAudit === null) return;
        rt.lastPnlAuditAt = Date.now();
        yield* reportPnlAuditAlarm(rt.alertSvc, recentClosesAudit);
      });
      return audit.pipe(Effect.catchCause(() => Effect.void));
    }
    return Effect.gen(function* () {
      // Budget-skipped new pools are neither scanned nor data failures:
      // exclude them from the expected count so a fully budget-skipped
      // cycle does not read as a core-data outage (scanned === 0 with
      // expected > 0 increments the consecutive-failure counter).
      yield* rt.accountCoreDataAvailability(
        cycle.poolsScanned,
        expectedPoolsAfterBudgetSkips(rt.poolsToScan.length, cycle.poolsBudgetSkipped),
      );
      // Issue #182: quiet-cycle decay BEFORE the arm evaluates — a cycle with
      // no execution failures resets the consecutive counter, so a stale
      // breach from a previous spike can never re-arm the pause in the same
      // pass the cycle-top resolver cleared it (which would toggle the latch
      // every cycle instead of letting it stay resolved).
      rt.consecutiveExecutionFailures = decayExecutionFailureCounter(
        rt.consecutiveExecutionFailures,
        rt.executionFailuresThisCycle,
      );
      // Arm only while no pause is latched: a latched pause must not be
      // re-armed (that would reset triggeredAt every cycle), and every
      // resolver above owns clearing its own reason.
      const canArmExecution = rt.autonomousExecution;
      const canArmSafetyPause =
        canArmExecution !== null && !isSafetyPauseArmed(rt.activeSafetyPause);
      if (canArmSafetyPause && canArmExecution !== null) {
        const pauseReason = shouldTriggerSafetyPause({
          dailyDrawdownPct: rt.dailyDrawdownPct,
          maxDailyDrawdownPct: rt.config.maxDailyDrawdownPct,
          solDailyDrawdownPct: rt.dailyDrawdownPctSol,
          maxSolDailyDrawdownPct: rt.config.maxSolDailyDrawdownPct,
          solDailyDrawdownEnabled: rt.config.solDailyDrawdownEnabled,
          consecutiveCoreDataFailures: rt.consecutiveCoreDataFailures,
          consecutiveExecutionFailures: rt.consecutiveExecutionFailures,
          maxConsecutiveExecutionFailures: rt.config.maxConsecutiveExecutionFailures,
          oldestSettlementAgeMs,
          settlementMaxPendingMs: rt.config.settlementMaxPendingMs,
        });
        if (pauseReason) {
          rt.activeSafetyPause = {
            walletAddress: canArmExecution.walletAddress,
            agentInstanceId: canArmExecution.agentInstanceId,
            reason: pauseReason,
            triggeredAt: Date.now(),
            resolvedAt: null,
          };
          yield* rt.db.saveSafetyPause(rt.activeSafetyPause).pipe(Effect.catch(() => Effect.void));
        }
      }
      cycle.completedAt = Date.now();
      yield* auditCycleCloses();
      // AX-PERF: expired-memory pruning moved into the daily retention
      // helper (was a full vec scan every cycle; recall already filters
      // expired rows in JS, and TTLs are day-scale).
      yield* rt.runDueSnapshotRetention(Date.now());
      // Report engine status to the Prism Cloud API, throttled to 15 min
      // (BR5 — per-cycle POSTs were ~99% handshake overhead). PnL is the
      // aggregate UNREALIZED figure across tracked positions and INCLUDES
      // claimed fees + claimed rewards (which live on PositionRecord, not
      // the reduced PositionSnapshot), matching the canonical unrealized-PnL
      // formula in engine/pnl.ts. Forked fire-and-forget so a transient report
      // never blocks the cycle.
      {
        const heartbeatNow = Date.now();
        if (heartbeatNow - rt.lastHeartbeatAtMs >= rt.HEARTBEAT_MIN_INTERVAL_MS) {
          const pnl = computeCycleUnrealizedPnl(rt.trackedPositions);
          // Stamp on completion, not on attempt (BR5 review): a failed POST
          // retries in ~60 s instead of suppressing for the full 15 min;
          // a delivered one starts the full throttle window.
          yield* Effect.forkChild(
            postEngineStatus("running", rt.trackedPositions.size, pnl, {
              apiBaseUrl: rt.config.prismApiUrl,
              credentialsFile: rt.config.prismCredentialsFile,
              mode: rt.config.paperTrading ? "paper" : "live",
            }).pipe(
              Effect.tap((delivered) =>
                Effect.sync(() => {
                  rt.lastHeartbeatAtMs = delivered
                    ? Date.now()
                    : Date.now() - rt.HEARTBEAT_MIN_INTERVAL_MS + 60_000;
                }),
              ),
              Effect.asVoid,
            ),
            { startImmediately: true },
          );
        }
      }
      rt.scanCount += 1;
      // Persist AFTER the increment so the stored heartbeat reports the
      // completed scan count (the first scan used to store 0).
      yield* rt.persistCycleHealth(cycle);
      yield* rt.refreshAgentState();
      yield* announceSafetyPauseTransition(rt.alertSvc, rt.activeSafetyPause);
    });
  }

  return { decidePoolsInCycle, finalizeScanCycle };
}
