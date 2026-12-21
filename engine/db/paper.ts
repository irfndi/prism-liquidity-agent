import { existsSync } from "node:fs";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import type {
  DlmmProPaperPositionRecord,
  OrcaPaperPositionRecord,
  RaydiumPaperPositionRecord,
} from "../types.js";
import {
  DbRow,
  deleteChunkedByRowid,
  nullableNumberColumn,
  nullableTextColumn,
  numberColumn,
  orNull,
  parseRaydiumVenue,
  queryAll,
  queryOne,
  runOne,
  textColumn,
  tryDb,
} from "./context.js";

const RAYDIUM_PAPER_RESET_GENERATION_KEY = "raydium_paper_reset_generation";
const ORCA_PAPER_RESET_GENERATION_KEY = "orca_paper_reset_generation";
const DLMM_PRO_PAPER_RESET_GENERATION_KEY = "dlmm_pro_paper_reset_generation";
const VENUE_PAPER_POSITION_TABLES = [
  "raydium_paper_positions",
  "orca_paper_positions",
  "dlmm_pro_paper_positions",
] as const;

function parseResetGeneration(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function readResetGeneration(db: Database, key: string): number {
  const row = queryOne<{ value: string }>(db, "SELECT value FROM metadata WHERE key = ?", key);
  return parseResetGeneration(row?.value);
}

function bumpResetGeneration(db: Database, key: string): void {
  const nextGeneration = readResetGeneration(db, key) + 1;
  runOne(
    db,
    "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
    key,
    String(nextGeneration),
    Date.now(),
  );
}

function savePaperPositionIfResetGeneration<T>(
  db: Database,
  position: T,
  expectedGeneration: number,
  generationKey: string,
  upsert: (db: Database, position: T) => void,
): boolean {
  let saved = false;
  db.transaction(() => {
    if (
      !Number.isSafeInteger(expectedGeneration) ||
      expectedGeneration < 0 ||
      readResetGeneration(db, generationKey) !== expectedGeneration
    ) {
      return;
    }
    upsert(db, position);
    saved = true;
  })();
  return saved;
}

function rowToRaydiumPaperPosition(row: DbRow): RaydiumPaperPositionRecord {
  return {
    positionId: textColumn(row.position_id, ""),
    poolAddress: textColumn(row.pool_address, ""),
    venue: parseRaydiumVenue(row.venue),
    pairName: textColumn(row.pair_name, ""),
    tokenAMint: textColumn(row.token_a_mint, ""),
    tokenASymbol: textColumn(row.token_a_symbol, ""),
    tokenADecimals: numberColumn(row.token_a_decimals, 0),
    tokenBMint: textColumn(row.token_b_mint, ""),
    tokenBSymbol: textColumn(row.token_b_symbol, ""),
    tokenBDecimals: numberColumn(row.token_b_decimals, 0),
    entryPriceNative: numberColumn(row.entry_price_native, 0),
    entryQuotePriceUsd: nullableNumberColumn(row.entry_quote_price_usd),
    lowerPrice: numberColumn(row.lower_price, 0),
    upperPrice: numberColumn(row.upper_price, 0),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    cumulativeFeesUsd: numberColumn(row.cumulative_fees_usd, 0),
    entryFeeAprPct: nullableNumberColumn(row.entry_fee_apr_pct),
    entryTvlUsd: numberColumn(row.entry_tvl_usd, 0),
    entryFeeRate: nullableNumberColumn(row.entry_fee_rate),
    entryPoolAgeHours: nullableNumberColumn(row.entry_pool_age_hours),
    openedAt: numberColumn(row.opened_at, 0),
    lastAccruedAt: numberColumn(row.last_accrued_at, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    closeReason: nullableTextColumn(row.close_reason),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
  };
}

function rowToOrcaPaperPosition(row: DbRow): OrcaPaperPositionRecord {
  return {
    positionId: textColumn(row.position_id, ""),
    poolAddress: textColumn(row.pool_address, ""),
    venue: "orca-whirlpool",
    pairName: textColumn(row.pair_name, ""),
    tokenXMint: textColumn(row.token_x_mint, ""),
    tokenXSymbol: nullableTextColumn(row.token_x_symbol),
    tokenXDecimals: nullableNumberColumn(row.token_x_decimals),
    tokenYMint: textColumn(row.token_y_mint, ""),
    tokenYSymbol: nullableTextColumn(row.token_y_symbol),
    tokenYDecimals: nullableNumberColumn(row.token_y_decimals),
    entryPriceNative: numberColumn(row.entry_price_native, 0),
    entryQuotePriceUsd: nullableNumberColumn(row.entry_quote_price_usd),
    entryTick: nullableNumberColumn(row.entry_tick),
    lowerTick: nullableNumberColumn(row.lower_tick),
    upperTick: nullableNumberColumn(row.upper_tick),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    lowerPrice: numberColumn(row.lower_price, 0),
    upperPrice: numberColumn(row.upper_price, 0),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    cumulativeFeesUsd: numberColumn(row.cumulative_fees_usd, 0),
    entryFeeAprPct: nullableNumberColumn(row.entry_fee_apr_pct),
    entryTvlUsd: numberColumn(row.entry_tvl_usd, 0),
    entryFeeRatePpm: nullableNumberColumn(row.entry_fee_rate_ppm),
    entryPoolAgeHours: nullableNumberColumn(row.entry_pool_age_hours),
    openedAt: numberColumn(row.opened_at, 0),
    lastAccruedAt: numberColumn(row.last_accrued_at, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    closeReason: nullableTextColumn(row.close_reason),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
  };
}

function rowToDlmmProPaperPosition(row: DbRow): DlmmProPaperPositionRecord {
  return {
    positionId: textColumn(row.position_id, ""),
    poolAddress: textColumn(row.pool_address, ""),
    venue: "meteora-dlmm-pro",
    pairName: textColumn(row.pair_name, ""),
    tokenXMint: textColumn(row.token_x_mint, ""),
    tokenXSymbol: nullableTextColumn(row.token_x_symbol),
    tokenXDecimals: nullableNumberColumn(row.token_x_decimals),
    tokenYMint: textColumn(row.token_y_mint, ""),
    tokenYSymbol: nullableTextColumn(row.token_y_symbol),
    tokenYDecimals: nullableNumberColumn(row.token_y_decimals),
    entryPriceNative: numberColumn(row.entry_price_native, 0),
    entryQuotePriceUsd: nullableNumberColumn(row.entry_quote_price_usd),
    entryTick: nullableNumberColumn(row.entry_tick),
    lowerTick: nullableNumberColumn(row.lower_tick),
    upperTick: nullableNumberColumn(row.upper_tick),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    lowerPrice: numberColumn(row.lower_price, 0),
    upperPrice: numberColumn(row.upper_price, 0),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    cumulativeFeesUsd: numberColumn(row.cumulative_fees_usd, 0),
    entryFeeAprPct: nullableNumberColumn(row.entry_fee_apr_pct),
    entryTvlUsd: numberColumn(row.entry_tvl_usd, 0),
    entryFeeRatePpm: nullableNumberColumn(row.entry_fee_rate_ppm),
    entryPoolAgeHours: nullableNumberColumn(row.entry_pool_age_hours),
    openedAt: numberColumn(row.opened_at, 0),
    lastAccruedAt: numberColumn(row.last_accrued_at, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    closeReason: nullableTextColumn(row.close_reason),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
  };
}

/**
 * Read the paper-only Orca book directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. A missing table
 * (pre-v44 database) returns [].
 */
export function readOrcaPaperBookReadOnly(dbPath: string): ReadonlyArray<OrcaPaperPositionRecord> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orca_paper_positions'",
    );
    if (table === null) return [];
    const rows = queryAll<DbRow>(
      db,
      "SELECT * FROM orca_paper_positions ORDER BY opened_at DESC, position_id ASC",
    );
    return rows.map(rowToOrcaPaperPosition);
  } finally {
    db.close();
  }
}

/**
 * Read the paper-only Raydium book directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. A missing table
 * (pre-v43 database) returns [].
 */
export function readRaydiumPaperBookReadOnly(
  dbPath: string,
): ReadonlyArray<RaydiumPaperPositionRecord> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raydium_paper_positions'",
    );
    if (table === null) return [];
    const rows = queryAll<DbRow>(
      db,
      "SELECT * FROM raydium_paper_positions ORDER BY opened_at DESC, position_id ASC",
    );
    return rows.map(rowToRaydiumPaperPosition);
  } finally {
    db.close();
  }
}

