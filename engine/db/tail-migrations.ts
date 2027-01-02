import type { Database } from "bun:sqlite";
import { hasColumn, hasTable } from "./context.js";

/**
 * One fee_claims row per on-chain claim signature: position_id/sweep rows use
 * deterministic signatures, and a retried write must be idempotent instead of
 * being double-counted by PnL reads. Duplicate legacy rows are collapsed to the
 * earliest row before the unique partial index is created.
 */
export const feeClaimsTxSignatureIndexMigration = {
  version: 59,
  name: "fee_claims_tx_signature_unique",
  up: (db: Database) => {
    if (!hasTable(db, "fee_claims") || !hasColumn(db, "fee_claims", "tx_signature")) return;
    db.exec(`
      DELETE FROM fee_claims
       WHERE tx_signature IS NOT NULL AND tx_signature <> ''
         AND rowid NOT IN (
           SELECT MIN(rowid) FROM fee_claims
            WHERE tx_signature IS NOT NULL AND tx_signature <> ''
            GROUP BY tx_signature
         );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_claims_tx_signature
        ON fee_claims(tx_signature)
        WHERE tx_signature IS NOT NULL AND tx_signature <> '';
    `);
  },
} as const;

/**
 * Broadcast blockhash expiry on settlement jobs: persists the transaction's
 * `lastValidBlockHeight` so a `not_found` signature can be proven expired
 * once the finalized block height passes it. Legacy rows stay NULL and keep
 * the conservative retain-until-expiry behavior.
 */
export const settlementJobsLastValidBlockHeightMigration = {
  version: 64,
  name: "settlement_jobs_last_valid_block_height",
  up: (db: Database) => {
    if (!hasTable(db, "settlement_jobs")) return;
    if (hasColumn(db, "settlement_jobs", "last_valid_block_height")) return;
    db.exec("ALTER TABLE settlement_jobs ADD COLUMN last_valid_block_height INTEGER");
  },
} as const;

/**
 * Per-position market-cap thesis break: the ENTER-time non-major-leg market
 * cap is stamped once and carried across rebalances (the upsert COALESCEs it),
 * so the stop always compares against the original entry thesis. NULL means
 * unknown (legacy rows, undatapi entries) and the stop fails open.
 */
export const positionsEntryMcapMigration = {
  version: 62,
  name: "positions_entry_mcap_usd",
  up: (db: Database) => {
    if (!hasTable(db, "positions") || hasColumn(db, "positions", "entry_mcap_usd")) return;
    db.exec("ALTER TABLE positions ADD COLUMN entry_mcap_usd REAL");
  },
} as const;

/**
 * One EXIT event per position: readers (actualization vs PnL audit) select the
 * first EXIT row and can disagree if a retry or concurrent close writes a
 * second one. Legacy duplicates are collapsed to the earliest row.
 */
export const positionEventsExitUniqueMigration = {
  version: 61,
  name: "position_events_exit_unique",
  up: (db: Database) => {
    if (
      !hasTable(db, "position_events") ||
      !hasColumn(db, "position_events", "event") ||
      !hasColumn(db, "position_events", "position_id")
    ) {
      return;
    }
    db.exec(`
      DELETE FROM position_events
       WHERE event = 'EXIT'
         AND position_id IS NOT NULL
         AND rowid NOT IN (
           SELECT MIN(rowid) FROM position_events
            WHERE event = 'EXIT' AND position_id IS NOT NULL
            GROUP BY position_id
         );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_position_events_exit_unique
        ON position_events(position_id)
        WHERE event = 'EXIT' AND position_id IS NOT NULL;
    `);
  },
} as const;

/**
 * Explicit venue/chain identity on every position/venue table (PRIS-84
 * sequencing step 1). Additive: `positions`, `pool_snapshots` and the paper
 * books already carry `venue`; every table gains `chain_id` defaulting to
 * `solana`, and legacy rows are backfilled to the historical Meteora DLMM /
 * solana values so current data reads unchanged.
 */
export const venueChainIdentityMigration = {
  version: 63,
  name: "venue_chain_identity",
  up: (db: Database) => {
    const tables = [
      "positions",
      "pool_snapshots",
      "raydium_pool_snapshots",
      "raydium_paper_positions",
      "orca_paper_positions",
      "dlmm_pro_paper_positions",
    ] as const;
    for (const table of tables) {
      if (!hasTable(db, table)) continue;
      if (!hasColumn(db, table, "venue")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN venue TEXT NOT NULL DEFAULT 'meteora-dlmm'`);
      }
      if (!hasColumn(db, table, "chain_id")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN chain_id TEXT NOT NULL DEFAULT 'solana'`);
      }
      db.exec(`UPDATE ${table} SET venue = 'meteora-dlmm' WHERE venue IS NULL OR venue = ''`);
      db.exec(`UPDATE ${table} SET chain_id = 'solana' WHERE chain_id IS NULL OR chain_id = ''`);
    }
  },
} as const;

