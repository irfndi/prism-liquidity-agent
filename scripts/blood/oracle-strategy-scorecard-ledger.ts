// TypeScript oracle for the Blood read-only `strategy-scorecard-ledger`
// subcommand (`native/blood/strategy_scorecard_ledger.blood`): the
// closed-position cohort ledger read behind `prism forensics --strategy-scorecard`.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// query below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// (17 significant digits round-trips every IEEE-754 double through JS `Number`),
// so the transport document compares without float formatting differences.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const STRATEGY_SCORECARD_POSITIONS_SQL = `SELECT
  p.position_id,
  p.pool_address,
  CASE WHEN p.timestamp IS NULL THEN NULL ELSE printf('%!.17g', p.timestamp) END AS timestamp,
  CASE WHEN COALESCE(p.closed_at, p.paper_exited_at) IS NULL THEN NULL ELSE printf('%!.17g', COALESCE(p.closed_at, p.paper_exited_at)) END AS closed_at,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd,
  CASE WHEN p.entry_overhead_usd IS NULL THEN NULL ELSE printf('%!.17g', p.entry_overhead_usd) END AS entry_overhead_usd,
  CASE WHEN p.cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd,
  p.token_x_symbol,
  p.token_y_symbol,
  p.position_mode,
  (SELECT json_extract(e.metadata, '$.marketStage')
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS market_stage,
  (SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
     FROM position_events e
     LEFT JOIN position_events e2
       ON e2.position_id = e.position_id AND e2.event = 'ENTER'
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS provenance_kind,
  (SELECT CASE WHEN json_extract(e.metadata, '$.emptyReap') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.emptyReap')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS empty_reap,
  (SELECT CASE WHEN json_extract(e.metadata, '$.fillVerified') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.fillVerified')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'ENTER'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS entry_fill_verified,
  (SELECT CASE WHEN json_extract(e.metadata, '$.chainLedgerRepaired') IS NULL THEN NULL ELSE printf('%!.17g', json_extract(e.metadata, '$.chainLedgerRepaired')) END
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS repaired_flag,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'COMPOUND') AS compound_events,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'fee_accumulation'
      AND COALESCE(json_extract(e.metadata, '$.destination'), '') <> 'accumulate-quote') AS sol_conversion_events,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'fee_accumulation'
      AND json_extract(e.metadata, '$.destination') = 'accumulate-quote') AS quote_conversion_events,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND (json_extract(e.metadata, '$.kind') IS NULL OR json_extract(e.metadata, '$.kind') = 'periodic_claim')) AS periodic_claim_events,
  (SELECT printf('%!.17g', COUNT(*))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
      AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS exit_sweep_events,
  (SELECT COALESCE(
      NULLIF(json_extract(e.metadata, '$.exitReason'), ''),
      NULLIF(json_extract(e.metadata, '$.reasoning'), ''),
      NULLIF(json_extract(e.metadata, '$.reason'), ''))
     FROM position_events e
    WHERE e.position_id = p.position_id AND e.event = 'EXIT'
    ORDER BY e.created_at, e.rowid LIMIT 1) AS exit_reason
FROM positions p
WHERE p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL
ORDER BY p.rowid ASC`;

const nullableText = z.string().nullable();

export const strategyScorecardPositionRowSchema = z.object({
  position_id: z.string(),
  pool_address: nullableText,
  timestamp: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  deposited_usd: nullableText,
  entry_overhead_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  token_x_symbol: nullableText,
  token_y_symbol: nullableText,
  position_mode: nullableText,
  market_stage: nullableText,
  provenance_kind: nullableText,
  empty_reap: nullableText,
  entry_fill_verified: nullableText,
  repaired_flag: nullableText,
  compound_events: nullableText,
  sol_conversion_events: nullableText,
  quote_conversion_events: nullableText,
  periodic_claim_events: nullableText,
  exit_sweep_events: nullableText,
  exit_reason: nullableText,
});

export const strategyScorecardLedgerDocSchema = z.object({
  positions: z.array(strategyScorecardPositionRowSchema),
});

export type StrategyScorecardPositionRow = z.infer<typeof strategyScorecardPositionRowSchema>;
export type StrategyScorecardLedgerDoc = z.infer<typeof strategyScorecardLedgerDocSchema>;

export function readStrategyScorecardLedgerDoc(dbPath: string): StrategyScorecardLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const positions = z
      .array(strategyScorecardPositionRowSchema)
      .parse(db.query(STRATEGY_SCORECARD_POSITIONS_SQL).all());
    return { positions };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalStrategyScorecardLedgerDocument(doc: StrategyScorecardLedgerDoc): string {
  return JSON.stringify({
    positions: doc.positions.map(sortedRow),
  });
}
