/**
 * Runtime projection for the lifetime per-position rebalance cap
 * (`MAX_REBALANCES_PER_POSITION`, default 0 = off).
 *
 * The cap has no stored counter: lifetime rebalances ARE the append-only
 * `position_events` rows with `event = 'REBALANCE'` (one per executed reshape,
 * live and paper), so the count is a read of the existing ledger — no schema
 * change and no parallel counter that could drift from it. The read is lazy:
 * with the cap off (the default) this helper returns before touching the DB,
 * so a disabled profile behaves exactly as before.
 *
 * Fail-open contract: a disabled cap, a non-REBALANCE decision, a missing
 * target position, or an unreadable ledger read (projected as an unknown
 * count) leaves the decision unchanged. Blocking position management on a
 * read failure would strand capital, and EXIT is never gated in the first
 * place.
 */
import * as Effect from "effect/Effect";
import type { PositionRecord } from "../db-service.js";
import {
  countLifetimeRebalances,
  normalizeRebalanceCounter,
  rebalanceCountCapVerdict,
  type RebalanceCountCapVerdict,
} from "../rebalance-count-cap.js";
import { evaluateRebalanceCountCapKernel } from "../blood-rebalance-count-cap-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import { logger } from "./cycle-support.js";
import type { AgentDecision } from "../types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type RebalanceCountCapRuntime = Pick<LiveProgramRuntime, "config" | "db">;

/**
 * Lifetime rebalance-cap verdict for one decision, or undefined when the cap
 * is off/not applicable. Only called from the shared decision risk tail, so
 * live and paper decisions (and applied proposals) read the same ledger rows
 * and the same kernel.
 */
export function resolveRebalanceCountCapVerdict(
  rt: RebalanceCountCapRuntime,
  decision: AgentDecision,
  pos: Pick<PositionRecord, "positionId"> | undefined,
): Effect.Effect<RebalanceCountCapVerdict | undefined, never> {
  return Effect.gen(function* () {
    if (decision.action !== "REBALANCE") return undefined;
    const maxRebalances = normalizeRebalanceCounter(rt.config.maxRebalancesPerPosition);
    if (maxRebalances === 0) return undefined;
    const positionId = decision.positionId ?? pos?.positionId;
    if (positionId === undefined) return undefined;
    const rebalanceCount = yield* rt.db.getPositionEventsByPosition(positionId).pipe(
      Effect.map((events) => countLifetimeRebalances(events)),
      Effect.catch(() =>
        Effect.sync(() => {
          logger.warn(
            `[max-rebalances] ledger read failed for ${positionId} — rebalance cap fails open this cycle`,
            { pool: decision.poolAddress },
          );
          return null;
        }),
      ),
    );
    const input = {
      action: decision.action,
      rebalanceCount,
      maxRebalances,
    } as const;
    return yield* failOpenPromise(
      "cycle.rebalance-count-cap-blood",
      () => evaluateRebalanceCountCapKernel(input, { pool: decision.poolAddress }),
      () => rebalanceCountCapVerdict(input),
    );
  });
}
