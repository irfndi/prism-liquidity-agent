// TypeScript oracle for the Blood read-only `harness-ledger-snapshot` subcommand
// (`native/blood/harness_ledger_snapshot.blood`): the position-ledger snapshot
// behind the harness read model (`prism status`, `prism mcp` and the /v1 HTTP
// endpoints).
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// queries below; this oracle runs the same SQL through `bun:sqlite` over the
// same database. Every numeric cell is projected with `printf('%!.17g', ...)`
// so the transport document compares byte-for-byte without depending on either
// side's float formatting.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const HARNESS_LEDGER_SNAPSHOT_COLUMNS = [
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

export const HARNESS_SNAPSHOT_ACTIVE_POSITIONS_SQL =
  "SELECT CAST(position_id AS TEXT) AS position_id, CAST(pool_address AS TEXT) AS pool_address, CAST(position_pubkey AS TEXT) AS position_pubkey, CASE WHEN deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', deposited_usd) END AS deposited_usd, CASE WHEN current_value_usd IS NULL THEN NULL ELSE printf('%!.17g', current_value_usd) END AS current_value_usd, CAST(token_x_symbol AS TEXT) AS token_x_symbol, CAST(token_y_symbol AS TEXT) AS token_y_symbol, CASE WHEN active_bin_id IS NULL THEN NULL ELSE printf('%!.17g', active_bin_id) END AS active_bin_id, CASE WHEN lower_bin_id IS NULL THEN NULL ELSE printf('%!.17g', lower_bin_id) END AS lower_bin_id, CASE WHEN upper_bin_id IS NULL THEN NULL ELSE printf('%!.17g', upper_bin_id) END AS upper_bin_id, CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp, CASE WHEN out_of_range_since IS NULL THEN NULL ELSE printf('%!.17g', out_of_range_since) END AS out_of_range_since, CASE WHEN oor_cycle_count IS NULL THEN NULL ELSE printf('%!.17g', oor_cycle_count) END AS oor_cycle_count, CASE WHEN last_fee_claim_at IS NULL THEN NULL ELSE printf('%!.17g', last_fee_claim_at) END AS last_fee_claim_at, CASE WHEN trailing_stop_threshold IS NULL THEN NULL ELSE printf('%!.17g', trailing_stop_threshold) END AS trailing_stop_threshold, CASE WHEN highest_value_usd IS NULL THEN NULL ELSE printf('%!.17g', highest_value_usd) END AS highest_value_usd, CASE WHEN last_rebalance_at IS NULL THEN NULL ELSE printf('%!.17g', last_rebalance_at) END AS last_rebalance_at, CASE WHEN paper_exited_at IS NULL THEN NULL ELSE printf('%!.17g', paper_exited_at) END AS paper_exited_at, CASE WHEN entry_signal_timestamp IS NULL THEN NULL ELSE printf('%!.17g', entry_signal_timestamp) END AS entry_signal_timestamp, CASE WHEN entry_signal_snapshot_id IS NULL THEN NULL ELSE printf('%!.17g', entry_signal_snapshot_id) END AS entry_signal_snapshot_id, CASE WHEN entry_price_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_price_usd) END AS entry_price_usd, CASE WHEN entry_amount_x_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_amount_x_usd) END AS entry_amount_x_usd, CASE WHEN entry_amount_y_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_amount_y_usd) END AS entry_amount_y_usd, CASE WHEN cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd, CASE WHEN cumulative_rewards_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', cumulative_rewards_claimed_usd) END AS cumulative_rewards_claimed_usd, CASE WHEN closed_at IS NULL THEN NULL ELSE printf('%!.17g', closed_at) END AS closed_at, CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd, CAST(position_mode AS TEXT) AS position_mode, CAST(tp_ladder_json AS TEXT) AS tp_ladder_json, CASE WHEN invalidation_stop_price IS NULL THEN NULL ELSE printf('%!.17g', invalidation_stop_price) END AS invalidation_stop_price, CASE WHEN launch_runner IS NULL THEN NULL ELSE printf('%!.17g', launch_runner) END AS launch_runner, CASE WHEN launch_runner_steps IS NULL THEN NULL ELSE printf('%!.17g', launch_runner_steps) END AS launch_runner_steps, CASE WHEN launch_runner_anchor_price IS NULL THEN NULL ELSE printf('%!.17g', launch_runner_anchor_price) END AS launch_runner_anchor_price, CASE WHEN valuation_anchor_price_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_price_usd) END AS valuation_anchor_price_usd, CASE WHEN valuation_anchor_bin_id IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_bin_id) END AS valuation_anchor_bin_id, CASE WHEN valuation_anchor_value_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_value_usd) END AS valuation_anchor_value_usd, CASE WHEN entry_overhead_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_overhead_usd) END AS entry_overhead_usd, CASE WHEN close_pending_verification_at IS NULL THEN NULL ELSE printf('%!.17g', close_pending_verification_at) END AS close_pending_verification_at, CASE WHEN entry_sol_price_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_sol_price_usd) END AS entry_sol_price_usd, CASE WHEN realized_pnl_sol IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_sol) END AS realized_pnl_sol, CASE WHEN settlement_close_sol_proceeds_usd IS NULL THEN NULL ELSE printf('%!.17g', settlement_close_sol_proceeds_usd) END AS settlement_close_sol_proceeds_usd, CASE WHEN valuation_anchor_quote_price_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_quote_price_usd) END AS valuation_anchor_quote_price_usd, CASE WHEN settlement_direct_leg_proceeds_usd IS NULL THEN NULL ELSE printf('%!.17g', settlement_direct_leg_proceeds_usd) END AS settlement_direct_leg_proceeds_usd, CAST(entry_distribution AS TEXT) AS entry_distribution, CASE WHEN redistribution_anchor_bin_id IS NULL THEN NULL ELSE printf('%!.17g', redistribution_anchor_bin_id) END AS redistribution_anchor_bin_id, CAST(venue AS TEXT) AS venue, CAST(position_kind AS TEXT) AS position_kind, CAST(nft_mint AS TEXT) AS nft_mint, CAST(nft_token_account AS TEXT) AS nft_token_account, CAST(lp_mint AS TEXT) AS lp_mint, CASE WHEN lower_tick IS NULL THEN NULL ELSE printf('%!.17g', lower_tick) END AS lower_tick, CASE WHEN upper_tick IS NULL THEN NULL ELSE printf('%!.17g', upper_tick) END AS upper_tick, CASE WHEN tick_spacing IS NULL THEN NULL ELSE printf('%!.17g', tick_spacing) END AS tick_spacing, CAST(liquidity_atomic AS TEXT) AS liquidity_atomic, CAST(locked_liquidity_atomic AS TEXT) AS locked_liquidity_atomic, CAST(exit_blocked_reason AS TEXT) AS exit_blocked_reason, CAST(token_x_mint AS TEXT) AS token_x_mint, CAST(token_y_mint AS TEXT) AS token_y_mint, CAST(settlement_direct_leg_atomics_json AS TEXT) AS settlement_direct_leg_atomics_json, CASE WHEN cumulative_fees_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', cumulative_fees_claimed_sol) END AS cumulative_fees_claimed_sol, CASE WHEN cumulative_rewards_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', cumulative_rewards_claimed_sol) END AS cumulative_rewards_claimed_sol, CASE WHEN entry_mcap_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_mcap_usd) END AS entry_mcap_usd, CAST(chain_id AS TEXT) AS chain_id FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL ORDER BY rowid ASC";

