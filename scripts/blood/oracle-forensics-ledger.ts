// TypeScript oracle for the Blood read-only `forensics-ledger` subcommand
// (`native/blood/forensics_ledger.blood`): the audit-row and closed-position
// ledger read behind `prism forensics`.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// queries below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// (17 significant digits round-trips every IEEE-754 double through JS `Number`),
// so the transport document compares byte-for-byte without depending on either
// side's float formatting.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const FORENSICS_AUDIT_SQL = `SELECT
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp,
  pool_address,
  action,
  reasoning,
  CASE WHEN executed IS NULL THEN NULL ELSE printf('%!.17g', executed) END AS executed,
  risk_result_json,
  rule_ids_json,
  policy_version,
  position_id
FROM audit
ORDER BY timestamp DESC`;

export const FORENSICS_POSITIONS_SQL = `SELECT
  p.position_id,
  p.pool_address,
  CASE WHEN p.timestamp IS NULL THEN NULL ELSE printf('%!.17g', p.timestamp) END AS timestamp,
  CASE WHEN p.closed_at IS NULL THEN NULL ELSE printf('%!.17g', p.closed_at) END AS closed_at,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.realized_pnl_sol IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_sol) END AS realized_pnl_sol,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd,
  p.token_x_symbol,
  p.token_y_symbol,
  p.position_mode,
  (SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
     FROM position_events e
     LEFT JOIN position_events e2
       ON e2.position_id = e.position_id AND e2.event = 'ENTER'
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS provenance_kind,
  (SELECT CASE WHEN json_extract(e.metadata, '$.emptyReap') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.emptyReap')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS empty_reap,
  (SELECT CASE WHEN json_extract(e.metadata, '$.fillVerified') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.fillVerified')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at LIMIT 1) AS entry_fill_verified,
  (SELECT CASE WHEN json_extract(e.metadata, '$.chainLedgerRepaired') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.chainLedgerRepaired')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS repaired_flag,
  (SELECT json_extract(e.metadata, '$.marketStage')
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at LIMIT 1) AS market_stage
FROM positions p
WHERE p.closed_at IS NOT NULL
ORDER BY p.rowid ASC`;

const nullableText = z.string().nullable();

export const forensicsAuditRowSchema = z.object({
  timestamp: nullableText,
  pool_address: nullableText,
  action: nullableText,
  reasoning: nullableText,
  executed: nullableText,
  risk_result_json: nullableText,
  rule_ids_json: nullableText,
  policy_version: nullableText,
  position_id: nullableText,
});

export const forensicsPositionRowSchema = z.object({
  position_id: z.string(),
  pool_address: nullableText,
  timestamp: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  realized_pnl_sol: nullableText,
  deposited_usd: nullableText,
  token_x_symbol: nullableText,
  token_y_symbol: nullableText,
  position_mode: nullableText,
  provenance_kind: nullableText,
  empty_reap: nullableText,
  entry_fill_verified: nullableText,
  repaired_flag: nullableText,
  market_stage: nullableText,
});

export const forensicsLedgerDocSchema = z.object({
  audit: z.array(forensicsAuditRowSchema),
  positions: z.array(forensicsPositionRowSchema),
});

export type ForensicsAuditRow = z.infer<typeof forensicsAuditRowSchema>;
export type ForensicsPositionRow = z.infer<typeof forensicsPositionRowSchema>;
export type ForensicsLedgerDoc = z.infer<typeof forensicsLedgerDocSchema>;

export function readForensicsLedgerDoc(dbPath: string): ForensicsLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const audit = z.array(forensicsAuditRowSchema).parse(db.query(FORENSICS_AUDIT_SQL).all());
    const positions = z
      .array(forensicsPositionRowSchema)
      .parse(db.query(FORENSICS_POSITIONS_SQL).all());
    return { audit, positions };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalForensicsLedgerDocument(doc: ForensicsLedgerDoc): string {
  return JSON.stringify({
    audit: doc.audit.map(sortedRow),
    positions: doc.positions.map(sortedRow),
  });
}
