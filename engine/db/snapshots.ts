import type { DbSnapshotsApi } from "../contracts/db-snapshots.js";
import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type {
  BinArray,
  PoolSnapshot,
  RaydiumPoolSnapshot,
  SnapshotAnchor,
  StatsProvider,
} from "../types.js";
import type { VenueId } from "../venue.js";
import { bigintReplacer } from "../bigint-json.js";
import { setupCustomSQLite } from "../db.js";
import {
  DbRow,
  deleteChunkedByRowid,
  iterateRows,
  nullableBooleanColumn,
  nullableNumberColumn,
  nullableTextColumn,
  numberColumn,
  orNull,
  parseRaydiumVenue,
  parseVenueId,
  queryAll,
  queryOne,
  runOne,
  textColumn,
  tryDb,
  writeBooleanColumn,
} from "./context.js";

// BinArray.bins[].reserveX/reserveY/liquiditySupply are bigint; bigintReplacer
// in ./bigint-json.ts encodes them as decimal strings (readSnapshot reverses it).
function serializeBinArray(binArray: BinArray): string {
  return JSON.stringify(binArray, bigintReplacer);
}

// Parsed shape of a stored bin: reserveX/reserveY/liquiditySupply are bigint,
// which bigintReplacer encodes as decimal strings.
interface ParsedBinData {
  binId: number;
  price: number;
  reserveX: string;
  reserveY: string;
  liquiditySupply: string;
}

/** Parse stored bin-array JSON at the DB boundary; null when malformed. */
function parseBinData(json: string): {
  lowerBinId: number;
  upperBinId: number;
  activeBinId: number;
  binStep?: number;
  reservesKnown?: boolean;
  bins: ParsedBinData[];
} | null {
  try {
    // SAFETY: The parse is wrapped; the asserted contract is established by the caller's schema.
    return JSON.parse(json) as {
      lowerBinId: number;
      upperBinId: number;
      activeBinId: number;
      binStep?: number;
      reservesKnown?: boolean;
      bins: ParsedBinData[];
    };
  } catch {
    return null;
  }
}

function deserializeBinArray(json: string): BinArray {
  const raw = parseBinData(json);
  if (raw === null) {
    throw new Error("Invalid bin-array JSON in database — cannot deserialize");
  }
  const binStep = raw.binStep != null ? Number(raw.binStep) : undefined;
  const reservesKnown = raw.reservesKnown;
  const result: BinArray = {
    lowerBinId: Number(raw.lowerBinId),
    upperBinId: Number(raw.upperBinId),
    activeBinId: Number(raw.activeBinId),
    bins: raw.bins.map((b) => ({
      binId: Number(b.binId),
      price: Number(b.price),
      reserveX: BigInt(String(b.reserveX)),
      reserveY: BigInt(String(b.reserveY)),
      liquiditySupply: BigInt(String(b.liquiditySupply)),
    })),
  };
  if (binStep !== undefined) result.binStep = binStep;
  if (reservesKnown !== undefined) result.reservesKnown = reservesKnown;
  return result;
}

// Narrow the TEXT column back to the stats-source union. Anything outside the
// known members (legacy NULL, an unexpected literal) is treated as the
// conservative, fail-closed "heuristic" — never silently upgraded to "datapi",
// so an unknown provenance keeps the measured-fee-rate gate disabled on replay.
function parseStatsProvider(value: string | null): StatsProvider | undefined {
  if (value === "datapi" || value === "dexscreener" || value === "geckoterminal") return value;
  // NULL/absent (pre-v53 rows) or an unrecognized value: unknown, not guessed.
  return undefined;
}

function parseStatsSource(value: string): "datapi" | "geckoterminal" | "heuristic" {
  if (value === "datapi" || value === "geckoterminal" || value === "heuristic") return value;
  return "heuristic";
}

/** Snapshot venue identity (migration v42); omitted normalizes to DLMM. */
function snapshotVenueId(snapshot: PoolSnapshot): VenueId {
  return parseVenueId(snapshot.venue ?? undefined);
}

