import { Database } from "bun:sqlite";
import { load as loadVec } from "sqlite-vec";
import path from "path";
import fs from "fs";
import { createLogger } from "./logger.js";
import { getEmbeddedVec0Path } from "./sqlite-vec-embedded.js";
import { databaseSchemaMismatchError, hasTable } from "./db/context.js";
import { positionsClosedLedgerIndexesMigration } from "./db/positions-ledger-indexes.js";
import { ensureVecMemoryKeysReady } from "./db/vec-memory-keys.js";
import {
  feeConversionInFlightMigration,
  feeConversionQueueMigration,
} from "./db/fee-conversion-queue.js";
import { feeClaimsTxSignatureIndexMigration } from "./db/tail-migrations.js";
import { positionEventsExitUniqueMigration } from "./db/tail-migrations.js";
import { positionsEntryMcapMigration } from "./db/tail-migrations.js";
import {
  positionEventsEnterFeeIndexMigration,
  venueChainIdentityMigration,
} from "./db/tail-migrations.js";
import { settlementJobsLastValidBlockHeightMigration } from "./db/tail-migrations.js";
import { paperPositionsPeakEquityMigration } from "./db/tail-migrations.js";
import {
  evmCanaryGasComponentsMigration,
  evmCanaryPreMintGasMigration,
  evmCanaryTradeQueryIndexesMigration,
  evmCanaryTradesMigration,
  ledgerReadIndexesMigration,
  schemaIntegrityRebuildMigration,
} from "./db/tail-migrations.js";
import { snapshotBeforePendingMigrations } from "./db/pre-migration-snapshot.js";
import { chmodDbFiles, ensurePrivateDbFile } from "./db/file-permissions.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "./harness-contracts.js";
import type { SchemaVersionMismatchError } from "./harness-contracts.js";
import { runMigrations, type Migration } from "./db/run-migrations.js";
import { VEC_MEMORY_TABLE_SQL } from "./db/vec-memory-table.js";
import { migrationsV001V020 } from "./db/migrations/v001-v020.js";
import { migrationsV021V040 } from "./db/migrations/v021-v040.js";
import { migrationsV041V055 } from "./db/migrations/v041-v055.js";
import { vecMemoryShadowIndexMigration } from "./db/migrations/v057-vec-memory-shadow.js";
import { equitySnapshotsMigration } from "./db/migrations/v073-equity-snapshots.js";

const logger = createLogger("db");
let sqliteVecEverFailed = false;
let customSQLiteConfigured = false;

/** Actionable remediation for sqlite-vec load failures (runtime + `prism doctor`). */
export function vecRemediationHint(platform: string = process.platform): string {
  if (platform === "darwin") {
    return "Install an extension-capable SQLite (macOS: `brew install sqlite`) and restart; release bundles ship lib/vec0.dylib, so verify PRISM_VEC0_PATH (set by the prism wrapper) and run `prism doctor`.";
  }
  if (platform === "linux") {
    return "Install an extension-capable SQLite (Linux: `apt-get install -y libsqlite3-0` or `dnf install -y sqlite-libs`) and restart; release bundles ship lib/vec0.so, so verify PRISM_VEC0_PATH and run `prism doctor`.";
  }
  return "Install an extension-capable SQLite (compiled with loadable-extension support) and restart; verify PRISM_VEC0_PATH and run `prism doctor`.";
}

function darwinSQLiteCandidates(brewPrefix: string, otherBrewPrefix: string): Array<string> {
  return [
    `${brewPrefix}/opt/sqlite/lib/libsqlite3.dylib`,
    `${otherBrewPrefix}/opt/sqlite/lib/libsqlite3.dylib`,
    "/opt/local/lib/libsqlite3.dylib",
    "/usr/lib/libsqlite3.dylib",
  ];
}

function tryConfigureSQLite(candidates: ReadonlyArray<string>): boolean {
  for (const candidate of candidates) {
    try {
      Database.setCustomSQLite(candidate);
      customSQLiteConfigured = true;
      return true;
    } catch {
      // candidate missing or not loadable — fall through to the next one
    }
  }
  return false;
}

function linuxSQLiteCandidates(): Array<string> {
  return [
    "/usr/lib/x86_64-linux-gnu/libsqlite3.so",
    "/usr/lib/x86_64-linux-gnu/libsqlite3.so.0",
    "/usr/lib/aarch64-linux-gnu/libsqlite3.so",
    "/usr/lib/aarch64-linux-gnu/libsqlite3.so.0",
    "/usr/lib/libsqlite3.so",
    "/usr/lib/libsqlite3.so.0",
    "/usr/lib64/libsqlite3.so",
    "/usr/lib64/libsqlite3.so.0",
    "/lib/x86_64-linux-gnu/libsqlite3.so",
    "/lib/x86_64-linux-gnu/libsqlite3.so.0",
    "/lib/aarch64-linux-gnu/libsqlite3.so",
    "/lib/aarch64-linux-gnu/libsqlite3.so.0",
  ];
}

