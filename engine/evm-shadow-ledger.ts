/**
 * Read-only EVM micro-canary shadow-drift report (Wave 9B).
 *
 * The live micro-canary and its parallel paper shadow write isolated rows into
 * `evm_canary_trades` (schema v67). This module never touches the Solana
 * ledger: it opens the SQLite file strictly `readonly: true`, closes it in a
 * `finally`, and reports the measured live-vs-paper drift through the pure
 * `compareEvmLiveVsPaperShadow` comparator.
 *
 * Honesty rules: a missing table (pre-v67 database) is an empty report with a
 * clear note, an unmeasured leg stays `null` (never a fabricated 0), and an
 * unreadable/non-file path fails with an actionable error. Evidence only — no
 * trading authority and no writes.
 */
import { statSync } from "node:fs";
import { Database } from "bun:sqlite";
import {
  compareEvmLiveVsPaperShadow,
  type EvmShadowDriftComparison,
  type EvmShadowDriftTolerance,
} from "./venues/evm-live-guardrails.js";

type EvmShadowChain = "base" | "bsc";

const CHAINS: ReadonlyArray<EvmShadowChain> = ["base", "bsc"];
const CANARY_TABLE = "evm_canary_trades";
const TABLE_MISSING_NOTE = `${CANARY_TABLE} is absent — this database predates migration v67; nothing to report`;
const EVM_SHADOW_NOTE =
  "evidence only — read-only live-vs-paper shadow drift over the isolated evm_canary_trades ledger; no trading authority; unmeasured legs stay n/a";

interface EvmShadowSummary {
  readonly chain: EvmShadowChain | "all";
  readonly openCount: number;
  readonly closedCount: number;
  readonly failedCount: number;
  readonly liveNetPnlUsd: number | null;
  readonly paperNetPnlUsd: number | null;
  readonly liveGasUsd: number | null;
  readonly paperGasUsd: number | null;
  readonly driftAlertCount: number;
  readonly incompleteCount: number;
  readonly maxAbsNetPnlDriftUsd: number | null;
  readonly maxAbsGasDriftUsd: number | null;
}

interface EvmShadowTradeDrift {
  readonly tradeId: string;
  readonly chain: EvmShadowChain;
  readonly protocol: string;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number;
  readonly liveNetPnlUsd: number | null;
  readonly paperNetPnlUsd: number | null;
  readonly netPnlDriftUsd: number | null;
  readonly gasDriftUsd: number | null;
  readonly fillPriceDriftBps: number | null;
  readonly driftAlert: boolean;
  readonly incomplete: boolean;
}

interface EvmShadowReport {
  readonly generatedAtMs: number;
  readonly dbPath: string;
  readonly tablePresent: boolean;
  readonly chainFilter: EvmShadowChain | null;
  readonly note: string;
  readonly chains: ReadonlyArray<EvmShadowSummary>;
  readonly overall: EvmShadowSummary;
  readonly trades: ReadonlyArray<EvmShadowTradeDrift>;
}

interface EvmCanarySnapshot {
  readonly fillPriceUsd: number | null;
  readonly gasUsd: number | null;
  readonly feesUsd: number | null;
  readonly netPnlUsd: number | null;
}

interface EvmCanaryTradeRow {
  readonly tradeId: string;
  readonly chain: EvmShadowChain;
  readonly protocol: string;
  readonly poolAddress: string;
  readonly status: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number;
  readonly live: EvmCanarySnapshot;
  readonly paper: EvmCanarySnapshot;
}

interface EvmShadowReportOptions {
  readonly chain?: EvmShadowChain;
  readonly generatedAtMs?: number;
  readonly tolerance?: EvmShadowDriftTolerance;
}

interface EnrichedClosedTrade {
  readonly row: EvmCanaryTradeRow;
  readonly comparison: EvmShadowDriftComparison;
}

// ─── Path + database access ──────────────────────────────────────────────────

