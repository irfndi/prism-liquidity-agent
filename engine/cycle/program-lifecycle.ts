/**
 * Initial scan cycle, TX-history backfill scheduling and start-to-start
 * scheduler loop extracted from program.ts.
 */

import { DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS, parseRpcPoolUrls } from "../config-service.js";
import { resolveHeliusEnhancedHost } from "../helius-host.js";
import { forkOrcaPaperRefreshLoop } from "../orca-paper-refresh-loop.js";
import { EntryPrepService } from "../services.js";
import {
  createHttpTxHistoryChain,
  runTxHistorySweep,
  shouldRunTxHistorySweep,
  TX_HISTORY_LAST_TS_KEY,
} from "../tx-history-reconcile.js";
import { checkForAutoUpdate } from "../update-check.js";
import { logger } from "./cycle-support.js";
import { reconcilePositions } from "./position-reconcile.js";
import { Effect, Fiber } from "effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

export function runLiveProgramLifecycle(
  rt: LiveProgramRuntime,
): Effect.Effect<void, Error, EntryPrepService> {
  return Effect.gen(function* () {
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

    // Lifecycle-owned Orca paper refresh: polls at the Orca interval regardless
    // of the Meteora scan cadence. Forked from the PROGRAM fiber (not the
    // initial cycle) so it survives past the first scan; `forkChild` under a
    // short-lived `initialCycle` would end the loop after cycle one. The
    // callback still enforces both config gates, the in-flight guard, and the
    // refresh interval; shutdown interrupts the loop.
    rt.orcaPaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({
      enabled: rt.config.orcaPaperEnabled === true,
      paperTrading: rt.config.paperTrading === true,
      intervalMs: rt.config.orcaPaperRefreshIntervalMs,
      isShuttingDown: () => rt.shuttingDown,
      refresh: (nowMs) => rt.scheduleOrcaPaperRefresh(nowMs),
    });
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
    yield* Fiber.await(rt.initialCycleFiber);
    rt.initialCycleFiber = null;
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
      savePosition: (pos) => Effect.runPromise(rt.db.savePosition(pos)),
      savePositionEvent: (event) => Effect.runPromise(rt.db.savePositionEvent(event)),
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
            const pool = await Effect.runPromise(
              rt.adapter.getPoolState(poolAddress).pipe(Effect.catch(() => Effect.succeed(null))),
            );
            return pool === null
              ? null
              : {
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
      rt.refreshPoolsToScan(reconcileResult);
      yield* rt.maybeScheduleTxHistoryBackfill(new Set(reconcilePools));
      yield* rt.claimAllFees();
      yield* checkForAutoUpdate(rt.config, rt.db);
      yield* rt.runScanCycle();
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.error("Cycle error:", err);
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
          const waitMs = nextStartAtMs - Date.now();
          if (waitMs > 0) yield* Effect.sleep(waitMs);
          if (rt.shuttingDown) break;
          const startedAtMs = Date.now();
          rt.cycleInFlight = true;
          yield* rt.runScheduledCycle.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                rt.cycleInFlight = false;
              }),
            ),
          );
          const elapsedMs = Date.now() - startedAtMs;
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
    return yield* Fiber.join(rt.schedulerFiber).pipe(
      Effect.ensuring(Effect.sync(() => rt.removeShutdownListeners())),
    );
  });
}