function tryConfigureExistingSQLite(candidates: ReadonlyArray<string>): boolean {
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      Database.setCustomSQLite(candidate);
      customSQLiteConfigured = true;
      return true;
    } catch {
      // fall through to next candidate
    }
  }
  return false;
}

function setupDarwinSQLite(): void {
  // Bun's bundled SQLite cannot load extensions; sqlite-vec needs a system
  // libsqlite3 built with extension loading. The eager dlopen in
  // setCustomSQLite() doubles as the existence check AND commits on the first
  // success (Database.setCustomSQLite is a process-wide one-shot), so the probe
  // order IS the selection order. Extension-capable installs must precede
  // Apple's /usr/lib library: Homebrew first, then MacPorts /opt/local (a real
  // extension-capable install). Apple's /usr/lib library is the LAST RESORT — it
  // has no on-disk file (dyld shared cache) yet still dlopens, only to fail vec0
  // loading, which prism doctor then reports loudly. Probing Apple first would win
  // the one-shot selection on a MacPorts-only box and kill vector memory.
  const brewPrefix = process.arch === "arm64" ? "/opt/homebrew" : "/usr/local";
  const otherBrewPrefix = process.arch === "arm64" ? "/usr/local" : "/opt/homebrew";
  const configured = tryConfigureSQLite(darwinSQLiteCandidates(brewPrefix, otherBrewPrefix));
  if (configured) return;
  logger.warn("No loadable libsqlite3.dylib found on macOS; sqlite-vec may not work", {
    hint: vecRemediationHint("darwin"),
  });
}

function setupLinuxSQLite(): void {
  // Bun's bundled SQLite lacks sqlite-vec (loadable extensions). On Linux
  // we point at the system libsqlite3 so vec0 works out of the box.
  const configured = tryConfigureExistingSQLite(linuxSQLiteCandidates());
  if (configured) return;
  logger.warn("No system libsqlite3.so found on Linux; sqlite-vec may not work", {
    hint: vecRemediationHint("linux"),
  });
}

export function setupCustomSQLite() {
  if (customSQLiteConfigured) return;
  if (process.platform === "darwin") {
    setupDarwinSQLite();
    return;
  }
  if (process.platform === "linux") {
    setupLinuxSQLite();
  }
}

function tryEnvVecExtension(db: Database): boolean {
  const envPath = process.env.PRISM_VEC0_PATH;
  if (!envPath) return false;
  try {
    db.loadExtension(envPath);
    return true;
  } catch (envErr) {
    logger.warn("PRISM_VEC0_PATH sqlite-vec extension could not be loaded", {
      error: envErr instanceof Error ? envErr.message : String(envErr),
      hint: vecRemediationHint(),
    });
    return false;
  }
}

function tryEmbeddedVecExtension(db: Database): boolean {
  const embeddedPath = getEmbeddedVec0Path();
  if (!embeddedPath) return false;
  try {
    db.loadExtension(embeddedPath);
    return true;
  } catch (embeddedErr) {
    logger.warn("Embedded sqlite-vec extension could not be loaded", {
      error: embeddedErr instanceof Error ? embeddedErr.message : String(embeddedErr),
      hint: vecRemediationHint(),
    });
    return false;
  }
}

// Load sqlite-vec before migrations so migration v1 can create the vec_memory
// virtual table without warning. Availability is process-stable, so one
// process-wide flag skips repeated failing attempts.
function tryLoadVecExtension(db: Database): boolean {
  if (sqliteVecEverFailed) return false;
  try {
    loadVec(db);
    return true;
  } catch (e) {
    if (tryEnvVecExtension(db)) return true;
    if (tryEmbeddedVecExtension(db)) return true;
    logger.warn("sqlite-vec extension could not be loaded; memory will be disabled", {
      error: e instanceof Error ? e.message : String(e),
      hint: vecRemediationHint(),
    });
    sqliteVecEverFailed = true;
    return false;
  }
}

/**
 * Load sqlite-vec into an already-open database. Exported for read-only tools
 * (backup inspection) that must COUNT a `vec_memory` table: the table is a
 * virtual table, so opening the file without the extension makes every query
 * against it fail with "no such module: vec0".
 */
export function attachVecExtension(db: Database): boolean {
  return tryLoadVecExtension(db);
}

