import type { Database } from "bun:sqlite";
import { createLogger } from "../logger.js";
import { hasTable } from "./context.js";

const logger = createLogger("db");

// Real (non-virtual) shadow index over vec0's auxiliary columns. vec0 has no
// secondary indexes, so dedupe / warning-window / expiry queries against
// vec_memory scan every row including the 384-float embedding. Every vec_memory
// INSERT/DELETE maintains this table in the same transaction; the migration
// backfills existing rows once.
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

export function ensureVecMemoryKeysIndex(db: Database): void {
  db.exec(VEC_MEMORY_KEYS_TABLE_SQL);
  try {
    if (!vecMemoryQueryable(db)) return;
    db.exec(`
      INSERT OR REPLACE INTO vec_memory_keys (rowid, category, pool_address, content, expiresAt, createdAt)
      SELECT rowid, category, pool_address, content, expiresAt, createdAt FROM vec_memory;
    `);
  } catch (e) {
    logger.warn("vec_memory_keys backfill failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
