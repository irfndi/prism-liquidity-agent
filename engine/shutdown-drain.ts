import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/**
 * Bounded drain deadline for graceful shutdown: an in-flight scan cycle /
 * transaction confirmation gets up to 90s to finish before teardown forces
 * the scheduler interruption (systemd TimeoutStopSec=180 leaves headroom for
 * the final status report + WAL checkpoint + clean exit).
 */
export const SHUTDOWN_DRAIN_DEADLINE_MS = 90_000;

interface CycleDrainOptions {
  readonly isCycleInFlight: () => boolean;
  readonly deadlineMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void, never>) | undefined;
}

/**
 * Wait until no cycle is in flight or the drain deadline passes. Returns the
 * drained outcome + waited time; never fails. Injectable clock/sleep keeps the
 * shutdown contract deterministic in tests.
 */
export function awaitCycleDrain(
  options: CycleDrainOptions,
): Effect.Effect<{ readonly drained: boolean; readonly waitedMs: number }, never> {
  return Effect.gen(function* () {
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? Effect.sleep;
    const pollIntervalMs = options.pollIntervalMs ?? 100;
    const startedAtMs = now();
    const deadlineMs = startedAtMs + Math.max(0, options.deadlineMs ?? SHUTDOWN_DRAIN_DEADLINE_MS);
    while (options.isCycleInFlight() && now() < deadlineMs) {
      yield* sleep(pollIntervalMs);
    }
    return {
      drained: !options.isCycleInFlight(),
      waitedMs: Math.max(0, now() - startedAtMs),
    };
  });
}

/**
 * Interrupt every live engine fiber that can hold a cycle / transaction
 * confirmation. During startup the scheduler does not exist yet, so the
 * initial cycle fiber must be included or a deadline-expired drain tears
 * resources down underneath a live scan.
 */
export function interruptEngineFibers(
  fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown> | null>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    for (const fiber of fibers) {
      if (fiber !== null) yield* Fiber.interrupt(fiber);
    }
  });
}

interface GracefulShutdownDeps {
  readonly signal: string;
  readonly isCycleInFlight: () => boolean;
  readonly deadlineMs?: number | undefined;
  readonly interruptScheduler: () => Effect.Effect<void, never>;
  readonly interruptOrca: () => Effect.Effect<void, never>;
  readonly postStoppedStatus: () => Effect.Effect<void, never>;
  readonly stopHttp: () => Effect.Effect<void, never>;
  readonly stopErrorReporter: () => Effect.Effect<void, never>;
  readonly closeDb: () => Effect.Effect<void, never>;
  readonly exit: (code: number) => void;
  readonly log?: (
    message: string,
    data?: Readonly<Record<string, string | number | boolean | null | undefined>>,
  ) => void;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void, never>) | undefined;
  readonly pollIntervalMs?: number | undefined;
}

/**
 * Ordered graceful shutdown: drain active cycle → stop background fibers →
 * stop status HTTP server → report stopped heartbeat → clear error-reporter
 * timer → WAL checkpoint + clean DB close → exit(0). Every cleanup step is
 * fail-open; the final exit always runs.
 */
export function runGracefulShutdown(deps: GracefulShutdownDeps): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const log = deps.log ?? (() => {});
    const drain = yield* awaitCycleDrain({
      isCycleInFlight: deps.isCycleInFlight,
      deadlineMs: deps.deadlineMs,
      now: deps.now,
      sleep: deps.sleep,
      pollIntervalMs: deps.pollIntervalMs,
    });
    if (!drain.drained) {
      log("Shutdown drain deadline exceeded — interrupting active cycle", {
        signal: deps.signal,
        waitedMs: drain.waitedMs,
      });
    } else if (drain.waitedMs > 0) {
      log("Shutdown drain complete — active cycle finished", {
        signal: deps.signal,
        waitedMs: drain.waitedMs,
      });
    }
    yield* deps.interruptScheduler().pipe(Effect.catchCause(() => Effect.void));
    yield* deps.interruptOrca().pipe(Effect.catchCause(() => Effect.void));
    yield* deps.postStoppedStatus().pipe(Effect.catchCause(() => Effect.void));
    yield* deps.stopHttp().pipe(Effect.catchCause(() => Effect.void));
    yield* deps.stopErrorReporter().pipe(Effect.catchCause(() => Effect.void));
    yield* deps.closeDb().pipe(Effect.catchCause(() => Effect.void));
  }).pipe(Effect.ensuring(Effect.sync(() => deps.exit(0))));
}
