import * as Effect from "effect/Effect";
import type { SnapshotSeriesRow } from "../contracts/db-snapshots.js";
import type { PoolSnapshot, SnapshotAnchor } from "../types.js";

/** The two snapshot-history reads `capturePoolSnapshot` depends on. */
export interface SnapshotHistorySource {
  readonly getSnapshotPriceAnchors?:
    | ((
        poolAddress: string,
        startMs: number,
        endMs: number,
        recentLimit?: number,
      ) => Effect.Effect<ReadonlyArray<SnapshotAnchor>, Error>)
    | undefined;
  readonly getLightSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
}

/** The narrow series read plus the light read it replaces in test doubles. */
export interface SnapshotSeriesSource {
  readonly getSnapshotSeries?:
    | ((
        poolAddress: string,
        startMs: number,
        endMs: number,
      ) => Effect.Effect<ReadonlyArray<SnapshotSeriesRow>, Error>)
    | undefined;
  readonly getLightSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
}

/**
 * Narrow timestamp-ordered series read for TA closes and hot-volume windows.
 * Uses `getSnapshotSeries` when present and falls back to the light projection;
 * a typed query failure degrades to an empty window (fail-open), like
 * `readPreviousSnapshots`.
 */
export function readSnapshotSeries(
  db: SnapshotSeriesSource,
  poolAddress: string,
  startMs: number,
  endMs: number,
): Effect.Effect<ReadonlyArray<SnapshotSeriesRow>> {
  const read: Effect.Effect<ReadonlyArray<SnapshotSeriesRow>, Error> = db.getSnapshotSeries !==
  undefined
    ? db.getSnapshotSeries(poolAddress, startMs, endMs)
    : db.getLightSnapshots(poolAddress, startMs, endMs);
  return read.pipe(
    Effect.catch(() => {
      const empty: ReadonlyArray<SnapshotSeriesRow> = [];
      return Effect.succeed(empty);
    }),
  );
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
): Effect.Effect<ReadonlyArray<SnapshotAnchor>> {
  const read: Effect.Effect<ReadonlyArray<SnapshotAnchor>, Error> = db.getSnapshotPriceAnchors !==
  undefined
    ? db.getSnapshotPriceAnchors(poolAddress, startMs, endMs, anchorLookback)
    : db.getLightSnapshots(poolAddress, startMs, endMs);
  return read.pipe(
    Effect.catch(() => {
      const empty: ReadonlyArray<PoolSnapshot> = [];
      return Effect.succeed(empty);
    }),
  );
}