/**
 * Read the paper-only Meteora DLMM Pro book directly from an existing SQLite
 * file WITHOUT migrations, WAL switching, chmod, or any write. A missing
 * table (pre-v49 database) returns [].
 */
export function readDlmmProPaperBookReadOnly(
  dbPath: string,
): ReadonlyArray<DlmmProPaperPositionRecord> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dlmm_pro_paper_positions'",
    );
    if (table === null) return [];
    const rows = queryAll<DbRow>(
      db,
      "SELECT * FROM dlmm_pro_paper_positions ORDER BY opened_at DESC, position_id ASC",
    );
    return rows.map(rowToDlmmProPaperPosition);
  } finally {
    db.close();
  }
}

function resetPaperBook(dbPath: string, table: string, generationKey: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const existing = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      table,
    );
    if (existing === null) return 0;
    return db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const deleted = db.run(`DELETE FROM ${table}`).changes;
      bumpResetGeneration(db, generationKey);
      return Number(deleted);
    })();
  } finally {
    db.close();
  }
}

/**
 * Clear the isolated paper-only Raydium CLMM book. Never creates a missing DB
 * (returns 0), never touches any other table, and returns rows deleted.
 * Deletion and the reset-generation bump are atomic in one SQLite transaction
 * so an in-flight refresh can detect the reset and abort stale writes.
 */
