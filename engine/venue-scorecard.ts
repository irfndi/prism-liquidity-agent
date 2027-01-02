/**
 * Read-only venue paper scorecard (`prism forensics --venue-scorecard`,
 * evidence only): Meteora DLMM Classic paper closes, the Meteora DLMM Pro,
 * Raydium CLMM and Orca Whirlpool isolated paper books, and an optional
 * offline Meteora DAMM v2 recorder cohort side by side in one table.
 *
 * Nothing here feeds a live strategy knob, config default or sizing decision.
 * Every monetary/per-ratio metric is priced-only: a venue with no priced
 * closes reports `null` (rendered `n/a`), never a fabricated `$0.00`. The
 * ledger read is Blood-first (`venue-scorecard-ledger` /
 * `venue-scorecard-damm-ledger` over reader-only `bsqlite`); the schema-aware
 * TypeScript reads in this module stay the fallback on any kernel outage and
 * the parity oracle.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  readVenueScorecardDammLedgerRowsKernel,
  readVenueScorecardLedgerRowsKernel,
  type VenueScorecardBookDbRow,
  type VenueScorecardDammBarDbRow,
  type VenueScorecardDammLedgerRows,
  type VenueScorecardDammPoolDbRow,
  type VenueScorecardLedgerKernelDeps,
  type VenueScorecardLedgerRows,
} from "./blood-venue-scorecard-ledger-kernel.js";
import { evaluateDammV2PaperCohort, type DammV2PoolSeries } from "./venues/damm-v2-paper.js";

type VenueScorecardVenueId =
  | "meteora-dlmm-classic"
  | "meteora-dlmm-pro-paper"
  | "raydium-clmm-paper"
  | "orca-whirlpool-paper"
  | "meteora-damm-v2";

interface VenueScorecardRow {
  readonly venue: VenueScorecardVenueId;
  readonly label: string;
  readonly closes: number;
  readonly priced: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly grossFeesUsd: number | null;
  readonly feeRetentionPct: number | null;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly maxDrawdownPct: number | null;
  readonly avgHoldMin: number | null;
  readonly promotionReady: boolean | null;
  readonly wins: number;
  readonly pnlStdDevUsd: number | null;
  readonly firstPricedClosedAtMs: number | null;
  readonly lastPricedClosedAtMs: number | null;
}

export interface VenueScorecardReport {
  readonly generatedAt: number;
  readonly dbPath: string;
  readonly dammDbPath: string | null;
  readonly venues: ReadonlyArray<VenueScorecardRow>;
  readonly note: string;
}

export interface VenueScorecardOptions {
  /** Optional offline `ops/damm-recorder.ts` SQLite capture for the DAMM v2 row. */
  readonly dammDbPath?: string | null | undefined;
  /** Injectable clock for deterministic tests. */
  readonly now?: number | undefined;
}

/** Unified promotion-readiness thresholds (match `engine/venues/damm-v2-paper.ts`). */
const VENUE_SCORECARD_PROMOTION_THRESHOLDS = {
  minPricedCloses: 20,
  minProfitFactor: 1.1,
  minNetPnlUsd: 0,
  maxDrawdownPct: 20,
} as const;

const VENUE_SCORECARD_NOTE =
  "diagnostic evidence only: no strategy knob or default is derived; unpriced closes (realized_pnl_usd NULL/non-finite) are counted but never zero-filled; monetary and ratio metrics are priced-only (null when there are no priced closes, never $0.00); feeRetentionPct = 100 * netPnlUsd / grossFeesUsd (grossFeesUsd is null when any priced close lacks a measured fee); maxDrawdownPct = realized peak-to-trough drawdown / total deposited of priced closes (null when any priced close lacks a positive deposit); avgHoldMin averages closed (closedAt - openedAt) over closed rows with known timestamps; promotionReady is null without priced closes and otherwise requires >= 20 priced closes with no unpriced closes, netPnlUsd > 0, profitFactor >= 1.1 (or unbounded), and maxDrawdownPct <= 20%; wins counts priced closes with realized_pnl_usd > 0; pnlStdDevUsd is the sample standard deviation of priced realized PnL (null below 2 priced closes); firstPricedClosedAtMs/lastPricedClosedAtMs bound the priced closed rows with known close timestamps (null when none); unpriced closes never extend that window";

