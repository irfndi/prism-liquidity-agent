/**
 * Graceful-shutdown signal stages over explicit narrow interfaces (#889).
 * Behaviour matches the former startup-and-hydration closures.
 */
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type { AppConfig } from "../config-service.js";
import type { PositionRecord } from "../db-service.js";
import { errorReporter } from "../error-reporter.js";
import { interruptOrcaPaperRefreshLoop } from "../orca-paper-refresh-loop.js";
import { drainEvmCanaryLaneFiber } from "./evm-canary-loop.js";
import {
  SHUTDOWN_DRAIN_DEADLINE_MS,
  interruptEngineFibers,
  runGracefulShutdown,
} from "../shutdown-drain.js";
import { logger } from "./cycle-support.js";
import { computeCycleUnrealizedPnl } from "./program-policy.js";
import { postEngineStatus } from "./proposal-dispatch.js";
import type { PositionReconcileResult } from "./position-reconcile.js";

export interface ShutdownSignalState {
  readonly config: Pick<AppConfig, "prismApiUrl" | "prismCredentialsFile" | "paperTrading">;
  readonly db: { readonly closeCleanly?: () => Effect.Effect<void, never> };
  readonly httpStatusServer: { readonly stop: () => Effect.Effect<void, Error> };
  readonly trackedPositions: ReadonlyMap<string, PositionRecord>;
  shutdownSignalCount: number;
  shutdownStarted: boolean;
  shuttingDown: boolean;
  readonly cycleInFlight: boolean;
  readonly startupReconcileFiber: Fiber.Fiber<PositionReconcileResult, never> | null;
  readonly initialCycleFiber: Fiber.Fiber<void, never> | null;
  readonly schedulerFiber: Fiber.Fiber<void, never> | null;
  readonly raydiumPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  readonly orcaPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  readonly dlmmProPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  readonly raydiumPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  readonly orcaPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  readonly dlmmProPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  readonly evmCanaryLaneFiber: Fiber.Fiber<void, never> | null;
}

export interface ShutdownSignalBinding {
  readonly onSigint: () => void;
  readonly onSigterm: () => void;
}

function handleShutdownSignal(state: ShutdownSignalState, signal: string): void {
  state.shutdownSignalCount += 1;
  if (state.shutdownStarted) {
    logger.warn("Second shutdown signal — forcing immediate exit", {
      signal,
      signalCount: state.shutdownSignalCount,
    });
    process.exit(1);
  }
  state.shutdownStarted = true;
  state.shuttingDown = true;
  logger.warn("Received shutdown signal — draining active cycle", {
    signal,
    deadlineMs: SHUTDOWN_DRAIN_DEADLINE_MS,
    cycleInFlight: state.cycleInFlight,
  });
  Effect.runFork(
    runGracefulShutdown({
      signal,
      isCycleInFlight: () => state.cycleInFlight,
      deadlineMs: SHUTDOWN_DRAIN_DEADLINE_MS,
      pollIntervalMs: 100,
      log: (message, data) => logger.warn(message, data ?? {}),
      // The startup wallet reconcile runs in its own fiber (tracked from
      // signal install): include it so a SIGTERM during RPC startup either
      // drains or is interrupted + joined before resources close.
      interruptScheduler: () =>
        interruptEngineFibers([
          state.startupReconcileFiber,
          state.initialCycleFiber,
          state.schedulerFiber,
        ]),
      interruptOrca: () =>
        Effect.gen(function* () {
          yield* interruptOrcaPaperRefreshLoop(state.raydiumPaperRefreshFiber);
          yield* interruptOrcaPaperRefreshLoop(state.orcaPaperRefreshFiber);
          yield* interruptOrcaPaperRefreshLoop(state.dlmmProPaperRefreshFiber);
          yield* interruptOrcaPaperRefreshLoop(state.raydiumPaperRefreshTaskFiber);
          yield* interruptOrcaPaperRefreshLoop(state.orcaPaperRefreshTaskFiber);
          yield* interruptOrcaPaperRefreshLoop(state.dlmmProPaperRefreshTaskFiber);
          // Bounded graceful drain: let an in-flight mint/close finish its final
          // ledger write, then force-interrupt (recoverable from the pending row).
          yield* drainEvmCanaryLaneFiber(state.evmCanaryLaneFiber);
        }),
      // Compute the status INSIDE the callback: the drain may have closed a
      // position after this handler was installed, so both the count and the
      // unrealized PnL must be read post-interrupt.
      postStoppedStatus: () =>
        Effect.sync(() => ({
          count: state.trackedPositions.size,
          pnl: computeCycleUnrealizedPnl(state.trackedPositions),
        })).pipe(
          Effect.flatMap(({ count, pnl: stoppedPnl }) =>
            postEngineStatus("stopped", count, stoppedPnl, {
              apiBaseUrl: state.config.prismApiUrl,
              credentialsFile: state.config.prismCredentialsFile,
              mode: state.config.paperTrading ? "paper" : "live",
            }),
          ),
          Effect.timeout("4 seconds"),
          Effect.asVoid,
          Effect.catchCause(() => Effect.void),
        ),
      stopHttp: () => state.httpStatusServer.stop().pipe(Effect.catch(() => Effect.void)),
      stopErrorReporter: () =>
        errorReporter.disposeEffect().pipe(
          Effect.timeout("2 seconds"),
          Effect.asVoid,
          Effect.catchCause(() => Effect.void),
        ),
      closeDb: () => (state.db.closeCleanly === undefined ? Effect.void : state.db.closeCleanly()),
      exit: (code) => process.exit(code),
    }),
  );
}

export function installShutdownListeners(state: ShutdownSignalState): ShutdownSignalBinding {
  const binding: ShutdownSignalBinding = {
    onSigint: () => handleShutdownSignal(state, "SIGINT"),
    onSigterm: () => handleShutdownSignal(state, "SIGTERM"),
  };
  process.on("SIGINT", binding.onSigint);
  process.on("SIGTERM", binding.onSigterm);
  return binding;
}

export function removeShutdownListeners(state: {
  readonly shutdownSignalBinding: ShutdownSignalBinding | null;
}): void {
  const binding = state.shutdownSignalBinding;
  if (binding === null) return;
  process.off("SIGINT", binding.onSigint);
  process.off("SIGTERM", binding.onSigterm);
}
