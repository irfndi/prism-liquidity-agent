/**
 * Read-only RWA readiness forensic report (Issue #576 Slice 2).
 *
 * Classifies observed pools (`pool_snapshots` / `positions`) with the pure
 * `engine/rwa-registry.ts` classifier, evaluates every pool against the narrow
 * Spot paper eligibility helper across all three session postures, and splits
 * closed-position PnL by RWA class. Evidence only: no trading authority, no
 * fabricated mint addresses/TVL/APR, and unpriced closes (`realized_pnl_usd`
 * NULL) are never zero-filled — monetary summaries stay `null` when a class
 * has no priced closes.
 */
import { statSync } from "node:fs";
import { Database } from "bun:sqlite";
import { classifyLedgerRow } from "./ledger-classification.js";
import {
  classifyRwaPool,
  evaluateRwaPaperEligibility,
  parseRwaMintsAllowlist,
  type RwaPaperEligibilityRejectionReason,
  type RwaPoolInput,
  type RwaPoolStats,
  type RwaSessionPosture,
} from "./rwa-registry.js";
import { classifyTokenizedStockLeg } from "./stock-lookalike.js";
import type { StatsProvenance } from "./types.js";

const RWA_READINESS_NOTE =
  "evidence only — read-only RWA provenance, stock-lookalike, and paper-eligibility audit; no trading authority; never fabricates mints, TVL, or APR; eligibility requires datapi-measured stats (raw fees_24h_usd, never stored APR); non-economic quarantined closes (empty reap / tx_history_backfill / zero fill / zero deposit) are excluded from economic PnL and counted separately in quarantinedCloses; unpriced closes (realized_pnl_usd NULL) are counted separately, monetary summaries stay null/n/a when pricedCloses is 0, and grossFeesUsd stays null when any priced close lacks a finite measured fee";

const EMPTY_RWA_MINTS_WARNING =
  "No RWA_MINTS configured — all ticker-matching pools classify as stock-lookalike; pass --rwa-mints or configure RWA_MINTS.";

const SESSION_POSTURES: ReadonlyArray<RwaSessionPosture> = [
  "market-hours-only",
  "off-hours-only",
  "always",
];

const REJECTION_REASONS: ReadonlyArray<RwaPaperEligibilityRejectionReason> = [
  "non-rwa-pool",
  "stock-lookalike",
  "lookalike-leg",
  "unmeasured-stats",
  "invalid-stats",
  "invalid-thresholds",
  "tvl-below-floor",
  "fee-apr-below-floor",
  "invalid-timestamp",
  "invalid-session-config",
  "market-hours-closed",
  "market-hours-open",
];

export interface RwaReadinessPoolRow {
  readonly poolAddress: string;
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  readonly tvlUsd: number | null;
  readonly fees24hUsd?: number | null;
  readonly feeAprPct: number | null;
  readonly statsSource: StatsProvenance | null;
  readonly observedAtMs: number | null;
}

export interface RwaReadinessClosedPositionRow {
  readonly positionId?: string | null | undefined;
  readonly poolAddress: string;
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  readonly realizedPnlUsd: number | null;
  readonly feesClaimedUsd: number | null;
  readonly depositedUsd?: number | null;
  readonly provenanceKind?: string | null;
  readonly emptyReap?: boolean | null;
  readonly entryFillVerified?: boolean | null;
  readonly repaired?: boolean | null | undefined;
}

interface RwaReadinessSqliteSource {
  readonly kind: "sqlite";
  readonly dbPath: string;
}

interface RwaReadinessRowsSource {
  readonly kind: "rows";
  readonly pools: ReadonlyArray<RwaReadinessPoolRow>;
  readonly closedPositions?: ReadonlyArray<RwaReadinessClosedPositionRow>;
}

type RwaReadinessSource = RwaReadinessSqliteSource | RwaReadinessRowsSource;

interface RwaReadinessOptions {
  readonly rwaMints?: string | null | undefined;
  readonly nowMs?: number | null | undefined;
  readonly minTvlUsd?: number | undefined;
  readonly minFeeAprPct?: number | undefined;
  readonly preCloseBufferMinutes?: number | undefined;
  readonly generatedAtMs?: number | undefined;
}

export type RwaReadinessInput = RwaReadinessSource & RwaReadinessOptions;

interface RwaReadinessCounts {
  readonly totalPools: number;
  readonly verifiedRwa: number;
  readonly stockLookalike: number;
  readonly nonRwa: number;
}

type RwaPostureRejectionCounts = Readonly<Record<RwaPaperEligibilityRejectionReason, number>>;

interface RwaPostureSummary {
  readonly eligible: number;
  readonly rejected: number;
  readonly byReason: RwaPostureRejectionCounts;
}

type RwaEligibilityByPosture = Readonly<Record<RwaSessionPosture, RwaPostureSummary>>;

type RwaPostureVerdict =
  | { readonly eligible: true; readonly reason: "eligible"; readonly feeAprPct: number }
  | {
      readonly eligible: false;
      readonly reason: RwaPaperEligibilityRejectionReason;
      readonly feeAprPct: number | null;
    };

interface RwaLookalikePoolEntry {
  readonly poolAddress: string;
  readonly pair: string;
  readonly matchedTickers: ReadonlyArray<string>;
  readonly tvlUsd: number | null;
}

