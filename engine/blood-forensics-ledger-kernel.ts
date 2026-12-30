/**
 * Client for the Blood read-only `forensics-ledger` subcommand
 * (`native/blood/forensics_ledger.blood`): the `audit` and closed `positions`
 * ledger read behind `prism forensics`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns
 * every audit row (newest first) plus every closed position with its first
 * EXIT/ENTER event metadata (provenance kind, quarantine flags, market stage).
 * Numeric cells travel as `printf('%!.17g', ...)` text so the IEEE-754 doubles
 * round-trip exactly. Any failure (missing binary, bsqlite error/timeout,
 * malformed or non-finite document) returns null so the caller takes the
 * schema-aware TypeScript read in `cli/forensics.ts` (logged at debug), which is
 * also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "forensics-ledger";
const logger = createLogger("blood-forensics-ledger-kernel");

const nullableText = z.string().nullable();

const forensicsAuditRowSchema = z.object({
  timestamp: nullableText,
  pool_address: z.string(),
  action: z.string(),
  reasoning: nullableText,
  executed: nullableText,
  risk_result_json: nullableText,
  rule_ids_json: nullableText,
  policy_version: nullableText,
  position_id: nullableText,
});

const forensicsPositionRowSchema = z.object({
  position_id: z.string(),
  pool_address: z.string(),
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

const forensicsLedgerDocSchema = z.object({
  audit: z.array(forensicsAuditRowSchema),
  positions: z.array(forensicsPositionRowSchema),
});

export interface ForensicsAuditDbRow {
  readonly timestamp: number | null;
  readonly pool_address: string;
  readonly action: string;
  readonly reasoning: string | null;
  readonly executed: number | null;
  readonly risk_result_json: string | null;
  readonly rule_ids_json: string | null;
  readonly policy_version: string | null;
  readonly position_id: string | null;
}

export interface ForensicsPositionDbRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly deposited_usd: number | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly position_mode: string | null;
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
  readonly market_stage: string | null;
}

export interface ForensicsLedgerRows {
  readonly audit: ForensicsAuditDbRow[];
  readonly positions: ForensicsPositionDbRow[];
}

export interface ForensicsLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedAuditRow = z.infer<typeof forensicsAuditRowSchema>;
type ParsedPositionRow = z.infer<typeof forensicsPositionRowSchema>;

function resolveBinary(deps: ForensicsLedgerKernelDeps): string | null {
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

function toAuditDbRow(row: ParsedAuditRow): ForensicsAuditDbRow | null {
  const invalid = { ok: true };
  const dbRow: ForensicsAuditDbRow = {
    timestamp: parseNumber(row.timestamp, invalid),
    pool_address: row.pool_address,
    action: row.action,
    reasoning: row.reasoning,
    executed: parseNumber(row.executed, invalid),
    risk_result_json: row.risk_result_json,
    rule_ids_json: row.rule_ids_json,
    policy_version: row.policy_version,
    position_id: row.position_id,
  };
  return invalid.ok ? dbRow : null;
}

function toPositionDbRow(row: ParsedPositionRow): ForensicsPositionDbRow | null {
  const invalid = { ok: true };
  const dbRow: ForensicsPositionDbRow = {
    position_id: row.position_id,
    pool_address: row.pool_address,
    timestamp: parseNumber(row.timestamp, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    realized_pnl_sol: parseNumber(row.realized_pnl_sol, invalid),
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    position_mode: row.position_mode,
    provenance_kind: row.provenance_kind,
    empty_reap: parseNumber(row.empty_reap, invalid),
    entry_fill_verified: parseNumber(row.entry_fill_verified, invalid),
    repaired_flag: parseNumber(row.repaired_flag, invalid),
    market_stage: row.market_stage,
  };
  return invalid.ok ? dbRow : null;
}

function parseAuditRows(rows: readonly ParsedAuditRow[]): ForensicsAuditDbRow[] | null {
  const audit: ForensicsAuditDbRow[] = [];
  for (const row of rows) {
    const dbRow = toAuditDbRow(row);
    if (dbRow === null) {
      logger.debug(`[${FAMILY}] Blood audit row unparseable — using the TS ledger read`);
      return null;
    }
    audit.push(dbRow);
  }
  return audit;
}

function parsePositionRows(rows: readonly ParsedPositionRow[]): ForensicsPositionDbRow[] | null {
  const positions: ForensicsPositionDbRow[] = [];
  for (const row of rows) {
    const dbRow = toPositionDbRow(row);
    if (dbRow === null) {
      logger.debug(`[${FAMILY}] Blood position row unparseable — using the TS ledger read`);
      return null;
    }
    positions.push(dbRow);
  }
  return positions;
}

function parseDoc(text: string): {
  readonly audit: readonly ParsedAuditRow[];
  readonly positions: readonly ParsedPositionRow[];
} | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = forensicsLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read the audit and closed-position rows through the Blood kernel. Returns
 * null when the kernel is unavailable or its document is malformed so the
 * caller can fall back to the TypeScript read.
 */
export function readForensicsLedgerRowsKernel(
  dbPath: string,
  deps: ForensicsLedgerKernelDeps = {},
): ForensicsLedgerRows | null {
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
  const audit = parseAuditRows(doc.audit);
  if (audit === null) return null;
  const positions = parsePositionRows(doc.positions);
  if (positions === null) return null;
  return { audit, positions };
}
