// TypeScript oracle for the Blood read-only `epoch-attribution-ledger`
// subcommand (`native/blood/epoch_attribution_ledger.blood`): the raw
// config_history / deploy_epoch metadata values, closed positions and EXIT
// audit rows behind `prism forensics --epoch-attribution`.
//
// Blood opens the database reader-only through `bsqlite` and runs the same
// prefix-range metadata reads and schema-aware ledger queries; this oracle
// runs them through `bun:sqlite` over the same database. Every numeric cell is
// projected with `printf('%!.17g', ...)` (17 significant digits round-trips
// every IEEE-754 double through JS `Number`), so the transport documents
// compare without float formatting differences.
import { Database } from "bun:sqlite";
import { z } from "zod";

const nullableText = z.string().nullable();

export const epochAttributionPositionRowSchema = z.object({
  position_id: nullableText,
  pool_address: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
});

export const epochAttributionAuditRowSchema = z.object({
  position_id: nullableText,
  action: nullableText,
  reasoning: nullableText,
  timestamp: nullableText,
  executed: nullableText,
});

export const epochAttributionLedgerDocSchema = z.object({
  deploy_epochs: z.array(z.string()),
  config_history: z.array(z.string()),
  positions: z.array(epochAttributionPositionRowSchema),
  audit: z.array(epochAttributionAuditRowSchema),
});

const metadataSqlRowSchema = z.object({
  key: nullableText,
  value: nullableText,
});

export type EpochAttributionLedgerDoc = z.infer<typeof epochAttributionLedgerDocSchema>;
type PositionRow = z.infer<typeof epochAttributionPositionRowSchema>;
type AuditRow = z.infer<typeof epochAttributionAuditRowSchema>;

const DEPLOY_PREFIX = "deploy_epoch:";
const DEPLOY_UPPER = "deploy_epoch;";
const CONFIG_PREFIX = "config_history:";
const CONFIG_UPPER = "config_history;";

const nameRowSchema = z.object({ name: nullableText });

function tableNames(db: Database): string[] {
  const rows = z
    .array(nameRowSchema)
    .parse(
      db.query("SELECT CAST(name AS TEXT) AS name FROM sqlite_master WHERE type = 'table'").all(),
    );
  return rows.flatMap((row) => (row.name === null ? [] : [row.name]));
}

function columnNames(db: Database, table: string): string[] {
  const rows = z.array(nameRowSchema).parse(db.query(`PRAGMA table_info(${table})`).all());
  return rows.flatMap((row) => (row.name === null ? [] : [row.name]));
}

function hasColumn(columns: ReadonlyArray<string>, name: string): boolean {
  return columns.includes(name);
}

function printfColumn(column: string, alias: string): string {
  return `CASE WHEN ${column} IS NULL THEN NULL ELSE printf('%!.17g', ${column}) END AS ${alias}`;
}

function readMetadataValues(
  db: Database,
  tables: Set<string>,
  prefix: string,
  upper: string,
): string[] {
  if (!tables.has("metadata")) return [];
  const columns = columnNames(db, "metadata");
  if (!hasColumn(columns, "key") || !hasColumn(columns, "value")) return [];
  const rows = z
    .array(metadataSqlRowSchema)
    .parse(
      db
        .query(
          "SELECT CAST(key AS TEXT) AS key, value FROM metadata WHERE key >= ? AND key < ? ORDER BY key ASC",
        )
        .all(prefix, upper),
    );
  return rows
    .filter((row) => row.key === null || row.key.startsWith(prefix))
    .map((row) => row.value ?? "");
}

interface ClosedColumn {
  readonly expr: string;
  readonly where: string;
}

function closedColumn(hasClosed: boolean, hasPaper: boolean): ClosedColumn | null {
  if (hasClosed && hasPaper) {
    return {
      expr: "COALESCE(p.closed_at, p.paper_exited_at)",
      where: "(p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL)",
    };
  }
  if (hasClosed) return { expr: "p.closed_at", where: "p.closed_at IS NOT NULL" };
  if (hasPaper) return { expr: "p.paper_exited_at", where: "p.paper_exited_at IS NOT NULL" };
  return null;
}

function positionOrderBy(columns: ReadonlyArray<string>, closedExpr: string): string {
  if (hasColumn(columns, "timestamp")) {
    return `${closedExpr} ASC, p.timestamp ASC, p.rowid ASC`;
  }
  return `${closedExpr} ASC`;
}