export function resetRaydiumPaperBook(dbPath: string): number {
  return resetPaperBook(dbPath, "raydium_paper_positions", RAYDIUM_PAPER_RESET_GENERATION_KEY);
}

/**
 * Clear the isolated paper-only Orca Whirlpool book. Never creates a missing DB
 * (returns 0), never touches any other table, and returns rows deleted.
 * Deletion and the reset-generation bump are atomic in one SQLite transaction
 * so an in-flight refresh can detect the reset and abort stale writes.
 */
export function resetOrcaPaperBook(dbPath: string): number {
  return resetPaperBook(dbPath, "orca_paper_positions", ORCA_PAPER_RESET_GENERATION_KEY);
}

/**
 * Clear the isolated paper-only DLMM Pro book. Never creates a missing DB
 * (returns 0), never touches any other table, and returns rows deleted.
 * Deletion and the reset-generation bump are atomic in one SQLite transaction
 * so an in-flight refresh can detect the reset and abort stale writes.
 */
export function resetDlmmProPaperBook(dbPath: string): number {
  return resetPaperBook(dbPath, "dlmm_pro_paper_positions", DLMM_PRO_PAPER_RESET_GENERATION_KEY);
}

function upsertRaydiumPaperPosition(db: Database, position: RaydiumPaperPositionRecord): void {
  runOne(
    db,
    `INSERT INTO raydium_paper_positions (
          position_id, pool_address, venue, pair_name,
          token_a_mint, token_a_symbol, token_a_decimals,
          token_b_mint, token_b_symbol, token_b_decimals,
          entry_price_native, entry_quote_price_usd, lower_price, upper_price,
          deposited_usd, current_value_usd, cumulative_fees_usd,
          entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate, entry_pool_age_hours,
          opened_at, last_accrued_at, closed_at, close_reason, realized_pnl_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(position_id) DO UPDATE SET
          pool_address = excluded.pool_address,
          venue = excluded.venue,
          pair_name = excluded.pair_name,
          token_a_mint = excluded.token_a_mint,
          token_a_symbol = excluded.token_a_symbol,
          token_a_decimals = excluded.token_a_decimals,
          token_b_mint = excluded.token_b_mint,
          token_b_symbol = excluded.token_b_symbol,
          token_b_decimals = excluded.token_b_decimals,
          entry_price_native = excluded.entry_price_native,
          entry_quote_price_usd = excluded.entry_quote_price_usd,
          lower_price = excluded.lower_price,
          upper_price = excluded.upper_price,
          deposited_usd = excluded.deposited_usd,
          current_value_usd = excluded.current_value_usd,
          cumulative_fees_usd = excluded.cumulative_fees_usd,
          entry_fee_apr_pct = excluded.entry_fee_apr_pct,
          entry_tvl_usd = excluded.entry_tvl_usd,
          entry_fee_rate = excluded.entry_fee_rate,
          entry_pool_age_hours = excluded.entry_pool_age_hours,
          opened_at = excluded.opened_at,
          last_accrued_at = excluded.last_accrued_at,
          closed_at = excluded.closed_at,
          close_reason = excluded.close_reason,
          realized_pnl_usd = excluded.realized_pnl_usd`,
    position.positionId,
    position.poolAddress,
    position.venue,
    position.pairName,
    position.tokenAMint,
    position.tokenASymbol,
    position.tokenADecimals,
    position.tokenBMint,
    position.tokenBSymbol,
    position.tokenBDecimals,
    position.entryPriceNative,
    orNull(position.entryQuotePriceUsd),
    position.lowerPrice,
    position.upperPrice,
    position.depositedUsd,
    position.currentValueUsd,
    position.cumulativeFeesUsd,
    orNull(position.entryFeeAprPct),
    position.entryTvlUsd,
    orNull(position.entryFeeRate),
    orNull(position.entryPoolAgeHours),
    position.openedAt,
    position.lastAccruedAt,
    orNull(position.closedAt),
    orNull(position.closeReason),
    orNull(position.realizedPnlUsd),
  );
}

