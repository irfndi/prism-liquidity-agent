import type { DbRow } from "./context.js";
import type { VenueChainId, VenueId } from "../venue.js";
import {
  nullableBooleanColumn,
  nullableNumberColumn,
  nullableTextColumn,
  numberColumn,
  parseVenueChainId,
  parseVenueId,
  presentTextColumn,
  textColumn,
} from "./context.js";

export type PositionEventType =
  | "ENTER"
  | "EXIT"
  | "EXIT_ATTEMPT"
  | "REBALANCE"
  | "CLAIM"
  | "COMPOUND";

/**
 * One read-transaction view of the position ledger consumed by the harness
 * read model: active rows, pending-close rows, and the closed-ledger realized
 * totals all come from the same SQLite snapshot so a concurrent close can
 * neither double-count nor disappear mid-read.
 */
export interface HarnessPositionSnapshot {
  readonly activePositions: ReadonlyArray<PositionRecord>;
  readonly pendingClosePositions: ReadonlyArray<PositionRecord>;
  readonly closedRealizedPnlUsd: number;
  readonly closedRealizedPnlSol: number | null;
  /**
   * True when any component read failed; the arrays/totals are then PARTIAL
   * (successful legs only) and an empty list does not prove a flat ledger.
   * The atomic transaction read never sets this (it fails as a whole).
   */
  readonly readFailed: boolean;
}