function positionSql(columns: ReadonlyArray<string>, closed: ClosedColumn): string {
  const closedAt = `CASE WHEN ${closed.expr} IS NULL THEN NULL ELSE printf('%!.17g', ${closed.expr}) END AS closed_at`;
  const realized = hasColumn(columns, "realized_pnl_usd")
    ? printfColumn("p.realized_pnl_usd", "realized_pnl_usd")
    : "NULL AS realized_pnl_usd";
  const fees = hasColumn(columns, "cumulative_fees_claimed_usd")
    ? printfColumn("p.cumulative_fees_claimed_usd", "cumulative_fees_claimed_usd")
    : "NULL AS cumulative_fees_claimed_usd";
  return `SELECT CAST(p.position_id AS TEXT) AS position_id,
  CAST(p.pool_address AS TEXT) AS pool_address,
  ${closedAt},
  ${realized},
  ${fees}
FROM positions p
WHERE ${closed.where}
ORDER BY ${positionOrderBy(columns, closed.expr)}`;
}

function readPositionRows(db: Database, tables: Set<string>): PositionRow[] {
  if (!tables.has("positions")) return [];
  const columns = columnNames(db, "positions");
  if (!hasColumn(columns, "position_id") || !hasColumn(columns, "pool_address")) return [];
  const closed = closedColumn(
    hasColumn(columns, "closed_at"),
    hasColumn(columns, "paper_exited_at"),
  );
  if (closed === null) return [];
  return z
    .array(epochAttributionPositionRowSchema)
    .parse(db.query(positionSql(columns, closed)).all());
}

function auditColumnExprs(columns: ReadonlyArray<string>): string {
  const reasoning = hasColumn(columns, "reasoning")
    ? "CAST(reasoning AS TEXT) AS reasoning"
    : "NULL AS reasoning";
  const timestamp = hasColumn(columns, "timestamp")
    ? printfColumn("timestamp", "timestamp")
    : "NULL AS timestamp";
  const executed = hasColumn(columns, "executed")
    ? printfColumn("executed", "executed")
    : "NULL AS executed";
  return `${reasoning},\n  ${timestamp},\n  ${executed}`;
}

function closedPositionIds(positions: ReadonlyArray<PositionRow>): Set<string> {
  const ids = new Set<string>();
  for (const position of positions) {
    if (position.position_id !== null && position.position_id.length > 0) {
      ids.add(position.position_id);
    }
  }
  return ids;
}

function readAuditRows(
  db: Database,
  tables: Set<string>,
  positions: ReadonlyArray<PositionRow>,
): AuditRow[] {
  const ids = closedPositionIds(positions);
  if (ids.size === 0 || !tables.has("audit")) return [];
  const columns = columnNames(db, "audit");
  if (!hasColumn(columns, "action") || !hasColumn(columns, "position_id")) return [];
  const sql = `SELECT CAST(position_id AS TEXT) AS position_id, CAST(action AS TEXT) AS action,
  ${auditColumnExprs(columns)}
FROM audit
WHERE action = 'EXIT'
ORDER BY rowid ASC`;
  const rows = z.array(epochAttributionAuditRowSchema).parse(db.query(sql).all());
  return rows.filter((row) => row.position_id !== null && ids.has(row.position_id));
}

export function readEpochAttributionLedgerDoc(dbPath: string): EpochAttributionLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = new Set(tableNames(db));
    const deployEpochs = readMetadataValues(db, tables, DEPLOY_PREFIX, DEPLOY_UPPER);
    const configHistory = readMetadataValues(db, tables, CONFIG_PREFIX, CONFIG_UPPER);
    const positions = readPositionRows(db, tables);
    const audit = readAuditRows(db, tables, positions);
    return {
      deploy_epochs: deployEpochs,
      config_history: configHistory,
      positions,
      audit,
    };
  } finally {
    db.close();
  }
}

function sortedRow(row: Record<string, string | null>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Canonical JSON text (sorted row keys, no whitespace) for byte comparison. */
export function canonicalEpochAttributionLedgerDocument(doc: EpochAttributionLedgerDoc): string {
  return JSON.stringify({
    deploy_epochs: doc.deploy_epochs,
    config_history: doc.config_history,
    positions: doc.positions.map(sortedRow),
    audit: doc.audit.map(sortedRow),
  });
}