function upsertOrcaPaperPosition(db: Database, position: OrcaPaperPositionRecord): void {
  runOne(
    db,
    `INSERT INTO orca_paper_positions (
          position_id, pool_address, venue, pair_name,
          token_x_mint, token_x_symbol, token_x_decimals,
          token_y_mint, token_y_symbol, token_y_decimals,
          entry_price_native, entry_quote_price_usd,
          entry_tick, lower_tick, upper_tick, tick_spacing,
          lower_price, upper_price,
          deposited_usd, current_value_usd, cumulative_fees_usd,
          entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate_ppm, entry_pool_age_hours,
          opened_at, last_accrued_at, closed_at, close_reason, realized_pnl_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(position_id) DO UPDATE SET
          pool_address = excluded.pool_address,
          venue = excluded.venue,
          pair_name = excluded.pair_name,
          token_x_mint = excluded.token_x_mint,
          token_x_symbol = excluded.token_x_symbol,
          token_x_decimals = excluded.token_x_decimals,
          token_y_mint = excluded.token_y_mint,
          token_y_symbol = excluded.token_y_symbol,
          token_y_decimals = excluded.token_y_decimals,
          entry_price_native = excluded.entry_price_native,
          entry_quote_price_usd = excluded.entry_quote_price_usd,
          entry_tick = excluded.entry_tick,
          lower_tick = excluded.lower_tick,
          upper_tick = excluded.upper_tick,
          tick_spacing = excluded.tick_spacing,
          lower_price = excluded.lower_price,
          upper_price = excluded.upper_price,
          deposited_usd = excluded.deposited_usd,
          current_value_usd = excluded.current_value_usd,
          cumulative_fees_usd = excluded.cumulative_fees_usd,
          entry_fee_apr_pct = excluded.entry_fee_apr_pct,
          entry_tvl_usd = excluded.entry_tvl_usd,
          entry_fee_rate_ppm = excluded.entry_fee_rate_ppm,
          entry_pool_age_hours = excluded.entry_pool_age_hours,
          opened_at = excluded.opened_at,
          last_accrued_at = excluded.last_accrued_at,
          closed_at = excluded.closed_at,
          close_reason = excluded.close_reason,
          realized_pnl_usd = excluded.realized_pnl_usd`,
    position.positionId,
    position.poolAddress,
    position.venue,
    position.pairName,
    position.tokenXMint,
    orNull(position.tokenXSymbol),
    orNull(position.tokenXDecimals),
    position.tokenYMint,
    orNull(position.tokenYSymbol),
    orNull(position.tokenYDecimals),
    position.entryPriceNative,
    orNull(position.entryQuotePriceUsd),
    orNull(position.entryTick),
    orNull(position.lowerTick),
    orNull(position.upperTick),
    orNull(position.tickSpacing),
    position.lowerPrice,
    position.upperPrice,
    position.depositedUsd,
    position.currentValueUsd,
    position.cumulativeFeesUsd,
    orNull(position.entryFeeAprPct),
    position.entryTvlUsd,
    orNull(position.entryFeeRatePpm),
    orNull(position.entryPoolAgeHours),
    position.openedAt,
    position.lastAccruedAt,
    orNull(position.closedAt),
    orNull(position.closeReason),
    orNull(position.realizedPnlUsd),
  );
}