interface RwaVerifiedPoolEntry {
  readonly poolAddress: string;
  readonly pair: string;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  readonly matchedMints: ReadonlyArray<string>;
  readonly provenance: "registry" | "operator-allowlist";
  readonly requiresUsEquityHours: boolean;
  readonly lookalikeLeg: "x" | "y" | null;
  readonly lookalikeSymbol: string | null;
  readonly tvlUsd: number | null;
  readonly feeAprPct: number | null;
  readonly statsSource: StatsProvenance | null;
  readonly observedAtMs: number | null;
  readonly eligibilityByPosture: Readonly<Record<RwaSessionPosture, RwaPostureVerdict>>;
}

interface RwaClosedPnlSummary {
  readonly closes: number;
  readonly pricedCloses: number;
  readonly unpricedCloses: number;
  readonly quarantinedCloses: number;
  readonly wins: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly grossFeesUsd: number | null;
}

interface RwaClosedPnlByClass {
  readonly verifiedRwa: RwaClosedPnlSummary;
  readonly stockLookalike: RwaClosedPnlSummary;
  readonly nonRwa: RwaClosedPnlSummary;
}

export interface RwaReadinessReport {
  readonly generatedAtMs: number;
  readonly evaluatedAtMs: number | null;
  readonly rwaMintsConfiguredCount: number;
  readonly invalidRwaMints: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly counts: RwaReadinessCounts;
  readonly eligibilityByPosture: RwaEligibilityByPosture;
  readonly lookalikePools: ReadonlyArray<RwaLookalikePoolEntry>;
  readonly verifiedRwaPools: ReadonlyArray<RwaVerifiedPoolEntry>;
  readonly closedPnlByClass: RwaClosedPnlByClass;
  readonly note: string;
}

interface MutablePostureSummary {
  eligible: number;
  rejected: number;
  byReason: Record<RwaPaperEligibilityRejectionReason, number>;
}

interface ClosedClassAccumulator {
  closes: number;
  quarantinedCloses: number;
  pricedCloses: number;
  wins: number;
  netPnlUsd: number;
  grossFeesUsd: number;
  grossFeesUnknown: boolean;
}

interface EvaluationContext {
  readonly nowMs: number | null;
  readonly minTvlUsd: number | undefined;
  readonly minFeeAprPct: number | undefined;
  readonly preCloseBufferMinutes: number | undefined;
}

function isValidTimestamp(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}

function resolveGeneratedAtMs(value: number | undefined): number {
  if (value === undefined) return Date.now();
  if (!isValidTimestamp(value)) throw new RangeError("Invalid generatedAtMs timestamp");
  return value;
}

function finiteOrNull(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) ? value : null;
}

function nonEmptyOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeStatsSource(value: string | null | undefined): StatsProvenance | null {
  if (value === null || value === undefined) return null;
  if (value === "datapi" || value === "geckoterminal" || value === "heuristic") return value;
  return value.trim().length === 0 ? null : "unknown";
}

function normalizePoolRow(row: RwaReadinessPoolRow): RwaReadinessPoolRow {
  const observedAtMs = finiteOrNull(row.observedAtMs);
  const tvlUsd = finiteOrNull(row.tvlUsd);
  const fees24hUsd = finiteOrNull(row.fees24hUsd);
  const statsSource = row.statsSource ?? null;
  const storedOrProvidedApr = finiteOrNull(row.feeAprPct);
  const feeAprPct =
    statsSource === "datapi"
      ? (storedOrProvidedApr ?? measuredFeeAprPct(statsSource, tvlUsd, fees24hUsd))
      : null;
  return {
    poolAddress: row.poolAddress.trim(),
    tokenXMint: nonEmptyOrNull(row.tokenXMint),
    tokenYMint: nonEmptyOrNull(row.tokenYMint),
    tokenXSymbol: nonEmptyOrNull(row.tokenXSymbol),
    tokenYSymbol: nonEmptyOrNull(row.tokenYSymbol),
    tvlUsd,
    fees24hUsd,
    feeAprPct,
    statsSource,
    observedAtMs: observedAtMs !== null && isValidTimestamp(observedAtMs) ? observedAtMs : null,
  };
}

function normalizeClosedRow(row: RwaReadinessClosedPositionRow): RwaReadinessClosedPositionRow {
  return {
    positionId: row.positionId ?? null,
    poolAddress: row.poolAddress.trim(),
    tokenXMint: nonEmptyOrNull(row.tokenXMint),
    tokenYMint: nonEmptyOrNull(row.tokenYMint),
    tokenXSymbol: nonEmptyOrNull(row.tokenXSymbol),
    tokenYSymbol: nonEmptyOrNull(row.tokenYSymbol),
    realizedPnlUsd: finiteOrNull(row.realizedPnlUsd),
    feesClaimedUsd: finiteOrNull(row.feesClaimedUsd),
    depositedUsd: finiteOrNull(row.depositedUsd),
    provenanceKind: row.provenanceKind ?? null,
    emptyReap: row.emptyReap ?? null,
    entryFillVerified: row.entryFillVerified ?? null,
    repaired: row.repaired ?? null,
  };
}

/**
 * Deduplicate pool rows by address, keeping the latest `observedAtMs` (rows
 * with no timestamp lose to a timestamped duplicate; a later row wins ties).
 */
function dedupePoolRows(rows: ReadonlyArray<RwaReadinessPoolRow>): RwaReadinessPoolRow[] {
  const byAddress = new Map<string, RwaReadinessPoolRow>();
  for (const raw of rows) {
    const row = normalizePoolRow(raw);
    if (row.poolAddress.length === 0) continue;
    const existing = byAddress.get(row.poolAddress);
    if (existing === undefined) {
      byAddress.set(row.poolAddress, row);
      continue;
    }
    const existingAt = existing.observedAtMs ?? Number.NEGATIVE_INFINITY;
    const nextAt = row.observedAtMs ?? Number.NEGATIVE_INFINITY;
    if (nextAt >= existingAt) byAddress.set(row.poolAddress, row);
  }
  return [...byAddress.values()].sort((left, right) =>
    left.poolAddress.localeCompare(right.poolAddress),
  );
}

