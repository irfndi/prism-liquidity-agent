/**
 * Client for the Blood read-only `paper-drift-ledger` subcommand
 * (`native/blood/paper_drift_ledger.blood`): the single-profile ledger read
 * behind `prism forensics --paper-drift` and the MCP `prism_paper_drift` tool.
 *
 * Blood opens one profile database reader-only through `bsqlite` and returns
 * the row sets the TS drift reader consumes: closed positions (live
 * `closed_at` or paper `paper_exited_at`), the ENTER audit decisions, the
 * ENTER/EXIT position-event metadata for closed positions, settlement jobs and
 * the DLMM Pro paper closes. Numeric cells travel as `printf('%!.17g', ...)`
 * text so the IEEE-754 doubles round-trip exactly. The role filter, trailing
 * window, cost normalization and drift aggregation stay in
 * `engine/paper-drift.ts` / `engine/paper-drift-aggregate.ts`.
 *
 * Any failure (missing binary, bsqlite error/timeout, malformed or non-finite
 * document, pre-migration schema) returns null so the caller takes the
 * schema-aware TypeScript read (logged at debug), which is also the parity
 * oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "paper-drift-ledger";
const logger = createLogger("blood-paper-drift-ledger-kernel");

const nullableText = z.string().nullable();

const paperDriftPositionRowSchema = z.object({
  position_id: z.string(),
  pool_address: z.string(),
  position_pubkey: nullableText,
  token_x_symbol: nullableText,
  token_y_symbol: nullableText,
  timestamp: nullableText,
  closed_at: nullableText,
  paper_exited_at: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  realized_pnl_sol: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  entry_overhead_usd: nullableText,
});

const paperDriftEnterDecisionRowSchema = z.object({
  pool_address: z.string(),
  timestamp: nullableText,
  executed: nullableText,
});

const paperDriftEventCostRowSchema = z.object({
  position_id: z.string(),
  event: z.string(),
  metadata: nullableText,
});

const paperDriftSettlementJobRowSchema = z.object({
  position_id: z.string(),
  status: z.string(),
  execution_cost_usd: nullableText,
});

const paperDriftDlmmProRowSchema = z.object({
  position_id: z.string(),
  pair_name: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  entry_tvl_usd: nullableText,
});

const paperDriftLedgerDocSchema = z.object({
  positions: z.array(paperDriftPositionRowSchema),
  enter_decisions: z.array(paperDriftEnterDecisionRowSchema),
  event_costs: z.array(paperDriftEventCostRowSchema),
  settlement_jobs: z.array(paperDriftSettlementJobRowSchema),
  dlmm_pro_positions: z.array(paperDriftDlmmProRowSchema),
});

interface PaperDriftLedgerPositionRow {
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

interface PaperDriftLedgerEnterDecisionRow {
  readonly pool_address: string;
  readonly timestamp: number | null;
  readonly executed: number | null;
}

interface PaperDriftLedgerEventCostRow {
  readonly position_id: string;
  readonly event: string;
  readonly metadata: string | null;
}

interface PaperDriftLedgerSettlementJobRow {
  readonly position_id: string;
  readonly status: string;
  readonly execution_cost_usd: number | null;
}

interface PaperDriftLedgerDlmmProRow {
  readonly position_id: string;
  readonly pair_name: string | null;
  readonly closed_at: number;
  readonly realized_pnl_usd: number | null;
  readonly entry_tvl_usd: number | null;
}

export interface PaperDriftLedgerRows {
  readonly positions: PaperDriftLedgerPositionRow[];
  readonly enterDecisions: PaperDriftLedgerEnterDecisionRow[];
  readonly eventCosts: PaperDriftLedgerEventCostRow[];
  readonly settlementJobs: PaperDriftLedgerSettlementJobRow[];
  readonly dlmmProPositions: PaperDriftLedgerDlmmProRow[];
}

export interface PaperDriftLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedPositionRow = z.infer<typeof paperDriftPositionRowSchema>;
type ParsedEnterDecisionRow = z.infer<typeof paperDriftEnterDecisionRowSchema>;
type ParsedEventCostRow = z.infer<typeof paperDriftEventCostRowSchema>;
type ParsedSettlementJobRow = z.infer<typeof paperDriftSettlementJobRowSchema>;
type ParsedDlmmProRow = z.infer<typeof paperDriftDlmmProRowSchema>;
type ParsedLedgerDoc = z.infer<typeof paperDriftLedgerDocSchema>;

function resolveBinary(deps: PaperDriftLedgerKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseNumber(text: string | null, invalid: { ok: boolean }): number | null {
  if (text === null) return null;
  if (text.trim() === "") {
    invalid.ok = false;
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    invalid.ok = false;
    return null;
  }
  return value;
}

function toPositionRow(row: ParsedPositionRow): PaperDriftLedgerPositionRow | null {
  const invalid = { ok: true };
  const dbRow: PaperDriftLedgerPositionRow = {
    position_id: row.position_id,
    pool_address: row.pool_address,
    position_pubkey: row.position_pubkey,
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    timestamp: parseNumber(row.timestamp, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    paper_exited_at: parseNumber(row.paper_exited_at, invalid),
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    realized_pnl_sol: parseNumber(row.realized_pnl_sol, invalid),
    cumulative_fees_claimed_usd: parseNumber(row.cumulative_fees_claimed_usd, invalid),
    entry_overhead_usd: parseNumber(row.entry_overhead_usd, invalid),
  };
  return invalid.ok ? dbRow : null;
}

function toEnterDecisionRow(row: ParsedEnterDecisionRow): PaperDriftLedgerEnterDecisionRow | null {
  const invalid = { ok: true };
  const dbRow: PaperDriftLedgerEnterDecisionRow = {
    pool_address: row.pool_address,
    timestamp: parseNumber(row.timestamp, invalid),
    executed: parseNumber(row.executed, invalid),
  };
  return invalid.ok ? dbRow : null;
}

function toEventCostRow(row: ParsedEventCostRow): PaperDriftLedgerEventCostRow | null {
  return {
    position_id: row.position_id,
    event: row.event,
    metadata: row.metadata,
  };
}

function toSettlementJobRow(row: ParsedSettlementJobRow): PaperDriftLedgerSettlementJobRow | null {
  const invalid = { ok: true };
  const dbRow: PaperDriftLedgerSettlementJobRow = {
    position_id: row.position_id,
    status: row.status,
    execution_cost_usd: parseNumber(row.execution_cost_usd, invalid),
  };
  return invalid.ok ? dbRow : null;
}

function toDlmmProRow(row: ParsedDlmmProRow): PaperDriftLedgerDlmmProRow | null {
  const invalid = { ok: true };
  const closedAt = parseNumber(row.closed_at, invalid);
  const dbRow: PaperDriftLedgerDlmmProRow = {
    position_id: row.position_id,
    pair_name: row.pair_name,
    closed_at: closedAt ?? 0,
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    entry_tvl_usd: parseNumber(row.entry_tvl_usd, invalid),
  };
  return invalid.ok && closedAt !== null ? dbRow : null;
}

function parseRows<T, U>(
  rows: readonly T[],
  convert: (row: T) => U | null,
  section: string,
): U[] | null {
  const out: U[] = [];
  for (const row of rows) {
    const converted = convert(row);
    if (converted === null) {
      logger.debug(`[${FAMILY}] Blood ${section} row unparseable — using the TS ledger read`);
      return null;
    }
    out.push(converted);
  }
  return out;
}

function parseDoc(text: string): ParsedLedgerDoc | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = paperDriftLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function rowsFromDoc(doc: ParsedLedgerDoc): PaperDriftLedgerRows | null {
  const positions = parseRows(doc.positions, toPositionRow, "position");
  if (positions === null) return null;
  const enterDecisions = parseRows(doc.enter_decisions, toEnterDecisionRow, "enter decision");
  if (enterDecisions === null) return null;
  const eventCosts = parseRows(doc.event_costs, toEventCostRow, "event cost");
  if (eventCosts === null) return null;
  const settlementJobs = parseRows(doc.settlement_jobs, toSettlementJobRow, "settlement job");
  if (settlementJobs === null) return null;
  const dlmmProPositions = parseRows(doc.dlmm_pro_positions, toDlmmProRow, "DLMM Pro");
  if (dlmmProPositions === null) return null;
  return { positions, enterDecisions, eventCosts, settlementJobs, dlmmProPositions };
}

/**
 * Read one profile database's paper-drift ledger rows through the Blood
 * kernel. Returns null when the kernel is unavailable or its document is
 * malformed so the caller can fall back to the schema-aware TypeScript read.
 */
export function readPaperDriftLedgerKernel(
  dbPath: string,
  deps: PaperDriftLedgerKernelDeps = {},
): PaperDriftLedgerRows | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood ledger read failed — using the TS ledger read`);
    return null;
  }
  const doc = parseDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  return rowsFromDoc(doc);
}
