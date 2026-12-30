/**
 * Client for the Blood read-only `calibration-holdout-ledger` subcommand
 * (`native/blood/calibration_holdout_ledger.blood`): the table list plus the
 * closed-position, verdict and signal-snapshot reads behind the calibration
 * holdout report.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns the
 * row sets the holdout report consumes. Numeric cells travel as
 * `printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip exactly. Any
 * failure (missing binary, bsqlite error/timeout, malformed or non-finite
 * document) returns null so the caller takes the TypeScript read in
 * `engine/calibration-holdout.ts` (logged at debug), which is also the parity
 * oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "calibration-holdout-ledger";
const logger = createLogger("blood-calibration-holdout-ledger-kernel");

const nullableText = z.string().nullable();

const positionRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  deposited_usd: nullableText,
  position_mode: nullableText,
  position_pubkey: nullableText,
});

const verdictRowSchema = z.object({
  id: nullableText,
  timestamp: nullableText,
  position_id: nullableText,
  provider: nullableText,
  model: nullableText,
  contract_version: nullableText,
  judgments_json: nullableText,
  stress_score: nullableText,
});

const signalRowSchema = z.object({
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

const holdoutLedgerDocSchema = z.object({
  tables: z.array(z.string()),
  positions: z.array(positionRowSchema),
  verdicts: z.array(verdictRowSchema),
  signal_snapshots: z.array(signalRowSchema),
});

interface CalibrationHoldoutPositionRow {
  readonly position_id: string | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly deposited_usd: number | null;
  readonly position_mode: string | null;
  readonly position_pubkey: string | null;
}

interface CalibrationHoldoutVerdictRow {
  readonly id: number | null;
  readonly timestamp: number | null;
  readonly position_id: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly contract_version: string | null;
  readonly judgments_json: string | null;
  readonly stress_score: number | null;
}

interface CalibrationHoldoutSignalRow {
  readonly id: number | null;
  readonly timestamp: number | null;
  readonly outcome_recorded_at: number | null;
  readonly outcome_pnl_usd: number | null;
  readonly action: string | null;
  readonly confidence: number | null;
  readonly fee_il_ratio: number | null;
  readonly volume_authenticity: number | null;
  readonly bin_utilization: number | null;
  readonly tvl_usd: number | null;
  readonly fee_il_known: number | null;
  readonly volume_auth_known: number | null;
  readonly bin_util_known: number | null;
  readonly position_mode: string | null;
}

export interface CalibrationHoldoutLedgerRows {
  readonly tables: readonly string[];
  readonly positions: readonly CalibrationHoldoutPositionRow[];
  readonly verdicts: readonly CalibrationHoldoutVerdictRow[];
  readonly signalSnapshots: readonly CalibrationHoldoutSignalRow[];
}

export interface CalibrationHoldoutLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedPositionRow = z.infer<typeof positionRowSchema>;
type ParsedVerdictRow = z.infer<typeof verdictRowSchema>;
type ParsedSignalRow = z.infer<typeof signalRowSchema>;

function resolveBinary(deps: CalibrationHoldoutLedgerKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseNumber(text: string | null, invalid: { ok: boolean }): number | null {
  if (text === null) return null;
  if (text.trim() === "") {
    invalid.ok = false;
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    invalid.ok = false;
    return null;
  }
  return value;
}

function toPositionRow(
  row: ParsedPositionRow,
  invalid: { ok: boolean },
): CalibrationHoldoutPositionRow {
  return {
    position_id: row.position_id,
    opened_at: parseNumber(row.opened_at, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    position_mode: row.position_mode,
    position_pubkey: row.position_pubkey,
  };
}

function toVerdictRow(
  row: ParsedVerdictRow,
  invalid: { ok: boolean },
): CalibrationHoldoutVerdictRow {
  return {
    id: parseNumber(row.id, invalid),
    timestamp: parseNumber(row.timestamp, invalid),
    position_id: row.position_id,
    provider: row.provider,
    model: row.model,
    contract_version: row.contract_version,
    judgments_json: row.judgments_json,
    stress_score: parseNumber(row.stress_score, invalid),
  };
}

function toSignalRow(row: ParsedSignalRow, invalid: { ok: boolean }): CalibrationHoldoutSignalRow {
  return {
    id: parseNumber(row.id, invalid),
    timestamp: parseNumber(row.timestamp, invalid),
    outcome_recorded_at: parseNumber(row.outcome_recorded_at, invalid),
    outcome_pnl_usd: parseNumber(row.outcome_pnl_usd, invalid),
    action: row.action,
    confidence: parseNumber(row.confidence, invalid),
    fee_il_ratio: parseNumber(row.fee_il_ratio, invalid),
    volume_authenticity: parseNumber(row.volume_authenticity, invalid),
    bin_utilization: parseNumber(row.bin_utilization, invalid),
    tvl_usd: parseNumber(row.tvl_usd, invalid),
    fee_il_known: parseNumber(row.fee_il_known, invalid),
    volume_auth_known: parseNumber(row.volume_auth_known, invalid),
    bin_util_known: parseNumber(row.bin_util_known, invalid),
    position_mode: row.position_mode,
  };
}

type ParsedDoc = z.infer<typeof holdoutLedgerDocSchema>;

function parseDoc(text: string): ParsedDoc | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = holdoutLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toRows(doc: ParsedDoc): CalibrationHoldoutLedgerRows | null {
  const invalid = { ok: true };
  const positions = doc.positions.map((row) => toPositionRow(row, invalid));
  const verdicts = doc.verdicts.map((row) => toVerdictRow(row, invalid));
  const signalSnapshots = doc.signal_snapshots.map((row) => toSignalRow(row, invalid));
  if (!invalid.ok) {
    logger.debug(`[${FAMILY}] Blood row unparseable — using the TS ledger read`);
    return null;
  }
  return { tables: doc.tables, positions, verdicts, signalSnapshots };
}

/**
 * Read the holdout ledger rows through the Blood kernel. Returns null when the
 * kernel is unavailable or its document is malformed so the caller can fall
 * back to the TypeScript read.
 */
export function readCalibrationHoldoutLedgerKernel(
  dbPath: string,
  deps: CalibrationHoldoutLedgerKernelDeps = {},
): CalibrationHoldoutLedgerRows | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood ledger read failed — using the TS ledger read`);
    return null;
  }
  const doc = parseDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  return toRows(doc);
}