function enrichClosedRows(
  rows: ReadonlyArray<RwaReadinessClosedPositionRow>,
  poolsByAddress: ReadonlyMap<string, RwaReadinessPoolRow>,
): RwaReadinessClosedPositionRow[] {
  return rows.map((raw) => {
    const row = normalizeClosedRow(raw);
    const pool = poolsByAddress.get(row.poolAddress);
    if (pool === undefined) return row;
    return {
      ...row,
      // Pool metadata supplies a missing leg only when a legacy row predates
      // the mint/symbol columns — the pool address's pair is immutable.
      tokenXMint: row.tokenXMint ?? pool.tokenXMint,
      tokenYMint: row.tokenYMint ?? pool.tokenYMint,
      tokenXSymbol: row.tokenXSymbol ?? pool.tokenXSymbol,
      tokenYSymbol: row.tokenYSymbol ?? pool.tokenYSymbol,
    };
  });
}

function pairLabel(tokenXSymbol: string | null, tokenYSymbol: string | null): string {
  return `${tokenXSymbol ?? "?"}/${tokenYSymbol ?? "?"}`;
}

function poolInputFor(
  row: Pick<RwaReadinessPoolRow, "tokenXMint" | "tokenYMint" | "tokenXSymbol" | "tokenYSymbol">,
  rwaMints: ReadonlySet<string>,
): RwaPoolInput {
  return {
    tokenXMint: row.tokenXMint,
    tokenYMint: row.tokenYMint,
    tokenXSymbol: row.tokenXSymbol,
    tokenYSymbol: row.tokenYSymbol,
    rwaMints,
  };
}

function statsForRow(row: RwaReadinessPoolRow): RwaPoolStats {
  return {
    statsSource: row.statsSource,
    tvlUsd: row.tvlUsd,
    fees24hUsd: row.fees24hUsd ?? null,
  };
}

function evaluatePosture(
  row: RwaReadinessPoolRow,
  rwaMints: ReadonlySet<string>,
  posture: RwaSessionPosture,
  context: EvaluationContext,
): RwaPostureVerdict {
  const verdict = evaluateRwaPaperEligibility({
    pool: poolInputFor(row, rwaMints),
    stats: statsForRow(row),
    nowMs: context.nowMs,
    sessionPosture: posture,
    preCloseBufferMinutes: context.preCloseBufferMinutes,
    minTvlUsd: context.minTvlUsd,
    minFeeAprPct: context.minFeeAprPct,
  });
  if (verdict.eligible) {
    return { eligible: true, reason: "eligible", feeAprPct: verdict.feeAprPct };
  }
  return { eligible: false, reason: verdict.reason, feeAprPct: verdict.feeAprPct };
}

function emptyRejectionReasonCounts(): Record<RwaPaperEligibilityRejectionReason, number> {
  return {
    "non-rwa-pool": 0,
    "stock-lookalike": 0,
    "lookalike-leg": 0,
    "unmeasured-stats": 0,
    "invalid-stats": 0,
    "invalid-thresholds": 0,
    "tvl-below-floor": 0,
    "fee-apr-below-floor": 0,
    "invalid-timestamp": 0,
    "invalid-session-config": 0,
    "market-hours-closed": 0,
    "market-hours-open": 0,
  };
}

function emptyPostureSummary(): MutablePostureSummary {
  return { eligible: 0, rejected: 0, byReason: emptyRejectionReasonCounts() };
}

function emptyEligibilityByPosture(): Record<RwaSessionPosture, MutablePostureSummary> {
  return {
    "market-hours-only": emptyPostureSummary(),
    "off-hours-only": emptyPostureSummary(),
    always: emptyPostureSummary(),
  };
}

function evaluateAllPostures(
  row: RwaReadinessPoolRow,
  rwaMints: ReadonlySet<string>,
  context: EvaluationContext,
): Record<RwaSessionPosture, RwaPostureVerdict> {
  return {
    "market-hours-only": evaluatePosture(row, rwaMints, "market-hours-only", context),
    "off-hours-only": evaluatePosture(row, rwaMints, "off-hours-only", context),
    always: evaluatePosture(row, rwaMints, "always", context),
  };
}

function lookalikeTickersFor(
  row: RwaReadinessPoolRow,
  rwaMints: ReadonlySet<string>,
  fallbackTicker: string | null,
): string[] {
  const tickers: string[] = [];
  const legs = [
    classifyTokenizedStockLeg({
      symbol: row.tokenXSymbol,
      mint: row.tokenXMint,
      rwaMints,
    }),
    classifyTokenizedStockLeg({
      symbol: row.tokenYSymbol,
      mint: row.tokenYMint,
      rwaMints,
    }),
  ];
  for (const leg of legs) {
    if (!leg.isStockLookalike || leg.matchedTicker === null) continue;
    if (!tickers.includes(leg.matchedTicker)) tickers.push(leg.matchedTicker);
  }
  if (tickers.length === 0 && fallbackTicker !== null) tickers.push(fallbackTicker);
  return tickers;
}

function emptyClosedAccumulator(): ClosedClassAccumulator {
  return {
    closes: 0,
    quarantinedCloses: 0,
    pricedCloses: 0,
    wins: 0,
    netPnlUsd: 0,
    grossFeesUsd: 0,
    grossFeesUnknown: false,
  };
}

