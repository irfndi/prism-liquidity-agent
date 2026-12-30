/** Schema migrations v1..v20 (extracted from engine/db.ts; additive-only). */
import type { Migration } from "../run-migrations.js";
import { hasColumn, hasTable } from "../context.js";
import { createLogger } from "../../logger.js";
import { VEC_MEMORY_TABLE_SQL } from "../vec-memory-table.js";

const logger = createLogger("db");

export const migrationsV001V020: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "initial_schema",
    up(db) {
      // Positions table
      db.exec(`
        CREATE TABLE IF NOT EXISTS positions (
          pool_address TEXT PRIMARY KEY,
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
          last_rebalance_at INTEGER DEFAULT 0
        );
      `);

      // Audit table
      db.exec(`
        CREATE TABLE IF NOT EXISTS audit (
          id TEXT PRIMARY KEY,
          timestamp INTEGER,
          cycle_id TEXT,
          pool_address TEXT,
          action TEXT,
          confidence REAL,
          reasoning TEXT,
          metrics_json TEXT,
          risk_result_json TEXT,
          executed INTEGER,
          paper_trading INTEGER,
          tx_signature TEXT,
          error TEXT,
          rule_ids_json TEXT,
          policy_version TEXT,
          position_id TEXT
        );
      `);

      // Blacklist cache table
      db.exec(`
        CREATE TABLE IF NOT EXISTS blacklists (
          type TEXT,
          value TEXT,
          PRIMARY KEY (type, value)
        );
      `);

      // Memory vector table with sqlite-vec — guarded so the other
      // tables above are still created if the vec0 extension fails.
      try {
        db.exec(VEC_MEMORY_TABLE_SQL);
      } catch (e) {
        logger.warn("sqlite-vec vec_memory table could not be created during migration", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    },
  },
  {
    version: 2,
    name: "add_trailing_stop_columns",
    up(db) {
      if (!hasColumn(db, "positions", "trailing_stop_threshold")) {
        db.exec("ALTER TABLE positions ADD COLUMN trailing_stop_threshold REAL");
      }
      if (!hasColumn(db, "positions", "highest_value_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN highest_value_usd REAL");
      }
    },
  },
  {
    version: 3,
    name: "add_last_rebalance_at",
    up(db) {
      if (!hasColumn(db, "positions", "last_rebalance_at")) {
        db.exec("ALTER TABLE positions ADD COLUMN last_rebalance_at INTEGER DEFAULT 0");
      }
    },
  },
  {
    version: 4,
    name: "add_pool_snapshots",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pool_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          active_bin_id INTEGER NOT NULL,
          tvl_usd REAL NOT NULL,
          volume_24h_usd REAL NOT NULL,
          fees_24h_usd REAL NOT NULL,
          apr REAL NOT NULL,
          current_price REAL NOT NULL,
          bin_step INTEGER NOT NULL,
          token_x_symbol TEXT,
          token_y_symbol TEXT,
          bin_array_json TEXT NOT NULL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_snapshots_pool_time
          ON pool_snapshots(pool_address, timestamp);
      `);
    },
  },
  {
    version: 5,
    name: "add_agent_feedback",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_feedback (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          category TEXT NOT NULL,
          severity TEXT NOT NULL,
          summary TEXT NOT NULL,
          details TEXT,
          related_files TEXT,
          context_json TEXT,
          github_issue_number INTEGER,
          github_issue_url TEXT,
          reported_at INTEGER NOT NULL,
          hash TEXT NOT NULL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_feedback_hash
          ON agent_feedback(hash);
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_feedback_agent_time
          ON agent_feedback(agent_id, reported_at);
      `);
    },
  },
  {
    version: 6,
    name: "add_paper_exited_at",
    up(db) {
      if (!hasColumn(db, "positions", "paper_exited_at")) {
        db.exec("ALTER TABLE positions ADD COLUMN paper_exited_at INTEGER");
      }
    },
  },
  {
    version: 7,
    name: "pool_snapshots_unique_pool_time",
    up(db) {
      // Dedupe any rows that already exist before adding the unique index
      // (idempotent re-imports of historical OHLCV via ops/fetch-history.ts).
      db.exec(`
        DELETE FROM pool_snapshots
        WHERE id NOT IN (
          SELECT MIN(id) FROM pool_snapshots
          GROUP BY pool_address, timestamp
        );
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_snapshots_pool_time
          ON pool_snapshots(pool_address, timestamp);
      `);
    },
  },
  {
    version: 8,
    name: "referral_tables",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS referral_codes (
          code TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          expires_at INTEGER
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS referral_uses (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL,
          used_by TEXT NOT NULL UNIQUE,
          used_at INTEGER NOT NULL DEFAULT (unixepoch())
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_credits (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          amount REAL NOT NULL,
          reason TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          expires_at INTEGER
        )
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_referral_codes_user ON referral_codes(user_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_referral_uses_code ON referral_uses(code)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_user_credits_user ON user_credits(user_id)`);
    },
  },
  {
    version: 9,
    name: "metadata",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 10,
    name: "fee_claims",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS fee_claims (
          id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          position_pubkey TEXT NOT NULL,
          fee_x REAL NOT NULL DEFAULT 0,
          fee_y REAL NOT NULL DEFAULT 0,
          platform_fee_x REAL NOT NULL DEFAULT 0,
          platform_fee_y REAL NOT NULL DEFAULT 0,
          net_fee_x REAL NOT NULL DEFAULT 0,
          net_fee_y REAL NOT NULL DEFAULT 0,
          tx_signature TEXT,
          fee_transfer_tx_signature TEXT,
          reported_to_api INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_fee_claims_pool ON fee_claims(pool_address)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_fee_claims_created ON fee_claims(created_at)`);
    },
  },
  {
    version: 11,
    name: "fee_claims_operator_fees",
    up(db) {
      db.exec(`ALTER TABLE fee_claims ADD COLUMN operator_fee_x REAL NOT NULL DEFAULT 0`);
      db.exec(`ALTER TABLE fee_claims ADD COLUMN operator_fee_y REAL NOT NULL DEFAULT 0`);
    },
  },
  {
    version: 12,
    name: "signal_snapshots",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS signal_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          fee_il_ratio REAL NOT NULL,
          volume_authenticity REAL NOT NULL,
          bin_utilization REAL NOT NULL,
          tvl_usd REAL NOT NULL,
          tvl_velocity REAL NOT NULL,
          volatility_stddev REAL NOT NULL,
          bin_step INTEGER NOT NULL,
          action TEXT NOT NULL,
          confidence REAL NOT NULL,
          outcome_pnl_usd REAL,
          outcome_recorded_at INTEGER,
          position_mode TEXT
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_signal_snapshots_pool_time
          ON signal_snapshots(pool_address, timestamp);
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_signal_snapshots_outcome
          ON signal_snapshots(outcome_recorded_at);
      `);
    },
  },
  {
    version: 13,
    name: "pool_cooldowns",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pool_cooldowns (
          pool_address TEXT PRIMARY KEY,
          cooldown_until INTEGER NOT NULL,
          reason TEXT NOT NULL,
          consecutive_oor_exits INTEGER NOT NULL DEFAULT 0
        );
      `);
    },
  },
  {
    version: 14,
    name: "add_entry_signal_timestamp",
    up(db) {
      if (!hasColumn(db, "positions", "entry_signal_timestamp")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_signal_timestamp INTEGER");
      }
    },
  },
  {
    version: 15,
    name: "add_entry_signal_snapshot_id",
    up(db) {
      if (!hasColumn(db, "positions", "entry_signal_snapshot_id")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_signal_snapshot_id INTEGER");
      }
    },
  },
  {
    version: 16,
    name: "pnl_accounting",
    up(db) {
      // Per-position PnL accounting. Entry columns stay NULL for positions
      // opened before this migration — analytics degrade gracefully on them.
      if (!hasColumn(db, "positions", "entry_price_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_price_usd REAL");
      }
      if (!hasColumn(db, "positions", "entry_amount_x_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_amount_x_usd REAL");
      }
      if (!hasColumn(db, "positions", "entry_amount_y_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_amount_y_usd REAL");
      }
      if (!hasColumn(db, "positions", "cumulative_fees_claimed_usd")) {
        db.exec(
          "ALTER TABLE positions ADD COLUMN cumulative_fees_claimed_usd REAL NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(db, "positions", "closed_at")) {
        db.exec("ALTER TABLE positions ADD COLUMN closed_at INTEGER");
      }
      if (!hasColumn(db, "positions", "realized_pnl_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN realized_pnl_usd REAL");
      }

      // Append-only lifecycle event log (ENTER/EXIT/REBALANCE/CLAIM/COMPOUND).
      db.exec(`
        CREATE TABLE IF NOT EXISTS position_events (
          id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          position_pubkey TEXT,
          event TEXT NOT NULL,
          value_usd REAL,
          fees_usd REAL,
          price REAL,
          metadata TEXT,
          created_at INTEGER NOT NULL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_position_events_pool_time
          ON position_events(pool_address, created_at);
      `);
    },
  },
  {
    version: 17,
    name: "farm_rewards_accounting",
    up(db) {
      // LM farm reward claims tracked separately from swap fees so fee APR
      // stays fee-pure; pre-existing rows default to 0.
      if (!hasColumn(db, "positions", "cumulative_rewards_claimed_usd")) {
        db.exec(
          "ALTER TABLE positions ADD COLUMN cumulative_rewards_claimed_usd REAL NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    version: 18,
    name: "multi_position_per_pool",
    up(db) {
      // Re-key positions by position identity so a pool can hold multiple
      // positions (tight+wide range pairs). Live positions key on their
      // on-chain pubkey; legacy paper rows (no pubkey) get a stable synthetic
      // id — unique because pool_address was the old primary key.
      if (!hasColumn(db, "positions", "position_id")) {
        db.exec(`
          CREATE TABLE positions_new (
            position_id TEXT PRIMARY KEY,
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
            realized_pnl_usd REAL
          );
        `);
        db.exec(`
          INSERT INTO positions_new (
            position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
            token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
            timestamp, out_of_range_since, oor_cycle_count, last_fee_claim_at,
            trailing_stop_threshold, highest_value_usd, last_rebalance_at, paper_exited_at,
            entry_signal_timestamp, entry_signal_snapshot_id,
            entry_price_usd, entry_amount_x_usd, entry_amount_y_usd,
            cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
            realized_pnl_usd
          )
          SELECT
            COALESCE(position_pubkey, 'paper-' || pool_address), pool_address, position_pubkey,
            deposited_usd, current_value_usd, token_x_symbol, token_y_symbol,
            active_bin_id, lower_bin_id, upper_bin_id, timestamp, out_of_range_since,
            oor_cycle_count, last_fee_claim_at, trailing_stop_threshold, highest_value_usd,
            last_rebalance_at, paper_exited_at, entry_signal_timestamp, entry_signal_snapshot_id,
            entry_price_usd, entry_amount_x_usd, entry_amount_y_usd,
            cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
            realized_pnl_usd
          FROM positions;
        `);
        db.exec("DROP TABLE positions");
        db.exec("ALTER TABLE positions_new RENAME TO positions");
        db.exec("CREATE INDEX IF NOT EXISTS idx_positions_pool ON positions(pool_address)");
      }

      // Lifecycle events get the same identity column so paper positions
      // (NULL pubkey) stay attributable per position. Legacy rows backfill
      // from position_pubkey; pre-v18 paper events keep NULL (unknown).
      if (!hasColumn(db, "position_events", "position_id")) {
        db.exec("ALTER TABLE position_events ADD COLUMN position_id TEXT");
        db.exec(
          "UPDATE position_events SET position_id = position_pubkey WHERE position_pubkey IS NOT NULL",
        );
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_position_events_position ON position_events(position_id)",
        );
      }
    },
  },
  {
    version: 19,
    name: "pool_snapshots_stats_source",
    up(db) {
      // Persist the tvl/volume/fees provenance so a replayed snapshot keeps the
      // live stats-source trust model. Additive + non-destructive: a guarded ADD
      // COLUMN (never a table rebuild). Legacy rows predate the capture of the
      // source, so they backfill to the conservative default "heuristic" — an
      // unknown provenance is treated as fabricated and NEVER as datapi, keeping
      // the measured-fee-rate authenticity gate fail-closed on replay.
      // Guarded on table existence too: partial legacy fixtures mark v4 (which
      // creates pool_snapshots) applied in _migrations without physically
      // creating the table; a real migrated DB always has it by this version.
      if (hasTable(db, "pool_snapshots") && !hasColumn(db, "pool_snapshots", "stats_source")) {
        db.exec(
          "ALTER TABLE pool_snapshots ADD COLUMN stats_source TEXT NOT NULL DEFAULT 'heuristic'",
        );
      }
    },
  },
  {
    version: 20,
    name: "autonomous_token_foundation",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS token_candidates (
          id TEXT PRIMARY KEY,
          wallet_address TEXT NOT NULL,
          agent_instance_id TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          token_mint TEXT NOT NULL,
          state TEXT NOT NULL CHECK (
            state IN ('discovered', 'observing', 'eligible', 'entered', 'cooling_down', 'rejected')
          ),
          healthy_scan_count INTEGER NOT NULL DEFAULT 0 CHECK (healthy_scan_count >= 0),
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          eligible_at INTEGER,
          entered_at INTEGER,
          cooldown_until INTEGER,
          rejection_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (wallet_address, agent_instance_id, pool_address, token_mint)
        );

        CREATE INDEX IF NOT EXISTS idx_token_candidates_scan
          ON token_candidates(wallet_address, agent_instance_id, state, updated_at);

        CREATE TABLE IF NOT EXISTS execution_operations (
          id TEXT PRIMARY KEY,
          wallet_address TEXT NOT NULL,
          agent_instance_id TEXT NOT NULL,
          candidate_id TEXT,
          position_id TEXT,
          pool_address TEXT NOT NULL,
          token_mint TEXT NOT NULL,
          operation_type TEXT NOT NULL CHECK (
            operation_type IN ('entry', 'exit', 'rollback', 'settlement')
          ),
          status TEXT NOT NULL CHECK (
            status IN ('planned', 'prepared', 'submitted', 'confirmed', 'retryable', 'failed')
          ),
          amount_atomic TEXT,
          tx_signature TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_execution_operations_pending
          ON execution_operations(wallet_address, agent_instance_id, status, updated_at);

        CREATE TABLE IF NOT EXISTS settlement_jobs (
          id TEXT PRIMARY KEY,
          wallet_address TEXT NOT NULL,
          agent_instance_id TEXT NOT NULL,
          position_id TEXT NOT NULL,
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
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_settlement_jobs_pending
          ON settlement_jobs(wallet_address, agent_instance_id, status, next_retry_at);

        CREATE TABLE IF NOT EXISTS wallet_safety_pauses (
          wallet_address TEXT NOT NULL,
          agent_instance_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          triggered_at INTEGER NOT NULL,
          resolved_at INTEGER,
          PRIMARY KEY (wallet_address, agent_instance_id)
        );
      `);
    },
  },
];