export interface PositionRecord {
  /**
   * Position identity and primary key: the on-chain position pubkey for live
   * positions, a stable synthetic `paper-<pool>-<uuid>` id for paper
   * positions (legacy migrated paper rows use `paper-<pool>`).
   */
  positionId: string;
  poolAddress: string;
  positionPubKey: string | null;
  depositedUsd: number;
  currentValueUsd: number;
  /**
   * Runtime-only provenance for currentValueUsd, stamped by the per-cycle
   * value refresh: true when the mark values the holdings a close would
   * withdraw at CURRENT market inputs (a fresh on-chain position value, or a
   * paper CLMM/settlement mark priced from a fresh pool state). False for a
   * live fallback (HODL/deposit) or a paper mark priced from a cached pool
   * state — P&L-gated rules must treat that as unknown. Not persisted.
   */
  valueMarkKnown?: boolean;
  /**
   * Runtime-only lifetime range counters hydrated from position metadata
   * (`position_range_stats:<positionId>`) for analytics/display. Not DB
   * columns; absent on legacy rows.
   */
  inRangeMs?: number | null | undefined;
  trackedRangeMs?: number | null | undefined;
  tokenXSymbol: string;
  tokenYSymbol: string;
  /** Pool leg mints (base58), persisted for orphan-settlement attribution. */
  tokenXMint?: string | null | undefined;
  tokenYMint?: string | null | undefined;
  activeBinId: number;
  lowerBinId: number;
  upperBinId: number;
  timestamp: number;
  outOfRangeSince: number | null;
  /**
   * Runtime-only OOR side stamped by range tracking: "above" when the active
   * bin is above the effective funded range (all-quote upper-OOR), "below"
   * when below it (all-base lower-OOR), null in range. Not persisted.
   */
  oorSide?: "above" | "below" | null | undefined;
  oorCycleCount: number;
  lastFeeClaimAt: number;
  trailingStopThreshold: number | null;
  highestValueUsd: number | null;
  lastRebalanceAt: number;
  paperExitedAt: number | null;
  entrySignalTimestamp: number | null;
  entrySignalSnapshotId: number | null;
  entryPriceUsd: number | null;
  entryAmountXUsd: number | null;
  entryAmountYUsd: number | null;
  cumulativeFeesClaimedUsd: number;
  cumulativeRewardsClaimedUsd: number;
  /**
   * Event-time SOL valuation of fee/reward claims (migration v52). NULL on
   * legacy rows or after an unpriceable flow = unknown (never 0-filled).
   */
  cumulativeFeesClaimedSol?: number | null | undefined;
  cumulativeRewardsClaimedSol?: number | null | undefined;
  closedAt: number | null;
  realizedPnlUsd: number | null;
  /**
   * SOL price (USD/SOL) captured at ENTER for SOL-denominated realized PnL.
   * NULL on legacy/external rows (unknown) → realizedPnlSol stays null.
   */
  entrySolPriceUsd?: number | null;
  /**
   * Market cap (USD) of the pool's non-major leg stamped at ENTER (migration
   * v62) for the market-cap thesis-break stop. Carried across rebalances;
   * NULL on legacy/undatapi rows (unknown) and the stop fails open.
   */
  entryMcapUsd?: number | null | undefined;
  /**
   * Realized PnL denominated in SOL (proceeds at exit SOL price minus basis
   * at entry SOL price; see computeRealizedPnlSol). NULL when the USD figure
   * is unpriced or either SOL price is unknown.
   */
  realizedPnlSol?: number | null;
  /** Fallen-angel position mode: "fallen-angel" when active, else null. */
  positionMode?: string | null;
  /** Serialized TP-ladder JSON (see engine/tp-ladder.ts); null for non-FA. */
  tpLadderJson?: string | null;
  /** Invalidation stop price; null for non-FA positions. */
  invalidationStopPrice?: number | null;
  /** Runner-mode entry (Heart Attack): true when this launch position was
   *  entered dip-anchored; the exit drawdown selection is pinned to the
   *  ENTRY mode, not the current global flag (restart-safe). */
  launchRunner?: boolean | null;
  /** Runner scale-in state (Heart Attack step 2): steps taken + the band's
   *  anchor price. Persisted so a restart cannot re-scale a filled position. */
  launchRunnerSteps?: number | null;
  launchRunnerAnchorPrice?: number | null;
  /**
   * CLMM valuation anchor (paper marks): price, bin and position value at
   * the last range-establishing event (ENTER, or REBALANCE which moves the
   * range). NULL on legacy rows → fall back to the entry anchor.
   */
  valuationAnchorPriceUsd?: number | null;
  valuationAnchorBinId?: number | null;
  valuationAnchorValueUsd?: number | null;
  /** Quote-token (token Y) USD price at the valuation anchor (#325). NULL on
   *  legacy/external rows → paper marks keep the legacy quote-as-$1 value. */
  valuationAnchorQuotePriceUsd?: number | null;
  /**
   * Cash spent at entry BEYOND the deposit — position/bin-array/ATA rent,
   * entry tx fee, wSOL wrap rent — measured from the wallet delta around the
   * entry transaction. It comes back as a rent refund inside the measured
   * exit delta, so the exit subtracts it to keep both sides of realized PnL
   * deposit-only. NULL on legacy rows → no subtraction (old behaviour).
   */
  entryOverheadUsd?: number | null | undefined;
  /** Direct SOL returned by the close transaction, kept separate from swap proceeds. */
  settlementCloseSolProceedsUsd?: number | null | undefined;
  /**
   * All direct-leg cash from the close tx (native SOL delta incl. rent refund
   * + stablecoin legs), kept separate from swap proceeds. NULL on legacy
   * rows → composition falls back to `settlementCloseSolProceedsUsd` (v35).
   */
  settlementDirectLegProceedsUsd?: number | null | undefined;
  /**
   * Raw direct-leg atomics (JSON) behind `settlementDirectLegProceedsUsd`:
   * native SOL lamports + stablecoin legs/rewards. Persisted so a transient
   * exit-time price outage can be repriced at settlement finalization.
   */
  settlementDirectLegAtomicsJson?: string | null | undefined;
  /** Durable marker for a close whose chain outcome is not yet known. */
  closePendingVerificationAt?: number | null | undefined;
  /** Deposit distribution the position was ENTERed with ("spot" | "curve" |
   *  "bidask"), stamped at ENTER (migration v40). NULL on legacy/external
   *  rows → rebalance falls back to Spot. Preserved through rebalances so a
   *  curve/bidask entry does not silently become Spot at the first reshape. */
  entryDistribution?: string | null | undefined;
  /** Active bin at the last range-establishing event (ENTER/REBALANCE/
   *  RESHAPE) — the Reshape-Liquidity drift anchor. NULL on legacy rows →
   *  reshape falls back to the valuation anchor bin, then stays quiet. */
  redistributionAnchorBinId?: number | null | undefined;
  /**
   * Venue identity (migration v41). Omitted or NULL on legacy rows persists
   * and reads as "meteora-dlmm" (the historical sole venue).
   */
  venue?: VenueId | undefined;
  /**
   * Chain identity (migration v63). Omitted or NULL on legacy rows persists
   * the descriptor chain for the row's venue and reads as "solana".
   */
  chainId?: VenueChainId | undefined;
  /**
   * Venue-neutral position descriptor (migration v41). NULL on legacy/external
   * rows; existing DLMM bin columns remain authoritative for DLMM positions.
   */
  positionKind?: string | null | undefined;
  nftMint?: string | null | undefined;
  nftTokenAccount?: string | null | undefined;
  lpMint?: string | null | undefined;
  lowerTick?: number | null | undefined;
  upperTick?: number | null | undefined;
  tickSpacing?: number | null | undefined;
  /** Position liquidity in atomic units, persisted as a decimal string (bigint). */
  liquidityAtomic?: string | null | undefined;
  /** Locked/vesting liquidity in atomic units (e.g. DAMM v2 locks). */
  lockedLiquidityAtomic?: string | null | undefined;
  /** Reason a full exit is currently blocked on-chain (e.g. vesting lock). */
  exitBlockedReason?: string | null | undefined;
}

