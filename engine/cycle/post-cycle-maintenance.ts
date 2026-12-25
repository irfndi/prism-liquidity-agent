/**
 * Cycle telemetry, wallet/settlement orchestration, pause handling, scan-loop
 * scheduling helpers and post-cycle maintenance extracted from program.ts.
 */

import { getUnpricedWalletMintCount } from "../adapter-service.js";
import { emitCycleCompleteFrom } from "./cycle-signal.js";
import {
  CORE_DATA_PAUSE_FAILURE_THRESHOLD,
  decayExecutionFailureCounter,
  oldestActiveSettlementAgeMs,
  persistSweptSettlementJobs,
  processSettlementJobs,
  settlementOverduePauseAction,
  type SettlementOverduePauseAction,
  shouldAutoResolveCoreDataPause,
  shouldAutoResolveExecutionFailuresPause,
  shouldTriggerSafetyPause,
  sweepOrphanSettlements,
} from "../autonomous-runtime.js";
import { diagnoseEntryCapConflicts } from "../config-conflicts.js";
import { EPOCH_REGRESSION_CHECK_CYCLES, watchCurrentEpochRegression } from "../epoch-regression.js";
import { openExposureUsd } from "../capital-policy.js";
import { recordConfigHistory } from "../config-history.js";
import { reloadConfigAtCycleBoundary } from "../config/hot-reload.js";
import { SOL_MINT } from "../constants.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../cycle-health.js";
import { logCycleComplete, takeCycleRpcDegradation } from "./cycle-rpc-telemetry.js";
import { freeEntrySolLamports } from "../entry-sol-budget.js";
import { errorReporter } from "../error-reporter.js";
import { persistMetadataIfSupported } from "../execution-helpers.js";
import { createLogger } from "../logger.js";
import { pnlAuditAlarmFindings } from "../pnl-audit.js";
import {
  REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY,
  parseRealizedPnlHaltOverrideBaseline,
  rollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltSignal,
  rollingRealizedPnlHaltedSolFromCloses as rollingRealizedPnlHaltSignalSol,
} from "../pnl-halt.js";
import { solPriceOrNull } from "../pnl.js";
import { consecutiveLossStreaksByPool } from "../pool-pnl-kill-switch.js";
import { assessHerding, herdingBlocksEntry } from "../regime-gate.js";
import { refreshMarketStageTelemetry } from "./market-stage-telemetry.js";
import {
  expectedPoolsAfterBudgetSkips,
  nextPendingTail,
  shouldSkipNewPoolForCycleBudget,
  shouldSkipNewPoolForRpcReserve,
} from "../scan-set.js";
import { EntryPrepService } from "../services.js";
import { initialAgentPolicyFromConfig, initialSnapshot } from "../state-service.js";
import { shouldLogSystemOneFailure, systemOneStoreVerdicts } from "../systemone-gate.js";
import { SYSTEMONE_VERDICT_RETENTION_DAYS } from "../systemone-report.js";
import {
  consultSystemOneBatch,
  consultSystemOneJudgments,
  resolveSystemOneTarget,
} from "../systemone-service.js";
import { failOpenPromise } from "../promise-seam.js";
import { prefetchTokenRisks } from "../token-risk-service.js";
import { isActiveUniverseSafetyExclusion } from "../universe-safety-exclusion.js";
import { AgentCycle, AgentProposal, SafetyPauseRecord, SettlementJobRecord } from "../types.js";
import { settleWireMeterResponses, snapshotAndResetWireBytes } from "../wire-meter.js";
import { recordCyclePolicyAuditRows } from "./cycle-policy-audit.js";
import { needsFreshRunnerPrint } from "./live-pool-screening.js";
import { SNAPSHOT_PRUNE_INTERVAL_MS, logger } from "./cycle-support.js";
import { buildPositionSnapshots } from "./pool-state-hydration.js";
import {
  armConsecutiveLossCooldowns,
  armTrailingPnlCooldowns,
  computeCycleUnrealizedPnl,
  isSafetyPauseArmed,
  updateCoreDataFailureCounter,
} from "./program-policy.js";
import { postEngineStatus } from "./proposal-dispatch.js";
import {
  PendingSystemOneConsult,
  createSystemOneBatchQueue,
  hydrateSystemOneIfEnabled,
  logSystemOneShadowVerdict,
  persistSystemOneGateState,
  persistSystemOneVerdict,
  systemOneBreakerStateKeyForConfig,
  systemOneGateNeedsHydration,
  systemOneShadowDisagrees,
  systemOneSizingConsumesFreshVerdicts,
  systemOneTargetReady,
} from "./systemone-runtime.js";
import { randomUUID } from "crypto";
import { Effect } from "effect";
import type { PoolPnlObservation } from "../pool-pnl-kill-switch.js";
import type { ReturnSeries } from "../regime-gate.js";
import type { SystemOneJudgments } from "../systemone-contract.js";
import type { SystemOneBudgetReservationNotice } from "../systemone-service.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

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

function closedLedgerReadPlan(config: LiveProgramRuntime["config"]) {
  const needsTrailing = config.poolPnlKillSwitchEnabled ?? false;
  const maxConsec = Math.floor(config.poolPnlKillSwitchMaxConsecLosses ?? 0);
  const systemOneNeedsLedger = systemOneTargetReady(config);
  return {
    required: needsTrailing || maxConsec > 0 || systemOneNeedsLedger,
    minClosed: Math.max(1, Math.floor(config.poolPnlKillSwitchMinClosedPositions ?? 10)),
    needsTrailing,
    needsStreak: maxConsec > 0 || systemOneNeedsLedger,
  };
}