function isQuarantinedClosedRow(row: RwaReadinessClosedPositionRow): boolean {
  const classification = classifyLedgerRow({
    depositedUsd: row.depositedUsd,
    realizedPnlUsd: row.realizedPnlUsd,
    provenanceKind: row.provenanceKind,
    emptyReap: row.emptyReap,
    entryFillVerified: row.entryFillVerified,
    repaired: row.repaired,
  });
  return !classification.economic && classification.quarantineReason !== null;
}

function accumulateClosedPosition(
  acc: ClosedClassAccumulator,
  row: RwaReadinessClosedPositionRow,
): void {
  if (isQuarantinedClosedRow(row)) {
    acc.quarantinedCloses += 1;
    return;
  }
  acc.closes += 1;
  const pnl = row.realizedPnlUsd;
  if (pnl === null || !Number.isFinite(pnl)) return;
  acc.pricedCloses += 1;
  if (pnl > 0) acc.wins += 1;
  acc.netPnlUsd += pnl;
  const fees = row.feesClaimedUsd;
  if (fees === null || !Number.isFinite(fees)) {
    acc.grossFeesUnknown = true;
    return;
  }
  acc.grossFeesUsd += fees;
}

function closedPnlSummary(acc: ClosedClassAccumulator): RwaClosedPnlSummary {
  const hasPriced = acc.pricedCloses > 0;
  return {
    closes: acc.closes,
    pricedCloses: acc.pricedCloses,
    unpricedCloses: acc.closes - acc.pricedCloses,
    quarantinedCloses: acc.quarantinedCloses,
    wins: acc.wins,
    winRatePct: hasPriced ? (acc.wins / acc.pricedCloses) * 100 : null,
    netPnlUsd: hasPriced ? acc.netPnlUsd : null,
    grossFeesUsd: hasPriced && !acc.grossFeesUnknown ? acc.grossFeesUsd : null,
  };
}

// ─── Read-only SQLite access ────────────────────────────────────────────────

