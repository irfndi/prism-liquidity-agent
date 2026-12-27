import type * as Effect from "effect/Effect";
import type { PoolSnapshot, RaydiumPoolSnapshot, SnapshotAnchor, StatsSource } from "../types.js";

/** Narrow projection for TA/hot-volume series reads (timestamp/price/volume/source). */
export interface SnapshotSeriesRow {
  readonly timestamp: number;
  readonly currentPrice: number;
  readonly volume24hUsd: number;
  readonly statsSource?: StatsSource | undefined;
}

/** Pool snapshots, light projections, Raydium observations, and retention. */
export interface DbSnapshotsApi {
  /**
   * Snapshot rows WITHOUT bin-array parsing (AX-PERF): same scalar columns as
   * `getSnapshots`, but `binArray` is synthesized light (bins [], bounds =
   * active bin). For consumers that read only scalars (TVL velocity, depeg
   * drain, TA closes, drift anchors, volume spikes) — never for replay.
   */
  readonly getLightSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;

  /**
   * Narrow timestamp-ordered series (timestamp, price, 24h volume, stats
   * source) for TA/hot-volume consumers that read no other column. Optional so
   * test doubles stay valid; callers fall back to `getLightSnapshots`.
   */
  readonly getSnapshotSeries?: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<SnapshotSeriesRow>, Error>;

  /**
   * Price-anchor projection (R20): the OLDEST row in [startMs, endMs] plus the
   * newest `recentLimit` rows, deduplicated and ordered oldest-first. Price
   * drift and ~24h change only need the oldest anchor + newest row; W15 drain
   * needs the newest `lookback` rows. This replaces a full 26h light-snapshot
   * scan whose only consumers used those positions.
   */
  readonly getSnapshotPriceAnchors?: (
    poolAddress: string,
    startMs: number,
    endMs: number,
    recentLimit?: number,
  ) => Effect.Effect<ReadonlyArray<SnapshotAnchor>, Error>;

  /** True when any snapshot for the pool in [sinceMs, untilMs] has its
   *  active bin inside [lowerBinId, upperBinId] (paper in-range observation). */
  readonly existsSnapshotInBinRange: (
    poolAddress: string,
    sinceMs: number,
    untilMs: number,
    lowerBinId: number,
    upperBinId: number,
  ) => Effect.Effect<boolean, Error>;

  readonly getLatestSnapshotPrice: (poolAddress: string) => Effect.Effect<number | null, Error>;

  /**
   * Latest snapshot row for a pool (newest timestamp), or null when the
   * pool was never snapshotted. Optional so test mocks compile unchanged;
   * read-side consumers (CLI symbol enrichment) fall back gracefully when
   * an implementation omits it.
   */
  readonly getLatestSnapshot?: (poolAddress: string) => Effect.Effect<PoolSnapshot | null, Error>;

  /**
   * Latest snapshot row WITHOUT bin-array parsing (same scalar projection as
   * `getLightSnapshots`). The degraded exit context needs exactly one row and
   * only its scalars — reading the pool's full history or decoding a bin blob
   * on every failed-read cycle is wasted work. Optional so test doubles stay
   * valid; callers fall back to `getLatestSnapshot`/`getLightSnapshots`.
   */
  readonly getLatestLightSnapshot?: (
    poolAddress: string,
  ) => Effect.Effect<PoolSnapshot | null, Error>;

  readonly saveSnapshot: (snapshot: PoolSnapshot) => Effect.Effect<void, Error>;

  readonly getSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;

  readonly getSnapshotPools: () => Effect.Effect<ReadonlyArray<string>, Error>;

  readonly getSnapshotCount: (poolAddress: string) => Effect.Effect<number, Error>;

  /**
   * Persist one read-only Raydium observation in the isolated
   * `raydium_pool_snapshots` table (never `pool_snapshots`, which feeds
   * Meteora replay/strategy). Keys on (pool_address, timestamp).
   */
  readonly saveRaydiumSnapshot: (snapshot: RaydiumPoolSnapshot) => Effect.Effect<void, Error>;

  /** Latest persisted Raydium snapshot per pool, newest first (bounded by limit). */
  readonly getLatestRaydiumSnapshots: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error>;

  /**
   * Delete pool snapshots (Meteora `pool_snapshots` AND isolated
   * `raydium_pool_snapshots`) older than the cutoff; returns total deleted.
   */
  readonly pruneSnapshots: (olderThanMs: number) => Effect.Effect<number, Error>;

  /** Delete signal_snapshots rows older than the cutoff in bounded chunks. */
  readonly pruneSignalSnapshots: (olderThanMs: number) => Effect.Effect<number, Error>;
}
