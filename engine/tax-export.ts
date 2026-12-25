/**
 * Audit-grade tax & accounting ledger export (#549).
 *
 * Reads the local SQLite ledger READ-ONLY (positions, position_events,
 * fee_claims, settlement_jobs) and produces deterministic CSV/JSON with a
 * SHA-256 integrity manifest. Capital disposals (cost-basis lots by
 * fifo/lifo/hifo, short/long-term), ordinary income (fees + rewards) and
 * deductible execution overhead (gas/rent) stay separate. Unpriced / legacy /
 * tx-history-backfill rows carry isComplete:false with explicit notes — a
 * missing cost basis is NULL, never fabricated as 0. The module never writes:
 * the CLI opens the database read-only and writes files atomically mode 0600.
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { JsonValue } from "./types.js";
const DAY_MS = 86_400_000;
const LONG_TERM_MS = 365 * DAY_MS;

// ─── Public types ────────────────────────────────────────────────────────────
export type TaxMode = "live" | "paper" | "all";
export type CostBasisMethod = "fifo" | "lifo" | "hifo";
export type TaxExportFormat = "csv" | "json";
export type TaxCsvPreset = "generic" | "koinly" | "cointracker";
export interface TaxExportOptions {
  readonly mode?: TaxMode | null;
  readonly method?: CostBasisMethod | null;
  readonly format?: TaxExportFormat | null;
  readonly preset?: TaxCsvPreset | null;
  readonly year?: number | null;
  readonly from?: string | null;
  readonly to?: string | null;
}
interface TaxExportFilter {
  readonly mode: TaxMode;
  readonly method: CostBasisMethod;
  readonly format: TaxExportFormat;
  readonly preset: TaxCsvPreset;
  readonly year: number | null;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}
interface TaxDisposalRow {
  readonly id: string;
  readonly timestamp: number;
  readonly pool: string;
  readonly positionId: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly entryAt: number;
  readonly closeAt: number;
  readonly holdingDays: number;
  readonly holdingPeriod: "short-term" | "long-term";
  readonly proceedsUsd: number | null;
  readonly costBasisUsd: number | null;
  readonly realizedGainLossUsd: number | null;
  readonly realizedGainLossSol: number | null;
  readonly costBasisLotId: string | null;
  readonly entryTxSignature: string | null;
  readonly exitTxSignature: string | null;
  readonly isComplete: boolean;
  readonly notes: string;
}
interface TaxIncomeRow {
  readonly id: string;
  readonly timestamp: number;
  readonly pool: string;
  readonly positionId: string | null;
  readonly kind: "fee" | "reward";
  readonly feeUsd: number | null;
  readonly rewardUsd: number | null;
  readonly totalUsd: number | null;
  readonly txSignature: string | null;
  readonly isComplete: boolean;
  readonly notes: string;
}
interface TaxOverheadRow {
  readonly id: string;
  readonly timestamp: number;
  readonly kind:
    | "entry_overhead"
    | "exit_cost"
    | "rebalance_cost"
    | "conversion_cost"
    | "settlement_cost";
  readonly pool: string;
  readonly positionId: string | null;
  readonly gasUsd: number | null;
  readonly gasSol: number | null;
  readonly rentBurnedUsd: number | null;
  readonly rentReclaimedUsd: number | null;
  readonly totalUsd: number | null;
  readonly txSignature: string | null;
  readonly isComplete: boolean;
  readonly notes: string;
}
interface TaxHoldingBreakdown {
  readonly count: number;
  readonly proceedsUsd: number;
  readonly costBasisUsd: number;
  readonly gainLossUsd: number;
  readonly gainLossSol: number | null;
}
interface TaxRowCounts {
  readonly disposals: number;
  readonly income: number;
  readonly overhead: number;
  readonly total: number;
}
interface TaxTotals {
  readonly realizedGainLossUsd: number;
  readonly realizedGainLossSol: number | null;
  readonly proceedsUsd: number;
  readonly costBasisUsd: number;
  readonly feeIncomeUsd: number;
  readonly rewardIncomeUsd: number;
  readonly totalIncomeUsd: number;
  readonly overheadUsd: number;
  readonly gasUsd: number;
  readonly gasSol: number | null;
  readonly rentBurnedUsd: number;
  readonly rentReclaimedUsd: number;
}
interface TaxCompleteness {
  readonly complete: boolean;
  readonly incompleteRows: number;
  readonly incompleteDisposals: number;
  readonly incompleteIncome: number;
  readonly incompleteOverhead: number;
  readonly warnings: readonly string[];
}
interface TaxExportSummary {
  readonly totals: TaxTotals;
  readonly shortTerm: TaxHoldingBreakdown;
  readonly longTerm: TaxHoldingBreakdown;
  readonly rowCounts: TaxRowCounts;
  readonly completeness: TaxCompleteness;
}
export interface TaxExportReport {
  readonly schemaVersion: 1;
  readonly filter: TaxExportFilter;
  readonly summary: TaxExportSummary;
  readonly disposals: readonly TaxDisposalRow[];
  readonly income: readonly TaxIncomeRow[];
  readonly overhead: readonly TaxOverheadRow[];
  readonly warnings: readonly string[];
}
interface TaxExportManifest {
  readonly schemaVersion: 1;
  readonly sha256: string;
  readonly format: TaxExportFormat;
  readonly preset: TaxCsvPreset;
  readonly filter: TaxExportFilter;
  readonly rowCounts: TaxRowCounts;
  readonly totals: TaxTotals;
  readonly shortTerm: TaxHoldingBreakdown;
  readonly longTerm: TaxHoldingBreakdown;
  readonly completeness: TaxCompleteness;
  readonly warnings: readonly string[];
  readonly totalRealizedGainLossUsd: number;
  readonly totalRealizedGainLossSol: number | null;
  readonly totalFeeIncomeUsd: number;
}
export interface TaxExportArtifact {
  readonly payload: string;
  readonly manifest: TaxExportManifest;
}

// ─── Normalized DB rows ──────────────────────────────────────────────────────
interface PositionRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly depositedUsd: number | null;
  readonly timestamp: number | null;
  readonly closedAt: number | null;
  readonly paperExitedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  readonly cumulativeRewardsClaimedUsd: number | null;
}
interface EventRow {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubkey: string | null;
  readonly positionId: string | null;
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly valueSol: number | null;
  readonly feesSol: number | null;
  readonly solPriceUsd: number | null;
  readonly metadata: string | null;
  readonly createdAt: number;
}
interface FeeClaimRow {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubkey: string | null;
  readonly netFeesUsd: number | null;
  readonly solPriceUsd: number | null;
  readonly txSignature: string | null;
  readonly feeTransferTxSignature: string | null;
  readonly createdAt: number;
}
interface SettlementJobRow {
  readonly id: string;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly status: string;
  readonly txSignature: string | null;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
  readonly finalizedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number | null;
}
interface LedgerRows {
  readonly positions: readonly PositionRow[];
  readonly events: readonly EventRow[];
  readonly feeClaims: readonly FeeClaimRow[];
  readonly settlementJobs: readonly SettlementJobRow[];
}

// ─── Small pure helpers ──────────────────────────────────────────────────────
function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}
function finitePositive(value: number | null | undefined): number | null {
  const num = finiteOrNull(value);
  return num !== null && num > 0 ? num : null;
}
function textOrNull(value: string | null | undefined): string | null {
  return value != null && value.length > 0 ? value : null;
}
function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(8));
  return Object.is(rounded, -0) ? 0 : rounded;
}
function roundOrNull(value: number | null): number | null {
  return value === null ? null : roundMoney(value);
}
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
function compareRowsByTimeAndId(
  a: { readonly timestamp: number; readonly id: string },
  b: { readonly timestamp: number; readonly id: string },
): number {
  return a.timestamp - b.timestamp || compareStrings(a.id, b.id);
}
const PnlDecompositionMetaSchema = z.object({
  gasAndRentUsd: z.number().finite().nullable().optional(),
});
const TaxMetadataSchema = z.object({
  kind: z.string().nullable().optional(),
  txSignature: z.string().nullable().optional(),
  txSignatures: z.array(z.string()).nullable().optional(),
  sourceClaimTxSignature: z.string().nullable().optional(),
  entryOverheadUsd: z.number().finite().nullable().optional(),
  entryTxGasUsd: z.number().finite().nullable().optional(),
  entryPriorityFeeUsd: z.number().finite().nullable().optional(),
  entrySwapCostUsd: z.number().finite().nullable().optional(),
  rentLockUsd: z.number().finite().nullable().optional(),
  rentLockRefundUsd: z.number().finite().nullable().optional(),
  modeledCostsUsd: z.number().finite().nullable().optional(),
  grossWithdrawnUsd: z.number().finite().nullable().optional(),
  exitSolPriceUsd: z.number().finite().nullable().optional(),
  closeCostSource: z.string().nullable().optional(),
  actualSwapCostUsd: z.number().finite().nullable().optional(),
  modeledSwapCostUsd: z.number().finite().nullable().optional(),
  pricing: z.string().nullable().optional(),
  emptyReap: z.boolean().nullable().optional(),
  conversionShortfallUsd: z.number().finite().nullable().optional(),
  pnlDecomposition: PnlDecompositionMetaSchema.nullable().optional(),
});
type ParsedMetadata = z.infer<typeof TaxMetadataSchema>;
function parseMetadata(raw: string | null): ParsedMetadata | null {
  if (raw === null || raw.length === 0) return null;
  try {
    // SAFETY: JSON.parse returns JSON-shaped data; Zod validates the metadata contract below.
    const parsed = JSON.parse(raw) as JsonValue;
    const result = TaxMetadataSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
function metaKind(meta: ParsedMetadata | null): string | null {
  return textOrNull(meta?.kind);
}
function metaTxSignatures(meta: ParsedMetadata | null): string[] {
  const raw = meta?.txSignatures ?? [];
  const out: string[] = [];
  for (const item of raw) {
    if (item.length > 0) out.push(item);
  }
  return out;
}
function txSignatureFromMeta(meta: ParsedMetadata | null): string | null {
  return (
    textOrNull(meta?.txSignature) ??
    metaTxSignatures(meta)[0] ??
    textOrNull(meta?.sourceClaimTxSignature) ??
    null
  );
}
function isPaperPositionId(positionId: string | null): boolean {
  return positionId !== null && positionId.startsWith("paper-");
}
function isPaperPosition(position: PositionRow): boolean {
  return isPaperPositionId(position.positionId) || position.paperExitedAt !== null;
}
function modeIncludes(mode: TaxMode, paper: boolean): boolean {
  return mode === "all" || (mode === "paper" ? paper : !paper);
}
function isWithinWindow(timestamp: number, fromMs: number | null, toMs: number | null): boolean {
  if (fromMs !== null && timestamp < fromMs) return false;
  if (toMs !== null && timestamp > toMs) return false;
  return true;
}

// ─── Options & UTC window ────────────────────────────────────────────────────
interface NormalizedOptions {
  readonly mode: TaxMode;
  readonly method: CostBasisMethod;
  readonly format: TaxExportFormat;
  readonly preset: TaxCsvPreset;
  readonly year: number | null;
  readonly from: string | null;
  readonly to: string | null;
}
interface UtcWindow {
  readonly year: number | null;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}
function choice<T extends string>(
  value: string | null | undefined,
  fallback: T,
  allowed: readonly T[],
  label: string,
): T {
  if (value === undefined || value === null) return fallback;
  for (const candidate of allowed) {
    if (candidate === value) return candidate;
  }
  throw new Error(`invalid ${label} "${value}" (expected one of: ${allowed.join(", ")})`);
}
function normalizeOptions(options: TaxExportOptions): NormalizedOptions {
  return {
    mode: choice(options.mode, "live", ["live", "paper", "all"] as const, "mode"),
    method: choice(options.method, "fifo", ["fifo", "lifo", "hifo"] as const, "method"),
    format: choice(options.format, "csv", ["csv", "json"] as const, "format"),
    preset: choice(
      options.preset,
      "generic",
      ["generic", "koinly", "cointracker"] as const,
      "preset",
    ),
    year: options.year ?? null,
    from: options.from ?? null,
    to: options.to ?? null,
  };
}
function parseIsoInstant(raw: string, label: string, bound: "start" | "end"): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${label} must be a non-empty ISO date or timestamp`);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new Error(`${label} is not a valid calendar date: ${raw}`);
    }
    return bound === "start" ? ms : ms + DAY_MS - 1;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`${label} is not a valid ISO timestamp: ${raw}`);
  return ms;
}
// oxlint-disable-next-line complexity -- UTC year + from/to intersection with calendar validation; one linear bounds check.
function resolveUtcWindow(options: NormalizedOptions): UtcWindow {
  let yearStart: number | null = null;
  let yearEnd: number | null = null;
  if (options.year !== null) {
    if (!Number.isInteger(options.year) || options.year < 1970 || options.year > 9999) {
      throw new Error(`invalid year "${String(options.year)}" (expected a 4-digit UTC year)`);
    }
    yearStart = Date.UTC(options.year, 0, 1);
    yearEnd = Date.UTC(options.year + 1, 0, 1) - 1;
  }
  let fromMs = options.from !== null ? parseIsoInstant(options.from, "--from", "start") : null;
  let toMs = options.to !== null ? parseIsoInstant(options.to, "--to", "end") : null;
  if (yearStart !== null) fromMs = fromMs === null ? yearStart : Math.max(fromMs, yearStart);
  if (yearEnd !== null) toMs = toMs === null ? yearEnd : Math.min(toMs, yearEnd);
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error("export date window is empty (from is after to)");
  }
  return { year: options.year, fromMs, toMs };
}

// ─── Read-only SQLite reader ─────────────────────────────────────────────────
const TableInfoRowSchema = z.object({ name: z.string() });
const NullableNumberSchema = z.number().finite().nullable();
const NullableStringSchema = z.string().nullable();
const PositionsDbRowSchema = z.object({
  position_id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  token_x_symbol: NullableStringSchema,
  token_y_symbol: NullableStringSchema,
  deposited_usd: NullableNumberSchema,
  timestamp: NullableNumberSchema,
  closed_at: NullableNumberSchema,
  paper_exited_at: NullableNumberSchema,
  realized_pnl_usd: NullableNumberSchema,
  realized_pnl_sol: NullableNumberSchema,
  entry_sol_price_usd: NullableNumberSchema,
  entry_overhead_usd: NullableNumberSchema,
  cumulative_fees_claimed_usd: NullableNumberSchema,
  cumulative_rewards_claimed_usd: NullableNumberSchema,
});
const EventsDbRowSchema = z.object({
  id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  position_id: NullableStringSchema,
  event: NullableStringSchema,
  value_usd: NullableNumberSchema,
  fees_usd: NullableNumberSchema,
  value_sol: NullableNumberSchema,
  fees_sol: NullableNumberSchema,
  sol_price_usd: NullableNumberSchema,
  metadata: NullableStringSchema,
  created_at: NullableNumberSchema,
});
const FeeClaimsDbRowSchema = z.object({
  id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  net_fees_usd: NullableNumberSchema,
  sol_price_usd: NullableNumberSchema,
  tx_signature: NullableStringSchema,
  fee_transfer_tx_signature: NullableStringSchema,
  created_at: NullableNumberSchema,
});
const SettlementJobsDbRowSchema = z.object({
  id: NullableStringSchema,
  position_id: NullableStringSchema,
  pool_address: NullableStringSchema,
  status: NullableStringSchema,
  tx_signature: NullableStringSchema,
  output_usd: NullableNumberSchema,
  execution_cost_usd: NullableNumberSchema,
  finalized_at: NullableNumberSchema,
  created_at: NullableNumberSchema,
  updated_at: NullableNumberSchema,
});
function tableColumns(db: Database, table: string): Set<string> {
  const rows = TableInfoRowSchema.array().parse(db.query(`PRAGMA table_info(${table})`).all());
  const columns = new Set<string>();
  for (const row of rows) {
    if (row.name.length > 0) columns.add(row.name);
  }
  return columns;
}
function selectColumn(columns: ReadonlySet<string>, alias: string, name: string): string {
  return columns.has(name) ? `${alias}.${name} AS ${name}` : `NULL AS ${name}`;
}
function readPositions(db: Database): PositionRow[] {
  const columns = tableColumns(db, "positions");
  if (columns.size === 0) throw new Error("ledger database has no positions table");
  const idExpr = columns.has("position_id")
    ? "p.position_id AS position_id"
    : "p.pool_address AS position_id";
  const poolExpr = columns.has("pool_address")
    ? "p.pool_address AS pool_address"
    : "'' AS pool_address";
  const fields = [
    idExpr,
    poolExpr,
    selectColumn(columns, "p", "position_pubkey"),
    selectColumn(columns, "p", "token_x_symbol"),
    selectColumn(columns, "p", "token_y_symbol"),
    selectColumn(columns, "p", "deposited_usd"),
    selectColumn(columns, "p", "timestamp"),
    selectColumn(columns, "p", "closed_at"),
    selectColumn(columns, "p", "paper_exited_at"),
    selectColumn(columns, "p", "realized_pnl_usd"),
    selectColumn(columns, "p", "realized_pnl_sol"),
    selectColumn(columns, "p", "entry_sol_price_usd"),
    selectColumn(columns, "p", "entry_overhead_usd"),
    selectColumn(columns, "p", "cumulative_fees_claimed_usd"),
    selectColumn(columns, "p", "cumulative_rewards_claimed_usd"),
  ];
  const orderBy = columns.has("position_id")
    ? "ORDER BY p.timestamp ASC, p.position_id ASC"
    : "ORDER BY p.timestamp ASC, p.pool_address ASC";
  const sql = `SELECT ${fields.join(", ")} FROM positions p ${orderBy}`;
  const rows = PositionsDbRowSchema.array().parse(db.query(sql).all());
  return rows.map((row, index) => ({
    positionId: textOrNull(row.position_id) ?? `position-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubKey: textOrNull(row.position_pubkey),
    tokenXSymbol: textOrNull(row.token_x_symbol) ?? "",
    tokenYSymbol: textOrNull(row.token_y_symbol) ?? "",
    depositedUsd: finiteOrNull(row.deposited_usd),
    timestamp: finiteOrNull(row.timestamp),
    closedAt: finiteOrNull(row.closed_at),
    paperExitedAt: finiteOrNull(row.paper_exited_at),
    realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
    realizedPnlSol: finiteOrNull(row.realized_pnl_sol),
    entrySolPriceUsd: finiteOrNull(row.entry_sol_price_usd),
    entryOverheadUsd: finiteOrNull(row.entry_overhead_usd),
    cumulativeFeesClaimedUsd: finiteOrNull(row.cumulative_fees_claimed_usd),
    cumulativeRewardsClaimedUsd: finiteOrNull(row.cumulative_rewards_claimed_usd),
  }));
}
function readEvents(db: Database): EventRow[] {
  const columns = tableColumns(db, "position_events");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "e", "id"),
    selectColumn(columns, "e", "pool_address"),
    selectColumn(columns, "e", "position_pubkey"),
    selectColumn(columns, "e", "position_id"),
    selectColumn(columns, "e", "event"),
    selectColumn(columns, "e", "value_usd"),
    selectColumn(columns, "e", "fees_usd"),
    selectColumn(columns, "e", "value_sol"),
    selectColumn(columns, "e", "fees_sol"),
    selectColumn(columns, "e", "sol_price_usd"),
    selectColumn(columns, "e", "metadata"),
    selectColumn(columns, "e", "created_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY e.created_at ASC, e.id ASC"
    : "ORDER BY e.created_at ASC, e.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM position_events e ${orderBy}`;
  const rows = EventsDbRowSchema.array().parse(db.query(sql).all());
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `event-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubkey: textOrNull(row.position_pubkey),
    positionId: textOrNull(row.position_id),
    event: textOrNull(row.event) ?? "",
    valueUsd: finiteOrNull(row.value_usd),
    feesUsd: finiteOrNull(row.fees_usd),
    valueSol: finiteOrNull(row.value_sol),
    feesSol: finiteOrNull(row.fees_sol),
    solPriceUsd: finiteOrNull(row.sol_price_usd),
    metadata: textOrNull(row.metadata),
    createdAt: finiteOrNull(row.created_at) ?? 0,
  }));
}
function readFeeClaims(db: Database): FeeClaimRow[] {
  const columns = tableColumns(db, "fee_claims");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "f", "id"),
    selectColumn(columns, "f", "pool_address"),
    selectColumn(columns, "f", "position_pubkey"),
    selectColumn(columns, "f", "net_fees_usd"),
    selectColumn(columns, "f", "sol_price_usd"),
    selectColumn(columns, "f", "tx_signature"),
    selectColumn(columns, "f", "fee_transfer_tx_signature"),
    selectColumn(columns, "f", "created_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY f.created_at ASC, f.id ASC"
    : "ORDER BY f.created_at ASC, f.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM fee_claims f ${orderBy}`;
  const rows = FeeClaimsDbRowSchema.array().parse(db.query(sql).all());
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `fee-claim-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubkey: textOrNull(row.position_pubkey),
    netFeesUsd: finiteOrNull(row.net_fees_usd),
    solPriceUsd: finiteOrNull(row.sol_price_usd),
    txSignature: textOrNull(row.tx_signature),
    feeTransferTxSignature: textOrNull(row.fee_transfer_tx_signature),
    createdAt: finiteOrNull(row.created_at) ?? 0,
  }));
}
function readSettlementJobs(db: Database): SettlementJobRow[] {
  const columns = tableColumns(db, "settlement_jobs");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "j", "id"),
    selectColumn(columns, "j", "position_id"),
    selectColumn(columns, "j", "pool_address"),
    selectColumn(columns, "j", "status"),
    selectColumn(columns, "j", "tx_signature"),
    selectColumn(columns, "j", "output_usd"),
    selectColumn(columns, "j", "execution_cost_usd"),
    selectColumn(columns, "j", "finalized_at"),
    selectColumn(columns, "j", "created_at"),
    selectColumn(columns, "j", "updated_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY j.created_at ASC, j.id ASC"
    : "ORDER BY j.created_at ASC, j.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM settlement_jobs j ${orderBy}`;
  const rows = SettlementJobsDbRowSchema.array().parse(db.query(sql).all());
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `settlement-${index}`,
    positionId: textOrNull(row.position_id) ?? "",
    poolAddress: textOrNull(row.pool_address) ?? "",
    status: textOrNull(row.status) ?? "",
    txSignature: textOrNull(row.tx_signature),
    outputUsd: finiteOrNull(row.output_usd),
    executionCostUsd: finiteOrNull(row.execution_cost_usd),
    finalizedAt: finiteOrNull(row.finalized_at),
    createdAt: finiteOrNull(row.created_at) ?? 0,
    updatedAt: finiteOrNull(row.updated_at),
  }));
}
function readLedgerRows(db: Database): LedgerRows {
  return {
    positions: readPositions(db),
    events: readEvents(db),
    feeClaims: readFeeClaims(db),
    settlementJobs: readSettlementJobs(db),
  };
}

// ─── Income classification ───────────────────────────────────────────────────
const NON_INCOME_CLAIM_KINDS = new Set([
  "fee_accumulation",
  "settlement_actualized",
  "fee_conversion_failure",
  "fee_conversion_unresolved",
]);
const REWARD_KINDS = new Set(["lm_reward", "exit_sweep_reward", "paper_farm_accrual"]);
interface IncomeRecord extends TaxIncomeRow {
  readonly paper: boolean;
  readonly positionKey: string | null;
}
interface IncomeAggregate {
  readonly totalUsd: number;
  readonly complete: boolean;
}
const EMPTY_INCOME_AGGREGATE: IncomeAggregate = { totalUsd: 0, complete: true };
interface ClaimEventSummary {
  readonly positionId: string | null;
  readonly timestamp: number;
  readonly feeUsd: number | null;
  readonly isExitSweep: boolean;
  readonly txSignatures: readonly string[];
}
function eventPaperFlag(
  event: EventRow,
  resolvedPositionId: string | null,
  meta: ParsedMetadata | null,
  positionsById: ReadonlyMap<string, PositionRow>,
): boolean {
  if (resolvedPositionId !== null) {
    const position = positionsById.get(resolvedPositionId);
    if (position !== undefined) return isPaperPosition(position);
    if (isPaperPositionId(resolvedPositionId)) return true;
  }
  const kind = metaKind(meta);
  if (kind !== null && kind.startsWith("paper_")) return true;
  return isPaperPositionId(resolvedPositionId ?? event.positionId);
}
function resolveEventPositionId(
  event: EventRow,
  positionsByPubkey: ReadonlyMap<string, PositionRow>,
): string | null {
  if (event.positionId !== null) return event.positionId;
  if (event.positionPubkey !== null) {
    return positionsByPubkey.get(event.positionPubkey)?.positionId ?? event.positionPubkey;
  }
  return null;
}
// oxlint-disable-next-line complexity -- one CLAIM event to one income row across fee/reward kinds and completeness flags.
function claimEventToIncomeRecord(
  event: EventRow,
  resolvedPositionId: string | null,
  meta: ParsedMetadata | null,
  paper: boolean,
): IncomeRecord | null {
  const kind = metaKind(meta);
  if (kind !== null && NON_INCOME_CLAIM_KINDS.has(kind)) return null;
  const txSignature = txSignatureFromMeta(meta);
  const positionId = resolvedPositionId ?? event.positionPubkey;
  const isReward =
    (kind !== null && REWARD_KINDS.has(kind)) ||
    (event.feesUsd === null && event.valueUsd !== null);
  if (isReward) {
    const rewardUsd = roundOrNull(event.valueUsd);
    const complete = rewardUsd !== null;
    return {
      id: event.id,
      timestamp: event.createdAt,
      pool: event.poolAddress,
      positionId,
      kind: "reward",
      feeUsd: null,
      rewardUsd,
      totalUsd: rewardUsd,
      txSignature,
      isComplete: complete,
      notes: complete ? "" : "incomplete: unpriced reward claim (USD unknown)",
      paper,
      positionKey: resolvedPositionId,
    };
  }
  const rawFee = event.feesUsd ?? event.valueUsd;
  const feeUsd = roundOrNull(rawFee);
  const complete = feeUsd !== null;
  const knownFeeKind =
    kind === null || kind === "periodic_claim" || kind === "exit_sweep" || kind === "paper_accrual";
  if (rawFee === null && !knownFeeKind) return null;
  return {
    id: event.id,
    timestamp: event.createdAt,
    pool: event.poolAddress,
    positionId,
    kind: "fee",
    feeUsd,
    rewardUsd: null,
    totalUsd: feeUsd,
    txSignature,
    isComplete: complete,
    notes: complete ? "" : "incomplete: unpriced fee claim (USD unknown)",
    paper,
    positionKey: resolvedPositionId,
  };
}
function amountsMatch(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && Math.abs(a - b) <= 0.01;
}
// oxlint-disable-next-line complexity -- signature, exit-sweep and time/amount fallback dedupe checks.
function feeClaimMatchesEvent(
  claim: FeeClaimRow,
  positionId: string | null,
  allTxSignatures: ReadonlySet<string>,
  exitSweepPositions: ReadonlySet<string>,
  claimsByPosition: ReadonlyMap<string, readonly ClaimEventSummary[]>,
): boolean {
  const tx = claim.txSignature;
  if (tx !== null && allTxSignatures.has(tx)) return true;
  if (tx !== null && tx.startsWith("exit-sweep:")) {
    if (exitSweepPositions.has(tx.slice("exit-sweep:".length))) return true;
  }
  if (positionId === null) return false;
  const candidates = claimsByPosition.get(positionId) ?? [];
  for (const candidate of candidates) {
    if (Math.abs(candidate.timestamp - claim.createdAt) > 5_000) continue;
    if (amountsMatch(candidate.feeUsd, claim.netFeesUsd)) return true;
  }
  return false;
}
interface IncomeBuildInput {
  readonly events: readonly EventRow[];
  readonly feeClaims: readonly FeeClaimRow[];
  readonly positionsById: ReadonlyMap<string, PositionRow>;
  readonly positionsByPubkey: ReadonlyMap<string, PositionRow>;
  readonly mode: TaxMode;
}
// oxlint-disable-next-line complexity -- joins CLAIM events and fee_claims with dedupe and mode filtering.
function buildIncomeRecords(input: IncomeBuildInput): IncomeRecord[] {
  const records: IncomeRecord[] = [];
  const allTxSignatures = new Set<string>();
  const exitSweepPositions = new Set<string>();
  const claimsByPosition = new Map<string, ClaimEventSummary[]>();
  for (const event of input.events) {
    if (event.event !== "CLAIM") continue;
    const meta = parseMetadata(event.metadata);
    const resolvedPositionId = resolveEventPositionId(event, input.positionsByPubkey);
    const paper = eventPaperFlag(event, resolvedPositionId, meta, input.positionsById);
    if (!modeIncludes(input.mode, paper)) continue;
    const kind = metaKind(meta);
    const txSignature = txSignatureFromMeta(meta);
    if (txSignature !== null) allTxSignatures.add(txSignature);
    const isExitSweep = kind === "exit_sweep";
    if (isExitSweep) {
      const sweepKey = resolvedPositionId ?? event.positionPubkey;
      if (sweepKey !== null) {
        exitSweepPositions.add(sweepKey);
        allTxSignatures.add(`exit-sweep:${sweepKey}`);
      }
    }
    const summary: ClaimEventSummary = {
      positionId: resolvedPositionId,
      timestamp: event.createdAt,
      feeUsd: event.feesUsd,
      isExitSweep,
      txSignatures: txSignature !== null ? [txSignature] : [],
    };
    if (resolvedPositionId !== null) {
      const list = claimsByPosition.get(resolvedPositionId);
      if (list === undefined) claimsByPosition.set(resolvedPositionId, [summary]);
      else list.push(summary);
    }
    const record = claimEventToIncomeRecord(event, resolvedPositionId, meta, paper);
    if (record !== null) records.push(record);
  }
  for (const claim of input.feeClaims) {
    const position =
      claim.positionPubkey !== null
        ? (input.positionsByPubkey.get(claim.positionPubkey) ?? null)
        : null;
    const positionId = position?.positionId ?? claim.positionPubkey;
    const paper = position !== null ? isPaperPosition(position) : false;
    if (!modeIncludes(input.mode, paper)) continue;
    if (
      feeClaimMatchesEvent(claim, positionId, allTxSignatures, exitSweepPositions, claimsByPosition)
    ) {
      continue;
    }
    const feeUsd = roundOrNull(claim.netFeesUsd);
    const complete = feeUsd !== null;
    records.push({
      id: `fee-claim:${claim.id}`,
      timestamp: claim.createdAt,
      pool: claim.poolAddress,
      positionId,
      kind: "fee",
      feeUsd,
      rewardUsd: null,
      totalUsd: feeUsd,
      txSignature: claim.txSignature ?? claim.feeTransferTxSignature,
      isComplete: complete,
      notes: complete
        ? "recorded from fee_claims ledger (no matching CLAIM event)"
        : "incomplete: unpriced fee claim (USD unknown)",
      paper,
      positionKey: positionId,
    });
  }
  return records;
}
function aggregateIncome(records: readonly IncomeRecord[]): Map<string, IncomeAggregate> {
  const sums = new Map<string, { totalUsd: number; complete: boolean }>();
  for (const record of records) {
    if (record.positionKey === null) continue;
    const current = sums.get(record.positionKey) ?? { totalUsd: 0, complete: true };
    current.totalUsd += record.totalUsd ?? 0;
    if (!record.isComplete || record.totalUsd === null) current.complete = false;
    sums.set(record.positionKey, current);
  }
  const out = new Map<string, IncomeAggregate>();
  for (const [key, value] of sums) {
    out.set(key, { totalUsd: roundMoney(value.totalUsd), complete: value.complete });
  }
  return out;
}

// ─── Overhead classification ─────────────────────────────────────────────────
interface OverheadRecord extends TaxOverheadRow {
  readonly paper: boolean;
}
function exitSolPriceFor(
  positionId: string,
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
): number | null {
  const events = eventsByPosition.get(positionId) ?? [];
  const exit = events.find((event) => event.event === "EXIT");
  if (exit === undefined) return null;
  const meta = parseMetadata(exit.metadata);
  return finitePositive(meta?.exitSolPriceUsd) ?? finitePositive(exit.solPriceUsd);
}
function entrySolPriceFor(
  position: PositionRow,
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
): number | null {
  const direct = finitePositive(position.entrySolPriceUsd);
  if (direct !== null) return direct;
  const enter = (eventsByPosition.get(position.positionId) ?? []).find(
    (event) => event.event === "ENTER",
  );
  return enter !== undefined ? finitePositive(enter.solPriceUsd) : null;
}
function entryTxSignatureFor(events: readonly EventRow[]): string | null {
  const enter = events.find((event) => event.event === "ENTER");
  if (enter === undefined) return null;
  return txSignatureFromMeta(parseMetadata(enter.metadata));
}
function exitTxSignatureFor(
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
  positionId: string,
  settlementJobs: readonly SettlementJobRow[],
): string | null {
  const exit = (eventsByPosition.get(positionId) ?? []).find((event) => event.event === "EXIT");
  const fromEvent = exit !== undefined ? txSignatureFromMeta(parseMetadata(exit.metadata)) : null;
  if (fromEvent !== null) return fromEvent;
  const confirmedJob = settlementJobs.find(
    (job) =>
      job.positionId === positionId && job.status === "confirmed" && job.txSignature !== null,
  );
  return confirmedJob?.txSignature ?? null;
}
// oxlint-disable-next-line complexity -- nullish fallback chain across ENTER/EXIT metadata gas components.
function metaGasSum(
  primary: ParsedMetadata | null,
  fallback: ParsedMetadata | null,
): number | null {
  const txGas = primary?.entryTxGasUsd ?? fallback?.entryTxGasUsd ?? null;
  const priority = primary?.entryPriorityFeeUsd ?? fallback?.entryPriorityFeeUsd ?? null;
  if (txGas === null && priority === null) return null;
  return (txGas ?? 0) + (priority ?? 0);
}
function liveEntryOverhead(
  position: PositionRow,
  enterMeta: ParsedMetadata | null,
  exitMeta: ParsedMetadata | null,
): number | null {
  return (
    finitePositive(position.entryOverheadUsd) ??
    finitePositive(enterMeta?.entryOverheadUsd) ??
    finitePositive(exitMeta?.entryOverheadUsd)
  );
}
function paperEntryOverhead(
  enterMeta: ParsedMetadata | null,
  exitMeta: ParsedMetadata | null,
): number | null {
  return finitePositive(enterMeta?.entryOverheadUsd) ?? finitePositive(exitMeta?.entryOverheadUsd);
}
function gasSolValue(gasUsd: number | null, solPriceUsd: number | null): number | null {
  if (gasUsd === null || solPriceUsd === null || solPriceUsd <= 0) return null;
  return roundMoney(gasUsd / solPriceUsd);
}
// oxlint-disable-next-line complexity -- entry + exit overhead rows with measured component breakdown.
function pushLiveOverhead(
  records: OverheadRecord[],
  position: PositionRow,
  entryAt: number,
  closeAt: number | null,
  enterMeta: ParsedMetadata | null,
  exitMeta: ParsedMetadata | null,
  entryTx: string | null,
  exitTx: string | null,
  exitSolPrice: number | null,
): void {
  const entryOverhead = liveEntryOverhead(position, enterMeta, exitMeta);
  if (entryOverhead !== null) {
    records.push({
      id: `overhead:entry:${position.positionId}`,
      timestamp: entryAt,
      kind: "entry_overhead",
      pool: position.poolAddress,
      positionId: position.positionId,
      gasUsd: null,
      gasSol: null,
      rentBurnedUsd: null,
      rentReclaimedUsd: null,
      totalUsd: roundMoney(entryOverhead),
      txSignature: entryTx,
      isComplete: true,
      notes: "measured combined entry overhead (rent + tx fee + wrap)",
      paper: false,
    });
  }
  if (closeAt === null) return;
  const modeledCosts = exitMeta?.modeledCostsUsd ?? null;
  if (modeledCosts === null || modeledCosts <= 0) return;
  const closeCostSource = textOrNull(exitMeta?.closeCostSource);
  const swapComponent =
    closeCostSource === "actual"
      ? (exitMeta?.actualSwapCostUsd ?? exitMeta?.modeledSwapCostUsd ?? null)
      : (exitMeta?.modeledSwapCostUsd ?? exitMeta?.actualSwapCostUsd ?? null);
  const gasUsd =
    swapComponent !== null ? roundMoney(Math.max(modeledCosts - swapComponent, 0)) : null;
  records.push({
    id: `overhead:exit:${position.positionId}`,
    timestamp: closeAt,
    kind: "exit_cost",
    pool: position.poolAddress,
    positionId: position.positionId,
    gasUsd,
    gasSol: gasSolValue(gasUsd, exitSolPrice),
    rentBurnedUsd: null,
    rentReclaimedUsd: null,
    totalUsd: roundMoney(modeledCosts),
    txSignature: exitTx,
    isComplete: true,
    notes:
      swapComponent !== null
        ? `modeled close costs (swap ${closeCostSource ?? "modeled"} + tx/harvest)`
        : "modeled close costs",
    paper: false,
  });
}
// oxlint-disable-next-line complexity -- paper entry/exit split with gas/rent metadata and fallback rows.
function pushPaperOverhead(
  records: OverheadRecord[],
  position: PositionRow,
  entryAt: number,
  closeAt: number | null,
  enterMeta: ParsedMetadata | null,
  exitMeta: ParsedMetadata | null,
  entryTx: string | null,
  exitTx: string | null,
  entrySolPrice: number | null,
  exitSolPrice: number | null,
): void {
  const entryOverhead = paperEntryOverhead(enterMeta, exitMeta);
  const modeledCosts = exitMeta?.modeledCostsUsd ?? null;
  const entryGas = metaGasSum(enterMeta, exitMeta);
  const splitEntry =
    entryOverhead !== null &&
    entryOverhead > 0 &&
    (modeledCosts === null || entryOverhead <= modeledCosts);
  if (splitEntry && entryOverhead !== null) {
    records.push({
      id: `overhead:entry:${position.positionId}`,
      timestamp: entryAt,
      kind: "entry_overhead",
      pool: position.poolAddress,
      positionId: position.positionId,
      gasUsd: entryGas === null ? null : roundMoney(entryGas),
      gasSol: gasSolValue(entryGas, entrySolPrice),
      rentBurnedUsd: 0,
      rentReclaimedUsd: 0,
      totalUsd: roundMoney(entryOverhead),
      txSignature: entryTx,
      isComplete: true,
      notes: "paper entry overhead (swap + gas + priority; rent lock refundable)",
      paper: true,
    });
  }
  if (closeAt === null) return;
  if (modeledCosts === null || modeledCosts <= 0) return;
  const rentReclaimed = exitMeta?.rentLockRefundUsd ?? null;
  const decompositionGas = exitMeta?.pnlDecomposition?.gasAndRentUsd ?? null;
  if (splitEntry && entryOverhead !== null) {
    const exitTotal = modeledCosts - entryOverhead;
    if (exitTotal <= 0) return;
    const exitGas =
      decompositionGas === null ? null : Math.max(decompositionGas - (entryGas ?? 0), 0);
    records.push({
      id: `overhead:exit:${position.positionId}`,
      timestamp: closeAt,
      kind: "exit_cost",
      pool: position.poolAddress,
      positionId: position.positionId,
      gasUsd: exitGas === null ? null : roundMoney(exitGas),
      gasSol: gasSolValue(exitGas, exitSolPrice),
      rentBurnedUsd: 0,
      rentReclaimedUsd: rentReclaimed === null ? null : roundMoney(rentReclaimed),
      totalUsd: roundMoney(exitTotal),
      txSignature: exitTx,
      isComplete: true,
      notes: "paper exit + rebalance modeled costs",
      paper: true,
    });
    return;
  }
  const gasUsd = decompositionGas === null ? null : roundMoney(decompositionGas);
  records.push({
    id: `overhead:exit:${position.positionId}`,
    timestamp: closeAt,
    kind: "exit_cost",
    pool: position.poolAddress,
    positionId: position.positionId,
    gasUsd,
    gasSol: gasSolValue(gasUsd, exitSolPrice),
    rentBurnedUsd: 0,
    rentReclaimedUsd: rentReclaimed === null ? null : roundMoney(rentReclaimed),
    totalUsd: roundMoney(modeledCosts),
    txSignature: exitTx,
    isComplete: true,
    notes: "paper modeled costs (entry overhead + exit + rebalance)",
    paper: true,
  });
}
function pushConversionShortfallRows(
  records: OverheadRecord[],
  events: readonly EventRow[],
  positionsById: ReadonlyMap<string, PositionRow>,
  positionsByPubkey: ReadonlyMap<string, PositionRow>,
  mode: TaxMode,
): void {
  for (const event of events) {
    if (event.event !== "CLAIM") continue;
    const meta = parseMetadata(event.metadata);
    if (metaKind(meta) !== "fee_accumulation") continue;
    const shortfall = meta?.conversionShortfallUsd ?? null;
    if (shortfall === null || shortfall <= 0) continue;
    const resolvedPositionId = resolveEventPositionId(event, positionsByPubkey);
    const paper = eventPaperFlag(event, resolvedPositionId, meta, positionsById);
    if (!modeIncludes(mode, paper)) continue;
    records.push({
      id: `overhead:conversion:${event.id}`,
      timestamp: event.createdAt,
      kind: "conversion_cost",
      pool: event.poolAddress,
      positionId: resolvedPositionId ?? event.positionPubkey,
      gasUsd: null,
      gasSol: null,
      rentBurnedUsd: null,
      rentReclaimedUsd: null,
      totalUsd: roundMoney(shortfall),
      txSignature: txSignatureFromMeta(meta),
      isComplete: true,
      notes: "fee conversion shortfall",
      paper,
    });
  }
}
function pushSettlementJobRows(
  records: OverheadRecord[],
  jobs: readonly SettlementJobRow[],
  positionsById: ReadonlyMap<string, PositionRow>,
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
  mode: TaxMode,
): void {
  if (mode === "paper") return;
  for (const job of jobs) {
    if (job.status !== "confirmed") continue;
    const executionCostUsd = finitePositive(job.executionCostUsd);
    if (executionCostUsd === null) continue;
    const position = positionsById.get(job.positionId);
    if (position !== undefined && isPaperPosition(position)) continue;
    const timestamp = job.finalizedAt ?? job.updatedAt ?? job.createdAt;
    const exitSolPrice = exitSolPriceFor(job.positionId, eventsByPosition);
    records.push({
      id: `overhead:settlement:${job.id}`,
      timestamp,
      kind: "settlement_cost",
      pool: job.poolAddress,
      positionId: job.positionId,
      gasUsd: roundMoney(executionCostUsd),
      gasSol: gasSolValue(executionCostUsd, exitSolPrice),
      rentBurnedUsd: null,
      rentReclaimedUsd: null,
      totalUsd: roundMoney(executionCostUsd),
      txSignature: job.txSignature,
      isComplete: true,
      notes: "confirmed settlement swap execution gas (execution_cost_usd)",
      paper: false,
    });
  }
}

// ─── Cost-basis lots ─────────────────────────────────────────────────────────
interface AcquisitionLot {
  readonly lotId: string;
  readonly assetKey: string;
  readonly poolAddress: string;
  readonly acquiredAt: number;
  readonly costBasisUsd: number | null;
  readonly entrySolPriceUsd: number | null;
}
interface LotMatch {
  readonly lotId: string | null;
  readonly costBasisUsd: number | null;
  readonly entrySolPriceUsd: number | null;
}
function compareLots(method: CostBasisMethod, a: AcquisitionLot, b: AcquisitionLot): number {
  if (method === "fifo") {
    return a.acquiredAt - b.acquiredAt || compareStrings(a.lotId, b.lotId);
  }
  if (method === "lifo") {
    return b.acquiredAt - a.acquiredAt || compareStrings(a.lotId, b.lotId);
  }
  const aBasis = a.costBasisUsd;
  const bBasis = b.costBasisUsd;
  if (aBasis !== bBasis) {
    if (aBasis === null) return 1;
    if (bBasis === null) return -1;
    if (aBasis !== bBasis) return bBasis - aBasis;
  }
  return a.acquiredAt - b.acquiredAt || compareStrings(a.lotId, b.lotId);
}
function matchLot(
  method: CostBasisMethod,
  available: AcquisitionLot[],
  assetKey: string,
  closeAt: number,
): AcquisitionLot | null {
  let bestIndex = -1;
  for (let index = 0; index < available.length; index += 1) {
    const candidate = available[index];
    if (candidate === undefined) continue;
    if (candidate.assetKey !== assetKey || candidate.acquiredAt > closeAt) continue;
    if (bestIndex === -1) {
      bestIndex = index;
      continue;
    }
    const best = available[bestIndex];
    if (best === undefined) {
      bestIndex = index;
      continue;
    }
    if (compareLots(method, candidate, best) < 0) bestIndex = index;
  }
  if (bestIndex === -1) return null;
  const [picked] = available.splice(bestIndex, 1);
  return picked ?? null;
}

// ─── Disposal assembly ───────────────────────────────────────────────────────
interface DisposalBuildContext {
  readonly position: PositionRow;
  readonly paper: boolean;
  readonly closeAt: number;
  readonly entryAt: number;
  readonly events: readonly EventRow[];
  readonly enterEvent: EventRow | undefined;
  readonly exitEvent: EventRow | undefined;
  readonly income: IncomeAggregate;
  readonly lotMatch: LotMatch;
  readonly exitTxSignature: string | null;
}
function conversionShortfallFor(events: readonly EventRow[]): number {
  let total = 0;
  for (const event of events) {
    if (event.event !== "CLAIM") continue;
    const meta = parseMetadata(event.metadata);
    if (metaKind(meta) !== "fee_accumulation") continue;
    const shortfall = meta?.conversionShortfallUsd ?? null;
    if (shortfall !== null && shortfall > 0) total += shortfall;
  }
  return roundMoney(total);
}
// oxlint-disable-next-line complexity -- SOL gain derivation across exit/lot SOL prices and stored-realized fallback.
function solGainFor(input: {
  readonly gainUsd: number | null;
  readonly proceedsUsd: number | null;
  readonly costBasisUsd: number | null;
  readonly realizedUsd: number | null;
  readonly realizedSol: number | null;
  readonly matchedOwnLot: boolean;
  readonly exitMeta: ParsedMetadata | null;
  readonly exitEvent: EventRow | undefined;
  readonly lotEntrySolPriceUsd: number | null;
  readonly ownEntrySolPriceUsd: number | null;
  readonly adjustmentsZero: boolean;
}): number | null {
  if (
    input.gainUsd === null ||
    input.proceedsUsd === null ||
    input.costBasisUsd === null ||
    input.realizedUsd === null
  ) {
    return null;
  }
  const exitSol =
    finitePositive(input.exitMeta?.exitSolPriceUsd) ?? finitePositive(input.exitEvent?.solPriceUsd);
  const entrySol =
    finitePositive(input.lotEntrySolPriceUsd) ?? finitePositive(input.ownEntrySolPriceUsd);
  if (exitSol !== null && entrySol !== null) {
    return roundMoney(input.proceedsUsd / exitSol - input.costBasisUsd / entrySol);
  }
  if (
    input.matchedOwnLot &&
    input.realizedSol !== null &&
    input.adjustmentsZero &&
    Math.abs(input.gainUsd - input.realizedUsd) < 1e-6
  ) {
    return roundMoney(input.realizedSol);
  }
  return null;
}
// oxlint-disable-next-line complexity -- one LP disposal row: completeness flags, cost-basis lot match, income/overhead decomposition and SOL twin in one audit identity.
function buildDisposalRow(context: DisposalBuildContext): TaxDisposalRow {
  const { position, paper, closeAt, entryAt, events, enterEvent, exitEvent, income, lotMatch } =
    context;
  const enterMeta = parseMetadata(enterEvent?.metadata ?? null);
  const exitMeta = parseMetadata(exitEvent?.metadata ?? null);
  const ownDeposit = finitePositive(position.depositedUsd);
  const realizedUsd = finiteOrNull(position.realizedPnlUsd);
  const realizedSol = finiteOrNull(position.realizedPnlSol);
  const entryOverhead =
    finitePositive(position.entryOverheadUsd) ??
    finitePositive(enterMeta?.entryOverheadUsd) ??
    finitePositive(exitMeta?.entryOverheadUsd);
  const modeledCosts = exitMeta?.modeledCostsUsd ?? null;
  const conversionShortfall = conversionShortfallFor(events);
  const exitWithdrawn = exitEvent !== undefined ? finiteOrNull(exitEvent.valueUsd) : null;
  const enterKind = metaKind(enterMeta);
  const exitKind = metaKind(exitMeta);
  const pricing = textOrNull(exitMeta?.pricing);
  let isComplete = true;
  const noteParts: string[] = [];
  const markIncomplete = (note: string): void => {
    isComplete = false;
    if (!noteParts.includes(note)) noteParts.push(note);
  };
  if (enterKind === "tx_history_backfill" || exitKind === "tx_history_backfill") {
    markIncomplete("tx-history backfill row (no measured cost basis/proceeds)");
  }
  if (exitMeta?.emptyReap === true) {
    markIncomplete("empty reap (non-economic close)");
  }
  if (pricing === "unresolved" || pricing === "rentUnresolved") {
    markIncomplete(`exit pricing unresolved (${pricing})`);
  }
  if (realizedUsd === null) {
    markIncomplete(
      exitEvent !== undefined ? "unpriced exit: realized PnL unknown" : "missing realized PnL",
    );
  }
  if (ownDeposit === null) markIncomplete("missing cost basis (not zero-filled)");
  if (lotMatch.costBasisUsd === null) {
    markIncomplete("matched acquisition lot has unknown cost basis");
  }
  if (!income.complete) markIncomplete("unpriced income component for position");
  if (exitEvent !== undefined && exitWithdrawn === null) {
    markIncomplete("unpriced exit withdrawal (withdrawn USD unknown)");
  }
  let proceedsUsd: number | null = null;
  if (realizedUsd !== null && ownDeposit !== null && income.complete) {
    const modeledForIdentity = modeledCosts ?? 0;
    const overheads = paper
      ? modeledForIdentity + conversionShortfall
      : (entryOverhead ?? 0) + modeledForIdentity + conversionShortfall;
    if (exitEvent !== undefined && exitWithdrawn !== null) {
      proceedsUsd = ownDeposit + (realizedUsd - income.totalUsd + overheads);
    } else if (exitEvent === undefined) {
      proceedsUsd = ownDeposit + (realizedUsd - income.totalUsd + overheads);
      if (income.totalUsd !== 0 || overheads !== 0) {
        noteParts.push("derived from stored realized PnL (no EXIT event)");
      }
    }
  }
  const costBasisUsd = lotMatch.costBasisUsd;
  const gainUsd =
    proceedsUsd !== null && costBasisUsd !== null ? roundMoney(proceedsUsd - costBasisUsd) : null;
  const roundedProceeds = roundOrNull(proceedsUsd);
  const adjustmentsZero =
    income.totalUsd === 0 &&
    (entryOverhead ?? 0) === 0 &&
    (modeledCosts ?? 0) === 0 &&
    conversionShortfall === 0;
  const gainSol = solGainFor({
    gainUsd,
    proceedsUsd: roundedProceeds,
    costBasisUsd,
    realizedUsd,
    realizedSol,
    matchedOwnLot: lotMatch.lotId === position.positionId,
    exitMeta,
    exitEvent,
    lotEntrySolPriceUsd: lotMatch.entrySolPriceUsd,
    ownEntrySolPriceUsd: finitePositive(position.entrySolPriceUsd),
    adjustmentsZero,
  });
  const joinedNotes = noteParts.join("; ");
  const holdingMs = Math.max(closeAt - entryAt, 0);
  return {
    id: `disposal:${position.positionId}`,
    timestamp: closeAt,
    pool: position.poolAddress,
    positionId: position.positionId,
    tokenXSymbol: position.tokenXSymbol,
    tokenYSymbol: position.tokenYSymbol,
    entryAt,
    closeAt,
    holdingDays: Math.floor(holdingMs / DAY_MS),
    holdingPeriod: holdingMs > LONG_TERM_MS ? "long-term" : "short-term",
    proceedsUsd: roundedProceeds,
    costBasisUsd: roundOrNull(costBasisUsd),
    realizedGainLossUsd: gainUsd,
    realizedGainLossSol: gainSol,
    costBasisLotId: lotMatch.lotId,
    entryTxSignature: entryTxSignatureFor(events),
    exitTxSignature: context.exitTxSignature,
    isComplete,
    notes: isComplete
      ? joinedNotes
      : joinedNotes.length > 0
        ? `incomplete: ${joinedNotes}`
        : "incomplete ledger row",
  };
}

// ─── Report assembly ─────────────────────────────────────────────────────────
function positionEntryTime(
  position: PositionRow,
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
): number {
  const direct = finiteOrNull(position.timestamp);
  if (direct !== null) return direct;
  const enter = (eventsByPosition.get(position.positionId) ?? []).find(
    (event) => event.event === "ENTER",
  );
  return enter?.createdAt ?? 0;
}
function positionCloseTime(position: PositionRow): number | null {
  const closed = finiteOrNull(position.closedAt);
  if (closed !== null) return closed;
  return finiteOrNull(position.paperExitedAt);
}
function groupEventsByPosition(
  events: readonly EventRow[],
  positionsByPubkey: ReadonlyMap<string, PositionRow>,
): Map<string, EventRow[]> {
  const map = new Map<string, EventRow[]>();
  for (const event of events) {
    const positionId = resolveEventPositionId(event, positionsByPubkey);
    if (positionId === null) continue;
    const list = map.get(positionId);
    if (list === undefined) map.set(positionId, [event]);
    else list.push(event);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || compareStrings(a.id, b.id));
  }
  return map;
}
function buildLots(
  positions: readonly PositionRow[],
  eventsByPosition: ReadonlyMap<string, readonly EventRow[]>,
): AcquisitionLot[] {
  const lots: AcquisitionLot[] = [];
  for (const position of positions) {
    const paper = isPaperPosition(position);
    const enter = (eventsByPosition.get(position.positionId) ?? []).find(
      (event) => event.event === "ENTER",
    );
    const acquiredAt = finiteOrNull(position.timestamp) ?? enter?.createdAt ?? 0;
    lots.push({
      lotId: position.positionId,
      assetKey: `${paper ? "paper" : "live"}:${position.poolAddress}`,
      poolAddress: position.poolAddress,
      acquiredAt,
      costBasisUsd: finitePositive(position.depositedUsd),
      entrySolPriceUsd: entrySolPriceFor(position, eventsByPosition),
    });
  }
  return lots;
}
interface DisposalBuildAllInput {
  readonly positions: readonly PositionRow[];
  readonly eventsByPosition: ReadonlyMap<string, readonly EventRow[]>;
  readonly settlementJobs: readonly SettlementJobRow[];
  readonly incomeByPosition: ReadonlyMap<string, IncomeAggregate>;
  readonly method: CostBasisMethod;
  readonly mode: TaxMode;
}
function buildAllDisposals(input: DisposalBuildAllInput): TaxDisposalRow[] {
  const scopedPositions = input.positions.filter((position) =>
    modeIncludes(input.mode, isPaperPosition(position)),
  );
  const lots = buildLots(scopedPositions, input.eventsByPosition);
  const available = [...lots];
  const closed = scopedPositions
    .map((position) => ({ position, closeAt: positionCloseTime(position) }))
    .filter((entry): entry is { position: PositionRow; closeAt: number } => entry.closeAt !== null)
    .sort(
      (a, b) =>
        a.closeAt - b.closeAt || compareStrings(a.position.positionId, b.position.positionId),
    );
  const rows: TaxDisposalRow[] = [];
  for (const { position, closeAt } of closed) {
    const paper = isPaperPosition(position);
    const events = input.eventsByPosition.get(position.positionId) ?? [];
    const enterEvent = events.find((event) => event.event === "ENTER");
    const exitEvent = events.find((event) => event.event === "EXIT");
    const entryAt = positionEntryTime(position, input.eventsByPosition);
    const assetKey = `${paper ? "paper" : "live"}:${position.poolAddress}`;
    const matched = matchLot(input.method, available, assetKey, closeAt);
    const ownBasis = finitePositive(position.depositedUsd);
    const ownEntrySol = entrySolPriceFor(position, input.eventsByPosition);
    const lotMatch: LotMatch =
      matched !== null
        ? {
            lotId: matched.lotId,
            costBasisUsd: matched.costBasisUsd,
            entrySolPriceUsd: matched.entrySolPriceUsd,
          }
        : {
            lotId: ownBasis !== null ? position.positionId : null,
            costBasisUsd: ownBasis,
            entrySolPriceUsd: ownEntrySol,
          };
    const income = input.incomeByPosition.get(position.positionId) ?? EMPTY_INCOME_AGGREGATE;
    const exitTxSignature = exitTxSignatureFor(
      input.eventsByPosition,
      position.positionId,
      input.settlementJobs,
    );
    rows.push(
      buildDisposalRow({
        position,
        paper,
        closeAt,
        entryAt,
        events,
        enterEvent,
        exitEvent,
        income,
        lotMatch,
        exitTxSignature,
      }),
    );
  }
  return rows;
}
function sumKnown(values: readonly (number | null)[]): number {
  let total = 0;
  for (const value of values) {
    if (value !== null) total += value;
  }
  return roundMoney(total);
}
function sumSolKnown(values: readonly (number | null)[]): number | null {
  for (const value of values) {
    if (value === null) return null;
  }
  return roundMoney(values.reduce<number>((sum, value) => sum + (value ?? 0), 0));
}
function breakdownFor(
  rows: readonly TaxDisposalRow[],
  period: "short-term" | "long-term",
): TaxHoldingBreakdown {
  const matching = rows.filter((row) => row.isComplete && row.holdingPeriod === period);
  const proceeds = sumKnown(matching.map((row) => row.proceedsUsd));
  const basis = sumKnown(matching.map((row) => row.costBasisUsd));
  const gain = sumKnown(matching.map((row) => row.realizedGainLossUsd));
  const sol = sumSolKnown(matching.map((row) => row.realizedGainLossSol));
  return {
    count: matching.length,
    proceedsUsd: proceeds,
    costBasisUsd: basis,
    gainLossUsd: gain,
    gainLossSol: sol,
  };
}
function summarizeReport(
  disposals: readonly TaxDisposalRow[],
  income: readonly TaxIncomeRow[],
  overhead: readonly TaxOverheadRow[],
  warnings: readonly string[],
): TaxExportSummary {
  const completeDisposals = disposals.filter(
    (row) =>
      row.isComplete &&
      row.proceedsUsd !== null &&
      row.costBasisUsd !== null &&
      row.realizedGainLossUsd !== null,
  );
  const feeIncomeUsd = sumKnown(income.map((row) => row.feeUsd));
  const rewardIncomeUsd = sumKnown(income.map((row) => row.rewardUsd));
  const gasRows = overhead.filter((row) => row.gasUsd !== null);
  const gasUsd = sumKnown(overhead.map((row) => row.gasUsd));
  const gasSolUnknown = gasRows.some((row) => row.gasSol === null);
  const gasSol = gasSolUnknown ? null : sumKnown(overhead.map((row) => row.gasSol));
  const incompleteDisposals = disposals.filter((row) => !row.isComplete).length;
  const incompleteIncome = income.filter((row) => !row.isComplete).length;
  const incompleteOverhead = overhead.filter((row) => !row.isComplete).length;
  const incompleteRows = incompleteDisposals + incompleteIncome + incompleteOverhead;
  return {
    totals: {
      realizedGainLossUsd: sumKnown(completeDisposals.map((row) => row.realizedGainLossUsd)),
      realizedGainLossSol: sumSolKnown(completeDisposals.map((row) => row.realizedGainLossSol)),
      proceedsUsd: sumKnown(completeDisposals.map((row) => row.proceedsUsd)),
      costBasisUsd: sumKnown(completeDisposals.map((row) => row.costBasisUsd)),
      feeIncomeUsd,
      rewardIncomeUsd,
      totalIncomeUsd: roundMoney(feeIncomeUsd + rewardIncomeUsd),
      overheadUsd: sumKnown(overhead.map((row) => row.totalUsd)),
      gasUsd,
      gasSol,
      rentBurnedUsd: sumKnown(overhead.map((row) => row.rentBurnedUsd)),
      rentReclaimedUsd: sumKnown(overhead.map((row) => row.rentReclaimedUsd)),
    },
    shortTerm: breakdownFor(disposals, "short-term"),
    longTerm: breakdownFor(disposals, "long-term"),
    rowCounts: {
      disposals: disposals.length,
      income: income.length,
      overhead: overhead.length,
      total: disposals.length + income.length + overhead.length,
    },
    completeness: {
      complete: incompleteRows === 0,
      incompleteRows,
      incompleteDisposals,
      incompleteIncome,
      incompleteOverhead,
      warnings,
    },
  };
}
function buildWarnings(
  disposals: readonly TaxDisposalRow[],
  income: readonly TaxIncomeRow[],
  overhead: readonly TaxOverheadRow[],
): string[] {
  const warnings: string[] = [];
  for (const row of disposals) {
    if (!row.isComplete) {
      warnings.push(
        `incomplete disposal ${row.positionId}: ${row.notes || "missing accounting data"}`,
      );
    }
  }
  for (const row of income) {
    if (!row.isComplete) {
      warnings.push(`incomplete income ${row.id}: ${row.notes || "unpriced income"}`);
    }
  }
  for (const row of overhead) {
    if (!row.isComplete) {
      warnings.push(`incomplete overhead ${row.id}: ${row.notes || "unknown overhead"}`);
    }
  }
  return [...new Set(warnings)].sort(compareStrings);
}
export // oxlint-disable-next-line complexity -- read-only report assembly across ledger tables, lots, income, overhead and window filters.
function buildTaxExport(db: Database, options: TaxExportOptions = {}): TaxExportReport {
  const normalized = normalizeOptions(options);
  const window = resolveUtcWindow(normalized);
  const ledger = readLedgerRows(db);
  const positionsById = new Map<string, PositionRow>();
  const positionsByPubkey = new Map<string, PositionRow>();
  for (const position of ledger.positions) {
    positionsById.set(position.positionId, position);
    if (position.positionPubKey !== null) positionsByPubkey.set(position.positionPubKey, position);
  }
  const eventsByPosition = groupEventsByPosition(ledger.events, positionsByPubkey);
  const scopedPositions = ledger.positions.filter((position) =>
    modeIncludes(normalized.mode, isPaperPosition(position)),
  );
  const incomeRecords = buildIncomeRecords({
    events: ledger.events,
    feeClaims: ledger.feeClaims,
    positionsById,
    positionsByPubkey,
    mode: normalized.mode,
  });
  const incomeByPosition = aggregateIncome(incomeRecords);
  const overheadRecords: OverheadRecord[] = [];
  for (const position of scopedPositions) {
    const paper = isPaperPosition(position);
    const events = eventsByPosition.get(position.positionId) ?? [];
    const enterEvent = events.find((event) => event.event === "ENTER");
    const exitEvent = events.find((event) => event.event === "EXIT");
    const enterMeta = parseMetadata(enterEvent?.metadata ?? null);
    const exitMeta = parseMetadata(exitEvent?.metadata ?? null);
    const entryAt = positionEntryTime(position, eventsByPosition);
    const closeAt = positionCloseTime(position);
    const entryTx = txSignatureFromMeta(enterMeta);
    const exitTx = exitTxSignatureFor(eventsByPosition, position.positionId, ledger.settlementJobs);
    const entrySolPrice = entrySolPriceFor(position, eventsByPosition);
    const exitSolPrice = exitSolPriceFor(position.positionId, eventsByPosition);
    if (paper) {
      pushPaperOverhead(
        overheadRecords,
        position,
        entryAt,
        closeAt,
        enterMeta,
        exitMeta,
        entryTx,
        exitTx,
        entrySolPrice,
        exitSolPrice,
      );
    } else {
      pushLiveOverhead(
        overheadRecords,
        position,
        entryAt,
        closeAt,
        enterMeta,
        exitMeta,
        entryTx,
        exitTx,
        exitSolPrice,
      );
    }
  }
  pushConversionShortfallRows(
    overheadRecords,
    ledger.events,
    positionsById,
    positionsByPubkey,
    normalized.mode,
  );
  pushSettlementJobRows(
    overheadRecords,
    ledger.settlementJobs,
    positionsById,
    eventsByPosition,
    normalized.mode,
  );
  const allDisposals = buildAllDisposals({
    positions: ledger.positions,
    eventsByPosition,
    settlementJobs: ledger.settlementJobs,
    incomeByPosition,
    method: normalized.method,
    mode: normalized.mode,
  });
  const disposals = allDisposals
    .filter((row) => isWithinWindow(row.timestamp, window.fromMs, window.toMs))
    .sort(compareRowsByTimeAndId);
  const income: TaxIncomeRow[] = incomeRecords
    .filter((row) => isWithinWindow(row.timestamp, window.fromMs, window.toMs))
    .map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      pool: row.pool,
      positionId: row.positionId,
      kind: row.kind,
      feeUsd: row.feeUsd,
      rewardUsd: row.rewardUsd,
      totalUsd: row.totalUsd,
      txSignature: row.txSignature,
      isComplete: row.isComplete,
      notes: row.notes,
    }))
    .sort(compareRowsByTimeAndId);
  const overhead: TaxOverheadRow[] = overheadRecords
    .filter((row) => isWithinWindow(row.timestamp, window.fromMs, window.toMs))
    .map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      kind: row.kind,
      pool: row.pool,
      positionId: row.positionId,
      gasUsd: row.gasUsd,
      gasSol: row.gasSol,
      rentBurnedUsd: row.rentBurnedUsd,
      rentReclaimedUsd: row.rentReclaimedUsd,
      totalUsd: row.totalUsd,
      txSignature: row.txSignature,
      isComplete: row.isComplete,
      notes: row.notes,
    }))
    .sort(compareRowsByTimeAndId);
  const warnings = buildWarnings(disposals, income, overhead);
  const summary = summarizeReport(disposals, income, overhead, warnings);
  return {
    schemaVersion: 1,
    filter: {
      mode: normalized.mode,
      method: normalized.method,
      format: normalized.format,
      preset: normalized.preset,
      year: window.year,
      fromMs: window.fromMs,
      toMs: window.toMs,
    },
    summary,
    disposals,
    income,
    overhead,
    warnings,
  };
}

// ─── CSV formatting ──────────────────────────────────────────────────────────
const NUMERIC_CELL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
function sanitizeCsvCell(raw: string): string {
  if (raw.length === 0) return raw;
  const first = raw.charAt(0);
  if (
    (first === "=" ||
      first === "+" ||
      first === "-" ||
      first === "@" ||
      first === "\t" ||
      first === "\r") &&
    !NUMERIC_CELL.test(raw)
  ) {
    return `'${raw}`;
  }
  return raw;
}
function csvCell(raw: string): string {
  const safe = sanitizeCsvCell(raw);
  if (safe.includes('"') || safe.includes(",") || safe.includes("\n") || safe.includes("\r")) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}
function numberCell(value: number | null): string {
  return value === null ? "" : String(roundMoney(value));
}
function isoDate(timestamp: number): string {
  return new Date(timestamp).toISOString();
}
function booleanCell(value: boolean): string {
  return value ? "true" : "false";
}
type CsvSourceRow =
  | {
      readonly category: "capital_disposal";
      readonly timestamp: number;
      readonly id: string;
      readonly disposal: TaxDisposalRow;
    }
  | {
      readonly category: "ordinary_income";
      readonly timestamp: number;
      readonly id: string;
      readonly income: TaxIncomeRow;
    }
  | {
      readonly category: "overhead";
      readonly timestamp: number;
      readonly id: string;
      readonly overhead: TaxOverheadRow;
    };
function csvSourceRows(report: TaxExportReport): CsvSourceRow[] {
  const rows: CsvSourceRow[] = [
    ...report.disposals.map((disposal) => ({
      category: "capital_disposal" as const,
      timestamp: disposal.timestamp,
      id: disposal.id,
      disposal,
    })),
    ...report.income.map((income) => ({
      category: "ordinary_income" as const,
      timestamp: income.timestamp,
      id: income.id,
      income,
    })),
    ...report.overhead.map((overhead) => ({
      category: "overhead" as const,
      timestamp: overhead.timestamp,
      id: overhead.id,
      overhead,
    })),
  ];
  rows.sort((a, b) => a.timestamp - b.timestamp || compareStrings(a.id, b.id));
  return rows;
}
const GENERIC_HEADER =
  "category,id,timestamp,date_utc,pool,position_id,token_x_symbol,token_y_symbol,holding_period,holding_days,entry_at,close_at,proceeds_usd,cost_basis_usd,realized_gain_loss_usd,realized_gain_loss_sol,fee_income_usd,reward_income_usd,income_usd,gas_usd,gas_sol,rent_burned_usd,rent_reclaimed_usd,overhead_usd,entry_tx_signature,exit_tx_signature,tx_signature,is_complete,notes".split(
    ",",
  );
const KOINLY_HEADER =
  "Date,Label,Description,Asset,Amount,Cost basis,Proceeds,Fee,Gain/Loss,Net value in currency,Value in currency,Currency".split(
    ",",
  );
const COINTRACKER_HEADER =
  "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency,Fee Amount,Fee Currency,Net Worth Amount,Net Worth Currency,Label,Description,TxHash".split(
    ",",
  );
function descriptionOf(
  prefix: string,
  row: {
    readonly pool: string;
    readonly positionId: string | null;
    readonly isComplete: boolean;
    readonly notes: string;
  },
): string {
  const parts = [
    prefix,
    row.pool,
    row.positionId ?? "unattributed",
    `complete=${row.isComplete ? "yes" : "no"}`,
    row.notes,
  ];
  return parts.filter((part) => part.length > 0).join(" | ");
}
function genericLine(source: CsvSourceRow): string {
  const c = csvCell;
  const e = c("");
  if (source.category === "capital_disposal") {
    const r = source.disposal;
    return (
      `${c("capital_disposal")},${c(r.id)},${c(String(r.timestamp))},${c(isoDate(r.timestamp))},${c(r.pool)},${c(r.positionId)},${c(r.tokenXSymbol)},${c(r.tokenYSymbol)},` +
      `${c(r.holdingPeriod)},${c(String(r.holdingDays))},${c(isoDate(r.entryAt))},${c(isoDate(r.closeAt))},${c(numberCell(r.proceedsUsd))},${c(numberCell(r.costBasisUsd))},` +
      `${c(numberCell(r.realizedGainLossUsd))},${c(numberCell(r.realizedGainLossSol))},${e},${e},${e},${e},${e},${e},${e},${e},` +
      `${c(r.entryTxSignature ?? "")},${c(r.exitTxSignature ?? "")},${e},${c(booleanCell(r.isComplete))},${c(r.notes)}`
    );
  }
  if (source.category === "ordinary_income") {
    const r = source.income;
    return (
      `${c("ordinary_income")},${c(r.id)},${c(String(r.timestamp))},${c(isoDate(r.timestamp))},${c(r.pool)},${c(r.positionId ?? "")},${e},${e},${e},${e},${e},${e},${e},${e},${e},${e},` +
      `${c(numberCell(r.feeUsd))},${c(numberCell(r.rewardUsd))},${c(numberCell(r.totalUsd))},${e},${e},${e},${e},${e},${e},${e},` +
      `${c(r.txSignature ?? "")},${c(booleanCell(r.isComplete))},${c(r.notes)}`
    );
  }
  const r = source.overhead;
  return (
    `${c("overhead")},${c(r.id)},${c(String(r.timestamp))},${c(isoDate(r.timestamp))},${c(r.pool)},${c(r.positionId ?? "")},${e},${e},${e},${e},${e},${e},${e},${e},${e},${e},${e},${e},${e},` +
    `${c(numberCell(r.gasUsd))},${c(numberCell(r.gasSol))},${c(numberCell(r.rentBurnedUsd))},${c(numberCell(r.rentReclaimedUsd))},${c(numberCell(r.totalUsd))},${e},${e},` +
    `${c(r.txSignature ?? "")},${c(booleanCell(r.isComplete))},${c(r.notes)}`
  );
}
function koinlyLine(source: CsvSourceRow): string {
  const c = csvCell;
  if (source.category === "capital_disposal") {
    const r = source.disposal;
    const proceeds = numberCell(r.proceedsUsd);
    return `${c(isoDate(r.timestamp))},${c("sell")},${c(descriptionOf("LP close", r))},${c(`LP:${r.tokenXSymbol}-${r.tokenYSymbol}`)},${c("1")},${c(numberCell(r.costBasisUsd))},${c(proceeds)},${c("")},${c(numberCell(r.realizedGainLossUsd))},${c(proceeds)},${c(proceeds)},${c("USD")}`;
  }
  if (source.category === "ordinary_income") {
    const r = source.income;
    const total = numberCell(r.totalUsd);
    return `${c(isoDate(r.timestamp))},${c(r.kind === "reward" ? "reward" : "income")},${c(descriptionOf(`${r.kind} income`, r))},${c("USD")},${c(total)},${c("")},${c("")},${c("")},${c("")},${c(total)},${c(total)},${c("USD")}`;
  }
  const r = source.overhead;
  const total = numberCell(r.totalUsd);
  return `${c(isoDate(r.timestamp))},${c("cost")},${c(descriptionOf(`execution overhead (${r.kind})`, r))},${c("USD")},${c(total)},${c("")},${c("")},${c("")},${c("")},${c(total)},${c(total)},${c("USD")}`;
}
function cointrackerLine(source: CsvSourceRow): string {
  const c = csvCell;
  if (source.category === "capital_disposal") {
    const r = source.disposal;
    const proceeds = numberCell(r.proceedsUsd);
    return `${c(isoDate(r.timestamp))},${c(proceeds)},${c("USD")},${c("1")},${c(`LP:${r.tokenXSymbol}-${r.tokenYSymbol}`)},${c("")},${c("USD")},${c(proceeds)},${c("USD")},${c("Sell")},${c(descriptionOf("LP close", r))},${c(r.exitTxSignature ?? "")}`;
  }
  if (source.category === "ordinary_income") {
    const r = source.income;
    const total = numberCell(r.totalUsd);
    return `${c(isoDate(r.timestamp))},${c(total)},${c("USD")},${c("")},${c("")},${c("")},${c("USD")},${c(total)},${c("USD")},${c(r.kind === "reward" ? "Reward" : "Income")},${c(descriptionOf(`${r.kind} income`, r))},${c(r.txSignature ?? "")}`;
  }
  const r = source.overhead;
  const total = numberCell(r.totalUsd);
  return `${c(isoDate(r.timestamp))},${c("")},${c("")},${c(total)},${c("USD")},${c(total)},${c("USD")},${c(total)},${c("USD")},${c("Fee")},${c(descriptionOf(`execution overhead (${r.kind})`, r))},${c(r.txSignature ?? "")}`;
}
function renderCsv(report: TaxExportReport): string {
  const preset = report.filter.preset;
  const header =
    preset === "koinly"
      ? KOINLY_HEADER
      : preset === "cointracker"
        ? COINTRACKER_HEADER
        : GENERIC_HEADER;
  const lineFor =
    preset === "koinly" ? koinlyLine : preset === "cointracker" ? cointrackerLine : genericLine;
  const lines = [header.map(csvCell).join(",")];
  for (const row of csvSourceRows(report)) lines.push(lineFor(row));
  return `${lines.join("\n")}\n`;
}
function renderJson(report: TaxExportReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
export function renderTaxExport(report: TaxExportReport): TaxExportArtifact {
  const payload = report.filter.format === "json" ? renderJson(report) : renderCsv(report);
  const sha256 = createHash("sha256").update(payload, "utf8").digest("hex");
  const manifest: TaxExportManifest = {
    schemaVersion: 1,
    sha256,
    format: report.filter.format,
    preset: report.filter.preset,
    filter: report.filter,
    rowCounts: report.summary.rowCounts,
    totals: report.summary.totals,
    shortTerm: report.summary.shortTerm,
    longTerm: report.summary.longTerm,
    completeness: report.summary.completeness,
    warnings: report.summary.completeness.warnings,
    totalRealizedGainLossUsd: report.summary.totals.realizedGainLossUsd,
    totalRealizedGainLossSol: report.summary.totals.realizedGainLossSol,
    totalFeeIncomeUsd: report.summary.totals.feeIncomeUsd,
  };
  return { payload, manifest };
}