export const HARNESS_SNAPSHOT_PENDING_POSITIONS_SQL =
  "SELECT CAST(position_id AS TEXT) AS position_id, CAST(pool_address AS TEXT) AS pool_address, CAST(position_pubkey AS TEXT) AS position_pubkey, CASE WHEN deposited_usd IS NULL THEN NULL ELSE printf('%!.17g', deposited_usd) END AS deposited_usd, CASE WHEN current_value_usd IS NULL THEN NULL ELSE printf('%!.17g', current_value_usd) END AS current_value_usd, CAST(token_x_symbol AS TEXT) AS token_x_symbol, CAST(token_y_symbol AS TEXT) AS token_y_symbol, CASE WHEN active_bin_id IS NULL THEN NULL ELSE printf('%!.17g', active_bin_id) END AS active_bin_id, CASE WHEN lower_bin_id IS NULL THEN NULL ELSE printf('%!.17g', lower_bin_id) END AS lower_bin_id, CASE WHEN upper_bin_id IS NULL THEN NULL ELSE printf('%!.17g', upper_bin_id) END AS upper_bin_id, CASE WHEN timestamp IS NULL THEN NULL ELSE printf('%!.17g', timestamp) END AS timestamp, CASE WHEN out_of_range_since IS NULL THEN NULL ELSE printf('%!.17g', out_of_range_since) END AS out_of_range_since, CASE WHEN oor_cycle_count IS NULL THEN NULL ELSE printf('%!.17g', oor_cycle_count) END AS oor_cycle_count, CASE WHEN last_fee_claim_at IS NULL THEN NULL ELSE printf('%!.17g', last_fee_claim_at) END AS last_fee_claim_at, CASE WHEN trailing_stop_threshold IS NULL THEN NULL ELSE printf('%!.17g', trailing_stop_threshold) END AS trailing_stop_threshold, CASE WHEN highest_value_usd IS NULL THEN NULL ELSE printf('%!.17g', highest_value_usd) END AS highest_value_usd, CASE WHEN last_rebalance_at IS NULL THEN NULL ELSE printf('%!.17g', last_rebalance_at) END AS last_rebalance_at, CASE WHEN paper_exited_at IS NULL THEN NULL ELSE printf('%!.17g', paper_exited_at) END AS paper_exited_at, CASE WHEN entry_signal_timestamp IS NULL THEN NULL ELSE printf('%!.17g', entry_signal_timestamp) END AS entry_signal_timestamp, CASE WHEN entry_signal_snapshot_id IS NULL THEN NULL ELSE printf('%!.17g', entry_signal_snapshot_id) END AS entry_signal_snapshot_id, CASE WHEN entry_price_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_price_usd) END AS entry_price_usd, CASE WHEN entry_amount_x_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_amount_x_usd) END AS entry_amount_x_usd, CASE WHEN entry_amount_y_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_amount_y_usd) END AS entry_amount_y_usd, CASE WHEN cumulative_fees_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', cumulative_fees_claimed_usd) END AS cumulative_fees_claimed_usd, CASE WHEN cumulative_rewards_claimed_usd IS NULL THEN NULL ELSE printf('%!.17g', cumulative_rewards_claimed_usd) END AS cumulative_rewards_claimed_usd, CASE WHEN closed_at IS NULL THEN NULL ELSE printf('%!.17g', closed_at) END AS closed_at, CASE WHEN realized_pnl_usd IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_usd) END AS realized_pnl_usd, CAST(position_mode AS TEXT) AS position_mode, CAST(tp_ladder_json AS TEXT) AS tp_ladder_json, CASE WHEN invalidation_stop_price IS NULL THEN NULL ELSE printf('%!.17g', invalidation_stop_price) END AS invalidation_stop_price, CASE WHEN launch_runner IS NULL THEN NULL ELSE printf('%!.17g', launch_runner) END AS launch_runner, CASE WHEN launch_runner_steps IS NULL THEN NULL ELSE printf('%!.17g', launch_runner_steps) END AS launch_runner_steps, CASE WHEN launch_runner_anchor_price IS NULL THEN NULL ELSE printf('%!.17g', launch_runner_anchor_price) END AS launch_runner_anchor_price, CASE WHEN valuation_anchor_price_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_price_usd) END AS valuation_anchor_price_usd, CASE WHEN valuation_anchor_bin_id IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_bin_id) END AS valuation_anchor_bin_id, CASE WHEN valuation_anchor_value_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_value_usd) END AS valuation_anchor_value_usd, CASE WHEN entry_overhead_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_overhead_usd) END AS entry_overhead_usd, CASE WHEN close_pending_verification_at IS NULL THEN NULL ELSE printf('%!.17g', close_pending_verification_at) END AS close_pending_verification_at, CASE WHEN entry_sol_price_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_sol_price_usd) END AS entry_sol_price_usd, CASE WHEN realized_pnl_sol IS NULL THEN NULL ELSE printf('%!.17g', realized_pnl_sol) END AS realized_pnl_sol, CASE WHEN settlement_close_sol_proceeds_usd IS NULL THEN NULL ELSE printf('%!.17g', settlement_close_sol_proceeds_usd) END AS settlement_close_sol_proceeds_usd, CASE WHEN valuation_anchor_quote_price_usd IS NULL THEN NULL ELSE printf('%!.17g', valuation_anchor_quote_price_usd) END AS valuation_anchor_quote_price_usd, CASE WHEN settlement_direct_leg_proceeds_usd IS NULL THEN NULL ELSE printf('%!.17g', settlement_direct_leg_proceeds_usd) END AS settlement_direct_leg_proceeds_usd, CAST(entry_distribution AS TEXT) AS entry_distribution, CASE WHEN redistribution_anchor_bin_id IS NULL THEN NULL ELSE printf('%!.17g', redistribution_anchor_bin_id) END AS redistribution_anchor_bin_id, CAST(venue AS TEXT) AS venue, CAST(position_kind AS TEXT) AS position_kind, CAST(nft_mint AS TEXT) AS nft_mint, CAST(nft_token_account AS TEXT) AS nft_token_account, CAST(lp_mint AS TEXT) AS lp_mint, CASE WHEN lower_tick IS NULL THEN NULL ELSE printf('%!.17g', lower_tick) END AS lower_tick, CASE WHEN upper_tick IS NULL THEN NULL ELSE printf('%!.17g', upper_tick) END AS upper_tick, CASE WHEN tick_spacing IS NULL THEN NULL ELSE printf('%!.17g', tick_spacing) END AS tick_spacing, CAST(liquidity_atomic AS TEXT) AS liquidity_atomic, CAST(locked_liquidity_atomic AS TEXT) AS locked_liquidity_atomic, CAST(exit_blocked_reason AS TEXT) AS exit_blocked_reason, CAST(token_x_mint AS TEXT) AS token_x_mint, CAST(token_y_mint AS TEXT) AS token_y_mint, CAST(settlement_direct_leg_atomics_json AS TEXT) AS settlement_direct_leg_atomics_json, CASE WHEN cumulative_fees_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', cumulative_fees_claimed_sol) END AS cumulative_fees_claimed_sol, CASE WHEN cumulative_rewards_claimed_sol IS NULL THEN NULL ELSE printf('%!.17g', cumulative_rewards_claimed_sol) END AS cumulative_rewards_claimed_sol, CASE WHEN entry_mcap_usd IS NULL THEN NULL ELSE printf('%!.17g', entry_mcap_usd) END AS entry_mcap_usd, CAST(chain_id AS TEXT) AS chain_id FROM positions WHERE close_pending_verification_at IS NOT NULL AND closed_at IS NULL AND paper_exited_at IS NULL ORDER BY rowid ASC";

