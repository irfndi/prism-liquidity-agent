import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createLogger } from "../logger.js";
import { appliedMigrationVersion } from "./context.js";

const logger = createLogger("db");

/** Opt-out for hosts that already keep a verified external backup and lack local disk. */
const SKIP_ENV = "PRISM_SKIP_PRE_MIGRATION_BACKUP";

function isMemoryDatabase(dbPath: string): boolean {
  return dbPath === "" || dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

function readSnapshotSchemaVersion(path: string): number | null {
  let snapshot: Database;
  try {
    snapshot = new Database(path, { readonly: true });
  } catch {
    return null;
  }
  try {
    // SAFETY: MAX(version) returns one numeric-or-null row from _migrations.
    const row = snapshot.query("SELECT MAX(version) AS v FROM _migrations").get() as {
      v?: number | null;
    } | null;
    const version = row?.v ?? null;
    return version !== null && Number.isFinite(version) ? version : null;
  } catch {
    return null;
  } finally {
    snapshot.close();
  }
}

/**
 * Write a restorable pre-migration SQLite snapshot beside the database before
 * pending migrations run. The forward-safety guard refuses a newer-schema DB,
 * so a binary rollback needs the previous schema: this snapshot is it (restore
 * by stopping Prism, moving the live db + -wal/-shm aside, and renaming the
 * snapshot into place). Fails hard rather than migrating without a rollback
 * point; set PRISM_SKIP_PRE_MIGRATION_BACKUP=1 to opt out when an external
 * verified backup exists.
 *
 * The copy is built in an exclusively created 0600 temporary file, labelled
 * with the schema version read back from the copy itself, and only then
 * published under its final restore-point filename. A failed copy removes the
 * temporary file instead of leaving something that looks restorable.
 */
function snapshotBeforeMigration(args: {
  readonly db: Database;
  readonly dbPath: string;
  readonly appliedVersion: number;
  readonly pendingVersion: number;
}): string | null {
  if (isMemoryDatabase(args.dbPath)) return null;
  if (process.env[SKIP_ENV] === "1") {
    logger.warn("pre-migration snapshot skipped by PRISM_SKIP_PRE_MIGRATION_BACKUP", {
      schemaVersion: args.appliedVersion,
      pendingVersion: args.pendingVersion,
    });
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = dirname(args.dbPath);
  const base = basename(args.dbPath);
  const tempPath = join(dir, `${base}.pre-migration-${stamp}-${randomUUID().slice(0, 8)}.tmp`);
  const marker = `${stamp}-${process.pid}`;
  let published = false;
  try {
    // Create the empty destination 0600 BEFORE SQLite writes any pages so the
    // copy is never readable by another local user under a permissive umask.
    const fd = openSync(tempPath, "wx", 0o600);
    closeSync(fd);
    args.db.query("VACUUM INTO ?").run(tempPath);
    chmodSync(tempPath, 0o600);
    const actualSchema = readSnapshotSchemaVersion(tempPath);
    const label = actualSchema ?? "unknown";
    const dest = join(
      dir,
      `${base}.pre-migration-v${label}-to-v${args.pendingVersion}-${marker}.db`,
    );
    if (existsSync(dest)) {
      throw new Error(`snapshot destination already exists: ${dest}`);
    }
    renameSync(tempPath, dest);
    published = true;
    logger.info("pre-migration snapshot written", {
      path: dest,
      schemaVersion: actualSchema,
      pendingVersion: args.pendingVersion,
    });
    return dest;
  } catch (error) {
    if (!published) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Best-effort cleanup of the failed copy.
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `pre-migration snapshot failed: ${message}. Refusing to migrate without a rollback ` +
        `point — free disk space or run 'prism backup', or set ${SKIP_ENV}=1 if you already hold a verified backup.`,
    );
  }
}

/**
 * Snapshot the open database before pending migrations when its applied
 * version is between 1 and the supported maximum. Closes the handle before
 * rethrowing if the version read or snapshot preparation fails.
 */
export function snapshotBeforePendingMigrations(
  db: Database,
  dbPath: string,
  maxSupportedVersion: number,
): void {
  try {
    const appliedVersion = appliedMigrationVersion(db);
    if (appliedVersion === null || appliedVersion <= 0 || appliedVersion >= maxSupportedVersion) {
      return;
    }
    snapshotBeforeMigration({
      db,
      dbPath,
      appliedVersion,
      pendingVersion: maxSupportedVersion,
    });
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original snapshot/read failure.
    }
    throw error;
  }
}
