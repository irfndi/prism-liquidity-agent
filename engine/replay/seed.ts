/**
 * DB state capture/restore for cycle replay.
 *
 * A cycle's decisions depend on persisted state as much as on chain state:
 * open positions, the paper cash ledger, cooldowns, evolved thresholds, the
 * previous cycle's snapshots (TVL velocity), candidates, the proposal queue and
 * the audit rows the agent-state snapshot reads. Rather than re-deriving each
 * of those through a typed model (which silently drops a column the day one is
 * added), the seed is a schema-driven row dump of a bounded table list: capture
 * runs `SELECT *` and restore inserts the same rows by column name, so a new
 * ALTERed column flows through without touching this module.
 */
import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { attachVecExtension, createDatabase } from "../db.js";
import { rebuildVecMemoryKeys } from "../db/vec-memory-keys.js";
import {
  decodeCaptured,
  encodeCaptured,
  type Captured,
  type CycleFixtureSeed,
  type DecodedValue,
  type RecordedRow,
} from "./cycle-fixture.js";

/**
 * Tables a cycle reads. `audit` and `pool_snapshots` are row-capped: only the
 * most recent rows are read (audit summaries for the agent-state snapshot,
 * snapshots for velocity), so older history cannot change a decision but would
 * bloat the fixture.
 */
const SEED_TABLES: ReadonlyArray<readonly [table: string, rowLimit: number]> = [
  // Ledger and keyed decision state are uncapped (0): startup sums realized PnL
  // across closed positions and reconstructs open-position costs from events,
  // and reads thresholds/cooldowns/watermarks by key. A row cap here would give
  // replay a different starting state than the capture ran against.
  ["positions", 0],
  ["position_events", 0],
  ["metadata", 0],
  ["pool_cooldowns", 0],
  ["blacklists", 0],
  ["wallet_safety_pauses", 0],
  ["systemone_budget_reservations", 0],
  // Venue paper books: each enabled lane's refresh reads its own table, so a
  // replay that started these empty would diverge without failing the compare.
  ["raydium_paper_positions", 0],
  ["orca_paper_positions", 0],
  ["dlmm_pro_paper_positions", 0],
  // Observation history: the newest window is what the cycle prices against.
  ["pool_snapshots", 1_000],
  ["token_candidates", 500],
  ["signal_snapshots", 500],
  ["fee_claims", 500],
  ["proposals", 500],
  ["execution_operations", 500],
  ["settlement_jobs", 500],
  ["systemone_verdicts", 500],
  ["agent_feedback", 500],
  ["audit", 100],
  ["vec_memory", 500],
];

/**
 * Positions are captured by an explicit pair of queries rather than the generic
 * row cap: open rows are live exposure the cycle prices, exits and sizes
 * against, so every one is kept, while only recent CLOSED history rides along.
 * Rows are deduped by `rowid` — deduping by pool address would drop a second
 * position on the same pool.
 */
function dumpPositions(db: Database): ReadonlyArray<RecordedRow> | null {
  try {
    // SAFETY: `rowid AS __seed_rowid, *` yields this table's own columns plus
    // the row identity; the whole table is kept because start-up reconstructs
    // paper cash from every closed row and hydrates every open one.
    const merged = db
      .query("SELECT rowid AS __seed_rowid, * FROM positions ORDER BY rowid ASC")
      .all() as Array<Record<string, SqliteValue>>;
    return merged.map((row) => {
      const encoded: Record<string, Captured> = {};
      for (const [column, value] of Object.entries(row)) {
        if (column === "__seed_rowid" || value === undefined) continue;
        encoded[column] = encodeCaptured(value);
      }
      return encoded;
    });
  } catch {
    // A schema without the close columns has no closed history to cap either.
    return null;
  }
}

/** Read one table, or null when the handle cannot read it (e.g. a virtual table). */
function readTable(
  db: Database,
  ordered: boolean,
  table: string,
  limit: number,
): Array<Record<string, SqliteValue>> | null {
  try {
    const sql = ordered
      ? `SELECT * FROM "${table}" ORDER BY rowid ${limit > 0 ? `DESC LIMIT ${limit}` : "ASC"}`
      : `SELECT * FROM "${table}"${limit > 0 ? ` LIMIT ${limit}` : ""}`;
    // SAFETY: `SELECT *` yields row objects keyed by this table's own columns.
    return db.query(sql).all() as Array<Record<string, SqliteValue>>;
  } catch {
    return null;
  }
}

/** Raw SQLite value types a dumped row can carry. */
type SqliteValue = string | number | bigint | Uint8Array | null;

function tableExists(db: Database, table: string): boolean {
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  // SAFETY: the SELECT aliases one integer column, so a returned row carries `present`.
  return (row as { present?: number } | null)?.present === 1;
}

function hasRowid(db: Database, table: string): boolean {
  try {
    db.query(`SELECT rowid FROM "${table}" LIMIT 1`).get();
    return true;
  } catch {
    return false;
  }
}

