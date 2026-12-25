import { Effect, Schema } from "effect";
import type { Database } from "bun:sqlite";
import { auditRows, readClosedPositionsSince } from "../pnl-audit.js";
import type { PnlAudit } from "../pnl-audit.js";
import {
  assertFiniteNonNegative,
  assertFiniteNumber,
  assertNonEmptyString,
  assertValidPositionRecord,
} from "../invariants.js";
import type { HarnessPositionSnapshot, PositionRecord } from "./position-types.js";
import { rowToPosition } from "./position-types.js";
import {
  DbRow,
  nullableNumberColumn,
  numberColumn,
  orNull,
  queryAll,
  queryOne,
  requireOneChange,
  runOne,
  tryDb,
  writeBooleanColumn,
} from "./context.js";
import { stampSystemOneObservedLabelsForPosition } from "./systemone-labels.js";
import { createLogger } from "../logger.js";
const log = createLogger("db/positions");

const PrepFeeReceiptSchema = Schema.Struct({
  feeUsd: Schema.optional(Schema.Union([Schema.Number, Schema.Null])),
});
/**
 * A historical USD cost converted to lamports at the SOL price that applied when
 * it was recorded. `null` when either side is unusable — a row measured before
 * the price was stamped contributes no sample rather than a priced guess.
 */
function usdAtPriceToLamports(
  usd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): number | null {
  if (usd == null || solPriceUsd == null) return null;
  if (!Number.isFinite(usd) || !Number.isFinite(solPriceUsd) || usd <= 0 || solPriceUsd <= 0) {
    return null;
  }
  const lamports = (usd / solPriceUsd) * 1e9;
  return Number.isFinite(lamports) && lamports > 0 ? lamports : null;
}

const PrepFeeMetadataSchema = Schema.Struct({
  prepReceipts: Schema.optional(Schema.Array(PrepFeeReceiptSchema)),
});
const PrepFeeMetadataJson = Schema.fromJsonString(PrepFeeMetadataSchema);
/** A row written by a caller that pre-stringified its metadata arrives as a
 *  JSON string containing a JSON string; accept both shapes rather than
 *  silently contributing no samples. */
const PrepFeeMetadataLoose = Schema.fromJsonString(
  Schema.Union([PrepFeeMetadataSchema, Schema.String]),
);

/**
 * Confirmed prep-swap fees out of one ENTER event's metadata. Deliberately
 * total and silent: a legacy or truncated metadata blob contributes no samples
 * rather than failing the read (the reserve derivation has a static fallback).
 */
function readPrepReceiptFees(metadata: string): number[] {
  let parsed: Schema.Schema.Type<typeof PrepFeeMetadataSchema>;
  try {
    const loose = Schema.decodeUnknownSync(PrepFeeMetadataLoose)(metadata);
    if (Schema.is(Schema.String)(loose)) {
      parsed = Schema.decodeUnknownSync(PrepFeeMetadataJson)(loose);
    } else {
      parsed = loose;
    }
  } catch {
    return [];
  }
  const fees: number[] = [];
  for (const receipt of parsed.prepReceipts ?? []) {
    const feeUsd = receipt.feeUsd;
    if (feeUsd != null && Number.isFinite(feeUsd) && feeUsd > 0) fees.push(feeUsd);
  }
  return fees;
}

interface ClosedPnlObservationQuery {
  /** Restrict to these pools (per-pool index seeks, newest-first per pool). */
  readonly poolAddresses?: ReadonlyArray<string> | undefined;
  /** Newest closed rows fetched per pool when poolAddresses is supplied. */
  readonly perPoolLimit?: number | undefined;
}

interface PositionStore {
  readonly savePosition: (pos: {
    positionId: string;
    poolAddress: string;
    positionPubKey: string | null;
    depositedUsd: number;
    currentValueUsd: number;
    tokenXSymbol: string;
    tokenYSymbol: string;
    tokenXMint?: string | null | undefined;
    tokenYMint?: string | null | undefined;
    activeBinId: number;
    lowerBinId: number;
    upperBinId: number;
    timestamp: number;
    outOfRangeSince: number | null;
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
    cumulativeFeesClaimedSol?: number | null | undefined;
    cumulativeRewardsClaimedSol?: number | null | undefined;
    closedAt: number | null;
    realizedPnlUsd: number | null;
    entrySolPriceUsd?: number | null;
    realizedPnlSol?: number | null;
    positionMode?: string | null;
    tpLadderJson?: string | null;
    invalidationStopPrice?: number | null;
    launchRunner?: boolean | null;
    launchRunnerSteps?: number | null;
    launchRunnerAnchorPrice?: number | null;
    valuationAnchorPriceUsd?: number | null;
    valuationAnchorBinId?: number | null;
    valuationAnchorValueUsd?: number | null;
    valuationAnchorQuotePriceUsd?: number | null;
    entryOverheadUsd?: number | null | undefined;
    settlementCloseSolProceedsUsd?: number | null | undefined;
    settlementDirectLegProceedsUsd?: number | null | undefined;
    settlementDirectLegAtomicsJson?: string | null | undefined;
    entryDistribution?: string | null | undefined;
    redistributionAnchorBinId?: number | null | undefined;
  }) => Effect.Effect<void, Error>;
  readonly getPosition: (positionId: string) => Effect.Effect<
    {
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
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
      cumulativeFeesClaimedSol?: number | null | undefined;
      cumulativeRewardsClaimedSol?: number | null | undefined;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
      entryDistribution?: string | null | undefined;
      redistributionAnchorBinId?: number | null | undefined;
    } | null,
    Error
  >;
  readonly getAllPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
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
      cumulativeFeesClaimedSol?: number | null | undefined;
      cumulativeRewardsClaimedSol?: number | null | undefined;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;
  readonly getPaperExitedPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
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
      cumulativeFeesClaimedSol?: number | null | undefined;
      cumulativeRewardsClaimedSol?: number | null | undefined;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;
  readonly getClosedPnlObservations?: (query?: ClosedPnlObservationQuery) => Effect.Effect<
    ReadonlyArray<{
      readonly positionId: string;
      readonly poolAddress: string;
      readonly realizedPnlUsd: number | null;
      readonly depositedUsd?: number | null;
      readonly closedAt?: number | null;
    }>,
    Error
  >;
  readonly getClosedPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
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
      cumulativeFeesClaimedSol?: number | null | undefined;
      cumulativeRewardsClaimedSol?: number | null | undefined;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;

