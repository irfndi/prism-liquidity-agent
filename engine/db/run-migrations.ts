import type { Database } from "bun:sqlite";
import { syncSchemaContractVersion } from "./context.js";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly up: (db: Database) => void;
}

/** Busy timeout while pending migrations run (restored to 5s afterward). */
const MIGRATION_BUSY_TIMEOUT_MS = 30_000;

function foreignKeysEnabled(db: Database): boolean {
  // SAFETY: PRAGMA foreign_keys returns one row with an integer foreign_keys column.
  const row = db.query("PRAGMA foreign_keys").get() as { foreign_keys?: number } | null;
  return row?.foreign_keys === 1;
}

function pendingMigrationBusyTimeout(db: Database, hasPendingMigration: boolean): void {
  if (hasPendingMigration) {
    // A migration transaction (e.g. building indexes on a large ledger) can
    // outlast the default 5s busy timeout. Wait longer while migrating so a
    // concurrently-writing daemon's lock releases instead of aborting startup.
    db.exec(`PRAGMA busy_timeout = ${MIGRATION_BUSY_TIMEOUT_MS};`);
  }
}

function runMigrationStep(db: Database, migration: Migration): void {
  db.transaction(() => {
    // Recheck INSIDE the transaction: a concurrent process may have applied
    // this version between the version read above and now. up() is
    // idempotent (guarded ALTERs), but the version INSERT would hit the
    // PRIMARY KEY and abort this process's startup — so recheck here and
    // INSERT OR IGNORE as belt-and-suspenders.
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const alreadyApplied = db
      .query("SELECT 1 FROM _migrations WHERE version = ?")
      .get(migration.version) as {
      "1": number;
    } | null;
    if (alreadyApplied) return;
    migration.up(db);
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    (db.run as (sql: string, ...params: unknown[]) => void)(
      "INSERT OR IGNORE INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)",
      migration.version,
      migration.name,
      Date.now(),
    );
  })();
}

export function runMigrations(db: Database, migrations: readonly Migration[]): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const row = db.query("SELECT MAX(version) as v FROM _migrations").get() as {
    v: number | null;
  } | null;
  const currentVersion = row?.v ?? 0;
  const hasPendingMigration = migrations.some((migration) => migration.version > currentVersion);
  pendingMigrationBusyTimeout(db, hasPendingMigration);
  // A pending migration may rebuild a table (drop + rename). Foreign-key
  // enforcement must be off for that recipe, and SQLite ignores the pragma
  // inside a transaction, so toggle it around the whole migration loop.
  const foreignKeysWereOn = foreignKeysEnabled(db);
  if (hasPendingMigration && foreignKeysWereOn) db.exec("PRAGMA foreign_keys = OFF;");
  try {
    for (const migration of migrations) {
      if (migration.version <= currentVersion) continue;
      runMigrationStep(db, migration);
    }
  } finally {
    if (hasPendingMigration) db.exec("PRAGMA busy_timeout = 5000;");
    if (hasPendingMigration && foreignKeysWereOn) db.exec("PRAGMA foreign_keys = ON;");
  }

  syncSchemaContractVersion(db);
}
