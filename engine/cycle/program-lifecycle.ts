/**
 * Initial scan cycle, TX-history backfill scheduling and start-to-start
 * scheduler loop extracted from program.ts.
 */

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { isCircuitBreakerOpenError, isRpcNetworkError } from "../adapter-retry.js";
import { DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS, parseRpcPoolUrls } from "../config-service.js";
import { resolveHeliusEnhancedHost } from "../helius-host.js";
import { forkOrcaPaperRefreshLoop } from "../orca-paper-refresh-loop.js";
import { forkEvmCanaryLane } from "./evm-canary-scheduling.js";
import { EntryPrepService } from "../services.js";
import {
  createHttpTxHistoryChain,
  runTxHistorySweep,
  shouldRunTxHistorySweep,
  TX_HISTORY_LAST_TS_KEY,
} from "../tx-history-reconcile.js";
import { checkForAutoUpdate } from "../update-check.js";
import { planOrchestratorSchedule } from "../blood-orchestrator-scheduler.js";
import { failOpenPromise } from "../promise-seam.js";
import { logger } from "./cycle-support.js";
import { CYCLE_HEALTH_METADATA_KEY } from "../cycle-health.js";
import { runHeartbeatWatch } from "./heartbeat-watch.js";
import { removeShutdownListeners } from "./shutdown-stage.js";
import { reconcilePositions } from "./position-reconcile.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  bloodOrchestratorEnabled,
  resolveBloodOrchestratorSchedule,
  startBloodOrchestratorShadow,
  stopBloodOrchestratorShadow,
} from "./blood-orchestrator-shadow.js";

function poolLookupCauseChain(error: Error): Error[] {
  const chain: Error[] = [];
  const seen = new Set<Error>();
  let current: Error | null = error;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    const next: unknown = current.cause;
    current = next instanceof Error ? next : null;
  }
  return chain;
}

/**
 * A pool-lookup error is permanent only when it proves the pool account does
 * not exist / is invalid (invalid pubkey, missing account, undecodable pool
 * data). RPC/network/timeout/breaker failures and unclassified errors stay
 * transient so the sweep retries them without consuming the unresolved-pool
 * budget or dropping the close.
 */
function poolLookupErrorIsPermanent(error: Error): boolean {
  const chain = poolLookupCauseChain(error);
  if (chain.some((node) => isCircuitBreakerOpenError(node) || isRpcNetworkError(node))) {
    return false;
  }
  const text = chain
    .map((node) => node.message)
    .join(" | ")
    .toLowerCase();
  const transientText =
    /timeout|timed out|rate limit|too many requests|\b429\b|\b5\d\d\b|fetch failed|econn|enotfound|network|circuit|bad gateway|service unavailable|socket hang up/.test(
      text,
    );
  if (transientText) return false;
  return /invalid (?:pool|account|public ?key)|accountnotfound|account (?:not found|does not exist|is missing|missing)|could not find account|no account|not found|does not exist|invalid account data|failed to (?:decode|deserialize)|deserializ|discriminator|wrong owner|owner mismatch|has no data|cannot read propert(?:y|ies) of (?:null|undefined)|missing pool|pool missing|unknown pool|no such pool|invalid pool address/.test(
    text,
  );
}

/** Inter-cycle risk-poll slice (0 = poll disabled or not shorter than scan cadence). */
function riskWatchdogSliceMs(rt: LiveProgramRuntime): number {
  const riskPollMs = rt.config.positionRiskPollMs ?? 0;
  return riskPollMs > 0 && riskPollMs < rt.config.scanIntervalMs ? riskPollMs : 0;
}

/** One fast held-position risk watchdog sub-tick, guarded by `cycleInFlight`. */
function runRiskWatchdogSubTick(
  rt: LiveProgramRuntime,
  nextStartAtMs: number,
): Effect.Effect<void, never, EntryPrepService> {
  return Effect.gen(function* () {
    if (rt.shuttingDown) return;
    if (nextStartAtMs - Date.now() <= 1_000) return;
    if (rt.cycleInFlight || rt.trackedPositions.size === 0) return;
    rt.cycleInFlight = true;
    yield* rt.runHeldPositionRiskPoll().pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("Risk watchdog tick failed (fail-open)", { error: String(cause) });
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          rt.cycleInFlight = false;
        }),
      ),
    );
  });
}