function isKnownObservationValue(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function closedObservationWindowIsAmbiguous(args: {
  readonly rows: ReadonlyArray<PoolPnlObservation>;
  readonly limit: number;
  readonly minClosed: number;
  readonly needsTrailing: boolean;
  readonly needsStreak: boolean;
}): boolean {
  const { rows } = args;
  if (rows.length < args.limit) return false;
  if (args.needsTrailing) {
    const known = rows.filter((row) => isKnownObservationValue(row.realizedPnlUsd)).length;
    if (known < args.minClosed) return true;
  }
  if (!args.needsStreak) return false;
  return !rows.some(
    (row) => isKnownObservationValue(row.realizedPnlUsd) && row.realizedPnlUsd >= 0,
  );
}

function readBoundedClosedPnlObservations(args: {
  readonly read: (query: {
    readonly poolAddresses: ReadonlyArray<string>;
    readonly perPoolLimit: number;
  }) => Effect.Effect<ReadonlyArray<PoolPnlObservation>, Error>;
  readonly pools: ReadonlyArray<string>;
  readonly minClosed: number;
  readonly needsTrailing: boolean;
  readonly needsStreak: boolean;
}): Effect.Effect<ReadonlyArray<PoolPnlObservation>, Error> {
  const initialLimit = Math.max(25, args.needsTrailing ? args.minClosed : 0);
  const limits = new Map<string, number>();
  const rowsByPool = new Map<string, ReadonlyArray<PoolPnlObservation>>();
  const needsExtension = (poolAddress: string): boolean =>
    closedObservationWindowIsAmbiguous({
      rows: rowsByPool.get(poolAddress) ?? [],
      limit: limits.get(poolAddress) ?? initialLimit,
      minClosed: args.minClosed,
      needsTrailing: args.needsTrailing,
      needsStreak: args.needsStreak,
    });
  return Effect.gen(function* () {
    for (const poolAddress of args.pools) limits.set(poolAddress, initialLimit);
    const initial = yield* args.read({ poolAddresses: args.pools, perPoolLimit: initialLimit });
    for (const poolAddress of args.pools) {
      rowsByPool.set(
        poolAddress,
        initial.filter((row) => row.poolAddress === poolAddress),
      );
    }
    // Rows returned by a mock that ignores the pool filter still count toward
    // the observations below (they are not treated as truncated/ambiguous).
    const otherRows = initial.filter((row) => !limits.has(row.poolAddress));
    let pending = args.pools.filter(needsExtension);
    while (pending.length > 0) {
      const nextLimit =
        Math.max(...pending.map((poolAddress) => limits.get(poolAddress) ?? initialLimit)) * 2;
      for (const poolAddress of pending) limits.set(poolAddress, nextLimit);
      const extended = yield* args.read({ poolAddresses: pending, perPoolLimit: nextLimit });
      for (const poolAddress of pending) {
        rowsByPool.set(
          poolAddress,
          extended.filter((row) => row.poolAddress === poolAddress),
        );
      }
      pending = pending.filter(needsExtension);
    }
    // Stable sort by close time keeps each pool's SQL newest-first tie order
    // (timestamp DESC, rowid DESC) intact.
    return [...[...rowsByPool.values()].flat(), ...otherRows].sort(
      (left, right) => (right.closedAt ?? 0) - (left.closedAt ?? 0),
    );
  });
}

export function installPostCycleHelpers(rt: LiveProgramRuntime): void {
  let lastEpochRegressionCheckCycle = Number.NEGATIVE_INFINITY;

  // ─── Agent state snapshot ──────────────────────────────────────────────────

  rt.refreshAgentState = (): Effect.Effect<void, never> =>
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
      const queuedProposals = yield* rt.db
        .listProposals({ statuses: ["pending", "approved"] })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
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
  rt.persistCycleHealth = (cycle: AgentCycle): Effect.Effect<void, never> =>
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
  rt.pruneSystemOneReservationsIfSupported = (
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
  rt.runDueSnapshotRetention = (nowForPrune: number): Effect.Effect<void, never> =>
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
  rt.persistSystemOneGateStateIfReady = (): Effect.Effect<void, never> =>
    rt.systemOneGateHydration.breakerRestored
      ? persistSystemOneGateState(rt.db, systemOneBreakerStateKeyForConfig(rt.config))
      : Effect.void;
  rt.reserveSystemOneBudget = (notice: SystemOneBudgetReservationNotice): Promise<void> => {
    const save = rt.db.saveSystemOneBudgetReservation;
    if (save === undefined) return Promise.resolve();
    // A failed write rejects so the service defers the paid call instead of
    // dispatching spend it cannot restore after a restart.
    return Effect.runPromise(save({ ...notice, loggedAt: Date.now() })).then(() => undefined);
  };
  rt.discardSystemOneBudgetReservation = (requestId: string): Promise<void> => {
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
  rt.flushSystemOneBatchQueue = (cycleId: string): Effect.Effect<void, never> =>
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
  // ─── Scan cycle ────────────────────────────────────────────────────────

  /** Once-per-cycle closed-ledger snapshot for the PnL guards (fail-open read). */
  function readClosedLedgerForCycle(): Effect.Effect<
    {
      readonly rows: ReadonlyArray<PoolPnlObservation>;
      readonly available: boolean;
    },
    never
  > {
    // AX-PERF: the pool kill switches and the System One measured
    // loss-streak input read only the projected columns — identity + realized
    // USD, plus cost basis (percentage materiality floor) and close time
    // (stale-close arm guard) — instead of the full closed ledger (~40
    // cols/row, unbounded history). The rolling halt reads its newest window
    // directly in SQL (getRecentClosedRealizations). System One-only scans
    // skip the read entirely when the target is not ready (missing
    // credentials) — an uncredentialed shadow consult cannot use the streak. A
    // read failure fails open here (and marks the streak unavailable/unknown);
    // it must not prevent existing positions from reaching EXIT evaluation.
    const plan = closedLedgerReadPlan(rt.config);
    if (!plan.required) {
      return Effect.succeed({ rows: [], available: false });
    }
    const projected = rt.db.getClosedPnlObservations;
    if (projected === undefined) {
      return rt.db.getClosedPositions().pipe(
        Effect.map((rows) => ({
          rows: rows.map((row) => ({
            positionId: row.positionId,
            poolAddress: row.poolAddress,
            realizedPnlUsd: row.realizedPnlUsd,
            depositedUsd: row.depositedUsd,
            closedAt: row.closedAt ?? row.paperExitedAt,
          })),
          available: true,
        })),
        Effect.catch(() => Effect.succeed({ rows: [], available: false })),
      );
    }
    // AX-PERF: bound the per-pool read. Kill switches only inspect the newest
    // multiplied known closes per pool and the loss streak stops at the newest
    // priced non-loss; fetching the flat lifetime ledger scanned every closed
    // row on every cycle. Pools whose bounded window is truncated AND still
    // ambiguous (not enough known values for the trailing window, or a streak
    // still running at the window edge) are extended with a larger window so
    // verdicts stay identical to the full-ledger read.
    const pools = [...new Set(rt.poolsToScan)];
    if (pools.length === 0) return Effect.succeed({ rows: [], available: true });
    return readBoundedClosedPnlObservations({
      read: (query) => projected(query),
      pools,
      minClosed: plan.minClosed,
      needsTrailing: plan.needsTrailing,
      needsStreak: plan.needsStreak,
    }).pipe(
      Effect.map((rows) => ({ rows, available: true })),
      Effect.catch(() => Effect.succeed({ rows: [], available: false })),
    );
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
    // OOR_RECOVERY_LOOKBACK_CYCLES, 2) entries = cap−1 return points per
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
      const halted = useSol
        ? rollingRealizedPnlHaltSignalSol(closesForHalt, haltWindow, solThreshold, {
            sinceClosedAtMs,
          })
        : rollingRealizedPnlHaltSignal(
            closesForHalt,
            haltWindow,
            rt.config.realizedPnLHaltThresholdUsd ?? -20,
            { sinceClosedAtMs },
          );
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
    // Live close costs the settlement finalize debits (gas + claim txs). Built
    // once here so the generator keeps its complexity budget.
    const settlementCloseCosts = {
      liveCloseTxCostUsd: rt.config.harvestTxCostUsdEst,
      ...(rt.config.feeCaptureHarvestCostUsd !== undefined
        ? { liveClaimTxCostUsd: rt.config.feeCaptureHarvestCostUsd }
        : undefined),
    };
    return Effect.gen(function* () {
      const settlementNow = Date.now();
      const settlementJobs: SettlementJobRecord[] = [
        ...(yield* rt.db
          .listSettlementJobs(
            autonomousExecution.walletAddress,
            autonomousExecution.agentInstanceId,
          )
          .pipe(Effect.catch(() => Effect.succeed([])))),
      ];
      // Issue #166: sweep wallet tokens with no backing position or active
      // settlement job into fresh sell jobs, so a stranded token gets
      // re-queued automatically. New jobs process this cycle.
      if (autonomousExecution.mode !== "shadow") {
        const orphanJobs = yield* sweepOrphanSettlements({
          adapter: rt.adapter,
          db: rt.db,
          walletAddress: autonomousExecution.walletAddress,
          agentInstanceId: autonomousExecution.agentInstanceId,
          settlementMaxPendingMs: autonomousExecution.settlementMaxPendingMs,
          settlementDustUsd: autonomousExecution.settlementDustUsd,
          now: settlementNow,
          stablecoinMints: rt.config.stablecoinMints,
        });
        const persistedOrphanJobs = yield* persistSweptSettlementJobs(rt.db, orphanJobs);
        settlementJobs.push(...persistedOrphanJobs);
      }
      const processedJobs = yield* processSettlementJobs({
        adapter: rt.adapter,
        db: rt.db,
        jobs: settlementJobs,
        mode: autonomousExecution.mode,
        now: settlementNow,
        maxSwapSlippageBps: rt.config.maxSwapSlippageBps,
        settlementMaxImpactPct: rt.config.settlementMaxImpactPct,
        settlementDustUsd: autonomousExecution.settlementDustUsd,
        // AX-R / #620: exit SOL price for the settlement-fill realized twin —
        // the full validated live cycle price, never the budget-capped
        // reserve estimate or the config fallback. Absent → SOL twin NULL.
        ...(rt.liveCycleSolPriceUsd !== null
          ? { solPriceUsd: rt.liveCycleSolPriceUsd }
          : undefined),
        ...settlementCloseCosts,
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
          if (!result.skipped && result.reclaimedAccounts.length > 0) {
            logger.info("empty-ATA rent reclaim sweep complete", {
              accounts: result.reclaimedAccounts.length,
              batches: result.batchCount,
              lamportsReclaimed: result.reclaimedLamports,
              txSignatures: result.txSignatures,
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
  function solEquityTracksEnabled(): boolean {
    return (
      rt.config.solDailyDrawdownTelemetryEnabled === true ||
      rt.config.solDailyDrawdownEnabled === true
    );
  }
  function effectiveSolPriceForEquity(): number | null {
    return rt.cycleWalletValuationMeasured ? rt.cycleSolPriceUsdForEquity : null;
  }
  function readLiveSolPriceForEquity(): Effect.Effect<number | null, never> {
    return rt.adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
      Effect.map((prices) => solPriceOrNull(prices[SOL_MINT])),
      Effect.catch(() => Effect.succeed(null)),
    );
  }
  /**
   * One coherent wallet valuation for SOL conversion: USD wallet balance and
   * live SOL price from the same cached wallet snapshot observation. The live
   * adapter provides getWalletValuation; legacy test doubles fall back to the
   * two reads (never production).
   */
  function readCoherentLiveWalletValuation(): Effect.Effect<
    { readonly walletBalanceUsd: number; readonly solPriceUsd: number | null },
    Error
  > {
    if (rt.adapter.getWalletValuation !== undefined) return rt.adapter.getWalletValuation();
    return Effect.gen(function* () {
      const walletBalanceUsd = yield* rt.adapter.getWalletBalanceUsd();
      const solPriceUsd = rt.solEquityTracksEnabled()
        ? yield* rt.readLiveSolPriceForEquity()
        : null;
      return { walletBalanceUsd, solPriceUsd };
    });
  }
  function markWalletValuationMeasured(walletBalanceUsd: number, solPriceUsd: number | null): void {
    rt.lastWalletBalanceUsd = walletBalanceUsd;
    rt.cycleWalletValuationMeasured = true;
    rt.cycleSolPriceUsdForEquity = rt.solEquityTracksEnabled() ? solPriceUsd : null;
  }
  function markWalletValuationUnmeasured(): void {
    rt.cycleWalletValuationMeasured = false;
    rt.cycleSolPriceUsdForEquity = null;
  }
  function readLiveCycleWalletValuation(): Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
      readonly measured: boolean;
    },
    never
  > {
    let walletDegradationWarned = false;
    return rt.readCoherentLiveWalletValuation().pipe(
      Effect.map((value) => ({ ...value, measured: true as const })),
      Effect.catch((err) => {
        // Live degradation only: a transient wallet read must never fail a pool
        // or blank a cycle's screening. Reuse the last known value (stale) and
        // warn once for this cycle; the SOL side stays unknown because an
        // unmeasured/stale balance must never seed or move the SOL baseline.
        if (!walletDegradationWarned) {
          walletDegradationWarned = true;
          logger.error("Live wallet balance unavailable; reusing last known value", {
            error: String(err),
          });
        }
        return Effect.succeed({
          walletBalanceUsd: rt.lastWalletBalanceUsd,
          solPriceUsd: null,
          measured: false as const,
        });
      }),
    );
  }
  function reconcileCycleWalletBalance(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.markWalletValuationUnmeasured();
      if (rt.adapter.hasWallet() && !rt.config.paperTrading) {
        const valuation = yield* rt.readLiveCycleWalletValuation();
        if (valuation.measured) {
          rt.walletEverReadSuccessfully = true;
          rt.markWalletValuationMeasured(valuation.walletBalanceUsd, valuation.solPriceUsd);
        }
        return;
      }
      rt.lastWalletBalanceUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.config.paperPortfolioUsd;
      if (!rt.config.paperTrading) return;
      rt.cycleWalletValuationMeasured = true;
      rt.cycleSolPriceUsdForEquity = rt.solEquityTracksEnabled()
        ? yield* rt.readLiveSolPriceForEquity()
        : null;
    });
  }
  function applyRefreshedWalletValuation(refreshed: {
    readonly walletBalanceUsd: number;
    readonly solPriceUsd: number | null;
    readonly measured: boolean;
  }): void {
    if (refreshed.measured) {
      rt.markWalletValuationMeasured(refreshed.walletBalanceUsd, refreshed.solPriceUsd);
    } else {
      rt.markWalletValuationUnmeasured();
    }
  }
  // Single chain reconciliation of the wallet value for this cycle. Read
  // ONCE here and reuse for every pool's risk/sizing context — a per-pool
  // read both wasted RPC and let a transient failure blank individual
  // pools. Paper mode (and walletless live) uses the configured paper
  // portfolio as the single source of truth.
  function reconcileCycleWallet(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // Fresh cycle: a previous cycle's blocked-entry state must not leak in.
      rt.liveEntriesBlockedRestOfCycle = false;
      yield* rt.reconcileCycleWalletBalance();
      // A live wallet valuation that was not coherently measured this cycle
      // (RPC outage / incomplete SPL enumeration) is stale: block fresh
      // entries fail-closed without fabricating a drawdown. EXIT remains free.
      if (!rt.config.paperTrading && rt.cycleWalletValuationMeasured !== true) {
        rt.liveEntriesBlockedRestOfCycle = true;
      }
      // Entry-cap diagnostic (config × live/paper equity): warns once per distinct
      // conflict, against the effective bounds the tail enforces (AX-CAP included).
      const openValueUsd = openExposureUsd(rt.trackedPositions.values());
      const cycleEquityUsd = Math.max(rt.lastWalletBalanceUsd, 0) + openValueUsd;
      const entryCapConflicts = diagnoseEntryCapConflicts({
        minEntrySizeUsd: rt.config.minEntrySizeUsd,
        entrySizeFloorUsd: rt.entryFloorUsd(),
        minEntrySizePct: rt.config.minEntrySizePct,
        maxOpenPositions: rt.effectiveMaxOpenPositions(),
        maxEntrySizeUsd: rt.config.maxEntrySizeUsd,
        maxEntrySizePct: rt.config.maxEntrySizePct,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        equityUsd: cycleEquityUsd,
        minTicketOverrideUsd: rt.minEntrySizeUsdFor(cycleEquityUsd),
        maxEntryOverrideUsd: rt.maxEntrySizeUsdFor(cycleEquityUsd),
        hotWindowEnabled: rt.config.hotWindowEnabled,
        hotWindowEntrySizeUsd: rt.config.hotWindowEntrySizeUsd,
        hotWindowMinSharePct: rt.config.hotWindowMinSharePct,
        hotWindowMaxSharePct: rt.config.hotWindowMaxSharePct,
        hotWindowMinPoolTvlUsd: rt.config.hotWindowMinPoolTvlUsd,
        hotWindowMaxPoolTvlUsd: rt.config.hotWindowMaxPoolTvlUsd,
        launchScanEnabled: rt.config.launchScanEnabled,
        launchExecutionEnabled: rt.config.launchExecutionEnabled,
        launchPositionMaxSizeUsd: rt.config.launchPositionMaxSizeUsd,
        mintAuthorityRunnerEnabled: rt.config.marketScanAllowMintAuthorityRunner,
        mintAuthorityRunnerMaxSizeUsd: rt.config.marketScanMintAuthorityRunnerMaxSizeUsd,
        minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
      });
      const entryCapWarningKey = entryCapConflicts.map((conflict) => conflict.code).join(",");
      if (entryCapConflicts.length > 0 && entryCapWarningKey !== rt.lastEntryCapWarningKey) {
        rt.lastEntryCapWarningKey = entryCapWarningKey;
        for (const conflict of entryCapConflicts) {
          logger.warn(`[entry-cap] ${conflict.message}`, {
            code: conflict.code,
            recommendations: conflict.recommendations.join("; "),
          });
        }
      }
      // Throughput-throttle surface: unpriced wallet tokens silently shrink
      // portfolioValueUsd (fail-closed), so every ENTER is sized smaller and
      // new entries appear to "pause" with no log. Surface it once per cycle
      // when the adapter has accumulated unpriced mints (live only).
      if (!rt.config.paperTrading) {
        const unpricedCount = getUnpricedWalletMintCount();
        if (unpricedCount > 0) {
          logger.warn("Wallet balance excludes unpriced tokens — throughput may be throttled", {
            unpricedMintCount: unpricedCount,
            walletBalanceUsd: rt.lastWalletBalanceUsd.toFixed(2),
            paperPortfolioUsd: rt.config.paperPortfolioUsd.toFixed(2),
          });
        }
      }
    });
  }
  // Issue #170: batch wallet-reserve gate — refresh the per-cycle native
  // SOL budget for SOL-funded entries. One read, reused by every ENTER
  // gate this cycle; a failed read leaves the budget UNKNOWN and the gate
  // skips entries fail-closed (never commit SOL the engine cannot confirm).
  // The same live price read also resolves the full cycle price for
  // SOL-denominated realized PnL in EVERY live mode (issue #620).
  function refreshCycleSolBudget(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // The USD→lamports estimate keys off the LIVE SOL price only (never a
      // static config price): entry-prep sizes swaps at live prices, so a
      // stale static price would under-reserve and let entries past the gate
      // fail in prep instead of being skipped. A failed live price read
      // fails closed with the balance read (price-cache hit when the
      // cycle-top wallet snapshot already priced SOL).
      rt.entrySolBudgetLamports = 0n;
      rt.entrySolPriceUsd = 0;
      rt.liveCycleSolPriceUsd = null;
      // Hybrid paper-exit-live closes execute on-chain too, so they also
      // denominate at the live price; the budget branch below stays
      // live-only.
      const fetchLiveSolPrice =
        rt.adapter.hasWallet() && (!rt.config.paperTrading || rt.config.paperModeExitLive === true);
      if (fetchLiveSolPrice) {
        const liveSolPrice = yield* rt.adapter
          .getTokenPrices([SOL_MINT], { useFallback: false })
          .pipe(
            Effect.map((prices) => prices[SOL_MINT]),
            Effect.catch(() => Effect.succeed(undefined)),
          );
        // Issue #620: the FULL validated live price denominates realized PnL
        // (ENTER stamp + every live close) in every live mode — USDC-funded
        // included. Never a static config price:
        // unavailable/invalid stays null so SOL realized stays NULL while
        // USD realized is unaffected.
        rt.liveCycleSolPriceUsd = solPriceOrNull(liveSolPrice);
        // AX-DERIVE: the lamport reserves are SOL-denominated — re-price them now.
        yield* rt.refreshDerivedMoney();
        yield* resolveSolFundedBudget(liveSolPrice);
      } else {
        rt.entrySolBudgetKnown = false;
      }
    });
  }
  // SOL-funded reserve budget from the already-fetched live price (issue
  // #170): native balance minus gas reserve, estimate priced at the live
  // SOL price. Any other mode leaves the budget unknown.
  function resolveSolFundedBudget(liveSolPrice: number | undefined): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (!rt.solFundedEntryMode || rt.config.paperTrading) {
        rt.entrySolBudgetKnown = false;
        return;
      }
      const nativeSol = yield* rt.adapter.getNativeSolBalance().pipe(
        Effect.map((lamports) => ({ ok: true as const, lamports })),
        Effect.catch(() => Effect.succeed({ ok: false as const, lamports: 0n })),
      );
      const priceOk = liveSolPrice != null && Number.isFinite(liveSolPrice) && liveSolPrice > 0;
      if (nativeSol.ok && priceOk) {
        rt.entrySolBudgetLamports = freeEntrySolLamports(
          nativeSol.lamports,
          rt.solGasReserveLamports,
        );
        // The reserve estimate prices at the live SOL price (the estimator's
        // 1% buffer stays conservative). This value must never denominate
        // realized PnL — `liveCycleSolPriceUsd` (the same live price) does.
        rt.entrySolPriceUsd = liveSolPrice;
        rt.entrySolBudgetKnown = true;
      } else {
        rt.entrySolBudgetKnown = false;
        logger.warn(
          !nativeSol.ok
            ? "Native SOL balance unavailable — SOL-funded entries skipped this cycle (fail closed)"
            : "Live SOL price unavailable — SOL-funded entries skipped this cycle (fail closed)",
        );
      }
    });
  }
  // Periodic wallet composition log for drift auditability (every 10 cycles).
  function logWalletComposition(): Effect.Effect<void, never> {
    if (!(rt.adapter.hasWallet() && !rt.config.paperTrading && rt.scanCount % 10 === 0)) {
      return Effect.void;
    }
    return Effect.forkChild(
      Effect.gen(function* () {
        const raw = yield* Effect.all(
          [
            rt.adapter.getWalletHoldings().pipe(Effect.catch(() => Effect.succeed(null))),
            rt.adapter.getNativeSolBalance().pipe(Effect.catch(() => Effect.succeed(null))),
          ],
          { concurrency: 2 },
        );
        const [holdings, nativeSolLamports] = raw;
        if (holdings === null || nativeSolLamports === null) {
          return;
        }
        const breakdown: Array<{ mint: string; amount: string }> = [];
        if (nativeSolLamports > 0n) {
          breakdown.push({
            mint: "(native SOL)",
            amount: (Number(nativeSolLamports) / 1e9).toFixed(6),
          });
        }
        for (const [mint, bal] of holdings.entries()) {
          breakdown.push({
            mint: `${mint.slice(0, 8)}...`,
            amount: (Number(bal.amountAtomic) / 10 ** bal.decimals).toFixed(
              Math.min(bal.decimals, 6),
            ),
          });
        }
        if (breakdown.length > 0) {
          logger.info("Wallet composition snapshot (every 10 cycles)", {
            totalUsd: rt.lastWalletBalanceUsd.toFixed(2),
            tokens: breakdown,
            scanCount: rt.scanCount,
          });
        }
      }).pipe(Effect.catch(() => Effect.void)),
    ).pipe(Effect.asVoid);
  }
  // BR30: one batched Jupiter Price v3 prefetch for every tracked live
  // position's leg mints at the top of the pool loop. Without it each live
  // position mark fetched its own 2-mint price (and paid the 2.5 s Jupiter
  // pacer slot serially); the price cache then serves every mark, and the
  // same observation feeds claims/exit pricing later in the cycle. Fail-open
  // — per-position price reads remain the fallback when a mint is absent or
  // the prefetch fails.
  function prefetchTrackedPositionPrices(): Effect.Effect<void, never> {
    if (
      rt.config.paperTrading ||
      !rt.adapter.hasWallet() ||
      rt.adapter.getPositionValueUsd === undefined
    ) {
      return Effect.void;
    }
    const mints = new Set<string>();
    for (const pos of rt.trackedPositions.values()) {
      if (pos.positionPubKey === null) continue;
      if (pos.tokenXMint) mints.add(pos.tokenXMint);
      if (pos.tokenYMint) mints.add(pos.tokenYMint);
    }
    if (mints.size === 0) return Effect.void;
    return rt.adapter.getTokenPrices([...mints], { useFallback: false }).pipe(
      Effect.asVoid,
      Effect.catchCause(() => Effect.void),
    );
  }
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
      yield* prefetchTrackedPositionPrices();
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
        const alarmFindings = pnlAuditAlarmFindings(recentClosesAudit);
        if (alarmFindings.length > 0) {
          logger.error("[pnl-audit] Ledger invariant violated by recent closes", {
            drift: recentClosesAudit.counts.drift,
            rentUnaccounted: recentClosesAudit.counts["rent-unaccounted"],
            findings: alarmFindings,
          });
        }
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
    });
  }
  // Token-risk prefetch: warm the overlay cache for the active scan set's
  // market-pool legs in O(1) batched Jupiter requests (≤100 mints/chunk)
  // instead of one paced slot per pool reaching a token-risk gate inside the
  // sequential loop (~30 rotating pools ≈ 75s of pacing serialized into the
  // cycle). Forked fire-and-forget so EXIT evaluation never waits on it; a
  // gate consult racing it shares the in-flight refresh inside
  // token-risk-service. Mints are known without extra RPC only for
  // market-ranked pools — watchlist/launch/held legs are few and stable, so
  // they keep consulting per-pool (status quo, cache-warm after cycle 1).
  // Bounded + fail-open inside the service.
  function appendPoolLegMints(
    mints: string[],
    tokenX: string | null | undefined,
    tokenY: string | null | undefined,
  ): void {
    if (tokenX && tokenY) mints.push(tokenX, tokenY);
  }
  function collectMarketRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const rank of rt.marketRankedPools) {
      if (activeScanSet.has(rank.pool.address)) {
        rt.appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
      }
    }
  }
  function collectLaunchRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const address of rt.launchScanPools) {
      if (!activeScanSet.has(address)) continue;
      const rank = rt.launchRankedByAddress.get(address);
      if (rank !== undefined) rt.appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
    }
  }
  function collectHeldPoolRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const pos of rt.trackedPositions.values()) {
      if (!activeScanSet.has(pos.poolAddress)) continue;
      if (pos.tokenXMint && pos.tokenYMint) {
        rt.appendPoolLegMints(mints, pos.tokenXMint, pos.tokenYMint);
        continue;
      }
      const marketRank = rt.marketRankedByAddress.get(pos.poolAddress);
      if (marketRank !== undefined) {
        rt.appendPoolLegMints(mints, marketRank.pool.tokenX, marketRank.pool.tokenY);
        continue;
      }
      const launchRank = rt.launchRankedByAddress.get(pos.poolAddress);
      if (launchRank !== undefined) {
        rt.appendPoolLegMints(mints, launchRank.pool.tokenX, launchRank.pool.tokenY);
      }
    }
  }
  function forkScanSetTokenRiskPrefetch(): Effect.Effect<void, never> {
    if (rt.config.jupiterTokenRiskEnabled === false) {
      return Effect.void;
    }
    const activeScanSet = new Set(rt.poolsToScan);
    const prefetchMints: string[] = [];
    rt.collectMarketRiskMints(activeScanSet, prefetchMints);
    // BR28: broaden prefetch to launch pools and held-position mints so they
    // do not trickle 2 mints at a time through the paced Jupiter gate inside
    // the sequential scan loop (bounded by MAX_TOKEN_RISK_PREFETCH_MINTS).
    rt.collectLaunchRiskMints(activeScanSet, prefetchMints);
    rt.collectHeldPoolRiskMints(activeScanSet, prefetchMints);
    const uniqueMints = [...new Set(prefetchMints)];
    if (uniqueMints.length === 0) return Effect.void;
    return Effect.forkChild(
      failOpenPromise(
        "token-risk.prefetch",
        () => prefetchTokenRisks(uniqueMints, rt.config),
        () => undefined,
      ).pipe(
        Effect.asVoid,
        Effect.catchCause(() => Effect.void),
      ),
      { startImmediately: true },
    ).pipe(Effect.asVoid);
  }
  /**
   * Issue #591: true when a positionless pool is under an active persisted
   * safety exclusion for its currently known mints (unknown mints never
   * match). Held pools are excluded by the caller before consulting this.
   */
  function isSafetyExcludedForPrefetch(poolAddress: string, nowMs: number): boolean {
    const exclusion = rt.universeSafetyExclusions?.get(poolAddress);
    if (exclusion === undefined) return false;
    const knownPool =
      rt.marketRankedByAddress.get(poolAddress)?.pool ??
      rt.launchRankedByAddress.get(poolAddress)?.pool ??
      rt.lastKnownPoolStates.get(poolAddress);
    if (knownPool === undefined) return false;
    return isActiveUniverseSafetyExclusion(exclusion, {
      tokenX: knownPool.tokenX,
      tokenY: knownPool.tokenY,
      allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
      nowMs,
    });
  }
  function prefetchDatapiDetailsForCycle(): Effect.Effect<void, never> {
    const getPoolsData = rt.meteoraDatapi.getPoolsData;
    if (getPoolsData === undefined) return Effect.void;
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const heldPools = new Set<string>();
      for (const pos of rt.trackedPositions.values()) heldPools.add(pos.poolAddress);
      const detailNeeded = rt.poolsToScan.filter((poolAddress) => {
        if (heldPools.has(poolAddress)) return true;
        // Issue #591 belt-and-braces: an actively excluded positionless pool
        // (rebuildPoolsToScan normally removes it already) must not cost a
        // batched detail prefetch either.
        if (isSafetyExcludedForPrefetch(poolAddress, nowMs)) return false;
        // Same predicate the stats path uses: a runner-watch pool needs a
        // distinct print, so it belongs in the BATCHED prefetch rather than a
        // serial per-pool detail GET later in the cycle.
        if (needsFreshRunnerPrint(rt, poolAddress)) return true;
        const cached = rt.discoveredStatsCache.getFresh(poolAddress, nowMs);
        return !(
          cached !== undefined &&
          cached.stats.isBlacklisted === false &&
          cached.stats.feeTvlRatio24h !== null
        );
      });
      if (detailNeeded.length === 0) return;
      yield* getPoolsData(detailNeeded).pipe(Effect.catch(() => Effect.succeed(new Map())));
    }).pipe(Effect.catch(() => Effect.void));
  }
  rt.runScanCycle = (): Effect.Effect<void, never, EntryPrepService> => {
    const cycleId = randomUUID();
    let completedCycle: AgentCycle | null = null;
    let cycleCompleted = false;
    // oxlint-disable-next-line complexity -- one long cycle coordinator; the epoch-regression check is a single guard.
    return Effect.gen(function* () {
      yield* reloadConfigAtCycleBoundary(rt.config);
      yield* recordConfigHistory({ db: rt.db, source: "hot-reload" });
      rt.refreshThresholdsAfterReload();
      yield* rt.refreshDerivedMoney(); // AX-DERIVE (re-run below once the SOL price lands)
      rt.coreDataFailuresThisCycle = 0;
      rt.cycleAppliedProposalIds = new Set<string>();
      yield* rt.flushPendingDailyBaselineWrite();
      // Prune APR observations older than the previous cycle: rotation
      // consumers may read an incumbent not yet re-scanned this cycle, so
      // last-cycle entries must survive — but entries from pools that left
      // the scan set must not validate rotation arms or yield baselines
      // forever.
      for (const [addr, entry] of rt.poolFeeAprByAddress) {
        if (entry.scanCount < rt.scanCount - 1) rt.poolFeeAprByAddress.delete(addr);
      }
      rt.assessCycleHerding();
      // Disabled/unready System One does no storage I/O: a scan that cannot
      // consult must not depend on the verdict ledger or breaker metadata.
      yield* hydrateSystemOneIfEnabled(
        rt.db,
        rt.systemOneGateHydration,
        systemOneTargetReady(rt.config),
        rt.config.systemOneCacheTtlMs ?? 45 * 60_000,
        systemOneBreakerStateKeyForConfig(rt.config),
      );
      rt.systemOneCycleEnteredPositions.clear();
      rt.systemOneCycleCachedConsults.clear();
      const closedLedgerForCycle = yield* rt.readClosedLedgerForCycle();
      const closedPositionsForCycle = closedLedgerForCycle.rows;
      const systemOneLossStreaks = closedLedgerForCycle.available
        ? consecutiveLossStreaksByPool(closedPositionsForCycle)
        : null;
      const cycleRealizedPnlHalted = yield* rt.evaluateCycleRealizedPnlHalt();
      yield* rt.runPoolPnlKillSwitch(closedPositionsForCycle);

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
      rt.rebuildPoolsToScan();
      yield* rt.forkScanSetTokenRiskPrefetch();
      yield* rt.prefetchDatapiDetailsForCycle();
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
            createLogger("wire-bytes").info("cycle", { cycleId, ...wireSnapshot });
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
  rt.logPendingSystemOneFailure = logPendingSystemOneFailure;
  rt.persistAndLinkFlushedVerdict = persistAndLinkFlushedVerdict;
  rt.logFlushedSystemOneSuccess = logFlushedSystemOneSuccess;
  rt.readClosedLedgerForCycle = readClosedLedgerForCycle;
  rt.assessCycleHerding = assessCycleHerding;
  rt.evaluateCycleRealizedPnlHalt = evaluateCycleRealizedPnlHalt;
  rt.runPoolPnlKillSwitch = runPoolPnlKillSwitch;
  rt.runCycleSettlementPhase = runCycleSettlementPhase;
  rt.maybeReclaimEmptyAtaRent = maybeReclaimEmptyAtaRent;
  rt.resolveCycleExecutionFailuresPause = resolveCycleExecutionFailuresPause;
  rt.resolveCycleCoreDataPause = resolveCycleCoreDataPause;
  rt.expectsPoolsToScan = expectsPoolsToScan;
  rt.accountCoreDataAvailability = accountCoreDataAvailability;
  rt.solEquityTracksEnabled = solEquityTracksEnabled;
  rt.effectiveSolPriceForEquity = effectiveSolPriceForEquity;
  rt.readLiveSolPriceForEquity = readLiveSolPriceForEquity;
  rt.readCoherentLiveWalletValuation = readCoherentLiveWalletValuation;
  rt.markWalletValuationMeasured = markWalletValuationMeasured;
  rt.markWalletValuationUnmeasured = markWalletValuationUnmeasured;
  rt.readLiveCycleWalletValuation = readLiveCycleWalletValuation;
  rt.reconcileCycleWalletBalance = reconcileCycleWalletBalance;
  rt.applyRefreshedWalletValuation = applyRefreshedWalletValuation;
  rt.reconcileCycleWallet = reconcileCycleWallet;
  rt.refreshCycleSolBudget = refreshCycleSolBudget;
  rt.logWalletComposition = logWalletComposition;
  rt.decidePoolsInCycle = decidePoolsInCycle;
  rt.finalizeScanCycle = finalizeScanCycle;
  rt.appendPoolLegMints = appendPoolLegMints;
  rt.collectMarketRiskMints = collectMarketRiskMints;
  rt.collectLaunchRiskMints = collectLaunchRiskMints;
  rt.collectHeldPoolRiskMints = collectHeldPoolRiskMints;
  rt.forkScanSetTokenRiskPrefetch = forkScanSetTokenRiskPrefetch;
  rt.prefetchDatapiDetailsForCycle = prefetchDatapiDetailsForCycle;
}
