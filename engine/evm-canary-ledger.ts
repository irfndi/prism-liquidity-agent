/**
 * Typed writer/reader for the isolated EVM micro-canary ledger
 * (`evm_canary_trades`, schema v67, query indexes added in v68).
 *
 * This is a SEPARATE store from the Solana `positions` ledger by design: no
 * Solana PnL/report/forensics path can ever read these rows. It follows the
 * same domain-store contract as `engine/db/*` (a `bun:sqlite` handle injected at
 * the composition boundary, SQL constants, Effect-returning methods) and never
 * reaches a global database.
 *
 * Money honesty: every measured money column is nullable and a NULL means
 * "unmeasured" — never a fabricated 0. `deposited_usd` is the one NOT NULL
 * column in the v67 schema; a `pending` row stores the planned size there and
 * its notes state the deposit is unmeasured until recovery, while a `failed`
 * row stores 0 because no position was minted (a measured zero deposit).
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as Effect from "effect/Effect";
import type { EvmLiveChainKey } from "./venues/evm-live-guardrails.js";
import {
  hasColumn,
  nullableNumberColumn,
  nullableTextColumn,
  numberColumn,
  queryAll,
  runOne,
  textColumn,
  type DbRow,
} from "./db/context.js";

/** One chain definition: the lane and the EVM guardrails share `EvmLiveChainKey`. */
export type EvmCanaryChain = EvmLiveChainKey;
export type EvmCanaryTradeStatus = "pending" | "open" | "closed" | "failed";
export type EvmCanaryProtocol = "uniswap-v3" | "pancakeswap-v3";

export const EVM_CANARY_PROTOCOL_BY_CHAIN: Readonly<Record<EvmCanaryChain, EvmCanaryProtocol>> =
  Object.freeze({ base: "uniswap-v3", bsc: "pancakeswap-v3" });

export interface EvmCanaryTradeRecord {
  readonly tradeId: string;
  readonly chain: EvmCanaryChain;
  readonly chainId: number;
  readonly protocol: EvmCanaryProtocol;
  readonly poolAddress: string;
  readonly tokenId: string | null;
  readonly settlementSymbol: string;
  readonly status: EvmCanaryTradeStatus;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number;
  readonly liveFillPriceUsd: number | null;
  readonly liveGasUsd: number | null;
  readonly liveFeesUsd: number | null;
  readonly liveNetPnlUsd: number | null;
  /** Approval gas paid before a pending mint broadcast (v69). */
  readonly preMintGasUsd: number | null;
  /** Entry-side gas only (v70); null for legacy rows. */
  readonly entryGasUsd: number | null;
  /** Cumulative close-attempt gas only (v70); 0 before any close attempt. */
  readonly closeGasUsd: number | null;
  /** UTC ms of the latest close attempt (v70), for day-scoped gas accounting. */
  readonly lastCloseAttemptAtMs: number | null;
  readonly paperFillPriceUsd: number | null;
  readonly paperGasUsd: number | null;
  readonly paperFeesUsd: number | null;
  readonly paperNetPnlUsd: number | null;
  readonly openTxHash: string | null;
  readonly closeTxHash: string | null;
  readonly notes: string | null;
}

export interface EvmCanaryTradeInsert {
  readonly tradeId: string;
  readonly chain: EvmCanaryChain;
  readonly chainId: number;
  readonly protocol: EvmCanaryProtocol;
  readonly poolAddress: string;
  readonly tokenId: string | null;
  readonly settlementSymbol: string;
  readonly status: EvmCanaryTradeStatus;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number;
  readonly liveFillPriceUsd: number | null;
  readonly liveGasUsd: number | null;
  readonly liveFeesUsd: number | null;
  readonly liveNetPnlUsd: number | null;
  /** Approval gas paid before a pending mint broadcast (v69); NULL when unknown. */
  readonly preMintGasUsd?: number | null;
  /** Entry-side gas only (v70); NULL when unknown/legacy. */
  readonly entryGasUsd?: number | null;
  /** Cumulative close-attempt gas only (v70); 0 before any close attempt. */
  readonly closeGasUsd?: number | null;
  /** UTC ms of the latest close attempt (v70). */
  readonly lastCloseAttemptAtMs?: number | null;
  readonly paperFillPriceUsd: number | null;
  readonly paperGasUsd: number | null;
  /** Optional paper-shadow fee/PnL legs; unmeasured stays NULL, never a fake 0. */
  readonly paperFeesUsd?: number | null;
  readonly paperNetPnlUsd?: number | null;
  readonly openTxHash: string | null;
  readonly closeTxHash: string | null;
  readonly notes: string | null;
}

