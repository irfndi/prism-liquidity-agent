/**
 * Post-cycle agent-state snapshot, cycle-health heartbeat, daily retention and
 * System One batch-queue plumbing extracted from post-cycle-maintenance.ts.
 */

import { observeProposalQueue } from "../companion-events.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../cycle-health.js";
import { takeCycleRpcDegradation } from "./cycle-rpc-telemetry.js";
import { persistMetadataIfSupported } from "../execution-helpers.js";
import { initialAgentPolicyFromConfig, initialSnapshot } from "../state-service.js";
import { shouldLogSystemOneFailure, systemOneStoreVerdicts } from "../systemone-gate.js";
import { SYSTEMONE_VERDICT_RETENTION_DAYS } from "../systemone-report.js";
import {
  consultSystemOneBatch,
  consultSystemOneJudgments,
  resolveSystemOneTarget,
} from "../systemone-service.js";
import { AgentCycle, AgentProposal } from "../types.js";
import { SNAPSHOT_PRUNE_INTERVAL_MS, logger } from "./cycle-support.js";
import { buildPositionSnapshots } from "./pool-state-hydration.js";
import {
  PendingSystemOneConsult,
  logSystemOneShadowVerdict,
  persistSystemOneGateState,
  persistSystemOneVerdict,
  systemOneBreakerStateKeyForConfig,
  systemOneGateNeedsHydration,
  systemOneShadowDisagrees,
} from "./systemone-runtime.js";
import * as Effect from "effect/Effect";
import type { SystemOneJudgments } from "../systemone-contract.js";
import type { SystemOneBudgetReservationNotice } from "../systemone-service.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type PostCycleAgentStateHelpers = Pick<
  LiveProgramRuntime,
  | "refreshAgentState"
  | "persistCycleHealth"
  | "pruneSystemOneReservationsIfSupported"
  | "runDueSnapshotRetention"
  | "persistSystemOneGateStateIfReady"
  | "reserveSystemOneBudget"
  | "discardSystemOneBudgetReservation"
  | "flushSystemOneBatchQueue"
  | "logPendingSystemOneFailure"
  | "persistAndLinkFlushedVerdict"
  | "logFlushedSystemOneSuccess"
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
          maxPositions: rt.effectiveMaxOpenPositions(),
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
  const pruneSystemOneReservationsIfSupported = (
    cutoffMs: number,
    retentionDays: number,
  ): Effect.Effect<void, never> => {
    const prune = rt.db.pruneSystemOneBudgetReservations;
    if (prune === undefined) return Effect.void;
    return prune(cutoffMs).pipe(
      Effect.tap((pruned) =>
        pruned > 0
          ? Effect.sync(() =>
              logger.info("[systemone-retention] Pruned old System One budget reservations", {
                pruned,
                retentionDays,
              }),
            )
          : Effect.void,
      ),
      Effect.catch(() => Effect.void),
    );
  };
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
      const pruneSystemOne = rt.db.pruneSystemOneVerdicts;
      if (pruneSystemOne !== undefined) {
        const systemOneRetentionDays = SYSTEMONE_VERDICT_RETENTION_DAYS;
        const systemOneCutoff = nowForPrune - systemOneRetentionDays * 86_400_000;
        const systemOnePruned = yield* pruneSystemOne(systemOneCutoff).pipe(
          Effect.catch(() => Effect.succeed(0)),
        );
        if (systemOnePruned > 0) {
          logger.info("[systemone-retention] Pruned old System One verdicts", {
            pruned: systemOnePruned,
            retentionDays: systemOneRetentionDays,
          });
        }
        yield* rt.pruneSystemOneReservationsIfSupported(systemOneCutoff, systemOneRetentionDays);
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
  const persistSystemOneGateStateIfReady = (): Effect.Effect<void, never> =>
    rt.systemOneGateHydration.breakerRestored
      ? persistSystemOneGateState(rt.db, systemOneBreakerStateKeyForConfig(rt.config))
      : Effect.void;
  const reserveSystemOneBudget = (notice: SystemOneBudgetReservationNotice): Promise<void> => {
    const save = rt.db.saveSystemOneBudgetReservation;
    if (save === undefined) return Promise.resolve();
    // A failed write rejects so the service defers the paid call instead of
    // dispatching spend it cannot restore after a restart.
    return Effect.runPromise(save({ ...notice, loggedAt: Date.now() })).then(() => undefined);
  };
  const discardSystemOneBudgetReservation = (requestId: string): Promise<void> => {
    const drop = rt.db.deleteSystemOneBudgetReservation;
    if (drop === undefined) return Promise.resolve();
    // Let the service retry/report a failed cleanup; a refused call must not
    // silently survive as a billable reservation after restart.
    return Effect.runPromise(drop(requestId)).then(() => undefined);
  };
  function logPendingSystemOneFailure(
    item: PendingSystemOneConsult,
    judgments: SystemOneJudgments,
    outcome: { readonly provider: string; readonly model: string },
  ): void {
    if (judgments.ok || judgments.providerAttempted !== true) return;
    const failure = judgments.failure ?? "error";
    if (!shouldLogSystemOneFailure(`fresh:${item.poolAddress}:${failure}`)) return;
    logger.info("SystemOne shadow consult skipped/failed", {
      pool: item.poolAddress,
      provider: outcome.provider,
      model: outcome.model,
      failure,
    });
  }
  function persistAndLinkFlushedVerdict(input: {
    readonly cycleId: string;
    readonly item: PendingSystemOneConsult;
    readonly judgments: SystemOneJudgments;
  }): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const savedId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: input.cycleId,
          poolAddress: input.item.poolAddress,
          statsSource: input.item.statsSource,
          feesMeasured: input.item.feesMeasured,
          fromCache: false,
          cacheAgeMs: null,
          judgments: input.judgments,
          halveApplied: false,
          threshold: input.item.threshold,
          cacheKey: input.item.cacheKey,
        },
        rt.config,
      );
      if (
        !input.judgments.ok ||
        savedId === null ||
        rt.db.linkSystemOneVerdictsToPosition === undefined
      ) {
        return;
      }
      const entered = rt.systemOneCycleEnteredPositions.get(
        `${input.cycleId}:${input.item.poolAddress}`,
      );
      if (entered === undefined) return;
      yield* rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId: savedId,
          positionId: entered.positionId,
          ladderPairId: entered.ladderPairId,
        })
        .pipe(Effect.catch(() => Effect.void));
    });
  }
  function logFlushedSystemOneSuccess(
    item: PendingSystemOneConsult,
    judgments: SystemOneJudgments,
  ): Effect.Effect<void, never> {
    if (!judgments.ok) return Effect.void;
    const disagrees = systemOneShadowDisagrees(judgments, item.heuristic);
    logSystemOneShadowVerdict(item.poolAddress, judgments, item.heuristic, item.metrics, disagrees);
    if (!disagrees) return Effect.void;
    return rt.memory
      .upsert({
        category: "pattern",
        content: `SystemOne shadow disagree ${item.poolAddress}: systemOne-deposit=${judgments.depositPick} heuristic-deposit=${item.heuristic.deposit} toxic=${judgments.toxicFlowNoul} stress=${judgments.regimeStressNoul}`,
        poolAddress: item.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  }
  const flushSystemOneBatchQueue = (cycleId: string): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const pending = rt.systemOneBatchQueue;
      rt.systemOneBatchQueue = null;
      if (pending === null || pending.size === 0) return;
      if (
        systemOneGateNeedsHydration(
          rt.systemOneGateHydration,
          systemOneBreakerStateKeyForConfig(rt.config),
        )
      ) {
        return;
      }
      const items = [...pending.values()];
      const target = resolveSystemOneTarget(rt.config);
      const outcome = yield* Effect.tryPromise(async () => {
        const consultOptions = {
          reserveBudget: rt.reserveSystemOneBudget,
          releaseBudgetReservation: rt.discardSystemOneBudgetReservation,
        };
        if (items.length === 1 && items[0] !== undefined) {
          const single = await consultSystemOneJudgments(
            items[0].state,
            {
              ...rt.config,
              systemOneEnabled: true,
            },
            consultOptions,
          );
          return { results: [single], provider: target.provider, model: target.model };
        }
        return consultSystemOneBatch(
          items.map((item) => item.state),
          { ...rt.config, systemOneEnabled: true },
          consultOptions,
        );
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (outcome === null) return;
      // One shared-cache write for the whole flushed batch (coalesced).
      const flushedAtMs = Date.now();
      systemOneStoreVerdicts(
        items.flatMap((item, index) => {
          const judgments = outcome.results[index];
          return judgments === undefined
            ? []
            : [{ key: item.cacheKey, judgments, nowMs: flushedAtMs }];
        }),
        rt.config.systemOneSharedCachePath,
      );
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const judgments = outcome.results[index];
        if (item === undefined || judgments === undefined) continue;
        rt.logPendingSystemOneFailure(item, judgments, outcome);
        yield* rt.persistAndLinkFlushedVerdict({ cycleId, item, judgments });
        yield* rt.logFlushedSystemOneSuccess(item, judgments);
      }
      yield* rt.persistSystemOneGateStateIfReady();
    });

  return {
    refreshAgentState,
    persistCycleHealth,
    pruneSystemOneReservationsIfSupported,
    runDueSnapshotRetention,
    persistSystemOneGateStateIfReady,
    reserveSystemOneBudget,
    discardSystemOneBudgetReservation,
    flushSystemOneBatchQueue,
    logPendingSystemOneFailure,
    persistAndLinkFlushedVerdict,
    logFlushedSystemOneSuccess,
  };
}