function tableExists(db: Database, table: string): boolean {
  // SAFETY: sqlite_master rows carry the projected integer `present` column.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | null;
  return row?.present === 1;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function columnExpr(db: Database, table: string, column: string): string {
  return hasColumn(db, table, column) ? column : "NULL";
}

function aliasedColumnExpr(db: Database, table: string, alias: string, column: string): string {
  return hasColumn(db, table, column) ? `${alias}.${column}` : "NULL";
}

function assertReadableDatabasePath(dbPath: string): void {
  let stats;
  try {
    stats = statSync(dbPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`RWA readiness database not found: ${dbPath}`);
    }
    throw new Error(`RWA readiness database is unreadable: ${dbPath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`RWA readiness database is not a regular file: ${dbPath}`);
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
    throw new Error(`RWA readiness database is unreadable: ${dbPath}`);
  }
}

interface SnapshotSqlRow {
  readonly pool_address: string | null;
  readonly timestamp: number | null;
  readonly tvl_usd: number | null;
  readonly fees_24h_usd: number | null;
  readonly stats_source: string | null;
  readonly token_x_mint: string | null;
  readonly token_y_mint: string | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
}

/** Measured fee APR from raw fees/TVL — datapi-only, never a stored/modeled fallback. */
function measuredFeeAprPct(
  statsSource: StatsProvenance | null,
  tvlUsd: number | null,
  fees24hUsd: number | null,
): number | null {
  if (statsSource !== "datapi") return null;
  if (tvlUsd === null || tvlUsd <= 0 || fees24hUsd === null) return null;
  if (!Number.isFinite(tvlUsd) || !Number.isFinite(fees24hUsd) || fees24hUsd < 0) return null;
  const apr = (fees24hUsd * 365 * 100) / tvlUsd;
  return Number.isFinite(apr) ? apr : null;
}

function snapshotRowToPool(row: SnapshotSqlRow): RwaReadinessPoolRow | null {
  const poolAddress = row.pool_address?.trim() ?? "";
  if (poolAddress.length === 0) return null;
  const tvlUsd = finiteOrNull(row.tvl_usd);
  const fees24hUsd = finiteOrNull(row.fees_24h_usd);
  const statsSource = normalizeStatsSource(row.stats_source);
  return {
    poolAddress,
    tokenXMint: nonEmptyOrNull(row.token_x_mint),
    tokenYMint: nonEmptyOrNull(row.token_y_mint),
    tokenXSymbol: nonEmptyOrNull(row.token_x_symbol),
    tokenYSymbol: nonEmptyOrNull(row.token_y_symbol),
    tvlUsd,
    fees24hUsd,
    feeAprPct: measuredFeeAprPct(statsSource, tvlUsd, fees24hUsd),
    statsSource,
    observedAtMs: finiteOrNull(row.timestamp),
  };
}

function readLatestSnapshotPools(db: Database): RwaReadinessPoolRow[] {
  if (
    !tableExists(db, "pool_snapshots") ||
    !hasColumn(db, "pool_snapshots", "pool_address") ||
    !hasColumn(db, "pool_snapshots", "timestamp")
  ) {
    return [];
  }
  const sql = `SELECT s.pool_address AS pool_address,
        s.timestamp AS timestamp,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "tvl_usd")} AS tvl_usd,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "fees_24h_usd")} AS fees_24h_usd,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "stats_source")} AS stats_source,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "token_x_mint")} AS token_x_mint,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "token_y_mint")} AS token_y_mint,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "token_x_symbol")} AS token_x_symbol,
        ${aliasedColumnExpr(db, "pool_snapshots", "s", "token_y_symbol")} AS token_y_symbol
      FROM pool_snapshots s
      JOIN (
        SELECT pool_address AS pool_address, MAX(timestamp) AS max_timestamp
        FROM pool_snapshots
        GROUP BY pool_address
      ) latest
        ON latest.pool_address = s.pool_address AND latest.max_timestamp = s.timestamp
      ORDER BY s.pool_address ASC, s.timestamp DESC, s.rowid DESC`;
  // SAFETY: the SELECT list is fixed and matches SnapshotSqlRow field-for-field (or NULL literals).
  const rows = db.query(sql).all() as SnapshotSqlRow[];
  const pools: RwaReadinessPoolRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const pool = snapshotRowToPool(row);
    if (pool === null) continue;
    // Deterministic newest-rowid-wins tie-break on equal timestamps.
    if (seen.has(pool.poolAddress)) continue;
    seen.add(pool.poolAddress);
    pools.push(pool);
  }
  return pools;
}

interface PositionPoolSqlRow {
  readonly pool_address: string | null;
  readonly token_x_mint: string | null;
  readonly token_y_mint: string | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly observed_at: number | null;
}

function positionPoolRowToRwaPool(row: PositionPoolSqlRow): RwaReadinessPoolRow | null {
  const poolAddress = row.pool_address?.trim() ?? "";
  if (poolAddress.length === 0) return null;
  return {
    poolAddress,
    tokenXMint: nonEmptyOrNull(row.token_x_mint),
    tokenYMint: nonEmptyOrNull(row.token_y_mint),
    tokenXSymbol: nonEmptyOrNull(row.token_x_symbol),
    tokenYSymbol: nonEmptyOrNull(row.token_y_symbol),
    // No snapshot observation exists for this pool: stats stay unknown/null.
    tvlUsd: null,
    fees24hUsd: null,
    feeAprPct: null,
    statsSource: null,
    observedAtMs: finiteOrNull(row.observed_at),
  };
}

function readPositionPoolRows(db: Database): RwaReadinessPoolRow[] {
  if (!tableExists(db, "positions") || !hasColumn(db, "positions", "pool_address")) return [];
  const hasTimestamp = hasColumn(db, "positions", "timestamp");
  const timestampKey = hasTimestamp ? "COALESCE(timestamp, 0)" : "rowid";
  const sql = `SELECT p.pool_address AS pool_address,
        ${aliasedColumnExpr(db, "positions", "p", "token_x_mint")} AS token_x_mint,
        ${aliasedColumnExpr(db, "positions", "p", "token_y_mint")} AS token_y_mint,
        ${aliasedColumnExpr(db, "positions", "p", "token_x_symbol")} AS token_x_symbol,
        ${aliasedColumnExpr(db, "positions", "p", "token_y_symbol")} AS token_y_symbol,
        ${hasTimestamp ? "p.timestamp" : "NULL"} AS observed_at
      FROM positions p
      JOIN (
        SELECT pool_address AS pool_address, MAX(${timestampKey}) AS max_timestamp
        FROM positions
        GROUP BY pool_address
      ) latest
        ON latest.pool_address = p.pool_address
        AND ${hasTimestamp ? "COALESCE(p.timestamp, 0)" : "p.rowid"} = latest.max_timestamp
      ORDER BY p.pool_address ASC, ${timestampKey} DESC, p.rowid DESC`;
  // SAFETY: the SELECT list is fixed and matches PositionPoolSqlRow field-for-field (or NULL literals).
  const rows = db.query(sql).all() as PositionPoolSqlRow[];
  const pools: RwaReadinessPoolRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const pool = positionPoolRowToRwaPool(row);
    if (pool === null || seen.has(pool.poolAddress)) continue;
    seen.add(pool.poolAddress);
    pools.push(pool);
  }
  return pools;
}

interface ClosedPositionSqlRow {
  readonly position_id: string | null;
  readonly pool_address: string | null;
  readonly token_x_mint: string | null;
  readonly token_y_mint: string | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly realized_pnl_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly deposited_usd: number | null;
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
}

function hasPositionEvents(db: Database): boolean {
  if (!tableExists(db, "position_events")) return false;
  return (
    hasColumn(db, "position_events", "position_id") &&
    hasColumn(db, "position_events", "event") &&
    hasColumn(db, "position_events", "metadata") &&
    hasColumn(db, "position_events", "created_at")
  );
}

function closedPositionCondition(db: Database): string | null {
  const hasClosed = hasColumn(db, "positions", "closed_at");
  const hasPaperExited = hasColumn(db, "positions", "paper_exited_at");
  if (!hasClosed && !hasPaperExited) return null;
  if (hasClosed && hasPaperExited) return "(closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)";
  return hasClosed ? "closed_at IS NOT NULL" : "paper_exited_at IS NOT NULL";
}

interface ClosedEventMetadataExprs {
  readonly provenanceKind: string;
  readonly emptyReap: string;
  readonly entryFillVerified: string;
  readonly repaired: string;
}

function closedEventMetadataExprs(db: Database): ClosedEventMetadataExprs {
  if (!hasPositionEvents(db) || !hasColumn(db, "positions", "position_id")) {
    return {
      provenanceKind: "NULL",
      emptyReap: "NULL",
      entryFillVerified: "NULL",
      repaired: "NULL",
    };
  }
  return {
    provenanceKind: `(SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
         FROM position_events e
         LEFT JOIN position_events e2
           ON e2.position_id = e.position_id AND e2.event = 'ENTER'
        WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
        ORDER BY e.created_at, e.rowid LIMIT 1)`,
    emptyReap: `(SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
        WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
        ORDER BY e.created_at, e.rowid LIMIT 1)`,
    entryFillVerified: `(SELECT json_extract(e.metadata, '$.fillVerified') FROM position_events e
        WHERE e.position_id = positions.position_id AND e.event = 'ENTER'
        ORDER BY e.created_at, e.rowid LIMIT 1)`,
    repaired: `(SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
        WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
        ORDER BY e.created_at, e.rowid LIMIT 1)`,
  };
}

function closedPositionSqlRowToRwaRow(row: ClosedPositionSqlRow): RwaReadinessClosedPositionRow {
  return {
    positionId: row.position_id,
    poolAddress: row.pool_address?.trim() ?? "",
    tokenXMint: nonEmptyOrNull(row.token_x_mint),
    tokenYMint: nonEmptyOrNull(row.token_y_mint),
    tokenXSymbol: nonEmptyOrNull(row.token_x_symbol),
    tokenYSymbol: nonEmptyOrNull(row.token_y_symbol),
    realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
    feesClaimedUsd: finiteOrNull(row.cumulative_fees_claimed_usd),
    depositedUsd: finiteOrNull(row.deposited_usd),
    provenanceKind: nonEmptyOrNull(row.provenance_kind),
    emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
    entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
    repaired: row.repaired_flag === 1,
  };
}

function readClosedPositionRows(db: Database): RwaReadinessClosedPositionRow[] {
  if (!tableExists(db, "positions") || !hasColumn(db, "positions", "pool_address")) return [];
  const condition = closedPositionCondition(db);
  if (condition === null) return [];
  const events = closedEventMetadataExprs(db);
  const sql = `SELECT ${columnExpr(db, "positions", "position_id")} AS position_id,
        pool_address,
        ${columnExpr(db, "positions", "token_x_mint")} AS token_x_mint,
        ${columnExpr(db, "positions", "token_y_mint")} AS token_y_mint,
        ${columnExpr(db, "positions", "token_x_symbol")} AS token_x_symbol,
        ${columnExpr(db, "positions", "token_y_symbol")} AS token_y_symbol,
        ${columnExpr(db, "positions", "realized_pnl_usd")} AS realized_pnl_usd,
        ${columnExpr(db, "positions", "cumulative_fees_claimed_usd")} AS cumulative_fees_claimed_usd,
        ${columnExpr(db, "positions", "deposited_usd")} AS deposited_usd,
        ${events.provenanceKind} AS provenance_kind,
        ${events.emptyReap} AS empty_reap,
        ${events.entryFillVerified} AS entry_fill_verified,
        ${events.repaired} AS repaired_flag
      FROM positions
      WHERE ${condition}
      ORDER BY rowid ASC`;
  // SAFETY: the SELECT list is fixed and matches ClosedPositionSqlRow field-for-field (or NULL literals).
  const rows = db.query(sql).all() as ClosedPositionSqlRow[];
  return rows.map(closedPositionSqlRowToRwaRow);
}

interface RwaReadinessRowsData {
  readonly pools: ReadonlyArray<RwaReadinessPoolRow>;
  readonly closedPositions: ReadonlyArray<RwaReadinessClosedPositionRow>;
}

function mergePoolRows(
  snapshotPools: ReadonlyArray<RwaReadinessPoolRow>,
  positionPools: ReadonlyArray<RwaReadinessPoolRow>,
): RwaReadinessPoolRow[] {
  const byAddress = new Map<string, RwaReadinessPoolRow>();
  for (const pool of snapshotPools) byAddress.set(pool.poolAddress, pool);
  for (const positionPool of positionPools) {
    const existing = byAddress.get(positionPool.poolAddress);
    if (existing === undefined) {
      byAddress.set(positionPool.poolAddress, positionPool);
      continue;
    }
    // Pre-v30 snapshots carry NULL mint columns; coalesce them from the
    // positions row so a verified-rwa pool is never misclassified.
    byAddress.set(positionPool.poolAddress, {
      ...existing,
      tokenXMint: existing.tokenXMint ?? positionPool.tokenXMint,
      tokenYMint: existing.tokenYMint ?? positionPool.tokenYMint,
      tokenXSymbol: existing.tokenXSymbol ?? positionPool.tokenXSymbol,
      tokenYSymbol: existing.tokenYSymbol ?? positionPool.tokenYSymbol,
    });
  }
  return [...byAddress.values()];
}

function readRwaReadinessRows(dbPath: string): RwaReadinessRowsData {
  const db = openReadonlyDatabase(dbPath);
  try {
    const snapshotPools = readLatestSnapshotPools(db);
    const positionPools = readPositionPoolRows(db);
    return {
      pools: mergePoolRows(snapshotPools, positionPools),
      closedPositions: readClosedPositionRows(db),
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("RWA readiness database")) throw error;
    throw new Error(`RWA readiness database is unreadable: ${dbPath}`);
  } finally {
    db.close();
  }
}

interface ResolvedEvaluation {
  readonly context: EvaluationContext;
  readonly evaluatedAtMs: number | null;
}

function resolveEvaluationContext(
  input: RwaReadinessOptions,
  generatedAtMs: number,
): ResolvedEvaluation {
  const nowMs = input.nowMs === undefined ? generatedAtMs : input.nowMs;
  const evaluatedAtMs = nowMs !== null && isValidTimestamp(nowMs) ? nowMs : null;
  return {
    context: {
      nowMs,
      minTvlUsd: input.minTvlUsd,
      minFeeAprPct: input.minFeeAprPct,
      preCloseBufferMinutes: input.preCloseBufferMinutes,
    },
    evaluatedAtMs,
  };
}

interface MutableRwaReadinessCounts {
  totalPools: number;
  verifiedRwa: number;
  stockLookalike: number;
  nonRwa: number;
}

interface PoolClassificationAccumulator {
  readonly counts: MutableRwaReadinessCounts;
  readonly eligibilityByPosture: Record<RwaSessionPosture, MutablePostureSummary>;
  readonly lookalikePools: RwaLookalikePoolEntry[];
  readonly verifiedRwaPools: RwaVerifiedPoolEntry[];
}

function recordPostureVerdicts(
  summary: Record<RwaSessionPosture, MutablePostureSummary>,
  verdicts: Record<RwaSessionPosture, RwaPostureVerdict>,
): void {
  for (const posture of SESSION_POSTURES) {
    const verdict = verdicts[posture];
    if (verdict.eligible) {
      summary[posture].eligible += 1;
    } else {
      summary[posture].rejected += 1;
      summary[posture].byReason[verdict.reason] += 1;
    }
  }
}

function classifyPools(
  pools: ReadonlyArray<RwaReadinessPoolRow>,
  rwaMints: ReadonlySet<string>,
  context: EvaluationContext,
): PoolClassificationAccumulator {
  const acc: PoolClassificationAccumulator = {
    counts: { totalPools: pools.length, verifiedRwa: 0, stockLookalike: 0, nonRwa: 0 },
    eligibilityByPosture: emptyEligibilityByPosture(),
    lookalikePools: [],
    verifiedRwaPools: [],
  };
  for (const row of pools) {
    const classification = classifyRwaPool(poolInputFor(row, rwaMints));
    const verdicts = evaluateAllPostures(row, rwaMints, context);
    recordPostureVerdicts(acc.eligibilityByPosture, verdicts);
    if (classification.kind === "verified-rwa") {
      acc.counts.verifiedRwa += 1;
      acc.verifiedRwaPools.push({
        poolAddress: row.poolAddress,
        pair: pairLabel(row.tokenXSymbol, row.tokenYSymbol),
        tokenXSymbol: row.tokenXSymbol,
        tokenYSymbol: row.tokenYSymbol,
        matchedMints: classification.matchedMints,
        provenance: classification.provenance,
        requiresUsEquityHours: classification.requiresUsEquityHours,
        lookalikeLeg: classification.lookalikeLeg,
        lookalikeSymbol: classification.lookalikeSymbol,
        tvlUsd: row.tvlUsd,
        feeAprPct: row.feeAprPct,
        statsSource: row.statsSource,
        observedAtMs: row.observedAtMs,
        eligibilityByPosture: verdicts,
      });
    } else if (classification.kind === "stock-lookalike") {
      acc.counts.stockLookalike += 1;
      acc.lookalikePools.push({
        poolAddress: row.poolAddress,
        pair: pairLabel(row.tokenXSymbol, row.tokenYSymbol),
        matchedTickers: lookalikeTickersFor(row, rwaMints, classification.matchedTicker),
        tvlUsd: row.tvlUsd,
      });
    } else {
      acc.counts.nonRwa += 1;
    }
  }
  acc.lookalikePools.sort((left, right) => left.poolAddress.localeCompare(right.poolAddress));
  acc.verifiedRwaPools.sort((left, right) => left.poolAddress.localeCompare(right.poolAddress));
  return acc;
}

function closedPnlByClassOf(
  closedRows: ReadonlyArray<RwaReadinessClosedPositionRow>,
  rwaMints: ReadonlySet<string>,
): RwaClosedPnlByClass {
  const verifiedAcc = emptyClosedAccumulator();
  const lookalikeAcc = emptyClosedAccumulator();
  const nonRwaAcc = emptyClosedAccumulator();
  for (const row of closedRows) {
    const classification = classifyRwaPool(poolInputFor(row, rwaMints));
    if (classification.kind === "verified-rwa") accumulateClosedPosition(verifiedAcc, row);
    else if (classification.kind === "stock-lookalike") accumulateClosedPosition(lookalikeAcc, row);
    else accumulateClosedPosition(nonRwaAcc, row);
  }
  return {
    verifiedRwa: closedPnlSummary(verifiedAcc),
    stockLookalike: closedPnlSummary(lookalikeAcc),
    nonRwa: closedPnlSummary(nonRwaAcc),
  };
}

/**
 * Build the read-only RWA readiness report. Accepts either a SQLite path
 * (opened `readonly: true`, never migrated or mutated) or pure in-memory rows.
 */
export function buildRwaReadinessReport(input: RwaReadinessInput): RwaReadinessReport {
  const generatedAtMs = resolveGeneratedAtMs(input.generatedAtMs);
  const parsedMints = parseRwaMintsAllowlist(input.rwaMints ?? "");
  const rwaMints = new Set(parsedMints.mints);
  const warnings: string[] = [];
  if (parsedMints.mints.length === 0) warnings.push(EMPTY_RWA_MINTS_WARNING);
  if (parsedMints.invalid.length > 0) {
    warnings.push(
      `Ignoring ${parsedMints.invalid.length} invalid RWA_MINTS entr${parsedMints.invalid.length === 1 ? "y" : "ies"}: ${parsedMints.invalid.join(", ")}`,
    );
  }

  const rowsData: RwaReadinessRowsData =
    input.kind === "sqlite"
      ? readRwaReadinessRows(input.dbPath)
      : {
          pools: input.pools,
          closedPositions: input.closedPositions ?? [],
        };
  const pools = dedupePoolRows(rowsData.pools);
  const poolsByAddress = new Map(pools.map((pool) => [pool.poolAddress, pool]));
  const closedRows = enrichClosedRows(rowsData.closedPositions, poolsByAddress);
  const { context, evaluatedAtMs } = resolveEvaluationContext(input, generatedAtMs);
  const classified = classifyPools(pools, rwaMints, context);

  return {
    generatedAtMs,
    evaluatedAtMs,
    rwaMintsConfiguredCount: parsedMints.mints.length,
    invalidRwaMints: parsedMints.invalid,
    warnings,
    counts: classified.counts,
    eligibilityByPosture: classified.eligibilityByPosture,
    lookalikePools: classified.lookalikePools,
    verifiedRwaPools: classified.verifiedRwaPools,
    closedPnlByClass: closedPnlByClassOf(closedRows, rwaMints),
    note: RWA_READINESS_NOTE,
  };
}

// ─── Text renderer ──────────────────────────────────────────────────────────

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(digits)}%`;
}

