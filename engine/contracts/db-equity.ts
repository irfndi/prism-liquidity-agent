/**
 * Append-only per-cycle equity instrumentation (Phase 0 scaling prerequisite
 * F6). One row per scan cycle captures the wallet/equity/SOL-price state the
 * cycle actually measured, so scaling decisions can read a time series instead
 * of inferring equity from position ledgers.
 *
 * Measurement only: nothing in the decision pipeline reads this table, and the
 * writer is fail-open — a failed snapshot write never blocks or fails a cycle.
 * NULL means unknown; the writer never fabricates a wallet breakdown or an
 * equity-in-SOL figure it could not measure.
 */
import type * as Effect from "effect/Effect";

/** One append-only cycle equity observation. */
export interface EquitySnapshotRow {
  /** Wall-clock time the snapshot was taken (ms since epoch). */
  readonly timestamp: number;
  /** Scan cycle that produced the observation. */
  readonly cycleId: string;
  /** Paper book (true) or live wallet (false). */
  readonly paperTrading: boolean;
  /**
   * Liquid wallet value in USD (paper cash ledger in paper mode). Null only
   * when live mode has never successfully read the wallet.
   */
  readonly walletBalanceUsd: number | null;
  /** Native SOL + wrapped-SOL wallet value, when the live snapshot measured it. */
  readonly walletSolUsd: number | null;
  /** USDC wallet value, when the live snapshot measured it. */
  readonly walletUsdcUsd: number | null;
  /** Everything else in the wallet (pool residues, reward mints, …). */
  readonly walletTokenUsd: number | null;
  /** Live/config SOL price used for this cycle's SOL conversions (USD/SOL). */
  readonly solPriceUsd: number | null;
  /** Sum of tracked open-position marks (USD). */
  readonly openPositionsMarkUsd: number;
  /** `walletBalanceUsd + openPositionsMarkUsd` when the wallet value is known. */
  readonly totalEquityUsd: number | null;
  /** `totalEquityUsd / solPriceUsd`; null when either input is unknown. */
  readonly equitySol: number | null;
  /** Cumulative realized PnL over closed positions (USD); null when unknown. */
  readonly cumulativeRealizedPnlUsd: number | null;
  /** True when the cycle's wallet valuation came from a real measurement. */
  readonly measured: boolean;
}

/**
 * Equity snapshot persistence + reads. Every method is optional on the DbApi
 * so lightweight test doubles stay valid; production `DbLive` always provides
 * them.
 */
export interface DbEquitySnapshotsApi {
  readonly saveEquitySnapshot?: (row: EquitySnapshotRow) => Effect.Effect<void, Error>;

  /**
   * Snapshot rows in `[startMs, endMs]`, oldest first, bounded by `limit`
   * (most recent `limit` rows in the window). Diagnostic read only — the
   * decision pipeline never consumes it.
   */
  readonly getEquitySnapshots?: (
    startMs: number,
    endMs: number,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<EquitySnapshotRow>, Error>;

  /** Newest snapshot row, or null when none exists. */
  readonly getLatestEquitySnapshot?: () => Effect.Effect<EquitySnapshotRow | null, Error>;

  /** Delete snapshots older than `olderThanMs`; returns the deleted row count. */
  readonly pruneEquitySnapshots?: (olderThanMs: number) => Effect.Effect<number, Error>;
}