export const HARNESS_SNAPSHOT_CLOSED_USD_SQL =
  "SELECT printf('%!.17g', COALESCE(SUM(realized_pnl_usd), 0)) AS s FROM positions WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL AND realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308";

export const HARNESS_SNAPSHOT_CLOSED_SOL_SQL =
  "SELECT CASE WHEN SUM(realized_pnl_sol) IS NULL THEN NULL ELSE printf('%!.17g', SUM(realized_pnl_sol)) END AS s, printf('%!.17g', COUNT(realized_pnl_sol)) AS n FROM positions WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL AND realized_pnl_sol IS NOT NULL AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308";

const tableDocSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string().nullable())),
});

export const harnessLedgerSnapshotDocSchema = z.object({
  active_positions: tableDocSchema,
  pending_close_positions: tableDocSchema,
  closed_realized_pnl_usd: z.string(),
  closed_realized_pnl_sol: z.string().nullable(),
});

export type HarnessLedgerSnapshotTableDoc = z.infer<typeof tableDocSchema>;
export type HarnessLedgerSnapshotDoc = z.infer<typeof harnessLedgerSnapshotDocSchema>;

const rowRecordSchema = z.record(z.string(), z.string().nullable());
const usdRowSchema = z.object({ s: z.string() });
const solRowSchema = z.object({ s: z.string().nullable(), n: z.string() });

