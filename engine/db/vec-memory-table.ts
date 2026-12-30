// vec0 auxiliary columns accept TEXT, INTEGER, DOUBLE and BLOB only — a REAL
// column fails construction with a misleading "chunk_size must be a non-zero
// positive integer" error, silently leaving the table uncreated.
export const VEC_MEMORY_TABLE_SQL = `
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
