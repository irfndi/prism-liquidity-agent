/**
 * Worker-absent failure policy for the Blood-primary exit cooldown arm.
 *
 * `cooldown`, `low-yield` and `cooldown-win` are Blood-only since phase 4
 * batch 6, so a missing binary, worker crash/timeout, typed per-item error or
 * unparseable result cannot fall back to a TypeScript duration. The policy is
 * fail-closed: latch the pool in `poolCooldownKernelFailures` (kept separate
 * from the write-failure latch so unrelated cooldown cleanup cannot clear it),
 * log a
 * warning, and return no arm so nothing is guessed or persisted. New ENTERs on
 * that pool stay rejected until a merged cooldown arm persists.
 */
import * as Effect from "effect/Effect";
import type { PoolCooldown } from "../types.js";
import { logger, poolCooldownKernelFailures } from "./cycle-support.js";

export function armCooldownFailClosed(
  seam: string,
  targetPoolAddress: string,
  attempt: () => Promise<PoolCooldown | null>,
  onArm: (arm: PoolCooldown | null) => PoolCooldown | null = (arm) => arm,
): Effect.Effect<PoolCooldown | null, never> {
  return Effect.tryPromise({
    try: attempt,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.map((arm) => ({ ok: true as const, arm })),
    Effect.catch((error) => {
      poolCooldownKernelFailures.add(targetPoolAddress);
      logger.warn(
        `[cooldown-gate] Blood cooldown kernel unavailable — ${seam} arm deferred, ENTER blocked fail-closed until a merged arm persists`,
        { pool: targetPoolAddress, error: error.message },
      );
      return Effect.succeed({ ok: false as const });
    }),
    Effect.map((outcome) => (outcome.ok ? onArm(outcome.arm) : null)),
  );
}
