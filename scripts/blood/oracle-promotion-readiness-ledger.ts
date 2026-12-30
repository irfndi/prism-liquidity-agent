// TypeScript oracle for the Blood read-only `promotion-readiness-ledger`
// subcommand (`native/blood/promotion_readiness_ledger.blood`): the schema
// probes and closed-position metadata behind the promotion readiness gate.
//
// Blood opens the database reader-only through `bsqlite` and runs the same
// probes below through `bun:sqlite` over the same database. Every numeric cell
// is projected with `printf('%!.17g', ...)` so both documents compare
// byte-for-byte as canonical JSON. The integrity probe stays TypeScript because
// bsqlite has no `PRAGMA quick_check` and its `integrity_check` refuses some
// Prism ledger schema features.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const PROMOTION_READINESS_TABLES_SQL =
  "SELECT CAST(name AS TEXT) AS name FROM sqlite_master WHERE type = 'table'";
export const PROMOTION_READINESS_SCHEMA_VERSION_SQL =
  "SELECT CASE WHEN MAX(version) IS NULL THEN NULL ELSE printf('%!.17g', MAX(version)) END AS v FROM _migrations";
export const PROMOTION_READINESS_POSITION_META_SQL = `SELECT
  CAST(position_id AS TEXT) AS position_id,
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS opened_at,
  CASE WHEN closed_at IS NULL THEN NULL ELSE printf('%!.17g', closed_at) END AS closed_at,
  CAST(position_pubkey AS TEXT) AS position_pubkey,
  CASE WHEN deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', deposited_usd) END AS deposited_usd,
  CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd,
  CAST(position_mode AS TEXT) AS position_mode
FROM positions
WHERE closed_at IS NOT NULL
ORDER BY closed_at ASC, position_id ASC`;

const nullableText = z.string().nullable();

export const promotionReadinessPositionMetaRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  position_pubkey: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  position_mode: nullableText,
});

export const promotionReadinessLedgerDocSchema = z.object({
  tables: z.array(z.string()),
  schema_version: nullableText,
  user_version: nullableText,
  position_meta: z.array(promotionReadinessPositionMetaRowSchema),
});

export type PromotionReadinessLedgerDoc = z.infer<typeof promotionReadinessLedgerDocSchema>;

const userVersionRowSchema = z.object({ user_version: z.number().nullable() });

function probeSchemaVersion(db: Database): string | null {
  try {
    const rows = z
      .array(z.object({ v: z.string().nullable() }))
      .parse(db.query(PROMOTION_READINESS_SCHEMA_VERSION_SQL).all());
    return rows[0]?.v ?? null;
  } catch {
    return null;
  }
}

function probeUserVersion(db: Database): string | null {
  try {
    const rows = z.array(userVersionRowSchema).parse(db.query("PRAGMA user_version").all());
    const value = rows[0]?.user_version ?? null;
    return value === null ? null : String(value);
  } catch {
    return null;
  }
}

export function readPromotionReadinessLedgerDoc(dbPath: string): PromotionReadinessLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tableRows = z
      .array(z.object({ name: z.string() }))
      .parse(db.query(PROMOTION_READINESS_TABLES_SQL).all());
    const tables = tableRows.map((row) => row.name);
    const positionMeta = tables.includes("positions")
      ? z
          .array(promotionReadinessPositionMetaRowSchema)
          .parse(db.query(PROMOTION_READINESS_POSITION_META_SQL).all())
      : [];
    return {
      tables,
      schema_version: probeSchemaVersion(db),
      user_version: probeUserVersion(db),
      position_meta: positionMeta,
    };
  } finally {
    db.close();
  }
}

/** Canonical JSON text (schema key order, no whitespace) for byte comparison. */
export function canonicalPromotionReadinessLedgerDocument(
  doc: PromotionReadinessLedgerDoc,
): string {
  return JSON.stringify(doc);
}
