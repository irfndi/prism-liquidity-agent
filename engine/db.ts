import { Database } from "bun:sqlite";
import { load as loadVec } from "sqlite-vec";
import path from "path";
import fs from "fs";
import { createLogger } from "./logger.js";
import { getEmbeddedVec0Path } from "./sqlite-vec-embedded.js";
import {
  databaseSchemaMismatchError,
  ensurePositionEventsExitTimeIndex,
  hasColumn,
  hasTable,
  syncSchemaContractVersion,
} from "./db/context.js";

const logger = createLogger("db");
let sqliteVecEverFailed = false;
// Database.setCustomSQLite() is a process-wide one-shot; once any candidate
// wins, later callers (createDatabase, probeVecAvailability) skip the loop.
let customSQLiteConfigured = false;

/**
 * Actionable remediation for sqlite-vec load failures. Shared by the runtime
 * warn paths below and the loud `prism doctor` memory check (cli/doctor.ts).
 */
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
// virtual table without warning. Extension availability is determined by the
// runtime environment and won't change within a process, so a process-wide
// flag is used to skip repeated failing attempts.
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

function chmodDbFiles(dbPath: string): void {
  // Storage lifecycle/privacy (AX-T): DB + WAL/SHM hold decisions and token
  // metadata; on multi-user boxes they must not be world-readable (sqlite
  // creates them 644 under a default umask). Best-effort, never fatal.
  if (dbPath === ":memory:") return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      // File may not exist yet (wal/shm) or fs may not support modes.
    }
  }
}

/** Pre-create the DB path with 0600 so there is no world-readable window. */
function ensurePrivateDbFile(dbPath: string): void {
  if (dbPath === ":memory:") return;
  try {
    const fd = fs.openSync(dbPath, "a", 0o600);
    fs.closeSync(fd);
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // Best-effort: database open will surface real errors.
  }
}

/**
 * Periodic SQLite lifecycle maintenance after retention runs:
 * `PRAGMA optimize`, `PRAGMA incremental_vacuum(200)` when the database uses
 * INCREMENTAL auto_vacuum, and a passive WAL checkpoint. Best-effort — a
 * maintenance failure must never break the scan cycle.
 */
export function runDbLifecycleMaintenance(db: Database): void {
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // Best-effort optimizer statistics/query-plan refresh.
  }
  try {
    // SAFETY: PRAGMA auto_vacuum returns a single row with an `auto_vacuum` integer column.
    const row = db.query("PRAGMA auto_vacuum").get() as { readonly auto_vacuum: number } | null;
    const autoVacuum = row === null ? 0 : Number(row.auto_vacuum ?? 0);
    if (autoVacuum === 2) {
      db.exec("PRAGMA incremental_vacuum(200);");
    }
  } catch {
    // Best-effort incremental page reclaim.
  }
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Best-effort WAL checkpoint.
  }
}

export function createDatabase(dbPath = "./prism.db"): Database {
  setupCustomSQLite();
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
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
  const schemaMismatch = databaseSchemaMismatchError(db);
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
  runMigrations(db);
  verifyVecMemoryTable(db, vecLoaded);
  // Repeat after migrations/first writes: WAL mode creates -wal/-shm lazily,
  // so the pre-migration pass above cannot chmod files that do not exist yet.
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

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly up: (db: Database) => void;
}

function vecMemoryTableIsQueryable(db: Database): boolean {
  try {
    db.query("SELECT 1 FROM vec_memory LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

// vec0 auxiliary columns accept TEXT, INTEGER, DOUBLE and BLOB only — a REAL
// column fails construction with a misleading "chunk_size must be a non-zero
// positive integer" error, silently leaving the table uncreated.
const VEC_MEMORY_TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS vec_memory USING vec0(
    embedding float[384],
    +id TEXT,
    +category TEXT,
    +content TEXT,
    +pool_address TEXT,
    +outcome TEXT,
    +pnlUsd DOUBLE,
    +confidence DOUBLE,
    +createdAt INTEGER,
    +expiresAt INTEGER
  );
`;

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
  {
    version: 56,
    name: "positions_closed_ledger_indexes",
    up(db) {
      // The closed-ledger reads all filter/order on the close-time expression
      // and the per-cycle pool kill switches seek newest-first by pool. Plain
      // closed_at/paper_exited_at indexes cannot serve either shape (the OR
      // predicate and COALESCE ordering force a table scan + temp sort).
      // Ascending index columns serve DESC ordering via SQLite's reverse scan
      // (including implicit rowid ASC -> DESC tie-break), so no temp b-tree.
      // Non-destructive and idempotent; guard on legacy-shaped tables.
      if (
        !hasTable(db, "positions") ||
        !hasColumn(db, "positions", "closed_at") ||
        !hasColumn(db, "positions", "paper_exited_at")
      ) {
        return;
      }
      if (hasColumn(db, "positions", "timestamp")) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_expr
                   ON positions(COALESCE(closed_at, paper_exited_at), timestamp)`);
        if (hasColumn(db, "positions", "pool_address")) {
          db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_pool_closed_expr
                     ON positions(pool_address, COALESCE(closed_at, paper_exited_at), timestamp)`);
        }
      }
      // Partial covering indexes for the per-cycle realized-PnL sums: only
      // closed rows with a known finite realization are indexed, and the
      // queried columns are inside the index so SUM/COUNT never touch the
      // table. The WHERE predicates intentionally mirror the query text so
      // SQLite can prove partial-index eligibility.
      if (
        hasColumn(db, "positions", "realized_pnl_usd") &&
        hasColumn(db, "positions", "position_pubkey")
      ) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_usd
                   ON positions(realized_pnl_usd, position_pubkey)
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_usd IS NOT NULL
                     AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`);
      }
      if (hasColumn(db, "positions", "realized_pnl_sol")) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_positions_closed_realized_sol
                   ON positions(realized_pnl_sol)
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_sol IS NOT NULL
                     AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`);
      }
    },
  },
];

function runMigrations(db: Database) {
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

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) continue;

    db.transaction(() => {
      // Recheck INSIDE the transaction: a concurrent process may have applied
      // this version between the version read above and now. up() is
      // idempotent (guarded ALTERs), but the version INSERT would hit the
      // PRIMARY KEY and abort this process's startup — so recheck here and
      // INSERT OR IGNORE as belt-and-suspenders.
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const alreadyApplied = db
        .query("SELECT 1 FROM _migrations WHERE version = ?")
        .get(migration.version) as { "1": number } | null;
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

  syncSchemaContractVersion(db);
}
