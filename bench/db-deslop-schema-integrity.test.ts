/**
 * v72 schema-integrity migration: foreign keys, NOT NULL keys, and the
 * single-close-fact invariant on a database that has the LIVE v71 shape
 * (the full migration chain up to v71, `_migrations` max 71). Legacy rows —
 * including the pruned-position settlement jobs the audit counted — are
 * seeded before the migration runs, so the upgrade path is what is under
 * test, not just a fresh install.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../engine/db.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import { positionsClosedLedgerIndexesMigration } from "../engine/db/positions-ledger-indexes.js";
import { runMigrations, type Migration } from "../engine/db/run-migrations.js";
import { migrationsV001V020 } from "../engine/db/migrations/v001-v020.js";
import { migrationsV021V040 } from "../engine/db/migrations/v021-v040.js";
import { migrationsV041V055 } from "../engine/db/migrations/v041-v055.js";
import { vecMemoryShadowIndexMigration } from "../engine/db/migrations/v057-vec-memory-shadow.js";
import {
  feeConversionInFlightMigration,
  feeConversionQueueMigration,
} from "../engine/db/fee-conversion-queue.js";
import {
  evmCanaryGasComponentsMigration,
  evmCanaryPreMintGasMigration,
  evmCanaryTradeQueryIndexesMigration,
  evmCanaryTradesMigration,
  feeClaimsTxSignatureIndexMigration,
  ledgerReadIndexesMigration,
  paperPositionsPeakEquityMigration,
  positionEventsEnterFeeIndexMigration,
  positionEventsExitUniqueMigration,
  positionsEntryMcapMigration,
  schemaIntegrityRebuildMigration,
  settlementJobsLastValidBlockHeightMigration,
  venueChainIdentityMigration,
} from "../engine/db/tail-migrations.js";

const V72 = schemaIntegrityRebuildMigration.version;

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "prism-deslop-schema-"));
  dbPath = join(tmpDir, "prism.db");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function columnNotNull(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows carry `name` and `notnull` fields.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
  }>;
  return rows.some((row) => row.name === column && row.notnull === 1);
}

function hasForeignKey(db: Database, table: string, from: string, to: string): boolean {
  // SAFETY: PRAGMA foreign_key_list rows carry `table`, `from`, `to`, `on_delete`.
  const rows = db.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{
    table: string;
    from: string;
    to: string;
    on_delete: string;
  }>;
  return rows.some(
    (row) =>
      row.from === from &&
      row.table === "positions" &&
      row.to === to &&
      row.on_delete === "SET NULL",
  );
}

// The pre-v72 migration chain exactly as engine/db.ts runs it (the live
// ledger's schema at the version the audit was taken on).
const PRE_V72_MIGRATIONS: ReadonlyArray<Migration> = [
  ...migrationsV001V020,
  ...migrationsV021V040,
  ...migrationsV041V055,
  positionsClosedLedgerIndexesMigration,
  vecMemoryShadowIndexMigration,
  feeConversionQueueMigration,
  feeClaimsTxSignatureIndexMigration,
  feeConversionInFlightMigration,
  positionEventsExitUniqueMigration,
  positionsEntryMcapMigration,
  venueChainIdentityMigration,
  settlementJobsLastValidBlockHeightMigration,
  positionEventsEnterFeeIndexMigration,
  paperPositionsPeakEquityMigration,
  evmCanaryTradesMigration,
  evmCanaryTradeQueryIndexesMigration,
  evmCanaryPreMintGasMigration,
  evmCanaryGasComponentsMigration,
  ledgerReadIndexesMigration,
].filter((migration) => migration.version < V72);

function createDatabaseAt(path: string, upToVersion: number): Database {
  const db = new Database(path);
  runMigrations(
    db,
    PRE_V72_MIGRATIONS.filter((migration) => migration.version <= upToVersion),
  );
  return db;
}

function createV71Database(path: string): Database {
  return createDatabaseAt(path, 71);
}

function seedLegacyRows(db: Database): void {
  const insertPosition = db.prepare(
    `INSERT INTO positions (position_id, pool_address, closed_at, paper_exited_at, timestamp)
     VALUES (?, ?, ?, ?, ?)`,
  );
  insertPosition.run("pos-live", "pool-a", null, null, 1000);
  insertPosition.run("pos-closed", "pool-b", 2000, null, 1000);
  insertPosition.run("pos-paper", "pool-c", null, 3000, 1000);
  insertPosition.run("pos-both", "pool-d", 4000, 5000, 1000);
  // SQLite TEXT PRIMARY KEY accepted NULL before v72; the migration must
  // quarantine, not silently drop, such a row.
  db.query(
    "INSERT INTO positions (position_id, pool_address, timestamp) VALUES (NULL, 'pool-x', 1000)",
  ).run();

  const insertJob = db.prepare(
    `INSERT INTO settlement_jobs (
       id, wallet_address, agent_instance_id, position_id, pool_address, token_mint,
       amount_atomic, destination_asset, status, attempts, expires_at, created_at, updated_at
     ) VALUES (?, 'w', 'a', ?, 'pool-a', 'mint', '10', 'SOL', 'confirmed', 0, 9000, 1, 2)`,
  );
  insertJob.run("job-real", "pos-live");
  insertJob.run("job-orphan", "pos-deleted-long-ago");
  insertJob.run("job-orphan-synth", "orphan:abc:def");
  insertJob.run("job-rollback-synth", "rollback:op-1");
  // SQLite accepted a NULL TEXT primary key before v72.
  db.query(
    `INSERT INTO settlement_jobs (
       id, wallet_address, agent_instance_id, position_id, pool_address, token_mint,
       amount_atomic, destination_asset, status, attempts, expires_at, created_at, updated_at
     ) VALUES (NULL, 'w', 'a', 'pos-live', 'pool-a', 'mint', '10', 'SOL', 'pending', 0, 9000, 1, 2)`,
  ).run();

  const insertVerdict = db.prepare(
    `INSERT INTO systemone_verdicts (timestamp, pool_address, position_id, provider, model, contract_version)
     VALUES (?, 'pool-a', ?, 'p', 'm', 'v1')`,
  );
  insertVerdict.run(10, "pos-live");
  insertVerdict.run(20, "pos-deleted-long-ago");
  insertVerdict.run(30, null);

  db.query(
    "INSERT INTO systemone_budget_reservations (request_id, reserved_at_ms, logged_at) VALUES ('req-1', 1, 2)",
  ).run();
  db.query(
    "INSERT INTO systemone_budget_reservations (request_id, reserved_at_ms, logged_at) VALUES (NULL, 3, 4)",
  ).run();
}

type QuarantineRow = {
  table_name: string;
  row_id: string;
  column_name: string;
  ref_value: string;
  reason: string;
  row_payload: string | null;
};

function quarantineRows(db: Database): QuarantineRow[] {
  // SAFETY: the SELECT projects exactly the typed quarantine-reference columns.
  return db
    .query(
      "SELECT table_name, row_id, column_name, ref_value, reason, row_payload FROM schema_orphan_references ORDER BY table_name, row_id",
    )
    .all() as QuarantineRow[];
}

/** One JSON cell of a quarantined row payload (the tables v72 rebuilds are
 *  TEXT/INTEGER/REAL/NULL only, so the payload decodes to primitives). */