interface VenueDefinition {
  readonly venue: VenueScorecardVenueId;
  readonly label: string;
}

const CLASSIC_DEFINITION: VenueDefinition = {
  venue: "meteora-dlmm-classic",
  label: "Meteora DLMM Classic",
};
const DLMM_PRO_DEFINITION: VenueDefinition = {
  venue: "meteora-dlmm-pro-paper",
  label: "Meteora DLMM Pro Paper",
};
const RAYDIUM_DEFINITION: VenueDefinition = {
  venue: "raydium-clmm-paper",
  label: "Raydium CLMM Paper",
};
const ORCA_DEFINITION: VenueDefinition = {
  venue: "orca-whirlpool-paper",
  label: "Orca Whirlpool Paper",
};
const DAMM_DEFINITION: VenueDefinition = {
  venue: "meteora-damm-v2",
  label: "Meteora DAMM v2",
};

const ROLLING_WINDOW_SEC = 86_400;

interface VenueScorecardPosition {
  readonly positionId: string;
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly grossFeesUsd: number | null;
  readonly depositedUsd: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

interface ProfitFactorSummary {
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
}

function profitFactorOf(
  pricedCloses: number,
  grossWinsUsd: number,
  grossLossesUsd: number,
): ProfitFactorSummary {
  if (pricedCloses === 0) return { profitFactor: null, profitFactorUnbounded: false };
  if (grossLossesUsd > 0) {
    return { profitFactor: grossWinsUsd / grossLossesUsd, profitFactorUnbounded: false };
  }
  if (grossWinsUsd > 0) return { profitFactor: null, profitFactorUnbounded: true };
  return { profitFactor: 0, profitFactorUnbounded: false };
}

function drawdownUsdOf(priced: ReadonlyArray<VenueScorecardPosition>): number {
  const chronological = [...priced].sort((left, right) => {
    const leftClosed = finiteOrNull(left.closedAt) ?? 0;
    const rightClosed = finiteOrNull(right.closedAt) ?? 0;
    if (leftClosed !== rightClosed) return leftClosed - rightClosed;
    return left.positionId < right.positionId ? -1 : left.positionId > right.positionId ? 1 : 0;
  });
  let running = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const position of chronological) {
    running += finiteOrNull(position.realizedPnlUsd) ?? 0;
    if (running > peak) peak = running;
    maxDrawdown = Math.max(maxDrawdown, peak - running);
  }
  return maxDrawdown;
}

function avgHoldMinOf(positions: ReadonlyArray<VenueScorecardPosition>): number | null {
  let totalMs = 0;
  let measured = 0;
  for (const position of positions) {
    const openedAt = finiteOrNull(position.openedAt);
    const closedAt = finiteOrNull(position.closedAt);
    if (openedAt === null || closedAt === null || closedAt < openedAt) continue;
    totalMs += closedAt - openedAt;
    measured += 1;
  }
  return measured > 0 ? totalMs / measured / 60_000 : null;
}

function sampleStdDevOf(values: ReadonlyArray<number>): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

interface ClosedSpan {
  readonly first: number | null;
  readonly last: number | null;
}

function pricedClosedSpanOf(positions: ReadonlyArray<VenueScorecardPosition>): ClosedSpan {
  let first: number | null = null;
  let last: number | null = null;
  for (const position of positions) {
    const closedAt = finiteOrNull(position.closedAt);
    if (closedAt === null) continue;
    if (first === null || closedAt < first) first = closedAt;
    if (last === null || closedAt > last) last = closedAt;
  }
  return { first, last };
}

interface PricedTotals {
  readonly wins: number;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
  readonly netPnlUsd: number;
  readonly feesUsd: number | null;
  readonly depositedUsd: number | null;
}

function sumMeasuredUsd(
  values: ReadonlyArray<number | null>,
  requirePositive: boolean,
): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null || (requirePositive && value <= 0)) return null;
    total += value;
  }
  return requirePositive && total <= 0 ? null : total;
}

