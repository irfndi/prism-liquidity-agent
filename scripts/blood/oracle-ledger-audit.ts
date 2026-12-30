// TypeScript oracle for the Blood read-only `ledger-audit` subcommand
// (`native/blood/ledger_audit.blood`): the closed-position ledger read behind
// `prism audit-pnl` / `prism audit-ledger`.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// query below; this oracle runs the same query through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// (17 significant digits round-trips every IEEE-754 double through JS
// `Number`), so the transport document compares byte-for-byte without
// depending on either side's float formatting.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const LEDGER_AUDIT_SQL = `SELECT
  p.position_id,
  CASE WHEN p.closed_at IS NULL THEN NULL ELSE printf('%!.17g', p.closed_at) END AS closed_at,
  p.position_pubkey,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.entry_overhead_usd IS NULL THEN NULL ELSE printf('%!.17g', p.entry_overhead_usd) END AS entry_overhead_usd,
  CASE WHEN p.realized_pnl_sol IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_sol) END AS realized_pnl_sol,
  CASE WHEN p.entry_sol_price_usd IS NULL THEN NULL ELSE printf('%!.17g', p.entry_sol_price_usd) END AS entry_sol_price_usd,
  CASE WHEN p.cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd,
  CASE WHEN p.cumulative_rewards_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_rewards_claimed_usd) END AS cumulative_rewards_claimed_usd,
  CASE WHEN p.cumulative_fees_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_sol) END AS cumulative_fees_claimed_sol,
  CASE WHEN p.cumulative_rewards_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_rewards_claimed_sol) END AS cumulative_rewards_claimed_sol,
  (SELECT CASE WHEN e.value_usd IS NULL THEN NULL ELSE printf('%!.17g', e.value_usd) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS withdrawn_usd,
  (SELECT CASE WHEN json_extract(e.metadata, '$.grossWithdrawnUsd') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.grossWithdrawnUsd')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS gross_withdrawn_usd,
  (SELECT CASE WHEN json_extract(e.metadata, '$.modeledCostsUsd') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.modeledCostsUsd')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS modeled_costs_usd,
  (SELECT CASE WHEN json_extract(e.metadata, '$.exitSolPriceUsd') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.exitSolPriceUsd')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS exit_sol_price_usd,
  (SELECT CASE WHEN json_extract(e.metadata, '$.settlementActualized.to') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.settlementActualized.to')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS actualized_to_usd,
  (SELECT CASE WHEN json_extract(e.metadata, '$.settlementActualized.toSol') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.settlementActualized.toSol')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS actualized_to_sol,
  (SELECT CASE WHEN json_extract(e.metadata, '$.fillVerified') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.fillVerified')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at LIMIT 1) AS entry_fill_verified,
  (SELECT json_extract(e.metadata, '$.kind')
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS exit_kind,
  (SELECT json_extract(e.metadata, '$.kind')
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at LIMIT 1) AS enter_kind,
  (SELECT CASE WHEN json_extract(e.metadata, '$.emptyReap') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.emptyReap')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS empty_reap,
  (SELECT CASE WHEN json_extract(e.metadata, '$.chainLedgerRepaired') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.chainLedgerRepaired')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at LIMIT 1) AS repaired_flag,
  (SELECT printf('%!.17g', COALESCE(SUM(e.fees_usd), 0))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fee_usd,
  (SELECT printf('%!.17g', COALESCE(SUM(e.fees_sol), 0))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fees_sol,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep'
      AND e.fees_sol IS NULL) AS sweep_fees_sol_missing,
  (SELECT printf('%!.17g', COALESCE(SUM(e.value_usd), 0))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS swept_reward_usd,
  (SELECT printf('%!.17g', COALESCE(SUM(e.value_sol), 0))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS sweep_reward_sol,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward'
      AND e.value_sol IS NULL) AS sweep_reward_sol_missing
FROM positions p
WHERE p.closed_at IS NOT NULL
ORDER BY p.rowid ASC`;

const nullableText = z.string().nullable();

export const ledgerAuditRowSchema = z.object({
  position_id: z.string(),
  closed_at: nullableText,
  position_pubkey: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  entry_overhead_usd: nullableText,
  realized_pnl_sol: nullableText,
  entry_sol_price_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  cumulative_rewards_claimed_usd: nullableText,
  cumulative_fees_claimed_sol: nullableText,
  cumulative_rewards_claimed_sol: nullableText,
  withdrawn_usd: nullableText,
  gross_withdrawn_usd: nullableText,
  modeled_costs_usd: nullableText,
  exit_sol_price_usd: nullableText,
  actualized_to_usd: nullableText,
  actualized_to_sol: nullableText,
  entry_fill_verified: nullableText,
  exit_kind: nullableText,
  enter_kind: nullableText,
  empty_reap: nullableText,
  repaired_flag: nullableText,
  sweep_fee_usd: nullableText,
  sweep_fees_sol: nullableText,
  sweep_fees_sol_missing: nullableText,
  swept_reward_usd: nullableText,
  sweep_reward_sol: nullableText,
  sweep_reward_sol_missing: nullableText,
});

export const ledgerAuditDocSchema = z.object({
  rows: z.array(ledgerAuditRowSchema),
});

export type LedgerAuditRow = z.infer<typeof ledgerAuditRowSchema>;
export type LedgerAuditDoc = z.infer<typeof ledgerAuditDocSchema>;

export function readLedgerAuditDoc(dbPath: string): LedgerAuditDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = z.array(ledgerAuditRowSchema).parse(db.query(LEDGER_AUDIT_SQL).all());
    return { rows };
  } finally {
    db.close();
  }
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalLedgerAuditDocument(doc: LedgerAuditDoc): string {
  return JSON.stringify({
    rows: doc.rows.map((row) =>
      Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ),
  });
}
