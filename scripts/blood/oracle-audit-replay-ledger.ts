// TypeScript oracle for the Blood read-only `audit-replay-ledger` subcommand
// (`native/blood/audit_replay_ledger.blood`): the closed-position ledger read
// behind `prism audit-replay`.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// query below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// (the SQLite alternate-form-2 flag emits the shortest text that round-trips every IEEE-754 double through JS `Number`),
// so the transport document compares byte-for-byte without depending on either
// side's float formatting.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const AUDIT_REPLAY_POSITIONS_SQL = `SELECT
  p.position_id,
  p.position_pubkey,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd,
  CASE WHEN p.closed_at IS NULL THEN NULL ELSE printf('%!.17g', p.closed_at) END AS closed_at_ms,
  CASE WHEN p.paper_exited_at IS NULL THEN NULL ELSE printf('%!.17g', p.paper_exited_at) END AS paper_exited_at,
  (SELECT CASE WHEN e.value_usd IS NULL THEN NULL ELSE printf('%!.17g', e.value_usd) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS exit_value_usd,
  (SELECT e.metadata
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS exit_metadata
FROM positions p
WHERE p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL
ORDER BY COALESCE(p.closed_at, p.paper_exited_at) DESC, p.rowid ASC`;

const nullableText = z.string().nullable();

export const auditReplayPositionRowSchema = z.object({
  position_id: z.string(),
  position_pubkey: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  closed_at_ms: nullableText,
  paper_exited_at: nullableText,
  exit_value_usd: nullableText,
  exit_metadata: nullableText,
});

export const auditReplayLedgerDocSchema = z.object({
  positions: z.array(auditReplayPositionRowSchema),
});

export type AuditReplayPositionRow = z.infer<typeof auditReplayPositionRowSchema>;
export type AuditReplayLedgerDoc = z.infer<typeof auditReplayLedgerDocSchema>;

export function readAuditReplayLedgerDoc(dbPath: string): AuditReplayLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const positions = z
      .array(auditReplayPositionRowSchema)
      .parse(db.query(AUDIT_REPLAY_POSITIONS_SQL).all());
    return { positions };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalAuditReplayLedgerDocument(doc: AuditReplayLedgerDoc): string {
  return JSON.stringify({ positions: doc.positions.map(sortedRow) });
}