  readonly getClosedPositionsSince?:
    | ((sinceMs: number) => Effect.Effect<
        ReadonlyArray<{
          positionId: string;
          poolAddress: string;
          positionPubKey: string | null;
          depositedUsd: number;
          currentValueUsd: number;
          tokenXSymbol: string;
          tokenYSymbol: string;
          tokenXMint?: string | null | undefined;
          tokenYMint?: string | null | undefined;
          activeBinId: number;
          lowerBinId: number;
          upperBinId: number;
          timestamp: number;
          outOfRangeSince: number | null;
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
          cumulativeFeesClaimedSol?: number | null | undefined;
          cumulativeRewardsClaimedSol?: number | null | undefined;
          closedAt: number | null;
          realizedPnlUsd: number | null;
          entrySolPriceUsd?: number | null;
          realizedPnlSol?: number | null;
          positionMode?: string | null;
          tpLadderJson?: string | null;
          invalidationStopPrice?: number | null;
          launchRunner?: boolean | null;
          launchRunnerSteps?: number | null;
          launchRunnerAnchorPrice?: number | null;
          valuationAnchorPriceUsd?: number | null;
          valuationAnchorBinId?: number | null;
          valuationAnchorValueUsd?: number | null;
          valuationAnchorQuotePriceUsd?: number | null;
          entryOverheadUsd?: number | null | undefined;
          settlementCloseSolProceedsUsd?: number | null | undefined;
          settlementDirectLegProceedsUsd?: number | null | undefined;
          settlementDirectLegAtomicsJson?: string | null | undefined;
          closePendingVerificationAt?: number | null | undefined;
        }>,
        Error
      >)
    | undefined;
  readonly getRecentClosedRealizations: (input: {
    readonly limit: number;
    readonly useSol: boolean;
    readonly sinceClosedAtMs?: number | undefined;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly realizedPnlUsd: number | null;
      readonly realizedPnlSol: number | null;
      readonly closedAt: number | null;
    }>,
    Error
  >;
  readonly getDailyRealizedPnlSum: (dayStartMs: number) => Effect.Effect<number, Error>;
  readonly getRealizedPnlTotal?: () => Effect.Effect<number, Error>;
  readonly getClosedRealizedTotals?: () => Effect.Effect<
    {
      readonly realizedPnlUsd: number;
      readonly realizedPnlSol: number | null;
    },
    Error
  >;
  readonly readHarnessPositionSnapshot?: () => Effect.Effect<HarnessPositionSnapshot, Error>;
  readonly getDailyRealizedPnlSumSol?:
    | ((dayStartMs: number) => Effect.Effect<number, Error>)
    | undefined;
  readonly getHotWindowRealizedSumSince: (dayStartMs: number) => Effect.Effect<number, Error>;
  readonly getLatestHotWindowLossCloseAt?: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<number | null, Error>;
  /**
   * AX-DERIVE measurement seam for the SOL lamport reserves: the measured cost
   * of transactions the engine actually submitted. `entryOverheadsUsd` is the
   * on-chain entry overhead recorded per position; `prepTxFeesUsd` is the
   * confirmed fee of individual prep-swap transactions (rent excluded, which is
   * what lets the gas reserve stay fee-only). Absent on older stores, in which
   * case the reserve derivation falls back to its static floor.
   */
  readonly getMeasuredSolCostSamples?: (limit: number) => Effect.Effect<
    {
      readonly entryOverheadsLamports: readonly number[];
      readonly prepTxFeesLamports: readonly number[];
      readonly unpricedEntryOverheads: number;
      readonly unpricedPrepFees: number;
    },
    Error
  >;
  readonly getLatestPoolLosingClose?: (poolAddress: string) => Effect.Effect<
    {
      readonly positionId: string;
      readonly realizedPnlUsd: number;
      readonly closedAt: number;
    } | null,
    Error
  >;
  readonly countPoolClosedEntriesOpenedOnDay: (
    poolAddress: string,
    dayStartMs: number,
  ) => Effect.Effect<number, Error>;
  readonly getPaperClosedRealizedSum: () => Effect.Effect<number, Error>;
  readonly auditRecentCloses?: (sinceMs: number) => Effect.Effect<PnlAudit | null, Error>;
  readonly deletePosition: (positionId: string) => Effect.Effect<void, Error>;
  readonly clearPositionEntrySolPrice: (positionId: string) => Effect.Effect<void, Error>;
  readonly markPaperExited: (positionId: string) => Effect.Effect<void, Error>;
  readonly closePosition: (
    positionId: string,
    realizedPnlUsd: number | null,
    realizedPnlSol?: number | null,
    currentValueUsd?: number | null,
  ) => Effect.Effect<void, Error>;
  readonly markClosePendingVerification: (
    positionId: string,
    at: number,
  ) => Effect.Effect<void, Error>;
  readonly clearClosePendingVerification: (positionId: string) => Effect.Effect<void, Error>;
  readonly getPendingCloseVerificationPositions: () => Effect.Effect<ReadonlyArray<string>, Error>;
  readonly updatePositionValue: (
    positionId: string,
    currentValueUsd: number,
    highestValueUsd?: number,
  ) => Effect.Effect<void, Error>;
  readonly updatePositionCycleState: (
    positionId: string,
    state: {
      readonly currentValueUsd: number;
      readonly highestValueUsd: number | null;
      readonly cumulativeFeesClaimedUsd: number;
      readonly outOfRangeSince: number | null;
      readonly oorCycleCount: number;
    },
  ) => Effect.Effect<void, Error>;
}

export function createPositionStore(db: Database): PositionStore {
  return {
    // Migration v41 venue identity + venue-neutral descriptor: venue is a
    // full-replace identity field (omitted normalizes to 'meteora-dlmm'),
    // and the nullable descriptor columns are full-replace so lock /
    // exit-blocked state can be cleared back to NULL.
    savePosition: (pos: PositionRecord) =>
      tryDb(() => {
        assertValidPositionRecord(pos, { fn: "savePosition" });
        runOne(
          db,
          `INSERT INTO positions (
              position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
              token_x_symbol, token_y_symbol, token_x_mint, token_y_mint,
              active_bin_id, lower_bin_id, upper_bin_id,
              timestamp, out_of_range_since, oor_cycle_count, last_fee_claim_at,
              trailing_stop_threshold, highest_value_usd, last_rebalance_at, paper_exited_at,
              entry_signal_timestamp,
              entry_signal_snapshot_id,
              entry_price_usd, entry_amount_x_usd, entry_amount_y_usd,
              cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd,
              cumulative_fees_claimed_sol, cumulative_rewards_claimed_sol,
              closed_at, realized_pnl_usd,
              position_mode, tp_ladder_json, invalidation_stop_price, launch_runner,
              launch_runner_steps, launch_runner_anchor_price,
              valuation_anchor_price_usd, valuation_anchor_bin_id, valuation_anchor_value_usd,
              valuation_anchor_quote_price_usd,
              entry_overhead_usd, entry_sol_price_usd, realized_pnl_sol,
              settlement_close_sol_proceeds_usd, settlement_direct_leg_proceeds_usd,
              settlement_direct_leg_atomics_json,
              entry_distribution, redistribution_anchor_bin_id,
              venue, position_kind, nft_mint, nft_token_account, lp_mint, lower_tick,
              upper_tick, tick_spacing, liquidity_atomic, locked_liquidity_atomic,
              exit_blocked_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(position_id) DO UPDATE SET
              pool_address = excluded.pool_address,
              position_pubkey = COALESCE(excluded.position_pubkey, positions.position_pubkey),
              deposited_usd = excluded.deposited_usd,
              current_value_usd = excluded.current_value_usd,
              token_x_symbol = excluded.token_x_symbol,
              token_y_symbol = excluded.token_y_symbol,
              token_x_mint = COALESCE(excluded.token_x_mint, positions.token_x_mint),
              token_y_mint = COALESCE(excluded.token_y_mint, positions.token_y_mint),
              active_bin_id = excluded.active_bin_id,
              lower_bin_id = excluded.lower_bin_id,
              upper_bin_id = excluded.upper_bin_id,
              timestamp = excluded.timestamp,
              out_of_range_since = excluded.out_of_range_since,
              oor_cycle_count = excluded.oor_cycle_count,
              last_fee_claim_at = excluded.last_fee_claim_at,
              trailing_stop_threshold = excluded.trailing_stop_threshold,
              highest_value_usd = excluded.highest_value_usd,
              last_rebalance_at = excluded.last_rebalance_at,
              paper_exited_at = excluded.paper_exited_at,
              entry_signal_timestamp = excluded.entry_signal_timestamp,
              entry_signal_snapshot_id = excluded.entry_signal_snapshot_id,
              entry_price_usd = COALESCE(excluded.entry_price_usd, positions.entry_price_usd),
              entry_amount_x_usd = COALESCE(excluded.entry_amount_x_usd, positions.entry_amount_x_usd),
              entry_amount_y_usd = COALESCE(excluded.entry_amount_y_usd, positions.entry_amount_y_usd),
              cumulative_fees_claimed_usd = excluded.cumulative_fees_claimed_usd,
              cumulative_rewards_claimed_usd = excluded.cumulative_rewards_claimed_usd,
              -- Per-flow SOL cumulatives are replaced (not COALESCEd): NULL
              -- means an exact SOL total is unknown (legacy or an unpriceable
              -- flow), which must stay distinct from a measured 0.
              cumulative_fees_claimed_sol = excluded.cumulative_fees_claimed_sol,
              cumulative_rewards_claimed_sol = excluded.cumulative_rewards_claimed_sol,
              closed_at = excluded.closed_at,
              realized_pnl_usd = excluded.realized_pnl_usd,
              position_mode = COALESCE(excluded.position_mode, positions.position_mode),
              tp_ladder_json = COALESCE(excluded.tp_ladder_json, positions.tp_ladder_json),
              invalidation_stop_price = COALESCE(
                excluded.invalidation_stop_price,
                positions.invalidation_stop_price
              ),
              launch_runner = COALESCE(excluded.launch_runner, positions.launch_runner),
              launch_runner_steps = COALESCE(excluded.launch_runner_steps, positions.launch_runner_steps),
              launch_runner_anchor_price = COALESCE(
                excluded.launch_runner_anchor_price,
                positions.launch_runner_anchor_price
              ),
              valuation_anchor_price_usd = COALESCE(
                excluded.valuation_anchor_price_usd,
                positions.valuation_anchor_price_usd
              ),
              valuation_anchor_bin_id = COALESCE(
                excluded.valuation_anchor_bin_id,
                positions.valuation_anchor_bin_id
              ),
              valuation_anchor_value_usd = COALESCE(
                excluded.valuation_anchor_value_usd,
                positions.valuation_anchor_value_usd
              ),
              -- Quote price is paired with the anchor price print (#325): a
              -- re-stamp (non-null price) replaces it even with NULL (unknown
              -- at the new print); otherwise the stamped quote is kept.
              valuation_anchor_quote_price_usd = CASE
                WHEN excluded.valuation_anchor_price_usd IS NOT NULL
                THEN excluded.valuation_anchor_quote_price_usd
                ELSE positions.valuation_anchor_quote_price_usd
              END,
              entry_overhead_usd = COALESCE(
                excluded.entry_overhead_usd,
                positions.entry_overhead_usd
              ),
              entry_sol_price_usd = COALESCE(
                excluded.entry_sol_price_usd,
                positions.entry_sol_price_usd
              ),
              realized_pnl_sol = excluded.realized_pnl_sol,
              settlement_close_sol_proceeds_usd = COALESCE(
                excluded.settlement_close_sol_proceeds_usd,
                positions.settlement_close_sol_proceeds_usd
              ),
              settlement_direct_leg_proceeds_usd = COALESCE(
                excluded.settlement_direct_leg_proceeds_usd,
                positions.settlement_direct_leg_proceeds_usd
              ),
              settlement_direct_leg_atomics_json = COALESCE(
                excluded.settlement_direct_leg_atomics_json,
                positions.settlement_direct_leg_atomics_json
              ),
              entry_distribution = COALESCE(
                excluded.entry_distribution,
                positions.entry_distribution
              ),
              redistribution_anchor_bin_id = COALESCE(
                excluded.redistribution_anchor_bin_id,
                positions.redistribution_anchor_bin_id
              ),
              venue = excluded.venue,
              position_kind = excluded.position_kind,
              nft_mint = excluded.nft_mint,
              nft_token_account = excluded.nft_token_account,
              lp_mint = excluded.lp_mint,
              lower_tick = excluded.lower_tick,
              upper_tick = excluded.upper_tick,
              tick_spacing = excluded.tick_spacing,
              liquidity_atomic = excluded.liquidity_atomic,
              locked_liquidity_atomic = excluded.locked_liquidity_atomic,
              exit_blocked_reason = excluded.exit_blocked_reason`,
          pos.positionId,
          pos.poolAddress,
          pos.positionPubKey,
          pos.depositedUsd,
          pos.currentValueUsd,
          pos.tokenXSymbol,
          pos.tokenYSymbol,
          orNull(pos.tokenXMint),
          orNull(pos.tokenYMint),
          pos.activeBinId,
          pos.lowerBinId,
          pos.upperBinId,
          pos.timestamp,
          pos.outOfRangeSince,
          pos.oorCycleCount,
          pos.lastFeeClaimAt,
          pos.trailingStopThreshold,
          pos.highestValueUsd,
          pos.lastRebalanceAt,
          pos.paperExitedAt,
          pos.entrySignalTimestamp,
          pos.entrySignalSnapshotId,
          pos.entryPriceUsd,
          pos.entryAmountXUsd,
          pos.entryAmountYUsd,
          pos.cumulativeFeesClaimedUsd,
          pos.cumulativeRewardsClaimedUsd,
          orNull(pos.cumulativeFeesClaimedSol),
          orNull(pos.cumulativeRewardsClaimedSol),
          pos.closedAt,
          pos.realizedPnlUsd,
          orNull(pos.positionMode),
          orNull(pos.tpLadderJson),
          orNull(pos.invalidationStopPrice),
          writeBooleanColumn(pos.launchRunner),
          orNull(pos.launchRunnerSteps),
          orNull(pos.launchRunnerAnchorPrice),
          orNull(pos.valuationAnchorPriceUsd),
          orNull(pos.valuationAnchorBinId),
          orNull(pos.valuationAnchorValueUsd),
          orNull(pos.valuationAnchorQuotePriceUsd),
          orNull(pos.entryOverheadUsd),
          orNull(pos.entrySolPriceUsd),
          orNull(pos.realizedPnlSol),
          orNull(pos.settlementCloseSolProceedsUsd),
          orNull(pos.settlementDirectLegProceedsUsd),
          orNull(pos.settlementDirectLegAtomicsJson),
          orNull(pos.entryDistribution),
          orNull(pos.redistributionAnchorBinId),
          pos.venue ?? "meteora-dlmm",
          orNull(pos.positionKind),
          orNull(pos.nftMint),
          orNull(pos.nftTokenAccount),
          orNull(pos.lpMint),
          orNull(pos.lowerTick),
          orNull(pos.upperTick),
          orNull(pos.tickSpacing),
          orNull(pos.liquidityAtomic),
          orNull(pos.lockedLiquidityAtomic),
          orNull(pos.exitBlockedReason),
        );
      }),

    getPosition: (positionId) =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          "SELECT * FROM positions WHERE position_id = ?",
          positionId,
        );
        return row ? rowToPosition(row) : null;
      }),

    getAllPositions: () =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT * FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL",
        );
        return rows.map(rowToPosition);
      }),

    getPaperExitedPositions: () =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT * FROM positions WHERE paper_exited_at IS NOT NULL ORDER BY paper_exited_at DESC",
        );
        return rows.map(rowToPosition);
      }),

    // AX-PERF: the pool kill switches and System One loss-streak input only
    // need identity + realized USD, plus cost basis (percentage materiality
    // floor) and close time (stale-close arm guard). Project those columns
    // instead of materializing the whole closed ledger (~40 cols/row,
    // unbounded lifetime history).
    getClosedPnlObservations: (query) =>
      Effect.try({
        try: () => {
          const mapRow = (row: DbRow) => ({
            positionId: String(row.position_id ?? ""),
            poolAddress: String(row.pool_address ?? ""),
            realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
            depositedUsd: numberColumn(row.deposited_usd, 0),
            closedAt: nullableNumberColumn(row.closed_at),
          });
          if (query?.poolAddresses !== undefined) {
            const poolAddresses = [...new Set(query.poolAddresses)];
            if (poolAddresses.length === 0) return [];
            const rawLimit = query.perPoolLimit ?? 25;
            const perPoolLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 25;
            const statement = db.query(
              `SELECT position_id, pool_address, realized_pnl_usd, deposited_usd,
                      COALESCE(closed_at, paper_exited_at) AS closed_at,
                      timestamp AS sort_timestamp, rowid AS sort_rowid
                   FROM positions INDEXED BY idx_positions_pool_closed_expr
                   WHERE pool_address = ?
                     AND COALESCE(closed_at, paper_exited_at) IS NOT NULL
                   ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC, rowid DESC
                   LIMIT ?`,
            );
            const rows: DbRow[] = [];
            for (const poolAddress of poolAddresses) {
              // SAFETY: the statement projects exactly the selected position columns (DbRow).
              const poolRows = statement.all(poolAddress, perPoolLimit) as DbRow[];
              rows.push(...poolRows);
            }
            rows.sort(
              (left, right) =>
                Number(right.closed_at ?? 0) - Number(left.closed_at ?? 0) ||
                Number(right.sort_timestamp ?? 0) - Number(left.sort_timestamp ?? 0) ||
                Number(right.sort_rowid ?? 0) - Number(left.sort_rowid ?? 0),
            );
            return rows.map(mapRow);
          }
          const rows = queryAll<DbRow>(
            db,
            `SELECT position_id, pool_address, realized_pnl_usd, deposited_usd,
                    COALESCE(closed_at, paper_exited_at) AS closed_at
                 FROM positions NOT INDEXED
                 WHERE closed_at IS NOT NULL OR paper_exited_at IS NOT NULL
                 ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC, rowid DESC`,
          );
          return rows.map(mapRow);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getClosedPositions: () =>
      Effect.try({
        try: () => {
          const rows = queryAll<DbRow>(
            db,
            `SELECT * FROM positions NOT INDEXED
                 WHERE closed_at IS NOT NULL OR paper_exited_at IS NOT NULL
                 ORDER BY COALESCE(closed_at, paper_exited_at) DESC`,
          );
          return rows.map(rowToPosition);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getClosedPositionsSince: (sinceMs: number) =>
      Effect.try({
        try: () => {
          const rows = queryAll<DbRow>(
            db,
            `SELECT * FROM positions INDEXED BY idx_positions_closed_expr
                 WHERE COALESCE(closed_at, paper_exited_at) >= ?
                 ORDER BY COALESCE(closed_at, paper_exited_at) DESC`,
            sinceMs,
          );
          return rows.map(rowToPosition);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    // AX-PERF: SQL-side window for the rolling halt — newest known
    // realizations only (finite bounds mirror the JS Number.isFinite
    // filter; SQLite stores NaN as NULL so IS NOT NULL covers it).
    getRecentClosedRealizations: ({ limit, useSol, sinceClosedAtMs }) =>
      tryDb(() => {
        // M1 (review): config clamps the window to >=1 but never floors;
        // a fractional LIMIT bound throws SQLITE_MISMATCH in bun:sqlite
        // (silently fail-opening the halt). Legacy JS floored — mirror it.
        const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
        const col = useSol ? "realized_pnl_sol" : "realized_pnl_usd";
        const hasSince = sinceClosedAtMs !== undefined && sinceClosedAtMs !== null;
        const rows = queryAll<DbRow>(
          db,
          `SELECT realized_pnl_usd, realized_pnl_sol,
                      COALESCE(closed_at, paper_exited_at) AS closed_at
               FROM positions INDEXED BY idx_positions_closed_expr
               WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                 AND ${col} IS NOT NULL AND ${col} > -1e308 AND ${col} < 1e308
                 ${hasSince ? "AND COALESCE(closed_at, paper_exited_at) > ?" : ""}
               ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC
               LIMIT ?`,
          ...(hasSince ? [sinceClosedAtMs] : []),
          safeLimit,
        );
        return rows.map((r) => ({
          realizedPnlUsd: r.realized_pnl_usd == null ? null : Number(r.realized_pnl_usd),
          realizedPnlSol: r.realized_pnl_sol == null ? null : Number(r.realized_pnl_sol),
          closedAt: r.closed_at == null ? null : Number(r.closed_at),
        }));
      }),

    getDailyRealizedPnlSum: (dayStartMs) =>
      Effect.try({
        try: () => {
          const row = queryOne<{ s: number }>(
            db,
            `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                 WHERE closed_at IS NOT NULL AND closed_at >= ?
                   AND realized_pnl_usd IS NOT NULL
                   AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
            dayStartMs,
          );
          return Number(row?.s ?? 0);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getRealizedPnlTotal: () =>
      Effect.try({
        try: () => {
          const row = queryOne<{ s: number }>(
            db,
            `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                 WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                   AND realized_pnl_usd IS NOT NULL
                   AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
          );
          return Number(row?.s ?? 0);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getClosedRealizedTotals: () =>
      Effect.try({
        try: () =>
          db.transaction(() => {
            const usdRow = queryOne<{ s: number }>(
              db,
              `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_usd IS NOT NULL
                     AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
            );
            const solRow = queryOne<{ s: number | null; n: number }>(
              db,
              `SELECT SUM(realized_pnl_sol) AS s, COUNT(realized_pnl_sol) AS n FROM positions
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_sol IS NOT NULL
                     AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
            );
            const solKnown =
              solRow !== null && Number(solRow.n) > 0 && solRow.s !== null
                ? Number(solRow.s)
                : null;
            return {
              realizedPnlUsd: Number(usdRow?.s ?? 0),
              realizedPnlSol: solKnown !== null && Number.isFinite(solKnown) ? solKnown : null,
            };
          })(),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    readHarnessPositionSnapshot: () =>
      Effect.try({
        try: () =>
          db.transaction(() => {
            const activeRows = queryAll<DbRow>(
              db,
              "SELECT * FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL",
            );
            const pendingRows = queryAll<DbRow>(
              db,
              "SELECT * FROM positions WHERE close_pending_verification_at IS NOT NULL AND closed_at IS NULL AND paper_exited_at IS NULL",
            );
            const usdRow = queryOne<{ s: number }>(
              db,
              `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_usd IS NOT NULL
                     AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
            );
            const solRow = queryOne<{ s: number | null; n: number }>(
              db,
              `SELECT SUM(realized_pnl_sol) AS s, COUNT(realized_pnl_sol) AS n FROM positions
                   WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL
                     AND realized_pnl_sol IS NOT NULL
                     AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
            );
            const solKnown =
              solRow !== null && Number(solRow.n) > 0 && solRow.s !== null
                ? Number(solRow.s)
                : null;
            return {
              activePositions: activeRows.map(rowToPosition),
              pendingClosePositions: pendingRows.map(rowToPosition),
              closedRealizedPnlUsd: Number(usdRow?.s ?? 0),
              closedRealizedPnlSol:
                solKnown !== null && Number.isFinite(solKnown) ? solKnown : null,
              readFailed: false,
            };
          })(),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getDailyRealizedPnlSumSol: (dayStartMs) =>
      Effect.try({
        try: () => {
          const row = queryOne<{ s: number }>(
            db,
            `SELECT COALESCE(SUM(realized_pnl_sol), 0) AS s FROM positions
                 WHERE closed_at IS NOT NULL AND closed_at >= ?
                   AND realized_pnl_sol IS NOT NULL
                   AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
            dayStartMs,
          );
          return Number(row?.s ?? 0);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getHotWindowRealizedSumSince: (dayStartMs) =>
      tryDb(() => {
        const row = queryOne<{ s: number }>(
          db,
          `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
               WHERE position_mode = 'hot-window'
                 AND COALESCE(closed_at, paper_exited_at) >= ?
                 AND COALESCE(closed_at, paper_exited_at) < ?
                 AND (realized_pnl_usd IS NULL OR (realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308))`,
          dayStartMs,
          dayStartMs + 86_400_000,
        );
        return Number(row?.s ?? 0);
      }),

    getLatestHotWindowLossCloseAt: (poolAddress, sinceMs) =>
      tryDb(() => {
        const row = queryOne<{ latest: number | null }>(
          db,
          `SELECT MAX(COALESCE(closed_at, paper_exited_at)) AS latest FROM positions
               WHERE position_mode = 'hot-window'
                 AND pool_address = ?
                 AND COALESCE(closed_at, paper_exited_at) >= ?
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd < 0
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
          poolAddress,
          sinceMs,
        );
        return row?.latest === null || row?.latest === undefined ? null : Number(row.latest);
      }),

    // Two reads over the settlement evidence the engine already keeps: measured
    // entry overheads (positions.entry_overhead_usd, written from the confirmed
    // entry transaction) and per-transaction prep fees (ENTER event metadata
    // prepReceipts[].feeUsd). Both are samples, never expectations — a missing
    // or unparseable row simply shrinks the sample and the derivation falls
    // back to its static floor.
    getMeasuredSolCostSamples: (limit) =>
      tryDb(() => {
        // Lamports, not USD: each sample is normalised at the SOL price that
        // applied WHEN IT WAS RECORDED (`entry_overhead_usd` /
        // `entry_sol_price_usd`, and a prep receipt's fee at its own position's
        // entry price). Dividing a historical USD figure by today's price would
        // rewrite the measured native fee every time SOL moves, so a reserve
        // could grow purely because SOL fell.
        const overheadRows = queryAll<{ overhead: number | null; sol_price: number | null }>(
          db,
          `SELECT entry_overhead_usd AS overhead, entry_sol_price_usd AS sol_price
               FROM positions
               WHERE entry_overhead_usd IS NOT NULL
                 AND entry_overhead_usd > 0
               ORDER BY timestamp DESC
               LIMIT ?`,
          limit,
        );
        const entryOverheadsLamports: number[] = [];
        let unpricedEntryOverheads = 0;
        for (const row of overheadRows) {
          const lamports = usdAtPriceToLamports(row.overhead, row.sol_price);
          if (lamports === null) {
            unpricedEntryOverheads++;
            continue;
          }
          entryOverheadsLamports.push(lamports);
        }
        const eventRows = queryAll<{ metadata: string | null; sol_price: number | null }>(
          db,
          `SELECT e.metadata AS metadata, p.entry_sol_price_usd AS sol_price
               FROM position_events e
               LEFT JOIN positions p ON p.position_id = e.position_id
               WHERE e.event = 'ENTER' AND e.metadata IS NOT NULL
               ORDER BY e.created_at DESC
               LIMIT ?`,
          limit,
        );
        const prepTxFeesLamports: number[] = [];
        let unpricedPrepFees = 0;
        for (const row of eventRows) {
          if (row.metadata === null) continue;
          for (const feeUsd of readPrepReceiptFees(row.metadata)) {
            const lamports = usdAtPriceToLamports(feeUsd, row.sol_price);
            if (lamports === null) {
              unpricedPrepFees++;
              continue;
            }
            prepTxFeesLamports.push(lamports);
          }
        }
        return {
          entryOverheadsLamports,
          prepTxFeesLamports,
          unpricedEntryOverheads,
          unpricedPrepFees,
        };
      }),

    getLatestPoolLosingClose: (poolAddress) =>
      tryDb(() => {
        const row = queryOne<{
          position_id: string;
          realized_pnl_usd: number;
          closed_at: number;
        }>(
          db,
          `SELECT position_id, realized_pnl_usd, COALESCE(closed_at, paper_exited_at) AS closed_at
               FROM positions
               WHERE pool_address = ?
                 AND COALESCE(closed_at, paper_exited_at) IS NOT NULL
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308
                 AND realized_pnl_usd < 0
               ORDER BY COALESCE(closed_at, paper_exited_at) DESC, rowid DESC
               LIMIT 1`,
          poolAddress,
        );
        if (row === null || row === undefined) return null;
        return {
          positionId: String(row.position_id),
          realizedPnlUsd: Number(row.realized_pnl_usd),
          closedAt: Number(row.closed_at),
        };
      }),

    countPoolClosedEntriesOpenedOnDay: (poolAddress, dayStartMs) =>
      tryDb(() => {
        // Hot-window closes are exempt from the churn guard (program.ts
        // explicitly skips them for open rows too); keep NULL and every
        // other position_mode counted.
        const row = queryOne<{ n: number }>(
          db,
          `SELECT COUNT(*) AS n FROM positions
               WHERE pool_address = ?
                 AND (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                 AND (position_mode IS NULL OR position_mode <> 'hot-window')
                 AND timestamp >= ? AND timestamp < ?`,
          poolAddress,
          dayStartMs,
          dayStartMs + 86_400_000,
        );
        return Number(row?.n ?? 0);
      }),

    getPaperClosedRealizedSum: () =>
      tryDb(() => {
        const row = queryOne<{ s: number }>(
          db,
          `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
               WHERE position_pubkey IS NULL
                 AND COALESCE(closed_at, paper_exited_at) IS NOT NULL
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
        );
        return Number(row?.s ?? 0);
      }),

    auditRecentCloses: (sinceMs) =>
      tryDb(() => {
        // Fail-open by contract (DbApi declares `never`): a failed audit
        // read must never break the scan cycle. It resolves null (NOT an
        // empty audit) so the caller retains its watermark and retries
        // the same window next cycle — returning an empty audit here
        // would let the caller advance past closes it never checked.
        // Logged loudly: a silently-swallowed throw would disable the
        // invariant forever while looking clean.
        try {
          return auditRows(readClosedPositionsSince(db, sinceMs));
        } catch (error) {
          log.error("[db] auditRecentCloses failed; cycle PnL audit deferred", {
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      }),

    deletePosition: (positionId) =>
      tryDb(() => {
        runOne(db, "DELETE FROM positions WHERE position_id = ?", positionId);
      }),

    // A reused row (paper ENTER on a live identity) must not keep the previous
    // entry's SOL stamp: savePosition's COALESCE preserves a non-null stamp, so
    // the caller clears it explicitly when it cannot stamp a validated price.
    clearPositionEntrySolPrice: (positionId) =>
      tryDb(() => {
        runOne(
          db,
          "UPDATE positions SET entry_sol_price_usd = NULL WHERE position_id = ?",
          positionId,
        );
      }),

    markPaperExited: (positionId) =>
      tryDb(() => {
        const exitedAt = Date.now();
        runOne(
          db,
          "UPDATE positions SET paper_exited_at = ? WHERE position_id = ?",
          exitedAt,
          positionId,
        );
        stampSystemOneObservedLabelsForPosition(db, positionId, exitedAt);
      }),

    closePosition: (positionId, realizedPnlUsd, realizedPnlSol, currentValueUsd) =>
      Effect.try({
        try: () => {
          assertNonEmptyString(positionId, "position.id", { fn: "closePosition" });
          if (realizedPnlUsd !== null) {
            assertFiniteNumber(realizedPnlUsd, "position.realizedPnlUsd", {
              fn: "closePosition",
              positionId,
            });
          }
          if (realizedPnlSol !== undefined && realizedPnlSol !== null) {
            assertFiniteNumber(realizedPnlSol, "position.realizedPnlSol", {
              fn: "closePosition",
              positionId,
            });
          }
          if (currentValueUsd !== undefined && currentValueUsd !== null) {
            assertFiniteNonNegative(currentValueUsd, "position.currentValueUsd", {
              fn: "closePosition",
              positionId,
            });
          }
          const closedAtMs = Date.now();
          requireOneChange(
            runOne(
              db,
              "UPDATE positions SET closed_at = ?, realized_pnl_usd = ?, realized_pnl_sol = ?, current_value_usd = COALESCE(?, current_value_usd), close_pending_verification_at = NULL WHERE position_id = ? AND closed_at IS NULL",
              closedAtMs,
              realizedPnlUsd,
              realizedPnlSol ?? null,
              currentValueUsd ?? null,
              positionId,
            ),
            `closePosition ${positionId}`,
          );
          stampSystemOneObservedLabelsForPosition(db, positionId, closedAtMs);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    markClosePendingVerification: (positionId, at) =>
      Effect.try({
        try: () => {
          requireOneChange(
            runOne(
              db,
              "UPDATE positions SET close_pending_verification_at = ? WHERE position_id = ?",
              at,
              positionId,
            ),
            `markClosePendingVerification ${positionId}`,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    clearClosePendingVerification: (positionId) =>
      Effect.try({
        try: () => {
          requireOneChange(
            runOne(
              db,
              "UPDATE positions SET close_pending_verification_at = NULL WHERE position_id = ?",
              positionId,
            ),
            `clearClosePendingVerification ${positionId}`,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getPendingCloseVerificationPositions: () =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT position_id FROM positions WHERE close_pending_verification_at IS NOT NULL",
        );
        return rows.map((row) => String(row.position_id));
      }),

    updatePositionValue: (positionId, currentValueUsd, highestValueUsd) =>
      tryDb(() => {
        assertNonEmptyString(positionId, "position.id", { fn: "updatePositionValue" });
        assertFiniteNonNegative(currentValueUsd, "position.currentValueUsd", {
          fn: "updatePositionValue",
          positionId,
        });
        if (highestValueUsd !== undefined) {
          assertFiniteNonNegative(highestValueUsd, "position.highestValueUsd", {
            fn: "updatePositionValue",
            positionId,
          });
          runOne(
            db,
            "UPDATE positions SET current_value_usd = ?, highest_value_usd = ? WHERE position_id = ?",
            currentValueUsd,
            highestValueUsd,
            positionId,
          );
        } else {
          runOne(
            db,
            "UPDATE positions SET current_value_usd = ? WHERE position_id = ?",
            currentValueUsd,
            positionId,
          );
        }
      }),

    // AX-PERF: narrow per-cycle write — only the columns the mark
    // refresh (current/highest/fees) and range tracker (OOR) mutate.
    updatePositionCycleState: (positionId, state) =>
      tryDb(() => {
        runOne(
          db,
          `UPDATE positions SET
                 current_value_usd = ?,
                 highest_value_usd = ?,
                 cumulative_fees_claimed_usd = ?,
                 out_of_range_since = ?,
                 oor_cycle_count = ?
               WHERE position_id = ?`,
          state.currentValueUsd,
          state.highestValueUsd,
          state.cumulativeFeesClaimedUsd,
          state.outOfRangeSince,
          state.oorCycleCount,
          positionId,
        );
      }),
  };
}
