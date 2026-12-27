/**
 * Full migration-chain test from the oldest (v1) schema to latest.
 *
 * Catches: an upgrade-only migration failing when applied to an existing DB
 * (rather than a fresh in-memory install), schema drift between migrated and
 * fresh databases, non-idempotent reopen (re-running migrations / duplicate
 * _migrations rows), and the v33/v35/v38/v39/v40 additive migrations losing
 * legacy rows or fabricating backfills on upgraded non-fresh databases.
 *
 * Scope: the v1 fixture reproduces the exact tables migration v1 creates and
 * marks only version 1 applied; createDatabase runs the real runner for
 * v2..v42. Legacy rows are seeded pre-upgrade.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, hasVecMemoryTable } from "../engine/db.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

interface DatabaseStructure {
  readonly tables: ReadonlyArray<{
    readonly name: string;
    readonly columns: ReadonlyArray<ColumnInfo>;
  }>;
  readonly indexes: ReadonlyArray<string>;
}

function tableNames(db: Database): string[] {
  // SAFETY: sqlite_master rows have a string name column for type = 'table'.
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function databaseStructure(db: Database): DatabaseStructure {
  const tables = tableNames(db).map((name) => ({
    name,
    // SAFETY: PRAGMA table_info returns one row per column matching ColumnInfo.
    columns: db.query(`PRAGMA table_info(${name})`).all() as ColumnInfo[],
  }));
  // SAFETY: sqlite_master rows have a string name column for type = 'index'.
  const indexes = (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex%' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  return { tables, indexes };
}

function columnNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA table_info returns one row per column with a string name field.
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function seedV1Database(dbPath: string): void {
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
    INSERT INTO _migrations (version, name, applied_at) VALUES (1, 'initial_schema', 1);

    CREATE TABLE positions (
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

    CREATE TABLE audit (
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

    CREATE TABLE blacklists (
      type TEXT,
      value TEXT,
      PRIMARY KEY (type, value)
    );

    INSERT INTO positions (
      pool_address, position_pubkey, deposited_usd, current_value_usd,
      token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
      timestamp
    ) VALUES (
      'PoolMigrationLegacy', 'legacy-pubkey', 1000, 1100,
      'SOL', 'USDC', 5000, 4980, 5020, 111
    );

    INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, reasoning)
    VALUES ('legacy-audit', 1, 'cycle-old', 'PoolMigrationLegacy', 'ENTER', 'legacy reasoning');
  `);
  legacy.close();
}

describe("migration chain v1 → latest", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "prism-migration-chain-"));
    dbPath = join(tmpDir, "prism.db");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("migrates a v1 database through every migration to latest with the same schema as a fresh install", () => {
    seedV1Database(dbPath);
    const fresh = createDatabase(":memory:");
    const migrated = createDatabase(dbPath);
    try {
      const freshMax = fresh.query("SELECT MAX(version) AS version FROM _migrations").get();
      const migratedMax = migrated.query("SELECT MAX(version) AS version FROM _migrations").get();
      expect(freshMax).toEqual({ version: MAX_SUPPORTED_DB_MIGRATION_VERSION });
      expect(migratedMax).toEqual({ version: MAX_SUPPORTED_DB_MIGRATION_VERSION });
      expect(migrated.query("SELECT COUNT(*) AS n FROM _migrations").get()).toEqual({
        n: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });

      expect(databaseStructure(migrated)).toEqual(databaseStructure(fresh));

      // Legacy row survived every rebuild/ALTER and carries no fabricated backfill.
      const row = migrated
        .query(
          `SELECT position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
                  entry_price_usd, entry_sol_price_usd, realized_pnl_sol,
                  settlement_close_sol_proceeds_usd, settlement_direct_leg_proceeds_usd,
                  entry_distribution, redistribution_anchor_bin_id
           FROM positions WHERE pool_address = 'PoolMigrationLegacy'`,
        )
        .get();
      expect(row).toEqual({
        position_id: "legacy-pubkey",
        pool_address: "PoolMigrationLegacy",
        position_pubkey: "legacy-pubkey",
        deposited_usd: 1000,
        current_value_usd: 1100,
        entry_price_usd: null,
        entry_sol_price_usd: null,
        realized_pnl_sol: null,
        settlement_close_sol_proceeds_usd: null,
        settlement_direct_leg_proceeds_usd: null,
        entry_distribution: null,
        redistribution_anchor_bin_id: null,
      });
      const audit = migrated.query("SELECT id, action FROM audit WHERE id = 'legacy-audit'").get();
      expect(audit).toEqual({ id: "legacy-audit", action: "ENTER" });
    } finally {
      fresh.close();
      migrated.close();
    }
  });

  it("lands v33/v34/v35/v38/v39/v40 on an upgraded non-fresh DB and reopens idempotently", () => {
    seedV1Database(dbPath);
    const first = createDatabase(dbPath);
    try {
      // v33 SOL-denominated PnL columns on upgraded positions.
      expect(columnNames(first, "positions")).toEqual(
        expect.arrayContaining(["entry_sol_price_usd", "realized_pnl_sol"]),
      );
      // v34 provenance flags on upgraded signal_snapshots (table exists since v12).
      expect(columnNames(first, "signal_snapshots")).toEqual(
        expect.arrayContaining(["fee_il_known", "volume_auth_known", "bin_util_known"]),
      );
      // v35/v39 additive settlement columns + v40 redistribution columns.
      expect(columnNames(first, "positions")).toEqual(
        expect.arrayContaining([
          "settlement_close_sol_proceeds_usd",
          "settlement_direct_leg_proceeds_usd",
          "entry_distribution",
          "redistribution_anchor_bin_id",
        ]),
      );
      // v38 proposals queue table on an upgraded DB.
      expect(columnNames(first, "proposals")).toEqual(
        expect.arrayContaining([
          "proposal_id",
          "pool_address",
          "action",
          "confidence",
          "status",
          "expires_at",
        ]),
      );
      // v36 dropped the duplicate index; v37 added the quote-price anchor.
      // SAFETY: sqlite_master rows have a string name column for type = 'index'.
      const indexes = (
        first
          .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).not.toContain("idx_snapshots_pool_time");
      expect(columnNames(first, "positions")).toContain("valuation_anchor_quote_price_usd");

      const updated = first.query("SELECT MAX(version) AS version FROM _migrations").get();
      expect(updated).toEqual({ version: MAX_SUPPORTED_DB_MIGRATION_VERSION });
    } finally {
      first.close();
    }

    // Reopening an already-migrated file is a no-op: same versions, same data,
    // no duplicated rows or schema churn.
    const reopened = createDatabase(dbPath);
    try {
      expect(reopened.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(reopened.query("SELECT COUNT(*) AS n FROM _migrations").get()).toEqual({
        n: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(reopened.query("SELECT COUNT(*) AS n FROM positions").get()).toEqual({ n: 1 });
      expect(
        reopened
          .query("SELECT position_id FROM positions WHERE pool_address = 'PoolMigrationLegacy'")
          .get(),
      ).toEqual({ position_id: "legacy-pubkey" });
    } finally {
      reopened.close();
    }

    // And a second reopen after the idempotent pass still agrees structurally.
    const again = createDatabase(dbPath);
    const fresh = createDatabase(":memory:");
    try {
      expect(databaseStructure(again)).toEqual(databaseStructure(fresh));
      expect(again.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
    } finally {
      again.close();
      fresh.close();
    }
  });

  it("writes a pre-migration snapshot before applying pending migrations", () => {
    seedV1Database(dbPath);
    const migrated = createDatabase(dbPath);
    migrated.close();
    const snapshotNames = () =>
      readdirSync(tmpDir).filter((name) => name.startsWith("prism.db.pre-migration-"));
    expect(snapshotNames()).toHaveLength(1);
    const snapshotPath = join(tmpDir, snapshotNames()[0] ?? "");
    expect(statSync(snapshotPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(tmpDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    const snapshot = new Database(snapshotPath, { readonly: true });
    try {
      expect(snapshot.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
        v: 1,
      });
    } finally {
      snapshot.close();
    }
    // Reopening an already-migrated database does not take another snapshot.
    const reopened = createDatabase(dbPath);
    reopened.close();
    expect(snapshotNames()).toHaveLength(1);
  });

  it("backfills vec_memory_keys from existing vec_memory rows during the v57 migration", () => {
    const pre = createDatabase(dbPath);
    try {
      if (!hasVecMemoryTable(pre)) return;
      const now = Date.now();
      pre
        .prepare(
          `INSERT INTO vec_memory (embedding, id, category, content, pool_address, createdAt, expiresAt)
           VALUES (vec_f32(?), 'old-row', 'warning', 'legacy warning', NULL, ?, ?)`,
        )
        .run(new Float32Array(384).fill(0.01), now - 1000, now + 86_400_000);
      pre.exec("DROP TABLE vec_memory_keys; DELETE FROM _migrations WHERE version = 57;");
    } finally {
      pre.close();
    }
    const migrated = createDatabase(dbPath);
    try {
      expect(
        migrated
          .query(
            "SELECT category, pool_address, content, createdAt, expiresAt FROM vec_memory_keys",
          )
          .all(),
      ).toEqual([
        {
          category: "warning",
          pool_address: null,
          content: "legacy warning",
          createdAt: expect.any(Number),
          expiresAt: expect.any(Number),
        },
      ]);
    } finally {
      migrated.close();
    }
  });
});
