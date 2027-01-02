/**
 * Post-cycle agent-state snapshot, cycle-health heartbeat, daily retention and
 * System One batch-queue plumbing extracted from post-cycle-maintenance.ts.
 */

import { observeProposalQueue } from "../companion-events.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../cycle-health.js";
import { takeCycleRpcDegradation } from "./cycle-rpc-telemetry.js";
import { persistMetadataIfSupported } from "../execution-helpers.js";
import { initialAgentPolicyFromConfig, initialSnapshot } from "../state-service.js";
import { AgentCycle, AgentProposal } from "../types.js";
import { SNAPSHOT_PRUNE_INTERVAL_MS, logger } from "./cycle-support.js";
import { buildPositionSnapshots } from "./pool-state-hydration.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { effectiveMaxOpenPositions } from "./runtime-capital.js";

type PostCycleAgentStateHelpers = Pick<
  LiveProgramRuntime,
  "refreshAgentState" | "persistCycleHealth" | "runDueSnapshotRetention"
>;

export function createPostCycleAgentStateHelpers(
  rt: LiveProgramRuntime,
): PostCycleAgentStateHelpers {
  const refreshAgentState = (): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const snapshot = yield* rt.agentState
        .getSnapshot()
        .pipe(Effect.catch(() => Effect.succeed(initialSnapshot)));
      const positions = buildPositionSnapshots(rt.trackedPositions.values());
      const positionsValueUsd = positions.reduce((sum, p) => sum + p.currentValueUsd, 0);
      const unrealizedPnlUsd = positions.reduce(
        (sum, p) => sum + (p.currentValueUsd - p.depositedUsd),
        0,
      );
      // Projected scalar read: agent state only needs the compact decision
      // fields, so this path must not parse per-row metrics/risk/rule JSON.
      const recentDecisions = yield* (
        rt.db.getRecentAuditSummaries !== undefined
          ? rt.db.getRecentAuditSummaries(20).pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  timestamp: row.timestamp,
                  cycleId: row.cycleId,
                  poolAddress: row.poolAddress,
                  action: row.action,
                  confidence: row.confidence,
                  reasoning: row.reasoning,
                  executed: row.executed,
                })),
              ),
            )
          : rt.audit.getRecentDecisions(20).pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  timestamp: row.timestamp,
                  cycleId: row.cycleId,
                  poolAddress: row.poolAddress,
                  action: row.action,
                  confidence: row.confidence,
                  reasoning: row.reasoning,
                  executed: row.executed,
                })),
              ),
            )
      ).pipe(Effect.catch(() => Effect.succeed([])));

      const now = Date.now();
      // Mirror the DB proposal queue into the HTTP snapshot (prune first so
      // expired pending rows disappear from /agent-policy).
      yield* rt.db
        .pruneProposals(now, rt.config.agentProposalStaleMs)
        .pipe(Effect.catch(() => Effect.void));
      // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
      const queuedProposalsRead: ReadonlyArray<AgentProposal> | null = yield* rt.db
        .listProposals({ statuses: ["pending", "approved"] })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const queuedProposals = queuedProposalsRead ?? [];
      // A failed queue read is not an empty queue: observing its [] fallback
      // would seed the creation-edge seen-set and re-emit every existing
      // proposal once the DB recovers. Only a proven read advances observation.
      observeProposalQueue(queuedProposalsRead);
      const lastProposalAt =
        queuedProposals.length > 0
          ? Math.max(...queuedProposals.map((p) => p.proposedAt))
          : snapshot.agentPolicy.lastProposalAt;

      const reportedWalletBalanceUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.lastWalletBalanceUsd;
      const reportedLockedRentUsd = rt.config.paperTrading ? rt.paperRentLockedUsd : 0;
      const realizedPnlUsd = yield* rt.db.getRealizedPnlTotal !== undefined
        ? rt.db.getRealizedPnlTotal().pipe(Effect.catch(() => Effect.succeed(0)))
        : Effect.succeed(0);

      yield* rt.agentState.updateSnapshot({
        scanCount: rt.scanCount,
        lastCycleAt: now,
        portfolio: {
          totalValueUsd: reportedWalletBalanceUsd + reportedLockedRentUsd + positionsValueUsd,
          unrealizedPnlUsd,
          realizedPnlUsd,
          openPositions: rt.trackedPositions.size,
          maxPositions: effectiveMaxOpenPositions(rt),
          walletBalanceUsd: reportedWalletBalanceUsd,
        },
        positions,
        recentDecisions: recentDecisions.map((d) => ({
          timestamp: d.timestamp,
          cycleId: d.cycleId,
          poolAddress: d.poolAddress,
          action: d.action,
          confidence: d.confidence,
          reasoning: d.reasoning,
          executed: d.executed,
        })),
        pendingProposals: queuedProposals,
        agentPolicy: {
          ...initialAgentPolicyFromConfig(rt.config),
          proposalsQueued: queuedProposals.length,
          lastProposalAt,
        },
      });
    });
  /**
   * Persist the per-cycle heartbeat consumed by every harness status surface.
   * Live mode publishes null until a real wallet read has succeeded — the
   * paper seed is a sizing input, not a measured balance. A diagnostic write
   * failure must never abort the cycle tail (scan count/agent refresh), so the
   * whole body is isolated with catchCause (DbLive.setMetadata runs in
   * Effect.sync, whose SQLite defects Effect.catch would not recover).
   */
  const persistCycleHealth = (cycle: AgentCycle): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const reportedWalletBalanceUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.walletEverReadSuccessfully
          ? rt.lastWalletBalanceUsd
          : null;
      const sol = rt.effectiveSolPriceForEquity();
      const rpcDegradation = takeCycleRpcDegradation(cycle.cycleId);
      yield* persistMetadataIfSupported(
        rt.db,
        CYCLE_HEALTH_METADATA_KEY,
        serializeCycleHealth({
          timestamp: Date.now(),
          budgetSkipped: cycle.poolsBudgetSkipped ?? 0,
          rpc429s: rpcDegradation.rpc429s,
          rpcFailovers: rpcDegradation.failovers,
          rpcBudgetExhausted: rpcDegradation.budgetExhausted,
          scanCount: rt.scanCount,
          walletBalanceUsd:
            reportedWalletBalanceUsd !== null && Number.isFinite(reportedWalletBalanceUsd)
              ? reportedWalletBalanceUsd
              : null,
          solPriceUsd: sol !== null && Number.isFinite(sol) ? sol : null,
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("Cycle health write failed", { cause: String(cause) });
        }),
      ),
    );
  // Daily retention block shared by finalizing cycles and the empty-scan
  // early return. Prunes expired memories, both snapshot tables (Meteora +
  // isolated Raydium), and old audit rows at most once per day.
  const runDueSnapshotRetention = (nowForPrune: number): Effect.Effect<void, never> =>
    // oxlint-disable-next-line complexity -- one retention block per store.
    Effect.gen(function* () {
      if (nowForPrune - rt.lastSnapshotPruneAt <= SNAPSHOT_PRUNE_INTERVAL_MS) return;
      rt.lastSnapshotPruneAt = nowForPrune;
      yield* rt.memory.pruneExpired().pipe(Effect.catch(() => Effect.void));
      const cutoff = nowForPrune - rt.config.snapshotRetentionDays * 86_400_000;
      const pruned = yield* rt.db
        .pruneSnapshots(cutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (pruned > 0) {
        logger.info("[snapshot-retention] Pruned old pool snapshots", {
          pruned,
          retentionDays: rt.config.snapshotRetentionDays,
        });
      }
      const equitySnapshotsPruned =
        rt.db.pruneEquitySnapshots === undefined
          ? 0
          : yield* rt.db.pruneEquitySnapshots(cutoff).pipe(Effect.catch(() => Effect.succeed(0)));
      if (equitySnapshotsPruned > 0) {
        logger.info("[snapshot-retention] Pruned old equity snapshots", {
          pruned: equitySnapshotsPruned,
          retentionDays: rt.config.snapshotRetentionDays,
        });
      }
      const auditRetentionDays = rt.config.auditRetentionDays ?? 30;
      const auditCutoff = nowForPrune - auditRetentionDays * 86_400_000;
      const auditPruned = yield* rt.db
        .pruneAudit(auditCutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (auditPruned > 0) {
        logger.info("[audit-retention] Pruned old audit decisions", {
          pruned: auditPruned,
          retentionDays: auditRetentionDays,
        });
      }
      const signalRetentionDays = rt.config.signalSnapshotRetentionDays ?? 30;
      const signalCutoff = nowForPrune - signalRetentionDays * 86_400_000;
      const signalPruned = yield* rt.db
        .pruneSignalSnapshots(signalCutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (signalPruned > 0) {
        logger.info("[signal-retention] Pruned old signal snapshots", {
          pruned: signalPruned,
          retentionDays: signalRetentionDays,
        });
      }
      const paperBookRetentionDays = rt.config.paperBookRetentionDays ?? 30;
      const paperBookCutoff = nowForPrune - paperBookRetentionDays * 86_400_000;
      const paperBookPruned = yield* rt.db
        .pruneClosedPaperPositions(paperBookCutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (paperBookPruned > 0) {
        logger.info("[paper-book-retention] Pruned old closed venue paper positions", {
          pruned: paperBookPruned,
          retentionDays: paperBookRetentionDays,
        });
      }
      yield* rt.db.runLifecycleMaintenance().pipe(Effect.catch(() => Effect.void));
      if (rt.advisoryHost !== null) {
        yield* rt.advisoryHost.pruneRetention(rt, nowForPrune);
      }
      // Bun 1.5.0's explicit synchronous GC: the prune chunking keeps
      // transactions small, but the freed pages stay resident until a
      // collection. Collect once here (daily, not per cycle) so RSS on a
      // small box drops back to the live set after retention.
      // The anti-slop typeof rule targets unparsed I/O values; probing a host
      // runtime capability is the sanctioned exception.
      // oxlint-disable-next-line anti-slop/no-runtime-typeof
      if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
        Bun.gc(true);
      }
    });
  return {
    refreshAgentState,
    persistCycleHealth,
    runDueSnapshotRetention,
  };
}
