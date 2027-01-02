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
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { attachVecExtension, createDatabase } from "../db.js";
import { iterateRows } from "../db/context.js";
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
    const rows: RecordedRow[] = [];
    // SAFETY: `rowid AS __seed_rowid, *` yields this table's own columns plus
    // the row identity; the whole table is kept because start-up reconstructs
    // paper cash from every closed row and hydrates every open one.
    for (const row of iterateRows<Record<string, SqliteValue>>(
      db,
      "SELECT rowid AS __seed_rowid, * FROM positions ORDER BY rowid ASC",
    )) {
      const encoded: Record<string, Captured> = {};
      for (const [column, value] of Object.entries(row)) {
        if (column === "__seed_rowid" || value === undefined) continue;
        encoded[column] = encodeCaptured(value);
      }
      rows.push(encoded);
    }
    return rows;
  } catch {
    // A schema without the close columns has no closed history to cap either.
    return null;
  }
}

/**
 * Row order for a seed table. A capped table is selected newest-first inside a
 * subquery and re-sorted ascending in SQL, so streaming keeps the original
 * oldest-to-newest insertion order without holding a reversed copy.
 */
function tableSelectSql(ordered: boolean, table: string, limit: number): string {
  if (!ordered) return `SELECT * FROM "${table}"${limit > 0 ? ` LIMIT ${limit}` : ""}`;
  if (limit > 0) return `SELECT * FROM "${table}" ORDER BY rowid DESC LIMIT ${limit}`;
  return `SELECT * FROM "${table}" ORDER BY rowid ASC`;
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
      const ordered = hasRowid(db, table);
      const sql = tableSelectSql(ordered, table, limit);
      const encodedRows: Array<Record<string, Captured>> = [];
      try {
        for (const row of iterateRows<Record<string, SqliteValue>>(db, sql)) {
          const encoded: Record<string, Captured> = {};
          for (const [column, value] of Object.entries(row)) {
            if (value === undefined) continue;
            encoded[column] = encodeCaptured(value);
          }
          encodedRows.push(encoded);
        }
      } catch {
        // A handle that cannot read this table (e.g. a virtual table) simply
        // contributes no rows to the seed.
        continue;
      }
      if (encodedRows.length === 0) continue;
      // Newest-first selection reversed in place keeps the newest `limit` rows
      // in insertion order without a second array.
      if (limit > 0 && ordered) encodedRows.reverse();
      tables[table] = encodedRows;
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
  const source = new Database(sourceDbPath, { readonly: true });
  let target: Database | null = null;
  let inserted = 0;
  try {
    if (!tableExists(source, "metadata")) return 0;
    target = createDatabase(targetDbPath);
    if (!tableExists(target, "metadata")) return 0;
    const insert = target.query(
      'INSERT OR REPLACE INTO "metadata" (key, value, updated_at) VALUES (?, ?, ?)',
    );
    // Stream the source rows straight into the target so the cache copy never
    // materializes the whole metadata table on the replay heap.
    for (const row of iterateRows<Record<string, SqliteValue>>(
      source,
      'SELECT * FROM "metadata"',
    )) {
      try {
        insert.run(row.key ?? null, row.value ?? null, row.updated_at ?? null);
        inserted += 1;
      } catch {
        // A metadata row whose columns this schema does not carry is not state.
      }
    }
    return inserted;
  } finally {
    target?.close();
    source.close();
  }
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
  // Row shapes repeat within a table; reuse one prepared insert per column set
  // instead of compiling a statement per row.
  const inserts = new Map<string, Statement<unknown, SQLQueryBindings[]>>();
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
        let insert = inserts.get(sql);
        if (insert === undefined) {
          insert = db.prepare(sql);
          inserts.set(sql, insert);
        }
        try {
          insert.run(...columns.map((column) => decoded[column] ?? null));
          inserted += 1;
        } catch {
          // A column removed from the schema, or a duplicate key, must not stop
          // the replay: the row simply is not part of this schema's state.
        }
      }
    }
    if ((seed.tables.vec_memory?.length ?? 0) > 0) rebuildVecMemoryKeys(db);
  } finally {
    for (const insert of inserts.values()) {
      try {
        insert.finalize();
      } catch {
        // Connection close finalizes any statement that is already done.
      }
    }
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