export interface PositionEventRecord {
  id: string;
  poolAddress: string;
  positionPubKey: string | null;
  positionId: string | null;
  event: PositionEventType;
  valueUsd: number | null;
  feesUsd: number | null;
  /** Event-time SOL valuation of `valueUsd` (v52); null = unknown/legacy. */
  valueSol?: number | null | undefined;
  /** Event-time SOL valuation of `feesUsd` (v52); null = unknown/legacy. */
  feesSol?: number | null | undefined;
  /** Validated SOL price used for this event's SOL fields (v52); null = unknown. */
  solPriceUsd?: number | null | undefined;
  price: number | null;
  metadata: string | null;
  createdAt: number;
}

function rowToPosition(row: DbRow): PositionRecord {
  return {
    positionId: String(row.position_id),
    poolAddress: String(row.pool_address),
    positionPubKey: presentTextColumn(row.position_pubkey),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    tokenXSymbol: textColumn(row.token_x_symbol, ""),
    tokenYSymbol: textColumn(row.token_y_symbol, ""),
    tokenXMint: nullableTextColumn(row.token_x_mint),
    tokenYMint: nullableTextColumn(row.token_y_mint),
    activeBinId: numberColumn(row.active_bin_id, 0),
    lowerBinId: numberColumn(row.lower_bin_id, 0),
    upperBinId: numberColumn(row.upper_bin_id, 0),
    timestamp: numberColumn(row.timestamp, 0),
    outOfRangeSince: nullableNumberColumn(row.out_of_range_since),
    oorCycleCount: numberColumn(row.oor_cycle_count, 0),
    lastFeeClaimAt: numberColumn(row.last_fee_claim_at, 0),
    trailingStopThreshold: nullableNumberColumn(row.trailing_stop_threshold),
    highestValueUsd: nullableNumberColumn(row.highest_value_usd),
    lastRebalanceAt: numberColumn(row.last_rebalance_at, 0),
    paperExitedAt: nullableNumberColumn(row.paper_exited_at),
    entrySignalTimestamp: nullableNumberColumn(row.entry_signal_timestamp),
    entrySignalSnapshotId: nullableNumberColumn(row.entry_signal_snapshot_id),
    entryPriceUsd: nullableNumberColumn(row.entry_price_usd),
    entryAmountXUsd: nullableNumberColumn(row.entry_amount_x_usd),
    entryAmountYUsd: nullableNumberColumn(row.entry_amount_y_usd),
    cumulativeFeesClaimedUsd: numberColumn(row.cumulative_fees_claimed_usd, 0),
    cumulativeRewardsClaimedUsd: numberColumn(row.cumulative_rewards_claimed_usd, 0),
    cumulativeFeesClaimedSol: nullableNumberColumn(row.cumulative_fees_claimed_sol),
    cumulativeRewardsClaimedSol: nullableNumberColumn(row.cumulative_rewards_claimed_sol),
    closedAt: nullableNumberColumn(row.closed_at),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
    entrySolPriceUsd: nullableNumberColumn(row.entry_sol_price_usd),
    entryMcapUsd: nullableNumberColumn(row.entry_mcap_usd),
    realizedPnlSol: nullableNumberColumn(row.realized_pnl_sol),
    positionMode: nullableTextColumn(row.position_mode),
    launchRunner: nullableBooleanColumn(row.launch_runner),
    launchRunnerSteps: nullableNumberColumn(row.launch_runner_steps),
    launchRunnerAnchorPrice: nullableNumberColumn(row.launch_runner_anchor_price),
    valuationAnchorPriceUsd: nullableNumberColumn(row.valuation_anchor_price_usd),
    valuationAnchorBinId: nullableNumberColumn(row.valuation_anchor_bin_id),
    valuationAnchorValueUsd: nullableNumberColumn(row.valuation_anchor_value_usd),
    valuationAnchorQuotePriceUsd: nullableNumberColumn(row.valuation_anchor_quote_price_usd),
    entryOverheadUsd: nullableNumberColumn(row.entry_overhead_usd),
    settlementCloseSolProceedsUsd: nullableNumberColumn(row.settlement_close_sol_proceeds_usd),
    settlementDirectLegProceedsUsd: nullableNumberColumn(row.settlement_direct_leg_proceeds_usd),
    settlementDirectLegAtomicsJson: nullableTextColumn(row.settlement_direct_leg_atomics_json),
    closePendingVerificationAt: nullableNumberColumn(row.close_pending_verification_at),
    tpLadderJson: nullableTextColumn(row.tp_ladder_json),
    invalidationStopPrice: nullableNumberColumn(row.invalidation_stop_price),
    entryDistribution: nullableTextColumn(row.entry_distribution),
    redistributionAnchorBinId: nullableNumberColumn(row.redistribution_anchor_bin_id),
    venue: parseVenueId(row.venue),
    chainId: parseVenueChainId(row.chain_id),
    positionKind: nullableTextColumn(row.position_kind),
    nftMint: nullableTextColumn(row.nft_mint),
    nftTokenAccount: nullableTextColumn(row.nft_token_account),
    lpMint: nullableTextColumn(row.lp_mint),
    lowerTick: nullableNumberColumn(row.lower_tick),
    upperTick: nullableNumberColumn(row.upper_tick),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    liquidityAtomic: nullableTextColumn(row.liquidity_atomic),
    lockedLiquidityAtomic: nullableTextColumn(row.locked_liquidity_atomic),
    exitBlockedReason: nullableTextColumn(row.exit_blocked_reason),
  };
}

