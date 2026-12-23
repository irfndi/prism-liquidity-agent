import type { Database } from "bun:sqlite";

/**
 * Durable "this close cannot be scored" attribution.
 *
 * `positions.realized_pnl_usd` stays NULL when the exit could not be priced
 * (`pricing: unresolved`), and nothing else on the row says whether that NULL
 * means "we lost the evidence" or "the work never ran". Every consumer has to
 * re-derive the answer, and a cheap `SUM(realized_pnl_usd)` silently drops the
 * row. `prism ledger-repair` already decides, per row, that chain evidence is
 * missing or insufficient (interim claim signatures, unknown pool mints,
 * unpriceable entry spend, empty reaps). This records that verdict as a
 * `PNL_UNSCORED` event so the state is auditable without re-fetching chain.
 *
 * A row is never marked while it still carries a realized figure: the insert is
 * guarded on `realized_pnl_usd IS NULL`, so a later repair that prices the row
 * keeps the event as history but nothing downstream reads it as live state.
 */

export interface UnscorableRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly reason: string;
}

export interface UnscorableSummary {
  readonly count: number;
  readonly byReason: Readonly<Record<string, number>>;
}

const SCORELESS_EVENT = "PNL_UNSCORED";

/**
 * Insert one `PNL_UNSCORED` event per still-unpriced row. Idempotent: a row that
 * already carries the event (or that has since been priced) is left untouched.
 * Returns the number of rows newly marked.
 */
export function markUnscorableCloses(
  db: Database,
  rows: ReadonlyArray<UnscorableRow>,
  now: number,
): number {
  if (rows.length === 0) return 0;
  const insert = db.prepare(
    `INSERT INTO position_events (
       id, pool_address, position_pubkey, position_id, event,
       value_usd, fees_usd, price, metadata, created_at
     )
     SELECT ?1, ?2, NULL, ?3, ?4, NULL, NULL, NULL, ?5, ?6
     WHERE EXISTS (
       SELECT 1 FROM positions p
       WHERE p.position_id = ?3
         AND p.closed_at IS NOT NULL
         AND p.realized_pnl_usd IS NULL
     )
       AND NOT EXISTS (
         SELECT 1 FROM position_events e
         WHERE e.position_id = ?3 AND e.event = ?4
       )`,
  );
  let marked = 0;
  const apply = db.transaction(() => {
    for (const row of rows) {
      const result = insert.run(
        `${SCORELESS_EVENT.toLowerCase()}:${row.positionId}`,
        row.poolAddress,
        row.positionId,
        SCORELESS_EVENT,
        JSON.stringify({ kind: "pnl-unscored", reason: row.reason, derivedAt: now }),
        now,
      );
      if (result.changes > 0) marked += 1;
    }
  });
  apply();
  return marked;
}

/** Rows already marked unscorable, tallied by reason (read-only). */
export function readUnscorableSummary(db: Database): UnscorableSummary {
  const rows = db
    .query<{ reason: string | null; n: number }, []>(
      `SELECT json_extract(metadata, '$.reason') AS reason, COUNT(*) AS n
       FROM position_events WHERE event = '${SCORELESS_EVENT}'
       GROUP BY 1`,
    )
    .all();
  const byReason: Record<string, number> = {};
  let count = 0;
  for (const row of rows) {
    const reason = row.reason ?? "unspecified";
    byReason[reason] = (byReason[reason] ?? 0) + row.n;
    count += row.n;
  }
  return { count, byReason };
}