function pricedTotalsOf(priced: ReadonlyArray<VenueScorecardPosition>): PricedTotals {
  let wins = 0;
  let grossWinsUsd = 0;
  let grossLossesUsd = 0;
  let netPnlUsd = 0;
  for (const position of priced) {
    const realized = finiteOrNull(position.realizedPnlUsd) ?? 0;
    netPnlUsd += realized;
    if (realized > 0) {
      wins += 1;
      grossWinsUsd += realized;
    } else if (realized < 0) {
      grossLossesUsd += Math.abs(realized);
    }
  }
  return {
    wins,
    grossWinsUsd,
    grossLossesUsd,
    netPnlUsd,
    feesUsd: sumMeasuredUsd(
      priced.map((position) => finiteOrNull(position.grossFeesUsd)),
      false,
    ),
    depositedUsd: sumMeasuredUsd(
      priced.map((position) => finiteOrNull(position.depositedUsd)),
      true,
    ),
  };
}

function promotionReadyOf(input: {
  readonly closes: number;
  readonly priced: number;
  readonly netPnlUsd: number | null;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly maxDrawdownPct: number | null;
}): boolean | null {
  if (input.priced === 0) return null;
  const thresholds = VENUE_SCORECARD_PROMOTION_THRESHOLDS;
  const profitFactorPass =
    input.profitFactorUnbounded ||
    (input.profitFactor !== null && input.profitFactor >= thresholds.minProfitFactor);
  return (
    input.priced === input.closes &&
    input.priced >= thresholds.minPricedCloses &&
    input.netPnlUsd !== null &&
    input.netPnlUsd > thresholds.minNetPnlUsd &&
    profitFactorPass &&
    input.maxDrawdownPct !== null &&
    input.maxDrawdownPct <= thresholds.maxDrawdownPct
  );
}

function buildVenueRow(
  definition: VenueDefinition,
  positions: ReadonlyArray<VenueScorecardPosition>,
): VenueScorecardRow {
  const closes = positions.length;
  const priced = positions.filter((position) => finiteOrNull(position.realizedPnlUsd) !== null);
  const pricedCount = priced.length;
  const hasPriced = pricedCount > 0;
  const totals = pricedTotalsOf(priced);
  const netPnl = hasPriced ? totals.netPnlUsd : null;
  const grossFees = hasPriced ? totals.feesUsd : null;
  const feeRetentionPct =
    netPnl === null || grossFees === null || grossFees <= 0 ? null : (100 * netPnl) / grossFees;
  const { profitFactor, profitFactorUnbounded } = profitFactorOf(
    pricedCount,
    totals.grossWinsUsd,
    totals.grossLossesUsd,
  );
  const maxDrawdownUsd = hasPriced ? drawdownUsdOf(priced) : null;
  const maxDrawdownPct =
    maxDrawdownUsd === null || totals.depositedUsd === null
      ? null
      : (maxDrawdownUsd / totals.depositedUsd) * 100;
  const closedSpan = pricedClosedSpanOf(priced);
  return {
    venue: definition.venue,
    label: definition.label,
    closes,
    priced: pricedCount,
    winRatePct: hasPriced ? (totals.wins / pricedCount) * 100 : null,
    netPnlUsd: netPnl,
    grossFeesUsd: grossFees,
    feeRetentionPct,
    profitFactor,
    profitFactorUnbounded,
    maxDrawdownPct,
    avgHoldMin: avgHoldMinOf(positions),
    promotionReady: promotionReadyOf({
      closes,
      priced: pricedCount,
      netPnlUsd: netPnl,
      profitFactor,
      profitFactorUnbounded,
      maxDrawdownPct,
    }),
    wins: totals.wins,
    pnlStdDevUsd: sampleStdDevOf(
      priced.map((position) => finiteOrNull(position.realizedPnlUsd) ?? 0),
    ),
    firstPricedClosedAtMs: closedSpan.first,
    lastPricedClosedAtMs: closedSpan.last,
  };
}

function bookRowToPosition(row: VenueScorecardBookDbRow): VenueScorecardPosition {
  return {
    positionId: row.position_id,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    realizedPnlUsd: row.realized_pnl_usd,
    grossFeesUsd: row.fees_usd,
    depositedUsd: row.deposited_usd,
  };
}

