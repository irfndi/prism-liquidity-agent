import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

interface OrcaPaperRefreshLoopOptions {
  readonly intervalMs: number;
  readonly isShuttingDown: () => boolean;
  readonly refresh: (nowMs: number) => Effect.Effect<void, never>;
  /** Injectable timer for deterministic tests; defaults to Effect.sleep. */
  readonly sleep?: ((ms: number) => Effect.Effect<void, never>) | undefined;
  /** Injectable clock for deterministic tests; defaults to Date.now. */
  readonly now?: (() => number) | undefined;
}

/**
 * Shared lifecycle-owned background refresh loop for the paper-only venue
 * lanes (Raydium CLMM, Orca Whirlpool, Meteora DLMM Pro). Ticks at the
 * configured lane interval independently of the Meteora scan cadence; the
 * supplied refresh effect remains responsible for both config gates, the
 * single-flight guard, and the anti-lump accrual cap.
 */
export function runOrcaPaperRefreshLoop(
  options: OrcaPaperRefreshLoopOptions,
): Effect.Effect<void, never> {
  const sleep = options.sleep ?? Effect.sleep;
  const now = options.now ?? Date.now;
  return Effect.gen(function* () {
    while (!options.isShuttingDown()) {
      yield* sleep(options.intervalMs);
      if (options.isShuttingDown()) return;
      yield* options.refresh(now());
    }
  });
}

interface ForkOrcaPaperRefreshLoopOptions extends Omit<OrcaPaperRefreshLoopOptions, "intervalMs"> {
  readonly enabled: boolean;
  readonly paperTrading: boolean;
  readonly intervalMs: number | undefined;
}

/** Fork the background loop only when both paper gates are on (cadence floor 10s). */
export function forkOrcaPaperRefreshLoop(
  options: ForkOrcaPaperRefreshLoopOptions,
): Effect.Effect<Fiber.Fiber<void, never> | null> {
  if (!options.enabled || !options.paperTrading) return Effect.succeed(null);
  const intervalMs = Math.max(options.intervalMs ?? 60_000, 10_000);
  return Effect.forkChild(
    runOrcaPaperRefreshLoop({
      intervalMs,
      isShuttingDown: options.isShuttingDown,
      refresh: options.refresh,
      sleep: options.sleep,
      now: options.now,
    }),
  );
}

/** Interrupt a forked loop on shutdown; null (disabled) is a no-op. */
export function interruptOrcaPaperRefreshLoop(
  fiber: Fiber.Fiber<void, never> | null,
): Effect.Effect<void, never> {
  return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid);
}