/** Partial update; an explicit null clears the column, absent leaves it. */
export interface EvmCanaryTradePatch {
  readonly tokenId?: string | null;
  readonly status?: EvmCanaryTradeStatus;
  readonly closedAtMs?: number | null;
  readonly depositedUsd?: number;
  readonly liveFillPriceUsd?: number | null;
  readonly liveGasUsd?: number | null;
  readonly liveFeesUsd?: number | null;
  readonly liveNetPnlUsd?: number | null;
  readonly preMintGasUsd?: number | null;
  readonly entryGasUsd?: number | null;
  readonly closeGasUsd?: number | null;
  readonly lastCloseAttemptAtMs?: number | null;
  readonly paperFillPriceUsd?: number | null;
  readonly paperGasUsd?: number | null;
  readonly openTxHash?: string | null;
  readonly closeTxHash?: string | null;
  readonly notes?: string | null;
}

export interface EvmCanaryDailyCaps {
  /** Broadcast/position attempts whose `opened_at` is inside the day. */
  readonly entriesToday: number;
  /** Measured gas for today's rows; null when a relevant row's gas is unmeasured. */
  readonly gasUsdToday: number | null;
  /**
   * Sum of priced losing closes dated today (positive magnitude); null when
   * any close today has an unmeasured realized PnL.
   */
  readonly realizedLossUsdToday: number | null;
}

