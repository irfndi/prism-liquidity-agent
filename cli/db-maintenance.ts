import fs from "node:fs";
import { Command } from "commander";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { attachVecExtension, hasVecMemoryTable, setupCustomSQLite } from "../engine/db.js";
import { VEC_MEMORY_MAX_ROWS } from "../engine/db-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import { LOCKFILE_PATH, activeDaemonLock } from "./lockfile.js";

/** Oversized legacy audit rows (>3 KB) may embed the full bin array. */
export const LEGACY_AUDIT_METRICS_THRESHOLD_BYTES = 3072;
const COMPACT_CHUNK_SIZE = 2000;
const DEFAULT_MAX_VEC_AGE_DAYS = 30;
const DEFAULT_SIGNAL_RETENTION_DAYS = 30;
const DEFAULT_PAPER_BOOK_RETENTION_DAYS = 30;
const VENUE_PAPER_POSITION_TABLES = [
  "raydium_paper_positions",
  "orca_paper_positions",
  "dlmm_pro_paper_positions",
] as const;

export interface DbTableStats {
  readonly table: string;
  /** Allocated bytes from dbstat, null when dbstat is unavailable. */
  readonly bytes: number | null;
  /** Row count, null when the table cannot be counted (missing vec0). */
  readonly rows: number | null;
}

export interface DbSnapshotStats {
  /** Main database file size in bytes. */
  readonly bytes: number;
  /** WAL sidecar size in bytes. */
  readonly walBytes: number;
  readonly freelistCount: number;
  /** 0 = none, 1 = full, 2 = incremental. */
  readonly autoVacuum: number;
  readonly tables: readonly DbTableStats[];
}

export interface DbCompactReport {
  readonly dbPath: string;
  readonly dryRun: boolean;
  readonly before: DbSnapshotStats;
  readonly after: DbSnapshotStats;
  readonly compactedLegacyAuditRows: number;
  readonly prunedVecMemoryRows: number;
  readonly prunedSignalSnapshotRows: number;
  readonly prunedClosedPaperRows: number;
  readonly vacuumed: boolean;
  readonly autoVacuumSet: boolean;
}

function queryOne<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  return db.query<T, SQLQueryBindings[]>(sql).get(...params);
}

function queryAll<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  return db.query<T, SQLQueryBindings[]>(sql).all(...params);
}

function runOne(db: Database, sql: string, ...params: unknown[]): number {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const result = (db.run as (sql: string, ...params: unknown[]) => { changes: number | bigint })(
    sql,
    ...params,
  );
  return Number(result.changes);
}

function readFreelistCount(db: Database): number {
  const row = queryOne<{ freelist_count: number }>(db, "PRAGMA freelist_count");
  return Number(row?.freelist_count ?? 0);
}

function readAutoVacuum(db: Database): number {
  const row = queryOne<{ auto_vacuum: number }>(db, "PRAGMA auto_vacuum");
  return Number(row?.auto_vacuum ?? 0);
}

function fileSizeOrZero(path: string): number {
  try {
    return fs.statSync(path).size;
  } catch {
    return 0;
  }
}

function readDbstatBytes(db: Database): Map<string, number> | null {
  try {
    const rows = queryAll<{ name: string; bytes: number | null }>(
      db,
      "SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name",
    );
    return new Map(
      rows.map((row) => [row.name, Number.isFinite(row.bytes ?? NaN) ? Number(row.bytes) : 0]),
    );
  } catch {
    return null;
  }
}

