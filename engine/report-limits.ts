/**
 * Bounded reads for the data structures that are genuinely unbounded per
 * report: open positions (a working set), the number of pools whose snapshots
 * are read, and snapshot rows per pool. The CLOSED ledger itself is read in
 * full — `getClosedPositions` returns every closed row regardless, so slicing
 * it after the fact only dropped older closes from the aggregates (making
 * capital-time and the daily PnL charts describe a subset of the ledger).
 *
 * The snapshot-pool cap is a read bound, not a coverage claim: when eligible
 * pools exceed it, the report's `markouts.coverage` block names the omitted
 * pools/positions so a cohort summary never silently understates trades.
 */
export const REPORT_MAX_OPEN_POSITIONS = 100;
export const REPORT_MAX_SNAPSHOT_POOLS = 40;
export const REPORT_SNAPSHOT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const REPORT_SNAPSHOT_MAX_ROWS_PER_POOL = 2_000;
/**
 * Widest gap between `closedAt` and the snapshot used as the exit price. The
 * ledger stores no exit price, so a close is anchored to the price observation
 * around the close; beyond this window there is no observation describing the
 * exit and the row stays UNKNOWN rather than falling back to the entry price.
 */
export const REPORT_CLOSE_PRICE_MAX_GAP_MS = 60 * 60 * 1000;
