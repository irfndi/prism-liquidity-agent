/**
 * Read-only SQLite reader and text renderer for paper-vs-live realism drift
 * (`prism forensics --paper-drift`). Pure aggregation lives in
 * `paper-drift-aggregate.ts`.
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import type { JsonValue } from "./types.js";
import {
  DAY_MS,
  buildPaperDriftReport,
  finiteOrNull,
  nonNegativeOrNull,
  resolveWindow,
  type PaperDriftDecisionRow,
  type PaperDriftPositionRow,
  type PaperDriftSettlementJobRow,
  type PaperDriftReport,
  type PaperDriftSideInput,
  type PaperDriftWindow,
} from "./paper-drift-aggregate.js";

export interface PaperDriftReadOptions {
  readonly paperDbPath: string;
  readonly liveDbPath: string;
  readonly all?: boolean;
  readonly windowDays?: number;
  readonly now?: number;
  readonly top?: number;
}

// ─── Read-only SQLite readers ────────────────────────────────────────────────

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

function columnExpr(db: Database, table: string, column: string, alias = ""): string {
  if (!hasColumn(db, table, column)) return "NULL";
  return alias.length > 0 ? `${alias}.${column}` : column;
}

function isJsonRecord(value: JsonValue | null): value is { readonly [key: string]: JsonValue } {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function parseMetadataObject(raw: string | null): { readonly [key: string]: JsonValue } | null {
  if (raw === null || raw.length === 0) return null;
  try {
    // SAFETY: JSON.parse returns JSON-shaped values; isJsonRecord validates the object shape.
    const parsed = JSON.parse(raw) as JsonValue;
    return isJsonRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function jsonNumberField(
  meta: { readonly [key: string]: JsonValue } | null,
  key: string,
): number | null {
  if (meta === null) return null;
  const value = meta[key];
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: the tag check above establishes a JSON number value.
  return finiteOrNull(value as number);
}

function metadataNonNegative(
  meta: { readonly [key: string]: JsonValue } | null,
  key: string,
): number | null {
  return nonNegativeOrNull(jsonNumberField(meta, key));
}

interface EventCosts {
  readonly enterMeta: { readonly [key: string]: JsonValue } | null;
  readonly exitMeta: { readonly [key: string]: JsonValue } | null;
}

function emptyEventCosts(): EventCosts {
  return { enterMeta: null, exitMeta: null };
}

interface ClosedColumnSql {
  readonly expr: string;
  readonly condition: string;
}

function closedColumnSql(db: Database, alias: string): ClosedColumnSql | null {
  const hasClosed = hasColumn(db, "positions", "closed_at");
  const hasPaperExited = hasColumn(db, "positions", "paper_exited_at");
  if (!hasClosed && !hasPaperExited) return null;
  const prefix = alias.length > 0 ? `${alias}.` : "";
  if (hasClosed && hasPaperExited) {
    const closed = `${prefix}closed_at`;
    const paper = `${prefix}paper_exited_at`;
    return {
      expr: `COALESCE(${closed}, ${paper})`,
      condition: `(${closed} IS NOT NULL OR ${paper} IS NOT NULL)`,
    };
  }
  const column = hasClosed ? `${prefix}closed_at` : `${prefix}paper_exited_at`;
  return { expr: column, condition: `${column} IS NOT NULL` };
}

interface EventCostRow {
  readonly position_id: string;
  readonly event: string;
  readonly metadata: string | null;
}

function eventCostTablesAvailable(db: Database): boolean {
  return (
    tableExists(db, "position_events") &&
    tableExists(db, "positions") &&
    hasColumn(db, "position_events", "position_id") &&
    hasColumn(db, "positions", "position_id")
  );
}

function applyEventCostRow(map: Map<string, EventCosts>, row: EventCostRow): void {
  const current = map.get(row.position_id) ?? emptyEventCosts();
  const parsed = parseMetadataObject(row.metadata);
  if (row.event === "ENTER" && current.enterMeta === null) {
    map.set(row.position_id, { ...current, enterMeta: parsed });
    return;
  }
  if (row.event === "EXIT" && current.exitMeta === null) {
    map.set(row.position_id, { ...current, exitMeta: parsed });
    return;
  }
  map.set(row.position_id, current);
}

function eventCostsByPosition(db: Database, window: PaperDriftWindow): Map<string, EventCosts> {
  const map = new Map<string, EventCosts>();
  if (!eventCostTablesAvailable(db)) return map;
  const closed = closedColumnSql(db, "p");
  if (closed === null) return map;
  const cutoffClause = window.windowMs > 0 ? ` AND ${closed.expr} >= ?` : "";
  const params = window.windowMs > 0 ? [window.cutoff] : [];
  // SAFETY: the SELECT projects position_id/event/metadata columns from the existing position_events table.
  const rows = db
    .query(
      `SELECT e.position_id AS position_id, e.event AS event, e.metadata AS metadata
         FROM position_events e
        WHERE e.event IN ('ENTER', 'EXIT')
          AND e.position_id IN (
            SELECT p.position_id FROM positions p
             WHERE ${closed.condition}${cutoffClause}
          )
        ORDER BY e.created_at ASC, e.rowid ASC`,
    )
    .all(...params) as EventCostRow[];
  for (const row of rows) applyEventCostRow(map, row);
  return map;
}

function sumPrepReceiptFees(meta: { readonly [key: string]: JsonValue } | null): number | null {
  if (meta === null) return null;
  const receipts = meta.prepReceipts;
  if (!Array.isArray(receipts)) return null;
  if (receipts.length === 0) return 0;
  let total = 0;
  for (const item of receipts) {
    if (!isJsonRecord(item)) return null;
    const feeUsd = metadataNonNegative(item, "feeUsd");
    if (feeUsd === null) return null;
    total += feeUsd;
  }
  return total;
}

function paperPositionCosts(
  costs: EventCosts | undefined,
): Pick<
  PaperDriftPositionRow,
  "exitShortfallUsd" | "exitSlippageUsd" | "entryPriorityFeeUsd" | "livePrepFeeUsd"
> {
  const exitMeta = costs?.exitMeta ?? null;
  const enterMeta = costs?.enterMeta ?? null;
  const entryPriorityFeeUsd =
    metadataNonNegative(enterMeta, "entryPriorityFeeUsd") ??
    metadataNonNegative(exitMeta, "entryPriorityFeeUsd");
  return {
    exitShortfallUsd: metadataNonNegative(exitMeta, "exitShortfallUsd"),
    exitSlippageUsd: metadataNonNegative(exitMeta, "exitSlippageUsd"),
    entryPriorityFeeUsd,
    livePrepFeeUsd: null,
  };
}

function livePositionCosts(
  costs: EventCosts | undefined,
): Pick<
  PaperDriftPositionRow,
  "exitShortfallUsd" | "exitSlippageUsd" | "entryPriorityFeeUsd" | "livePrepFeeUsd"
> {
  return {
    exitShortfallUsd: null,
    exitSlippageUsd: null,
    entryPriorityFeeUsd: null,
    livePrepFeeUsd: sumPrepReceiptFees(costs?.enterMeta ?? null),
  };
}

interface PositionDbRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly position_pubkey: string | null;
  readonly realized_pnl_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
}

function filterClosedPositionsForRole(
  rows: ReadonlyArray<PositionDbRow>,
  role: "paper" | "live",
): ReadonlyArray<PositionDbRow> {
  if (role === "paper") return rows;
  return rows.filter(
    (row) => row.position_pubkey !== null && !row.position_id.startsWith("paper-"),
  );
}

function readClosedPositions(
  db: Database,
  role: "paper" | "live",
  window: PaperDriftWindow,
): ReadonlyArray<PositionDbRow> {
  if (
    !tableExists(db, "positions") ||
    !hasColumn(db, "positions", "position_id") ||
    !hasColumn(db, "positions", "pool_address")
  ) {
    return [];
  }
  const closed = closedColumnSql(db, "");
  if (closed === null) return [];
  const solExpr = columnExpr(db, "positions", "realized_pnl_sol");
  const feesExpr = columnExpr(db, "positions", "cumulative_fees_claimed_usd");
  const pubkeyExpr = columnExpr(db, "positions", "position_pubkey");
  const cutoffClause = window.windowMs > 0 ? ` AND ${closed.expr} >= ?` : "";
  // SAFETY: the SELECT projects the named positions columns (or NULL literals when absent).
  const rows = db
    .query(
      `SELECT position_id, pool_address, ${pubkeyExpr} AS position_pubkey,
              realized_pnl_usd, ${solExpr} AS realized_pnl_sol,
              ${feesExpr} AS cumulative_fees_claimed_usd
         FROM positions
        WHERE ${closed.condition}${cutoffClause}
        ORDER BY ${closed.expr} ASC, rowid ASC`,
    )
    .all(...(window.windowMs > 0 ? [window.cutoff] : [])) as PositionDbRow[];
  return filterClosedPositionsForRole(rows, role);
}

function readEnterDecisions(db: Database, window: PaperDriftWindow): PaperDriftDecisionRow[] {
  if (
    !tableExists(db, "audit") ||
    !hasColumn(db, "audit", "action") ||
    !hasColumn(db, "audit", "pool_address") ||
    !hasColumn(db, "audit", "executed")
  ) {
    return [];
  }
  const timestampFilter =
    window.windowMs > 0 && hasColumn(db, "audit", "timestamp") ? " AND timestamp >= ?" : "";
  // SAFETY: the SELECT projects pool_address/executed from the existing audit table.
  const rows = db
    .query(
      `SELECT pool_address, executed FROM audit
        WHERE action = 'ENTER'${timestampFilter}
        ORDER BY timestamp ASC, rowid ASC`,
    )
    .all(
      ...(window.windowMs > 0 && hasColumn(db, "audit", "timestamp") ? [window.cutoff] : []),
    ) as Array<{
    pool_address: string;
    executed: number | null;
  }>;
  return rows.map((row) => ({
    poolAddress: row.pool_address,
    executed: Boolean(row.executed),
  }));
}

function readSettlementJobs(db: Database, window: PaperDriftWindow): PaperDriftSettlementJobRow[] {
  if (
    !tableExists(db, "settlement_jobs") ||
    !hasColumn(db, "settlement_jobs", "pool_address") ||
    !hasColumn(db, "settlement_jobs", "status") ||
    !hasColumn(db, "settlement_jobs", "execution_cost_usd") ||
    !hasColumn(db, "settlement_jobs", "position_id")
  ) {
    return [];
  }
  const cutoffClause =
    window.windowMs > 0 && hasColumn(db, "settlement_jobs", "created_at")
      ? " WHERE created_at >= ?"
      : "";
  // SAFETY: the SELECT projects the named settlement_jobs columns from the existing table.
  const rows = db
    .query(
      `SELECT position_id, pool_address, status, execution_cost_usd
         FROM settlement_jobs${cutoffClause}
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(
      ...(window.windowMs > 0 && hasColumn(db, "settlement_jobs", "created_at")
        ? [window.cutoff]
        : []),
    ) as Array<{
    position_id: string;
    pool_address: string;
    status: string;
    execution_cost_usd: number | null;
  }>;
  return rows
    .filter(
      (row) => !row.position_id.startsWith("rollback:") && !row.position_id.startsWith("orphan:"),
    )
    .map((row) => ({
      poolAddress: row.pool_address,
      positionId: row.position_id,
      confirmed: row.status === "confirmed",
      executionCostUsd: finiteOrNull(row.execution_cost_usd),
    }));
}

function readPaperDriftSide(
  dbPath: string,
  role: "paper" | "live",
  window: PaperDriftWindow,
): PaperDriftSideInput {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const db = new Database(dbPath, { readonly: true });
  try {
    const eventCosts = eventCostsByPosition(db, window);
    const positions = readClosedPositions(db, role, window).map((row) => {
      const costs =
        role === "paper"
          ? paperPositionCosts(eventCosts.get(row.position_id))
          : livePositionCosts(eventCosts.get(row.position_id));
      return {
        positionId: row.position_id,
        poolAddress: row.pool_address,
        realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
        realizedPnlSol: finiteOrNull(row.realized_pnl_sol),
        cumulativeFeesClaimedUsd: finiteOrNull(row.cumulative_fees_claimed_usd),
        ...costs,
      };
    });
    return {
      enterDecisions: readEnterDecisions(db, window),
      positions,
      settlementJobs: role === "live" ? readSettlementJobs(db, window) : [],
    };
  } finally {
    db.close();
  }
}

/** Read both profile DBs (read-only) and build the realism drift report. */
export function readPaperDriftReport(options: PaperDriftReadOptions): PaperDriftReport {
  const window = resolveWindow(options);
  const paper = readPaperDriftSide(options.paperDbPath, "paper", window);
  const live = readPaperDriftSide(options.liveDbPath, "live", window);
  return buildPaperDriftReport({
    paper,
    live,
    window,
    ...(options.top !== undefined ? { top: options.top } : undefined),
  });
}