/**
 * Receipt-bearing ENTER events for the measured prep-fee sample. The gas
 * reserve reader filters ENTER rows by a metadata evidence predicate; without
 * a partial index matching that predicate SQLite walks the whole append-only
 * event history when fee-bearing rows are rare. Index only the rows that can
 * yield a sample.
 */
export const positionEventsEnterFeeIndexMigration = {
  version: 65,
  name: "position_events_enter_fee_index",
  up: (db: Database) => {
    if (
      !hasTable(db, "position_events") ||
      !hasColumn(db, "position_events", "created_at") ||
      !hasColumn(db, "position_events", "event") ||
      !hasColumn(db, "position_events", "metadata")
    ) {
      return;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_position_events_enter_fee_time
               ON position_events(created_at DESC)
               WHERE event = 'ENTER' AND metadata LIKE '%feeUsd%'`);
  },
} as const;

/**
 * Persisted equity high-water mark for the paper venue books (trailing
 * take-profit). Additive nullable column: legacy rows stay NULL (the lane
 * floors the first peak at the deposited basis).
 */
export const paperPositionsPeakEquityMigration = {
  version: 66,
  name: "paper_positions_peak_equity_usd",
  up: (db: Database) => {
    const tables = [
      "raydium_paper_positions",
      "orca_paper_positions",
      "dlmm_pro_paper_positions",
    ] as const;
    for (const table of tables) {
      if (!hasTable(db, table)) continue;
      if (hasColumn(db, table, "peak_equity_usd")) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN peak_equity_usd REAL`);
    }
  },
} as const;

/**
 * Isolated EVM micro-canary trade ledger (Base / BSC). Deliberately a SEPARATE
 * table from the Solana `positions` ledger: no `audit-pnl`, `pnl-reconcile`,
 * `derived-samples`, report, or forensics read of the Solana ledger can ever
 * see these rows. Monetary columns stay nullable where the value is
 * unmeasured — a missing fill/gas/fee/PnL is NULL, never a fabricated 0.
 */
export const evmCanaryTradesMigration = {
  version: 67,
  name: "evm_canary_trades",
  up: (db: Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS evm_canary_trades (
        trade_id TEXT PRIMARY KEY,
        chain TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        protocol TEXT NOT NULL,
        pool_address TEXT NOT NULL,
        token_id TEXT,
        settlement_symbol TEXT NOT NULL,
        status TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        deposited_usd REAL NOT NULL,
        live_fill_price_usd REAL,
        live_gas_usd REAL,
        live_fees_usd REAL,
        live_net_pnl_usd REAL,
        paper_fill_price_usd REAL,
        paper_gas_usd REAL,
        paper_fees_usd REAL,
        paper_net_pnl_usd REAL,
        open_tx_hash TEXT,
        close_tx_hash TEXT,
        notes TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_evm_canary_trades_chain_status
        ON evm_canary_trades (chain, status, opened_at DESC);
    `);
  },
} as const;

/**
 * Query indexes for the autonomous lane's hot reads (v68).
 *
 * `(chain, pool_address, status, closed_at DESC, trade_id)` serves the
 * latest-per-pool window function and the per-pool cooldown lookup: the lane
 * reads every configured pool in ONE query, partitioned by `pool_address`.
 *
 * `listEvmCanaryTradesSince` filters `opened_at >= day OR closed_at >= day`.
 * SQLite's OR optimization can only use one index per arm, and the existing
 * `(chain, status, opened_at)` index cannot serve either arm because `status`
 * sits between `chain` and the timestamp. Two narrow `(chain, <time>)` indexes
 * are cheaper than rewriting the query as a UNION (which would duplicate the
 * row mapping and still need both scans), and they keep the UTC-day cap read
 * bounded as the ledger grows.
 */
export const evmCanaryTradeQueryIndexesMigration = {
  version: 68,
  name: "evm_canary_trades_query_indexes",
  up: (db: Database) => {
    if (!hasTable(db, "evm_canary_trades")) return;
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_evm_canary_trades_chain_pool
        ON evm_canary_trades (chain, pool_address, status, closed_at DESC, trade_id);
      CREATE INDEX IF NOT EXISTS idx_evm_canary_trades_chain_opened
        ON evm_canary_trades (chain, opened_at);
      CREATE INDEX IF NOT EXISTS idx_evm_canary_trades_chain_closed
        ON evm_canary_trades (chain, closed_at);
    `);
  },
} as const;

/**
 * Pre-mint gas already paid on a pending mint (v69). The autonomous lane's
 * `onMintBroadcast` hook persists the approval gas here BEFORE the receipt
 * wait, so recovery can add the recovered mint's gas once instead of either
 * losing the approvals or double-counting a mint whose logs were unreadable.
 * Legacy rows stay NULL and recovery keeps the total unknown (fail-closed).
 */
export const evmCanaryPreMintGasMigration = {
  version: 69,
  name: "evm_canary_trades_pre_mint_gas",
  up: (db: Database) => {
    if (!hasTable(db, "evm_canary_trades")) return;
    if (hasColumn(db, "evm_canary_trades", "pre_mint_gas_usd")) return;
    db.exec("ALTER TABLE evm_canary_trades ADD COLUMN pre_mint_gas_usd REAL");
  },
} as const;