function assertReadableDatabasePath(dbPath: string): void {
  let stats;
  try {
    stats = statSync(dbPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`EVM shadow database not found: ${dbPath}`);
    }
    throw new Error(`EVM shadow database is unreadable: ${dbPath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`EVM shadow database is not a regular file: ${dbPath}`);
  }
}

function openReadonlyDatabase(dbPath: string): Database {
  assertReadableDatabasePath(dbPath);
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    return db;
  } catch {
    db?.close();
    throw new Error(`EVM shadow database is unreadable: ${dbPath}`);
  }
}

function tableExists(db: Database, table: string): boolean {
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== null;
}

function readTablePresent(db: Database, dbPath: string): boolean {
  try {
    return tableExists(db, CANARY_TABLE);
  } catch {
    throw new Error(`EVM shadow database is unreadable: ${dbPath}`);
  }
}

// ─── Row normalization (typed SQL projection) ────────────────────────────────

/** Expected shape of the fixed SELECT projection below; every value is validated. */
interface EvmCanarySqlRow {
  readonly trade_id: string | null;
  readonly chain: string | null;
  readonly protocol: string | null;
  readonly pool_address: string | null;
  readonly status: string | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly deposited_usd: number | null;
  readonly live_fill_price_usd: number | null;
  readonly live_gas_usd: number | null;
  readonly live_fees_usd: number | null;
  readonly live_net_pnl_usd: number | null;
  readonly paper_fill_price_usd: number | null;
  readonly paper_gas_usd: number | null;
  readonly paper_fees_usd: number | null;
  readonly paper_net_pnl_usd: number | null;
}

function nonEmptyText(value: string | null): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: tag check establishes a string primitive even for unexpected SQLite column affinity.
  const trimmed = (value as string).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteOrNull(value: number | null): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: tag check establishes a number primitive even for unexpected SQLite column affinity.
  const num = value as number;
  return Number.isFinite(num) ? num : null;
}

function normalizeTradeRow(row: EvmCanarySqlRow): EvmCanaryTradeRow | null {
  const tradeId = nonEmptyText(row.trade_id);
  const chain = row.chain === "base" || row.chain === "bsc" ? row.chain : null;
  const status = nonEmptyText(row.status);
  const openedAtMs = finiteOrNull(row.opened_at);
  const depositedUsd = finiteOrNull(row.deposited_usd);
  if (
    tradeId === null ||
    chain === null ||
    status === null ||
    openedAtMs === null ||
    depositedUsd === null
  ) {
    return null;
  }
  return {
    tradeId,
    chain,
    protocol: nonEmptyText(row.protocol) ?? "unknown",
    poolAddress: nonEmptyText(row.pool_address) ?? "unknown",
    status,
    openedAtMs,
    closedAtMs: finiteOrNull(row.closed_at),
    depositedUsd,
    live: {
      fillPriceUsd: finiteOrNull(row.live_fill_price_usd),
      gasUsd: finiteOrNull(row.live_gas_usd),
      feesUsd: finiteOrNull(row.live_fees_usd),
      netPnlUsd: finiteOrNull(row.live_net_pnl_usd),
    },
    paper: {
      fillPriceUsd: finiteOrNull(row.paper_fill_price_usd),
      gasUsd: finiteOrNull(row.paper_gas_usd),
      feesUsd: finiteOrNull(row.paper_fees_usd),
      netPnlUsd: finiteOrNull(row.paper_net_pnl_usd),
    },
  };
}

function readTradeRows(db: Database, chainFilter: EvmShadowChain | null): EvmCanaryTradeRow[] {
  const sql = `SELECT trade_id, chain, protocol, pool_address, status, opened_at, closed_at,
      deposited_usd, live_fill_price_usd, live_gas_usd, live_fees_usd, live_net_pnl_usd,
      paper_fill_price_usd, paper_gas_usd, paper_fees_usd, paper_net_pnl_usd
    FROM ${CANARY_TABLE}
    ${chainFilter === null ? "" : "WHERE chain = ?"}
    ORDER BY opened_at DESC, trade_id ASC`;
  // SAFETY: the SELECT list is fixed and matches EvmCanarySqlRow field-for-field.
  const sqlRows =
    chainFilter === null
      ? (db.query(sql).all() as EvmCanarySqlRow[])
      : (db.query(sql).all(chainFilter) as EvmCanarySqlRow[]);
  const rows: EvmCanaryTradeRow[] = [];
  for (const sqlRow of sqlRows) {
    const row = normalizeTradeRow(sqlRow);
    if (row !== null) rows.push(row);
  }
  return rows;
}

// ─── Summaries ───────────────────────────────────────────────────────────────

function sumMeasured(values: ReadonlyArray<number | null>, allowNegative = true): number | null {
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) return null;
    if (!allowNegative && value < 0) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

function maxAbs(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  let maximum = 0;
  for (const value of values) maximum = Math.max(maximum, Math.abs(value));
  return maximum;
}

function measuredValues(
  values: ReadonlyArray<number | null>,
  keep: (value: number) => boolean = () => true,
): number[] {
  return values.filter((value): value is number => value !== null && keep(value));
}

function compareTrade(row: EvmCanaryTradeRow, tolerance?: EvmShadowDriftTolerance) {
  return tolerance === undefined
    ? compareEvmLiveVsPaperShadow(row.live, row.paper)
    : compareEvmLiveVsPaperShadow(row.live, row.paper, tolerance);
}

function enrichClosedTrades(
  rows: ReadonlyArray<EvmCanaryTradeRow>,
  tolerance?: EvmShadowDriftTolerance,
): EnrichedClosedTrade[] {
  return rows
    .filter((row) => row.status === "closed")
    .map((row) => ({ row, comparison: compareTrade(row, tolerance) }));
}

function summarizeScope(
  chain: EvmShadowChain | "all",
  rows: ReadonlyArray<EvmCanaryTradeRow>,
  closedTrades: ReadonlyArray<EnrichedClosedTrade>,
): EvmShadowSummary {
  const comparables = closedTrades.map((trade) => trade.comparison);
  return {
    chain,
    openCount: rows.filter((row) => row.status === "open").length,
    closedCount: closedTrades.length,
    failedCount: rows.filter((row) => row.status === "failed").length,
    liveNetPnlUsd: sumMeasured(closedTrades.map((trade) => trade.row.live.netPnlUsd)),
    paperNetPnlUsd: sumMeasured(closedTrades.map((trade) => trade.row.paper.netPnlUsd)),
    liveGasUsd: sumMeasured(
      closedTrades.map((trade) => trade.row.live.gasUsd),
      false,
    ),
    paperGasUsd: sumMeasured(
      closedTrades.map((trade) => trade.row.paper.gasUsd),
      false,
    ),
    driftAlertCount: comparables.filter((comparison) => comparison.driftAlert).length,
    incompleteCount: comparables.filter((comparison) => comparison.incomplete).length,
    maxAbsNetPnlDriftUsd: maxAbs(
      measuredValues(comparables.map((comparison) => comparison.netPnlDriftUsd)),
    ),
    maxAbsGasDriftUsd: maxAbs(
      measuredValues(comparables.map((comparison) => comparison.gasDriftUsd)),
    ),
  };
}

function tradeDriftOf(trade: EnrichedClosedTrade): EvmShadowTradeDrift {
  return {
    tradeId: trade.row.tradeId,
    chain: trade.row.chain,
    protocol: trade.row.protocol,
    poolAddress: trade.row.poolAddress,
    openedAtMs: trade.row.openedAtMs,
    closedAtMs: trade.row.closedAtMs,
    depositedUsd: trade.row.depositedUsd,
    liveNetPnlUsd: trade.row.live.netPnlUsd ?? null,
    paperNetPnlUsd: trade.row.paper.netPnlUsd ?? null,
    netPnlDriftUsd: trade.comparison.netPnlDriftUsd,
    gasDriftUsd: trade.comparison.gasDriftUsd,
    fillPriceDriftBps: trade.comparison.fillPriceDriftBps,
    driftAlert: trade.comparison.driftAlert,
    incomplete: trade.comparison.incomplete,
  };
}

// ─── Report builder ──────────────────────────────────────────────────────────

function resolveGeneratedAtMs(generatedAtMs: number | undefined): number {
  return generatedAtMs !== undefined && Number.isFinite(generatedAtMs) ? generatedAtMs : Date.now();
}

/**
 * Build the read-only live-vs-paper shadow-drift report. `options.chain`
 * restricts the scope to one settlement chain; a database without the v67
 * table returns an empty report (`tablePresent: false`) instead of failing.
 */
export function buildEvmShadowReportFromDb(
  dbPath: string,
  options: EvmShadowReportOptions = {},
): EvmShadowReport {
  const generatedAtMs = resolveGeneratedAtMs(options.generatedAtMs);
  const chainFilter = options.chain ?? null;
  const scope: ReadonlyArray<EvmShadowChain> = chainFilter === null ? CHAINS : [chainFilter];
  const db = openReadonlyDatabase(dbPath);
  try {
    if (!readTablePresent(db, dbPath)) {
      return {
        generatedAtMs,
        dbPath,
        tablePresent: false,
        chainFilter,
        note: `${EVM_SHADOW_NOTE}; ${TABLE_MISSING_NOTE}`,
        chains: scope.map((chain) => summarizeScope(chain, [], [])),
        overall: summarizeScope("all", [], []),
        trades: [],
      };
    }

    const rows = readTradeRows(db, chainFilter);
    const closedTrades = enrichClosedTrades(rows, options.tolerance);
    return {
      generatedAtMs,
      dbPath,
      tablePresent: true,
      chainFilter,
      note: EVM_SHADOW_NOTE,
      chains: scope.map((chain) =>
        summarizeScope(
          chain,
          rows.filter((row) => row.chain === chain),
          closedTrades.filter((trade) => trade.row.chain === chain),
        ),
      ),
      overall: summarizeScope("all", rows, closedTrades),
      trades: closedTrades.map(tradeDriftOf),
    };
  } finally {
    db.close();
  }
}

// ─── Text renderer ───────────────────────────────────────────────────────────

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatBps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(1)} bps`;
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

function renderSummary(summary: EvmShadowSummary): string {
  return [
    `open ${summary.openCount} | closed ${summary.closedCount} | failed ${summary.failedCount}`,
    `net PnL live ${formatUsd(summary.liveNetPnlUsd)} / paper ${formatUsd(summary.paperNetPnlUsd)}`,
    `gas live ${formatUsd(summary.liveGasUsd)} / paper ${formatUsd(summary.paperGasUsd)}`,
    `drift alerts ${summary.driftAlertCount} | incomplete ${summary.incompleteCount} | max |net PnL| ${formatUsd(summary.maxAbsNetPnlDriftUsd)} | max |gas| ${formatUsd(summary.maxAbsGasDriftUsd)}`,
  ].join(" | ");
}

function renderTrade(trade: EvmShadowTradeDrift): string {
  return `    - ${trade.tradeId} ${trade.chain} ${trade.protocol} ${trade.poolAddress} net ${formatUsd(trade.liveNetPnlUsd)} vs ${formatUsd(trade.paperNetPnlUsd)} | net drift ${formatUsd(trade.netPnlDriftUsd)} | gas drift ${formatUsd(trade.gasDriftUsd)} | fill drift ${formatBps(trade.fillPriceDriftBps)} | ${trade.driftAlert ? "ALERT" : "within tolerance"} | ${trade.incomplete ? "incomplete" : "complete"}`;
}

/** Crisp deterministic text rendering beside the JSON report. */
export function formatEvmShadowReportText(report: EvmShadowReport): string {
  const lines: string[] = [
    `EVM micro-canary shadow drift (evidence only; generated ${formatTimestamp(report.generatedAtMs)})`,
    `  database: ${report.dbPath} (${report.tablePresent ? "table present" : "table absent"})`,
    `  chain scope: ${report.chains.map((summary) => summary.chain).join(", ")}`,
    `  note: ${report.note}`,
    `  overall: ${renderSummary(report.overall)}`,
  ];
  for (const summary of report.chains) {
    lines.push(`  ${summary.chain}: ${renderSummary(summary)}`);
  }
  if (report.trades.length === 0) {
    lines.push("  closed trades: none");
  } else {
    lines.push("  closed trades:");
    for (const trade of report.trades) lines.push(renderTrade(trade));
  }
  return lines.join("\n");
}
