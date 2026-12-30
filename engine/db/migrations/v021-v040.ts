/** Schema migrations v21..v40 (extracted from engine/db.ts; additive-only). */
import type { Migration } from "../run-migrations.js";
import { hasColumn, hasTable } from "../context.js";

export const migrationsV021V040: ReadonlyArray<Migration> = [
  {
    version: 21,
    name: "settlement_finalization_fields",
    up(db) {
      if (!hasColumn(db, "settlement_jobs", "confirmed_output_atomic")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN confirmed_output_atomic TEXT");
      }
      if (!hasColumn(db, "settlement_jobs", "output_usd")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN output_usd REAL");
      }
      if (!hasColumn(db, "settlement_jobs", "execution_cost_usd")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN execution_cost_usd REAL");
      }
      if (!hasColumn(db, "settlement_jobs", "finalized_at")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN finalized_at INTEGER");
      }
      if (!hasColumn(db, "settlement_jobs", "realized_pnl_usd")) {
        db.exec("ALTER TABLE settlement_jobs ADD COLUMN realized_pnl_usd REAL");
      }
    },
  },
  {
    version: 22,
    name: "fallen_angel_position_fields",
    up(db) {
      // Fallen-angel lifecycle state (Wave 19): position mode, serialized
      // TP-ladder JSON and invalidation stop. Additive + non-destructive;
      // legacy rows stay NULL (non-FA positions). Guarded on table existence
      // like v19's pool_snapshots guard — partial legacy fixtures may mark
      // v18 applied without physically creating `positions`.
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "position_mode")) {
        db.exec("ALTER TABLE positions ADD COLUMN position_mode TEXT");
      }
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "tp_ladder_json")) {
        db.exec("ALTER TABLE positions ADD COLUMN tp_ladder_json TEXT");
      }
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "invalidation_stop_price")) {
        db.exec("ALTER TABLE positions ADD COLUMN invalidation_stop_price REAL");
      }
    },
  },
  {
    version: 23,
    name: "launch_runner_flag",
    up(db) {
      // Runner-mode entry identity (Heart Attack): the exit drawdown selection
      // is pinned to how the position was ENTERED, so a restart with a changed
      // LAUNCH_RUNNER_MODE_ENABLED cannot re-classify open positions. Additive;
      // legacy rows stay NULL (not runner).
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "launch_runner")) {
        db.exec("ALTER TABLE positions ADD COLUMN launch_runner INTEGER");
      }
    },
  },
  {
    version: 24,
    name: "launch_runner_scale_in",
    up(db) {
      // Runner scale-in state (Heart Attack step 2): how many top-up steps a
      // runner position has taken and the price its band is currently anchored
      // at. Persisted so a restart cannot re-scale an already-filled position
      // or re-anchor a stale band. Legacy rows stay NULL (0 steps / unknown
      // anchor — scale-in simply never fires without an anchor).
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "launch_runner_steps")) {
        db.exec("ALTER TABLE positions ADD COLUMN launch_runner_steps INTEGER");
      }
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "launch_runner_anchor_price")) {
        db.exec("ALTER TABLE positions ADD COLUMN launch_runner_anchor_price REAL");
      }
    },
  },
  {
    version: 25,
    name: "position_valuation_anchor",
    up(db) {
      // CLMM valuation anchor (paper marks): the price, bin and position
      // value at the last range-establishing event (ENTER, or REBALANCE which
      // moves the range but keeps the entry anchor). Without it, re-centering
      // a range re-prices the ORIGINAL deposit across new bins and fabricates
      // P&L from thin air. Additive; legacy rows stay NULL and fall back to
      // the entry anchor (entryPriceUsd/activeBinId/depositedUsd).
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "valuation_anchor_price_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN valuation_anchor_price_usd REAL");
      }
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "valuation_anchor_bin_id")) {
        db.exec("ALTER TABLE positions ADD COLUMN valuation_anchor_bin_id INTEGER");
      }
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "valuation_anchor_value_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN valuation_anchor_value_usd REAL");
      }
    },
  },
  {
    version: 26,
    name: "entry_overhead_usd",
    up(db) {
      // Cash spent at entry BEYOND the deposit: position/bin-array/ATA rent,
      // entry tx fee, wSOL wrap rent. Those come back on close as a rent
      // refund inside the measured wallet delta, so without this the exit
      // books refunded rent as trading profit — a flat round trip read as
      // +16% on a $20 position (live forensics, 2026-11-26). The exit path
      // subtracts this from `withdrawnUsd` so both sides of realized PnL are
      // deposit-only. Legacy rows stay NULL (no overhead recorded -> the old
      // behaviour, never a fabricated credit).
      if (hasTable(db, "positions") && !hasColumn(db, "positions", "entry_overhead_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_overhead_usd REAL");
      }
    },
  },
  {
    version: 27,
    name: "audit_attribution",
    up(db) {
      if (hasTable(db, "audit") && !hasColumn(db, "audit", "rule_ids_json")) {
        db.exec("ALTER TABLE audit ADD COLUMN rule_ids_json TEXT");
      }
      if (hasTable(db, "audit") && !hasColumn(db, "audit", "policy_version")) {
        db.exec("ALTER TABLE audit ADD COLUMN policy_version TEXT");
      }
      if (hasTable(db, "audit") && !hasColumn(db, "audit", "position_id")) {
        db.exec("ALTER TABLE audit ADD COLUMN position_id TEXT");
      }
      if (hasTable(db, "audit")) {
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_audit_position_id ON audit(position_id, action, timestamp)",
        );
      }
    },
  },
  {
    version: 28,
    name: "close_pending_verification",
    up(db) {
      if (
        hasTable(db, "positions") &&
        !hasColumn(db, "positions", "close_pending_verification_at")
      ) {
        db.exec("ALTER TABLE positions ADD COLUMN close_pending_verification_at INTEGER");
      }
    },
  },
  {
    // The per-cycle PnL audit filters positions by closed_at every cycle;
    // without an index that scan is O(all retained history), not O(window).
    version: 29,
    name: "positions_closed_at_index",
    up(db) {
      // Column guard: partially-migrated/fixture schemas may have the table
      // before closed_at exists (index creation would throw SQLITE_ERROR).
      if (hasTable(db, "positions") && hasColumn(db, "positions", "closed_at")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_positions_closed_at ON positions(closed_at)");
      }
    },
  },
  {
    // Snapshot capture enrichments for replay parity: leg mints, farm flags,
    // Data-API fee/TVL windows (1h/12h/24h), per-pool base fee %, and the
    // bin-utilization/reserves scalars computed at capture. All nullable —
    // legacy rows keep NULL (unknown), which replay treats conservatively.
    version: 30,
    name: "snapshot_capture_columns",
    up(db) {
      if (!hasTable(db, "pool_snapshots")) return;
      const columns: ReadonlyArray<readonly [string, string]> = [
        ["token_x_mint", "TEXT"],
        ["token_y_mint", "TEXT"],
        ["has_farm", "INTEGER"],
        ["farm_apr_pct", "REAL"],
        ["fee_tvl_ratio_30m", "REAL"],
        ["fee_tvl_ratio_1h", "REAL"],
        ["fee_tvl_ratio_2h", "REAL"],
        ["fee_tvl_ratio_4h", "REAL"],
        ["fee_tvl_ratio_12h", "REAL"],
        ["fee_tvl_ratio_24h", "REAL"],
        ["base_fee_pct", "REAL"],
        ["bin_utilization", "REAL"],
        ["reserves_known", "INTEGER"],
      ];
      for (const [name, type] of columns) {
        if (!hasColumn(db, "pool_snapshots", name)) {
          db.exec(`ALTER TABLE pool_snapshots ADD COLUMN ${name} ${type}`);
        }
      }
    },
  },
  {
    version: 31,
    name: "audit_pool_time_index",
    up(db) {
      if (hasTable(db, "audit")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_audit_pool_time ON audit(pool_address, timestamp)");
      }
    },
  },
  {
    // Lane attribution for signal snapshots (AX-I): outcomes feed per-lane
    // threshold evolution, so the producing lane is recorded at decision
    // time. NULL = normal lane / pre-migration rows (unknown).
    version: 32,
    name: "signal_snapshot_position_mode",
    up(db) {
      if (!hasTable(db, "signal_snapshots")) return;
      if (!hasColumn(db, "signal_snapshots", "position_mode")) {
        db.exec("ALTER TABLE signal_snapshots ADD COLUMN position_mode TEXT");
      }
    },
  },
  {
    // Dual-denominated realized PnL (AX-R): the SOL price captured at ENTER
    // and the realized PnL converted into SOL at close. USD realized alone
    // books SOL beta (price moves between entry and exit) as strategy alpha
    // when the wallet's base asset is SOL. Additive; legacy rows stay NULL
    // (unknown), never backfilled from a guessed price. Fresh installs run
    // every migration in order, so the guarded ALTERs below are also how a
    // new database gains the columns (same pattern as v26/v32 — the v1
    // CREATE TABLE is never edited retroactively).
    version: 33,
    name: "sol_denominated_realized_pnl",
    up(db) {
      if (!hasTable(db, "positions")) return;
      if (!hasColumn(db, "positions", "entry_sol_price_usd")) {
        db.exec("ALTER TABLE positions ADD COLUMN entry_sol_price_usd REAL");
      }
      if (!hasColumn(db, "positions", "realized_pnl_sol")) {
        db.exec("ALTER TABLE positions ADD COLUMN realized_pnl_sol REAL");
      }
    },
  },
  {
    // Signal provenance known-flags (AX-W): evolution training must never
    // learn from modeled/heuristic signal values the engine elsewhere refuses
    // to vote on (gecko-modeled fee/IL, heuristic volume, unknown bin util).
    // Each flag records, at snapshot capture, whether that signal was MEASURED
    // (fee = datapi only, volume = datapi/secondary, bin util = stocked bins).
    // Legacy rows DEFAULT 0 = unknown provenance, excluded from evolution —
    // conservative and honest. Fresh installs run every migration in order, so
    // the guarded ALTERs below are also how a new database gains the columns
    // (same pattern as v32/v33 — the v1 CREATE TABLE is never edited).
    version: 34,
    name: "signal_snapshot_known_flags",
    up(db) {
      if (!hasTable(db, "signal_snapshots")) return;
      if (!hasColumn(db, "signal_snapshots", "fee_il_known")) {
        db.exec("ALTER TABLE signal_snapshots ADD COLUMN fee_il_known INTEGER NOT NULL DEFAULT 0");
      }
      if (!hasColumn(db, "signal_snapshots", "volume_auth_known")) {
        db.exec(
          "ALTER TABLE signal_snapshots ADD COLUMN volume_auth_known INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(db, "signal_snapshots", "bin_util_known")) {
        db.exec(
          "ALTER TABLE signal_snapshots ADD COLUMN bin_util_known INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    // The settlement swap output excludes a direct SOL withdrawal from the
    // close transaction. Preserve that exit-priced leg for settlement PnL.
    version: 35,
    name: "settlement_close_sol_proceeds",
    up(db) {
      if (
        hasTable(db, "positions") &&
        !hasColumn(db, "positions", "settlement_close_sol_proceeds_usd")
      ) {
        db.exec("ALTER TABLE positions ADD COLUMN settlement_close_sol_proceeds_usd REAL");
      }
    },
  },
  {
    // AX-PERF: index hygiene. (pool_address,timestamp) existed twice
    // (idx_snapshots_pool_time + uniq_snapshots_pool_time) — every snapshot
    // insert maintained both. Drop the non-unique duplicate. Add
    // timestamp-leading indexes so prune-by-age (pool_snapshots/audit) and
    // getRecentAudit's global ORDER BY timestamp DESC stop full-scanning
    // the largest tables.
    version: 36,
    name: "perf_index_hygiene",
    up(db) {
      db.exec("DROP INDEX IF EXISTS idx_snapshots_pool_time");
      if (hasTable(db, "pool_snapshots")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_timestamp ON pool_snapshots(timestamp)");
      }
      if (hasTable(db, "audit")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit(timestamp)");
      }
    },
  },
  {
    // Quote-token USD price at the valuation anchor (#325): paper CLMM marks
    // were computed in quote units as if the quote were a $1 stablecoin, so a
    // SOL/SPCX-quoted pool's mark ignored every quote-price move. Stamping
    // the anchor quote price lets the mark reprice by current/anchor. Additive;
    // legacy rows stay NULL (unknown) and keep the legacy valuation exactly —
    // never backfilled from a guessed price. Fresh installs run every
    // migration in order, so this guarded ALTER is also how a new database
    // gains the column (same pattern as v33/v35).
    version: 37,
    name: "position_valuation_anchor_quote_price",
    up(db) {
      if (
        hasTable(db, "positions") &&
        !hasColumn(db, "positions", "valuation_anchor_quote_price_usd")
      ) {
        db.exec("ALTER TABLE positions ADD COLUMN valuation_anchor_quote_price_usd REAL");
      }
    },
  },
  {
    // DB-backed external-harness proposal queue (replaces the in-memory
    // queue): CLI/MCP enqueue, the daemon consumes next cycle.
    // Renumbered 36 -> 38 at the v0.4.0 integration: origin/main AX-PERF
    // took v36 (index hygiene) + v37 (valuation anchor quote price).
    version: 38,
    name: "proposals",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS proposals (
          proposal_id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          action TEXT NOT NULL,
          confidence REAL NOT NULL,
          position_size_usd REAL,
          rebalance_lower_bin INTEGER,
          rebalance_upper_bin INTEGER,
          rebalance_slippage_bps INTEGER,
          reasoning TEXT NOT NULL DEFAULT '',
          original_action TEXT,
          original_confidence REAL,
          status TEXT NOT NULL DEFAULT 'pending',
          proposed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          approved_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_proposals_pool_status
          ON proposals (pool_address, status, proposed_at);
      `);
    },
  },
  {
    // Direct-leg settlement proceeds (AX-X follow-up): cash returned by the
    // close tx that no settlement job sells — native SOL delta incl. the rent
    // refund plus allowlisted-stablecoin legs. The v35 SOL-only column dropped
    // the USDC direct leg + rent refund on non-SOL pools (2026-12-14 CLAUDIA/
    // USDC: −$8.99 actualized vs −$0.85 chain truth). Legacy rows stay NULL
    // and keep the v35 close-SOL composition; never backfilled.
    version: 39,
    name: "settlement_direct_leg_proceeds",
    up(db) {
      if (
        hasTable(db, "positions") &&
        !hasColumn(db, "positions", "settlement_direct_leg_proceeds_usd")
      ) {
        db.exec("ALTER TABLE positions ADD COLUMN settlement_direct_leg_proceeds_usd REAL");
      }
    },
  },
  {
    // Redistribution persistence (migration v40): the deposit distribution
    // the position was ENTERed with (so rebalances/redistribution preserve
    // it instead of silently redepositing Spot) and the active bin at the
    // last range-establishing event (the redistribution drift anchor).
    // Additive; legacy rows stay NULL (distribution falls back to Spot,
    // anchor falls back to the valuation anchor bin) and are never
    // backfilled from guesses.
    version: 40,
    name: "position_entry_distribution_and_redistribution_anchor",
    up(db) {
      if (hasTable(db, "positions")) {
        if (!hasColumn(db, "positions", "entry_distribution")) {
          db.exec("ALTER TABLE positions ADD COLUMN entry_distribution TEXT");
        }
        if (!hasColumn(db, "positions", "redistribution_anchor_bin_id")) {
          db.exec("ALTER TABLE positions ADD COLUMN redistribution_anchor_bin_id INTEGER");
        }
      }
    },
  },
];