function upsertDlmmProPaperPosition(db: Database, position: DlmmProPaperPositionRecord): void {
  runOne(
    db,
    `INSERT INTO dlmm_pro_paper_positions (
          position_id, pool_address, venue, pair_name,
          token_x_mint, token_x_symbol, token_x_decimals,
          token_y_mint, token_y_symbol, token_y_decimals,
          entry_price_native, entry_quote_price_usd,
          entry_tick, lower_tick, upper_tick, tick_spacing,
          lower_price, upper_price,
          deposited_usd, current_value_usd, cumulative_fees_usd,
          entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate_ppm, entry_pool_age_hours,
          opened_at, last_accrued_at, closed_at, close_reason, realized_pnl_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(position_id) DO UPDATE SET
          pool_address = excluded.pool_address,
          venue = excluded.venue,
          pair_name = excluded.pair_name,
          token_x_mint = excluded.token_x_mint,
          token_x_symbol = excluded.token_x_symbol,
          token_x_decimals = excluded.token_x_decimals,
          token_y_mint = excluded.token_y_mint,
          token_y_symbol = excluded.token_y_symbol,
          token_y_decimals = excluded.token_y_decimals,
          entry_price_native = excluded.entry_price_native,
          entry_quote_price_usd = excluded.entry_quote_price_usd,
          entry_tick = excluded.entry_tick,
          lower_tick = excluded.lower_tick,
          upper_tick = excluded.upper_tick,
          tick_spacing = excluded.tick_spacing,
          lower_price = excluded.lower_price,
          upper_price = excluded.upper_price,
          deposited_usd = excluded.deposited_usd,
          current_value_usd = excluded.current_value_usd,
          cumulative_fees_usd = excluded.cumulative_fees_usd,
          entry_fee_apr_pct = excluded.entry_fee_apr_pct,
          entry_tvl_usd = excluded.entry_tvl_usd,
          entry_fee_rate_ppm = excluded.entry_fee_rate_ppm,
          entry_pool_age_hours = excluded.entry_pool_age_hours,
          opened_at = excluded.opened_at,
          last_accrued_at = excluded.last_accrued_at,
          closed_at = excluded.closed_at,
          close_reason = excluded.close_reason,
          realized_pnl_usd = excluded.realized_pnl_usd`,
    position.positionId,
    position.poolAddress,
    position.venue,
    position.pairName,
    position.tokenXMint,
    orNull(position.tokenXSymbol),
    orNull(position.tokenXDecimals),
    position.tokenYMint,
    orNull(position.tokenYSymbol),
    orNull(position.tokenYDecimals),
    position.entryPriceNative,
    orNull(position.entryQuotePriceUsd),
    orNull(position.entryTick),
    orNull(position.lowerTick),
    orNull(position.upperTick),
    orNull(position.tickSpacing),
    position.lowerPrice,
    position.upperPrice,
    position.depositedUsd,
    position.currentValueUsd,
    position.cumulativeFeesUsd,
    orNull(position.entryFeeAprPct),
    position.entryTvlUsd,
    orNull(position.entryFeeRatePpm),
    orNull(position.entryPoolAgeHours),
    position.openedAt,
    position.lastAccruedAt,
    orNull(position.closedAt),
    orNull(position.closeReason),
    orNull(position.realizedPnlUsd),
  );
}

