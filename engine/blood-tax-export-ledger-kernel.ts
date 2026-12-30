/**
 * Client for the Blood read-only `tax-export-ledger` subcommand
 * (`native/blood/tax_export_ledger.blood`): the positions, events, fee-claim
 * and settlement-job reads behind `prism export --tax`.
 *
 * Blood opens the ledger database reader-only through `bsqlite`, introspects
 * the table schemas, and returns the ledger rows with numeric cells projected
 * as `printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip exactly.
 * Any failure (missing binary, bsqlite error/timeout, malformed or non-finite
 * document) returns null so the caller takes the TypeScript read in
 * `engine/tax-export-ledger.ts` (logged at debug), which is also the parity
 * oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "tax-export-ledger";
const logger = createLogger("blood-tax-export-ledger-kernel");

const nullableText = z.string().nullable();

const positionsRowSchema = z.object({
  position_id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  token_x_symbol: nullableText,
  token_y_symbol: nullableText,
  deposited_usd: nullableText,
  timestamp: nullableText,
  closed_at: nullableText,
  paper_exited_at: nullableText,
  realized_pnl_usd: nullableText,
  realized_pnl_sol: nullableText,
  entry_sol_price_usd: nullableText,
  entry_overhead_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  cumulative_rewards_claimed_usd: nullableText,
});

const eventsRowSchema = z.object({
  id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  position_id: nullableText,
  event: nullableText,
  value_usd: nullableText,
  fees_usd: nullableText,
  value_sol: nullableText,
  fees_sol: nullableText,
  sol_price_usd: nullableText,
  metadata: nullableText,
  created_at: nullableText,
});

const feeClaimsRowSchema = z.object({
  id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  net_fees_usd: nullableText,
  sol_price_usd: nullableText,
  tx_signature: nullableText,
  fee_transfer_tx_signature: nullableText,
  created_at: nullableText,
});

const settlementJobsRowSchema = z.object({
  id: nullableText,
  position_id: nullableText,
  pool_address: nullableText,
  status: nullableText,
  tx_signature: nullableText,
  output_usd: nullableText,
  execution_cost_usd: nullableText,
  finalized_at: nullableText,
  created_at: nullableText,
  updated_at: nullableText,
});

const taxExportLedgerDocSchema = z.object({
  positions: z.array(positionsRowSchema),
  events: z.array(eventsRowSchema),
  fee_claims: z.array(feeClaimsRowSchema),
  settlement_jobs: z.array(settlementJobsRowSchema),
});

export interface TaxExportPositionDbRow {
  readonly position_id: string | null;
  readonly pool_address: string | null;
  readonly position_pubkey: string | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly deposited_usd: number | null;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly paper_exited_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly entry_sol_price_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
}

export interface TaxExportEventDbRow {
  readonly id: string | null;
  readonly pool_address: string | null;
  readonly position_pubkey: string | null;
  readonly position_id: string | null;
  readonly event: string | null;
  readonly value_usd: number | null;
  readonly fees_usd: number | null;
  readonly value_sol: number | null;
  readonly fees_sol: number | null;
  readonly sol_price_usd: number | null;
  readonly metadata: string | null;
  readonly created_at: number | null;
}

export interface TaxExportFeeClaimDbRow {
  readonly id: string | null;
  readonly pool_address: string | null;
  readonly position_pubkey: string | null;
  readonly net_fees_usd: number | null;
  readonly sol_price_usd: number | null;
  readonly tx_signature: string | null;
  readonly fee_transfer_tx_signature: string | null;
  readonly created_at: number | null;
}

export interface TaxExportSettlementJobDbRow {
  readonly id: string | null;
  readonly position_id: string | null;
  readonly pool_address: string | null;
  readonly status: string | null;
  readonly tx_signature: string | null;
  readonly output_usd: number | null;
  readonly execution_cost_usd: number | null;
  readonly finalized_at: number | null;
  readonly created_at: number | null;
  readonly updated_at: number | null;
}

export interface TaxExportLedgerRows {
  readonly positions: readonly TaxExportPositionDbRow[];
  readonly events: readonly TaxExportEventDbRow[];
  readonly feeClaims: readonly TaxExportFeeClaimDbRow[];
  readonly settlementJobs: readonly TaxExportSettlementJobDbRow[];
}

export interface TaxExportLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedDoc = z.infer<typeof taxExportLedgerDocSchema>;
type ParsedPositionsRow = z.infer<typeof positionsRowSchema>;
type ParsedEventsRow = z.infer<typeof eventsRowSchema>;
type ParsedFeeClaimsRow = z.infer<typeof feeClaimsRowSchema>;
type ParsedSettlementJobsRow = z.infer<typeof settlementJobsRowSchema>;

function resolveBinary(deps: TaxExportLedgerKernelDeps): string | null {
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

function toPositionRow(row: ParsedPositionsRow, invalid: { ok: boolean }): TaxExportPositionDbRow {
  return {
    position_id: row.position_id,
    pool_address: row.pool_address,
    position_pubkey: row.position_pubkey,
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    timestamp: parseNumber(row.timestamp, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    paper_exited_at: parseNumber(row.paper_exited_at, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    realized_pnl_sol: parseNumber(row.realized_pnl_sol, invalid),
    entry_sol_price_usd: parseNumber(row.entry_sol_price_usd, invalid),
    entry_overhead_usd: parseNumber(row.entry_overhead_usd, invalid),
    cumulative_fees_claimed_usd: parseNumber(row.cumulative_fees_claimed_usd, invalid),
    cumulative_rewards_claimed_usd: parseNumber(row.cumulative_rewards_claimed_usd, invalid),
  };
}

function toEventRow(row: ParsedEventsRow, invalid: { ok: boolean }): TaxExportEventDbRow {
  return {
    id: row.id,
    pool_address: row.pool_address,
    position_pubkey: row.position_pubkey,
    position_id: row.position_id,
    event: row.event,
    value_usd: parseNumber(row.value_usd, invalid),
    fees_usd: parseNumber(row.fees_usd, invalid),
    value_sol: parseNumber(row.value_sol, invalid),
    fees_sol: parseNumber(row.fees_sol, invalid),
    sol_price_usd: parseNumber(row.sol_price_usd, invalid),
    metadata: row.metadata,
    created_at: parseNumber(row.created_at, invalid),
  };
}

function toFeeClaimRow(row: ParsedFeeClaimsRow, invalid: { ok: boolean }): TaxExportFeeClaimDbRow {
  return {
    id: row.id,
    pool_address: row.pool_address,
    position_pubkey: row.position_pubkey,
    net_fees_usd: parseNumber(row.net_fees_usd, invalid),
    sol_price_usd: parseNumber(row.sol_price_usd, invalid),
    tx_signature: row.tx_signature,
    fee_transfer_tx_signature: row.fee_transfer_tx_signature,
    created_at: parseNumber(row.created_at, invalid),
  };
}

function toSettlementJobRow(
  row: ParsedSettlementJobsRow,
  invalid: { ok: boolean },
): TaxExportSettlementJobDbRow {
  return {
    id: row.id,
    position_id: row.position_id,
    pool_address: row.pool_address,
    status: row.status,
    tx_signature: row.tx_signature,
    output_usd: parseNumber(row.output_usd, invalid),
    execution_cost_usd: parseNumber(row.execution_cost_usd, invalid),
    finalized_at: parseNumber(row.finalized_at, invalid),
    created_at: parseNumber(row.created_at, invalid),
    updated_at: parseNumber(row.updated_at, invalid),
  };
}

function parseDoc(text: string): ParsedDoc | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = taxExportLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toRows(doc: ParsedDoc): TaxExportLedgerRows | null {
  const invalid = { ok: true };
  const rows: TaxExportLedgerRows = {
    positions: doc.positions.map((row) => toPositionRow(row, invalid)),
    events: doc.events.map((row) => toEventRow(row, invalid)),
    feeClaims: doc.fee_claims.map((row) => toFeeClaimRow(row, invalid)),
    settlementJobs: doc.settlement_jobs.map((row) => toSettlementJobRow(row, invalid)),
  };
  if (!invalid.ok) {
    logger.debug(`[${FAMILY}] Blood row unparseable — using the TS ledger read`);
    return null;
  }
  return rows;
}

/**
 * Read the tax-export ledger rows through the Blood kernel. Returns null when
 * the kernel is unavailable or its document is malformed so the caller can
 * fall back to the TypeScript read.
 */
export function readTaxExportLedgerKernel(
  dbPath: string,
  deps: TaxExportLedgerKernelDeps = {},
): TaxExportLedgerRows | null {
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
  return toRows(doc);
}
