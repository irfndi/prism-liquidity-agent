import { existsSync, writeFileSync } from "fs";
import { Database } from "bun:sqlite";
import { Command } from "commander";
import { PublicKey } from "@solana/web3.js";
import * as Schema from "effect/Schema";
import { getPrismDbPath } from "../engine/paths.js";
import { resolveEffectivePubkey } from "./wallet.js";
import { resolveHeliusEnhancedHost } from "../engine/helius-host.js";
import { fetchEnhancedTransactions, type FetchLike } from "../engine/helius-transactions.js";
import { createRpcTokenDecimalsResolver } from "../engine/tx-history-reconcile.js";
import { createPythHistoricalPriceBook } from "../engine/pyth-historical-price.js";
import {
  buildReconciliationReport,
  readReconciliationPositions,
  sealReconciliationArtifact,
  type ReconciliationChain,
} from "../engine/pnl-reconcile.js";
import {
  buildRuleAttributionKernelPrimary,
  DEFAULT_ENTER_LOOKBACK_MS,
  parseRuleIdsJson,
  type AttributionDecision,
  type AttributionPosition,
  type RuleAttributionReport,
} from "../engine/rule-attribution.js";
import {
  buildHoldBucketReportKernelPrimary,
  type HoldBucketReport,
} from "../engine/hold-buckets.js";
import {
  buildMarketStageAttribution,
  type MarketStageAttributionReport,
} from "../engine/market-stage-attribution.js";
import {
  readSyntheticSettlementSummary,
  type SyntheticSettlementSummary,
} from "../engine/synthetic-settlements.js";
import { readPaperDriftReport, renderPaperDriftReport } from "../engine/paper-drift.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
import {
  readForensicsLedgerRowsKernel,
  type ForensicsAuditDbRow,
  type ForensicsLedgerKernelDeps,
  type ForensicsPositionDbRow,
} from "../engine/blood-forensics-ledger-kernel.js";
import {
  readStrategyScorecardLedgerRowsKernel,
  type StrategyScorecardLedgerKernelDeps,
  type StrategyScorecardPositionDbRow,
} from "../engine/blood-strategy-scorecard-ledger-kernel.js";
import { simulateCohortEntryVetoes } from "../engine/cohort-fee-il.js";
import { classifyLedgerRow } from "../engine/ledger-classification.js";
import { computeLpHealthKpis, type LpHealthCloseInput } from "../engine/lp-health-kpis.js";
import {
  buildStrategyScorecardCohort,
  STRATEGY_SCORECARD_NOTE,
  type StrategyScorecardCohortReport,
  type StrategyScorecardPosition,
  type StrategyScorecardReport,
} from "../engine/strategy-scorecard.js";
import {
  buildEpochAttributionReport,
  EpochAttributionReadError,
  renderEpochAttributionReport,
  type EpochAttributionReport,
} from "../engine/config-epoch-attribution.js";
import {
  readEpochAttributionLedgerRowsKernel,
  type EpochAttributionLedgerKernelDeps,
} from "../engine/blood-epoch-attribution-ledger-kernel.js";
import { readVenueScorecardReport, type VenueScorecardReport } from "../engine/venue-scorecard.js";
import {
  evaluateVenueAllocation,
  evaluateVenueAllocationWithRouterKernel,
} from "../engine/venue-allocation.js";
import { buildRwaReadinessReport, renderRwaReadinessReport } from "../engine/rwa-readiness.js";
import {
  buildEvmShadowReportFromDb,
  formatEvmShadowReportText,
} from "../engine/evm-shadow-ledger.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface AuditRow {
  readonly timestamp: number;
  readonly pool_address: string;
  readonly action: string;
  readonly reasoning: string | null;
  readonly executed: number | boolean;
  readonly risk_result_json: string | null;
  readonly rule_ids_json: string | null;
  readonly policy_version: string | null;
  readonly position_id: string | null;
}

interface PositionRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  /** Stored event-time SOL twin (v33+); NULL literal on older DBs / unpriced closes. */
  readonly realized_pnl_sol: number | null;
  readonly deposited_usd: number | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  /** Lane column; NULL literal on DBs predating the position_mode migration. */
  readonly position_mode: string | null;
  /** EXIT/ENTER metadata kind (quarantine classification). */
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
  /** Market stage stamped on the ENTER event metadata; null on legacy rows. */
  readonly market_stage: string | null;
}

export interface ForensicsOptions {
  /** Scan all history instead of a trailing window. */
  readonly all?: boolean;
  /** Trailing window in days (default 30, ignored when `all`). */
  readonly windowDays?: number;
  /** Max distance between an ENTER audit row and a position's open time. */
  readonly enterLookbackMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: number;
}

const RiskResultSchema = Schema.fromJsonString(
  Schema.Struct({ reason: Schema.optional(Schema.String) }),
);

/** `risk_result_json.reason`, fail-open to null on malformed JSON. */
function readRiskReason(json: string | null): string | null {
  if (json === null || json.length === 0) return null;
  try {
    return Schema.decodeUnknownSync(RiskResultSchema)(json).reason ?? null;
  } catch {
    return null;
  }
}

function toDecision(row: AuditRow): AttributionDecision {
  return {
    timestamp: Number(row.timestamp),
    poolAddress: row.pool_address,
    action: row.action,
    reasoning: row.reasoning ?? "",
    executed: Boolean(row.executed),
    riskReason: readRiskReason(row.risk_result_json),
    ruleIds: parseRuleIdsJson(row.rule_ids_json),
    policyVersion: row.policy_version,
    positionId: row.position_id,
  };
}

function toPosition(row: PositionRow): AttributionPosition {
  return {
    positionId: row.position_id,
    poolAddress: row.pool_address,
    openedAt: Number(row.timestamp ?? 0),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
    depositedUsd: Number(row.deposited_usd ?? 0),
    tokenXSymbol: row.token_x_symbol,
    tokenYSymbol: row.token_y_symbol,
    provenanceKind: row.provenance_kind,
    emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
    entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
    repaired: row.repaired_flag === 1,
  };
}

function loadAuditRows(db: Database, windowMs: number, cutoff: number): readonly AuditRow[] {
  const sql = `SELECT timestamp, pool_address, action, reasoning, executed, risk_result_json,
      rule_ids_json, policy_version, position_id
      FROM audit${windowMs > 0 ? " WHERE timestamp >= ?" : ""} ORDER BY timestamp DESC`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches AuditRow field-for-field.
  return (windowMs > 0 ? statement.all(cutoff) : statement.all()) as AuditRow[];
}

function hasPositionModeColumn(db: Database): boolean {
  // SAFETY: PRAGMA table_info returns {name, ...} rows; only `name` is read.
  return hasColumn(db, "positions", "position_mode");
}

function hasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: table name is a code-owned literal at every call site.
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((row) => row.name === column);
}

