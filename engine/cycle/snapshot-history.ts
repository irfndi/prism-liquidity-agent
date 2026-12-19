import { Effect } from "effect";
import type { PoolSnapshot } from "../types.js";

/** The two snapshot-history reads `capturePoolSnapshot` depends on. */
export interface SnapshotHistorySource {
  readonly getSnapshotPriceAnchors?:
    | ((
        poolAddress: string,
        startMs: number,
        endMs: number,
        recentLimit?: number,
      ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>)
    | undefined;
  readonly getLightSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
}

/**
 * Bounded previous-snapshot read for one pool (TVL velocity, price drift, W15
 * drain). Snapshot history is ADVISORY: a typed query failure degrades to an
 * empty window, exactly like the legacy light-snapshot fallback, so one bad
 * read can never skip the whole pool cycle (or the scheduled cycle that
 * contains it).
 */
export function readPreviousSnapshots(
  db: SnapshotHistorySource,
  poolAddress: string,
  startMs: number,
  endMs: number,
  anchorLookback: number,
): Effect.Effect<ReadonlyArray<PoolSnapshot>> {
  const read =
    db.getSnapshotPriceAnchors !== undefined
      ? db.getSnapshotPriceAnchors(poolAddress, startMs, endMs, anchorLookback)
      : db.getLightSnapshots(poolAddress, startMs, endMs);
  return read.pipe(
    Effect.catch(() => {
      const empty: ReadonlyArray<PoolSnapshot> = [];
      return Effect.succeed(empty);
    }),
  );
}
