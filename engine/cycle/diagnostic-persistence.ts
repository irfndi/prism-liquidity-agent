import { Effect } from "effect";
import { logger } from "./cycle-support.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/**
 * Run diagnostics persistence (audit + pool snapshots) inside one SQLite
 * transaction when the DB layer exposes a batch seam; fail-open flush (a
 * failed diagnostic write never aborts the cycle) and pass-through otherwise.
 */
export function withDiagnosticPersistenceBatch<A, E, R>(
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
