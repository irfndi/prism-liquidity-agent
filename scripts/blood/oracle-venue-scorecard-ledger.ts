// TypeScript oracle for the Blood read-only `venue-scorecard-ledger` and
// `venue-scorecard-damm-ledger` subcommands
// (`native/blood/venue_scorecard_ledger.blood`): the paper-book and offline
// DAMM v2 recorder ledger reads behind `prism forensics --venue-scorecard`.
//
// Blood opens the database reader-only through `bsqlite` and runs the same
// queries; this oracle runs them through `bun:sqlite` over the same database.
// Every numeric cell is projected with `printf('%!.17g', ...)` (17 significant
// digits round-trips every IEEE-754 double through JS `Number`), so the
// transport documents compare without float formatting differences.
import { Database } from "bun:sqlite";
import { z } from "zod";

const nullableText = z.string().nullable();

const bookRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  fees_usd: nullableText,
  deposited_usd: nullableText,
});

export const venueScorecardLedgerDocSchema = z.object({
  classic: z.array(bookRowSchema),
  dlmm_pro: z.array(bookRowSchema),
  raydium: z.array(bookRowSchema),
  orca: z.array(bookRowSchema),
});

const dammPoolRowSchema = z.object({
  address: nullableText,
  created_at_ms: nullableText,
  dex_liquidity_usd: nullableText,
  fee_rate_ppm: nullableText,
});

const dammBarRowSchema = z.object({
  pool: nullableText,
  ts_sec: nullableText,
  close: nullableText,
  volume_usd: nullableText,
  fees_usd: nullableText,
});

export const venueScorecardDammLedgerDocSchema = z.object({
  pools: z.array(dammPoolRowSchema),
  bars: z.array(dammBarRowSchema),
});

export type VenueScorecardLedgerDoc = z.infer<typeof venueScorecardLedgerDocSchema>;
export type VenueScorecardDammLedgerDoc = z.infer<typeof venueScorecardDammLedgerDocSchema>;

type BookRow = z.infer<typeof bookRowSchema>;

const CLASSIC_SQL = `SELECT CAST(p.position_id AS TEXT) AS position_id,
  CASE WHEN p.timestamp IS NULL THEN NULL ELSE printf('%!.17g', p.timestamp) END AS opened_at,
  CASE WHEN COALESCE(p.closed_at, p.paper_exited_at) IS NULL THEN NULL ELSE printf('%!.17g', COALESCE(p.closed_at, p.paper_exited_at)) END AS closed_at,
  CASE WHEN p.realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', p.realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN p.cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', p.cumulative_fees_claimed_usd) END AS fees_usd,
  CASE WHEN p.deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', p.deposited_usd) END AS deposited_usd
FROM positions p
WHERE (p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL)
  AND (p.position_id LIKE 'paper-%' OR p.paper_exited_at IS NOT NULL)
ORDER BY p.rowid ASC`;

function venueTableSql(table: string): string {
  return `SELECT CAST(position_id AS TEXT) AS position_id,
  CASE WHEN opened_at IS NULL THEN NULL ELSE printf('%!.17g', opened_at) END AS opened_at,
  CASE WHEN closed_at IS NULL THEN NULL ELSE printf('%!.17g', closed_at) END AS closed_at,
  CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN cumulative_fees_usd IS NULL THEN NULL ELSE printf('%!.17g', cumulative_fees_usd) END AS fees_usd,
  CASE WHEN deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', deposited_usd) END AS deposited_usd
FROM ${table}
WHERE closed_at IS NOT NULL
ORDER BY rowid ASC`;
}

interface NameRow {
  readonly name: string | null;
}

function tableNames(db: Database): string[] {
  // SAFETY: the SELECT projects sqlite_master.name as TEXT, matching NameRow.
  const rows = db
    .query("SELECT CAST(name AS TEXT) AS name FROM sqlite_master WHERE type = 'table'")
    .all() as NameRow[];
  return rows.flatMap((row) => (row.name === null ? [] : [row.name]));
}

function columnNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as NameRow[];
  return rows.flatMap((row) => (row.name === null ? [] : [row.name]));
}

function readBookRows(db: Database, sql: string): BookRow[] {
  return z.array(bookRowSchema).parse(db.query(sql).all());
}

export function readVenueScorecardLedgerDoc(dbPath: string): VenueScorecardLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = new Set(tableNames(db));
    const classic =
      tables.has("positions") &&
      columnNames(db, "positions").includes("closed_at") &&
      columnNames(db, "positions").includes("paper_exited_at")
        ? readBookRows(db, CLASSIC_SQL)
        : [];
    const readVenue = (table: string): BookRow[] =>
      tables.has(table) ? readBookRows(db, venueTableSql(table)) : [];
    return {
      classic,
      dlmm_pro: readVenue("dlmm_pro_paper_positions"),
      raydium: readVenue("raydium_paper_positions"),
      orca: readVenue("orca_paper_positions"),
    };
  } finally {
    db.close();
  }
}

export function readVenueScorecardDammLedgerDoc(dbPath: string): VenueScorecardDammLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const poolColumns = columnNames(db, "pools");
    const barColumns = columnNames(db, "bars");
    const feeRateExpr = poolColumns.includes("fee_rate_ppm")
      ? "CASE WHEN fee_rate_ppm IS NULL THEN NULL ELSE printf('%!.17g', fee_rate_ppm) END AS fee_rate_ppm"
      : "NULL AS fee_rate_ppm";
    const barFeeExpr = barColumns.includes("fees_usd")
      ? "CASE WHEN fees_usd IS NULL THEN NULL ELSE printf('%!.17g', fees_usd) END AS fees_usd"
      : "NULL AS fees_usd";
    const pools = z.array(dammPoolRowSchema).parse(
      db
        .query(
          `SELECT CAST(address AS TEXT) AS address,
  CASE WHEN created_at_ms IS NULL THEN NULL ELSE printf('%!.17g', created_at_ms) END AS created_at_ms,
  CASE WHEN dex_liquidity_usd IS NULL THEN NULL ELSE printf('%!.17g', dex_liquidity_usd) END AS dex_liquidity_usd,
  ${feeRateExpr}
FROM pools ORDER BY address ASC`,
        )
        .all(),
    );
    const bars = z.array(dammBarRowSchema).parse(
      db
        .query(
          `SELECT CAST(pool AS TEXT) AS pool,
  CASE WHEN ts_sec IS NULL THEN NULL ELSE printf('%!.17g', ts_sec) END AS ts_sec,
  CASE WHEN close IS NULL THEN NULL ELSE printf('%!.17g', close) END AS close,
  CASE WHEN volume_usd IS NULL THEN NULL ELSE printf('%!.17g', volume_usd) END AS volume_usd,
  ${barFeeExpr}
FROM bars ORDER BY pool ASC, ts_sec ASC`,
        )
        .all(),
    );
    return { pools, bars };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalVenueScorecardLedgerDocument(doc: VenueScorecardLedgerDoc): string {
  return JSON.stringify({
    classic: doc.classic.map(sortedRow),
    dlmm_pro: doc.dlmm_pro.map(sortedRow),
    raydium: doc.raydium.map(sortedRow),
    orca: doc.orca.map(sortedRow),
  });
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalVenueScorecardDammLedgerDocument(
  doc: VenueScorecardDammLedgerDoc,
): string {
  return JSON.stringify({
    pools: doc.pools.map(sortedRow),
    bars: doc.bars.map(sortedRow),
  });
}
