/**
 * Read-only SQLite reader and text renderer for paper-vs-live realism drift
 * (`prism forensics --paper-drift`). Pure aggregation lives in
 * `paper-drift-aggregate.ts`; both profile databases are opened with SQLite
 * `readonly` and are never created, migrated or mutated.
 */
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { classifyLedgerRow } from "./ledger-classification.js";
import {
  readPaperDriftLedgerKernel,
  type PaperDriftLedgerKernelDeps,
  type PaperDriftLedgerRows,
} from "./blood-paper-drift-ledger-kernel.js";
import type { JsonValue } from "./types.js";
import {
  DAY_MS,
  buildPaperDriftReport,
  finiteOrNull,
  nonNegativeOrNull,
  resolveWindow,
  type PaperDriftDecisionRow,
  type PaperDriftDlmmProRow,
  type PaperDriftPositionRow,
  type PaperDriftReport,
  type PaperDriftSideInput,
  type PaperDriftWindow,
} from "./paper-drift-aggregate.js";

export interface PaperDriftReadOptions {
  /** Direct `.db` file or a Prism data directory containing `prism.db`. */
  readonly paperDbPath: string;
  readonly liveDbPath: string;
  readonly all?: boolean;
  readonly windowDays?: number;
  readonly now?: number;
  readonly top?: number;
  /** Optional Blood kernel override (tests/outage); defaults to the resolved binary. */
  readonly kernelDeps?: PaperDriftLedgerKernelDeps;
}

type DriftRole = "paper" | "live";

// ─── Read-only DB resolution / opening ──────────────────────────────────────

function roleLabel(role: DriftRole): string {
  return role === "paper" ? "Paper" : "Live";
}

function assertReadable(path: string, role: DriftRole): string {
  try {
    accessSync(path, constants.R_OK);
  } catch {
    throw new Error(`${roleLabel(role)} database is unreadable: ${path}`);
  }
  return path;
}

/**
 * Accept either a direct SQLite file or a Prism data directory containing
 * `prism.db`. Missing paths fail closed with an actionable message.
 */
function resolvePaperDriftDbPath(inputPath: string, role: "paper" | "live" = "paper"): string {
  const label = roleLabel(role);
  if (!existsSync(inputPath)) {
    throw new Error(
      `${label} database not found: ${inputPath}. Pass a Prism SQLite file or a data directory containing prism.db.`,
    );
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(inputPath).isDirectory();
  } catch {
    throw new Error(`${label} database is unreadable: ${inputPath}`);
  }
  if (!isDirectory) return assertReadable(inputPath, role);
  const dbPath = join(inputPath, "prism.db");
  if (!existsSync(dbPath)) {
    throw new Error(`No prism.db in ${label.toLowerCase()} data directory: ${inputPath}`);
  }
  return assertReadable(dbPath, role);
}