interface VenueScorecardInputs {
  readonly classic: ReadonlyArray<VenueScorecardBookDbRow>;
  readonly dlmmPro: ReadonlyArray<VenueScorecardBookDbRow>;
  readonly raydium: ReadonlyArray<VenueScorecardBookDbRow>;
  readonly orca: ReadonlyArray<VenueScorecardBookDbRow>;
  readonly damm?: ReadonlyArray<VenueScorecardPosition> | undefined;
}

function buildVenueScorecardReport(
  dbPath: string,
  dammDbPath: string | null,
  inputs: VenueScorecardInputs,
  generatedAt: number,
): VenueScorecardReport {
  const venues: VenueScorecardRow[] = [
    buildVenueRow(CLASSIC_DEFINITION, inputs.classic.map(bookRowToPosition)),
    buildVenueRow(DLMM_PRO_DEFINITION, inputs.dlmmPro.map(bookRowToPosition)),
    buildVenueRow(RAYDIUM_DEFINITION, inputs.raydium.map(bookRowToPosition)),
    buildVenueRow(ORCA_DEFINITION, inputs.orca.map(bookRowToPosition)),
  ];
  if (inputs.damm !== undefined) {
    venues.push(buildVenueRow(DAMM_DEFINITION, inputs.damm));
  }
  return {
    generatedAt,
    dbPath,
    dammDbPath,
    venues,
    note: VENUE_SCORECARD_NOTE,
  };
}

function hasTable(db: Database, table: string): boolean {
  return (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null
  );
}

function tableColumns(db: Database, table: string): Set<string> {
  // SAFETY: table names are code-owned literals at every call site.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

interface ClassicRow {
  readonly position_id: string;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly fees_usd: number | null;
  readonly deposited_usd: number | null;
}

function readClassicPaperRowsTs(db: Database): VenueScorecardBookDbRow[] {
  if (!hasTable(db, "positions")) return [];
  const columns = tableColumns(db, "positions");
  const openedExpr = columns.has("timestamp") ? "timestamp" : "NULL";
  const closedExpr = columns.has("paper_exited_at")
    ? "COALESCE(closed_at, paper_exited_at)"
    : "closed_at";
  const closedWhere = columns.has("paper_exited_at")
    ? "(closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)"
    : "closed_at IS NOT NULL";
  const paperWhere = columns.has("paper_exited_at")
    ? "(position_id LIKE 'paper-%' OR paper_exited_at IS NOT NULL)"
    : "position_id LIKE 'paper-%'";
  const feesExpr = columns.has("cumulative_fees_claimed_usd")
    ? "cumulative_fees_claimed_usd"
    : "NULL";
  const depositedExpr = columns.has("deposited_usd") ? "deposited_usd" : "NULL";
  const sql = `SELECT position_id, ${openedExpr} AS opened_at, ${closedExpr} AS closed_at,
      realized_pnl_usd, ${feesExpr} AS fees_usd, ${depositedExpr} AS deposited_usd
    FROM positions
    WHERE ${closedWhere} AND ${paperWhere}
    ORDER BY rowid ASC`;
  // SAFETY: the SELECT list is fixed and matches ClassicRow field-for-field.
  const rows = db.query(sql).all() as ClassicRow[];
  return rows.map((row) => ({
    position_id: row.position_id ?? "",
    opened_at: finiteOrNull(row.opened_at),
    closed_at: finiteOrNull(row.closed_at),
    realized_pnl_usd: finiteOrNull(row.realized_pnl_usd),
    fees_usd: finiteOrNull(row.fees_usd),
    deposited_usd: finiteOrNull(row.deposited_usd),
  }));
}

function readVenueBookRowsTs(db: Database, table: string): VenueScorecardBookDbRow[] {
  if (!hasTable(db, table)) return [];
  const sql = `SELECT position_id, opened_at, closed_at, realized_pnl_usd,
      cumulative_fees_usd AS fees_usd, deposited_usd
    FROM ${table}
    WHERE closed_at IS NOT NULL
    ORDER BY rowid ASC`;
  // SAFETY: the SELECT list is fixed and matches ClassicRow field-for-field.
  const rows = db.query(sql).all() as ClassicRow[];
  return rows.map((row) => ({
    position_id: row.position_id ?? "",
    opened_at: finiteOrNull(row.opened_at),
    closed_at: finiteOrNull(row.closed_at),
    realized_pnl_usd: finiteOrNull(row.realized_pnl_usd),
    fees_usd: finiteOrNull(row.fees_usd),
    deposited_usd: finiteOrNull(row.deposited_usd),
  }));
}

function readVenueScorecardLedgerTs(dbPath: string): VenueScorecardLedgerRows {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      classic: readClassicPaperRowsTs(db),
      dlmmPro: readVenueBookRowsTs(db, "dlmm_pro_paper_positions"),
      raydium: readVenueBookRowsTs(db, "raydium_paper_positions"),
      orca: readVenueBookRowsTs(db, "orca_paper_positions"),
    };
  } finally {
    db.close();
  }
}