function readRows(db: Database, sql: string): Array<Array<string | null>> {
  const rows = z.array(rowRecordSchema).parse(db.query(sql).all());
  return rows.map((row) => HARNESS_LEDGER_SNAPSHOT_COLUMNS.map((column) => row[column] ?? null));
}

export function readHarnessLedgerSnapshotDoc(dbPath: string): HarnessLedgerSnapshotDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const active = readRows(db, HARNESS_SNAPSHOT_ACTIVE_POSITIONS_SQL);
    const pending = readRows(db, HARNESS_SNAPSHOT_PENDING_POSITIONS_SQL);
    const usdRow = usdRowSchema.parse(db.query(HARNESS_SNAPSHOT_CLOSED_USD_SQL).get());
    const solRow = solRowSchema.parse(db.query(HARNESS_SNAPSHOT_CLOSED_SOL_SQL).get());
    const closedSol = Number(solRow.n) === 0 ? null : solRow.s;
    return {
      active_positions: { columns: [...HARNESS_LEDGER_SNAPSHOT_COLUMNS], rows: active },
      pending_close_positions: { columns: [...HARNESS_LEDGER_SNAPSHOT_COLUMNS], rows: pending },
      closed_realized_pnl_usd: usdRow.s,
      closed_realized_pnl_sol: closedSol,
    };
  } finally {
    db.close();
  }
}

/** Canonical JSON text (no whitespace) for byte comparison. */
export function canonicalHarnessLedgerSnapshotDocument(doc: HarnessLedgerSnapshotDoc): string {
  return JSON.stringify({
    active_positions: doc.active_positions,
    pending_close_positions: doc.pending_close_positions,
    closed_realized_pnl_usd: doc.closed_realized_pnl_usd,
    closed_realized_pnl_sol: doc.closed_realized_pnl_sol,
  });
}
