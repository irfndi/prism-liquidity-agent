/**
 * Client for the Blood read-only `audit-replay-ledger` subcommand
 * (`native/blood/audit_replay_ledger.blood`): the closed-position ledger read
 * behind `prism audit-replay`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns
 * every closed position (live `closed_at` or paper `paper_exited_at`) with the
 * columns the replay calibration needs plus the first EXIT event's value and
 * metadata. Numeric cells travel as `printf('%!.17g', ...)` text so the
 * IEEE-754 doubles round-trip exactly. The trailing-window filter runs in the
 * caller over these rows. Any failure (missing binary, bsqlite error/timeout,
 * malformed or non-finite document) returns null so the caller takes the
 * schema-aware TypeScript read in `cli/audit-replay.ts` (logged at debug),
 * which is also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "audit-replay-ledger";
const logger = createLogger("blood-audit-replay-ledger-kernel");

const nullableText = z.string().nullable();

const auditReplayPositionRowSchema = z.object({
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

const auditReplayLedgerDocSchema = z.object({
  positions: z.array(auditReplayPositionRowSchema),
});

export interface AuditReplayLedgerPositionRow {
  readonly position_id: string;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly closed_at_ms: number | null;
  readonly paper_exited_at: number | null;
  readonly exit_value_usd: number | null;
  readonly exit_metadata: string | null;
}

export interface AuditReplayLedgerRows {
  readonly positions: AuditReplayLedgerPositionRow[];
}

export interface AuditReplayLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedPositionRow = z.infer<typeof auditReplayPositionRowSchema>;

function resolveBinary(deps: AuditReplayLedgerKernelDeps): string | null {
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

function toPositionRow(row: ParsedPositionRow): AuditReplayLedgerPositionRow | null {
  const invalid = { ok: true };
  const dbRow: AuditReplayLedgerPositionRow = {
    position_id: row.position_id,
    position_pubkey: row.position_pubkey,
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    cumulative_fees_claimed_usd: parseNumber(row.cumulative_fees_claimed_usd, invalid),
    closed_at_ms: parseNumber(row.closed_at_ms, invalid),
    paper_exited_at: parseNumber(row.paper_exited_at, invalid),
    exit_value_usd: parseNumber(row.exit_value_usd, invalid),
    exit_metadata: row.exit_metadata,
  };
  return invalid.ok ? dbRow : null;
}

function parsePositionRows(
  rows: readonly ParsedPositionRow[],
): AuditReplayLedgerPositionRow[] | null {
  const positions: AuditReplayLedgerPositionRow[] = [];
  for (const row of rows) {
    const dbRow = toPositionRow(row);
    if (dbRow === null) {
      logger.debug(`[${FAMILY}] Blood position row unparseable — using the TS ledger read`);
      return null;
    }
    positions.push(dbRow);
  }
  return positions;
}

function parseDoc(text: string): { readonly positions: readonly ParsedPositionRow[] } | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = auditReplayLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read the closed-position rows through the Blood kernel. Returns null when
 * the kernel is unavailable or its document is malformed so the caller can
 * fall back to the TypeScript read.
 */
export function readAuditReplayLedgerRowsKernel(
  dbPath: string,
  deps: AuditReplayLedgerKernelDeps = {},
): AuditReplayLedgerRows | null {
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
  const positions = parsePositionRows(doc.positions);
  if (positions === null) return null;
  return { positions };
}
