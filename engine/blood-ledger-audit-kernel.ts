/**
 * Client for the Blood read-only `ledger-audit` subcommand
 * (`native/blood/ledger_audit.blood`): the closed-position ledger read behind
 * `prism audit-pnl` and `prism audit-ledger`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns the
 * closed positions with every leg the PnL audit needs. Numeric cells travel as
 * `printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip exactly. Any
 * failure (missing binary, bsqlite error/timeout, malformed or non-finite
 * document) returns null so the caller takes the TypeScript fallback in
 * `engine/pnl-audit.ts` (logged at debug), which is also the parity oracle.
 *
 * The TS writer, `applyRentBackfill`, migrations and every ledger write stay
 * TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "ledger-audit";
const logger = createLogger("blood-ledger-audit-kernel");

const nullableText = z.string().nullable();

const ledgerAuditRowSchema = z.object({
  position_id: z.string(),
  closed_at: nullableText,
  position_pubkey: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  entry_overhead_usd: nullableText,
  realized_pnl_sol: nullableText,
  entry_sol_price_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  cumulative_rewards_claimed_usd: nullableText,
  cumulative_fees_claimed_sol: nullableText,
  cumulative_rewards_claimed_sol: nullableText,
  withdrawn_usd: nullableText,
  gross_withdrawn_usd: nullableText,
  modeled_costs_usd: nullableText,
  exit_sol_price_usd: nullableText,
  actualized_to_usd: nullableText,
  actualized_to_sol: nullableText,
  entry_fill_verified: nullableText,
  exit_kind: nullableText,
  enter_kind: nullableText,
  empty_reap: nullableText,
  repaired_flag: nullableText,
  sweep_fee_usd: nullableText,
  sweep_fees_sol: nullableText,
  sweep_fees_sol_missing: nullableText,
  swept_reward_usd: nullableText,
  sweep_reward_sol: nullableText,
  sweep_reward_sol_missing: nullableText,
});

const ledgerAuditDocSchema = z.object({ rows: z.array(ledgerAuditRowSchema) });

export interface LedgerAuditDbRow {
  readonly position_id: string;
  readonly closed_at: number | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly entry_sol_price_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly cumulative_fees_claimed_sol: number | null;
  readonly cumulative_rewards_claimed_sol: number | null;
  readonly withdrawn_usd: number | null;
  readonly gross_withdrawn_usd: number | null;
  readonly modeled_costs_usd: number | null;
  readonly exit_sol_price_usd: number | null;
  readonly actualized_to_usd: number | null;
  readonly actualized_to_sol: number | null;
  readonly entry_fill_verified: number | null;
  readonly exit_kind: string | null;
  readonly enter_kind: string | null;
  readonly empty_reap: number | null;
  readonly repaired_flag: number | null;
  readonly sweep_fee_usd: number | null;
  readonly sweep_fees_sol: number | null;
  readonly sweep_fees_sol_missing: number | null;
  readonly swept_reward_usd: number | null;
  readonly sweep_reward_sol: number | null;
  readonly sweep_reward_sol_missing: number | null;
}

export interface LedgerAuditKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedRow = z.infer<typeof ledgerAuditRowSchema>;

function resolveBinary(deps: LedgerAuditKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseDoc(text: string): ReadonlyArray<ParsedRow> | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = ledgerAuditDocSchema.safeParse(json);
  return parsed.success ? parsed.data.rows : null;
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

function toDbRow(row: ParsedRow): LedgerAuditDbRow | null {
  const invalid = { ok: true };
  const dbRow: LedgerAuditDbRow = {
    position_id: row.position_id,
    closed_at: parseNumber(row.closed_at, invalid),
    position_pubkey: row.position_pubkey,
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    entry_overhead_usd: parseNumber(row.entry_overhead_usd, invalid),
    realized_pnl_sol: parseNumber(row.realized_pnl_sol, invalid),
    entry_sol_price_usd: parseNumber(row.entry_sol_price_usd, invalid),
    cumulative_fees_claimed_usd: parseNumber(row.cumulative_fees_claimed_usd, invalid),
    cumulative_rewards_claimed_usd: parseNumber(row.cumulative_rewards_claimed_usd, invalid),
    cumulative_fees_claimed_sol: parseNumber(row.cumulative_fees_claimed_sol, invalid),
    cumulative_rewards_claimed_sol: parseNumber(row.cumulative_rewards_claimed_sol, invalid),
    withdrawn_usd: parseNumber(row.withdrawn_usd, invalid),
    gross_withdrawn_usd: parseNumber(row.gross_withdrawn_usd, invalid),
    modeled_costs_usd: parseNumber(row.modeled_costs_usd, invalid),
    exit_sol_price_usd: parseNumber(row.exit_sol_price_usd, invalid),
    actualized_to_usd: parseNumber(row.actualized_to_usd, invalid),
    actualized_to_sol: parseNumber(row.actualized_to_sol, invalid),
    entry_fill_verified: parseNumber(row.entry_fill_verified, invalid),
    exit_kind: row.exit_kind,
    enter_kind: row.enter_kind,
    empty_reap: parseNumber(row.empty_reap, invalid),
    repaired_flag: parseNumber(row.repaired_flag, invalid),
    sweep_fee_usd: parseNumber(row.sweep_fee_usd, invalid),
    sweep_fees_sol: parseNumber(row.sweep_fees_sol, invalid),
    sweep_fees_sol_missing: parseNumber(row.sweep_fees_sol_missing, invalid),
    swept_reward_usd: parseNumber(row.swept_reward_usd, invalid),
    sweep_reward_sol: parseNumber(row.sweep_reward_sol, invalid),
    sweep_reward_sol_missing: parseNumber(row.sweep_reward_sol_missing, invalid),
  };
  return invalid.ok ? dbRow : null;
}

/**
 * Read the closed positions through the Blood kernel. Returns null when the
 * kernel is unavailable or its document is malformed so the caller can fall
 * back to the TypeScript query.
 */
export function readLedgerAuditRowsKernel(
  dbPath: string,
  deps: LedgerAuditKernelDeps = {},
): LedgerAuditDbRow[] | null {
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
  const parsed = parseDoc(text);
  if (parsed === null) {
    logger.debug(`[${FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  const rows: LedgerAuditDbRow[] = [];
  for (const row of parsed) {
    const dbRow = toDbRow(row);
    if (dbRow === null) {
      logger.debug(`[${FAMILY}] Blood ledger row unparseable — using the TS ledger read`);
      return null;
    }
    rows.push(dbRow);
  }
  return rows;
}
