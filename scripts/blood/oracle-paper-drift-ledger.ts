// TypeScript oracle for the Blood read-only `paper-drift-ledger` subcommand
// (`native/blood/paper_drift_ledger.blood`): the single-profile ledger read
// behind `prism forensics --paper-drift` and the MCP `prism_paper_drift` tool.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// queries below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// (the SQLite alternate-form-2 flag emits the shortest text that round-trips
// every IEEE-754 double through JS `Number`), so the transport document
// compares byte-for-byte without depending on either side's float formatting.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const PAPER_DRIFT_POSITIONS_SQL = `SELECT
  p.position_id,
  p.pool_address,
  p.position_pubkey,
  p.token_x_symbol,
  p.token_y_symbol,
  CASE WHEN p.timestamp IS NULL THEN NULL ELSE printf('%!.17g', p.timestamp) END AS timestamp,
  CASE WHEN COALESCE(p.closed_at, p.paper_exited_at) IS NULL THEN NULL ELSE printf('%!.17g', COALESCE(p.closed_at, p.paper_exited_at)) END AS closed_at,
  CASE WHEN p.paper_exited_at IS NULL THEN NULL ELSE printf('%!.17g', p.paper_exited_at) END AS paper_exited_at,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.realized_pnl_sol IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_sol) END AS realized_pnl_sol,
  CASE WHEN p.cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd,
  CASE WHEN p.entry_overhead_usd IS NULL THEN NULL ELSE printf('%!.17g', p.entry_overhead_usd) END AS entry_overhead_usd
FROM positions p
WHERE p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL
ORDER BY COALESCE(p.closed_at, p.paper_exited_at) ASC, p.rowid ASC`;

export const PAPER_DRIFT_ENTER_DECISIONS_SQL = `SELECT
  pool_address,
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp,
  CASE WHEN executed IS NULL THEN NULL ELSE printf('%!.17g', executed) END AS executed
FROM audit
WHERE action = 'ENTER'
ORDER BY timestamp ASC, rowid ASC`;

export const PAPER_DRIFT_EVENT_COSTS_SQL = `SELECT e.position_id AS position_id, e.event AS event, e.metadata AS metadata
  FROM position_events e
 WHERE e.event IN ('ENTER', 'EXIT')
   AND e.position_id IN (
     SELECT p.position_id FROM positions p
      WHERE p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL
   )
 ORDER BY e.created_at ASC, e.rowid ASC`;

export const PAPER_DRIFT_SETTLEMENT_JOBS_SQL = `SELECT COALESCE(position_id, '') AS position_id, status,
  CASE WHEN execution_cost_usd IS NULL THEN NULL ELSE printf('%!.17g', execution_cost_usd) END AS execution_cost_usd
FROM settlement_jobs
ORDER BY rowid ASC`;

export const PAPER_DRIFT_DLMM_PRO_SQL = `SELECT position_id,
  pair_name,
  CASE WHEN closed_at IS NULL THEN NULL ELSE printf('%!.17g', closed_at) END AS closed_at,
  CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN entry_tvl_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_tvl_usd) END AS entry_tvl_usd
FROM dlmm_pro_paper_positions
WHERE closed_at IS NOT NULL
ORDER BY closed_at ASC, rowid ASC`;

const nullableText = z.string().nullable();

export const paperDriftPositionRowSchema = z.object({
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

export const paperDriftEnterDecisionRowSchema = z.object({
  pool_address: z.string(),
  timestamp: nullableText,
  executed: nullableText,
});

export const paperDriftEventCostRowSchema = z.object({
  position_id: z.string(),
  event: z.string(),
  metadata: nullableText,
});

export const paperDriftSettlementJobRowSchema = z.object({
  position_id: z.string(),
  status: z.string(),
  execution_cost_usd: nullableText,
});

export const paperDriftDlmmProRowSchema = z.object({
  position_id: z.string(),
  pair_name: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  entry_tvl_usd: nullableText,
});

export const paperDriftLedgerDocSchema = z.object({
  positions: z.array(paperDriftPositionRowSchema),
  enter_decisions: z.array(paperDriftEnterDecisionRowSchema),
  event_costs: z.array(paperDriftEventCostRowSchema),
  settlement_jobs: z.array(paperDriftSettlementJobRowSchema),
  dlmm_pro_positions: z.array(paperDriftDlmmProRowSchema),
});

export type PaperDriftPositionRow = z.infer<typeof paperDriftPositionRowSchema>;
export type PaperDriftEnterDecisionRow = z.infer<typeof paperDriftEnterDecisionRowSchema>;
export type PaperDriftEventCostRow = z.infer<typeof paperDriftEventCostRowSchema>;
export type PaperDriftSettlementJobRow = z.infer<typeof paperDriftSettlementJobRowSchema>;
export type PaperDriftDlmmProRow = z.infer<typeof paperDriftDlmmProRowSchema>;
export type PaperDriftLedgerDoc = z.infer<typeof paperDriftLedgerDocSchema>;

export function readPaperDriftLedgerDoc(dbPath: string): PaperDriftLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      positions: z
        .array(paperDriftPositionRowSchema)
        .parse(db.query(PAPER_DRIFT_POSITIONS_SQL).all()),
      enter_decisions: z
        .array(paperDriftEnterDecisionRowSchema)
        .parse(db.query(PAPER_DRIFT_ENTER_DECISIONS_SQL).all()),
      event_costs: z
        .array(paperDriftEventCostRowSchema)
        .parse(db.query(PAPER_DRIFT_EVENT_COSTS_SQL).all()),
      settlement_jobs: z
        .array(paperDriftSettlementJobRowSchema)
        .parse(db.query(PAPER_DRIFT_SETTLEMENT_JOBS_SQL).all()),
      dlmm_pro_positions: z
        .array(paperDriftDlmmProRowSchema)
        .parse(db.query(PAPER_DRIFT_DLMM_PRO_SQL).all()),
    };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalPaperDriftLedgerDocument(doc: PaperDriftLedgerDoc): string {
  return JSON.stringify({
    positions: doc.positions.map(sortedRow),
    enter_decisions: doc.enter_decisions.map(sortedRow),
    event_costs: doc.event_costs.map(sortedRow),
    settlement_jobs: doc.settlement_jobs.map(sortedRow),
    dlmm_pro_positions: doc.dlmm_pro_positions.map(sortedRow),
  });
}
