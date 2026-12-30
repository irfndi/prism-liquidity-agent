// TypeScript oracle for the read-only SQLite ledger parity prototype
// (`native/blood/ledger_parity.blood`).
//
// Runs the same four ledger aggregate queries against the fixture database with
// bun:sqlite (read-only) and returns the canonical document the Blood binary
// must produce. All money fields are integer micro-dollars (rounded in SQL) so
// the comparison is byte-for-byte without floating-point formatting drift.
import { Database } from "bun:sqlite";
import { z } from "zod";

const closedRealizedSchema = z.object({
  closed_positions: z.number(),
  priced_usd_positions: z.number(),
  realized_pnl_usd_micro: z.number(),
  wins_usd_micro: z.number(),
  losses_usd_micro: z.number(),
  priced_sol_positions: z.number(),
  realized_pnl_sol_micro: z.number(),
});

const statusCountSchema = z.object({
  status: z.string(),
  n: z.number(),
});

const eventAuditDriftSchema = z.object({
  closed_positions: z.number(),
  missing_exit_event: z.number(),
  missing_exit_audit: z.number(),
  exit_without_modeled_costs: z.number(),
  exit_with_gross_withdrawn: z.number(),
});

const feeStatusCountSchema = z.object({
  status: z.string(),
  n: z.number(),
  estimated_usd_micro: z.number(),
  oldest_created_at: z.number(),
});

const feeConversionSchema = z.object({
  by_status: z.array(feeStatusCountSchema),
  due_count: z.number(),
});

export const ledgerParityDocSchema = z.object({
  closed_realized: closedRealizedSchema,
  settlement_status: z.array(statusCountSchema),
  event_audit_drift: eventAuditDriftSchema,
  fee_conversion: feeConversionSchema,
});

export type LedgerParityDoc = z.infer<typeof ledgerParityDocSchema>;

const closedRowSchema = z.object({
  closed_positions: z.number(),
  priced_usd_positions: z.number(),
  realized_pnl_usd_micro: z.number(),
  wins_usd_micro: z.number(),
  losses_usd_micro: z.number(),
  priced_sol_positions: z.number(),
  realized_pnl_sol_micro: z.number(),
});

const settlementRowSchema = z.object({
  status: z.string(),
  n: z.number(),
});

const driftRowSchema = z.object({
  closed_positions: z.number(),
  missing_exit_event: z.number(),
  missing_exit_audit: z.number(),
  exit_without_modeled_costs: z.number(),
  exit_with_gross_withdrawn: z.number(),
});

const feeRowSchema = z.object({
  status: z.string(),
  n: z.number(),
  estimated_usd_micro: z.number(),
  oldest_created_at: z.number(),
});

const dueRowSchema = z.object({ n: z.number() });

const CLOSED_REALIZED_SQL = `SELECT
  COUNT(*) AS closed_positions,
  COALESCE(SUM(CASE WHEN realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308 THEN 1 ELSE 0 END), 0) AS priced_usd_positions,
  CAST(ROUND(COALESCE(SUM(CASE WHEN realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308 THEN realized_pnl_usd ELSE 0 END), 0) * 1000000) AS INTEGER) AS realized_pnl_usd_micro,
  CAST(ROUND(COALESCE(SUM(CASE WHEN realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308 AND realized_pnl_usd > 0 THEN realized_pnl_usd ELSE 0 END), 0) * 1000000) AS INTEGER) AS wins_usd_micro,
  CAST(ROUND(COALESCE(SUM(CASE WHEN realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308 AND realized_pnl_usd < 0 THEN realized_pnl_usd ELSE 0 END), 0) * 1000000) AS INTEGER) AS losses_usd_micro,
  COALESCE(SUM(CASE WHEN realized_pnl_sol IS NOT NULL AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308 THEN 1 ELSE 0 END), 0) AS priced_sol_positions,
  CAST(ROUND(COALESCE(SUM(CASE WHEN realized_pnl_sol IS NOT NULL AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308 THEN realized_pnl_sol ELSE 0 END), 0) * 1000000) AS INTEGER) AS realized_pnl_sol_micro
FROM positions
WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL`;

const SETTLEMENT_STATUS_SQL = `SELECT status, COUNT(*) AS n
FROM settlement_jobs
GROUP BY status
ORDER BY status ASC`;