function formatTimestamp(ms: number | null): string {
  if (ms === null || !isValidTimestamp(ms)) return "n/a";
  return new Date(ms).toISOString();
}

function renderPostureSummary(summary: RwaPostureSummary): string {
  const reasons = REJECTION_REASONS.filter((reason) => summary.byReason[reason] > 0).map(
    (reason) => `${reason}: ${summary.byReason[reason]}`,
  );
  const suffix = reasons.length > 0 ? ` [${reasons.join(", ")}]` : "";
  return `eligible ${summary.eligible} | rejected ${summary.rejected}${suffix}`;
}

function renderVerifiedPool(pool: RwaVerifiedPoolEntry): string[] {
  const lines = [
    `    - ${pool.poolAddress} (${pool.pair}) mints ${pool.matchedMints.join(",") || "n/a"} provenance ${pool.provenance} tvl ${formatUsd(pool.tvlUsd)} feeApr ${formatPct(pool.feeAprPct)} stats ${pool.statsSource ?? "unknown"} observed ${formatTimestamp(pool.observedAtMs)}`,
    `      eligibility: ${SESSION_POSTURES.map((posture) => `${posture}=${postureVerdictLabel(pool.eligibilityByPosture[posture])}`).join(", ")}`,
  ];
  if (pool.lookalikeLeg !== null) {
    lines.push(`      lookalike leg: ${pool.lookalikeLeg} ${pool.lookalikeSymbol ?? "n/a"}`);
  }
  return lines;
}