function rowToRaydiumSnapshot(row: DbRow): RaydiumPoolSnapshot {
  return {
    poolAddress: textColumn(row.pool_address, ""),
    timestamp: numberColumn(row.timestamp, 0),
    // SAFETY: the dedicated table is only written with protocol "raydium".
    protocol: String(row.protocol ?? "raydium") as "raydium",
    venue: parseRaydiumVenue(row.venue),
    programId: textColumn(row.program_id, ""),
    poolType: textColumn(row.pool_type, ""),
    pairName: textColumn(row.pair_name, ""),
    tokenA: {
      mint: textColumn(row.token_a_mint, ""),
      symbol: textColumn(row.token_a_symbol, ""),
      decimals: numberColumn(row.token_a_decimals, 0),
    },
    tokenB: {
      mint: textColumn(row.token_b_mint, ""),
      symbol: textColumn(row.token_b_symbol, ""),
      decimals: numberColumn(row.token_b_decimals, 0),
    },
    tvlUsd: numberColumn(row.tvl_usd, 0),
    volume24hUsd: numberColumn(row.volume_24h_usd, 0),
    fees24hUsd: numberColumn(row.fees_24h_usd, 0),
    feeAprPct: nullableNumberColumn(row.fee_apr_pct),
    aprPct: nullableNumberColumn(row.apr_pct),
    rewardAprPct: nullableNumberColumn(row.reward_apr_pct),
    feeRate: nullableNumberColumn(row.fee_rate),
    tradeFeeRate: nullableNumberColumn(row.trade_fee_rate),
    protocolFeeRate: nullableNumberColumn(row.protocol_fee_rate),
    fundFeeRate: nullableNumberColumn(row.fund_fee_rate),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    hasDynamicFee: nullableBooleanColumn(row.has_dynamic_fee),
    feeOn: nullableTextColumn(row.fee_on),
    marketId: nullableTextColumn(row.market_id),
    configId: nullableTextColumn(row.config_id),
    priceNative: nullableNumberColumn(row.price_native),
    tokenAPriceUsd: nullableNumberColumn(row.token_a_price_usd),
    tokenBPriceUsd: nullableNumberColumn(row.token_b_price_usd),
    poolCreatedAtMs: nullableNumberColumn(row.pool_created_at_ms),
    poolAgeHours: nullableNumberColumn(row.pool_age_hours),
    poolAgeSource: nullableTextColumn(row.pool_age_source),
    statsSource: textColumn(row.stats_source, "raydium-api-v3"),
  };
}

/**
 * Read persisted Raydium snapshots directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. Used by the CLI
 * `--stored` path. A missing table (pre-v41 database) returns [].
 */
function readLatestRaydiumSnapshotsFromDb(
  db: Database,
  options: { readonly limit?: number; readonly poolAddress?: string },
): ReadonlyArray<RaydiumPoolSnapshot> {
  const table = queryOne<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raydium_pool_snapshots'",
  );
  if (table === null) return [];
  if (options.poolAddress !== undefined) {
    const row = queryOne<DbRow>(
      db,
      `SELECT * FROM raydium_pool_snapshots
       WHERE pool_address = ?
       ORDER BY timestamp DESC, id DESC
       LIMIT 1`,
      options.poolAddress,
    );
    return row === null ? [] : [rowToRaydiumSnapshot(row)];
  }
  const boundedLimit = Math.max(0, Math.trunc(options.limit ?? 100));
  if (boundedLimit === 0) return [];
  const rows = queryAll<DbRow>(
    db,
    `SELECT r.* FROM raydium_pool_snapshots r
     JOIN (
       SELECT pool_address, MAX(timestamp) AS max_ts
       FROM raydium_pool_snapshots
       GROUP BY pool_address
     ) latest
     ON r.pool_address = latest.pool_address AND r.timestamp = latest.max_ts
     ORDER BY r.timestamp DESC, r.id DESC
     LIMIT ?`,
    boundedLimit,
  );
  return rows.map(rowToRaydiumSnapshot);
}