/** Dump the seed tables from a database file (read-only; missing DB = empty seed). */
// oxlint-disable-next-line complexity -- one pass per table with a table-specific row cap.
export function dumpSeed(dbPath: string): CycleFixtureSeed {
  const tables: Record<string, ReadonlyArray<Record<string, Captured>>> = {};
  if (!existsSync(dbPath)) return { tables };
  const db = new Database(dbPath, { readonly: true });
  try {
    // Vector memory is a virtual table: its rows are only readable with the
    // extension attached, and a machine without it simply has no recall rows.
    attachVecExtension(db);
    for (const [table, limit] of SEED_TABLES) {
      if (!tableExists(db, table)) continue;
      // Newest-first + reverse keeps the newest `limit` rows in insertion order.
      const ordered = hasRowid(db, table);
      const rows = readTable(db, ordered, table, limit);
      if (rows === null || rows.length === 0) continue;
      if (ordered && limit > 0) rows.reverse();
      tables[table] = rows.map((row) => {
        const encoded: Record<string, Captured> = {};
        for (const [column, value] of Object.entries(row)) {
          if (value === undefined) continue;
          encoded[column] = encodeCaptured(value);
        }
        return encoded;
      });
    }
    const positions = dumpPositions(db);
    if (positions !== null && positions.length > 0) tables.positions = positions;
  } finally {
    db.close();
  }
  return { tables };
}

/**
 * Remove a previous scratch metadata cache and its SQLite sidecars before
 * reseeding. A prior capture can leave target-only rows (for example an
 * advanced copy-signal watermark) that the source profile never carried;
 * seeding uses INSERT OR REPLACE and would otherwise preserve them.
 */
export function resetMetadataCache(targetDbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${targetDbPath}${suffix}`, { force: true });
  }
}

/**
 * Copy the source profile's `metadata` rows into a scratch database before the
 * capture layer is built. Services that keep a watermark there (the copy-signal
 * replay guard) would otherwise start from an empty table and accept envelopes
 * the real profile rejects.
 */
export function seedMetadataCache(sourceDbPath: string, targetDbPath: string): number {
  if (!existsSync(sourceDbPath)) return 0;
  let rows: Array<Record<string, SqliteValue>> = [];
  const source = new Database(sourceDbPath, { readonly: true });
  try {
    if (!tableExists(source, "metadata")) return 0;
    // SAFETY: `SELECT *` yields row objects keyed by the metadata table's columns.
    rows = source.query('SELECT * FROM "metadata"').all() as Array<Record<string, SqliteValue>>;
  } finally {
    source.close();
  }
  if (rows.length === 0) return 0;
  const target = createDatabase(targetDbPath);
  let inserted = 0;
  try {
    if (!tableExists(target, "metadata")) return 0;
    const insert = target.query(
      'INSERT OR REPLACE INTO "metadata" (key, value, updated_at) VALUES (?, ?, ?)',
    );
    for (const row of rows) {
      try {
        insert.run(row.key ?? null, row.value ?? null, row.updated_at ?? null);
        inserted += 1;
      } catch {
        // A metadata row whose columns this schema does not carry is not state.
      }
    }
  } finally {
    target.close();
  }
  return inserted;
}

/** SQLite has no boolean type: a decoded boolean becomes its 0/1 integer. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the argument is the codec's own decoded output, which has no narrower type.
function toSqliteValue(runtime: DecodedValue): SqliteValue {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- narrowing the codec's own decoded union.
  if (typeof runtime === "boolean") return runtime ? 1 : 0;
  // SAFETY: the codec's decoded union (string, number, bigint, bytes, null) is
  // exactly what SQLite accepts.
  return runtime as SqliteValue;
}

// oxlint-disable-next-line complexity -- one nested per-table/per-row insert pass with per-row schema tolerance.
export function restoreSeed(dbPath: string, seed: CycleFixtureSeed): number {
  const db = createDatabase(dbPath);
  let inserted = 0;
  try {
    for (const [table, rows] of Object.entries(seed.tables)) {
      if (!tableExists(db, table) || rows.length === 0) continue;
      for (const row of rows) {
        const decoded: Record<string, SqliteValue> = {};
        for (const [column, value] of Object.entries(row)) {
          const runtime = decodeCaptured(value);
          if (runtime === undefined) continue;
          decoded[column] = toSqliteValue(runtime);
        }
        const columns = Object.keys(decoded);
        if (columns.length === 0) continue;
        const sql = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
        try {
          db.query(sql).run(...columns.map((column) => decoded[column] ?? null));
          inserted += 1;
        } catch {
          // A column removed from the schema, or a duplicate key, must not stop
          // the replay: the row simply is not part of this schema's state.
        }
      }
    }
    if ((seed.tables.vec_memory?.length ?? 0) > 0) rebuildVecMemoryKeys(db);
  } finally {
    db.close();
  }
  return inserted;
}

/** Row counts per table, for the fixture header and the CLI report. */
export interface SeedRowCounts {
  readonly [table: string]: number;
}

export function seedRowCounts(seed: CycleFixtureSeed): SeedRowCounts {
  const counts: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed.tables)) counts[table] = rows.length;
  return counts;
}
