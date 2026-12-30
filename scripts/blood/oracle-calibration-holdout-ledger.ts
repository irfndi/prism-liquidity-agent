// TypeScript oracle for the Blood read-only `calibration-holdout-ledger`
// subcommand (`native/blood/calibration_holdout_ledger.blood`): the table list
// plus the closed-position, verdict and signal-snapshot reads behind the
// calibration holdout report.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// queries below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// so both documents compare byte-for-byte as canonical JSON.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const CALIBRATION_HOLDOUT_TABLES_SQL =
  "SELECT CAST(name AS TEXT) AS name FROM sqlite_master WHERE type = 'table'";

export const CALIBRATION_HOLDOUT_POSITIONS_SQL = `SELECT
  CAST(position_id AS TEXT) AS position_id,
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS opened_at,
  CASE WHEN COALESCE(closed_at, paper_exited_at) IS NULL THEN NULL ELSE printf('%!.17g', COALESCE(closed_at, paper_exited_at)) END AS closed_at,
  CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd,
  CASE WHEN deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', deposited_usd) END AS deposited_usd,
  CAST(position_mode AS TEXT) AS position_mode,
  CAST(position_pubkey AS TEXT) AS position_pubkey
FROM positions
WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
ORDER BY COALESCE(closed_at, paper_exited_at) ASC, position_id ASC`;

export const CALIBRATION_HOLDOUT_VERDICTS_SQL = `SELECT
  CASE WHEN id IS NULL THEN NULL ELSE printf('%!.17g', id) END AS id,
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp,
  CAST(position_id AS TEXT) AS position_id,
  CAST(provider AS TEXT) AS provider,
  CAST(model AS TEXT) AS model,
  CAST(contract_version AS TEXT) AS contract_version,
  CAST(judgments_json AS TEXT) AS judgments_json,
  CASE WHEN stress_score IS NULL THEN NULL ELSE printf('%!.17g', stress_score) END AS stress_score
FROM systemone_verdicts
WHERE failure IS NULL AND position_id IS NOT NULL
ORDER BY id ASC`;

export const CALIBRATION_HOLDOUT_SIGNALS_SQL = `SELECT
  CASE WHEN id IS NULL THEN NULL ELSE printf('%!.17g', id) END AS id,
  CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp,
  CASE WHEN outcome_recorded_at IS NULL THEN NULL ELSE printf('%!.17g', outcome_recorded_at) END AS outcome_recorded_at,
  CASE WHEN outcome_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', outcome_pnl_usd) END AS outcome_pnl_usd,
  CAST(action AS TEXT) AS action,
  CASE WHEN confidence IS NULL THEN NULL ELSE printf('%!.17g', confidence) END AS confidence,
  CASE WHEN fee_il_ratio IS NULL THEN NULL ELSE printf('%!.17g', fee_il_ratio) END AS fee_il_ratio,
  CASE WHEN volume_authenticity IS NULL THEN NULL ELSE printf('%!.17g', volume_authenticity) END AS volume_authenticity,
  CASE WHEN bin_utilization IS NULL THEN NULL ELSE printf('%!.17g', bin_utilization) END AS bin_utilization,
  CASE WHEN tvl_usd IS NULL THEN NULL ELSE printf('%!.17g', tvl_usd) END AS tvl_usd,
  CASE WHEN fee_il_known IS NULL THEN NULL ELSE printf('%!.17g', fee_il_known) END AS fee_il_known,
  CASE WHEN volume_auth_known IS NULL THEN NULL ELSE printf('%!.17g', volume_auth_known) END AS volume_auth_known,
  CASE WHEN bin_util_known IS NULL THEN NULL ELSE printf('%!.17g', bin_util_known) END AS bin_util_known,
  CAST(position_mode AS TEXT) AS position_mode
FROM signal_snapshots
WHERE outcome_pnl_usd IS NOT NULL AND outcome_recorded_at IS NOT NULL
ORDER BY timestamp ASC, id ASC`;

const nullableText = z.string().nullable();

export const calibrationHoldoutPositionRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  deposited_usd: nullableText,
  position_mode: nullableText,
  position_pubkey: nullableText,
});

export const calibrationHoldoutVerdictRowSchema = z.object({
  id: nullableText,
  timestamp: nullableText,
  position_id: nullableText,
  provider: nullableText,
  model: nullableText,
  contract_version: nullableText,
  judgments_json: nullableText,
  stress_score: nullableText,
});

export const calibrationHoldoutSignalRowSchema = z.object({
  id: nullableText,
  timestamp: nullableText,
  outcome_recorded_at: nullableText,
  outcome_pnl_usd: nullableText,
  action: nullableText,
  confidence: nullableText,
  fee_il_ratio: nullableText,
  volume_authenticity: nullableText,
  bin_utilization: nullableText,
  tvl_usd: nullableText,
  fee_il_known: nullableText,
  volume_auth_known: nullableText,
  bin_util_known: nullableText,
  position_mode: nullableText,
});

export const calibrationHoldoutLedgerDocSchema = z.object({
  tables: z.array(z.string()),
  positions: z.array(calibrationHoldoutPositionRowSchema),
  verdicts: z.array(calibrationHoldoutVerdictRowSchema),
  signal_snapshots: z.array(calibrationHoldoutSignalRowSchema),
});

export type CalibrationHoldoutLedgerDoc = z.infer<typeof calibrationHoldoutLedgerDocSchema>;

const REQUIRED_TABLES = ["positions", "systemone_verdicts", "signal_snapshots"] as const;

export function readCalibrationHoldoutLedgerDoc(dbPath: string): CalibrationHoldoutLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tableRows = z
      .array(z.object({ name: z.string() }))
      .parse(db.query(CALIBRATION_HOLDOUT_TABLES_SQL).all());
    const tables = tableRows.map((row) => row.name);
    const present = new Set(tables);
    if (!REQUIRED_TABLES.every((table) => present.has(table))) {
      return { tables, positions: [], verdicts: [], signal_snapshots: [] };
    }
    const positions = z
      .array(calibrationHoldoutPositionRowSchema)
      .parse(db.query(CALIBRATION_HOLDOUT_POSITIONS_SQL).all());
    const verdicts = z
      .array(calibrationHoldoutVerdictRowSchema)
      .parse(db.query(CALIBRATION_HOLDOUT_VERDICTS_SQL).all());
    const signalSnapshots = z
      .array(calibrationHoldoutSignalRowSchema)
      .parse(db.query(CALIBRATION_HOLDOUT_SIGNALS_SQL).all());
    return {
      tables,
      positions,
      verdicts,
      signal_snapshots: signalSnapshots,
    };
  } finally {
    db.close();
  }
}

/** Canonical JSON text (schema key order, no whitespace) for byte comparison. */
export function canonicalCalibrationHoldoutLedgerDocument(
  doc: CalibrationHoldoutLedgerDoc,
): string {
  return JSON.stringify(doc);
}