interface PaperStore {
  readonly saveRaydiumPaperPosition: (
    position: RaydiumPaperPositionRecord,
  ) => Effect.Effect<void, Error>;
  /**
   * Upsert only when the persisted reset generation still equals
   * `expectedGeneration` (checked inside the write transaction). Returns false
   * when a reset intervened so the caller aborts its stale refresh batch.
   */
  readonly saveRaydiumPaperPositionIfResetGeneration: (
    position: RaydiumPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;
  readonly getRaydiumPaperResetGeneration: () => Effect.Effect<number, Error>;
  readonly getRaydiumPaperPositions: () => Effect.Effect<
    ReadonlyArray<RaydiumPaperPositionRecord>,
    Error
  >;
  readonly saveOrcaPaperPosition: (position: OrcaPaperPositionRecord) => Effect.Effect<void, Error>;
  /**
   * Upsert only when the persisted reset generation still equals
   * `expectedGeneration` (checked inside the write transaction). Returns false
   * when a reset intervened so the caller aborts its stale refresh batch.
   */
  readonly saveOrcaPaperPositionIfResetGeneration: (
    position: OrcaPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;
  readonly getOrcaPaperResetGeneration: () => Effect.Effect<number, Error>;
  readonly getOrcaPaperPositions: () => Effect.Effect<
    ReadonlyArray<OrcaPaperPositionRecord>,
    Error
  >;
  readonly saveDlmmProPaperPosition: (
    position: DlmmProPaperPositionRecord,
  ) => Effect.Effect<void, Error>;
  /**
   * Upsert only when the persisted reset generation still equals
   * `expectedGeneration` (checked inside the write transaction). Returns false
   * when a reset intervened so the caller aborts its stale refresh batch.
   */
  readonly saveDlmmProPaperPositionIfResetGeneration: (
    position: DlmmProPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;
  readonly getDlmmProPaperResetGeneration: () => Effect.Effect<number, Error>;
  readonly getDlmmProPaperPositions: () => Effect.Effect<
    ReadonlyArray<DlmmProPaperPositionRecord>,
    Error
  >;
  /**
   * Delete closed rows older than `olderThanMs` from all three isolated venue
   * paper books in bounded chunks. Open rows (`closed_at IS NULL`) are never
   * touched.
   */
  readonly pruneClosedPaperPositions: (olderThanMs: number) => Effect.Effect<number, Error>;
}

export function createPaperStore(db: Database): PaperStore {
  return {
    saveRaydiumPaperPosition: (position) =>
      Effect.try({
        try: () => upsertRaydiumPaperPosition(db, position),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveRaydiumPaperPositionIfResetGeneration: (position, expectedGeneration) =>
      Effect.try({
        try: () =>
          savePaperPositionIfResetGeneration(
            db,
            position,
            expectedGeneration,
            RAYDIUM_PAPER_RESET_GENERATION_KEY,
            upsertRaydiumPaperPosition,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getRaydiumPaperResetGeneration: () =>
      tryDb(() => readResetGeneration(db, RAYDIUM_PAPER_RESET_GENERATION_KEY)),

    getRaydiumPaperPositions: () =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            "SELECT * FROM raydium_paper_positions ORDER BY opened_at DESC, position_id ASC",
          ).map(rowToRaydiumPaperPosition),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveOrcaPaperPosition: (position) =>
      Effect.try({
        try: () => upsertOrcaPaperPosition(db, position),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveOrcaPaperPositionIfResetGeneration: (position, expectedGeneration) =>
      Effect.try({
        try: () =>
          savePaperPositionIfResetGeneration(
            db,
            position,
            expectedGeneration,
            ORCA_PAPER_RESET_GENERATION_KEY,
            upsertOrcaPaperPosition,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getOrcaPaperResetGeneration: () =>
      tryDb(() => readResetGeneration(db, ORCA_PAPER_RESET_GENERATION_KEY)),

    getOrcaPaperPositions: () =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            "SELECT * FROM orca_paper_positions ORDER BY opened_at DESC, position_id ASC",
          ).map(rowToOrcaPaperPosition),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveDlmmProPaperPosition: (position) =>
      Effect.try({
        try: () => upsertDlmmProPaperPosition(db, position),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveDlmmProPaperPositionIfResetGeneration: (position, expectedGeneration) =>
      Effect.try({
        try: () =>
          savePaperPositionIfResetGeneration(
            db,
            position,
            expectedGeneration,
            DLMM_PRO_PAPER_RESET_GENERATION_KEY,
            upsertDlmmProPaperPosition,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getDlmmProPaperResetGeneration: () =>
      tryDb(() => readResetGeneration(db, DLMM_PRO_PAPER_RESET_GENERATION_KEY)),

    getDlmmProPaperPositions: () =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            "SELECT * FROM dlmm_pro_paper_positions ORDER BY opened_at DESC, position_id ASC",
          ).map(rowToDlmmProPaperPosition),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    pruneClosedPaperPositions: (olderThanMs) =>
      Effect.try({
        try: () => {
          let deleted = 0;
          for (const table of VENUE_PAPER_POSITION_TABLES) {
            deleted += deleteChunkedByRowid(db, table, "closed_at IS NOT NULL AND closed_at < ?", [
              olderThanMs,
            ]);
          }
          return deleted;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
  };
}