/**
 * Time-scoped gas components (v70): `entry_gas_usd` + `close_gas_usd` keep the
 * UTC-day gas cap from re-charging entry gas when a position closes on a later
 * day. `live_gas_usd` stays the lifetime total used for realized PnL. Legacy
 * rows keep NULL components and the day read fails closed for them.
 */
export const evmCanaryGasComponentsMigration = {
  version: 70,
  name: "evm_canary_gas_components",
  up: (db: Database) => {
    if (!hasTable(db, "evm_canary_trades")) return;
    if (!hasColumn(db, "evm_canary_trades", "entry_gas_usd")) {
      db.exec("ALTER TABLE evm_canary_trades ADD COLUMN entry_gas_usd REAL");
    }
    if (!hasColumn(db, "evm_canary_trades", "close_gas_usd")) {
      db.exec("ALTER TABLE evm_canary_trades ADD COLUMN close_gas_usd REAL");
    }
    if (!hasColumn(db, "evm_canary_trades", "last_close_attempt_at")) {
      db.exec("ALTER TABLE evm_canary_trades ADD COLUMN last_close_attempt_at INTEGER");
    }
  },
} as const;

/**
 * Index-only migration for the ledger read paths that were scanning
 * (docs/db-deslop-audit.md findings 1, 3 and 4). Additive: no column, table,
 * or existing index changes, so an old binary reading this schema is
 * unaffected.
 *
 * - `idx_systemone_verdicts_request` serves the `request_id` correlation in
 *   `getSystemOneDailyStats` (previously a full verdict scan per reservation)
 *   and the request-id lookups behind the budget/verdict join.
 * - `idx_systemone_verdicts_effective_ts` matches the query's exact
 *   `COALESCE(budget_reserved_at_ms, timestamp) >= ?` predicate; the plain
 *   `timestamp` index cannot serve a wrapped column.
 * - `idx_fee_claims_unreported` is partial on the unreported arm only.
 * - `idx_settlement_jobs_ledger_list` orders the wallet ledger by `created_at`
 *   without a temp B-tree.
 */
/**
 * Schema-integrity rebuild (v72, docs/db-deslop-audit.md finding 7).
 *
 * SQLite cannot add a `FOREIGN KEY`, `CHECK`, or `NOT NULL` to an existing
 * table, so the affected tables are rebuilt with the SQLite-prescribed recipe
 * (create new, copy, drop old, rename, recreate every index). The rebuilds
 * stay additive in meaning:
 *
 * - `positions`: `position_id` becomes an explicit `NOT NULL` primary key
 *   (SQLite's `TEXT PRIMARY KEY` did not imply it). The duplicate close fact
 *   (`closed_at` / `paper_exited_at`) is NOT tightened here — the paper close
 *   path writes both — so the canonical derived close timestamp is exposed by
 *   the `positions_closed_fact` view (`COALESCE(closed_at, paper_exited_at)`)
 *   and documented as an invariant; the column is not dropped.
 * - `settlement_jobs`: `position_id` becomes a nullable
 *   `REFERENCES positions(position_id) ON DELETE SET NULL` link (history is
 *   never cascaded away). The table previously overloaded that column with
 *   synthetic attribution keys (`orphan:…` / `rollback:…`) that have no
 *   position row; they move to the new `attribution_key` column, and real
 *   position ids whose row was already pruned are quarantined in
 *   `schema_orphan_references` before `position_id` is cleared.
 * - `systemone_verdicts`: `position_id` gains the same nullable
 *   `ON DELETE SET NULL` foreign key; pruned references are quarantined first.
 * - `systemone_budget_reservations`: `request_id` becomes `NOT NULL` so the
 *   `NOT IN` read arm can never be zeroed by a NULL key.
 *
 * Orphan references are never deleted silently: the original key and the full
 * pre-transform row payload are kept in `schema_orphan_references` with the
 * reason. The migration is guarded per table/column so a partially migrated
 * or legacy database is left intact, and it verifies
 * `PRAGMA foreign_key_check` before returning.
 */

