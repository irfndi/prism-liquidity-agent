import type { Database } from "bun:sqlite";
import { createLogger } from "../logger.js";
import { hasTable } from "./context.js";

const logger = createLogger("db");
const BACKFILL_PENDING_KEY = "vec_memory_keys_backfill_pending";

// Real (non-virtual) shadow index over vec0's auxiliary columns. vec0 has no
// secondary indexes, so dedupe / warning-window / expiry queries against
// vec_memory scan every row including the 384-float embedding. Every vec_memory
// INSERT/DELETE maintains this table in the same transaction; the migration
// backfills existing rows and records a pending flag if vec0 is unavailable so
// the backfill can be retried before key-based reads are enabled.
const VEC_MEMORY_KEYS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS vec_memory_keys (
    rowid INTEGER PRIMARY KEY,
    category TEXT,
    pool_address TEXT,
    content TEXT,
    expiresAt INTEGER,
    createdAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_vec_memory_keys_dedupe
    ON vec_memory_keys(category, pool_address, content);
  CREATE INDEX IF NOT EXISTS idx_vec_memory_keys_expires
    ON vec_memory_keys(expiresAt);
  CREATE INDEX IF NOT EXISTS idx_vec_memory_keys_created
    ON vec_memory_keys(createdAt);
  CREATE INDEX IF NOT EXISTS idx_vec_memory_keys_warning
    ON vec_memory_keys(category, pool_address, createdAt);
`;

function vecMemoryQueryable(db: Database): boolean {
  if (!hasTable(db, "vec_memory")) return false;
  try {
    db.query("SELECT 1 FROM vec_memory LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

function isBackfillPending(db: Database): boolean {
  try {
    // SAFETY: metadata.value is a TEXT column; the query selects only that column.
    const row = db.query("SELECT value FROM metadata WHERE key = ?").get(BACKFILL_PENDING_KEY) as {
      value?: string;
    } | null;
    return row?.value === "1";
  } catch {
    return false;
  }
}

function setBackfillPending(db: Database, pending: boolean): void {
  try {
    if (pending) {
      db.query("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, '1', ?)").run(
        BACKFILL_PENDING_KEY,
        Date.now(),
      );
    } else {
      db.query("DELETE FROM metadata WHERE key = ?").run(BACKFILL_PENDING_KEY);
    }
  } catch {
    // Metadata may be absent on a hand-rolled legacy fixture; the retry path
    // also checks the vec/key row counts below.
  }
}

/** Clear and rebuild the shadow from vec_memory in one transaction. */
export function rebuildVecMemoryKeys(db: Database): boolean {
  if (!hasTable(db, "vec_memory_keys")) return false;
  try {
    if (!vecMemoryQueryable(db)) {
      setBackfillPending(db, true);
      return false;
    }
    db.transaction(() => {
      db.exec("DELETE FROM vec_memory_keys;");
      db.exec(`
        INSERT OR REPLACE INTO vec_memory_keys (rowid, category, pool_address, content, expiresAt, createdAt)
        SELECT rowid, category, pool_address, content, expiresAt, createdAt FROM vec_memory;
      `);
      setBackfillPending(db, false);
    })();
    return true;
  } catch (e) {
    logger.warn("vec_memory_keys backfill failed", {
      error: e instanceof Error ? e.message : String(e),
    });
    setBackfillPending(db, true);
    return false;
  }
}

export function ensureVecMemoryKeysIndex(db: Database): void {
  db.exec(VEC_MEMORY_KEYS_TABLE_SQL);
  if (!rebuildVecMemoryKeys(db)) setBackfillPending(db, true);
}

function shadowCountsMatch(db: Database): boolean {
  // SAFETY: COUNT(*) returns one numeric row from each table.
  const vec = db.query("SELECT COUNT(*) AS n FROM vec_memory").get() as { n?: number } | null;
  // SAFETY: COUNT(*) returns one numeric row from each table.
  const keys = db.query("SELECT COUNT(*) AS n FROM vec_memory_keys").get() as {
    n?: number;
  } | null;
  return Number(vec?.n ?? 0) === Number(keys?.n ?? 0);
}

/**
 * Retry an incomplete backfill before key-based reads/writes. Returns true only
 * when the shadow is known to be a faithful copy of vec_memory. A row-count
 * divergence means another writer (e.g. a pre-v57 binary during an overlap
 * window) mutated vec_memory without maintaining the shadow, so rebuild it.
 */
export function ensureVecMemoryKeysReady(db: Database): boolean {
  try {
    if (!hasTable(db, "vec_memory_keys")) {
      ensureVecMemoryKeysIndex(db);
      return !isBackfillPending(db);
    }
    if (isBackfillPending(db)) return rebuildVecMemoryKeys(db);
    if (!vecMemoryQueryable(db)) return true;
    if (shadowCountsMatch(db)) return true;
    logger.warn("vec_memory_keys row count diverged from vec_memory; rebuilding shadow");
    return rebuildVecMemoryKeys(db);
  } catch (e) {
    logger.warn("vec_memory_keys readiness check failed", {
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}
