/**
 * Client for the Blood read-only `harness-ledger-snapshot` subcommand
 * (`native/blood/harness_ledger_snapshot.blood`): the position-ledger snapshot
 * behind the harness read model (`prism status`, `prism mcp` and the /v1 HTTP
 * endpoints).
 *
 * Blood opens the ledger database reader-only through `bsqlite` and emits one
 * snapshot: active positions, pending-close positions, and the closed-ledger
 * realized PnL totals in USD and SOL. Numeric cells travel as
 * `printf('%!.17g', ...)` text so IEEE-754 doubles round-trip exactly. Any
 * failure (missing binary, bsqlite error/timeout, malformed document,
 * pre-migration schema) returns null so the caller takes the TypeScript
 * `readHarnessPositionSnapshot` fallback (logged at debug), which is also the
 * parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import type { DbRow } from "./db/context.js";
import { rowToPosition } from "./db/position-types.js";
import type { HarnessPositionSnapshot, PositionRecord } from "./db/position-types.js";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryTextAsync } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "harness-ledger-snapshot";
const logger = createLogger("blood-harness-ledger-snapshot-kernel");

const HARNESS_SNAPSHOT_POSITION_COLUMNS = [
  "position_id",
  "pool_address",
  "position_pubkey",
  "deposited_usd",
  "current_value_usd",
  "token_x_symbol",
  "token_y_symbol",
  "active_bin_id",
  "lower_bin_id",
  "upper_bin_id",
  "timestamp",
  "out_of_range_since",
  "oor_cycle_count",
  "last_fee_claim_at",
  "trailing_stop_threshold",
  "highest_value_usd",
  "last_rebalance_at",
  "paper_exited_at",
  "entry_signal_timestamp",
  "entry_signal_snapshot_id",
  "entry_price_usd",
  "entry_amount_x_usd",
  "entry_amount_y_usd",
  "cumulative_fees_claimed_usd",
  "cumulative_rewards_claimed_usd",
  "closed_at",
  "realized_pnl_usd",
  "position_mode",
  "tp_ladder_json",
  "invalidation_stop_price",
  "launch_runner",
  "launch_runner_steps",
  "launch_runner_anchor_price",
  "valuation_anchor_price_usd",
  "valuation_anchor_bin_id",
  "valuation_anchor_value_usd",
  "entry_overhead_usd",
  "close_pending_verification_at",
  "entry_sol_price_usd",
  "realized_pnl_sol",
  "settlement_close_sol_proceeds_usd",
  "valuation_anchor_quote_price_usd",
  "settlement_direct_leg_proceeds_usd",
  "entry_distribution",
  "redistribution_anchor_bin_id",
  "venue",
  "position_kind",
  "nft_mint",
  "nft_token_account",
  "lp_mint",
  "lower_tick",
  "upper_tick",
  "tick_spacing",
  "liquidity_atomic",
  "locked_liquidity_atomic",
  "exit_blocked_reason",
  "token_x_mint",
  "token_y_mint",
  "settlement_direct_leg_atomics_json",
  "cumulative_fees_claimed_sol",
  "cumulative_rewards_claimed_sol",
  "entry_mcap_usd",
  "chain_id",
] as const;

const HARNESS_SNAPSHOT_NUMERIC_COLUMNS = new Set<string>([
  "deposited_usd",
  "current_value_usd",
  "active_bin_id",
  "lower_bin_id",
  "upper_bin_id",
  "timestamp",
  "out_of_range_since",
  "oor_cycle_count",
  "last_fee_claim_at",
  "trailing_stop_threshold",
  "highest_value_usd",
  "last_rebalance_at",
  "paper_exited_at",
  "entry_signal_timestamp",
  "entry_signal_snapshot_id",
  "entry_price_usd",
  "entry_amount_x_usd",
  "entry_amount_y_usd",
  "cumulative_fees_claimed_usd",
  "cumulative_rewards_claimed_usd",
  "closed_at",
  "realized_pnl_usd",
  "invalidation_stop_price",
  "launch_runner",
  "launch_runner_steps",
  "launch_runner_anchor_price",
  "valuation_anchor_price_usd",
  "valuation_anchor_bin_id",
  "valuation_anchor_value_usd",
  "entry_overhead_usd",
  "close_pending_verification_at",
  "entry_sol_price_usd",
  "realized_pnl_sol",
  "settlement_close_sol_proceeds_usd",
  "valuation_anchor_quote_price_usd",
  "settlement_direct_leg_proceeds_usd",
  "redistribution_anchor_bin_id",
  "lower_tick",
  "upper_tick",
  "tick_spacing",
  "cumulative_fees_claimed_sol",
  "cumulative_rewards_claimed_sol",
  "entry_mcap_usd",
]);

const tableDocSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string().nullable())),
});

const harnessSnapshotDocSchema = z.object({
  active_positions: tableDocSchema,
  pending_close_positions: tableDocSchema,
  closed_realized_pnl_usd: z.string(),
  closed_realized_pnl_sol: z.string().nullable(),
});

type TableDoc = z.infer<typeof tableDocSchema>;

export interface HarnessLedgerSnapshotKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

function resolveBinary(deps: HarnessLedgerSnapshotKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function columnsMatch(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((column, index) => column === right[index]);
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

function parsePositionRows(table: TableDoc, invalid: { ok: boolean }): PositionRecord[] | null {
  if (!columnsMatch(table.columns, HARNESS_SNAPSHOT_POSITION_COLUMNS)) return null;
  if (!table.rows.every((cells) => cells.length === HARNESS_SNAPSHOT_POSITION_COLUMNS.length)) {
    return null;
  }
  const positions: PositionRecord[] = [];
  for (const cells of table.rows) {
    const dbRow: DbRow = {};
    for (let i = 0; i < HARNESS_SNAPSHOT_POSITION_COLUMNS.length; i += 1) {
      const column = HARNESS_SNAPSHOT_POSITION_COLUMNS[i]!;
      const cell = cells[i] ?? null;
      if (HARNESS_SNAPSHOT_NUMERIC_COLUMNS.has(column)) {
        // Every numeric column must parse as a finite number; an empty/NaN/Inf
        // cell marks the document invalid so the caller takes the TS fallback
        // instead of letting `Number("")` become 0.
        const parsed = parseNumber(cell, invalid);
        if (!invalid.ok) return null;
        dbRow[column] = parsed;
      } else {
        dbRow[column] = cell;
      }
    }
    try {
      positions.push(rowToPosition(dbRow));
    } catch {
      return null;
    }
  }
  return positions;
}

function parseSnapshotDoc(text: string): HarnessPositionSnapshot | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = harnessSnapshotDocSchema.safeParse(json);
  if (!parsed.success) return null;
  const doc = parsed.data;
  const invalid = { ok: true };
  const activePositions = parsePositionRows(doc.active_positions, invalid);
  const pendingClosePositions = parsePositionRows(doc.pending_close_positions, invalid);
  const closedRealizedPnlUsd = parseNumber(doc.closed_realized_pnl_usd, invalid);
  const closedRealizedPnlSol = parseNumber(doc.closed_realized_pnl_sol, invalid);
  if (activePositions === null) return null;
  if (pendingClosePositions === null) return null;
  if (closedRealizedPnlUsd === null) return null;
  if (!invalid.ok) return null;
  return {
    activePositions,
    pendingClosePositions,
    closedRealizedPnlUsd,
    closedRealizedPnlSol,
    readFailed: false,
  };
}

/** Live-path default: short timeout so a hung kernel never stalls an HTTP read. */
const LIVE_SNAPSHOT_TIMEOUT_MS = 2_000;

/**
 * Read the harness position-ledger snapshot through the Blood kernel. Spawns
 * the binary off the event loop with a tight timeout and resolves null when
 * the kernel is unavailable, fails, times out, or emits a malformed document
 * so the caller can fall back to the TypeScript DB read.
 */
export async function readHarnessLedgerSnapshotKernel(
  dbPath: string,
  deps: HarnessLedgerSnapshotKernelDeps = {},
): Promise<HarnessPositionSnapshot | null> {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS position snapshot read`);
    return null;
  }
  const text = await bloodSqliteQueryTextAsync(
    binary,
    FAMILY,
    dbPath,
    deps.timeoutMs ?? LIVE_SNAPSHOT_TIMEOUT_MS,
  );
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood position snapshot read failed — using the TS read`);
    return null;
  }
  const snapshot = parseSnapshotDoc(text);
  if (snapshot === null) {
    logger.debug(`[${FAMILY}] Blood position snapshot document invalid — using the TS read`);
    return null;
  }
  return snapshot;
}