function readTableRowCount(db: Database, table: string): number | null {
  try {
    const quoted = `"${table.replaceAll('"', '""')}"`;
    const row = queryOne<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${quoted}`);
    return row === null ? null : Number(row.n);
  } catch {
    return null;
  }
}

function readTableStats(db: Database): readonly DbTableStats[] {
  const tableNames = queryAll<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'vec_memory_%' ORDER BY name",
  ).map((row) => row.name);
  const dbstatBytes = readDbstatBytes(db);
  const names =
    dbstatBytes === null ? tableNames : [...new Set([...tableNames, ...dbstatBytes.keys()])].sort();
  return names.map((table) => ({
    table,
    bytes: dbstatBytes === null ? null : (dbstatBytes.get(table) ?? 0),
    rows: readTableRowCount(db, table),
  }));
}

function readSnapshotStats(db: Database, dbPath: string): DbSnapshotStats {
  return {
    bytes: fileSizeOrZero(dbPath),
    walBytes: fileSizeOrZero(`${dbPath}-wal`),
    freelistCount: readFreelistCount(db),
    autoVacuum: readAutoVacuum(db),
    tables: readTableStats(db),
  };
}

type JsonLike =
  | string
  | number
  | boolean
  | null
  | readonly JsonLike[]
  | { readonly [key: string]: JsonLike };

type MetricsRecord = { readonly [key: string]: JsonLike };

function isPlainRecord(value: JsonLike): value is MetricsRecord {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

/**
 * Compact one legacy audit metrics_json payload: preserve every scalar field
 * (top-level and bin-array bounds/flags) and drop only the embedded per-bin
 * rows. Returns null when the payload has no embedded bin rows or is malformed.
 */
export function compactLegacyAuditMetricsJson(raw: string): string | null {
  try {
    // SAFETY: JSON.parse returns a JSON value matching the JsonLike contract.
    const parsed = JSON.parse(raw) as JsonLike;
    if (!isPlainRecord(parsed)) return null;
    const binArray = parsed["binArray"];
    if (binArray === undefined || !isPlainRecord(binArray)) return null;
    const bins = binArray["bins"];
    if (!Array.isArray(bins) || bins.length === 0) return null;
    return JSON.stringify({
      ...parsed,
      binArray: { ...binArray, bins: [] },
    });
  } catch {
    return null;
  }
}

function compactLegacyAuditRows(db: Database, dryRun: boolean): number {
  let compacted = 0;
  let lastRowid = -1;
  for (;;) {
    const rows = queryAll<{ rowid: number; metricsJson: string }>(
      db,
      `SELECT rowid AS rowid, metrics_json AS metricsJson
       FROM audit
       WHERE rowid > ?
         AND metrics_json IS NOT NULL
         AND length(metrics_json) > ?
         AND metrics_json LIKE '%binArray%'
       ORDER BY rowid ASC
       LIMIT ?`,
      lastRowid,
      LEGACY_AUDIT_METRICS_THRESHOLD_BYTES,
      COMPACT_CHUNK_SIZE,
    );
    if (rows.length === 0) break;
    lastRowid = rows[rows.length - 1]!.rowid;
    const updates: Array<{ readonly rowid: number; readonly json: string }> = [];
    for (const row of rows) {
      const compactedJson = compactLegacyAuditMetricsJson(row.metricsJson);
      if (compactedJson !== null && compactedJson.length < row.metricsJson.length) {
        updates.push({ rowid: row.rowid, json: compactedJson });
      }
    }
    if (!dryRun && updates.length > 0) {
      db.transaction(() => {
        const statement = db.prepare("UPDATE audit SET metrics_json = ? WHERE rowid = ?");
        for (const update of updates) {
          statement.run(update.json, update.rowid);
        }
      })();
    }
    compacted += updates.length;
    if (rows.length < COMPACT_CHUNK_SIZE) break;
  }
  return compacted;
}

function tableExists(db: Database, table: string): boolean {
  const row = queryOne<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
    table,
  );
  return Number(row?.n ?? 0) > 0;
}

function pruneTableAll(db: Database, table: string, whereSql: string, cutoff: number): number {
  let deleted = 0;
  for (;;) {
    const changes = runOne(
      db,
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${whereSql} LIMIT ?)`,
      cutoff,
      COMPACT_CHUNK_SIZE,
    );
    deleted += changes;
    if (changes < COMPACT_CHUNK_SIZE) break;
  }
  return deleted;
}