export function readLatestRaydiumSnapshotsReadOnly(
  dbPath: string,
  options: { readonly limit?: number; readonly poolAddress?: string } = {},
): ReadonlyArray<RaydiumPoolSnapshot> {
  // Match the writer's SQLite library before opening a WAL database read-only;
  // Bun's bundled SQLite cannot reliably open WAL files written by the custom
  // extension-capable library selected by setupCustomSQLite().
  setupCustomSQLite();
  // A WAL-mode DB whose writer closed can intermittently refuse a readonly
  // connection/read on macOS ("unable to open database file") when the -shm
  // sidecar is absent. Fall back to a plain read-only *query* connection
  // (never writes) only when the file exists; legacy/readonly paths keep the
  // strict readonly behavior.
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      return readLatestRaydiumSnapshotsFromDb(db, options);
    } finally {
      db.close();
    }
  } catch (err) {
    if (!existsSync(dbPath)) throw err;
    const db = new Database(dbPath);
    try {
      return readLatestRaydiumSnapshotsFromDb(db, options);
    } finally {
      db.close();
    }
  }
}

/** Narrow anchor row: only the price-drift / ~24h-change / drain fields. */
function rowToAnchorSnapshot(row: DbRow): SnapshotAnchor {
  return {
    poolAddress: String(row.pool_address),
    timestamp: Number(row.timestamp),
    tvlUsd: Number(row.tvl_usd),
    volume24hUsd: Number(row.volume_24h_usd),
    currentPrice: Number(row.current_price),
    statsSource: parseStatsSource(String(row.stats_source)),
    statsProvider: parseStatsProvider(nullableTextColumn(row.stats_provider)),
  };
}

export function rowToSnapshot(row: DbRow, light = false): PoolSnapshot {
  return {
    poolAddress: String(row.pool_address),
    timestamp: Number(row.timestamp),
    activeBinId: Number(row.active_bin_id),
    tvlUsd: Number(row.tvl_usd),
    volume24hUsd: Number(row.volume_24h_usd),
    fees24hUsd: Number(row.fees_24h_usd),
    apr: Number(row.apr),
    currentPrice: Number(row.current_price),
    binStep: Number(row.bin_step),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    tokenXSymbol: String((row.token_x_symbol ?? "") as unknown),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    tokenYSymbol: String((row.token_y_symbol ?? "") as unknown),
    binArray: light
      ? {
          lowerBinId: Number(row.active_bin_id),
          upperBinId: Number(row.active_bin_id),
          bins: [],
          activeBinId: Number(row.active_bin_id),
          binStep: Number(row.bin_step),
          reservesKnown: nullableBooleanColumn(row.reserves_known) ?? undefined,
        }
      : deserializeBinArray(String(row.bin_array_json)),
    statsSource: parseStatsSource(String(row.stats_source)),
    // v53: the producer behind the tag. Absent on legacy rows — undefined means
    // "not recorded", never a guess (see hasCompatibleMeasuredStatsSource).
    statsProvider: parseStatsProvider(nullableTextColumn(row.stats_provider)),
    // v30 capture enrichments: absent columns (pre-v30 rows read during
    // migration) and NULLs both surface as null = unknown.
    tokenXMint: row.token_x_mint == null ? undefined : String(row.token_x_mint),
    tokenYMint: row.token_y_mint == null ? undefined : String(row.token_y_mint),
    hasFarm: nullableBooleanColumn(row.has_farm),
    farmAprPct: nullableNumberColumn(row.farm_apr_pct),
    feeTvlRatio30m: nullableNumberColumn(row.fee_tvl_ratio_30m),
    feeTvlRatio1h: nullableNumberColumn(row.fee_tvl_ratio_1h),
    feeTvlRatio2h: nullableNumberColumn(row.fee_tvl_ratio_2h),
    feeTvlRatio4h: nullableNumberColumn(row.fee_tvl_ratio_4h),
    feeTvlRatio12h: nullableNumberColumn(row.fee_tvl_ratio_12h),
    feeTvlRatio24h: nullableNumberColumn(row.fee_tvl_ratio_24h),
    baseFeePct: nullableNumberColumn(row.base_fee_pct),
    binUtilization: nullableNumberColumn(row.bin_utilization),
    reservesKnown: nullableBooleanColumn(row.reserves_known),
    venue: parseVenueId(row.venue),
  };
}