type QuarantinePayloadCell = string | number | boolean | null;

function quarantinePayload(
  row: QuarantineRow | undefined,
): Readonly<Record<string, QuarantinePayloadCell>> {
  expect(row?.row_payload).toEqual(expect.any(String));
  // SAFETY: row_payload is written by the migration as JSON.stringify(row).
  return JSON.parse(row?.row_payload ?? "{}") as Readonly<Record<string, QuarantinePayloadCell>>;
}

describe("v72 schema integrity migration on a live v71 ledger", () => {
  it("rebuilds the tables, quarantines legacy misses, and enforces every constraint", () => {
    const db = createV71Database(dbPath);
    seedLegacyRows(db);
    db.transaction(() => {
      schemaIntegrityRebuildMigration.up(db);
    })();

    expect(db.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({ v: 71 });

    // ── legacy rows were transformed, never silently deleted ──
    // SAFETY: the SELECT projects exactly the typed settlement job columns.
    const jobs = db
      .query("SELECT id, position_id, attribution_key FROM settlement_jobs ORDER BY id")
      .all() as Array<{ id: string; position_id: string | null; attribution_key: string | null }>;
    expect(jobs).toEqual([
      { id: "job-orphan", position_id: null, attribution_key: null },
      { id: "job-orphan-synth", position_id: null, attribution_key: "orphan:abc:def" },
      { id: "job-real", position_id: "pos-live", attribution_key: null },
      { id: "job-rollback-synth", position_id: null, attribution_key: "rollback:op-1" },
    ]);

    const quarantined = quarantineRows(db);
    expect(quarantined).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table_name: "settlement_jobs",
          row_id: "job-orphan",
          ref_value: "pos-deleted-long-ago",
          reason: "position_row_missing",
        }),
        expect.objectContaining({
          table_name: "systemone_verdicts",
          ref_value: "pos-deleted-long-ago",
          reason: "position_row_missing",
        }),
        expect.objectContaining({
          table_name: "systemone_budget_reservations",
          reason: "null_primary_key",
        }),
        expect.objectContaining({
          table_name: "settlement_jobs",
          column_name: "id",
          ref_value: "",
          reason: "null_primary_key",
        }),
      ]),
    );

    // Every quarantined row carries its pre-transform payload, so a forensic
    // operator can recover the data SQLite's rebuilt constraints cannot keep.
    expect(quarantinePayload(quarantined.find((row) => row.table_name === "positions"))).toEqual(
      expect.objectContaining({
        position_id: null,
        pool_address: "pool-x",
        timestamp: 1000,
      }),
    );
    expect(
      quarantinePayload(
        quarantined.find((row) => row.table_name === "systemone_budget_reservations"),
      ),
    ).toEqual(
      expect.objectContaining({
        request_id: null,
        reserved_at_ms: 3,
        logged_at: 4,
      }),
    );
    expect(
      quarantinePayload(quarantined.find((row) => row.table_name === "systemone_verdicts")),
    ).toEqual(
      expect.objectContaining({
        timestamp: 20,
        position_id: "pos-deleted-long-ago",
      }),
    );
    expect(
      quarantinePayload(
        quarantined.find(
          (row) => row.table_name === "settlement_jobs" && row.row_id === "job-orphan",
        ),
      ),
    ).toEqual(
      expect.objectContaining({
        id: "job-orphan",
        position_id: "pos-deleted-long-ago",
        status: "confirmed",
      }),
    );
    expect(
      quarantinePayload(
        quarantined.find((row) => row.table_name === "settlement_jobs" && row.column_name === "id"),
      ),
    ).toEqual(
      expect.objectContaining({
        id: null,
        position_id: "pos-live",
        status: "pending",
      }),
    );

    // SAFETY: the SELECT projects exactly the typed close-fact view columns.
    const closeFacts = db
      .query(
        "SELECT position_id, close_ts, close_source FROM positions_closed_fact ORDER BY position_id",
      )
      .all() as Array<{ position_id: string; close_ts: number; close_source: string }>;
    expect(closeFacts).toEqual([
      { position_id: "pos-both", close_ts: 4000, close_source: "both" },
      { position_id: "pos-closed", close_ts: 2000, close_source: "closed_at" },
      { position_id: "pos-paper", close_ts: 3000, close_source: "paper_exited_at" },
    ]);

    // SAFETY: the SELECT projects exactly the typed verdict columns.
    const verdicts = db
      .query("SELECT timestamp, position_id FROM systemone_verdicts ORDER BY timestamp")
      .all() as Array<{ timestamp: number; position_id: string | null }>;
    expect(verdicts).toEqual([
      { timestamp: 10, position_id: "pos-live" },
      { timestamp: 20, position_id: null },
      { timestamp: 30, position_id: null },
    ]);

    // SAFETY: the SELECT projects the TEXT request_id of each reservation.
    const reservations = db
      .query("SELECT request_id FROM systemone_budget_reservations")
      .all() as Array<{ request_id: string }>;
    expect(reservations).toEqual([{ request_id: "req-1" }]);

    // ── schema shape: NOT NULL keys + declared FKs ──
    expect(columnNotNull(db, "positions", "position_id")).toBe(true);
    expect(columnNotNull(db, "systemone_budget_reservations", "request_id")).toBe(true);
    expect(columnNotNull(db, "settlement_jobs", "id")).toBe(true);
    expect(hasForeignKey(db, "settlement_jobs", "position_id", "position_id")).toBe(true);
    expect(hasForeignKey(db, "systemone_verdicts", "position_id", "position_id")).toBe(true);

    // ── reject tests: every new constraint actually fails writes ──
    db.exec("PRAGMA foreign_keys = ON;");
    expect(() =>
      db
        .query(
          `INSERT INTO settlement_jobs (
             id, wallet_address, agent_instance_id, position_id, pool_address, token_mint,
             amount_atomic, destination_asset, status, expires_at, created_at, updated_at
           ) VALUES ('bad', 'w', 'a', 'no-such-position', 'pool-a', 'mint', '1', 'SOL',
                     'pending', 1, 1, 1)`,
        )
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);

    expect(() =>
      db
        .query(
          `INSERT INTO settlement_jobs (
             id, wallet_address, agent_instance_id, position_id, attribution_key, pool_address,
             token_mint, amount_atomic, destination_asset, status, expires_at, created_at, updated_at
           ) VALUES ('bad-key', 'w', 'a', NULL, 'not-a-namespace', 'pool-a', 'mint', '1', 'SOL',
                     'pending', 1, 1, 1)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // The paper close path stamps both close columns (closed_at, then
    // paper_exited_at) — the rebuild must keep accepting that write.
    db.query(
      "UPDATE positions SET closed_at = 1, paper_exited_at = 2 WHERE position_id = 'pos-live'",
    ).run();
    expect(
      db
        .query("SELECT close_source FROM positions_closed_fact WHERE position_id = 'pos-live'")
        .get(),
    ).toEqual({ close_source: "both" });

    expect(() =>
      db.query("INSERT INTO positions (position_id, pool_address) VALUES (NULL, 'pool-x')").run(),
    ).toThrow(/NOT NULL constraint failed/);

    expect(() =>
      db
        .query(
          "INSERT INTO systemone_budget_reservations (request_id, reserved_at_ms, logged_at) VALUES (NULL, 1, 1)",
        )
        .run(),
    ).toThrow(/NOT NULL constraint failed/);

    // ── accept test: deleting a parent keeps the settlement history ──
    db.query("DELETE FROM positions WHERE position_id = 'pos-live'").run();
    expect(db.query("SELECT position_id FROM settlement_jobs WHERE id = 'job-real'").get()).toEqual(
      { position_id: null },
    );
    expect(
      db.query("SELECT position_id FROM systemone_verdicts WHERE timestamp = 10").get(),
    ).toEqual({ position_id: null });

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });

  it("is idempotent when the migration runs twice", () => {
    const db = createV71Database(dbPath);
    seedLegacyRows(db);
    db.transaction(() => schemaIntegrityRebuildMigration.up(db))();
    const snapshot = db
      .query("SELECT id, position_id, attribution_key FROM settlement_jobs ORDER BY id")
      .all();
    const quarantineBefore = quarantineRows(db);
    db.transaction(() => schemaIntegrityRebuildMigration.up(db))();
    expect(
      db.query("SELECT id, position_id, attribution_key FROM settlement_jobs ORDER BY id").all(),
    ).toEqual(snapshot);
    expect(quarantineRows(db)).toEqual(quarantineBefore);
    db.close();
  });

  it("leaves a fresh database with the same constraints and no FK violations", () => {
    const db = createDatabase(dbPath);
    expect(db.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
      v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    });
    // SAFETY: PRAGMA foreign_keys returns one row with an integer foreign_keys column.
    const foreignKeys = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(foreignKeys.foreign_keys).toBe(1);
    expect(hasForeignKey(db, "settlement_jobs", "position_id", "position_id")).toBe(true);
    expect(hasForeignKey(db, "systemone_verdicts", "position_id", "position_id")).toBe(true);
    expect(columnNotNull(db, "positions", "position_id")).toBe(true);
    expect(columnNotNull(db, "systemone_budget_reservations", "request_id")).toBe(true);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });

  it("upgrades the last shipped canary base (v63) and reopens the ledger at the head version", () => {
    // v63 is what `v0.31.3-canary.20270102T094212-fe7a59a1` runs: v64..head are
    // still pending, so the real runner applies them to this ledger on open.
    const legacy = createDatabaseAt(dbPath, 63);
    expect(legacy.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({ v: 63 });
    seedLegacyRows(legacy);
    legacy.close();

    const db = createDatabase(dbPath);
    expect(db.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
      v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    });
    const quarantined = quarantineRows(db);
    // Every quarantine row keeps its pre-transform payload on the upgrade path
    // too — not just on the v71 fixture.
    expect(quarantinePayload(quarantined.find((row) => row.table_name === "positions"))).toEqual(
      expect.objectContaining({ position_id: null, pool_address: "pool-x", timestamp: 1000 }),
    );
    expect(
      quarantinePayload(
        quarantined.find((row) => row.table_name === "settlement_jobs" && row.column_name === "id"),
      ),
    ).toEqual(expect.objectContaining({ id: null, position_id: "pos-live", status: "pending" }));
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    // Already at the head version: reopening re-runs nothing (a shipped ledger
    // has no pending migration) and must not crash or duplicate quarantine rows.
    db.close();
    const reopened = createDatabase(dbPath);
    expect(reopened.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
      v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    });
    expect(quarantineRows(reopened)).toEqual(quarantined);
    expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    reopened.close();
  });
});
