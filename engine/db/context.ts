import * as Effect from "effect/Effect";
import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { RaydiumVenue } from "../types.js";
import type { VenueChainId, VenueId } from "../venue.js";
import {
  assertCompatibleDbSchemaVersion,
  DatabaseBusyError,
  dbSchemaCompatibilityError,
  MAX_SUPPORTED_DB_MIGRATION_VERSION,
  type SchemaVersionMismatchError,
} from "../harness-contracts.js";

export const PRICE_SCALE_MIGRATION_KEY = "price_scale_v2";

export type DbRow = Record<string, SqlValue>;

export type SqlValue = string | number | bigint | boolean | null | Uint8Array;

/**
 * Per-connection prepared-statement cache. `db.query()` compiles a fresh
 * SQLite statement on every call (measured ~2.7x slower for writes and ~25%
 * slower for reads than reusing a prepared statement), and the hot scan loop
 * repeats the same queries and inserts every cycle. SQL strings here are
 * static module-level constants (or bounded table-name interpolation), so the
 * cache stays small for the lifetime of the connection.
 */
const statementCache = new WeakMap<Database, Map<string, Statement<unknown, SQLQueryBindings[]>>>();

/**
 * Hard cap on cached prepared statements per connection. Hot-loop SQL is a
 * small static set; interpolated SQL (table names, PRAGMAs, replay column
 * lists) could otherwise add an entry per distinct input for the daemon's
 * lifetime. Evicting the least-recently-used entry bounds the cache without
 * affecting the hot statements, which are re-promoted on every hit.
 */
const STATEMENT_CACHE_MAX_ENTRIES = 256;

function cachedStatement<T>(db: Database, sql: string): Statement<T, SQLQueryBindings[]> {
  let cache = statementCache.get(db);
  if (cache === undefined) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  const cached = cache.get(sql);
  if (cached !== undefined) {
    // Map iterates in insertion order: re-inserting promotes the entry to
    // most-recently-used so eviction removes genuinely cold SQL.
    cache.delete(sql);
    cache.set(sql, cached);
    // SAFETY: the cache holds statements prepared from this exact SQL string on
    // the same connection; the generic row type is supplied by the caller.
    return cached as Statement<T, SQLQueryBindings[]>;
  }
  const statement = db.prepare<T, SQLQueryBindings[]>(sql);
  while (cache.size >= STATEMENT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  // SAFETY: a Statement with a different generic ReturnType is only read
  // through the same SQL text and connection; the cache erases the row type.
  cache.set(sql, statement as Statement<unknown, SQLQueryBindings[]>);
  return statement;
}

export function queryOne<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  return cachedStatement<T>(db, sql).get(...params);
}

export function queryAll<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  return cachedStatement<T>(db, sql).all(...params);
}

/**
 * Stream a result set row by row so callers keep only what they retain instead
 * of materializing the driver's intermediate row array as well. The cached
 * statement must not be re-entered during iteration: keep the loop body free
 * of queries on the same connection.
 */
export function iterateRows<T>(
  db: Database,
  sql: string,
  ...params: SQLQueryBindings[]
): IterableIterator<T> {
  return cachedStatement<T>(db, sql).iterate(...params);
}

/**
 * SQLite boundary for Effect: bun:sqlite throws on locked/corrupt/malformed
 * statements, and `Effect.sync` would turn that throw into a runtime DEFECT
 * that bypasses typed recovery. `Effect.try` normalizes it into the Error
 * channel so cycle/persist/claim boundaries can `catchCause`/`catch` it
 * without crashing the daemon.
 */