const POSITIONS_TARGET_COLUMNS = [
  "position_id",
  "pool_address",
  "position_pubkey",
  "deposited_usd",
  "current_value_usd",
  "token_x_symbol",
  "token_y_symbol",
  "active_bin_id",
  "lower_bin_id",
  "upper_bin_id",
  "timestamp",
  "out_of_range_since",
  "oor_cycle_count",
  "last_fee_claim_at",
  "trailing_stop_threshold",
  "highest_value_usd",
  "last_rebalance_at",
  "paper_exited_at",
  "entry_signal_timestamp",
  "entry_signal_snapshot_id",
  "entry_price_usd",
  "entry_amount_x_usd",
  "entry_amount_y_usd",
  "cumulative_fees_claimed_usd",
  "cumulative_rewards_claimed_usd",
  "closed_at",
  "realized_pnl_usd",
  "position_mode",
  "tp_ladder_json",
  "invalidation_stop_price",
  "launch_runner",
  "launch_runner_steps",
  "launch_runner_anchor_price",
  "valuation_anchor_price_usd",
  "valuation_anchor_bin_id",
  "valuation_anchor_value_usd",
  "entry_overhead_usd",
  "close_pending_verification_at",
  "entry_sol_price_usd",
  "realized_pnl_sol",
  "settlement_close_sol_proceeds_usd",
  "valuation_anchor_quote_price_usd",
  "settlement_direct_leg_proceeds_usd",
  "entry_distribution",
  "redistribution_anchor_bin_id",
  "venue",
  "position_kind",
  "nft_mint",
  "nft_token_account",
  "lp_mint",
  "lower_tick",
  "upper_tick",
  "tick_spacing",
  "liquidity_atomic",
  "locked_liquidity_atomic",
  "exit_blocked_reason",
  "token_x_mint",
  "token_y_mint",
  "settlement_direct_leg_atomics_json",
  "cumulative_fees_claimed_sol",
  "cumulative_rewards_claimed_sol",
  "entry_mcap_usd",
  "chain_id",
] as const;

const POSITIONS_DEFAULT_COLUMNS = new Set([
  "cumulative_fees_claimed_usd",
  "cumulative_rewards_claimed_usd",
  "venue",
  "chain_id",
]);

const SETTLEMENT_JOB_TARGET_COLUMNS = [
  "id",
  "wallet_address",
  "agent_instance_id",
  "position_id",
  "attribution_key",
  "pool_address",
  "token_mint",
  "amount_atomic",
  "destination_asset",
  "status",
  "attempts",
  "next_retry_at",
  "tx_signature",
  "expires_at",
  "error",
  "created_at",
  "updated_at",
  "confirmed_output_atomic",
  "output_usd",
  "execution_cost_usd",
  "finalized_at",
  "realized_pnl_usd",
  "chunk_remainder_atomic",
  "claim_owner",
  "claim_expires_at",
  "last_valid_block_height",
] as const;

const REQUIRED_TEXT_JOB_COLUMNS = new Set([
  "id",
  "wallet_address",
  "agent_instance_id",
  "pool_address",
  "token_mint",
  "amount_atomic",
  "destination_asset",
  "status",
]);

const REQUIRED_INT_JOB_COLUMNS = new Set(["attempts", "expires_at", "created_at", "updated_at"]);

function sqliteColumns(db: Database, table: string): Set<string> {
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function sqliteColumnIsNotNull(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows always carry `name` and `notnull` fields.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
  }>;
  return rows.some((row) => row.name === column && row.notnull === 1);
}

function sqliteHasForeignKey(db: Database, table: string): boolean {
  // SAFETY: PRAGMA foreign_key_list returns one row per declared foreign key.
  const rows = db.query(`PRAGMA foreign_key_list(${table})`).all() as unknown[];
  return rows.length > 0;
}

/** One `bun:sqlite` cell of a quarantined row. The four tables v72 quarantines
 *  (`positions`, `settlement_jobs`, `systemone_verdicts`,
 *  `systemone_budget_reservations`) are TEXT/INTEGER/REAL/NULL only — no BLOB
 *  columns — so the payload serializes as plain JSON. */
type QuarantineCell = string | number | null;

/** A quarantined source row selected with `SELECT rowid AS rowid, *`. */
type QuarantineSourceRow = Readonly<Record<string, QuarantineCell>> & { readonly rowid: number };

/** Serialize a quarantined row for the payload: the integer `rowid` is already
 *  carried by `row_id`/`ref_value`, and it is meaningless after the table
 *  rebuild, so it is not duplicated. */
function quarantineRowPayload(row: QuarantineSourceRow): string {
  return JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => key !== "rowid")));
}