type SnapshotStore = Pick<
  DbSnapshotsApi,
  | "getLatestSnapshotPrice"
  | "getLatestSnapshot"
  | "getLatestLightSnapshot"
  | "saveSnapshot"
  | "getSnapshots"
  | "getLightSnapshots"
  | "getSnapshotSeries"
  | "getSnapshotPriceAnchors"
  | "existsSnapshotInBinRange"
  | "getSnapshotPools"
  | "getSnapshotCount"
  | "pruneSnapshots"
  | "pruneSignalSnapshots"
  | "saveRaydiumSnapshot"
  | "getLatestRaydiumSnapshots"
>;

/** Raw synchronous snapshot upsert (caller owns transaction/error wrapper). */
export function insertPoolSnapshot(db: Database, snapshot: PoolSnapshot): void {
  runOne(
    db,
    `INSERT INTO pool_snapshots (
        pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
        fees_24h_usd, apr, current_price, bin_step,
        token_x_symbol, token_y_symbol, bin_array_json, stats_source, stats_provider,
        token_x_mint, token_y_mint, has_farm, farm_apr_pct,
        fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
        fee_tvl_ratio_12h, fee_tvl_ratio_24h,
        base_fee_pct, bin_utilization, reserves_known, venue
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pool_address, timestamp) DO UPDATE SET
        active_bin_id = excluded.active_bin_id,
        tvl_usd = excluded.tvl_usd,
        volume_24h_usd = excluded.volume_24h_usd,
        fees_24h_usd = excluded.fees_24h_usd,
        apr = excluded.apr,
        current_price = excluded.current_price,
        bin_step = excluded.bin_step,
        token_x_symbol = excluded.token_x_symbol,
        token_y_symbol = excluded.token_y_symbol,
        bin_array_json = excluded.bin_array_json,
        stats_source = excluded.stats_source,
        stats_provider = excluded.stats_provider,
        token_x_mint = excluded.token_x_mint,
        token_y_mint = excluded.token_y_mint,
        has_farm = excluded.has_farm,
        farm_apr_pct = excluded.farm_apr_pct,
        fee_tvl_ratio_30m = excluded.fee_tvl_ratio_30m,
        fee_tvl_ratio_1h = excluded.fee_tvl_ratio_1h,
        fee_tvl_ratio_2h = excluded.fee_tvl_ratio_2h,
        fee_tvl_ratio_4h = excluded.fee_tvl_ratio_4h,
        fee_tvl_ratio_12h = excluded.fee_tvl_ratio_12h,
        fee_tvl_ratio_24h = excluded.fee_tvl_ratio_24h,
        base_fee_pct = excluded.base_fee_pct,
        bin_utilization = excluded.bin_utilization,
        reserves_known = excluded.reserves_known,
        venue = excluded.venue`,
    snapshot.poolAddress,
    snapshot.timestamp,
    snapshot.activeBinId,
    snapshot.tvlUsd,
    snapshot.volume24hUsd,
    snapshot.fees24hUsd,
    snapshot.apr,
    snapshot.currentPrice,
    snapshot.binStep,
    snapshot.tokenXSymbol,
    snapshot.tokenYSymbol,
    serializeBinArray(snapshot.binArray),
    snapshot.statsSource ?? "heuristic",
    orNull(snapshot.statsProvider),
    orNull(snapshot.tokenXMint),
    orNull(snapshot.tokenYMint),
    writeBooleanColumn(snapshot.hasFarm),
    orNull(snapshot.farmAprPct),
    orNull(snapshot.feeTvlRatio30m),
    orNull(snapshot.feeTvlRatio1h),
    orNull(snapshot.feeTvlRatio2h),
    orNull(snapshot.feeTvlRatio4h),
    orNull(snapshot.feeTvlRatio12h),
    orNull(snapshot.feeTvlRatio24h),
    orNull(snapshot.baseFeePct),
    orNull(snapshot.binUtilization),
    writeBooleanColumn(snapshot.reservesKnown),
    snapshotVenueId(snapshot),
  );
}