export function tryDb<T>(run: () => T): Effect.Effect<T, Error> {
  return Effect.try({
    try: run,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

export function runOne(db: Database, sql: string, ...params: unknown[]): number {
  // SAFETY: callers pass bun:sqlite bindings; the previous db.run call
  // accepted the same unknown[] spread.
  const result = cachedStatement<unknown>(db, sql).run(...(params as SQLQueryBindings[]));
  return Number(result.changes);
}

export function runInsert(db: Database, sql: string, ...params: unknown[]): number {
  // SAFETY: callers pass bun:sqlite bindings; the previous db.run call
  // accepted the same unknown[] spread.
  const result = cachedStatement<unknown>(db, sql).run(...(params as SQLQueryBindings[]));
  return Number(result.lastInsertRowid);
}

export function requireOneChange(changes: number, entity: string): void {
  if (changes !== 1) throw new Error(`${entity} affected ${changes} rows; expected exactly one`);
}

/**
 * Forward-safety guard for DB open: an older binary must refuse a database
 * migrated by a newer Prism binary instead of silently writing against a
 * schema it does not understand. Missing `_migrations` (fresh/pre-migration
 * database) is compatible.
 */
/**
 * Contention, not corruption: another connection held a lock SQLite could not
 * clear within `busy_timeout`. Says nothing about the database's schema.
 */
const TRANSIENT_DB_READ_ERROR = /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i;

const MIGRATION_VERSION_READ_ATTEMPTS = 3;

type MigrationVersionRead =
  | { readonly value: number | null }
  | { readonly failure: "missing" | "unreadable" | "locked" };

function readMigrationVersionOnce(db: Database): MigrationVersionRead {
  try {
    const row = queryOne<{ v: number | null }>(db, "SELECT MAX(version) AS v FROM _migrations");
    if (row === null || row.v === null || row.v === undefined) return { value: null };
    // A corrupt/non-numeric version flows through as NaN so the compatibility
    // check fails closed ("could not be compared") instead of treating the DB
    // as fresh.
    return { value: Number(row.v) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table:\s*(?:main\.)?_migrations\b/i.test(message)) return { failure: "missing" };
    if (TRANSIENT_DB_READ_ERROR.test(message)) return { failure: "locked" };
    return { failure: "unreadable" };
  }
}

function readMaxAppliedMigrationVersion(
  db: Database,
  attempts: number = MIGRATION_VERSION_READ_ATTEMPTS,
): number | null {
  for (let attempt = 1; ; attempt += 1) {
    const read = readMigrationVersionOnce(db);
    if ("value" in read) return read.value;
    if (read.failure === "missing") return null;
    if (read.failure === "unreadable") return Number.NaN;
    // A locked database is contended, not migrated by a newer binary: retry
    // (busy_timeout does the waiting), then report a distinct busy error so
    // the caller retries instead of upgrading.
    if (attempt < attempts) continue;
    throw new DatabaseBusyError({
      message:
        "Database is busy: another Prism process held a SQLite lock past the retry budget. " +
        "This is lock contention, not a schema mismatch — stop the other process or retry.",
    });
  }
}

/**
 * Highest applied migration version; `null` only for a fresh/pre-migration
 * database. An unreadable version fails closed here so pending migrations can
 * never run without the pre-migration snapshot gate.
 */
export function appliedMigrationVersion(db: Database): number | null {
  const version = readMaxAppliedMigrationVersion(db);
  if (version === null) return null;
  if (!Number.isFinite(version)) {
    throw new Error(
      "Database migration version could not be read; refusing to apply migrations without a restore point.",
    );
  }
  return version;
}

export function databaseSchemaMismatchError(
  db: Database,
  attempts: number = MIGRATION_VERSION_READ_ATTEMPTS,
): SchemaVersionMismatchError | null {
  return dbSchemaCompatibilityError(
    readMaxAppliedMigrationVersion(db, attempts),
    MAX_SUPPORTED_DB_MIGRATION_VERSION,
  );
}

export function assertCompatibleDatabaseSchema(
  db: Database,
): Effect.Effect<void, SchemaVersionMismatchError> {
  return assertCompatibleDbSchemaVersion(
    readMaxAppliedMigrationVersion(db),
    MAX_SUPPORTED_DB_MIGRATION_VERSION,
  );
}

/**
 * Index-usable half-open bounds for a metadata key prefix scan. SQLite's LIKE
 * optimization only applies to a NOCASE index, so `key LIKE 'prefix%'` scans
 * the whole BINARY primary-key index; `key >= lower AND key < upper` seeks it
 * and returns the same rows for a lowercase prefix constant. The upper bound
 * increments the prefix's last byte (`:` → `;`), so the range holds exactly
 * the strings that start with `prefix`.
 */
export function metadataPrefixRange(prefix: string) {
  const lastByte = prefix.charCodeAt(prefix.length - 1);
  const lower = prefix;
  const upper = `${prefix.slice(0, -1)}${String.fromCharCode(lastByte + 1)}`;
  return { lower, upper } as const;
}

/** Chunked retention pruning: bounded transactions keep WAL/RAM flat on small hosts. */
const RETENTION_DELETE_CHUNK_SIZE = 2000;
/**
 * Backlog-drain budget per prune call. The old fixed 5-chunk cap (10k rows)
 * fell permanently behind 60k-173k snapshot writes/day; the daily prune now
 * keeps deleting chunks until the backlog is gone, bounded by BOTH a row
 * budget and a wall-clock budget so a large first run cannot block the cycle
 * or spike the WAL. Remaining rows drain on the next daily tick.
 */
export const RETENTION_PRUNE_ROW_BUDGET = 100_000;
const RETENTION_PRUNE_TIME_BUDGET_MS = 1_500;

/** Hard lifetime cap for vec_memory rows: legacy rows beyond category TTLs are still reclaimed. */
export const VEC_MEMORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Hard table row cap for vec_memory (~7.5 MB at 384-dim embeddings + text). */
export const VEC_MEMORY_MAX_ROWS = 5000;
export const VEC_MEMORY_PRUNE_CHUNK_SIZE = 1000;
export const VEC_MEMORY_PRUNE_MAX_CHUNKS = 5;

export function deleteChunkedByRowid(
  db: Database,
  table: string,
  whereSql: string,
  params: ReadonlyArray<SQLQueryBindings>,
  chunkSize = RETENTION_DELETE_CHUNK_SIZE,
  rowBudget = RETENTION_PRUNE_ROW_BUDGET,
  timeBudgetMs = RETENTION_PRUNE_TIME_BUDGET_MS,
): number {
  let total = 0;
  const startedAt = Date.now();
  while (total < rowBudget) {
    const changes = runOne(
      db,
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${whereSql} LIMIT ?)`,
      ...params,
      chunkSize,
    );
    total += changes;
    if (changes < chunkSize) break;
    if (Date.now() - startedAt >= timeBudgetMs) break;
  }
  return total;
}

export function isVecMemoryMissingError(e: Error): boolean {
  return e.message.includes("no such table: vec_memory");
}

export function hasTable(db: Database, name: string): boolean {
  // SAFETY: `sqlite_master` returns one row when the table exists.
  const row = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { "1": number } | null;
  return !!row;
}

export function hasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows always carry a `name` column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return rows.some((r) => r.name === column);
}

/**
 * Partial index for close-reason reports that select EXIT events in a time
 * window (`WHERE event = 'EXIT' AND created_at >= ?`): the append-only event
 * log otherwise scans in full. Guarded per column — an index is an
 * optimisation, never a reason to abort the migration chain on a legacy-shaped
 * table.
 */
export function ensurePositionEventsExitTimeIndex(db: Database): void {
  if (
    !hasColumn(db, "position_events", "created_at") ||
    !hasColumn(db, "position_events", "event")
  ) {
    return;
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_position_events_exit_time
             ON position_events(created_at)
             WHERE event = 'EXIT'`);
}

/**
 * Mirror the highest applied migration into SQLite's `user_version` header so
 * a foreign reader can detect the schema contract with one `PRAGMA
 * user_version` read (see `docs/schema-contract.md`). Runs on every open, so a
 * database created before this contract existed picks up the version too.
 */
export function syncSchemaContractVersion(db: Database): void {
  // SAFETY: aggregate over the bookkeeping table always returns one `v` row.
  const row = db.query("SELECT MAX(version) as v FROM _migrations").get() as {
    v: number | null;
  } | null;
  const version = Number(row?.v ?? 0);
  if (!Number.isInteger(version) || version < 0) return;
  // PRAGMA values cannot be bound; the interpolated value is a validated
  // non-negative integer from the migration ledger.
  db.exec(`PRAGMA user_version = ${version}`);
}

export function serializeJson<T>(value: T): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/** Numeric column with a fallback for NULL/absent — mirrors `Number(row.x ?? fallback)`. */
export function numberColumn(value: SqlValue | undefined, fallback: number): number {
  return Number(value ?? fallback);
}

/** Nullable numeric column — NULL/absent stays null, anything else is Number(). */
export function nullableNumberColumn(value: SqlValue | undefined): number | null {
  return value != null ? Number(value) : null;
}

/** Text column with a fallback for NULL/absent — mirrors `String(row.x ?? fallback)`. */
export function textColumn(value: SqlValue | undefined, fallback: string): string {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return String((value ?? fallback) as unknown);
}

/** Nullable text column — NULL/absent stays null, anything else is String(). */
export function nullableTextColumn(value: SqlValue | undefined): string | null {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return value != null ? String(value as unknown) : null;
}

/** Text column kept only when truthy ("" collapses to null) — the legacy
 *  position_pubkey read, shared with position-event rows. */
export function presentTextColumn(value: SqlValue | undefined): string | null {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return value ? String(value as unknown) : null;
}

/** Nullable 0/1 boolean column — NULL/absent stays null, nonzero is true. */
export function nullableBooleanColumn(value: SqlValue | undefined): boolean | null {
  return value != null ? value !== 0 : null;
}

/** Write-side null normalizer: undefined → null (keeps writers branch-free). */
export function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/** Write-side boolean column: null stays null, else 1/0. */
export function writeBooleanColumn(value: boolean | null | undefined): number | null {
  if (value == null) return null;
  return value ? 1 : 0;
}

/**
 * Narrow a stored venue id to the registry union. Absent/NULL/empty is a
 * legacy row and reads as "meteora-dlmm" (the historical sole venue); any
 * unrecognized stored value fails closed instead of pretending to be DLMM.
 */
/** Narrow a stored chain id to the known chain tags; legacy/NULL reads as "solana". */
export function parseVenueChainId(value: SqlValue | undefined): VenueChainId {
  if (value === "solana" || value === "robinhood") return value;
  return "solana";
}

export function parseVenueId(value: SqlValue | undefined): VenueId {
  if (value == null || value === "") return "meteora-dlmm";
  switch (value) {
    case "meteora-dlmm":
    case "meteora-damm-v2":
    case "raydium-amm-v4":
    case "raydium-cpmm":
    case "raydium-clmm":
    case "orca-whirlpool":
    case "robinhood-evm":
      return value;
    default:
      throw new Error(`Unknown venue id in database: ${String(value)}`);
  }
}

export function parseRaydiumVenue(value: SqlValue | undefined): RaydiumVenue {
  // SAFETY: every row is written from a validated RaydiumPoolSnapshot venue;
  // legacy/malformed values cannot reach this dedicated table.
  return String(value ?? "raydium-clmm") as RaydiumVenue;
}

/** Contract-error construction stays at the composition boundary (db-service)
 *  so domain stores never import the services/errors hub. */
type ContractErrorEntity = "token_candidate" | "execution_operation" | "settlement_job";
type ContractErrorField = "state" | "operation_type" | "status" | "destination_asset";
export interface ContractErrorInput {
  readonly entity: ContractErrorEntity;
  readonly field: ContractErrorField;
  readonly value: string;
}
export type ContractErrorFactory = (input: ContractErrorInput) => Error;
