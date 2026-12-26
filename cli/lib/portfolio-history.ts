/** History evidence loading and latest-snapshot price lookups. */
import * as Effect from "effect/Effect";
import type { DbApi } from "../../engine/services.js";
import type { PositionRecord } from "../../engine/db-service.js";
import {
  foldHistoryEvents,
  type HistoryEventView,
  type HistoryEvidenceContext,
} from "./portfolio-evidence.js";

export function readHistoryEvidence(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<HistoryEvidenceContext, never, never> {
  return Effect.gen(function* () {
    const all: HistoryEventView[] = [];
    for (const poolAddress of new Set(positions.map((p) => p.poolAddress))) {
      const events = yield* db
        .getPositionEvents(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed([])));
      all.push(...events);
    }
    return foldHistoryEvents(all);
  });
}

export function latestPrices(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<ReadonlyMap<string, number>, never, never> {
  return Effect.gen(function* () {
    const prices = new Map<string, number>();
    for (const pos of positions) {
      const price = yield* db
        .getLatestSnapshotPrice(pos.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (price != null) prices.set(pos.poolAddress, price);
    }
    return prices;
  });
}
