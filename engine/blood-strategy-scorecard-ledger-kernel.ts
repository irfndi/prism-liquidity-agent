/**
 * Client for the Blood read-only `strategy-scorecard-ledger` subcommand
 * (`native/blood/strategy_scorecard_ledger.blood`): the closed-position cohort
 * ledger read behind `prism forensics --strategy-scorecard`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns
 * every closed position with its market stage, entry overhead, claimed fees
 * and fee-realization event counts. Numeric cells travel as
 * `printf('%!.17g', ...)` text so IEEE-754 doubles round-trip exactly. Any
 * failure (missing binary, bsqlite error/timeout, malformed or non-finite
 * document) returns null so the caller takes the schema-aware TypeScript read
 * in `cli/forensics.ts` (logged at debug), which is also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "strategy-scorecard-ledger";
const logger = createLogger("blood-strategy-scorecard-ledger-kernel");

const nullableText = z.string().nullable();

const scorecardPositionRowSchema = z.object({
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

const scorecardLedgerDocSchema = z.object({
  positions: z.array(scorecardPositionRowSchema),
});

export interface StrategyScorecardPositionDbRow {
  readonly position_id: string;
  readonly pool_address: string | null;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly deposited_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  readonly position_mode: string | null;
  readonly market_stage: string | null;
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
  readonly compound_events: number;
  readonly sol_conversion_events: number;
  readonly quote_conversion_events: number;
  readonly periodic_claim_events: number;
  readonly exit_sweep_events: number;
  readonly exit_reason: string | null;
}

export interface StrategyScorecardLedgerRows {
  readonly positions: StrategyScorecardPositionDbRow[];
}

export interface StrategyScorecardLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedPositionRow = z.infer<typeof scorecardPositionRowSchema>;

function resolveBinary(deps: StrategyScorecardLedgerKernelDeps): string | null {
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

function parseCount(text: string | null, invalid: { ok: boolean }): number {
  const value = parseNumber(text, invalid);
  if (value === null || !Number.isFinite(value) || value < 0) {
    invalid.ok = false;
    return 0;
  }
  return value;
}

function toPositionDbRow(row: ParsedPositionRow): StrategyScorecardPositionDbRow | null {
  const invalid = { ok: true };
  const dbRow: StrategyScorecardPositionDbRow = {
    position_id: row.position_id,
    pool_address: row.pool_address,
    timestamp: parseNumber(row.timestamp, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    entry_overhead_usd: parseNumber(row.entry_overhead_usd, invalid),
    cumulative_fees_claimed_usd: parseNumber(row.cumulative_fees_claimed_usd, invalid),
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    position_mode: row.position_mode,
    market_stage: row.market_stage,
    provenance_kind: row.provenance_kind,
    empty_reap: parseNumber(row.empty_reap, invalid),
    entry_fill_verified: parseNumber(row.entry_fill_verified, invalid),
    repaired_flag: parseNumber(row.repaired_flag, invalid),
    compound_events: parseCount(row.compound_events, invalid),
    sol_conversion_events: parseCount(row.sol_conversion_events, invalid),
    quote_conversion_events: parseCount(row.quote_conversion_events, invalid),
    periodic_claim_events: parseCount(row.periodic_claim_events, invalid),
    exit_sweep_events: parseCount(row.exit_sweep_events, invalid),
    exit_reason: row.exit_reason,
  };
  return invalid.ok ? dbRow : null;
}

function parseDoc(text: string): { readonly positions: readonly ParsedPositionRow[] } | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = scorecardLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read the closed-position cohort rows through the Blood kernel. Returns null
 * when the kernel is unavailable or its document is malformed so the caller
 * can fall back to the TypeScript read.
 */
export function readStrategyScorecardLedgerRowsKernel(
  dbPath: string,
  deps: StrategyScorecardLedgerKernelDeps = {},
): StrategyScorecardLedgerRows | null {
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
  const positions: StrategyScorecardPositionDbRow[] = [];
  for (const row of doc.positions) {
    const dbRow = toPositionDbRow(row);
    if (dbRow === null) {
      logger.debug(`[${FAMILY}] Blood position row unparseable — using the TS ledger read`);
      return null;
    }
    positions.push(dbRow);
  }
  return { positions };
}