const EVENT_AUDIT_DRIFT_SQL = `SELECT
  COUNT(*) AS closed_positions,
  COALESCE(SUM(CASE WHEN e.position_id IS NULL THEN 1 ELSE 0 END), 0) AS missing_exit_event,
  COALESCE(SUM(CASE WHEN a.position_id IS NULL THEN 1 ELSE 0 END), 0) AS missing_exit_audit,
  COALESCE(SUM(CASE WHEN e.position_id IS NOT NULL AND json_extract(e.metadata, '$.modeledCostsUsd') IS NULL THEN 1 ELSE 0 END), 0) AS exit_without_modeled_costs,
  COALESCE(SUM(CASE WHEN e.position_id IS NOT NULL AND json_extract(e.metadata, '$.grossWithdrawnUsd') IS NOT NULL THEN 1 ELSE 0 END), 0) AS exit_with_gross_withdrawn
FROM positions p
LEFT JOIN position_events e ON e.position_id = p.position_id AND e.event = 'EXIT'
LEFT JOIN (SELECT DISTINCT position_id FROM audit WHERE action = 'EXIT') a ON a.position_id = p.position_id
WHERE COALESCE(p.closed_at, p.paper_exited_at) IS NOT NULL`;

const FEE_STATUS_SQL = `SELECT status, COUNT(*) AS n,
  CAST(ROUND(COALESCE(SUM(CASE WHEN estimated_usd IS NOT NULL AND estimated_usd > -1e308 AND estimated_usd < 1e308 THEN estimated_usd ELSE 0 END), 0) * 1000000) AS INTEGER) AS estimated_usd_micro,
  COALESCE(MIN(created_at), 0) AS oldest_created_at
FROM fee_conversion_pending
GROUP BY status
ORDER BY status ASC`;

const FEE_DUE_SQL = `SELECT COUNT(*) AS n
FROM fee_conversion_pending
WHERE status IN ('pending', 'partial') AND next_retry_at <= 1700000700000
  AND (claim_owner IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= 1700000700000)`;

export function readLedgerParity(dbPath: string): LedgerParityDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const closed = closedRowSchema.parse(db.query(CLOSED_REALIZED_SQL).get());
    const settlement = z
      .array(settlementRowSchema)
      .parse(db.query(SETTLEMENT_STATUS_SQL).all())
      .map((row) => ({ status: row.status, n: row.n }));
    const drift = driftRowSchema.parse(db.query(EVENT_AUDIT_DRIFT_SQL).get());
    const feeByStatus = z
      .array(feeRowSchema)
      .parse(db.query(FEE_STATUS_SQL).all())
      .map((row) => ({
        status: row.status,
        n: row.n,
        estimated_usd_micro: row.estimated_usd_micro,
        oldest_created_at: row.oldest_created_at,
      }));
    const due = dueRowSchema.parse(db.query(FEE_DUE_SQL).get());
    return {
      closed_realized: closed,
      settlement_status: settlement,
      event_audit_drift: drift,
      fee_conversion: { by_status: feeByStatus, due_count: due.n },
    };
  } finally {
    db.close();
  }
}

/** Canonical JSON sections (alphabetical keys) for byte-for-byte comparison. */
export function canonicalLedgerSections(
  doc: LedgerParityDoc,
): ReadonlyArray<readonly [string, string]> {
  const closed = doc.closed_realized;
  const drift = doc.event_audit_drift;
  const fee = doc.fee_conversion;
  return [
    [
      "closed_realized",
      JSON.stringify({
        closed_positions: closed.closed_positions,
        losses_usd_micro: closed.losses_usd_micro,
        priced_sol_positions: closed.priced_sol_positions,
        priced_usd_positions: closed.priced_usd_positions,
        realized_pnl_sol_micro: closed.realized_pnl_sol_micro,
        realized_pnl_usd_micro: closed.realized_pnl_usd_micro,
        wins_usd_micro: closed.wins_usd_micro,
      }),
    ],
    [
      "event_audit_drift",
      JSON.stringify({
        closed_positions: drift.closed_positions,
        exit_with_gross_withdrawn: drift.exit_with_gross_withdrawn,
        exit_without_modeled_costs: drift.exit_without_modeled_costs,
        missing_exit_audit: drift.missing_exit_audit,
        missing_exit_event: drift.missing_exit_event,
      }),
    ],
    [
      "fee_conversion",
      JSON.stringify({
        by_status: fee.by_status.map((row) => ({
          estimated_usd_micro: row.estimated_usd_micro,
          n: row.n,
          oldest_created_at: row.oldest_created_at,
          status: row.status,
        })),
        due_count: fee.due_count,
      }),
    ],
    [
      "settlement_status",
      JSON.stringify(doc.settlement_status.map((row) => ({ n: row.n, status: row.status }))),
    ],
  ];
}

export function canonicalLedgerDocument(doc: LedgerParityDoc): string {
  return `{${canonicalLedgerSections(doc)
    .map(([key, value]) => `${JSON.stringify(key)}:${value}`)
    .join(",")}}`;
}
