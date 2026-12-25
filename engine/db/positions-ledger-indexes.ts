import type { Database } from "bun:sqlite";
import { hasColumn, hasTable } from "./context.js";

/**
 * Migration v56: indexes for the closed-ledger read shapes.
 *
 * The closed-ledger reads all filter/order on the close-time expression and
 * the per-cycle pool kill switches seek newest-first by pool. Plain
 * closed_at/paper_exited_at indexes cannot serve either shape (the OR
 * predicate and COALESCE ordering force a table scan + temp sort). Ascending
 * index columns serve DESC ordering via SQLite's reverse scan (including
 * implicit rowid ASC -> DESC tie-break), so no temp b-tree. Non-destructive
 * and idempotent; guarded on legacy-shaped tables.
 */
export function ensurePositionsClosedLedgerIndexes(db: Database): void {
  if (
    !hasTable(db, "positions") ||
    !hasColumn(db, "positions", "closed_at") ||
    !hasColumn(db, "positions", "paper_exited_at")
  ) {
    return;
  }
  if (hasColumn(db, "positions", "timestamp")) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_expr
               ON positions(COALESCE(closed_at, paper_exited_at), timestamp)`);
    if (hasColumn(db, "positions", "pool_address")) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_pool_closed_expr
                 ON positions(pool_address, COALESCE(closed_at, paper_exited_at), timestamp)`);
    }
  }
  // Partial covering indexes for the per-cycle realized-PnL sums: only closed
  // rows with a known finite realization are indexed, and the queried columns
  // are inside the index so SUM/COUNT never touch the table. The WHERE
  // predicates intentionally mirror the query text so SQLite can prove
  // partial-index eligibility.
  if (
    hasColumn(db, "positions", "realized_pnl_usd") &&
    hasColumn(db, "positions", "position_pubkey")
  ) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_usd
               ON positions(realized_pnl_usd, position_pubkey)
               WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`);
  }
  if (hasColumn(db, "positions", "realized_pnl_sol")) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_sol
               ON positions(realized_pnl_sol)
               WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                 AND realized_pnl_sol IS NOT NULL
                 AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`);
  }
}

export const positionsClosedLedgerIndexesMigration = {
  version: 56,
  name: "positions_closed_ledger_indexes",
  up: ensurePositionsClosedLedgerIndexes,
} as const;
