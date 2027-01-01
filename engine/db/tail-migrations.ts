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
