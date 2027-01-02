/**
 * Append-only equity snapshot store (Phase 0 scaling prerequisite F6).
 *
 * One SQL surface: insert-only writes plus diagnostic reads and a bounded
 * retention delete. Rows are never updated in place, so the table is a true
 * per-cycle time series.
 */
import type { Database } from "bun:sqlite";
import type { DbEquitySnapshotsApi, EquitySnapshotRow } from "../contracts/db-equity.js";
import {
  nullableNumberColumn,
  numberColumn,
  queryAll,
  queryOne,
  runInsert,
  runOne,
  textColumn,
  tryDb,
  type DbRow,
} from "./context.js";

const INSERT_EQUITY_SNAPSHOT = `INSERT INTO equity_snapshots (
    timestamp, cycle_id, paper_trading, wallet_balance_usd, wallet_sol_usd,
    wallet_usdc_usd, wallet_token_usd, sol_price_usd, open_positions_mark_usd,
    total_equity_usd, equity_sol, cumulative_realized_pnl_usd, measured, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SELECT_EQUITY_COLUMNS = `timestamp, cycle_id, paper_trading, wallet_balance_usd,
  wallet_sol_usd, wallet_usdc_usd, wallet_token_usd, sol_price_usd,
  open_positions_mark_usd, total_equity_usd, equity_sol,
  cumulative_realized_pnl_usd, measured`;

function rowToEquitySnapshot(row: DbRow): EquitySnapshotRow {
  return {
    timestamp: numberColumn(row.timestamp, 0),
    cycleId: textColumn(row.cycle_id, ""),
    paperTrading: numberColumn(row.paper_trading, 0) !== 0,
    walletBalanceUsd: nullableNumberColumn(row.wallet_balance_usd),
    walletSolUsd: nullableNumberColumn(row.wallet_sol_usd),
    walletUsdcUsd: nullableNumberColumn(row.wallet_usdc_usd),
    walletTokenUsd: nullableNumberColumn(row.wallet_token_usd),
    solPriceUsd: nullableNumberColumn(row.sol_price_usd),
    openPositionsMarkUsd: numberColumn(row.open_positions_mark_usd, 0),
    totalEquityUsd: nullableNumberColumn(row.total_equity_usd),
    equitySol: nullableNumberColumn(row.equity_sol),
    cumulativeRealizedPnlUsd: nullableNumberColumn(row.cumulative_realized_pnl_usd),
    measured: numberColumn(row.measured, 0) !== 0,
  };
}

/** Raw synchronous append (caller owns the Effect/error wrapper). */
function insertEquitySnapshot(db: Database, row: EquitySnapshotRow): void {
  runInsert(
    db,
    INSERT_EQUITY_SNAPSHOT,
    row.timestamp,
    row.cycleId,
    row.paperTrading ? 1 : 0,
    row.walletBalanceUsd,
    row.walletSolUsd,
    row.walletUsdcUsd,
    row.walletTokenUsd,
    row.solPriceUsd,
    row.openPositionsMarkUsd,
    row.totalEquityUsd,
    row.equitySol,
    row.cumulativeRealizedPnlUsd,
    row.measured ? 1 : 0,
    Date.now(),
  );
}

/** Repository store composed into DbLive. */
export function createEquitySnapshotStore(db: Database): DbEquitySnapshotsApi {
  return {
    saveEquitySnapshot: (row) => tryDb(() => insertEquitySnapshot(db, row)),
    getEquitySnapshots: (startMs, endMs, limit = 500) =>
      tryDb(() => {
        const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 500;
        return queryAll<DbRow>(
          db,
          `SELECT ${SELECT_EQUITY_COLUMNS} FROM equity_snapshots
             WHERE timestamp >= ? AND timestamp <= ?
             ORDER BY timestamp DESC
             LIMIT ?`,
          startMs,
          endMs,
          bounded,
        )
          .map(rowToEquitySnapshot)
          .reverse();
      }),
    getLatestEquitySnapshot: () =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          `SELECT ${SELECT_EQUITY_COLUMNS} FROM equity_snapshots
             ORDER BY timestamp DESC
             LIMIT 1`,
        );
        return row === null ? null : rowToEquitySnapshot(row);
      }),
    pruneEquitySnapshots: (olderThanMs) =>
      tryDb(() => runOne(db, "DELETE FROM equity_snapshots WHERE timestamp < ?", olderThanMs)),
  };
}