function rowToPositionEvent(row: DbRow): PositionEventRecord {
  return {
    id: String(row.id),
    poolAddress: String(row.pool_address),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    positionPubKey: row.position_pubkey ? String(row.position_pubkey as unknown) : null,
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    positionId: row.position_id ? String(row.position_id as unknown) : null,
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    event: String(row.event) as PositionEventType,
    valueUsd: nullableNumberColumn(row.value_usd),
    feesUsd: nullableNumberColumn(row.fees_usd),
    valueSol: nullableNumberColumn(row.value_sol),
    feesSol: nullableNumberColumn(row.fees_sol),
    solPriceUsd: nullableNumberColumn(row.sol_price_usd),
    price: nullableNumberColumn(row.price),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    metadata: row.metadata != null ? String(row.metadata as unknown) : null,
    createdAt: Number(row.created_at ?? 0),
  };
}

export { rowToPosition, rowToPositionEvent };

/**
 * Non-enumerable marker attached to the real `DbLive` `DbApi` instance. It
 * certifies the handle is backed by a SQLite file that the Blood read-only
 * ledger kernels can open directly, so the harness read model can take the
 * Blood snapshot instead of the TypeScript `DbApi` read. Test doubles that
 * spread or override the handle lose the marker and stay on the TS path.
 */
export const BLOOD_LEDGER_BACKED = Symbol.for("prism.bloodLedgerBacked");