/**
 * Wait until `nextStartAtMs`, slicing the wait in `POSITION_RISK_POLL_MS`
 * chunks when active and shorter than the scan interval so held positions get
 * protective risk checks between full scan cycles.
 */
function waitForNextCycle(
  rt: LiveProgramRuntime,
  nextStartAtMs: number,
): Effect.Effect<void, never, EntryPrepService> {
  return Effect.gen(function* () {
    while (!rt.shuttingDown) {
      const nowMs = Date.now();
      // The next-wake plan comes from the Blood scheduler state machine in
      // primary mode (PRISM_BLOOD_ORCHESTRATOR=primary, canary paper only) and
      // from the TS oracle otherwise; a Blood error or mismatch falls back to
      // the TS plan.
      const scheduleRequest = {
        nowMs,
        nextStartAtMs,
        cycleInFlight: rt.cycleInFlight,
        trackedPositions: rt.trackedPositions.size,
        shuttingDown: rt.shuttingDown,
        scanIntervalMs: rt.config.scanIntervalMs,
        riskSubTickMs: riskWatchdogSliceMs(rt),
      };
      const plan = yield* failOpenPromise(
        "cycle.blood-schedule-primary",
        () => resolveBloodOrchestratorSchedule(scheduleRequest),
        () =>
          planOrchestratorSchedule({
            nowMs,
            scanIntervalMs: scheduleRequest.scanIntervalMs,
            riskSubTickMs: scheduleRequest.riskSubTickMs,
            nextStartAtMs,
            cycleInFlight: scheduleRequest.cycleInFlight,
            trackedPositions: scheduleRequest.trackedPositions,
            lastHeartbeatAtMs: null,
            cycleElapsedMs: null,
            shuttingDown: scheduleRequest.shuttingDown,
          }),
      );
      if (plan.kind === "stop" || plan.kind === "run_interval") return;
      // Recompute the remaining delay after the resolver round-trip so request
      // latency cannot stretch the wait past the wake deadline.
      const sleepMs = plan.wakeAtMs - Date.now();
      if (sleepMs > 0) yield* Effect.sleep(sleepMs);
      if (plan.kind === "risk_subtick") {
        yield* runRiskWatchdogSubTick(rt, nextStartAtMs);
        continue;
      }
      return;
    }
  });
}