function openReadonlyDb(path: string, role: DriftRole): Database {
  try {
    return new Database(path, { readonly: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${roleLabel(role)} database is unreadable: ${path} (${detail})`);
  }
}

// ─── Read-only SQLite helpers ───────────────────────────────────────────────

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

function metadataNumber(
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
  return nonNegativeOrNull(metadataNumber(meta, key));
}

function metadataBoolean(
  meta: { readonly [key: string]: JsonValue } | null,
  key: string,
): boolean | null {
  if (meta === null) return null;
  const value = meta[key];
  return Object.prototype.toString.call(value) === "[object Boolean]" ? value === true : null;
}

function metadataString(
  meta: { readonly [key: string]: JsonValue } | null,
  key: string,
): string | null {
  if (meta === null) return null;
  const value = meta[key];
  // SAFETY: the tag check on the next statement establishes a JSON string value.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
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
    .all(...(window.windowMs > 0 ? [window.cutoff] : [])) as EventCostRow[];
  for (const row of rows) applyEventCostRow(map, row);
  return map;
}

// ─── Position rows ──────────────────────────────────────────────────────────

interface PositionDbRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly position_pubkey: string | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly paper_exited_at: number | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly entry_overhead_usd: number | null;
}

function isPaperLedgerRow(row: PositionDbRow): boolean {
  return (
    row.position_pubkey === null ||
    row.position_id.startsWith("paper-") ||
    row.paper_exited_at !== null
  );
}

function filterClosedPositionsForRole(
  rows: ReadonlyArray<PositionDbRow>,
  role: DriftRole,
  hasPubkeyColumn: boolean,
): ReadonlyArray<PositionDbRow> {
  if (role === "paper") {
    return hasPubkeyColumn ? rows.filter(isPaperLedgerRow) : rows;
  }
  return hasPubkeyColumn
    ? rows.filter((row) => !isPaperLedgerRow(row))
    : rows.filter((row) => !row.position_id.startsWith("paper-") && row.paper_exited_at === null);
}

function readClosedPositions(
  db: Database,
  role: DriftRole,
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
  const hasPubkeyColumn = hasColumn(db, "positions", "position_pubkey");
  const cutoffClause = window.windowMs > 0 ? ` AND ${closed.expr} >= ?` : "";
  const sql = `SELECT position_id, pool_address,
        ${columnExpr(db, "positions", "position_pubkey")} AS position_pubkey,
        ${columnExpr(db, "positions", "token_x_symbol")} AS token_x_symbol,
        ${columnExpr(db, "positions", "token_y_symbol")} AS token_y_symbol,
        ${columnExpr(db, "positions", "timestamp")} AS timestamp,
        ${closed.expr} AS closed_at,
        ${columnExpr(db, "positions", "paper_exited_at")} AS paper_exited_at,
        ${columnExpr(db, "positions", "deposited_usd")} AS deposited_usd,
        ${columnExpr(db, "positions", "realized_pnl_usd")} AS realized_pnl_usd,
        ${columnExpr(db, "positions", "realized_pnl_sol")} AS realized_pnl_sol,
        ${columnExpr(db, "positions", "cumulative_fees_claimed_usd")} AS cumulative_fees_claimed_usd,
        ${columnExpr(db, "positions", "entry_overhead_usd")} AS entry_overhead_usd
      FROM positions
      WHERE ${closed.condition}${cutoffClause}
      ORDER BY ${closed.expr} ASC, rowid ASC`;
  // SAFETY: the SELECT list is fixed and matches PositionDbRow field-for-field (or NULL literals).
  const rows = db
    .query(sql)
    .all(...(window.windowMs > 0 ? [window.cutoff] : [])) as PositionDbRow[];
  return filterClosedPositionsForRole(rows, role, hasPubkeyColumn);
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
  const hasTimestamp = hasColumn(db, "audit", "timestamp");
  const timestampFilter = window.windowMs > 0 && hasTimestamp ? " AND timestamp >= ?" : "";
  const order = hasTimestamp ? "timestamp ASC, rowid ASC" : "rowid ASC";
  // SAFETY: the SELECT projects pool_address/executed from the existing audit table.
  const rows = db
    .query(
      `SELECT pool_address, executed FROM audit
        WHERE action = 'ENTER'${timestampFilter}
        ORDER BY ${order}`,
    )
    .all(...(window.windowMs > 0 && hasTimestamp ? [window.cutoff] : [])) as Array<{
    pool_address: string;
    executed: number | null;
  }>;
  return rows.map((row) => ({
    poolAddress: row.pool_address,
    executed: Boolean(row.executed),
  }));
}

// ─── Settlement job execution costs ─────────────────────────────────────────

interface SettlementJobCostSummary {
  readonly total: number;
  readonly confirmed: number;
  readonly unpriced: number;
  readonly sumUsd: number;
}

interface SettlementJobCostRow {
  readonly position_id: string | null;
  readonly status: string;
  readonly execution_cost_usd: number | null;
}

function settlementJobCostsFromRows(
  rows: ReadonlyArray<SettlementJobCostRow>,
): Map<string, SettlementJobCostSummary> {
  const map = new Map<string, SettlementJobCostSummary>();
  for (const row of rows) {
    // NULL/empty: synthetic attribution key or a pruned position link — the
    // job has no live position row, so its cost is not attributed here.
    if (row.position_id === null || row.position_id.length === 0) continue;
    const current = map.get(row.position_id) ?? {
      total: 0,
      confirmed: 0,
      unpriced: 0,
      sumUsd: 0,
    };
    const cost = nonNegativeOrNull(row.execution_cost_usd);
    map.set(row.position_id, {
      total: current.total + 1,
      confirmed: current.confirmed + (row.status === "confirmed" ? 1 : 0),
      unpriced: current.unpriced + (cost === null ? 1 : 0),
      sumUsd: current.sumUsd + (cost ?? 0),
    });
  }
  return map;
}

function readSettlementJobCosts(db: Database): Map<string, SettlementJobCostSummary> {
  if (
    !tableExists(db, "settlement_jobs") ||
    !hasColumn(db, "settlement_jobs", "position_id") ||
    !hasColumn(db, "settlement_jobs", "status")
  ) {
    return new Map<string, SettlementJobCostSummary>();
  }
  const costExpr = columnExpr(db, "settlement_jobs", "execution_cost_usd");
  // SAFETY: the SELECT projects position_id/status from the existing settlement_jobs table.
  const rows = db
    .query(
      `SELECT COALESCE(position_id, '') AS position_id, status, ${costExpr} AS execution_cost_usd FROM settlement_jobs`,
    )
    .all() as SettlementJobCostRow[];
  return settlementJobCostsFromRows(rows);
}

function measuredSettlementCost(summary: SettlementJobCostSummary | undefined): number | null {
  // No settlement job means this cost component was not recorded (a direct
  // SOL/stable leg) — unknown, not a fabricated zero.
  if (summary === undefined) return null;
  if (summary.confirmed !== summary.total || summary.unpriced > 0) return null;
  return summary.sumUsd;
}

/** Live entry overhead is measured only when positive (0 = legacy unmeasured). */
function measuredEntryOverhead(value: number | null): number | null {
  const overhead = nonNegativeOrNull(value);
  return overhead !== null && overhead > 0 ? overhead : null;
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

function combineNonNegative(left: number | null, right: number | null): number | null {
  const a = nonNegativeOrNull(left);
  const b = nonNegativeOrNull(right);
  return a !== null && b !== null ? a + b : null;
}

// ─── Role-specific position normalization ───────────────────────────────────

interface CostFields {
  readonly overheadUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly settlementExecutionCostUsd: number | null;
  readonly modeledCostsUsd: number | null;
  readonly priorityFeeUsd: number | null;
  readonly slippageShortfallUsd: number | null;
}

function paperCostFields(costs: EventCosts | undefined): CostFields {
  const exitMeta = costs?.exitMeta ?? null;
  const enterMeta = costs?.enterMeta ?? null;
  const modeledCostsUsd = metadataNonNegative(exitMeta, "modeledCostsUsd");
  return {
    overheadUsd: modeledCostsUsd,
    entryOverheadUsd:
      metadataNonNegative(enterMeta, "entryOverheadUsd") ??
      metadataNonNegative(exitMeta, "entryOverheadUsd"),
    settlementExecutionCostUsd: null,
    modeledCostsUsd,
    priorityFeeUsd:
      metadataNonNegative(enterMeta, "entryPriorityFeeUsd") ??
      metadataNonNegative(exitMeta, "entryPriorityFeeUsd"),
    slippageShortfallUsd: combineNonNegative(
      metadataNonNegative(exitMeta, "exitShortfallUsd"),
      metadataNonNegative(exitMeta, "exitSlippageUsd"),
    ),
  };
}

function liveCostFields(
  row: PositionDbRow,
  costs: EventCosts | undefined,
  jobs: Map<string, SettlementJobCostSummary>,
): CostFields {
  const entryOverheadUsd = measuredEntryOverhead(row.entry_overhead_usd);
  const jobSummary = jobs.get(row.position_id);
  const settlementExecutionCostUsd = measuredSettlementCost(jobSummary);
  // A missing settlement job contributes nothing but does not invalidate the
  // measured entry overhead; a present-but-unmeasured job fails closed.
  const settlementKnown = jobSummary === undefined || settlementExecutionCostUsd !== null;
  return {
    overheadUsd:
      entryOverheadUsd === null || !settlementKnown
        ? null
        : entryOverheadUsd + (settlementExecutionCostUsd ?? 0),
    entryOverheadUsd,
    settlementExecutionCostUsd,
    modeledCostsUsd: metadataNonNegative(costs?.exitMeta ?? null, "modeledCostsUsd"),
    priorityFeeUsd: sumPrepReceiptFees(costs?.enterMeta ?? null),
    slippageShortfallUsd: null,
  };
}

function toPositionRow(
  row: PositionDbRow,
  role: DriftRole,
  costs: EventCosts | undefined,
  jobs: Map<string, SettlementJobCostSummary>,
): PaperDriftPositionRow {
  const exitMeta = costs?.exitMeta ?? null;
  const enterMeta = costs?.enterMeta ?? null;
  const classification = classifyLedgerRow({
    depositedUsd: row.deposited_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    provenanceKind: metadataString(exitMeta, "kind") ?? metadataString(enterMeta, "kind"),
    emptyReap: metadataBoolean(exitMeta, "emptyReap"),
    entryFillVerified: metadataBoolean(enterMeta, "fillVerified"),
    repaired: metadataBoolean(exitMeta, "chainLedgerRepaired"),
  });
  const costFields = role === "paper" ? paperCostFields(costs) : liveCostFields(row, costs, jobs);
  return {
    positionId: row.position_id,
    poolAddress: row.pool_address,
    tokenXSymbol: row.token_x_symbol,
    tokenYSymbol: row.token_y_symbol,
    openedAtMs: finiteOrNull(row.timestamp),
    closedAtMs: finiteOrNull(row.closed_at),
    depositedUsd: finiteOrNull(row.deposited_usd),
    realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
    realizedPnlSol: finiteOrNull(row.realized_pnl_sol),
    cumulativeFeesClaimedUsd: finiteOrNull(row.cumulative_fees_claimed_usd),
    ...costFields,
    quarantineReason: classification.quarantineReason,
  };
}

// ─── DLMM Pro paper book ────────────────────────────────────────────────────

function readDlmmProRows(
  db: Database,
  window: PaperDriftWindow,
): ReadonlyArray<PaperDriftDlmmProRow> | null {
  const table = "dlmm_pro_paper_positions";
  if (!tableExists(db, table)) return null;
  if (!hasColumn(db, table, "closed_at") || !hasColumn(db, table, "position_id")) return [];
  const cutoffClause = window.windowMs > 0 ? " AND closed_at >= ?" : "";
  // SAFETY: the SELECT projects the named DLMM Pro paper columns (or NULL literals when absent).
  const rows = db
    .query(
      `SELECT position_id AS position_id,
              ${columnExpr(db, table, "pair_name")} AS pair_name,
              closed_at AS closed_at,
              ${columnExpr(db, table, "realized_pnl_usd")} AS realized_pnl_usd,
              ${columnExpr(db, table, "entry_tvl_usd")} AS entry_tvl_usd
         FROM ${table}
        WHERE closed_at IS NOT NULL${cutoffClause}
        ORDER BY closed_at ASC, rowid ASC`,
    )
    .all(...(window.windowMs > 0 ? [window.cutoff] : [])) as Array<{
    position_id: string;
    pair_name: string | null;
    closed_at: number;
    realized_pnl_usd: number | null;
    entry_tvl_usd: number | null;
  }>;
  return rows.map((row) => ({
    positionId: row.position_id,
    pairName: row.pair_name,
    closedAtMs: Number(row.closed_at),
    realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
    entryTvlUsd: finiteOrNull(row.entry_tvl_usd),
  }));
}

// ─── Reader ─────────────────────────────────────────────────────────────────

interface SideRead {
  readonly side: PaperDriftSideInput;
  readonly dlmmProRows: ReadonlyArray<PaperDriftDlmmProRow> | null;
}

function closedAtInWindow(closedAt: number | null, window: PaperDriftWindow): boolean {
  if (window.windowMs <= 0) return true;
  return closedAt !== null && closedAt >= window.cutoff;
}

function readPaperDriftSideFromKernel(
  kernel: PaperDriftLedgerRows,
  role: DriftRole,
  window: PaperDriftWindow,
): SideRead {
  const windowPositions = kernel.positions.filter((row) => closedAtInWindow(row.closed_at, window));
  const windowPositionIds = new Set(windowPositions.map((row) => row.position_id));
  const eventCosts = new Map<string, EventCosts>();
  for (const row of kernel.eventCosts) {
    if (windowPositionIds.has(row.position_id)) applyEventCostRow(eventCosts, row);
  }
  const jobs =
    role === "live"
      ? settlementJobCostsFromRows(kernel.settlementJobs)
      : new Map<string, SettlementJobCostSummary>();
  const positions = filterClosedPositionsForRole(windowPositions, role, true).map((row) =>
    toPositionRow(row, role, eventCosts.get(row.position_id), jobs),
  );
  return {
    side: {
      enterDecisions: kernel.enterDecisions
        .filter(
          (row) =>
            window.windowMs <= 0 || (row.timestamp !== null && row.timestamp >= window.cutoff),
        )
        .map((row) => ({ poolAddress: row.pool_address, executed: Boolean(row.executed) })),
      positions,
    },
    dlmmProRows:
      role === "paper"
        ? kernel.dlmmProPositions
            .filter((row) => closedAtInWindow(row.closed_at, window))
            .map((row) => ({
              positionId: row.position_id,
              pairName: row.pair_name,
              closedAtMs: row.closed_at,
              realizedPnlUsd: row.realized_pnl_usd,
              entryTvlUsd: row.entry_tvl_usd,
            }))
        : null,
  };
}

function readPaperDriftSideTs(dbPath: string, role: DriftRole, window: PaperDriftWindow): SideRead {
  const db = openReadonlyDb(dbPath, role);
  try {
    const eventCosts = eventCostsByPosition(db, window);
    const jobs =
      role === "live" ? readSettlementJobCosts(db) : new Map<string, SettlementJobCostSummary>();
    const positions = readClosedPositions(db, role, window).map((row) =>
      toPositionRow(row, role, eventCosts.get(row.position_id), jobs),
    );
    return {
      side: {
        enterDecisions: readEnterDecisions(db, window),
        positions,
      },
      dlmmProRows: role === "paper" ? readDlmmProRows(db, window) : null,
    };
  } finally {
    db.close();
  }
}

function readPaperDriftSide(
  dbPath: string,
  role: DriftRole,
  window: PaperDriftWindow,
  deps: PaperDriftLedgerKernelDeps,
): SideRead {
  const kernel = readPaperDriftLedgerKernel(dbPath, deps);
  if (kernel !== null) return readPaperDriftSideFromKernel(kernel, role, window);
  return readPaperDriftSideTs(dbPath, role, window);
}

/** Read both profile DBs (read-only) and build the realism drift report. */
export function readPaperDriftReport(options: PaperDriftReadOptions): PaperDriftReport {
  const paperDbPath = resolvePaperDriftDbPath(options.paperDbPath, "paper");
  const liveDbPath = resolvePaperDriftDbPath(options.liveDbPath, "live");
  const window = resolveWindow(options);
  const kernelDeps = options.kernelDeps ?? {};
  const paper = readPaperDriftSide(paperDbPath, "paper", window, kernelDeps);
  const live = readPaperDriftSide(liveDbPath, "live", window, kernelDeps);
  return buildPaperDriftReport({
    paper: paper.side,
    live: live.side,
    dlmmProRows: paper.dlmmProRows,
    window,
    ...(options.top !== undefined ? { top: options.top } : undefined),
  });
}

// ─── Text renderer ──────────────────────────────────────────────────────────

function formatMoney(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function formatPctPoints(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}pp`;
}

function formatPercentValue(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatSol(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function formatRatio(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(2)}x`;
}

function formatHours(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(1)}h`;
}

function formatBps(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(0)} bps`;
}

function cell(value: string, width: number, align: "left" | "right" = "left"): string {
  const clipped = value.length > width ? `${value.slice(0, Math.max(0, width - 1))}~` : value;
  return align === "right" ? clipped.padStart(width) : clipped.padEnd(width);
}

function metricLine(label: string, paper: string, live: string, delta: string = ""): string {
  return (
    cell(label, 24) +
    cell(paper, 16, "right") +
    cell(live, 16, "right") +
    (delta.length > 0 ? cell(delta, 14, "right") : "")
  );
}

function formatComparison(title: string, report: PaperDriftReport["matched"]): string[] {
  const lines: string[] = [title];
  lines.push(metricLine("METRIC", "PAPER", "LIVE", "DRIFT"));
  lines.push(metricLine("closes", String(report.paper.closes), String(report.live.closes)));
  lines.push(
    metricLine(
      "priced closes",
      String(report.paper.pricedCloses),
      String(report.live.pricedCloses),
    ),
  );
  lines.push(
    metricLine(
      "unpriced closes",
      String(report.paper.unpricedCount),
      String(report.live.unpricedCount),
    ),
  );
  lines.push(
    metricLine(
      "win rate",
      formatPercent(report.paper.winRate),
      formatPercent(report.live.winRate),
      formatPctPoints(report.drift.winRateDeltaPp),
    ),
  );
  lines.push(
    metricLine(
      "realized USD",
      formatMoney(report.paper.realizedPnlUsd),
      formatMoney(report.live.realizedPnlUsd),
    ),
  );
  lines.push(
    metricLine(
      "realized SOL",
      formatSol(report.paper.realizedPnlSol),
      formatSol(report.live.realizedPnlSol),
      formatSol(report.drift.netPnlSolDelta),
    ),
  );
  lines.push(
    metricLine(
      "avg PnL/trade",
      formatMoney(report.paper.avgPnlUsd),
      formatMoney(report.live.avgPnlUsd),
    ),
  );
  lines.push(
    metricLine(
      "avg return %",
      formatPercentValue(report.paper.avgPnlPct),
      formatPercentValue(report.live.avgPnlPct),
      formatPctPoints(report.drift.avgPnlPctDeltaPp),
    ),
  );
  lines.push(
    metricLine(
      "return on capital %",
      formatPercentValue(report.paper.returnOnCapitalPct),
      formatPercentValue(report.live.returnOnCapitalPct),
    ),
  );
  lines.push(
    metricLine(
      "avg hold",
      formatHours(report.paper.avgHoldHours),
      formatHours(report.live.avgHoldHours),
    ),
  );
  lines.push(
    metricLine(
      "fees USD",
      formatMoney(report.paper.feesUsd),
      formatMoney(report.live.feesUsd),
      formatMoney(report.drift.feeAccrualErrorUsd),
    ),
  );
  lines.push(
    metricLine(
      "fee yield %",
      formatPercentValue(report.paper.feeYieldPct),
      formatPercentValue(report.live.feeYieldPct),
      formatRatio(report.drift.feeYieldBiasRatio),
    ),
  );
  lines.push(
    metricLine(
      "overhead $/trade",
      formatMoney(report.paper.overheadPerTradeUsd),
      formatMoney(report.live.overheadPerTradeUsd),
      formatMoney(report.drift.overheadDragUsdPerTrade),
    ),
  );
  lines.push(
    metricLine(
      "overhead ratio %",
      formatPercentValue(report.paper.overheadPercentOfCapital),
      formatPercentValue(report.live.overheadPercentOfCapital),
      formatBps(report.drift.overheadGapBps),
    ),
  );
  lines.push(
    metricLine(
      "null overhead",
      String(report.paper.nullOverheadCount),
      String(report.live.nullOverheadCount),
    ),
  );
  lines.push(
    metricLine(
      "slippage shortfall",
      formatMoney(report.paper.slippageShortfallUsd),
      formatMoney(report.live.settlementExecutionCostUsd),
      formatMoney(report.drift.slippageShortfallDriftUsd),
    ),
  );
  lines.push(
    metricLine(
      "priority fee",
      formatMoney(report.paper.priorityFeeUsd),
      formatMoney(report.live.priorityFeeUsd),
      formatMoney(report.drift.priorityFeeDragUsd),
    ),
  );
  lines.push(
    metricLine(
      "fill rate",
      formatPercent(report.paper.fillRate),
      formatPercent(report.live.fillRate),
      formatPctPoints(report.drift.fillRateDeltaPp),
    ),
  );
  return lines;
}

function formatPoolTable(report: PaperDriftReport, top: number): string[] {
  const lines: string[] = ["MATCHED POOLS (paper vs live)"];
  lines.push(
    cell("POOL", 44) +
      cell("PAIR", 16) +
      cell("PAPER", 7, "right") +
      cell("LIVE", 7, "right") +
      cell("P-WR", 7, "right") +
      cell("L-WR", 7, "right") +
      cell("P-RET", 9, "right") +
      cell("L-RET", 9, "right") +
      cell("D-RET", 9, "right") +
      cell("P-FEE", 8, "right") +
      cell("L-FEE", 8, "right"),
  );
  for (const row of report.pools.slice(0, top)) {
    lines.push(
      cell(row.poolAddress, 44) +
        cell(row.pair ?? "?", 16) +
        cell(String(row.paperTrades), 7, "right") +
        cell(String(row.liveTrades), 7, "right") +
        cell(formatPercent(row.paperWinRate), 7, "right") +
        cell(formatPercent(row.liveWinRate), 7, "right") +
        cell(formatPercentValue(row.paperAvgPnlPct), 9, "right") +
        cell(formatPercentValue(row.liveAvgPnlPct), 9, "right") +
        cell(formatPctPoints(row.avgPnlPctDeltaPp), 9, "right") +
        cell(formatPercentValue(row.paperFeeYieldPct), 8, "right") +
        cell(formatPercentValue(row.liveFeeYieldPct), 8, "right"),
    );
  }
  if (report.truncatedPools > 0) {
    lines.push(`  … ${report.truncatedPools} more matched pool(s) omitted (use --top to widen)`);
  }
  return lines;
}

function formatDlmmPro(report: PaperDriftReport): string[] {
  const summary = report.dlmmPro;
  if (summary === null) {
    return ["DLMM PRO PAPER BOOK", "  no dlmm_pro_paper_positions table in the paper DB — skipped"];
  }
  const lines = ["DLMM PRO PAPER BOOK"];
  lines.push(
    `  closes ${summary.sampleSize} · priced ${summary.pricedCloses} · unpriced ${summary.unpricedCount} · wins ${summary.wins} · win ${formatPercent(summary.winRate)} · realized ${formatMoney(summary.realizedPnlUsd)}`,
  );
  lines.push(
    `  avg entry TVL ${formatMoney(summary.avgEntryTvlUsd)} over ${summary.entryTvlSampleSize} close(s)`,
  );
  lines.push(
    `  low-TVL realism warning: ${summary.lowTvlCloses}/${summary.entryTvlSampleSize} close(s) below $${summary.lowTvlThresholdUsd.toLocaleString("en-US")} entry TVL (${summary.lowTvlSharePct === null ? "n/a" : `${summary.lowTvlSharePct.toFixed(1)}%`})`,
  );
  return lines;
}

/** Concise human-readable text report (no Blood renderer required). */
export function renderPaperDriftReport(
  report: PaperDriftReport,
  sources?: { readonly paper: string; readonly live: string },
): string {
  const windowLabel =
    report.windowMs > 0 ? `trailing ${Math.round(report.windowMs / DAY_MS)}d` : "all history";
  const lines: string[] = [`Paper-vs-live realism drift (${windowLabel})`];
  if (sources !== undefined) lines.push(`paper: ${sources.paper} · live: ${sources.live}`);
  lines.push(
    `matched pools: ${report.matchedPoolCount} (paper-only: ${report.paperOnlyPoolCount}, live-only: ${report.liveOnlyPoolCount})`,
  );
  lines.push(`verdict: ${report.verdict.status} — ${report.verdict.reason}`);
  lines.push(
    `recommended slippage/overhead buffer: ${formatBps(report.verdict.recommendedBufferBps)} (advisory only; never mutates config)`,
  );
  lines.push(
    `thresholds: >=${report.verdict.thresholds.minMatchedPools} matched pools, >=${report.verdict.thresholds.minClosesPerSide} closes/side, calibrated within ±${report.verdict.thresholds.calibratedReturnTolerancePp}pp`,
  );
  lines.push("");
  lines.push(...formatComparison("OVERALL (all economic closed positions)", report.overall));
  lines.push("");
  lines.push(
    ...formatComparison("MATCHED POOLS (paper and live closes on the same pool)", report.matched),
  );
  lines.push("");
  lines.push(...formatPoolTable(report, report.pools.length));
  lines.push("");
  lines.push(...formatDlmmPro(report));
  lines.push("");
  lines.push(
    "Unpriced realized closes are excluded from PnL/win averages and counted explicitly — never booked as 0.",
  );
  lines.push(
    "Overhead: live measured entry_overhead_usd + confirmed settlement execution_cost_usd; paper EXIT modeledCostsUsd. NULL overhead is excluded and counted.",
  );
  return lines.join("\n");
}