function quarantineOrphanReference(
  db: Database,
  table: string,
  rowId: string,
  column: string,
  refValue: string,
  reason: string,
  rowPayload: string,
): void {
  db.query(
    `INSERT OR IGNORE INTO schema_orphan_references
       (table_name, row_id, column_name, ref_value, reason, row_payload, quarantined_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(table, rowId, column, refValue, reason, rowPayload, Date.now());
}

interface CopyPlan {
  readonly columns: string[];
  readonly expressions: string[];
}

/** Build an INSERT ... SELECT plan over the columns that actually exist. */
function buildCopyPlan(
  existing: Set<string>,
  target: readonly string[],
  missingExpressions: Readonly<Record<string, string>>,
  defaultColumns: Set<string>,
): CopyPlan {
  const columns: string[] = [];
  const expressions: string[] = [];
  for (const column of target) {
    if (existing.has(column)) {
      columns.push(column);
      expressions.push(column);
      continue;
    }
    if (defaultColumns.has(column)) continue;
    columns.push(column);
    expressions.push(missingExpressions[column] ?? "NULL");
  }
  return { columns, expressions };
}

function rebuildPositionsTable(db: Database): void {
  if (!hasTable(db, "positions") || !hasColumn(db, "positions", "position_id")) return;
  if (sqliteColumnIsNotNull(db, "positions", "position_id")) return;

  // SAFETY: SELECT projects rowid plus every positions column for the quarantine payload.
  const nullKeys = db
    .query("SELECT rowid AS rowid, * FROM positions WHERE position_id IS NULL OR position_id = ''")
    .all() as QuarantineSourceRow[];
  for (const row of nullKeys) {
    quarantineOrphanReference(
      db,
      "positions",
      `rowid:${row.rowid}`,
      "position_id",
      "",
      "null_primary_key",
      quarantineRowPayload(row),
    );
  }
  db.exec("DELETE FROM positions WHERE position_id IS NULL OR position_id = ''");

  db.exec(`
    CREATE TABLE positions_new (
      position_id TEXT PRIMARY KEY NOT NULL,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      deposited_usd REAL,
      current_value_usd REAL,
      token_x_symbol TEXT,
      token_y_symbol TEXT,
      active_bin_id INTEGER,
      lower_bin_id INTEGER,
      upper_bin_id INTEGER,
      timestamp INTEGER,
      out_of_range_since INTEGER,
      oor_cycle_count INTEGER DEFAULT 0,
      last_fee_claim_at INTEGER DEFAULT 0,
      trailing_stop_threshold REAL,
      highest_value_usd REAL,
      last_rebalance_at INTEGER DEFAULT 0,
      paper_exited_at INTEGER,
      entry_signal_timestamp INTEGER,
      entry_signal_snapshot_id INTEGER,
      entry_price_usd REAL,
      entry_amount_x_usd REAL,
      entry_amount_y_usd REAL,
      cumulative_fees_claimed_usd REAL NOT NULL DEFAULT 0,
      cumulative_rewards_claimed_usd REAL NOT NULL DEFAULT 0,
      closed_at INTEGER,
      realized_pnl_usd REAL,
      position_mode TEXT,
      tp_ladder_json TEXT,
      invalidation_stop_price REAL,
      launch_runner INTEGER,
      launch_runner_steps INTEGER,
      launch_runner_anchor_price REAL,
      valuation_anchor_price_usd REAL,
      valuation_anchor_bin_id INTEGER,
      valuation_anchor_value_usd REAL,
      entry_overhead_usd REAL,
      close_pending_verification_at INTEGER,
      entry_sol_price_usd REAL,
      realized_pnl_sol REAL,
      settlement_close_sol_proceeds_usd REAL,
      valuation_anchor_quote_price_usd REAL,
      settlement_direct_leg_proceeds_usd REAL,
      entry_distribution TEXT,
      redistribution_anchor_bin_id INTEGER,
      venue TEXT NOT NULL DEFAULT 'meteora-dlmm',
      position_kind TEXT,
      nft_mint TEXT,
      nft_token_account TEXT,
      lp_mint TEXT,
      lower_tick INTEGER,
      upper_tick INTEGER,
      tick_spacing INTEGER,
      liquidity_atomic TEXT,
      locked_liquidity_atomic TEXT,
      exit_blocked_reason TEXT,
      token_x_mint TEXT,
      token_y_mint TEXT,
      settlement_direct_leg_atomics_json TEXT,
      cumulative_fees_claimed_sol REAL,
      cumulative_rewards_claimed_sol REAL,
      entry_mcap_usd REAL,
      chain_id TEXT NOT NULL DEFAULT 'solana'
    );
  `);
  const plan = buildCopyPlan(
    sqliteColumns(db, "positions"),
    POSITIONS_TARGET_COLUMNS,
    { pool_address: "''" },
    POSITIONS_DEFAULT_COLUMNS,
  );
  db.exec(`
    INSERT INTO positions_new (${plan.columns.join(", ")})
    SELECT ${plan.expressions.join(", ")}
    FROM positions;
  `);
  // additive-guard: allow — SQLite-prescribed table-rebuild recipe (copy, drop, rename)
  db.exec(`
    DROP TABLE positions;
    ALTER TABLE positions_new RENAME TO positions;
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_positions_pool ON positions(pool_address);
    CREATE INDEX IF NOT EXISTS idx_positions_closed_at ON positions(closed_at);
    CREATE INDEX IF NOT EXISTS idx_positions_entry_overhead_ts
      ON positions(timestamp DESC)
      WHERE entry_overhead_usd > 0;
    CREATE INDEX IF NOT EXISTS idx_positions_closed_expr
      ON positions(COALESCE(closed_at, paper_exited_at), timestamp);
    CREATE INDEX IF NOT EXISTS idx_positions_pool_closed_expr
      ON positions(pool_address, COALESCE(closed_at, paper_exited_at), timestamp);
    CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_usd
      ON positions(realized_pnl_usd, position_pubkey)
      WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
        AND realized_pnl_usd IS NOT NULL
        AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308;
    CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_sol
      ON positions(realized_pnl_sol)
      WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
        AND realized_pnl_sol IS NOT NULL
        AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308;
  `);
}

function ensurePositionsClosedFactView(db: Database): void {
  const required = ["position_id", "pool_address", "closed_at", "paper_exited_at"];
  if (!hasTable(db, "positions") || !required.every((column) => hasColumn(db, "positions", column)))
    return;
  db.exec(`
    CREATE VIEW IF NOT EXISTS positions_closed_fact AS
    SELECT position_id,
           pool_address,
           COALESCE(closed_at, paper_exited_at) AS close_ts,
           CASE
             WHEN closed_at IS NOT NULL AND paper_exited_at IS NOT NULL THEN 'both'
             WHEN closed_at IS NOT NULL THEN 'closed_at'
             WHEN paper_exited_at IS NOT NULL THEN 'paper_exited_at'
             ELSE NULL
           END AS close_source
      FROM positions
     WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL;
  `);
}

function rebuildBudgetReservationsTable(db: Database): void {
  if (!hasTable(db, "systemone_budget_reservations")) return;
  if (!hasColumn(db, "systemone_budget_reservations", "request_id")) return;
  if (sqliteColumnIsNotNull(db, "systemone_budget_reservations", "request_id")) return;

  // SAFETY: SELECT projects rowid plus every reservation column for the quarantine payload.
  const nullKeys = db
    .query(
      "SELECT rowid AS rowid, * FROM systemone_budget_reservations WHERE request_id IS NULL OR request_id = ''",
    )
    .all() as Array<QuarantineSourceRow & { readonly reserved_at_ms: number }>;
  for (const row of nullKeys) {
    quarantineOrphanReference(
      db,
      "systemone_budget_reservations",
      `reserved:${row.reserved_at_ms}:rowid:${row.rowid}`,
      "request_id",
      "",
      "null_primary_key",
      quarantineRowPayload(row),
    );
  }
  db.exec("DELETE FROM systemone_budget_reservations WHERE request_id IS NULL OR request_id = ''");
  // additive-guard: allow — SQLite-prescribed table-rebuild recipe (copy, drop, rename)
  db.exec(`
    CREATE TABLE systemone_budget_reservations_new (
      request_id TEXT PRIMARY KEY NOT NULL,
      reserved_at_ms INTEGER NOT NULL,
      estimated_cost_usd REAL,
      logged_at INTEGER NOT NULL
    );
    INSERT INTO systemone_budget_reservations_new
      (request_id, reserved_at_ms, estimated_cost_usd, logged_at)
    SELECT request_id, reserved_at_ms, estimated_cost_usd, logged_at
    FROM systemone_budget_reservations;
    DROP TABLE systemone_budget_reservations;
    ALTER TABLE systemone_budget_reservations_new RENAME TO systemone_budget_reservations;
    CREATE INDEX IF NOT EXISTS idx_systemone_budget_reservations_reserved
      ON systemone_budget_reservations(reserved_at_ms);
  `);
}

function rebuildSystemOneVerdictsTable(db: Database): void {
  if (!hasTable(db, "positions") || !hasTable(db, "systemone_verdicts")) return;
  if (!hasColumn(db, "systemone_verdicts", "position_id")) return;
  if (sqliteHasForeignKey(db, "systemone_verdicts")) return;

  // SAFETY: SELECT projects rowid plus every verdict column for the quarantine payload.
  const orphanVerdicts = db
    .query(
      `SELECT v.rowid AS rowid, v.*
         FROM systemone_verdicts v
        WHERE v.position_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.position_id = v.position_id)`,
    )
    .all() as Array<QuarantineSourceRow & { readonly id: number; readonly position_id: string }>;
  for (const row of orphanVerdicts) {
    quarantineOrphanReference(
      db,
      "systemone_verdicts",
      String(row.id),
      "position_id",
      row.position_id,
      "position_row_missing",
      quarantineRowPayload(row),
    );
  }
  // SAFETY: sqlite_sequence has at most one row per AUTOINCREMENT table with an integer seq.
  const seqRow = db
    .query("SELECT seq FROM sqlite_sequence WHERE name = 'systemone_verdicts'")
    .get() as { seq: number } | null;
  // additive-guard: allow — SQLite-prescribed table-rebuild recipe (copy, drop, rename)
  db.exec(`
    CREATE TABLE systemone_verdicts_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      budget_reserved_at_ms INTEGER,
      request_id TEXT,
      cycle_id TEXT,
      pool_address TEXT NOT NULL,
      position_id TEXT REFERENCES positions(position_id) ON DELETE SET NULL,
      ladder_pair_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      contract_version TEXT NOT NULL,
      stats_source TEXT,
      fees_measured INTEGER NOT NULL DEFAULT 0,
      from_cache INTEGER NOT NULL DEFAULT 0,
      cache_age_ms INTEGER,
      judgments_json TEXT,
      failure TEXT,
      estimated_cost_usd REAL,
      halve_applied INTEGER NOT NULL DEFAULT 0,
      stress_score REAL,
      threshold REAL,
      provider_attempted INTEGER NOT NULL DEFAULT 1,
      observed_drain_risk INTEGER,
      observed_wash_manipulation INTEGER,
      observed_spike_exhaustion INTEGER,
      observed_labels_at INTEGER,
      observed_labels_source TEXT
    );
    INSERT INTO systemone_verdicts_new (
      id, timestamp, budget_reserved_at_ms, request_id, cycle_id, pool_address,
      position_id, ladder_pair_id, provider, model, contract_version, stats_source,
      fees_measured, from_cache, cache_age_ms, judgments_json, failure,
      estimated_cost_usd, halve_applied, stress_score, threshold, provider_attempted,
      observed_drain_risk, observed_wash_manipulation, observed_spike_exhaustion,
      observed_labels_at, observed_labels_source
    )
    SELECT
      v.id, v.timestamp, v.budget_reserved_at_ms, v.request_id, v.cycle_id, v.pool_address,
      CASE WHEN EXISTS (SELECT 1 FROM positions p WHERE p.position_id = v.position_id)
           THEN v.position_id ELSE NULL END,
      v.ladder_pair_id, v.provider, v.model, v.contract_version, v.stats_source,
      v.fees_measured, v.from_cache, v.cache_age_ms, v.judgments_json, v.failure,
      v.estimated_cost_usd, v.halve_applied, v.stress_score, v.threshold, v.provider_attempted,
      v.observed_drain_risk, v.observed_wash_manipulation, v.observed_spike_exhaustion,
      v.observed_labels_at, v.observed_labels_source
    FROM systemone_verdicts v;
    DROP TABLE systemone_verdicts;
    ALTER TABLE systemone_verdicts_new RENAME TO systemone_verdicts;
    CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_pool_time
      ON systemone_verdicts(pool_address, timestamp);
    CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_position
      ON systemone_verdicts(position_id);
    CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_timestamp
      ON systemone_verdicts(timestamp);
    CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_request
      ON systemone_verdicts(request_id);
    CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_effective_ts
      ON systemone_verdicts(COALESCE(budget_reserved_at_ms, timestamp));
  `);
  if (seqRow !== null) {
    db.query("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'systemone_verdicts'").run(
      seqRow.seq,
    );
  }
}

function settlementJobCopyPlan(existing: Set<string>): CopyPlan {
  const columns: string[] = [];
  const expressions: string[] = [];
  for (const column of SETTLEMENT_JOB_TARGET_COLUMNS) {
    if (column === "position_id") {
      columns.push(column);
      expressions.push(
        `CASE WHEN (j.position_id LIKE 'orphan:%' OR j.position_id LIKE 'rollback:%') OR NOT EXISTS (SELECT 1 FROM positions p WHERE p.position_id = j.position_id) THEN NULL ELSE j.position_id END`,
      );
    } else if (column === "attribution_key") {
      columns.push(column);
      expressions.push(
        `CASE WHEN j.position_id LIKE 'orphan:%' OR j.position_id LIKE 'rollback:%' THEN j.position_id ELSE NULL END`,
      );
    } else if (existing.has(column)) {
      columns.push(column);
      expressions.push(`j.${column}`);
    } else {
      columns.push(column);
      expressions.push(missingJobColumnExpression(column));
    }
  }
  return { columns, expressions };
}

function missingJobColumnExpression(column: string): string {
  if (REQUIRED_TEXT_JOB_COLUMNS.has(column)) return "''";
  if (REQUIRED_INT_JOB_COLUMNS.has(column)) return "0";
  return "NULL";
}

function rebuildSettlementJobsTable(db: Database): void {
  if (!hasTable(db, "positions") || !hasTable(db, "settlement_jobs")) return;
  if (!hasColumn(db, "settlement_jobs", "position_id")) return;
  if (sqliteColumns(db, "settlement_jobs").has("attribution_key")) return;

  // SAFETY: SELECT projects rowid plus every settlement-job column for the quarantine payload.
  const nullIds = db
    .query("SELECT rowid AS rowid, * FROM settlement_jobs WHERE id IS NULL OR id = ''")
    .all() as QuarantineSourceRow[];
  for (const row of nullIds) {
    quarantineOrphanReference(
      db,
      "settlement_jobs",
      `rowid:${row.rowid}`,
      "id",
      "",
      "null_primary_key",
      quarantineRowPayload(row),
    );
  }
  db.exec("DELETE FROM settlement_jobs WHERE id IS NULL OR id = ''");

  // SAFETY: SELECT projects rowid plus every settlement-job column for the quarantine payload.
  const orphanJobs = db
    .query(
      `SELECT j.rowid AS rowid, j.*
         FROM settlement_jobs j
        WHERE j.position_id IS NOT NULL
          AND j.position_id NOT LIKE 'orphan:%'
          AND j.position_id NOT LIKE 'rollback:%'
          AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.position_id = j.position_id)`,
    )
    .all() as Array<QuarantineSourceRow & { readonly id: string; readonly position_id: string }>;
  for (const row of orphanJobs) {
    quarantineOrphanReference(
      db,
      "settlement_jobs",
      row.id,
      "position_id",
      row.position_id,
      "position_row_missing",
      quarantineRowPayload(row),
    );
  }
  // additive-guard: allow — SQLite-prescribed table-rebuild recipe (copy, drop, rename)
  db.exec(`
    CREATE TABLE settlement_jobs_new (
      id TEXT PRIMARY KEY NOT NULL,
      wallet_address TEXT NOT NULL,
      agent_instance_id TEXT NOT NULL,
      position_id TEXT REFERENCES positions(position_id) ON DELETE SET NULL,
      attribution_key TEXT CHECK (
        attribution_key IS NULL
        OR (length(attribution_key) > 0
            AND (attribution_key LIKE 'orphan:%' OR attribution_key LIKE 'rollback:%'))
      ),
      pool_address TEXT NOT NULL,
      token_mint TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      destination_asset TEXT NOT NULL CHECK (destination_asset = 'SOL'),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'prepared', 'submitted', 'confirmed', 'retryable', 'terminal')
      ),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_retry_at INTEGER,
      tx_signature TEXT,
      expires_at INTEGER NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      confirmed_output_atomic TEXT,
      output_usd REAL,
      execution_cost_usd REAL,
      finalized_at INTEGER,
      realized_pnl_usd REAL,
      chunk_remainder_atomic TEXT,
      claim_owner TEXT,
      claim_expires_at INTEGER,
      last_valid_block_height INTEGER,
      CHECK (position_id IS NULL OR attribution_key IS NULL)
    );
  `);
  const plan = settlementJobCopyPlan(sqliteColumns(db, "settlement_jobs"));
  // additive-guard: allow — SQLite-prescribed table-rebuild recipe (copy, drop, rename)
  db.exec(`
    INSERT INTO settlement_jobs_new (${plan.columns.join(", ")})
    SELECT ${plan.expressions.join(", ")}
    FROM settlement_jobs j;
    DROP TABLE settlement_jobs;
    ALTER TABLE settlement_jobs_new RENAME TO settlement_jobs;
    CREATE INDEX IF NOT EXISTS idx_settlement_jobs_pending
      ON settlement_jobs(wallet_address, agent_instance_id, status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_settlement_jobs_ledger_list
      ON settlement_jobs(wallet_address, agent_instance_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_settlement_jobs_position
      ON settlement_jobs(position_id);
    CREATE INDEX IF NOT EXISTS idx_settlement_jobs_attribution
      ON settlement_jobs(attribution_key, created_at)
      WHERE attribution_key IS NOT NULL;
  `);
}

export const schemaIntegrityRebuildMigration = {
  version: 72,
  name: "schema_integrity_rebuild",
  up: (db: Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_orphan_references (
        table_name TEXT NOT NULL,
        row_id TEXT NOT NULL,
        column_name TEXT NOT NULL,
        ref_value TEXT NOT NULL,
        reason TEXT NOT NULL,
        row_payload TEXT,
        quarantined_at INTEGER NOT NULL,
        PRIMARY KEY (table_name, row_id, column_name, ref_value)
      );
    `);
    if (!hasColumn(db, "schema_orphan_references", "row_payload")) {
      db.exec("ALTER TABLE schema_orphan_references ADD COLUMN row_payload TEXT");
    }
    rebuildPositionsTable(db);
    ensurePositionsClosedFactView(db);
    rebuildBudgetReservationsTable(db);
    rebuildSystemOneVerdictsTable(db);
    rebuildSettlementJobsTable(db);
    // SAFETY: PRAGMA foreign_key_check returns one row per offending (table, rowid, parent).
    const violations = db.query("PRAGMA foreign_key_check").all() as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `schema_integrity_rebuild left ${violations.length} foreign key violation(s)`,
      );
    }
  },
} as const;

export const ledgerReadIndexesMigration = {
  version: 71,
  name: "ledger_read_indexes",
  up: (db: Database) => {
    if (
      hasTable(db, "systemone_verdicts") &&
      hasColumn(db, "systemone_verdicts", "request_id") &&
      hasColumn(db, "systemone_verdicts", "budget_reserved_at_ms")
    ) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_request
          ON systemone_verdicts(request_id);
        CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_effective_ts
          ON systemone_verdicts(COALESCE(budget_reserved_at_ms, timestamp));
      `);
    }
    if (hasTable(db, "fee_claims") && hasColumn(db, "fee_claims", "reported_to_api")) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_fee_claims_unreported
          ON fee_claims(created_at)
          WHERE reported_to_api = 0;
      `);
    }
    if (
      hasTable(db, "settlement_jobs") &&
      hasColumn(db, "settlement_jobs", "wallet_address") &&
      hasColumn(db, "settlement_jobs", "agent_instance_id") &&
      hasColumn(db, "settlement_jobs", "created_at")
    ) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_settlement_jobs_ledger_list
          ON settlement_jobs(wallet_address, agent_instance_id, created_at, id);
      `);
    }
  },
} as const;