function verifyVecMemoryTable(db: Database, vecLoaded: boolean): void {
  if (!vecLoaded) return;
  if (hasVecMemoryTable(db)) return;
  tryCreateVecMemoryTable(db);
  if (hasVecMemoryTable(db)) {
    logger.info("sqlite-vec vec_memory table self-healed");
    return;
  }
  logger.warn("sqlite-vec vec_memory table not queryable; memory disabled", {
    hint: vecRemediationHint(),
  });
  sqliteVecEverFailed = true;
}

/** WAL ceiling (32 MiB): retained pages are reused instead of letting the WAL grow unbounded. */
export const SQLITE_JOURNAL_SIZE_LIMIT = 32 * 1024 * 1024;

/**
 * Periodic SQLite lifecycle maintenance after retention runs:
 * `PRAGMA optimize`, `PRAGMA incremental_vacuum(200)` when the database uses
 * INCREMENTAL auto_vacuum, and a passive WAL checkpoint. Best-effort — a
 * maintenance failure must never break the scan cycle.
 */
import { recoverInterruptedRestore } from "./db/restore-recovery.js";
export { runDbLifecycleMaintenance } from "./db/restore-recovery.js";

export function createDatabase(dbPath = "./prism.db"): Database {
  setupCustomSQLite();
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
  recoverInterruptedRestore(dbPath);
  ensurePrivateDbFile(dbPath);
  const db = new Database(dbPath);
  // Connection setting, not a database write: set BEFORE the forward-safety
  // guard so a concurrently locked database makes the guard read WAIT instead
  // of failing immediately with SQLite's default zero timeout. Without this a
  // second process (report/status/a restart) opening the same file while
  // another connection commits reads as an unreadable schema version and the
  // guard demands an upgrade for a transient lock.
  db.exec("PRAGMA busy_timeout = 5000;");
  // Forward-safety guard BEFORE any PRAGMA/migration/vec write: an older
  // binary must refuse a database migrated by a newer binary without touching
  // it, and must close the handle it just opened.
  let schemaMismatch: SchemaVersionMismatchError | null;
  try {
    schemaMismatch = databaseSchemaMismatchError(db);
  } catch (error) {
    // Contended (busy) database: close the handle we just opened and surface
    // the distinct busy error instead of a schema mismatch.
    try {
      db.close();
    } catch {
      // Best-effort close before propagating.
    }
    throw error;
  }
  if (schemaMismatch !== null) {
    try {
      db.close();
    } catch {
      // Best-effort close before refusing the newer schema.
    }
    throw schemaMismatch;
  }
  db.exec("PRAGMA journal_mode = WAL;");
  // R20 (VPS RSS): lean SQLite settings for small hosts. A 16 MB page cache,
  // 256 MB mmap window and MEMORY temp store measured ~40-60 MB of RSS on a
  // 1.9 GB box. cache_size -4000 = 4 MB; mmap_size 0 avoids mapping the whole
  // DB into address space; temp_store FILE keeps sorts/prunes off the heap;
  // wal_autocheckpoint 1000 pages (~4 MB) plus the 32 MiB journal ceiling bounds
  // the WAL without a large checkpoint spike.
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA cache_size = -4000;");
  db.exec("PRAGMA temp_store = FILE;");
  db.exec("PRAGMA mmap_size = 0;");
  db.exec("PRAGMA wal_autocheckpoint = 1000;");
  // A 1.46 GB DB on a 1.9 GB box must not grow an unbounded WAL beside it.
  db.exec(`PRAGMA journal_size_limit = ${SQLITE_JOURNAL_SIZE_LIMIT};`);
  chmodDbFiles(dbPath);
  const vecLoaded = tryLoadVecExtension(db);
  snapshotBeforePendingMigrations(db, dbPath, MAX_SUPPORTED_DB_MIGRATION_VERSION);
  runMigrations(db, MIGRATIONS);
  // Referential integrity is connection-local in SQLite: the foreign keys the
  // schema declares are only enforced when this pragma is on. Enabled AFTER
  // migrations so the table-rebuild recipe can run without FK interference.
  db.exec("PRAGMA foreign_keys = ON;");
  verifyVecMemoryTable(db, vecLoaded);
  ensureVecMemoryKeysReady(db);
  // WAL creates -wal/-shm lazily; repeat the 0600 pass after migrations/writes.
  chmodDbFiles(dbPath);
  return db;
}

// ─── sqlite-vec availability probe (prism doctor) ───────────────────────────

export interface VecProbeResult {
  readonly available: boolean;
  readonly source: "npm" | "env" | "embedded" | null;
  readonly error: string | null;
}

function probeErrorMessage<T>(err: T): string {
  return err instanceof Error ? err.message : String(err);
}