function loadPositionRows(db: Database, windowMs: number, cutoff: number): readonly PositionRow[] {
  // DBs predating the position_mode / realized_pnl_sol migrations lack those
  // columns: select NULL literals so the row shape (and lane fallback) holds
  // and the SOL stats stay honestly empty instead of failing the read.
  const modeExpr = hasPositionModeColumn(db) ? "position_mode" : "NULL";
  const solExpr = hasColumn(db, "positions", "realized_pnl_sol") ? "realized_pnl_sol" : "NULL";
  // Minimal/legacy DBs may lack position_events entirely: NULL literals keep
  // the read (and the honest unknown classification) working there.
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column; only its presence is read.
  const hasEvents =
    (db.query("PRAGMA table_info(position_events)").all() as Array<{ name: string }>).length > 0;
  const provenanceExpr = hasEvents
    ? `(SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
           FROM position_events e
           LEFT JOIN position_events e2
             ON e2.position_id = e.position_id AND e2.event = 'ENTER'
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`
    : "NULL";
  const emptyReapExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`
    : "NULL";
  const fillVerifiedExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.fillVerified') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at, e.rowid LIMIT 1)`
    : "NULL";
  const repairedExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`
    : "NULL";
  const marketStageExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.marketStage') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at, e.rowid LIMIT 1)`
    : "NULL";
  const sql = `SELECT position_id, pool_address, timestamp, closed_at,
        realized_pnl_usd, ${solExpr} AS realized_pnl_sol, deposited_usd, token_x_symbol, token_y_symbol, ${modeExpr} AS position_mode,
        ${provenanceExpr} AS provenance_kind,
        ${emptyReapExpr} AS empty_reap,
        ${fillVerifiedExpr} AS entry_fill_verified,
        ${repairedExpr} AS repaired_flag,
        ${marketStageExpr} AS market_stage
      FROM positions
      WHERE closed_at IS NOT NULL${windowMs > 0 ? " AND closed_at >= ?" : ""}`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches PositionRow field-for-field.
  return (windowMs > 0 ? statement.all(cutoff) : statement.all()) as PositionRow[];
}

/**
 * First bracket tag in an EXIT reasoning string, exit-lane forms included.
 * `extractRuleTags` (entry-rule contract) rejects colon forms such as
 * `[hot-window:timebox]`, which are real EXIT tags — so hold-bucket exit
 * reasons parse separately here without widening the entry parser.
 */
function extractExitTag(reasoning: string | null): string | null {
  if (reasoning === null || reasoning.length === 0) return null;
  for (const match of reasoning.matchAll(/\[([^\]\n]{1,64})\]/g)) {
    const raw = match[1]?.trim().toLowerCase();
    if (raw === undefined || raw.length < 3) continue;
    if (!/^[a-z][a-z0-9:-]*$/.test(raw)) continue;
    if (raw === "unknown") continue;
    return raw;
  }
  return null;
}

/**
 * Latest executed EXIT audit reasoning tag per position id (newest first —
 * the first row seen per position wins). Positions closed without a
 * structured EXIT audit row keep an unknown reason. No timestamp cutoff:
 * the window applies to position selection only, so `--window` and `--all`
 * resolve the same reason for the same close. The audit rows are already
 * ordered newest first by both ledger readers (Blood `forensics-ledger` and
 * the TypeScript `loadAuditRows`), so the first row seen per position wins.
 */
function extractExitReasons(auditRows: readonly AuditRow[]): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>();
  for (const row of auditRows) {
    if (row.action !== "EXIT" || !row.executed) continue;
    if (row.position_id === null || reasons.has(row.position_id)) continue;
    const tag = extractExitTag(row.reasoning);
    if (tag !== null) reasons.set(row.position_id, tag);
  }
  return reasons;
}

interface ForensicsLedgerRows {
  readonly audit: readonly AuditRow[];
  readonly positions: readonly PositionRow[];
}

function kernelAuditRow(row: ForensicsAuditDbRow): AuditRow {
  return {
    timestamp: row.timestamp ?? 0,
    pool_address: row.pool_address,
    action: row.action,
    reasoning: row.reasoning,
    executed: row.executed ?? 0,
    risk_result_json: row.risk_result_json,
    rule_ids_json: row.rule_ids_json,
    policy_version: row.policy_version,
    position_id: row.position_id,
  };
}

function kernelPositionRow(row: ForensicsPositionDbRow): PositionRow {
  return {
    position_id: row.position_id,
    pool_address: row.pool_address,
    timestamp: row.timestamp,
    closed_at: row.closed_at,
    realized_pnl_usd: row.realized_pnl_usd,
    realized_pnl_sol: row.realized_pnl_sol,
    deposited_usd: row.deposited_usd,
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    position_mode: row.position_mode,
    provenance_kind: row.provenance_kind,
    empty_reap: row.empty_reap,
    entry_fill_verified: row.entry_fill_verified,
    repaired_flag: row.repaired_flag,
    market_stage: row.market_stage,
  };
}

function tableExists(db: Database, table: string): boolean {
  // SAFETY: sqlite_master rows carry the projected `present` INTEGER column; no row means absent.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | null;
  return row !== null && row.present === 1;
}

function readForensicsLedgerTs(dbPath: string): ForensicsLedgerRows {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      audit: tableExists(db, "audit") ? loadAuditRows(db, 0, 0) : [],
      positions: loadPositionRows(db, 0, 0),
    };
  } finally {
    db.close();
  }
}

/**
 * Read the ledger rows the forensics reports aggregate. The Blood
 * `forensics-ledger` read (read-only `bsqlite`) is primary; any kernel outage,
 * bsqlite error or malformed document falls back to the schema-aware
 * TypeScript read (logged at debug), which is also the parity oracle. The
 * Blood SQL projects every column unconditionally, so a pre-migration database
 * that its query refuses lands on the TypeScript read.
 */
function readForensicsLedger(
  dbPath: string,
  deps: ForensicsLedgerKernelDeps = {},
): ForensicsLedgerRows {
  const kernelRows = readForensicsLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) {
    return {
      audit: kernelRows.audit.map(kernelAuditRow),
      positions: kernelRows.positions.map(kernelPositionRow),
    };
  }
  return readForensicsLedgerTs(dbPath);
}

function keepAtOrAfter(value: number | null, cutoff: number): boolean {
  return value !== null && Number.isFinite(value) && value >= cutoff;
}

function filterAuditRows(
  rows: readonly AuditRow[],
  windowMs: number,
  cutoff: number,
): readonly AuditRow[] {
  if (windowMs <= 0) return rows;
  return rows.filter((row) => keepAtOrAfter(row.timestamp, cutoff));
}

function filterClosedPositions(
  rows: readonly PositionRow[],
  windowMs: number,
  cutoff: number,
): readonly PositionRow[] {
  if (windowMs <= 0) return rows;
  return rows.filter((row) => keepAtOrAfter(row.closed_at, cutoff));
}

interface ForensicsWindow {
  readonly now: number;
  readonly windowMs: number;
  readonly cutoff: number;
}

function resolveForensicsWindow(options: ForensicsOptions): ForensicsWindow {
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 30)) * DAY_MS;
  const cutoff = windowMs > 0 ? now - windowMs : 0;
  return { now, windowMs, cutoff };
}

/**
 * Lifetime claimed fees/rewards per closed position, the fee inputs for the
 * LP health KPIs. Missing columns (pre-v17 ledgers) map to null (unknown),
 * never a fabricated 0 — the KPI reads those closes as fee-unmeasured.
 */
function readClosedClaimedFees(
  dbPath: string,
): ReadonlyMap<string, { readonly fees: number | null; readonly rewards: number | null }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    if (!tableExists(db, "positions")) return new Map();
    const feesExpr = hasColumn(db, "positions", "cumulative_fees_claimed_usd")
      ? "cumulative_fees_claimed_usd"
      : "NULL";
    const rewardsExpr = hasColumn(db, "positions", "cumulative_rewards_claimed_usd")
      ? "cumulative_rewards_claimed_usd"
      : "NULL";
    // SAFETY: the SELECT projection is fixed and matches the row type below.
    const rows = db
      .query(
        `SELECT position_id, ${feesExpr} AS fees, ${rewardsExpr} AS rewards
           FROM positions WHERE closed_at IS NOT NULL`,
      )
      .all() as Array<{ position_id: string; fees: number | null; rewards: number | null }>;
    const byPosition = new Map<
      string,
      { readonly fees: number | null; readonly rewards: number | null }
    >();
    for (const row of rows) {
      byPosition.set(row.position_id, {
        fees: row.fees === null ? null : Number(row.fees),
        rewards: row.rewards === null ? null : Number(row.rewards),
      });
    }
    return byPosition;
  } finally {
    db.close();
  }
}