function deleteVecRows(
  db: Database,
  query: string,
  params: ReadonlyArray<SQLQueryBindings>,
): number {
  const rows = queryAll<{ rowid: number }>(db, query, ...params);
  if (rows.length === 0) return 0;
  const hasKeysTable = tableExists(db, "vec_memory_keys");
  db.transaction(() => {
    const statement = db.prepare("DELETE FROM vec_memory WHERE rowid = ?");
    const keyStatement = hasKeysTable
      ? db.prepare("DELETE FROM vec_memory_keys WHERE rowid = ?")
      : null;
    for (const row of rows) {
      statement.run(row.rowid);
      keyStatement?.run(row.rowid);
    }
  })();
  return rows.length;
}

function pruneExpiredVecRows(db: Database, nowMs: number, cutoff: number): number {
  let deleted = 0;
  for (;;) {
    const count = deleteVecRows(
      db,
      `SELECT rowid AS rowid FROM vec_memory
       WHERE expiresAt <= ? OR createdAt <= ?
       ORDER BY rowid ASC LIMIT ?`,
      [nowMs, cutoff, COMPACT_CHUNK_SIZE],
    );
    deleted += count;
    if (count < COMPACT_CHUNK_SIZE) break;
  }
  return deleted;
}

function enforceVecRowCap(db: Database): number {
  let deleted = 0;
  for (;;) {
    const countRow = queryOne<{ n: number }>(db, "SELECT COUNT(*) AS n FROM vec_memory");
    const excess = Number(countRow?.n ?? 0) - VEC_MEMORY_MAX_ROWS;
    if (excess <= 0) break;
    const take = Math.min(COMPACT_CHUNK_SIZE, excess);
    const count = deleteVecRows(
      db,
      "SELECT rowid AS rowid FROM vec_memory ORDER BY createdAt ASC LIMIT ?",
      [take],
    );
    if (count === 0) break;
    deleted += count;
  }
  return deleted;
}

function pruneVecMemoryAll(
  db: Database,
  nowMs: number,
  maxAgeDays: number,
  dryRun: boolean,
): number {
  if (!hasVecMemoryTable(db)) return 0;
  const cutoff = nowMs - maxAgeDays * 86_400_000;
  if (dryRun) {
    const row = queryOne<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM vec_memory WHERE expiresAt <= ? OR createdAt <= ?",
      nowMs,
      cutoff,
    );
    return Number(row?.n ?? 0);
  }
  return pruneExpiredVecRows(db, nowMs, cutoff) + enforceVecRowCap(db);
}

function parsePositiveDays(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(3650, Math.max(1, Math.ceil(parsed)));
}

function readSignalRetentionDays(): number {
  return parsePositiveDays(
    process.env.SIGNAL_SNAPSHOT_RETENTION_DAYS,
    DEFAULT_SIGNAL_RETENTION_DAYS,
  );
}

function readPaperBookRetentionDays(): number {
  return parsePositiveDays(
    process.env.PAPER_BOOK_RETENTION_DAYS,
    DEFAULT_PAPER_BOOK_RETENTION_DAYS,
  );
}

function assertNoLiveDaemonLock(lockfilePath: string): void {
  const active = activeDaemonLock(lockfilePath);
  if (active !== null) {
    throw new Error(
      `refusing to run offline DB maintenance: prism dev is running (PID ${active.pid}, lock ${lockfilePath}). Stop it first.`,
    );
  }
}

function chmodDbFiles(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // File may not exist (wal/shm) or fs may not support modes.
    }
  }
}

function signalRowsToPrune(db: Database, nowMs: number): number {
  const cutoff = nowMs - readSignalRetentionDays() * 86_400_000;
  if (!tableExists(db, "signal_snapshots")) return 0;
  const row = queryOne<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM signal_snapshots WHERE timestamp < ?",
    cutoff,
  );
  return Number(row?.n ?? 0);
}

function pruneSignalSnapshots(db: Database, nowMs: number): number {
  if (!tableExists(db, "signal_snapshots")) return 0;
  const cutoff = nowMs - readSignalRetentionDays() * 86_400_000;
  return pruneTableAll(db, "signal_snapshots", "timestamp < ?", cutoff);
}