export function runLiveProgramLifecycle(
  rt: LiveProgramRuntime,
): Effect.Effect<void, Error, EntryPrepService> {
  return Effect.gen(function* () {
    // Default-off Blood orchestrator (PRISM_BLOOD_ORCHESTRATOR=shadow|primary):
    // with the flag unset no child spawns and the TS loop is authoritative.
    // Primary mode is scope-guarded to paper trading: `startBloodOrchestratorShadow`
    // refuses it (and falls back to the TS path) whenever paperTrading is false.
    const orchestratorShadow = bloodOrchestratorEnabled()
      ? startBloodOrchestratorShadow({
          scanIntervalMs: rt.config.scanIntervalMs,
          riskSubTickMs: riskWatchdogSliceMs(rt),
          firstTickAtMs: Date.now() + rt.config.scanIntervalMs,
          resumeSeq: 0,
          ledgerPath: rt.config.sqliteDbPath,
          paperTrading: rt.config.paperTrading === true,
        })
      : null;
    // ─── Run initial cycle and schedule ────────────────────────────────────────

    // Hydrate the last completed sweep time from persisted metadata so a
    // restart/auto-update does not immediately launch a redundant full sweep
    // when one ran recently (invalid/absent values fail open to due-now).
    const persistedTxHistoryLastTs = yield* rt.db
      .getMetadata(TX_HISTORY_LAST_TS_KEY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const parsedTxHistoryLastTs =
      persistedTxHistoryLastTs === null ? Number.NaN : Number(persistedTxHistoryLastTs);
    rt.lastTxHistorySweepAtMs =
      Number.isFinite(parsedTxHistoryLastTs) && parsedTxHistoryLastTs > 0
        ? Math.min(parsedTxHistoryLastTs, Date.now())
        : 0;

    // Lifecycle-owned venue paper refresh loops (Raydium/Orca/DLMM Pro): poll
    // at each lane's configured interval regardless of the Meteora scan
    // cadence. Forked from the PROGRAM fiber (not the initial cycle) so they
    // survive past the first scan; `forkChild` under a short-lived
    // `initialCycle` would end the loops after cycle one. Each callback still
    // enforces both config gates, the in-flight guard, and the refresh
    // interval; shutdown interrupts all three loops.
    rt.raydiumPaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({
      enabled: rt.config.raydiumPaperEnabled === true,
      paperTrading: rt.config.paperTrading === true,
      intervalMs: rt.config.raydiumPaperRefreshIntervalMs,
      isShuttingDown: () => rt.shuttingDown,
      refresh: (nowMs) => rt.scheduleRaydiumPaperRefresh(nowMs),
    });
    rt.orcaPaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({
      enabled: rt.config.orcaPaperEnabled === true,
      paperTrading: rt.config.paperTrading === true,
      intervalMs: rt.config.orcaPaperRefreshIntervalMs,
      isShuttingDown: () => rt.shuttingDown,
      refresh: (nowMs) => rt.scheduleOrcaPaperRefresh(nowMs),
    });
    rt.dlmmProPaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({
      enabled: rt.config.dlmmProPaperEnabled === true,
      paperTrading: rt.config.paperTrading === true,
      intervalMs: rt.config.dlmmProPaperRefreshIntervalMs,
      isShuttingDown: () => rt.shuttingDown,
      refresh: (nowMs) => rt.scheduleDlmmProPaperRefresh(nowMs),
    });
    // Autonomous Base/BSC EVM micro-canary lane: its own fiber, its own
    // cadence, its own isolated ledger. It never touches the Solana cycle.
    yield* forkEvmCanaryLane(rt);
    rt.cycleInFlight = true;
    // The initial cycle runs in a stored fiber (not inline): a shutdown signal
    // during startup must be able to interrupt it after the drain deadline —
    // `schedulerFiber` does not exist yet at that point.
    rt.initialCycle = Effect.gen(function* () {
      yield* rt.memory.initialize().pipe(Effect.catch(() => Effect.void));
      if (rt.shuttingDown) return;
      // Run first cycle
      yield* rt.runScanCycle();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rt.cycleInFlight = false;
        }),
      ),
    );
    rt.initialCycleFiber = yield* Effect.forkChild(rt.initialCycle);
    const initialExit = yield* Fiber.await(rt.initialCycleFiber);
    rt.initialCycleFiber = null;
    if (initialExit._tag === "Failure" && !Cause.hasInterruptsOnly(initialExit.cause)) {
      const message = Cause.pretty(initialExit.cause);
      logger.error("Initial cycle failed:", message);
      yield* rt.alertSvc.sendAlert({
        type: "engine_cycle_failed",
        severity: "critical",
        message: `Initial scan cycle failed: ${message}`,
        data: { phase: "initial", error: message },
      });
    }
    if (rt.shuttingDown) return;
    // ─── TX-history backfill (AX-X, opt-in) ────────────────────────────────────
    // Fire-and-forget beside reconcile: a due sweep is forked as a child fiber
    // and never blocks the scan cycle; failures are logged fail-open with the
    // watermark retained (the sweep itself reports failed/partial, never throws
    // on the happy path — the catch-all is belt-and-braces).
    rt.txHistorySweepInFlight = false;
    rt.txHistoryDb = {
      getPosition: (id) => Effect.runPromise(rt.db.getPosition(id)),
      getMetadata: (key) => Effect.runPromise(rt.db.getMetadata(key)),
      setMetadata: (key, value) => Effect.runPromise(rt.db.setMetadata(key, value)),
      deleteMetadata: (key) => Effect.runPromise(rt.db.deleteMetadata(key)),
      savePosition: (pos) => Effect.runPromise(rt.db.savePosition(pos)),
      savePositionEvent: (event) => Effect.runPromise(rt.db.savePositionEvent(event)),
      getPositionEventsByPosition: (positionId) =>
        Effect.runPromise(rt.db.getPositionEventsByPosition(positionId)),
    };
    rt.txHistorySweepDue = (
      sweepConfig: {
        readonly enabled: boolean;
        readonly lookbackDays: number;
        readonly intervalMs: number;
        readonly maxSigsPerSweep: number;
      },
      nowMs: number,
    ): boolean =>
      !rt.txHistorySweepInFlight &&
      shouldRunTxHistorySweep(
        sweepConfig,
        rt.config.paperTrading === true,
        rt.lastTxHistorySweepAtMs,
        nowMs,
      );
    rt.maybeScheduleTxHistoryBackfill = (scanSetPools: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const sweepConfig = {
          enabled: rt.config.txHistoryReconcileEnabled === true,
          lookbackDays: rt.config.txHistoryLookbackDays ?? 30,
          intervalMs: rt.config.txHistoryIntervalMs ?? 3_600_000,
          maxSigsPerSweep: rt.config.txHistoryMaxSigsPerSweep ?? 5000,
        };
        const nowMs = Date.now();
        if (!rt.txHistorySweepDue(sweepConfig, nowMs)) return;
        rt.lastTxHistorySweepAtMs = nowMs;
        // Dedicated TX-history pool (defaults to the adapter's URLs when
        // TX_HISTORY_RPC_URL/TX_HISTORY_RPC_FALLBACK_URL are unset/empty). An
        // exhausted leg parks and fails over to another leg instead of wedging
        // every sweep, and the sweep paces its own JSON-RPC calls so keyless
        // public endpoints never burst or compete with adapter wallet reads.
        // Enhanced transactions stay optional — with no Helius host/key on any
        // tx-history leg the sweep runs the keyless standard-RPC scan.
        const txHistoryRpcUrls = parseRpcPoolUrls(
          rt.config.txHistoryRpcUrl ?? rt.config.solanaRpcUrl,
          rt.config.txHistoryRpcFallbackUrl ?? rt.config.solanaRpcFallbackUrl,
        );
        const chain = createHttpTxHistoryChain({
          rpcUrls: txHistoryRpcUrls,
          rpcMinIntervalMs:
            rt.config.txHistoryRpcMinIntervalMs ?? DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS,
          walletAddress: rt.adapter.getWalletAddress() ?? undefined,
          enhancedHost:
            txHistoryRpcUrls
              .map((url) => resolveHeliusEnhancedHost(url))
              .find((host) => host !== null) ?? null,
          heliusApiKey: rt.config.heliusApiKey,
          resolvePool: async (poolAddress) => {
            // Distinguish a genuinely unknown/invalid pool account (returns
            // null, consuming the bounded unresolved-pool retry budget) from
            // a transient RPC/transport failure (propagates so the sweep
            // stays partial without burning that budget or dropping history).
            const lookup = await Effect.runPromise(
              rt.adapter.getPoolState(poolAddress).pipe(
                Effect.map((pool) => ({ ok: true as const, pool })),
                Effect.catchCause((cause) => {
                  const error = Option.getOrNull(Cause.findErrorOption(cause));
                  return Effect.succeed({
                    ok: false as const,
                    error: error ?? new Error(`pool state lookup defect: ${Cause.pretty(cause)}`),
                  });
                }),
              ),
            );
            if (!lookup.ok) {
              if (poolLookupErrorIsPermanent(lookup.error)) return null;
              throw lookup.error;
            }
            const pool = lookup.pool;
            return {
              tokenX: pool.tokenX,
              tokenY: pool.tokenY,
              tokenXSymbol: pool.tokenXSymbol,
              tokenYSymbol: pool.tokenYSymbol,
              activeBinId: pool.activeBinId,
            };
          },
        });
        const sweep = Effect.tryPromise(() =>
          runTxHistorySweep({
            config: sweepConfig,
            walletAddress: rt.adapter.getWalletAddress(),
            paperTrading: rt.config.paperTrading === true,
            adoptExternalPositions: rt.config.reconcileAdoptExternalPositions !== false,
            scanSetPools,
            db: rt.txHistoryDb,
            chain,
          }),
        ).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              logger.info("Tx-history backfill sweep finished", { ...result });
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logger.warn("Tx-history backfill sweep failed (fail-open)", { error: String(cause) });
            }),
          ),
        );
        rt.txHistorySweepInFlight = true;
        yield* Effect.forkChild(
          sweep.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                rt.txHistorySweepInFlight = false;
              }),
            ),
          ),
        );
      });
    rt.runScheduledCycle = Effect.gen(function* () {
      if (rt.shuttingDown) return;
      if (rt.reconcileRequestedPools.size > 0) {
        logger.warn("Reconciling pools flagged by failed atomic rebalances", {
          pools: [...rt.reconcileRequestedPools],
        });
      }
      const reconcilePools = [
        ...new Set([
          ...rt.approvedPoolAddresses,
          ...rt.marketScanPools,
          ...rt.autonomousCandidatePoolAddresses,
          ...rt.reconcileRequestedPools,
        ]),
      ];
      const reconcileResult = yield* reconcilePositions(
        rt.adapter,
        rt.db,
        rt.memory,
        rt.trackedPositions,
        reconcilePools,
        rt.config.reconcileAdoptExternalPositions !== false,
        // Paper books never adopt chain positions (see initial reconcile).
        rt.config.paperTrading === true,
      );
      rt.reconcileRequestedPools.clear();
      yield* Effect.tryPromise(() => rt.refreshPoolsToScan(reconcileResult)).pipe(
        Effect.catch(() => Effect.void),
      );
      yield* rt.maybeScheduleTxHistoryBackfill(new Set(reconcilePools));
      yield* rt.claimAllFees();
      yield* checkForAutoUpdate(rt.config, rt.db);
      yield* rt.runScanCycle();
    }).pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          const message = String(err);
          logger.error("Cycle error:", err);
          yield* rt.alertSvc.sendAlert({
            type: "engine_cycle_failed",
            severity: "critical",
            message: `Engine scan cycle failed: ${message}`,
            data: { phase: "scheduled", error: message },
          });
        }),
      ),
    );
    // Start-time pacing: the next cycle is scheduled from the PREVIOUS
    // cycle's start, not its completion. Sleep-then-cycle drifted the
    // effective cadence to interval+duration (120s nominal → 261s actual on
    // the box: −54% cycles/day, and every cycle-counted gate silently
    // stretched). An overrun starts the next cycle immediately and warns —
    // cycles still never overlap (single fiber).
    rt.schedulerFiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        // First scheduled cycle lands one interval after boot (the startup
        // cycle above already ran); later cycles pace start-to-start.
        let nextStartAtMs = Date.now() + rt.config.scanIntervalMs;
        while (!rt.shuttingDown) {
          yield* waitForNextCycle(rt, nextStartAtMs);
          if (rt.shuttingDown) break;
          const startedAtMs = Date.now();
          orchestratorShadow?.beginTick({ tickStartedAtMs: startedAtMs, reason: "interval" });
          rt.cycleInFlight = true;
          yield* rt.runScheduledCycle.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                rt.cycleInFlight = false;
              }),
            ),
          );
          const elapsedMs = Date.now() - startedAtMs;
          void orchestratorShadow?.finishTick({
            scheduler: {
              cycleInFlight: rt.cycleInFlight,
              trackedPositions: rt.trackedPositions.size,
              lastHeartbeatAtMs: null,
              cycleElapsedMs: elapsedMs,
              shuttingDown: rt.shuttingDown,
            },
          });
          if (elapsedMs > rt.config.scanIntervalMs) {
            logger.warn(
              "Scan cycle overran its interval — next cycle starts immediately (cadence slips until cycles fit)",
              { elapsedMs, intervalMs: rt.config.scanIntervalMs },
            );
          }
          nextStartAtMs = startedAtMs + rt.config.scanIntervalMs;
        }
      }),
    );
    const heartbeatWatchFiber = yield* Effect.forkChild(
      runHeartbeatWatch({
        getCycleHealth: () =>
          rt.db
            .getMetadata(CYCLE_HEALTH_METADATA_KEY)
            .pipe(Effect.catch(() => Effect.succeed(null))),
        alertSvc: rt.alertSvc,
        scanIntervalMs: rt.config.scanIntervalMs,
        isShuttingDown: () => rt.shuttingDown,
      }),
    );
    return yield* Fiber.join(rt.schedulerFiber).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Fiber.interrupt(heartbeatWatchFiber);
          yield* Effect.tryPromise(() => stopBloodOrchestratorShadow()).pipe(
            Effect.catch(() => Effect.void),
          );
          removeShutdownListeners(rt);
        }),
      ),
    );
  });
}