function postureVerdictLabel(verdict: RwaPostureVerdict): string {
  if (verdict.eligible) return `eligible (feeApr ${formatPct(verdict.feeAprPct)})`;
  return verdict.reason;
}

function renderClosedClassLine(label: string, summary: RwaClosedPnlSummary): string {
  return `    ${label}: closes ${summary.closes} (priced ${summary.pricedCloses}, unpriced ${summary.unpricedCloses}, quarantined ${summary.quarantinedCloses}) | wins ${summary.wins} | win rate ${formatPct(summary.winRatePct)} | net PnL ${formatUsd(summary.netPnlUsd)} | gross fees ${formatUsd(summary.grossFeesUsd)}`;
}

/** Crisp deterministic text rendering beside the JSON report. */
export function renderRwaReadinessReport(report: RwaReadinessReport): string {
  const lines: string[] = [
    `RWA readiness report (evidence only; generated ${formatTimestamp(report.generatedAtMs)})`,
    `  evaluated at: ${formatTimestamp(report.evaluatedAtMs)}`,
    `  RWA_MINTS configured: ${report.rwaMintsConfiguredCount}${report.invalidRwaMints.length > 0 ? ` (invalid ignored: ${report.invalidRwaMints.length})` : ""}`,
  ];
  if (report.warnings.length > 0) {
    lines.push("  warnings:");
    for (const warning of report.warnings) lines.push(`    - ${warning}`);
  }
  lines.push(
    `  pools: ${report.counts.totalPools} | verified-rwa ${report.counts.verifiedRwa} | stock-lookalike ${report.counts.stockLookalike} | non-rwa ${report.counts.nonRwa}`,
    "  eligibility by session posture:",
  );
  for (const posture of SESSION_POSTURES) {
    lines.push(`    ${posture}: ${renderPostureSummary(report.eligibilityByPosture[posture])}`);
  }
  if (report.verifiedRwaPools.length === 0) {
    lines.push("  verified-rwa pools: none");
  } else {
    lines.push("  verified-rwa pools:");
    for (const pool of report.verifiedRwaPools) lines.push(...renderVerifiedPool(pool));
  }
  if (report.lookalikePools.length === 0) {
    lines.push("  stock-lookalike pools: none");
  } else {
    lines.push("  stock-lookalike pools:");
    for (const pool of report.lookalikePools) {
      lines.push(
        `    - ${pool.poolAddress} (${pool.pair}) matched tickers ${pool.matchedTickers.join(",") || "n/a"} tvl ${formatUsd(pool.tvlUsd)}`,
      );
    }
  }
  lines.push(
    "  closed PnL by RWA class:",
    renderClosedClassLine("verified-rwa", report.closedPnlByClass.verifiedRwa),
    renderClosedClassLine("stock-lookalike", report.closedPnlByClass.stockLookalike),
    renderClosedClassLine("non-rwa", report.closedPnlByClass.nonRwa),
    "",
    `note: ${report.note}`,
  );
  return lines.join("\n");
}