export function createSnapshotStore(db: Database): SnapshotStore {
  return {
    getLatestSnapshotPrice: (poolAddress) =>
      Effect.try({
        try: () => {
          const row = queryOne<{ current_price: number }>(
            db,
            `SELECT current_price FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
            poolAddress,
          );
          return row ? Number(row.current_price) : null;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getLatestSnapshot: (poolAddress) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(
            db,
            `SELECT * FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
            poolAddress,
          );
          return row ? rowToSnapshot(row) : null;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    // AX-PERF scalar projection for the degraded fallback: one row, no
    // bin_array_json decode (see DbApi.getLightSnapshots). Typed errors
    // (not defects) so the fallback's catch can return null when SQLite
    // fails instead of aborting the degraded exit context.
    getLatestLightSnapshot: (poolAddress) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(
            db,
            `SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                        fees_24h_usd, apr, current_price, bin_step,
                        token_x_symbol, token_y_symbol, stats_source, stats_provider,
                        token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                        fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                        fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                        base_fee_pct, bin_utilization, reserves_known, venue
                 FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
            poolAddress,
          );
          return row ? rowToSnapshot(row, true) : null;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveSnapshot: (snapshot) => tryDb(() => insertPoolSnapshot(db, snapshot)),

    getSnapshots: (poolAddress, startMs, endMs) =>
      tryDb(() => {
        const snapshots: PoolSnapshot[] = [];
        for (const row of iterateRows<DbRow>(
          db,
          `SELECT * FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
               ORDER BY timestamp ASC`,
          poolAddress,
          startMs,
          endMs,
        )) {
          snapshots.push(rowToSnapshot(row));
        }
        return snapshots;
      }),

    // AX-PERF: scalar projection — no bin_array_json column, no per-row
    // JSON/BigInt bin parsing. binArray is synthesized light (see
    // DbApi.getLightSnapshots contract).
    getLightSnapshots: (poolAddress, startMs, endMs) =>
      tryDb(() => {
        const snapshots: PoolSnapshot[] = [];
        for (const row of iterateRows<DbRow>(
          db,
          `SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                      fees_24h_usd, apr, current_price, bin_step,
                      token_x_symbol, token_y_symbol, stats_source, stats_provider,
                      token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                      fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                      fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                      base_fee_pct, bin_utilization, reserves_known, venue
               FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
               ORDER BY timestamp ASC`,
          poolAddress,
          startMs,
          endMs,
        )) {
          snapshots.push(rowToSnapshot(row, true));
        }
        return snapshots;
      }),

    getSnapshotSeries: (poolAddress, startMs, endMs) =>
      tryDb(() => {
        const series = [];
        for (const row of iterateRows<DbRow>(
          db,
          `SELECT timestamp, current_price, volume_24h_usd, stats_source
               FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
               ORDER BY timestamp ASC`,
          poolAddress,
          startMs,
          endMs,
        )) {
          series.push({
            timestamp: Number(row.timestamp),
            currentPrice: Number(row.current_price),
            volume24hUsd: Number(row.volume_24h_usd),
            statsSource: parseStatsSource(String(row.stats_source)),
          });
        }
        return series;
      }),

    // R20 anchor projection: oldest row in the window + newest N rows in
    // ONE bounded query. Callers that only need price drift / ~24h change /
    // W15 drain stop scanning the full 26h light history.
    getSnapshotPriceAnchors: (poolAddress, startMs, endMs, recentLimit = 2) =>
      Effect.try({
        try: () => {
          const recent = Math.max(1, Math.min(64, Math.floor(recentLimit)));
          const rows = queryAll<DbRow>(
            db,
            `SELECT * FROM (
                   SELECT pool_address, timestamp, tvl_usd, volume_24h_usd, current_price,
                          stats_source, stats_provider
                   FROM pool_snapshots
                   WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                   ORDER BY timestamp ASC LIMIT 1
                 )
                 UNION ALL
                 SELECT * FROM (
                   SELECT pool_address, timestamp, tvl_usd, volume_24h_usd, current_price,
                          stats_source, stats_provider
                   FROM pool_snapshots
                   WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                   ORDER BY timestamp DESC LIMIT ?
                 )
                 ORDER BY timestamp ASC`,
            poolAddress,
            startMs,
            endMs,
            poolAddress,
            startMs,
            endMs,
            recent,
          );
          // A short history can return the same row from both branches.
          const byTimestamp = new Map<number, SnapshotAnchor>();
          for (const row of rows) {
            const snapshot = rowToAnchorSnapshot(row);
            byTimestamp.set(snapshot.timestamp, snapshot);
          }
          return [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    existsSnapshotInBinRange: (poolAddress, sinceMs, untilMs, lowerBinId, upperBinId) =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          `SELECT 1 AS found FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                 AND active_bin_id >= ? AND active_bin_id <= ?
               LIMIT 1`,
          poolAddress,
          sinceMs,
          untilMs,
          lowerBinId,
          upperBinId,
        );
        return row != null;
      }),

    getSnapshotPools: () =>
      tryDb(() => {
        const rows = queryAll<{ pool_address: string }>(
          db,
          "SELECT DISTINCT pool_address FROM pool_snapshots ORDER BY pool_address",
        );
        return rows.map((r) => r.pool_address);
      }),

    getSnapshotCount: (poolAddress) =>
      tryDb(() => {
        const row = queryOne<{ n: number }>(
          db,
          "SELECT COUNT(*) as n FROM pool_snapshots WHERE pool_address = ?",
          poolAddress,
        );
        return row?.n ?? 0;
      }),

    pruneSnapshots: (olderThanMs) =>
      Effect.try({
        try: () => {
          const poolChanges = deleteChunkedByRowid(db, "pool_snapshots", "timestamp < ?", [
            olderThanMs,
          ]);
          const raydiumChanges = deleteChunkedByRowid(
            db,
            "raydium_pool_snapshots",
            "timestamp < ?",
            [olderThanMs],
          );
          return poolChanges + raydiumChanges;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    pruneSignalSnapshots: (olderThanMs) =>
      tryDb(() => deleteChunkedByRowid(db, "signal_snapshots", "timestamp < ?", [olderThanMs])),

    saveRaydiumSnapshot: (snapshot) =>
      Effect.try({
        try: () => {
          runOne(
            db,
            `INSERT INTO raydium_pool_snapshots (
                  pool_address, timestamp, protocol, venue, program_id, pool_type, pair_name,
                  token_a_mint, token_a_symbol, token_a_decimals,
                  token_b_mint, token_b_symbol, token_b_decimals,
                  tvl_usd, volume_24h_usd, fees_24h_usd,
                  fee_apr_pct, apr_pct, reward_apr_pct,
                  fee_rate, trade_fee_rate, protocol_fee_rate, fund_fee_rate,
                  tick_spacing, has_dynamic_fee, fee_on, market_id, config_id,
                  price_native, token_a_price_usd, token_b_price_usd,
                  pool_created_at_ms, pool_age_hours, pool_age_source, stats_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(pool_address, timestamp) DO UPDATE SET
                  protocol = excluded.protocol,
                  venue = excluded.venue,
                  program_id = excluded.program_id,
                  pool_type = excluded.pool_type,
                  pair_name = excluded.pair_name,
                  token_a_mint = excluded.token_a_mint,
                  token_a_symbol = excluded.token_a_symbol,
                  token_a_decimals = excluded.token_a_decimals,
                  token_b_mint = excluded.token_b_mint,
                  token_b_symbol = excluded.token_b_symbol,
                  token_b_decimals = excluded.token_b_decimals,
                  tvl_usd = excluded.tvl_usd,
                  volume_24h_usd = excluded.volume_24h_usd,
                  fees_24h_usd = excluded.fees_24h_usd,
                  fee_apr_pct = excluded.fee_apr_pct,
                  apr_pct = excluded.apr_pct,
                  reward_apr_pct = excluded.reward_apr_pct,
                  fee_rate = excluded.fee_rate,
                  trade_fee_rate = excluded.trade_fee_rate,
                  protocol_fee_rate = excluded.protocol_fee_rate,
                  fund_fee_rate = excluded.fund_fee_rate,
                  tick_spacing = excluded.tick_spacing,
                  has_dynamic_fee = excluded.has_dynamic_fee,
                  fee_on = excluded.fee_on,
                  market_id = excluded.market_id,
                  config_id = excluded.config_id,
                  price_native = excluded.price_native,
                  token_a_price_usd = excluded.token_a_price_usd,
                  token_b_price_usd = excluded.token_b_price_usd,
                  pool_created_at_ms = excluded.pool_created_at_ms,
                  pool_age_hours = excluded.pool_age_hours,
                  pool_age_source = excluded.pool_age_source,
                  stats_source = excluded.stats_source`,
            snapshot.poolAddress,
            snapshot.timestamp,
            snapshot.protocol,
            snapshot.venue,
            snapshot.programId,
            snapshot.poolType,
            snapshot.pairName,
            snapshot.tokenA.mint,
            snapshot.tokenA.symbol,
            snapshot.tokenA.decimals,
            snapshot.tokenB.mint,
            snapshot.tokenB.symbol,
            snapshot.tokenB.decimals,
            snapshot.tvlUsd,
            snapshot.volume24hUsd,
            snapshot.fees24hUsd,
            orNull(snapshot.feeAprPct),
            orNull(snapshot.aprPct),
            orNull(snapshot.rewardAprPct),
            orNull(snapshot.feeRate),
            orNull(snapshot.tradeFeeRate),
            orNull(snapshot.protocolFeeRate),
            orNull(snapshot.fundFeeRate),
            orNull(snapshot.tickSpacing),
            writeBooleanColumn(snapshot.hasDynamicFee),
            orNull(snapshot.feeOn),
            orNull(snapshot.marketId),
            orNull(snapshot.configId),
            orNull(snapshot.priceNative),
            orNull(snapshot.tokenAPriceUsd),
            orNull(snapshot.tokenBPriceUsd),
            orNull(snapshot.poolCreatedAtMs),
            orNull(snapshot.poolAgeHours),
            orNull(snapshot.poolAgeSource),
            snapshot.statsSource,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getLatestRaydiumSnapshots: (limit) =>
      Effect.try({
        try: () => {
          const boundedLimit = Math.max(0, Math.trunc(limit));
          if (boundedLimit === 0) return [];
          const rows = queryAll<DbRow>(
            db,
            `SELECT r.* FROM raydium_pool_snapshots r
                 JOIN (
                   SELECT pool_address, MAX(timestamp) AS max_ts
                   FROM raydium_pool_snapshots
                   GROUP BY pool_address
                 ) latest
                 ON r.pool_address = latest.pool_address AND r.timestamp = latest.max_ts
                 ORDER BY r.timestamp DESC, r.id DESC
                 LIMIT ?`,
            boundedLimit,
          );
          return rows.map(rowToRaydiumSnapshot);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
  };
}