function vecTableCreateAndQueryError(db: Database): string | null {
  try {
    db.exec(VEC_MEMORY_TABLE_SQL);
  } catch (err) {
    return `create failed: ${probeErrorMessage(err)}`;
  }
  try {
    db.query("SELECT 1 FROM vec_memory LIMIT 1").get();
    return null;
  } catch (err) {
    return `query failed: ${probeErrorMessage(err)}`;
  }
}

/**
 * Probe sqlite-vec availability without touching any on-disk database file.
 * Mirrors createDatabase()'s extension chain — sqlite-vec npm package, then
 * PRISM_VEC0_PATH, then the embedded base64 fallback — against a throwaway
 * :memory: database and verifies vec_memory can be created and queried.
 * Deliberately ignores (and does not set) the sqliteVecEverFailed latch, so
 * it can run in the doctor CLI process independently of the engine.
 */
interface VecProbeDependencies {
  readonly loadVec: typeof loadVec;
  readonly getEmbeddedVec0Path: typeof getEmbeddedVec0Path;
}

function probeNpmVecSource(db: Database, loadVecFn: typeof loadVec): VecProbeResult {
  try {
    loadVecFn(db);
  } catch (err) {
    return { available: false, source: null, error: `npm: ${probeErrorMessage(err)}` };
  }
  const npmError = vecTableCreateAndQueryError(db);
  if (npmError === null) return { available: true, source: "npm", error: null };
  return { available: false, source: null, error: `npm: loaded, ${npmError}` };
}

function probeEnvVecSource(db: Database, envPath: string): VecProbeResult {
  try {
    db.loadExtension(envPath);
  } catch (err) {
    return { available: false, source: null, error: `env (${envPath}): ${probeErrorMessage(err)}` };
  }
  const envError = vecTableCreateAndQueryError(db);
  if (envError === null) return { available: true, source: "env", error: null };
  return { available: false, source: null, error: `env: loaded, ${envError}` };
}

function probeEmbeddedVecSource(db: Database, embeddedPath: string): VecProbeResult {
  try {
    db.loadExtension(embeddedPath);
  } catch (err) {
    return {
      available: false,
      source: null,
      error: `embedded (${embeddedPath}): ${probeErrorMessage(err)}`,
    };
  }
  const embeddedError = vecTableCreateAndQueryError(db);
  if (embeddedError === null) return { available: true, source: "embedded", error: null };
  return { available: false, source: null, error: `embedded: loaded, ${embeddedError}` };
}

function collectProbeFailure(failures: Array<string>, outcome: VecProbeResult): void {
  if (outcome.error !== null) failures.push(outcome.error);
}

export function probeVecAvailability(
  dependencies: VecProbeDependencies = { loadVec, getEmbeddedVec0Path },
): VecProbeResult {
  setupCustomSQLite();

  let db: Database;
  try {
    db = new Database(":memory:");
  } catch (err) {
    return {
      available: false,
      source: null,
      error: `could not open probe database: ${probeErrorMessage(err)}`,
    };
  }

  try {
    const failures: Array<string> = [];

    const npmOutcome = probeNpmVecSource(db, dependencies.loadVec);
    if (npmOutcome.available) return npmOutcome;
    collectProbeFailure(failures, npmOutcome);

    const envPath = process.env.PRISM_VEC0_PATH;
    if (envPath) {
      const envOutcome = probeEnvVecSource(db, envPath);
      if (envOutcome.available) return envOutcome;
      collectProbeFailure(failures, envOutcome);
    }

    const embeddedPath = dependencies.getEmbeddedVec0Path();
    if (embeddedPath) {
      const embeddedOutcome = probeEmbeddedVecSource(db, embeddedPath);
      if (embeddedOutcome.available) return embeddedOutcome;
      collectProbeFailure(failures, embeddedOutcome);
    }

    return {
      available: false,
      source: null,
      error: failures.length > 0 ? failures.join("; ") : "no sqlite-vec source attempted",
    };
  } finally {
    db.close();
  }
}

// ─── Migration system ────────────────────────────────────────────────────────

function vecMemoryTableIsQueryable(db: Database): boolean {
  try {
    db.query("SELECT 1 FROM vec_memory LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

export function hasVecMemoryTable(db: Database): boolean {
  return hasTable(db, "vec_memory") && vecMemoryTableIsQueryable(db);
}

function tryCreateVecMemoryTable(db: Database): void {
  try {
    db.exec(VEC_MEMORY_TABLE_SQL);
  } catch (err) {
    logger.warn("Failed to create vec_memory table during self-heal", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const MIGRATIONS: ReadonlyArray<Migration> = [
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
  schemaIntegrityRebuildMigration,
  equitySnapshotsMigration,
];
