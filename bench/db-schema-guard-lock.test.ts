/**
 * The forward-safety schema guard must not read a transient lock as an
 * unreadable schema version.
 *
 * Regression: `createDatabase` opened the handle, ran the guard read and only
 * then set `PRAGMA busy_timeout`, so the read ran at SQLite's default zero
 * timeout. A second process opening the same database while another connection
 * held a write lock got `database is locked`, which `readMaxAppliedMigrationVersion`
 * folded into `NaN`, and the guard reported:
 *
 *   "Database schema version could not be compared with this binary's supported
 *    schema version … upgrade Prism"
 *
 * for a database whose schema was exactly current. Shipping evidence: two CI
 * runs on one sha disagreed only on `prism report` (a spawned CLI opening a
 * seeded database), and a held-lock repro reproduces the message on demand.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { databaseSchemaMismatchError } from "../engine/db/context.js";
import { createDatabase } from "../engine/db.js";
import {
  DatabaseBusyError,
  MAX_SUPPORTED_DB_MIGRATION_VERSION,
} from "../engine/harness-contracts.js";

const HOLDER_SOURCE = `
import { Database } from "bun:sqlite";
const [dbPath, markerPath] = process.argv.slice(2);
const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 0;");
db.exec("PRAGMA locking_mode = EXCLUSIVE;");
db.exec("BEGIN EXCLUSIVE;");
db.exec("UPDATE _migrations SET name = name WHERE rowid = 1;");
await Bun.write(markerPath, "locked");
await Bun.sleep(400);
db.exec("ROLLBACK;");
db.close();
`;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-db-schema-lock-"));
  tempDirs.push(dir);
  return dir;
}

function waitForFile(filePath: string, timeoutMs = 10_000): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${filePath}`);
    Bun.sleepSync(10);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("database schema guard under a held write lock", () => {
  it("opens a current-schema database locked by another process instead of demanding an upgrade", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    const markerPath = join(dir, "locked");
    const holderPath = join(dir, "holder.ts");

    createDatabase(dbPath).close();
    writeFileSync(holderPath, HOLDER_SOURCE);

    const holder = Bun.spawn([process.execPath, holderPath, dbPath, markerPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      waitForFile(markerPath);
      const db = createDatabase(dbPath);
      try {
        const row = db.query<{ v: number }, []>("SELECT MAX(version) AS v FROM _migrations").get();
        expect(row?.v).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
      } finally {
        db.close();
      }
      expect(await holder.exited).toBe(0);
    } finally {
      holder.kill();
    }
  });

  it("reports persistent lock contention as DatabaseBusyError, not a schema mismatch", () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    const holder = new Database(dbPath);
    try {
      holder.exec("PRAGMA locking_mode = EXCLUSIVE;");
      holder.exec("BEGIN EXCLUSIVE;");
      holder.exec("UPDATE _migrations SET name = name WHERE rowid = 1;");
      const reader = new Database(dbPath);
      try {
        reader.exec("PRAGMA busy_timeout = 0;");
        expect(() => databaseSchemaMismatchError(reader, 1)).toThrow(DatabaseBusyError);
      } finally {
        reader.close();
      }
    } finally {
      holder.close();
    }
  });

  it("still refuses a database migrated by a newer binary", () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    const newer = MAX_SUPPORTED_DB_MIGRATION_VERSION + 10;
    const db = createDatabase(dbPath);
    db.exec(`INSERT INTO _migrations (version, name, applied_at) VALUES (${newer}, 'future', 1);`);
    db.close();

    expect(() => createDatabase(dbPath)).toThrow(/migrated by a newer Prism binary/);
  });

  it("still refuses a database whose migration metadata cannot be read", () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE _migrations (applied_at INTEGER);");
    db.exec("INSERT INTO _migrations (applied_at) VALUES (1);");
    db.close();

    expect(() => createDatabase(dbPath)).toThrow(/could not be compared/);
  });
});