function readVenueScorecardLedger(
  dbPath: string,
  deps: VenueScorecardLedgerKernelDeps,
): VenueScorecardLedgerRows {
  const kernelRows = readVenueScorecardLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) return kernelRows;
  return readVenueScorecardLedgerTs(dbPath);
}

function rollingSumAt(
  rows: ReadonlyArray<{ readonly tsSec: number; readonly amount: number }>,
  uptoIndex: number,
): number | null {
  const cutoff = rows[uptoIndex]?.tsSec;
  if (cutoff === undefined || !Number.isFinite(cutoff)) return null;
  const lowerBound = cutoff - ROLLING_WINDOW_SEC + 1;
  let sum = 0;
  for (let index = uptoIndex; index >= 0; index -= 1) {
    const row = rows[index];
    if (row === undefined || row.tsSec < lowerBound) break;
    if (!Number.isFinite(row.tsSec) || !Number.isFinite(row.amount) || row.amount < 0) {
      return null;
    }
    sum += row.amount;
  }
  return sum;
}

function dammSeriesFromRows(rows: VenueScorecardDammLedgerRows): DammV2PoolSeries[] {
  const barsByPool = new Map<string, VenueScorecardDammBarDbRow[]>();
  for (const bar of rows.bars) {
    const list = barsByPool.get(bar.pool);
    if (list === undefined) barsByPool.set(bar.pool, [bar]);
    else list.push(bar);
  }
  return rows.pools.map((pool: VenueScorecardDammPoolDbRow) => {
    const bars = [...(barsByPool.get(pool.address) ?? [])].sort(
      (left, right) => left.ts_sec - right.ts_sec,
    );
    const feeRatePpm =
      pool.fee_rate_ppm !== null &&
      Number.isFinite(pool.fee_rate_ppm) &&
      pool.fee_rate_ppm >= 0 &&
      pool.fee_rate_ppm <= 1_000_000
        ? pool.fee_rate_ppm
        : null;
    const volumePoints = bars.map((bar) => ({ tsSec: bar.ts_sec, amount: bar.volume_usd }));
    const feePoints = bars.map((bar) => ({
      tsSec: bar.ts_sec,
      amount:
        bar.fees_usd !== null
          ? bar.fees_usd
          : feeRatePpm !== null
            ? bar.volume_usd * (feeRatePpm / 1_000_000)
            : Number.NaN,
    }));
    const snapshots = bars.map((bar, index) => ({
      tsSec: bar.ts_sec,
      priceUsd: finiteOrNull(bar.close),
      tvlUsd: finiteOrNull(pool.dex_liquidity_usd),
      volume24hUsd: rollingSumAt(volumePoints, index),
      fees24hUsd: rollingSumAt(feePoints, index),
      poolCreatedAtMs: finiteOrNull(pool.created_at_ms),
    }));
    return { poolAddress: pool.address, snapshots };
  });
}