export interface EvmCanaryLedger {
  readonly insertEvmCanaryTrade: (trade: EvmCanaryTradeInsert) => Effect.Effect<void, Error>;
  readonly updateEvmCanaryTrade: (
    tradeId: string,
    patch: EvmCanaryTradePatch,
  ) => Effect.Effect<void, Error>;
  readonly listOpenEvmCanaryTrades: (
    chain: EvmCanaryChain,
  ) => Effect.Effect<ReadonlyArray<EvmCanaryTradeRecord>, Error>;
  readonly listPendingEvmCanaryTrades: (
    chain: EvmCanaryChain,
  ) => Effect.Effect<ReadonlyArray<EvmCanaryTradeRecord>, Error>;
  readonly listEvmCanaryTradesSince: (
    chain: EvmCanaryChain,
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<EvmCanaryTradeRecord>, Error>;
  /** One row by id (operator `prism evm lane resolve`); null when absent. */
  readonly getEvmCanaryTrade: (
    tradeId: string,
  ) => Effect.Effect<EvmCanaryTradeRecord | null, Error>;
  readonly getLatestClosedEvmCanaryTradeForPool: (
    chain: EvmCanaryChain,
    poolAddress: string,
  ) => Effect.Effect<EvmCanaryTradeRecord | null, Error>;
  /**
   * Latest row per pool in ONE query (window function over the v68
   * `(chain, pool_address, status, closed_at DESC, trade_id)` index), keyed by
   * normalized pool address. Pools with no rows are absent from the map.
   */
  readonly getLatestEvmCanaryTradesForPools: (
    chain: EvmCanaryChain,
    poolAddresses: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, EvmCanaryTradeRecord>, Error>;
}

const SELECT_COLUMNS = `SELECT trade_id, chain, chain_id, protocol, pool_address, token_id,
    settlement_symbol, status, opened_at, closed_at, deposited_usd, live_fill_price_usd,
    live_gas_usd, live_fees_usd, live_net_pnl_usd, pre_mint_gas_usd, entry_gas_usd,
    close_gas_usd, last_close_attempt_at, paper_fill_price_usd, paper_gas_usd, paper_fees_usd,
    paper_net_pnl_usd, open_tx_hash, close_tx_hash, notes`;

const INSERT_SQL = `INSERT INTO evm_canary_trades (
    trade_id, chain, chain_id, protocol, pool_address, token_id, settlement_symbol, status,
    opened_at, closed_at, deposited_usd, live_fill_price_usd, live_gas_usd, live_fees_usd,
    live_net_pnl_usd, pre_mint_gas_usd, entry_gas_usd, close_gas_usd, last_close_attempt_at,
    paper_fill_price_usd, paper_gas_usd, paper_fees_usd, paper_net_pnl_usd, open_tx_hash,
    close_tx_hash, notes
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const PATCH_COLUMNS: ReadonlyArray<readonly [keyof EvmCanaryTradePatch, string]> = [
  ["tokenId", "token_id"],
  ["status", "status"],
  ["closedAtMs", "closed_at"],
  ["depositedUsd", "deposited_usd"],
  ["liveFillPriceUsd", "live_fill_price_usd"],
  ["liveGasUsd", "live_gas_usd"],
  ["liveFeesUsd", "live_fees_usd"],
  ["liveNetPnlUsd", "live_net_pnl_usd"],
  ["preMintGasUsd", "pre_mint_gas_usd"],
  ["entryGasUsd", "entry_gas_usd"],
  ["closeGasUsd", "close_gas_usd"],
  ["lastCloseAttemptAtMs", "last_close_attempt_at"],
  ["paperFillPriceUsd", "paper_fill_price_usd"],
  ["paperGasUsd", "paper_gas_usd"],
  ["openTxHash", "open_tx_hash"],
  ["closeTxHash", "close_tx_hash"],
  ["notes", "notes"],
];

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function parseChain(value: string): EvmCanaryChain | null {
  switch (value) {
    case "base":
      return "base";
    case "bsc":
      return "bsc";
    default:
      return null;
  }
}

function parseStatus(value: string): EvmCanaryTradeStatus | null {
  switch (value) {
    case "pending":
      return "pending";
    case "open":
      return "open";
    case "closed":
      return "closed";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

function parseProtocol(chain: EvmCanaryChain, value: string): EvmCanaryProtocol {
  return value === "uniswap-v3" || value === "pancakeswap-v3"
    ? value
    : EVM_CANARY_PROTOCOL_BY_CHAIN[chain];
}

/** Strict row mapping: an unrecognizable identity/status row is dropped. */
function rowToTrade(row: DbRow): EvmCanaryTradeRecord | null {
  const chain = parseChain(textColumn(row.chain, ""));
  const status = parseStatus(textColumn(row.status, ""));
  const tradeId = nullableTextColumn(row.trade_id);
  const poolAddress = nullableTextColumn(row.pool_address);
  if (chain === null || status === null || tradeId === null || poolAddress === null) return null;
  return {
    tradeId,
    chain,
    chainId: numberColumn(row.chain_id, 0),
    protocol: parseProtocol(chain, textColumn(row.protocol, "")),
    poolAddress,
    tokenId: nullableTextColumn(row.token_id),
    settlementSymbol: textColumn(row.settlement_symbol, ""),
    status,
    openedAtMs: numberColumn(row.opened_at, 0),
    closedAtMs: nullableNumberColumn(row.closed_at),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    liveFillPriceUsd: nullableNumberColumn(row.live_fill_price_usd),
    liveGasUsd: nullableNumberColumn(row.live_gas_usd),
    liveFeesUsd: nullableNumberColumn(row.live_fees_usd),
    liveNetPnlUsd: nullableNumberColumn(row.live_net_pnl_usd),
    preMintGasUsd: nullableNumberColumn(row.pre_mint_gas_usd),
    entryGasUsd: nullableNumberColumn(row.entry_gas_usd),
    closeGasUsd: nullableNumberColumn(row.close_gas_usd),
    lastCloseAttemptAtMs: nullableNumberColumn(row.last_close_attempt_at),
    paperFillPriceUsd: nullableNumberColumn(row.paper_fill_price_usd),
    paperGasUsd: nullableNumberColumn(row.paper_gas_usd),
    paperFeesUsd: nullableNumberColumn(row.paper_fees_usd),
    paperNetPnlUsd: nullableNumberColumn(row.paper_net_pnl_usd),
    openTxHash: nullableTextColumn(row.open_tx_hash),
    closeTxHash: nullableTextColumn(row.close_tx_hash),
    notes: nullableTextColumn(row.notes),
  };
}

function queryTrades(db: Database, sql: string, ...params: SQLQueryBindings[]) {
  return queryAll<DbRow>(db, sql, ...params)
    .map(rowToTrade)
    .filter((trade): trade is EvmCanaryTradeRecord => trade !== null);
}

function insertTrade(db: Database, trade: EvmCanaryTradeInsert): void {
  runOne(
    db,
    INSERT_SQL,
    trade.tradeId,
    trade.chain,
    trade.chainId,
    trade.protocol,
    trade.poolAddress,
    trade.tokenId,
    trade.settlementSymbol,
    trade.status,
    trade.openedAtMs,
    trade.closedAtMs,
    trade.depositedUsd,
    trade.liveFillPriceUsd,
    trade.liveGasUsd,
    trade.liveFeesUsd,
    trade.liveNetPnlUsd,
    trade.preMintGasUsd ?? null,
    trade.entryGasUsd ?? null,
    trade.closeGasUsd ?? null,
    trade.lastCloseAttemptAtMs ?? null,
    trade.paperFillPriceUsd,
    trade.paperGasUsd,
    trade.paperFeesUsd ?? null,
    trade.paperNetPnlUsd ?? null,
    trade.openTxHash,
    trade.closeTxHash,
    trade.notes,
  );
}

function updateTrade(db: Database, tradeId: string, patch: EvmCanaryTradePatch): void {
  const sets: string[] = [];
  const params: SQLQueryBindings[] = [];
  for (const [key, column] of PATCH_COLUMNS) {
    const value = patch[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(value);
  }
  if (sets.length === 0) throw new Error("evm canary trade update has no fields");
  const changes = runOne(
    db,
    `UPDATE evm_canary_trades SET ${sets.join(", ")} WHERE trade_id = ?`,
    ...params,
    tradeId,
  );
  if (changes !== 1) {
    throw new Error(`evm canary trade ${tradeId} affected ${changes} rows; expected exactly one`);
  }
}

/** Create the typed ledger over an existing connection. */
export function createEvmCanaryLedger(db: Database): EvmCanaryLedger {
  return {
    insertEvmCanaryTrade: (trade) =>
      Effect.try({ try: () => insertTrade(db, trade), catch: toError }),
    updateEvmCanaryTrade: (tradeId, patch) =>
      Effect.try({ try: () => updateTrade(db, tradeId, patch), catch: toError }),
    listOpenEvmCanaryTrades: (chain) =>
      Effect.try({
        try: () =>
          queryTrades(
            db,
            `${SELECT_COLUMNS} FROM evm_canary_trades
              WHERE chain = ? AND status = 'open' ORDER BY opened_at ASC, trade_id ASC`,
            chain,
          ),
        catch: toError,
      }),
    listPendingEvmCanaryTrades: (chain) =>
      Effect.try({
        try: () =>
          queryTrades(
            db,
            `${SELECT_COLUMNS} FROM evm_canary_trades
              WHERE chain = ? AND status = 'pending' ORDER BY opened_at ASC, trade_id ASC`,
            chain,
          ),
        catch: toError,
      }),
    listEvmCanaryTradesSince: (chain, sinceMs) =>
      Effect.try({
        try: () =>
          queryTrades(
            db,
            `${SELECT_COLUMNS} FROM evm_canary_trades
              WHERE chain = ? AND (opened_at >= ? OR (closed_at IS NOT NULL AND closed_at >= ?))
              ORDER BY opened_at ASC, trade_id ASC`,
            chain,
            sinceMs,
            sinceMs,
          ),
        catch: toError,
      }),
    getEvmCanaryTrade: (tradeId) =>
      Effect.try({
        try: () => {
          const rows = queryTrades(
            db,
            `${SELECT_COLUMNS} FROM evm_canary_trades WHERE trade_id = ? LIMIT 1`,
            tradeId,
          );
          return rows[0] ?? null;
        },
        catch: toError,
      }),
    getLatestClosedEvmCanaryTradeForPool: (chain, poolAddress) =>
      Effect.try({
        try: () => {
          const rows = queryTrades(
            db,
            `${SELECT_COLUMNS} FROM evm_canary_trades
              WHERE chain = ? AND pool_address = ? AND status = 'closed'
              ORDER BY closed_at DESC, trade_id ASC LIMIT 1`,
            chain,
            poolAddress.toLowerCase(),
          );
          return rows[0] ?? null;
        },
        catch: toError,
      }),
    getLatestEvmCanaryTradesForPools: (chain, poolAddresses) =>
      Effect.try({
        try: () => {
          const pools = [
            ...new Set(
              poolAddresses
                .map((pool) => pool.trim().toLowerCase())
                .filter((pool) => pool.length > 0),
            ),
          ];
          const latest = new Map<string, EvmCanaryTradeRecord>();
          if (pools.length === 0) return latest;
          const placeholders = pools.map(() => "?").join(", ");
          const rows = queryTrades(
            db,
            `SELECT * FROM (
               SELECT *, ROW_NUMBER() OVER (
                 PARTITION BY pool_address
                 ORDER BY MAX(opened_at, COALESCE(closed_at, 0)) DESC, trade_id ASC
               ) AS rn
               FROM evm_canary_trades
               WHERE chain = ? AND pool_address IN (${placeholders})
             ) WHERE rn = 1`,
            chain,
            ...pools,
          );
          for (const row of rows) {
            latest.set(row.poolAddress.toLowerCase(), row);
          }
          return latest;
        },
        catch: toError,
      }),
  };
}

/** A row that attempted a broadcast/position today (matches `AttemptEnter`). */
function rowIsEntryAttemptToday(row: EvmCanaryTradeRecord, utcDayStartMs: number): boolean {
  if (row.openedAtMs < utcDayStartMs) return false;
  if (row.status === "pending") return row.openTxHash !== null;
  return true;
}

/**
 * Gas contribution for one row, scoped to the UTC day:
 *  - entry gas counts on the `opened_at` day;
 *  - close-attempt gas counts on the latest close-attempt day (or the close
 *    day for legacy rows), never re-charging entry gas on a later day.
 * `undefined` = not counted (outside the day or a pending unmeasured deposit),
 * `null` = unknown (fails the ENTER projection closed), otherwise measured USD.
 * Legacy rows without components fall back to the lifetime total when they
 * were opened today; a legacy close-day-only spend is unmeasurable (NULL).
 */
// oxlint-disable-next-line complexity -- day-scoped entry/close/legacy gas branches.
function rowGasContribution(
  row: EvmCanaryTradeRecord,
  utcDayStartMs: number,
): number | null | undefined {
  if (row.status === "pending") return undefined;
  const entryToday = row.openedAtMs >= utcDayStartMs;
  const closeAt = row.lastCloseAttemptAtMs ?? row.closedAtMs;
  const closeToday = closeAt !== null && closeAt >= utcDayStartMs;
  if (!entryToday && !closeToday) return undefined;
  const legacy = row.entryGasUsd === null && row.closeGasUsd === null;
  if (legacy) {
    if (entryToday) return row.liveGasUsd;
    return null;
  }
  let total = 0;
  if (entryToday) {
    if (row.entryGasUsd === null) return null;
    total += row.entryGasUsd;
  }
  if (closeToday) {
    if (row.closeGasUsd === null) return null;
    total += row.closeGasUsd;
  }
  return total;
}

function rowIsClosedToday(row: EvmCanaryTradeRecord, utcDayStartMs: number): boolean {
  return row.closedAtMs !== null && row.closedAtMs >= utcDayStartMs;
}

/**
 * UTC-day caps from ledger rows (never in-memory counters).
 *
 * Entries count every broadcast/position attempt today (open, closed, failed,
 * and pending WITH a mint hash), so failed attempts cannot bypass the daily
 * entry budget. Gas sums measured gas for rows opened or closed today; any
 * relevant NULL makes `gasUsdToday` null (unknown, fail closed) instead of 0.
 * Realized loss sums priced losing closes today; any close with an unmeasured
 * PnL makes `realizedLossUsdToday` null so the loss cap arms on unknown too.
 */
// oxlint-disable-next-line complexity -- UTC-day entry/gas/loss derivation over row statuses.
export function summarizeEvmCanaryDay(
  rows: ReadonlyArray<EvmCanaryTradeRecord>,
  utcDayStartMs: number,
): EvmCanaryDailyCaps {
  let entriesToday = 0;
  let gasKnown = true;
  let gasUsdToday = 0;
  let lossKnown = true;
  let realizedLossUsdToday = 0;
  for (const row of rows) {
    if (rowIsEntryAttemptToday(row, utcDayStartMs)) entriesToday += 1;
    const gas = rowGasContribution(row, utcDayStartMs);
    if (gas === null) gasKnown = false;
    else if (gas !== undefined) gasUsdToday += gas;
    if (!rowIsClosedToday(row, utcDayStartMs)) continue;
    if (row.liveNetPnlUsd === null || !Number.isFinite(row.liveNetPnlUsd)) {
      lossKnown = false;
      continue;
    }
    if (row.liveNetPnlUsd < 0) realizedLossUsdToday += -row.liveNetPnlUsd;
  }
  return {
    entriesToday,
    gasUsdToday: gasKnown ? gasUsdToday : null,
    realizedLossUsdToday: lossKnown ? realizedLossUsdToday : null,
  };
}

/** Bounded recent history read by the read-only CLI status surface. */
const EVM_CANARY_STATUS_TRADE_LIMIT = 1_000;

export interface EvmCanaryLedgerSnapshot {
  /** False when the database predates the v67 table (nothing to report). */
  readonly tablePresent: boolean;
  /** Chains-scoped rows, oldest first (bounded by the status read limit). */
  readonly trades: ReadonlyArray<EvmCanaryTradeRecord>;
}

function tableExists(db: Database, table: string): boolean {
  return (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null
  );
}

/**
 * Read-only ledger snapshot for `prism evm lane status`. Opens the database
 * strictly `readonly`, never migrates, never writes, and closes it in a
 * `finally`. A missing file or a pre-v67 schema is an empty snapshot; an
 * unreadable file throws.
 */
export function readEvmCanaryLedgerSnapshotReadOnly(
  dbPath: string,
  chain: EvmCanaryChain,
): EvmCanaryLedgerSnapshot {
  if (!existsSync(dbPath)) return { tablePresent: false, trades: [] };
  let handle: Database;
  try {
    handle = new Database(dbPath, { readonly: true });
  } catch {
    throw new Error(`EVM canary ledger is unreadable: ${dbPath}`);
  }
  try {
    handle.exec("PRAGMA busy_timeout = 5000;");
    if (!tableExists(handle, "evm_canary_trades")) {
      return { tablePresent: false, trades: [] };
    }
    // A pre-v69 database has the v67 table but no pre-mint column; read it as
    // NULL so `lane status` stays usable before the engine migrates.
    const select = hasColumn(handle, "evm_canary_trades", "pre_mint_gas_usd")
      ? SELECT_COLUMNS
      : SELECT_COLUMNS.replace("pre_mint_gas_usd", "NULL AS pre_mint_gas_usd");
    const rows = queryAll<DbRow>(
      handle,
      `${select} FROM evm_canary_trades
        WHERE chain = ? ORDER BY opened_at DESC, trade_id ASC LIMIT ?`,
      chain,
      EVM_CANARY_STATUS_TRADE_LIMIT,
    )
      .map(rowToTrade)
      .filter((trade): trade is EvmCanaryTradeRecord => trade !== null);
    return { tablePresent: true, trades: rows.reverse() };
  } finally {
    handle.close();
  }
}
