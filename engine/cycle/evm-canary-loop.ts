/**
 * Sequential EVM micro-canary lane loop and its bounded shutdown drain.
 *
 * Kept separate from the scheduling/gate wiring so the loop can be driven by
 * tests without constructing RPC clients or a real clock. Production wiring:
 * `engine/cycle/evm-canary-scheduling.ts` forks `runEvmCanaryLaneLoop`, and
 * `engine/cycle/shutdown-stage.ts` drains it.
 */
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  runEvmCanaryTick,
  type EvmCanaryTickDeps,
  type EvmCanaryTickResult,
} from "../venues/evm-canary-lane.js";

/** Bound on the clean in-flight tick wait during shutdown (< the 90s drain). */
const EVM_LANE_SHUTDOWN_GRACE_MS = 15_000;
/** Inter-tick wait slice so shutdown is observed promptly. */
const SLEEP_SLICE_MS = 250;

export interface EvmCanaryLoopOptions {
  readonly deps: EvmCanaryTickDeps;
  readonly intervalMs: number;
  readonly isShuttingDown: () => boolean;
  readonly hasWork: () => Effect.Effect<boolean, never>;
  /** Injectable tick/clock/sleep for deterministic shutdown tests. */
  readonly tick?: ((nowMs: number) => Effect.Effect<EvmCanaryTickResult, never>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void, never>) | undefined;
}

/**
 * Sequential lane loop: one tick at a time, never overlapping. Shutdown is
 * observed before starting a tick and again after it, so a signal during an
 * in-flight tick lets the tick finish its ledger write and then exits. The
 * inter-tick wait is sliced so an idle loop exits promptly on shutdown.
 */
export function runEvmCanaryLaneLoop(options: EvmCanaryLoopOptions): Effect.Effect<void, never> {
  const tick = options.tick ?? ((nowMs: number) => runEvmCanaryTick(options.deps, nowMs));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? Effect.sleep;
  const sleepSliced = (ms: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      let remaining = ms;
      while (remaining > 0 && !options.isShuttingDown()) {
        const slice = Math.min(SLEEP_SLICE_MS, remaining);
        yield* sleep(slice);
        remaining -= slice;
      }
    });
  return Effect.gen(function* () {
    while (!options.isShuttingDown()) {
      if (!(yield* options.hasWork())) return;
      yield* tick(now());
      if (options.isShuttingDown()) return;
      yield* sleepSliced(options.intervalMs);
    }
  });
}

/**
 * Bounded graceful drain: wait up to `graceMs` for the in-flight tick (and its
 * ledger write) to finish, then force-interrupt. A forced interruption is
 * recoverable from the durable pending row (mint hash persisted at broadcast)
 * or the still-open row (a close is retried next boot).
 */
export function drainEvmCanaryLaneFiber(
  fiber: Fiber.Fiber<void, never> | null,
  graceMs: number = EVM_LANE_SHUTDOWN_GRACE_MS,
): Effect.Effect<void, never> {
  if (fiber === null) return Effect.void;
  // Wait up to the grace window, but ALWAYS interrupt afterwards: `timeout`
  // alone returns on expiry without guaranteeing the target is stopped.
  return Fiber.await(fiber).pipe(
    Effect.timeoutOption(graceMs),
    Effect.ensuring(Fiber.interrupt(fiber)),
    Effect.asVoid,
    Effect.catchCause(() => Effect.void),
  );
}