function readDammRowsTs(dbPath: string): VenueScorecardDammLedgerRows {
  if (!existsSync(dbPath)) {
    throw new Error(`DAMM recorder database not found: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const poolsColumns = tableColumns(db, "pools");
    const barsColumns = tableColumns(db, "bars");
    const requiredPools = ["address", "created_at_ms", "dex_liquidity_usd"] as const;
    const requiredBars = ["pool", "ts_sec", "close", "volume_usd"] as const;
    const missing = [
      ...requiredPools.filter((column) => !poolsColumns.has(column)).map((c) => `pools.${c}`),
      ...requiredBars.filter((column) => !barsColumns.has(column)).map((c) => `bars.${c}`),
    ];
    if (missing.length > 0) {
      throw new Error(
        `database is not a damm-recorder capture (missing columns: ${missing.join(", ")})`,
      );
    }
    // `fee_rate_ppm` is the recorder's STEADY-STATE/floor rate: a decaying
    // launch sniper tax is recorded separately (`fee_rate_current_ppm` +
    // `fee_scheduler_sniper_tax`) and never extrapolated as steady APR here.
    const feeRateExpr = poolsColumns.has("fee_rate_ppm") ? "fee_rate_ppm" : "NULL AS fee_rate_ppm";
    // SAFETY: the SELECT list is fixed and matches the local pool row fields.
    const poolRows = db
      .query(
        `SELECT address, created_at_ms, dex_liquidity_usd, ${feeRateExpr}
         FROM pools ORDER BY address ASC`,
      )
      .all() as Array<{
      address: string;
      created_at_ms: number | null;
      dex_liquidity_usd: number | null;
      fee_rate_ppm: number | null;
    }>;
    const barFeeExpr = barsColumns.has("fees_usd") ? "fees_usd" : "NULL AS fees_usd";
    // SAFETY: the SELECT list is fixed and matches the local bar row fields.
    const barRows = db
      .query(
        `SELECT pool, ts_sec, close, volume_usd, ${barFeeExpr}
         FROM bars ORDER BY pool ASC, ts_sec ASC`,
      )
      .all() as Array<{
      pool: string;
      ts_sec: number;
      close: number;
      volume_usd: number;
      fees_usd: number | null;
    }>;
    return {
      pools: poolRows.map((row) => ({
        address: row.address,
        created_at_ms: finiteOrNull(row.created_at_ms),
        dex_liquidity_usd: finiteOrNull(row.dex_liquidity_usd),
        fee_rate_ppm: finiteOrNull(row.fee_rate_ppm),
      })),
      bars: barRows.map((row) => ({
        pool: row.pool,
        ts_sec: row.ts_sec,
        close: row.close,
        volume_usd: row.volume_usd,
        fees_usd: finiteOrNull(row.fees_usd),
      })),
    };
  } finally {
    db.close();
  }
}

function readDammRows(
  dbPath: string,
  deps: VenueScorecardLedgerKernelDeps,
): VenueScorecardDammLedgerRows {
  const kernelRows = readVenueScorecardDammLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) return kernelRows;
  return readDammRowsTs(dbPath);
}

function readDammScorecardPositions(
  dammDbPath: string,
  deps: VenueScorecardLedgerKernelDeps,
): VenueScorecardPosition[] {
  if (!existsSync(dammDbPath)) {
    throw new Error(`DAMM recorder database not found: ${dammDbPath}`);
  }
  const rows = readDammRows(dammDbPath, deps);
  const report = evaluateDammV2PaperCohort({ pools: dammSeriesFromRows(rows) });
  const positions: VenueScorecardPosition[] = [];
  for (const position of report.positions) {
    if (position.status !== "closed") continue;
    positions.push({
      positionId: position.positionId,
      openedAt: position.openedAtMs,
      closedAt: position.closedAtMs,
      realizedPnlUsd: position.realizedPnlUsd,
      grossFeesUsd: position.accruedFeesUsd,
      depositedUsd: position.depositedUsd,
    });
  }
  return positions;
}

/**
 * Read-only venue paper scorecard over the Prism ledger (classic + isolated
 * venue books) and an optional offline DAMM v2 recorder capture.
 */
export function readVenueScorecardReport(
  dbPath: string,
  options: VenueScorecardOptions = {},
  deps: VenueScorecardLedgerKernelDeps = {},
): VenueScorecardReport {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const rows = readVenueScorecardLedger(dbPath, deps);
  const dammDbPath = options.dammDbPath ?? null;
  const generatedAt = options.now ?? Date.now();
  const damm = dammDbPath === null ? undefined : readDammScorecardPositions(dammDbPath, deps);
  return buildVenueScorecardReport(
    dbPath,
    dammDbPath,
    {
      classic: rows.classic,
      dlmmPro: rows.dlmmPro,
      raydium: rows.raydium,
      orca: rows.orca,
      ...(damm === undefined ? undefined : { damm }),
    },
    generatedAt,
  );
}
