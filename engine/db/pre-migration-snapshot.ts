import type { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createLogger } from "../logger.js";

const logger = createLogger("db");

/** Opt-out for hosts that already keep a verified external backup and lack local disk. */
const SKIP_ENV = "PRISM_SKIP_PRE_MIGRATION_BACKUP";

function isMemoryDatabase(dbPath: string): boolean {
  return dbPath === "" || dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

/**
 * Write a restorable pre-migration SQLite snapshot beside the database before
 * pending migrations run. The forward-safety guard refuses a newer-schema DB,
 * so a binary rollback needs the previous schema: this snapshot is it (restore
 * by stopping Prism, moving the live db + -wal/-shm aside, and renaming the
 * snapshot into place). Fails hard rather than migrating without a rollback
 * point; set PRISM_SKIP_PRE_MIGRATION_BACKUP=1 to opt out when an external
 * verified backup exists.
 */
export function snapshotBeforeMigration(args: {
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
  const dest = join(
    dirname(args.dbPath),
    `${basename(args.dbPath)}.pre-migration-v${args.appliedVersion}-to-v${args.pendingVersion}-${stamp}.db`,
  );
  try {
    args.db.query("VACUUM INTO ?").run(dest);
    chmodSync(dest, 0o600);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `pre-migration snapshot failed (${dest}): ${message}. Refusing to migrate without a rollback ` +
        `point — free disk space or run 'prism backup', or set ${SKIP_ENV}=1 if you already hold a verified backup.`,
    );
  }
  logger.info("pre-migration snapshot written", {
    path: dest,
    schemaVersion: args.appliedVersion,
    pendingVersion: args.pendingVersion,
  });
  return dest;
}
