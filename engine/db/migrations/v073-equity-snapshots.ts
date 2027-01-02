import type { Migration } from "../run-migrations.js";

/**
 * Append-only per-cycle equity instrumentation (Phase 0 scaling prerequisite
 * F6). One row per scan cycle; the table is never updated in place, and the
 * bounded retention pass deletes rows older than the snapshot retention
 * window. NULL means the cycle could not measure that figure.
 */
export const equitySnapshotsMigration: Migration = {
  version: 73,
  name: "equity_snapshots",
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS equity_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        cycle_id TEXT NOT NULL,
        paper_trading INTEGER NOT NULL,
        wallet_balance_usd REAL,
        wallet_sol_usd REAL,
        wallet_usdc_usd REAL,
        wallet_token_usd REAL,
        sol_price_usd REAL,
        open_positions_mark_usd REAL NOT NULL,
        total_equity_usd REAL,
        equity_sol REAL,
        cumulative_realized_pnl_usd REAL,
        measured INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_equity_snapshots_timestamp
        ON equity_snapshots(timestamp);
    `);
  },
};