/**
 * LP health KPI inputs over the ECONOMIC closed cohort (quarantined
 * non-economic rows stay in the ledger but never score, matching the
 * attribution totals). Fee columns are read separately so the Blood
 * `forensics-ledger` transport document is unchanged.
 */
function readLpHealthCloses(
  dbPath: string,
  positionRows: readonly PositionRow[],
): LpHealthCloseInput[] {
  const claimed = readClosedClaimedFees(dbPath);
  const closes: LpHealthCloseInput[] = [];
  for (const row of positionRows) {
    const economic = classifyLedgerRow({
      depositedUsd: row.deposited_usd,
      realizedPnlUsd: row.realized_pnl_usd,
      provenanceKind: row.provenance_kind,
      emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
      entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
      repaired: row.repaired_flag === 1,
    }).economic;
    if (!economic) continue;
    const fee = claimed.get(row.position_id);
    closes.push({
      realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
      claimedFeesUsd: fee?.fees ?? null,
      claimedRewardsUsd: fee?.rewards ?? null,
    });
  }
  return closes;
}

/**
 * Read the ledger read-only and build the attribution report. Opens with
 * SQLite `readonly` so a forensics run can never mutate (or migrate) the DB.
 */
export async function readForensicsReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): Promise<RuleAttributionReport> {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }

  const { now, windowMs, cutoff } = resolveForensicsWindow(options);

  // Widen the AUDIT window by the ENTER lookback: a position closed just
  // inside the window can have been opened by an ENTER before it, and that
  // row is what attribution credits. Positions keep the plain cutoff.
  const enterLookbackMs = options.enterLookbackMs ?? DEFAULT_ENTER_LOOKBACK_MS;
  const auditCutoff = windowMs > 0 ? cutoff - enterLookbackMs : 0;
  const ledger = readForensicsLedger(dbPath, deps);
  const auditRows = filterAuditRows(ledger.audit, windowMs, auditCutoff);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  const report = await buildRuleAttributionKernelPrimary({
    decisions: auditRows.map(toDecision),
    positions: positionRows.map(toPosition),
    now,
    windowMs,
    enterLookbackMs,
  });
  return {
    ...report,
    lpHealth: computeLpHealthKpis(readLpHealthCloses(dbPath, positionRows)),
  };
}

/**
 * Hold-time bucket report (read-only): closed positions sliced by hold
 * duration × lane × exit reason with expectancy stats. SOL expectancy rides
 * the stored event-time `realized_pnl_sol` (stamped at close from validated
 * live SOL prices); legacy/unpriced rows stay unknown in the SOL subset —
 * never converted at a static or current price.
 */
export async function readHoldBucketReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): Promise<HoldBucketReport> {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const { windowMs, cutoff } = resolveForensicsWindow(options);

  const ledger = readForensicsLedger(dbPath, deps);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  const exitReasons = extractExitReasons(ledger.audit);
  return await buildHoldBucketReportKernelPrimary(
    positionRows.map((row) => ({
      // NULL open time stays NaN (→ `unknown` bucket), never epoch 0 (→ `>48h`).
      openedAtMs: row.timestamp === null ? Number.NaN : Number(row.timestamp),
      closedAtMs: row.closed_at === null ? null : Number(row.closed_at),
      realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
      realizedPnlSol: row.realized_pnl_sol === null ? null : Number(row.realized_pnl_sol),
      depositedUsd: row.deposited_usd === null ? null : Number(row.deposited_usd),
      provenanceKind: row.provenance_kind,
      emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
      entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
      repaired: row.repaired_flag === 1,
      positionMode: row.position_mode,
      exitReason: exitReasons.get(row.position_id) ?? null,
    })),
  );
}

/**
 * Market-stage PnL/win-rate attribution over closed positions (read-only):
 * each close is bucketed by the stage recorded on its ENTER event metadata.
 * Legacy/unstamped closes stay in the honest `unknown` bucket.
 */
export function readMarketStageAttributionReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): MarketStageAttributionReport {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const { windowMs, cutoff } = resolveForensicsWindow(options);

  const ledger = readForensicsLedger(dbPath, deps);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  return buildMarketStageAttribution(
    positionRows.map((row) => ({
      marketStage: row.market_stage,
      realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
      depositedUsd: row.deposited_usd === null ? null : Number(row.deposited_usd),
      provenanceKind: row.provenance_kind,
      emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
      entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
      repaired: row.repaired_flag === 1,
    })),
  );
}

interface ScorecardRawRow {
  readonly position_id: string | null;
  readonly pool_address: string | null;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly deposited_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly position_mode: string | null;
  readonly market_stage: string | null;
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
  readonly compound_events: number | null;
  readonly sol_conversion_events: number | null;
  readonly quote_conversion_events: number | null;
  readonly periodic_claim_events: number | null;
  readonly exit_sweep_events: number | null;
  readonly exit_reason: string | null;
}

function scorecardColumnExpr(
  db: Database,
  table: string,
  column: string,
  expression: string,
): string {
  return hasColumn(db, table, column) ? expression : "NULL";
}

function scorecardEventExpr(hasEvents: boolean, expression: string, fallback = "NULL"): string {
  return hasEvents ? expression : fallback;
}

