/** Schema migrations v41..v55 (extracted from engine/db.ts; additive-only). */
import type { Migration } from "../run-migrations.js";
import { hasColumn, hasTable, ensurePositionEventsExitTimeIndex } from "../context.js";

export const migrationsV041V055: ReadonlyArray<Migration> = [
  {
    // Read-only Raydium observability snapshots kept strictly separate from
    // Meteora `pool_snapshots`: nothing in the Meteora DLMM decision, replay,
    // or execution paths reads this table, so a Raydium pool can never enter
    // the trading loop through snapshot history. Additive table only.
    version: 41,
    name: "raydium_pool_snapshots",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS raydium_pool_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          protocol TEXT NOT NULL,
          venue TEXT NOT NULL,
          program_id TEXT NOT NULL,
          pool_type TEXT NOT NULL,
          pair_name TEXT NOT NULL,
          token_a_mint TEXT NOT NULL,
          token_a_symbol TEXT NOT NULL,
          token_a_decimals INTEGER NOT NULL,
          token_b_mint TEXT NOT NULL,
          token_b_symbol TEXT NOT NULL,
          token_b_decimals INTEGER NOT NULL,
          tvl_usd REAL NOT NULL,
          volume_24h_usd REAL NOT NULL,
          fees_24h_usd REAL NOT NULL,
          fee_apr_pct REAL,
          apr_pct REAL,
          reward_apr_pct REAL,
          fee_rate REAL,
          trade_fee_rate REAL,
          protocol_fee_rate REAL,
          fund_fee_rate REAL,
          tick_spacing INTEGER,
          has_dynamic_fee INTEGER,
          fee_on TEXT,
          market_id TEXT,
          config_id TEXT,
          price_native REAL,
          token_a_price_usd REAL,
          token_b_price_usd REAL,
          pool_created_at_ms INTEGER,
          pool_age_hours REAL,
          pool_age_source TEXT,
          stats_source TEXT NOT NULL,
          UNIQUE(pool_address, timestamp)
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_raydium_snapshots_pool_time
          ON raydium_pool_snapshots(pool_address, timestamp);
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_raydium_snapshots_timestamp
          ON raydium_pool_snapshots(timestamp);
      `);
    },
  },
  {
    // Multi-venue persistence seam: explicit venue identity
    // on positions and pool snapshots plus venue-neutral position descriptor
    // columns. Additive; legacy positions and snapshots read venue
    // 'meteora-dlmm' via the SQL default, and every descriptor column stays
    // NULL (existing DLMM bin columns remain authoritative for DLMM rows).
    version: 42,
    name: "venue_neutral_position_pool_schema",
    up(db) {
      if (hasTable(db, "positions")) {
        if (!hasColumn(db, "positions", "venue")) {
          db.exec("ALTER TABLE positions ADD COLUMN venue TEXT NOT NULL DEFAULT 'meteora-dlmm'");
        }
        const positionColumns: ReadonlyArray<readonly [string, string]> = [
          ["position_kind", "TEXT"],
          ["nft_mint", "TEXT"],
          ["nft_token_account", "TEXT"],
          ["lp_mint", "TEXT"],
          ["lower_tick", "INTEGER"],
          ["upper_tick", "INTEGER"],
          ["tick_spacing", "INTEGER"],
          ["liquidity_atomic", "TEXT"],
          ["locked_liquidity_atomic", "TEXT"],
          ["exit_blocked_reason", "TEXT"],
        ];
        for (const [name, type] of positionColumns) {
          if (!hasColumn(db, "positions", name)) {
            db.exec(`ALTER TABLE positions ADD COLUMN ${name} ${type}`);
          }
        }
      }
      if (hasTable(db, "pool_snapshots") && !hasColumn(db, "pool_snapshots", "venue")) {
        db.exec("ALTER TABLE pool_snapshots ADD COLUMN venue TEXT NOT NULL DEFAULT 'meteora-dlmm'");
      }
    },
  },
  {
    // Paper-only Raydium CLMM simulated positions, isolated from the
    // Meteora `positions` table and its paper cash/risk machinery. Nothing in
    // live execution reads or writes this table; it exists solely for the
    // opt-in paper observability/prototype lane.
    version: 43,
    name: "raydium_paper_positions",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS raydium_paper_positions (
          position_id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          venue TEXT NOT NULL,
          pair_name TEXT NOT NULL,
          token_a_mint TEXT NOT NULL,
          token_a_symbol TEXT NOT NULL,
          token_a_decimals INTEGER NOT NULL,
          token_b_mint TEXT NOT NULL,
          token_b_symbol TEXT NOT NULL,
          token_b_decimals INTEGER NOT NULL,
          entry_price_native REAL NOT NULL,
          entry_quote_price_usd REAL,
          lower_price REAL NOT NULL,
          upper_price REAL NOT NULL,
          deposited_usd REAL NOT NULL,
          current_value_usd REAL NOT NULL,
          cumulative_fees_usd REAL NOT NULL,
          entry_fee_apr_pct REAL,
          entry_tvl_usd REAL NOT NULL,
          entry_fee_rate REAL,
          entry_pool_age_hours REAL,
          opened_at INTEGER NOT NULL,
          last_accrued_at INTEGER NOT NULL,
          closed_at INTEGER,
          close_reason TEXT,
          realized_pnl_usd REAL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_raydium_paper_positions_open
          ON raydium_paper_positions(closed_at, opened_at);
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_raydium_paper_positions_pool_open
          ON raydium_paper_positions(pool_address)
          WHERE closed_at IS NULL;
      `);
    },
  },
  {
    // Paper-only Orca Whirlpool simulated positions, isolated from the
    // Meteora `positions` table and the Raydium paper book. Nothing in live
    // execution reads or writes this table; it exists solely for the opt-in
    // paper observability/prototype lane (ORCA_PAPER_ENABLED + PAPER_TRADING).
    version: 44,
    name: "orca_paper_positions",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orca_paper_positions (
          position_id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          venue TEXT NOT NULL,
          pair_name TEXT NOT NULL,
          token_x_mint TEXT NOT NULL,
          token_x_symbol TEXT,
          token_x_decimals INTEGER,
          token_y_mint TEXT NOT NULL,
          token_y_symbol TEXT,
          token_y_decimals INTEGER,
          entry_price_native REAL NOT NULL,
          entry_quote_price_usd REAL,
          entry_tick INTEGER,
          lower_tick INTEGER,
          upper_tick INTEGER,
          tick_spacing INTEGER,
          lower_price REAL NOT NULL,
          upper_price REAL NOT NULL,
          deposited_usd REAL NOT NULL,
          current_value_usd REAL NOT NULL,
          cumulative_fees_usd REAL NOT NULL,
          entry_fee_apr_pct REAL,
          entry_tvl_usd REAL NOT NULL,
          entry_fee_rate_ppm INTEGER,
          entry_pool_age_hours REAL,
          opened_at INTEGER NOT NULL,
          last_accrued_at INTEGER NOT NULL,
          closed_at INTEGER,
          close_reason TEXT,
          realized_pnl_usd REAL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_orca_paper_positions_open
          ON orca_paper_positions(closed_at, opened_at);
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_orca_paper_positions_pool_open
          ON orca_paper_positions(pool_address)
          WHERE closed_at IS NULL;
      `);
    },
  },
  {
    // Leg mints + direct-leg atomics for accounting truth: orphan settlement
    // attribution needs the pool's authoritative token mints on the closed
    // row, and a direct-leg price outage at exit must not permanently null
    // settlement actualization — the raw atomics are repriced at finalize.
    // Additive; legacy rows stay NULL and keep the legacy fallbacks.
    version: 45,
    name: "position_leg_mints_and_direct_leg_atomics",
    up(db) {
      if (!hasTable(db, "positions")) return;
      if (!hasColumn(db, "positions", "token_x_mint")) {
        db.exec("ALTER TABLE positions ADD COLUMN token_x_mint TEXT");
      }
      if (!hasColumn(db, "positions", "token_y_mint")) {
        db.exec("ALTER TABLE positions ADD COLUMN token_y_mint TEXT");
      }
      if (!hasColumn(db, "positions", "settlement_direct_leg_atomics_json")) {
        db.exec("ALTER TABLE positions ADD COLUMN settlement_direct_leg_atomics_json TEXT");
      }
      if (
        hasTable(db, "settlement_jobs") &&
        !hasColumn(db, "settlement_jobs", "chunk_remainder_atomic")
      ) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN chunk_remainder_atomic TEXT");
      }
    },
  },
  {
    // Retention pruning for signal_snapshots is timestamp-based and chunked;
    // the existing indexes lead with pool_address (or outcome_recorded_at),
    // so a global age delete would full-scan the largest table on every tick.
    version: 46,
    name: "signal_snapshots_timestamp_index",
    up(db) {
      if (hasTable(db, "signal_snapshots")) {
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_signal_snapshots_timestamp ON signal_snapshots(timestamp)",
        );
      }
    },
  },
  {
    // System One verdict persistence + outcome linkage: every fresh verdict
    // and every verdict consumed by an ENTER/halve lands here (from_cache
    // distinguishes cached consumption), linked to positions.position_id when
    // an ENTER executes so `prism systemone report` can compute Brier scores
    // and expectancy lift against closed realized PnL.
    version: 47,
    name: "systemone_verdicts",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS systemone_verdicts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp INTEGER NOT NULL,
          budget_reserved_at_ms INTEGER,
          request_id TEXT,
          cycle_id TEXT,
          pool_address TEXT NOT NULL,
          position_id TEXT,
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
          provider_attempted INTEGER NOT NULL DEFAULT 1
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_pool_time
          ON systemone_verdicts(pool_address, timestamp);
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_position
          ON systemone_verdicts(position_id);
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_systemone_verdicts_timestamp
          ON systemone_verdicts(timestamp);
      `);
    },
  },
  {
    // Durable pre-dispatch budget reservations: the full paid-call cost is
    // recorded BEFORE transport, so a crash or a failed per-pool verdict
    // insert cannot restore spent budget after restart. One row per request.
    // Separate from v47 so branch databases already at v47 get the table.
    version: 48,
    name: "systemone_budget_reservations",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS systemone_budget_reservations (
          request_id TEXT PRIMARY KEY,
          reserved_at_ms INTEGER NOT NULL,
          estimated_cost_usd REAL,
          logged_at INTEGER NOT NULL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_systemone_budget_reservations_reserved
          ON systemone_budget_reservations(reserved_at_ms);
      `);
    },
  },
  {
    // Paper-only Meteora DLMM Pro simulated positions, isolated from the
    // Meteora `positions` table, the Raydium/Orca paper books, and live
    // execution. Nothing in live execution reads or writes this table; it
    // exists solely for the opt-in paper observability/prototype lane
    // (DLMM_PRO_PAPER_ENABLED + PAPER_TRADING).
    version: 49,
    name: "dlmm_pro_paper_positions",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dlmm_pro_paper_positions (
          position_id TEXT PRIMARY KEY,
          pool_address TEXT NOT NULL,
          venue TEXT NOT NULL,
          pair_name TEXT NOT NULL,
          token_x_mint TEXT NOT NULL,
          token_x_symbol TEXT,
          token_x_decimals INTEGER,
          token_y_mint TEXT NOT NULL,
          token_y_symbol TEXT,
          token_y_decimals INTEGER,
          entry_price_native REAL NOT NULL,
          entry_quote_price_usd REAL,
          entry_tick INTEGER,
          lower_tick INTEGER,
          upper_tick INTEGER,
          tick_spacing INTEGER,
          lower_price REAL NOT NULL,
          upper_price REAL NOT NULL,
          deposited_usd REAL NOT NULL,
          current_value_usd REAL NOT NULL,
          cumulative_fees_usd REAL NOT NULL,
          entry_fee_apr_pct REAL,
          entry_tvl_usd REAL NOT NULL,
          entry_fee_rate_ppm INTEGER,
          entry_pool_age_hours REAL,
          opened_at INTEGER NOT NULL,
          last_accrued_at INTEGER NOT NULL,
          closed_at INTEGER,
          close_reason TEXT,
          realized_pnl_usd REAL
        );
      `);
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_dlmm_pro_paper_positions_open
          ON dlmm_pro_paper_positions(closed_at, opened_at);
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_dlmm_pro_paper_positions_pool_open
          ON dlmm_pro_paper_positions(pool_address)
          WHERE closed_at IS NULL;
      `);
    },
  },
  {
    // Atomic settlement-job claim lease (#615): two workers loading the same
    // due row must not both quote/submit. claim_owner/claim_expires_at are
    // written ONLY by the conditional claim UPDATE and the fenced release;
    // the generic saveSettlementJob upsert deliberately never touches them.
    // Additive; legacy rows stay NULL (unclaimed, immediately claimable).
    version: 50,
    name: "settlement_job_claim_lease",
    up(db) {
      if (!hasTable(db, "settlement_jobs")) return;
      if (!hasColumn(db, "settlement_jobs", "claim_owner")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN claim_owner TEXT");
      }
      if (!hasColumn(db, "settlement_jobs", "claim_expires_at")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN claim_expires_at INTEGER");
      }
    },
  },
  {
    // Observed-event labels for System One calibration (P0-1): Brier scores
    // need the event that actually happened after each verdict (TVL drain /
    // wash burst / fee-spike exhaustion), derived at position close from the
    // pool_snapshots window — never from PnL. NULL per label = unknown
    // (fail-open: <2 snapshots, unmeasured source, or inside the ambiguous
    // band); observed_labels_at NULL = this verdict was never stamped
    // (closed before the pipeline existed), which the report distinguishes
    // from "stamped but all-unknown". First stamp wins.
    version: 51,
    name: "systemone_observed_labels",
    up(db) {
      if (!hasTable(db, "systemone_verdicts")) return;
      const columns: ReadonlyArray<readonly [string, string]> = [
        ["observed_drain_risk", "INTEGER"],
        ["observed_wash_manipulation", "INTEGER"],
        ["observed_spike_exhaustion", "INTEGER"],
        ["observed_labels_at", "INTEGER"],
        ["observed_labels_source", "TEXT"],
      ];
      for (const [name, type] of columns) {
        if (!hasColumn(db, "systemone_verdicts", name)) {
          db.exec(`ALTER TABLE systemone_verdicts ADD COLUMN ${name} ${type}`);
        }
      }
    },
  },
  {
    // Per-flow event-time SOL valuation (#595): fee/reward claims and exit
    // withdrawals are valued in SOL at the validated SOL price observed when
    // each flow landed. Additive and nullable — legacy rows stay NULL
    // (unknown), never backfilled from a guessed or config price; new rows
    // initialize the cumulative SOL columns at 0 only when the position is
    // opened by a polled constructor (runtime entries), and leave them NULL
    // on discovered external/backfilled rows whose history is unknown.
    // Fresh installs run every migration in order, so the guarded ALTERs
    // below are also how a new database gains the columns (v32/v33 pattern).
    version: 52,
    name: "per_flow_sol_valuation",
    up(db) {
      if (hasTable(db, "positions")) {
        const positionColumns: ReadonlyArray<readonly [string, string]> = [
          ["cumulative_fees_claimed_sol", "REAL"],
          ["cumulative_rewards_claimed_sol", "REAL"],
        ];
        for (const [name, type] of positionColumns) {
          if (!hasColumn(db, "positions", name)) {
            db.exec(`ALTER TABLE positions ADD COLUMN ${name} ${type}`);
          }
        }
      }
      if (hasTable(db, "position_events")) {
        const eventColumns: ReadonlyArray<readonly [string, string]> = [
          ["value_sol", "REAL"],
          ["fees_sol", "REAL"],
          ["sol_price_usd", "REAL"],
        ];
        for (const [name, type] of eventColumns) {
          if (!hasColumn(db, "position_events", name)) {
            db.exec(`ALTER TABLE position_events ADD COLUMN ${name} ${type}`);
          }
        }
      }
      if (hasTable(db, "fee_claims")) {
        const claimColumns: ReadonlyArray<readonly [string, string]> = [
          ["net_fees_usd", "REAL"],
          ["sol_price_usd", "REAL"],
          ["net_fees_sol", "REAL"],
        ];
        for (const [name, type] of claimColumns) {
          if (!hasColumn(db, "fee_claims", name)) {
            db.exec(`ALTER TABLE fee_claims ADD COLUMN ${name} ${type}`);
          }
        }
      }
    },
  },
  {
    version: 53,
    name: "pool_snapshots_stats_provider",
    up(db) {
      // Persist WHICH secondary provider produced a snapshot's measured
      // stats. `stats_source` is a trust class, and its "geckoterminal"
      // member is emitted by both DexScreener (`liquidity.usd`) and
      // GeckoTerminal (`reserve_in_usd`) — two providers that measure TVL
      // differently — so a fail-through between them inside the compare
      // window used to bank the methodology gap as a real TVL move into the
      // capital-protection EXIT. Additive and nullable: legacy rows stay NULL
      // (producer not recorded) and an unknown producer on both sides of a
      // comparison keeps the pre-v53 tag-only behaviour rather than guessing.
      if (hasTable(db, "pool_snapshots") && !hasColumn(db, "pool_snapshots", "stats_provider")) {
        db.exec("ALTER TABLE pool_snapshots ADD COLUMN stats_provider TEXT");
      }
    },
  },
  {
    version: 54,
    name: "derived_money_sample_indexes",
    up(db) {
      // AX-DERIVE reads two bounded samples per cycle (measured entry overhead
      // and per-transaction prep fees). Both ordered reads had no usable index,
      // so SQLite scanned plus sorted the whole table: `position_events` is an
      // append-only log that grows with every event, and the read ran twice per
      // cycle. Partial indexes keep the write cost on the insert-heavy log to the
      // subset each query actually wants (ENTER is one of five event kinds).
      // Non-destructive and idempotent: no table rewrite, no backfill.
      //
      // Guarded per COLUMN, like every migration that touches a partial table: an
      // upgrade path can carry a table that predates the column the index reads
      // (a hand-rolled legacy fixture, or a DB whose table was created by an
      // older shape), and an unguarded CREATE INDEX aborts the whole migration
      // chain with "no such column". The index is an optimisation, so its absence
      // is never a reason to fail the upgrade.
      if (
        hasColumn(db, "position_events", "created_at") &&
        hasColumn(db, "position_events", "event") &&
        hasColumn(db, "position_events", "metadata")
      ) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_position_events_enter_time
                   ON position_events(created_at DESC)
                   WHERE event = 'ENTER' AND metadata IS NOT NULL`);
      }
      if (
        hasColumn(db, "positions", "timestamp") &&
        hasColumn(db, "positions", "entry_overhead_usd")
      ) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_entry_overhead_ts
                   ON positions(timestamp DESC)
                   WHERE entry_overhead_usd > 0`);
      }
    },
  },
  {
    version: 55,
    name: "position_events_exit_time_index",
    up: ensurePositionEventsExitTimeIndex,
  },
];