function formatMoney(value: number | null): string {
  if (value === null) return "unknown";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPercent(value: number | null): string {
  return value === null ? "unknown" : `${(value * 100).toFixed(1)}%`;
}

function formatPctPoints(value: number | null): string {
  if (value === null) return "unknown";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}pp`;
}

function formatSol(value: number | null): string {
  if (value === null) return "unknown";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(6)} SOL`;
}

function formatRatioPct(value: number | null): string {
  if (value === null) return "unknown";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

/** Concise human-readable text report (no Blood renderer required). */
export function renderPaperDriftReport(report: PaperDriftReport): string {
  const lines: string[] = [];
  const windowLabel =
    report.windowMs > 0 ? `trailing ${Math.round(report.windowMs / DAY_MS)}d` : "all history";
  lines.push(`Paper-vs-live realism drift (${windowLabel})`);
  lines.push(
    `matched pools: ${report.matchedPoolCount} (paper-only: ${report.paperOnlyPoolCount}, live-only: ${report.liveOnlyPoolCount})`,
  );
  if (report.status === "no-matched-pools") {
    lines.push(`status: unknown — ${report.reason ?? "no matched pools"}`);
    return lines.join("\n");
  }
  const t = report.totals;
  lines.push(
    `fill rate: paper ${formatPercent(t.paperFillRate)} (${t.paperEnterExecuted}/${t.paperEnterAttempts}) · live ${formatPercent(t.liveFillRate)} (${t.liveEnterExecuted}/${t.liveEnterAttempts}) · drift ${formatPctPoints(t.fillRateDriftPctPoints)}`,
  );
  lines.push(
    `fee accrual: paper ${formatMoney(t.paperFeesUsd)} · live ${formatMoney(t.liveFeesUsd)} · error ${formatMoney(t.feeAccrualErrorUsd)} (${formatRatioPct(t.feeAccrualErrorPct)})`,
  );
  lines.push(
    `slippage/settlement shortfall: paper ${formatMoney(t.paperSlippageShortfallUsd)} · live ${formatMoney(t.liveSettlementSlippageShortfallUsd)} · drift ${formatMoney(t.slippageShortfallDriftUsd)}`,
  );
  lines.push(
    `priority-fee drag: paper ${formatMoney(t.paperPriorityFeeUsd)} · live ${formatMoney(t.livePriorityFeeUsd)} · drift ${formatMoney(t.priorityFeeDragDriftUsd)}`,
  );
  lines.push(
    `net SOL PnL: paper ${formatSol(t.paperNetPnlSol)} · live ${formatSol(t.liveNetPnlSol)} · drift ${formatSol(t.netPnlSolDrift)}`,
  );
  lines.push(
    `coverage: fill ${t.coverage.fillRatePools} · fees ${t.coverage.feePools} · slippage ${t.coverage.slippagePools} · priority ${t.coverage.priorityFeePools} · SOL PnL ${t.coverage.netSolPools} pool(s)`,
  );
  for (const row of report.pools) {
    lines.push(
      `  ${row.poolAddress}  fill ${formatPctPoints(row.fillRateDriftPctPoints)}  fees ${formatMoney(row.feeAccrualErrorUsd)}  slippage ${formatMoney(row.slippageShortfallDriftUsd)}  priority ${formatMoney(row.priorityFeeDragDriftUsd)}  SOL ${formatSol(row.netPnlSolDrift)}`,
    );
  }
  if (report.truncatedPools > 0) {
    lines.push(`  … ${report.truncatedPools} more matched pool(s) omitted (use --top to widen)`);
  }
  return lines.join("\n");
}