function buildScorecardPositionsSql(db: Database): string {
  const hasEvents = tableExists(db, "position_events");
  const overheadExpr = scorecardColumnExpr(
    db,
    "positions",
    "entry_overhead_usd",
    "p.entry_overhead_usd",
  );
  const feesExpr = scorecardColumnExpr(
    db,
    "positions",
    "cumulative_fees_claimed_usd",
    "p.cumulative_fees_claimed_usd",
  );
  const modeExpr = scorecardColumnExpr(db, "positions", "position_mode", "p.position_mode");
  const hasPaperExited = hasColumn(db, "positions", "paper_exited_at");
  const closedAtExpr = hasPaperExited ? "COALESCE(p.closed_at, p.paper_exited_at)" : "p.closed_at";
  const closedWhere = hasPaperExited
    ? "(p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL)"
    : "p.closed_at IS NOT NULL";
  const marketStageExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT json_extract(e.metadata, '$.marketStage') FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  const provenanceExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
           FROM position_events e
           LEFT JOIN position_events e2
             ON e2.position_id = e.position_id AND e2.event = 'ENTER'
          WHERE e.position_id = p.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  const emptyReapExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  const fillVerifiedExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT json_extract(e.metadata, '$.fillVerified') FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  const repairedExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  const compoundExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COUNT(*) FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'COMPOUND')`,
    "0",
  );
  const solConvExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COUNT(*) FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
            AND json_extract(e.metadata, '$.kind') = 'fee_accumulation'
            AND COALESCE(json_extract(e.metadata, '$.destination'), '') <> 'accumulate-quote')`,
    "0",
  );
  const quoteConvExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COUNT(*) FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
            AND json_extract(e.metadata, '$.kind') = 'fee_accumulation'
            AND json_extract(e.metadata, '$.destination') = 'accumulate-quote')`,
    "0",
  );
  const periodicClaimExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COUNT(*) FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
            AND (json_extract(e.metadata, '$.kind') IS NULL OR json_extract(e.metadata, '$.kind') = 'periodic_claim'))`,
    "0",
  );
  const exitSweepExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COUNT(*) FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
            AND json_extract(e.metadata, '$.kind') = 'exit_sweep')`,
    "0",
  );
  const exitReasonExpr = scorecardEventExpr(
    hasEvents,
    `(SELECT COALESCE(
              NULLIF(json_extract(e.metadata, '$.exitReason'), ''),
              NULLIF(json_extract(e.metadata, '$.reasoning'), ''),
              NULLIF(json_extract(e.metadata, '$.reason'), ''))
          FROM position_events e
          WHERE e.position_id = p.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at, e.rowid LIMIT 1)`,
  );
  return `SELECT
        p.position_id AS position_id,
        p.pool_address AS pool_address,
        p.timestamp AS timestamp,
        ${closedAtExpr} AS closed_at,
        p.realized_pnl_usd AS realized_pnl_usd,
        p.deposited_usd AS deposited_usd,
        ${overheadExpr} AS entry_overhead_usd,
        ${feesExpr} AS cumulative_fees_claimed_usd,
        p.token_x_symbol AS token_x_symbol,
        p.token_y_symbol AS token_y_symbol,
        ${modeExpr} AS position_mode,
        ${marketStageExpr} AS market_stage,
        ${provenanceExpr} AS provenance_kind,
        ${emptyReapExpr} AS empty_reap,
        ${fillVerifiedExpr} AS entry_fill_verified,
        ${repairedExpr} AS repaired_flag,
        ${compoundExpr} AS compound_events,
        ${solConvExpr} AS sol_conversion_events,
        ${quoteConvExpr} AS quote_conversion_events,
        ${periodicClaimExpr} AS periodic_claim_events,
        ${exitSweepExpr} AS exit_sweep_events,
        ${exitReasonExpr} AS exit_reason
      FROM positions p
      WHERE ${closedWhere}
      ORDER BY p.rowid ASC`;
}

function loadScorecardPositionRows(db: Database): StrategyScorecardPositionDbRow[] {
  const sql = buildScorecardPositionsSql(db);
  // SAFETY: the SELECT list is fixed and matches ScorecardRawRow field-for-field.
  const rows = db.query(sql).all() as ScorecardRawRow[];
  return rows.map((row) => ({
    position_id: row.position_id ?? "",
    pool_address: row.pool_address,
    timestamp: row.timestamp,
    closed_at: row.closed_at,
    realized_pnl_usd: row.realized_pnl_usd,
    deposited_usd: row.deposited_usd,
    entry_overhead_usd: row.entry_overhead_usd,
    cumulative_fees_claimed_usd: row.cumulative_fees_claimed_usd,
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    position_mode: row.position_mode,
    market_stage: row.market_stage,
    provenance_kind: row.provenance_kind,
    empty_reap: row.empty_reap,
    entry_fill_verified: row.entry_fill_verified,
    repaired_flag: row.repaired_flag,
    compound_events: row.compound_events ?? 0,
    sol_conversion_events: row.sol_conversion_events ?? 0,
    quote_conversion_events: row.quote_conversion_events ?? 0,
    periodic_claim_events: row.periodic_claim_events ?? 0,
    exit_sweep_events: row.exit_sweep_events ?? 0,
    exit_reason: row.exit_reason,
  }));
}

function readStrategyScorecardLedgerTs(dbPath: string): readonly StrategyScorecardPositionDbRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return loadScorecardPositionRows(db);
  } finally {
    db.close();
  }
}

function readStrategyScorecardLedger(
  dbPath: string,
  deps: StrategyScorecardLedgerKernelDeps,
): readonly StrategyScorecardPositionDbRow[] {
  const kernelRows = readStrategyScorecardLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) return kernelRows.positions;
  return readStrategyScorecardLedgerTs(dbPath);
}

function toScorecardPosition(row: StrategyScorecardPositionDbRow): StrategyScorecardPosition {
  return {
    marketStage: row.market_stage,
    realizedPnlUsd: row.realized_pnl_usd,
    depositedUsd: row.deposited_usd,
    entryOverheadUsd: row.entry_overhead_usd,
    cumulativeFeesClaimedUsd: row.cumulative_fees_claimed_usd,
    feeEvents: {
      compoundEvents: row.compound_events,
      solConversionEvents: row.sol_conversion_events,
      quoteConversionEvents: row.quote_conversion_events,
      periodicClaimEvents: row.periodic_claim_events,
      exitSweepEvents: row.exit_sweep_events,
    },
    provenanceKind: row.provenance_kind,
    emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
    entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
    repaired: row.repaired_flag === 1,
    openedAt: row.timestamp,
    closedAt: row.closed_at,
    tokenYSymbol: row.token_y_symbol,
    poolAddress: row.pool_address,
    exitReason: row.exit_reason,
  };
}

export interface StrategyScorecardOptions extends ForensicsOptions {
  /** Paper/shadow ledger path; when absent the report carries only live. */
  readonly paperDbPath?: string | null | undefined;
}

function readScorecardCohort(
  cohort: "live" | "paper",
  dbPath: string,
  windowMs: number,
  cutoff: number,
  deps: StrategyScorecardLedgerKernelDeps,
): StrategyScorecardCohortReport {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const ledgerRows = readStrategyScorecardLedger(dbPath, deps);
  const inWindow = (row: StrategyScorecardPositionDbRow): boolean =>
    windowMs <= 0 || (row.closed_at !== null && row.closed_at >= cutoff);
  const positions = ledgerRows.filter(inWindow).map(toScorecardPosition);
  const report = buildStrategyScorecardCohort(cohort, positions);
  const historyRows = ledgerRows
    .filter((row) => !inWindow(row))
    .map(toScorecardPosition)
    .filter(economicScorecardPosition);
  return {
    ...report,
    vetoSimulation: simulateCohortEntryVetoes(positions.filter(economicScorecardPosition), {
      historyRows,
    }),
  };
}

/**
 * The simulator replays the same economic cohort the scorecard reports: a
 * quarantined (non-economic) close never scores and never writes pool history.
 */
function economicScorecardPosition(position: StrategyScorecardPosition): boolean {
  return classifyLedgerRow({
    depositedUsd: position.depositedUsd,
    realizedPnlUsd: position.realizedPnlUsd,
    provenanceKind: position.provenanceKind,
    emptyReap: position.emptyReap,
    entryFillVerified: position.entryFillVerified,
    repaired: position.repaired,
  }).economic;
}

/**
 * Read-only strategy scorecard: closed live and (when a paper DB is given)
 * paper cohorts sliced by entry market stage, ticket/overhead bucket and the
 * fee-realization arm observed in position_events. Evidence only.
 */
export function readStrategyScorecardReport(
  dbPath: string,
  options: StrategyScorecardOptions = {},
  deps: StrategyScorecardLedgerKernelDeps = {},
): StrategyScorecardReport {
  const { now, windowMs, cutoff } = resolveForensicsWindow(options);
  const paperDbPath = options.paperDbPath ?? null;
  const live = readScorecardCohort("live", dbPath, windowMs, cutoff, deps);
  const paper =
    paperDbPath === null ? null : readScorecardCohort("paper", paperDbPath, windowMs, cutoff, deps);
  return {
    generatedAt: now,
    windowMs,
    live,
    paper,
    liveDbPath: dbPath,
    paperDbPath,
    note: STRATEGY_SCORECARD_NOTE,
  };
}

/**
 * The strategy scorecard text report, rendered in Blood
 * (`native/blood/strategy_scorecard_frame.blood`).
 */
function renderStrategyScorecardReport(
  document: StrategyScorecardReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism forensics --strategy-scorecard",
    "strategy-scorecard",
    JSON.stringify(document),
    "Run `prism forensics --strategy-scorecard --json` to emit the JSON document without the renderer.",
    env,
  );
}

/**
 * The forensics report document: the `--json` payload plus the header fields the text
 * renderer needs (the ledger path and the per-table row limit). The `--json` output stays
 * unchanged and needs no Blood binary.
 */
export interface ForensicsDocument extends RuleAttributionReport {
  readonly holdBuckets: HoldBucketReport;
  readonly marketStage: MarketStageAttributionReport;
  readonly syntheticSettlements: SyntheticSettlementSummary;
  readonly dbPath: string;
  readonly top: number;
}

function buildForensicsDocument(
  report: RuleAttributionReport,
  holdBuckets: HoldBucketReport,
  marketStage: MarketStageAttributionReport,
  syntheticSettlements: SyntheticSettlementSummary,
  dbPath: string,
  top: number,
): ForensicsDocument {
  return { ...report, holdBuckets, marketStage, syntheticSettlements, dbPath, top };
}

/**
 * The human report: rendered in Blood (`native/blood/forensics_frame.blood`) from the
 * forensics document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderForensicsReport(
  document: ForensicsDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism forensics",
    "forensics",
    JSON.stringify(document),
    "Run `prism forensics --json` to emit the JSON document without the renderer.",
    env,
  );
}

export interface ForensicsReconcileOptions {
  readonly dbPath: string;
  readonly all: boolean;
  readonly windowDays: number;
  readonly outPath?: string | undefined;
}

export interface ForensicsReconcileDeps {
  readonly chain?: ReconciliationChain;
  readonly walletAddress?: string;
  readonly now?: number;
  readonly fetchImpl?: FetchLike;
}

interface ForensicsCommandOptions {
  readonly db?: string;
  readonly window?: string;
  readonly all?: boolean;
  readonly top: string;
  readonly json?: boolean;
  readonly reconcile?: boolean;
  readonly out?: string;
  readonly wallet?: string;
  /** `--paper-drift [paperDbPath]`: a path, or `true` when the flag is bare. */
  readonly paperDrift?: string | true;
  /** `--strategy-scorecard [paperDbPath]`: a path, or `true` when the flag is bare. */
  readonly strategyScorecard?: string | true;
  readonly venueScorecard?: boolean;
  readonly venueAllocation?: boolean;
  readonly dammDb?: string;
  /** v0.26.0-compatible alias: `--paper-drift --paper-db <path>`. */
  readonly paperDb?: string;
  readonly liveDb?: string;
  readonly epochAttribution?: boolean;
  readonly rwaReadiness?: boolean;
  readonly rwaMints?: string;
  readonly evmShadow?: boolean;
  /** `--chain <base|bsc>` filter for `--evm-shadow`. */
  readonly chain?: string;
}

export function resolveReconcileWallet(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.length > 0) return new PublicKey(explicit).toBase58();
  const resolved = resolveEffectivePubkey();
  if (resolved?.error) throw new Error(resolved.error);
  if (resolved?.pubkey) return resolved.pubkey;
  throw new Error("No wallet found. Pass --wallet <pubkey> or configure WALLET_PRIVATE_KEY.");
}

function resolveReconcileHelius() {
  const apiKey = process.env.HELIUS_API_KEY?.trim() ?? "";
  const rpcUrl =
    process.env.SOLANA_RPC_URL?.trim() || (apiKey ? "https://mainnet.helius-rpc.com" : "");
  const enhancedHost =
    resolveHeliusEnhancedHost(rpcUrl) ?? (apiKey ? "api-mainnet.helius-rpc.com" : null);
  if (enhancedHost === null) {
    throw new Error("Reconciliation requires a Helius SOLANA_RPC_URL or HELIUS_API_KEY.");
  }
  if (apiKey.length === 0) throw new Error("Reconciliation requires HELIUS_API_KEY.");
  return { enhancedHost, apiKey, rpcUrl };
}

/**
 * Append the Helius API key to an RPC URL ONLY when the host is Helius
 * (helius-rpc.com or a subdomain) over https — never leak the credential
 * to another provider named by SOLANA_RPC_URL, nor send it in plaintext
 * over an http:// Helius URL. Existing query params are preserved via
 * URL.searchParams (a naive `?api-key=` append corrupts URLs that already
 * carry a query string). Non-Helius, non-https, or unparseable URLs pass
 * through unchanged (downstream then fails closed without a key).
 */
function hasCredentialQueryParam(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === "api-key" || lower === "apikey") return true;
  }
  return false;
}

export function withHeliusApiKeyForRpc(rpcUrl: string, apiKey: string): string {
  if (resolveHeliusEnhancedHost(rpcUrl) === null) return rpcUrl;
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    return rpcUrl;
  }
  if (url.protocol !== "https:") {
    // Never forward a configured credential over plaintext http: fail closed
    // on a credential-bearing Helius URL instead of passing it downstream.
    if (hasCredentialQueryParam(url)) {
      throw new Error("Helius SOLANA_RPC_URL with credentials must use https://");
    }
    return rpcUrl;
  }
  url.searchParams.set("api-key", apiKey);
  return url.toString();
}

export function productionReconcileChain(fetchImpl?: FetchLike): ReconciliationChain {
  const { enhancedHost, apiKey, rpcUrl } = resolveReconcileHelius();
  // New-shape Helius enhanced payloads omit token decimals; resolve them
  // from chain (the default rpcUrl may lack the api-key query param).
  const effectiveRpcUrl = withHeliusApiKeyForRpc(rpcUrl, apiKey);
  const resolveDecimals = createRpcTokenDecimalsResolver([effectiveRpcUrl], fetchImpl);
  const prices = createPythHistoricalPriceBook({
    apiKey: process.env.PYTH_API_KEY?.trim() ?? "",
    baseUrl: process.env.PYTH_BASE_URL,
    fetchImpl,
  });
  return {
    fetchTransactions: (signatures) =>
      fetchEnhancedTransactions({ enhancedHost, apiKey, signatures, fetchImpl, resolveDecimals }),
    getPriceUsd: (mint, timestampMs) => prices.getPriceUsd(mint, timestampMs),
  };
}

function readReconcileRows(dbPath: string, windowMs: number, now: number) {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const cutoff = windowMs > 0 ? now - windowMs : 0;
  const db = new Database(dbPath, { readonly: true });
  try {
    return readReconciliationPositions(db, { windowMs, cutoff, now });
  } finally {
    db.close();
  }
}

function reconcileExitCode(status: "matched" | "drift" | "incomplete"): 0 | 1 | 3 {
  if (status === "matched") return 0;
  if (status === "drift") return 1;
  return 3;
}

export async function runForensicsReconcile(
  options: ForensicsReconcileOptions,
  deps: ForensicsReconcileDeps = {},
): Promise<0 | 1 | 2 | 3> {
  const now = deps.now ?? Date.now();
  const windowMs =
    options.all === true
      ? 0
      : Math.max(1, Math.trunc(Number.isFinite(options.windowDays) ? options.windowDays : 30)) *
        86_400_000;
  const report = await buildReconciliationReport({
    rows: readReconcileRows(options.dbPath, windowMs, now),
    walletAddress: deps.walletAddress ?? resolveReconcileWallet(undefined),
    chain: deps.chain ?? productionReconcileChain(deps.fetchImpl),
    generatedAt: now,
    windowMs,
  });
  const artifact = sealReconciliationArtifact(report);
  const json = JSON.stringify(artifact, null, 2);
  if (options.outPath !== undefined) writeFileSync(options.outPath, `${json}\n`, { mode: 0o600 });
  console.log(json);
  return reconcileExitCode(artifact.comparison.status);
}

function printForensicsOutputs(
  report: RuleAttributionReport,
  holdBuckets: HoldBucketReport,
  marketStage: MarketStageAttributionReport,
  syntheticSettlements: SyntheticSettlementSummary,
  dbPath: string,
  top: number,
  json: boolean,
): void {
  if (json) {
    console.log(
      JSON.stringify({ ...report, holdBuckets, marketStage, syntheticSettlements }, null, 2),
    );
    return;
  }
  console.log(
    renderForensicsReport(
      buildForensicsDocument(report, holdBuckets, marketStage, syntheticSettlements, dbPath, top),
    ),
  );
}

const EPOCH_ATTRIBUTION_UNSUPPORTED_FLAGS: ReadonlyArray<{
  readonly flag: string;
  readonly isPresent: (opts: ForensicsCommandOptions, command: Command) => boolean;
}> = [
  { flag: "--reconcile", isPresent: (opts) => opts.reconcile === true },
  { flag: "--strategy-scorecard", isPresent: (opts) => opts.strategyScorecard !== undefined },
  { flag: "--venue-scorecard", isPresent: (opts) => opts.venueScorecard === true },
  { flag: "--venue-allocation", isPresent: (opts) => opts.venueAllocation === true },
  { flag: "--damm-db", isPresent: (opts) => opts.dammDb !== undefined },
  { flag: "--paper-drift", isPresent: (opts) => opts.paperDrift !== undefined },
  { flag: "--paper-db", isPresent: (opts) => opts.paperDb !== undefined },
  { flag: "--window", isPresent: (opts) => opts.window !== undefined },
  { flag: "--all", isPresent: (opts) => opts.all === true },
  { flag: "--out", isPresent: (opts) => opts.out !== undefined },
  { flag: "--wallet", isPresent: (opts) => opts.wallet !== undefined },
  { flag: "--live-db", isPresent: (opts) => opts.liveDb !== undefined },
  {
    flag: "--top",
    isPresent: (_opts, command) => command.getOptionValueSource("top") === "cli",
  },
  { flag: "--rwa-mints", isPresent: (opts) => opts.rwaMints !== undefined },
  { flag: "--rwa-readiness", isPresent: (opts) => opts.rwaReadiness === true },
  { flag: "--evm-shadow", isPresent: (opts) => opts.evmShadow === true },
  { flag: "--chain", isPresent: (opts) => opts.chain !== undefined },
];

function unsupportedEpochAttributionFlags(
  opts: ForensicsCommandOptions,
  command: Command,
): string[] {
  return EPOCH_ATTRIBUTION_UNSUPPORTED_FLAGS.filter((entry) => entry.isPresent(opts, command)).map(
    (entry) => entry.flag,
  );
}

/**
 * Read-only epoch attribution report: the Blood `epoch-attribution-ledger`
 * read is primary, and any kernel outage, bsqlite error or malformed document
 * falls back to the schema-aware TypeScript SQLite read in
 * `engine/config-epoch-attribution.ts` (logged at debug), which is also the
 * parity oracle. The supersession pass, sanitized snapshot diff and NULL-safe
 * aggregation stay in `buildEpochAttributionReport`.
 */
export function readEpochAttributionReport(
  dbPath: string,
  deps: EpochAttributionLedgerKernelDeps = {},
  generatedAtMs?: number,
): EpochAttributionReport {
  const kernelRows = readEpochAttributionLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) {
    const rowsInput = {
      kind: "rows" as const,
      deployEpochs: kernelRows.deployEpochs,
      configHistoryEvents: kernelRows.configHistoryEvents,
      positions: kernelRows.positions,
      auditRows: kernelRows.auditRows,
    };
    return buildEpochAttributionReport(
      generatedAtMs === undefined ? rowsInput : { ...rowsInput, generatedAtMs },
    );
  }
  const sqliteInput = { kind: "sqlite" as const, dbPath };
  return buildEpochAttributionReport(
    generatedAtMs === undefined ? sqliteInput : { ...sqliteInput, generatedAtMs },
  );
}

/**
 * The epoch attribution text report, rendered in Blood
 * (`native/blood/epoch_attribution_frame.blood`) with the TypeScript
 * renderer as the automatic fallback when no Blood binary is available.
 */
function renderEpochAttributionText(
  report: EpochAttributionReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  try {
    return requireBloodFrame(
      "prism forensics --epoch-attribution",
      "epoch-attribution",
      JSON.stringify(report),
      "Run `prism forensics --epoch-attribution --json` to emit the JSON document without the renderer.",
      env,
    );
  } catch {
    return renderEpochAttributionReport(report);
  }
}

function runEpochAttributionCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  command: Command,
): void {
  const unsupported = unsupportedEpochAttributionFlags(opts, command);
  if (unsupported.length > 0) {
    throw new Error(`--epoch-attribution cannot be combined with ${unsupported.join(", ")}`);
  }
  const report = readEpochAttributionReport(dbPath);
  console.log(
    opts.json === true ? JSON.stringify(report, null, 2) : renderEpochAttributionText(report),
  );
}

async function runReconcileCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  parsedWindow: number,
): Promise<0 | 1 | 2 | 3> {
  const base: ForensicsReconcileOptions = {
    dbPath,
    all: opts.all === true,
    windowDays: Number.isFinite(parsedWindow) ? parsedWindow : 30,
  };
  const options = opts.out === undefined ? base : { ...base, outPath: opts.out };
  return runForensicsReconcile(options, { walletAddress: resolveReconcileWallet(opts.wallet) });
}

/** Commander's optional option-argument contract: bare flag is literal `true`. */
function suppliedPaperPath(value: string | true | undefined): string | undefined {
  return value === undefined || value === true || value.length === 0 ? undefined : value;
}

/**
 * Resolve the paper ledger path from the canonical `--paper-drift [paperDbPath]`
 * value and the retained v0.26.0 alias `--paper-drift --paper-db <path>`.
 * Differing paths are refused instead of silently picking one, and a bare
 * `--paper-drift` with neither path names both supported spellings.
 */
function resolvePaperDriftPath(opts: ForensicsCommandOptions): string {
  const inline = suppliedPaperPath(opts.paperDrift);
  const alias = suppliedPaperPath(opts.paperDb);
  if (inline !== undefined && alias !== undefined && inline !== alias) {
    throw new Error(
      `Conflicting paper DB paths: --paper-drift ${inline} and --paper-db ${alias}; pass only one path.`,
    );
  }
  const resolved = inline ?? alias;
  if (resolved === undefined) {
    throw new Error(
      "--paper-drift requires a paper DB path: pass --paper-drift <paperDbPath> or --paper-db <path>.",
    );
  }
  return resolved;
}

interface ResolvedScorecardPaths {
  readonly liveDbPath: string;
  readonly paperDbPath: string | null;
}

function resolveScorecardPaths(
  opts: ForensicsCommandOptions,
  dbPath: string,
): ResolvedScorecardPaths {
  const inline = suppliedPaperPath(opts.strategyScorecard);
  const alias = suppliedPaperPath(opts.paperDb);
  if (inline !== undefined && alias !== undefined && inline !== alias) {
    throw new Error(
      `Conflicting paper DB paths: --strategy-scorecard ${inline} and --paper-db ${alias}; pass only one path.`,
    );
  }
  const liveDbPath = opts.liveDb !== undefined && opts.liveDb.length > 0 ? opts.liveDb : dbPath;
  return { liveDbPath, paperDbPath: inline ?? alias ?? null };
}

/**
 * The venue paper scorecard text report, rendered in Blood
 * (`native/blood/venue_scorecard_frame.blood`).
 */
function renderVenueScorecardReport(
  document: VenueScorecardReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism forensics --venue-scorecard",
    "venue-scorecard",
    JSON.stringify(document),
    "Run `prism forensics --venue-scorecard --json` to emit the JSON document without the renderer.",
    env,
  );
}

function venueScorecardConflictFlags(opts: ForensicsCommandOptions): string[] {
  const flagged = [
    { flag: "--reconcile", present: opts.reconcile === true },
    { flag: "--strategy-scorecard", present: opts.strategyScorecard !== undefined },
    { flag: "--venue-allocation", present: opts.venueAllocation === true },
    { flag: "--paper-drift", present: opts.paperDrift !== undefined },
    { flag: "--paper-db", present: opts.paperDb !== undefined },
    { flag: "--epoch-attribution", present: opts.epochAttribution === true },
    { flag: "--rwa-readiness", present: opts.rwaReadiness === true },
    { flag: "--rwa-mints", present: opts.rwaMints !== undefined },
    { flag: "--evm-shadow", present: opts.evmShadow === true },
    { flag: "--chain", present: opts.chain !== undefined },
  ];
  return flagged.filter((entry) => entry.present).map((entry) => entry.flag);
}

function runVenueScorecardCommand(opts: ForensicsCommandOptions, dbPath: string): void {
  const conflicts = venueScorecardConflictFlags(opts);
  if (conflicts.length > 0) {
    throw new Error(`--venue-scorecard cannot be combined with ${conflicts.join(", ")}`);
  }
  const report = readVenueScorecardReport(dbPath, { dammDbPath: opts.dammDb ?? null });
  console.log(
    opts.json === true ? JSON.stringify(report, null, 2) : renderVenueScorecardReport(report),
  );
}

function venueAllocationConflictFlags(opts: ForensicsCommandOptions, command: Command): string[] {
  const flagged = [
    { flag: "--reconcile", present: opts.reconcile === true },
    { flag: "--strategy-scorecard", present: opts.strategyScorecard !== undefined },
    { flag: "--venue-scorecard", present: opts.venueScorecard === true },
    { flag: "--damm-db", present: opts.dammDb !== undefined },
    { flag: "--paper-drift", present: opts.paperDrift !== undefined },
    { flag: "--paper-db", present: opts.paperDb !== undefined },
    { flag: "--live-db", present: opts.liveDb !== undefined },
    { flag: "--epoch-attribution", present: opts.epochAttribution === true },
    { flag: "--rwa-readiness", present: opts.rwaReadiness === true },
    { flag: "--rwa-mints", present: opts.rwaMints !== undefined },
    { flag: "--evm-shadow", present: opts.evmShadow === true },
    { flag: "--chain", present: opts.chain !== undefined },
    { flag: "--window", present: opts.window !== undefined },
    { flag: "--all", present: opts.all === true },
    { flag: "--out", present: opts.out !== undefined },
    { flag: "--wallet", present: opts.wallet !== undefined },
    { flag: "--top", present: command.getOptionValueSource("top") === "cli" },
  ];
  return flagged.filter((entry) => entry.present).map((entry) => entry.flag);
}

/**
 * Opt-in Blood seam for the read-only router block. Unset/off keeps the plan
 * byte-identical to the pure TypeScript evaluation; `shadow` only reports the
 * kernel verdict; `primary` adopts kernel routes that agree with the oracle.
 */
function venueRouterKernelMode(
  env: Readonly<Record<string, string | undefined>>,
): "off" | "shadow" | "primary" {
  const raw = env.PRISM_BLOOD_VENUE_ROUTER?.trim().toLowerCase();
  if (raw === "shadow") return "shadow";
  if (raw === "primary") return "primary";
  return "off";
}

async function runVenueAllocationCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  command: Command,
): Promise<void> {
  const conflicts = venueAllocationConflictFlags(opts, command);
  if (conflicts.length > 0) {
    throw new Error(`--venue-allocation cannot be combined with ${conflicts.join(", ")}`);
  }
  const scorecard = readVenueScorecardReport(dbPath);
  const mode = venueRouterKernelMode(process.env);
  if (mode === "off") {
    console.log(JSON.stringify(evaluateVenueAllocation(scorecard), null, 2));
    return;
  }
  const plan = await evaluateVenueAllocationWithRouterKernel(scorecard, undefined, { mode });
  console.log(JSON.stringify(plan, null, 2));
}

function strategyScorecardConflictFlags(opts: ForensicsCommandOptions): string[] {
  const flagged = [
    { flag: "--venue-scorecard", present: opts.venueScorecard === true },
    { flag: "--venue-allocation", present: opts.venueAllocation === true },
    { flag: "--reconcile", present: opts.reconcile === true },
    { flag: "--paper-drift", present: opts.paperDrift !== undefined },
    { flag: "--rwa-readiness", present: opts.rwaReadiness === true },
    { flag: "--rwa-mints", present: opts.rwaMints !== undefined },
    { flag: "--evm-shadow", present: opts.evmShadow === true },
    { flag: "--chain", present: opts.chain !== undefined },
  ];
  return flagged.filter((entry) => entry.present).map((entry) => entry.flag);
}

function runStrategyScorecardCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  parsedWindow: number,
): void {
  const conflicts = strategyScorecardConflictFlags(opts);
  if (conflicts.length > 0) {
    throw new Error(`--strategy-scorecard cannot be combined with ${conflicts.join(", ")}`);
  }
  const { liveDbPath, paperDbPath } = resolveScorecardPaths(opts, dbPath);
  const report = readStrategyScorecardReport(liveDbPath, {
    all: opts.all === true,
    ...(Number.isFinite(parsedWindow) ? { windowDays: parsedWindow } : undefined),
    paperDbPath,
  });
  console.log(
    opts.json === true ? JSON.stringify(report, null, 2) : renderStrategyScorecardReport(report),
  );
}

interface RwaReadinessConflict {
  readonly flag: string;
  readonly present: boolean;
}

function rwaReadinessConflictFlags(opts: ForensicsCommandOptions, command: Command): string[] {
  const conflicts: ReadonlyArray<RwaReadinessConflict> = [
    { flag: "--reconcile", present: opts.reconcile === true },
    { flag: "--strategy-scorecard", present: opts.strategyScorecard !== undefined },
    { flag: "--venue-scorecard", present: opts.venueScorecard === true },
    { flag: "--venue-allocation", present: opts.venueAllocation === true },
    { flag: "--damm-db", present: opts.dammDb !== undefined },
    { flag: "--paper-drift", present: opts.paperDrift !== undefined },
    { flag: "--paper-db", present: opts.paperDb !== undefined },
    { flag: "--live-db", present: opts.liveDb !== undefined },
    { flag: "--epoch-attribution", present: opts.epochAttribution === true },
    { flag: "--window", present: opts.window !== undefined },
    { flag: "--all", present: opts.all === true },
    { flag: "--out", present: opts.out !== undefined },
    { flag: "--wallet", present: opts.wallet !== undefined },
    { flag: "--top", present: command.getOptionValueSource("top") === "cli" },
    { flag: "--evm-shadow", present: opts.evmShadow === true },
    { flag: "--chain", present: opts.chain !== undefined },
  ];
  return conflicts.filter((entry) => entry.present).map((entry) => entry.flag);
}

function runRwaReadinessCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  command: Command,
): void {
  const conflicts = rwaReadinessConflictFlags(opts, command);
  if (conflicts.length > 0) {
    throw new Error(`--rwa-readiness cannot be combined with ${conflicts.join(", ")}`);
  }
  const report = buildRwaReadinessReport({
    kind: "sqlite",
    dbPath,
    rwaMints: opts.rwaMints ?? process.env.RWA_MINTS ?? "",
  });
  console.log(
    opts.json === true ? JSON.stringify(report, null, 2) : renderRwaReadinessReport(report),
  );
}

function parseEvmShadowChain(raw: string | undefined): "base" | "bsc" | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "base" || normalized === "bsc") return normalized;
  throw new Error(`--chain must be base or bsc (got "${raw}")`);
}

function evmShadowConflictFlags(opts: ForensicsCommandOptions, command: Command): string[] {
  const conflicts: ReadonlyArray<RwaReadinessConflict> = [
    { flag: "--reconcile", present: opts.reconcile === true },
    { flag: "--strategy-scorecard", present: opts.strategyScorecard !== undefined },
    { flag: "--venue-scorecard", present: opts.venueScorecard === true },
    { flag: "--venue-allocation", present: opts.venueAllocation === true },
    { flag: "--damm-db", present: opts.dammDb !== undefined },
    { flag: "--paper-drift", present: opts.paperDrift !== undefined },
    { flag: "--paper-db", present: opts.paperDb !== undefined },
    { flag: "--live-db", present: opts.liveDb !== undefined },
    { flag: "--epoch-attribution", present: opts.epochAttribution === true },
    { flag: "--rwa-readiness", present: opts.rwaReadiness === true },
    { flag: "--rwa-mints", present: opts.rwaMints !== undefined },
    { flag: "--window", present: opts.window !== undefined },
    { flag: "--all", present: opts.all === true },
    { flag: "--out", present: opts.out !== undefined },
    { flag: "--wallet", present: opts.wallet !== undefined },
    { flag: "--top", present: command.getOptionValueSource("top") === "cli" },
  ];
  return conflicts.filter((entry) => entry.present).map((entry) => entry.flag);
}

function runEvmShadowCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  command: Command,
): void {
  const conflicts = evmShadowConflictFlags(opts, command);
  if (conflicts.length > 0) {
    throw new Error(`--evm-shadow cannot be combined with ${conflicts.join(", ")}`);
  }
  const chain = parseEvmShadowChain(opts.chain);
  const report = buildEvmShadowReportFromDb(dbPath, chain === undefined ? {} : { chain });
  console.log(
    opts.json === true ? JSON.stringify(report, null, 2) : formatEvmShadowReportText(report),
  );
}

async function runPaperDriftCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  parsedWindow: number,
  top: number,
): Promise<void> {
  if (opts.reconcile === true) {
    throw new Error("--paper-drift cannot be combined with --reconcile");
  }
  const paperDbPath = resolvePaperDriftPath(opts);
  const liveDbPath = opts.liveDb !== undefined && opts.liveDb.length > 0 ? opts.liveDb : dbPath;
  const report = readPaperDriftReport({
    paperDbPath,
    liveDbPath,
    all: opts.all === true,
    ...(Number.isFinite(parsedWindow) ? { windowDays: parsedWindow } : undefined),
    top,
  });
  console.log(
    opts.json === true
      ? JSON.stringify(report, null, 2)
      : renderPaperDriftReport(report, { paper: paperDbPath, live: liveDbPath }),
  );
}

export const forensicsCommand = new Command("forensics")
  .description("Per-rule and per-pool PnL attribution from the local ledger (read-only)")
  .option("-d, --db <path>", "SQLite database path")
  .option("-w, --window <days>", "Trailing window in days (default 30; 7 with --paper-drift)")
  .option("-a, --all", "Scan all history")
  .option("-n, --top <n>", "Rows per table", "15")
  .option("-j, --json", "Emit the full report as JSON")
  .option("--reconcile", "Compare closed-position PnL with chain transaction evidence")
  .option("--out <path>", "Also write the reconciliation artifact to a file")
  .option("--wallet <pubkey>", "Wallet to reconcile (defaults to the configured wallet)")
  .option(
    "--strategy-scorecard [paperDbPath]",
    "Read-only closed-cohort scorecard by market stage, ticket/overhead bucket and fee-realization arm",
  )
  .option(
    "--venue-scorecard",
    "Read-only side-by-side paper venue scorecard (DLMM Classic, DLMM Pro, Raydium CLMM, Orca Whirlpool, optional DAMM v2)",
  )
  .option(
    "--venue-allocation",
    "Read-only venue allocation framework: sample-size-aware venue assessment, promotion/demotion verdicts and the proposed default-off paper A/B policy (JSON)",
  )
  .option(
    "--damm-db <path>",
    "Offline ops/damm-recorder.ts SQLite capture for the --venue-scorecard DAMM v2 row",
  )
  .option(
    "--paper-drift [paperDbPath]",
    "Compare a paper/shadow profile DB (file or data directory) against a live profile DB",
  )
  .option("--paper-db <path>", "Paper/shadow SQLite database path (alias for --paper-drift <path>)")
  .option("--live-db <path>", "Live SQLite database path (defaults to --db with --paper-drift)")
  .option(
    "--epoch-attribution",
    "Read-only deploy/config epoch attribution over the config_history and deploy_epoch journals",
  )
  .option(
    "--rwa-readiness",
    "Read-only RWA provenance, stock-lookalike, and paper-eligibility audit",
  )
  .option(
    "--rwa-mints <csv>",
    "Comma-separated verified RWA mint allowlist for --rwa-readiness (defaults to configured RWA_MINTS)",
  )
  .option(
    "--evm-shadow",
    "Read-only EVM micro-canary live-vs-paper shadow drift report from evm_canary_trades",
  )
  .option("--chain <chain>", "Settlement chain filter for --evm-shadow (base | bsc)")
  // oxlint-disable-next-line complexity -- subcommand dispatch across six output modes.
  .action(async (opts: ForensicsCommandOptions, command: Command) => {
    const dbPath = opts.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    const parsedWindow = opts.window === undefined ? Number.NaN : Number(opts.window);
    const parsedTop = Number(opts.top);
    const top = Number.isFinite(parsedTop) ? Math.min(200, Math.max(1, Math.trunc(parsedTop))) : 15;
    try {
      if (opts.rwaMints !== undefined && opts.rwaReadiness !== true) {
        throw new Error("--rwa-mints requires --rwa-readiness");
      }
      if (opts.rwaReadiness === true) {
        runRwaReadinessCommand(opts, dbPath, command);
        return;
      }
      if (opts.chain !== undefined && opts.evmShadow !== true) {
        throw new Error("--chain requires --evm-shadow");
      }
      if (opts.evmShadow === true) {
        runEvmShadowCommand(opts, dbPath, command);
        return;
      }
      if (opts.epochAttribution === true) {
        runEpochAttributionCommand(opts, dbPath, command);
        return;
      }
      if (opts.dammDb !== undefined && opts.venueScorecard !== true) {
        throw new Error("--damm-db requires --venue-scorecard");
      }
      if (opts.venueAllocation === true) {
        await runVenueAllocationCommand(opts, dbPath, command);
        return;
      }
      if (opts.venueScorecard === true) {
        runVenueScorecardCommand(opts, dbPath);
        return;
      }
      if (opts.strategyScorecard !== undefined) {
        runStrategyScorecardCommand(opts, dbPath, parsedWindow);
        return;
      }
      if (opts.paperDrift !== undefined || opts.paperDb !== undefined) {
        await runPaperDriftCommand(opts, dbPath, parsedWindow, top);
        return;
      }
      if (opts.reconcile === true) {
        process.exitCode = await runReconcileCommand(opts, dbPath, parsedWindow);
        return;
      }
      const windowOptions = {
        all: opts.all === true,
        windowDays: Number.isFinite(parsedWindow) ? parsedWindow : 30,
      };
      const report = await readForensicsReport(dbPath, windowOptions);
      const holdBuckets = await readHoldBucketReport(dbPath, windowOptions);
      const marketStage = readMarketStageAttributionReport(dbPath, windowOptions);
      const syntheticSettlements = readSyntheticSettlementSummary(dbPath, windowOptions);
      printForensicsOutputs(
        report,
        holdBuckets,
        marketStage,
        syntheticSettlements,
        dbPath,
        top,
        opts.json === true,
      );
    } catch (error) {
      const message =
        error instanceof EpochAttributionReadError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      console.error(`forensics failed: ${message}`);
      const reconcileMode =
        opts.reconcile === true &&
        opts.epochAttribution !== true &&
        opts.rwaReadiness !== true &&
        opts.rwaMints === undefined &&
        opts.evmShadow !== true &&
        opts.chain === undefined;
      process.exitCode = reconcileMode ? 2 : 1;
    }
  });