function closedPaperRowsToPrune(db: Database, nowMs: number): number {
  const cutoff = nowMs - readPaperBookRetentionDays() * 86_400_000;
  let total = 0;
  for (const table of VENUE_PAPER_POSITION_TABLES) {
    if (!tableExists(db, table)) continue;
    const row = queryOne<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM ${table} WHERE closed_at IS NOT NULL AND closed_at < ?`,
      cutoff,
    );
    total += Number(row?.n ?? 0);
  }
  return total;
}

function pruneClosedPaperRows(db: Database, nowMs: number): number {
  const cutoff = nowMs - readPaperBookRetentionDays() * 86_400_000;
  let deleted = 0;
  for (const table of VENUE_PAPER_POSITION_TABLES) {
    if (!tableExists(db, table)) continue;
    deleted += pruneTableAll(db, table, "closed_at IS NOT NULL AND closed_at < ?", cutoff);
  }
  return deleted;
}

function buildDryRunReport(
  db: Database,
  dbPath: string,
  nowMs: number,
  maxVecAgeDays: number,
  compactLegacyAudit: boolean,
): DbCompactReport {
  const before = readSnapshotStats(db, dbPath);
  return {
    dbPath,
    dryRun: true,
    before,
    after: before,
    compactedLegacyAuditRows: compactLegacyAudit ? compactLegacyAuditRows(db, true) : 0,
    prunedVecMemoryRows: pruneVecMemoryAll(db, nowMs, maxVecAgeDays, true),
    prunedSignalSnapshotRows: signalRowsToPrune(db, nowMs),
    prunedClosedPaperRows: closedPaperRowsToPrune(db, nowMs),
    vacuumed: false,
    autoVacuumSet: false,
  };
}

function runOfflineCompaction(
  db: Database,
  dbPath: string,
  nowMs: number,
  maxVecAgeDays: number,
  compactLegacyAudit: boolean,
): DbCompactReport {
  // Fold any existing WAL into the main file first so before/after byte
  // comparisons reflect the real on-disk footprint (daemon is locked out).
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Best-effort WAL fold.
  }
  const before = readSnapshotStats(db, dbPath);
  const compactedLegacyAuditRows = compactLegacyAudit ? compactLegacyAuditRows(db, false) : 0;
  const prunedVecMemoryRows = pruneVecMemoryAll(db, nowMs, maxVecAgeDays, false);
  const prunedSignalSnapshotRows = pruneSignalSnapshots(db, nowMs);
  const prunedClosedPaperRows = pruneClosedPaperRows(db, nowMs);
  db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  db.exec("VACUUM;");
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // Best-effort optimizer refresh.
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Best-effort WAL truncate.
  }
  return {
    dbPath,
    dryRun: false,
    before,
    after: readSnapshotStats(db, dbPath),
    compactedLegacyAuditRows,
    prunedVecMemoryRows,
    prunedSignalSnapshotRows,
    prunedClosedPaperRows,
    vacuumed: true,
    autoVacuumSet: true,
  };
}

export interface CompactDatabaseOptions {
  readonly dbPath: string;
  readonly dryRun?: boolean;
  readonly compactLegacyAudit?: boolean;
  readonly maxVecAgeDays?: number;
  readonly nowMs?: number;
  readonly lockfilePath?: string;
}

/**
 * Offline-safe maintenance on one SQLite database. Refuses while a live
 * daemon holds dev.lock (split-brain / fd displacement guard). Dry-run only
 * reads and reports; non-dry-run compacts legacy audit JSON in chunks, prunes
 * vec_memory + signal_snapshots, switches to incremental auto_vacuum, VACUUMs,
 * runs PRAGMA optimize, and enforces 0600 permissions.
 */
export function compactDatabase(options: CompactDatabaseOptions): DbCompactReport {
  const dbPath = options.dbPath;
  const dryRun = options.dryRun === true;
  const compactLegacyAudit = options.compactLegacyAudit !== false;
  const maxVecAgeDays = parsePositiveDays(
    options.maxVecAgeDays === undefined ? undefined : String(options.maxVecAgeDays),
    DEFAULT_MAX_VEC_AGE_DAYS,
  );
  const nowMs = options.nowMs ?? Date.now();
  assertNoLiveDaemonLock(options.lockfilePath ?? LOCKFILE_PATH);
  if (!fs.existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);

  setupCustomSQLite();
  const db = new Database(dbPath, dryRun ? { readonly: true } : {});
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    attachVecExtension(db);
    return dryRun
      ? buildDryRunReport(db, dbPath, nowMs, maxVecAgeDays, compactLegacyAudit)
      : runOfflineCompaction(db, dbPath, nowMs, maxVecAgeDays, compactLegacyAudit);
  } finally {
    db.close();
    if (!dryRun) chmodDbFiles(dbPath);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function printReport(report: DbCompactReport): void {
  console.log(`${report.dryRun ? "DRY RUN — " : ""}DB maintenance ${report.dbPath}`);
  console.log(
    `  bytes:        ${formatBytes(report.before.bytes)} -> ${formatBytes(report.after.bytes)}`,
  );
  console.log(
    `  WAL bytes:    ${formatBytes(report.before.walBytes)} -> ${formatBytes(report.after.walBytes)}`,
  );
  console.log(`  freelist:     ${report.before.freelistCount} -> ${report.after.freelistCount}`);
  console.log(`  auto_vacuum:  ${report.before.autoVacuum} -> ${report.after.autoVacuum}`);
  console.log(
    `  actions:      legacy_audit=${report.compactedLegacyAuditRows} vec_memory=${report.prunedVecMemoryRows} signal_snapshots=${report.prunedSignalSnapshotRows} closed_paper_rows=${report.prunedClosedPaperRows} vacuum=${report.vacuumed}`,
  );
  console.log("  tables:");
  for (const table of report.after.tables) {
    const size = table.bytes === null ? "dbstat n/a" : `${formatBytes(table.bytes)}`;
    const rows = table.rows === null ? "rows n/a" : `${table.rows} rows`;
    console.log(`    ${table.table}  ${size}  ${rows}`);
  }
}

function parseDaysOption(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("--max-vec-age-days must be a positive number");
  }
  return parsed;
}

interface CompactCliOptions {
  readonly json?: boolean;
  readonly compactLegacyAudit?: boolean;
  readonly maxVecAgeDays?: number;
  readonly dryRun?: boolean;
  readonly db?: string;
}

function executeCompact(options: CompactCliOptions): void {
  const report = compactDatabase({
    dbPath: options.db ?? getPrismDbPath(),
    ...(options.dryRun === true && { dryRun: true }),
    ...(options.compactLegacyAudit === true && { compactLegacyAudit: true }),
    ...(options.maxVecAgeDays !== undefined && { maxVecAgeDays: options.maxVecAgeDays }),
  });
  if (options.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
}

export const compactCommand = new Command("compact")
  .description(
    "Offline-safe SQLite maintenance: compact legacy audit JSON, prune retention tables, VACUUM (refuses while dev.lock is active)",
  )
  .option("--json", "Print the maintenance report as JSON")
  .option(
    "--compact-legacy-audit",
    "Compact oversized legacy audit.metrics_json rows (default when not --dry-run)",
  )
  .option(
    "--max-vec-age-days <n>",
    "Delete vec_memory rows older than N days (default 30)",
    parseDaysOption,
  )
  .option("--dry-run", "Inspect and report only; change nothing")
  .option("-d, --db <path>", "Database path (default: SQLITE_DB_PATH / prism data dir)")
  .action((options: CompactCliOptions) => {
    try {
      executeCompact(options);
    } catch (error) {
      console.error(`db compact failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

export const dbCommand = new Command("db")
  .description("SQLite database maintenance (offline compaction, retention pruning)")
  .addCommand(compactCommand);
