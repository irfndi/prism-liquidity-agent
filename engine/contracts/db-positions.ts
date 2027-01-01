import type * as Effect from "effect/Effect";
import type { HarnessPositionSnapshot } from "../db/position-types.js";
import type { VenueChainId } from "../venue.js";
import type { PnlAudit } from "../pnl-audit.js";
import type { JsonValue } from "../types.js";

/** One position-lifecycle event row (`position_events`). */
export interface PositionEventRow {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly positionId: string | null;
  readonly event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly valueSol?: number | null | undefined;
  readonly feesSol?: number | null | undefined;
  readonly solPriceUsd?: number | null | undefined;
  readonly price: number | null;
  readonly metadata: string | null;
  readonly createdAt: number;
}

/** Position ledger CRUD, per-cycle state, realized-PnL reads, and events. */
export interface DbPositionsApi {
  /**
   * Positions are keyed by position identity, not pool address: the on-chain
   * position pubkey for live positions, a stable synthetic `paper-…` id for
   * paper positions. A pool may hold multiple positions; every per-position
   * method below takes the position id.
   */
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
    /** SOL price captured at ENTER; null/legacy = unknown. */
    entrySolPriceUsd?: number | null;
    /** Market cap (USD) of the non-major leg stamped at ENTER (v62); null = unknown. */
    entryMcapUsd?: number | null | undefined;
    /** Realized PnL denominated in SOL; null when unpriced or SOL price unknown. */
    realizedPnlSol?: number | null;
    /** Fallen-angel lifecycle state (Wave 19); optional so legacy callers compile. */
    positionMode?: string | null;
    tpLadderJson?: string | null;
    invalidationStopPrice?: number | null;
    /** Runner-mode entry (Heart Attack); optional so legacy callers compile. */
    launchRunner?: boolean | null;
    /** Runner scale-in state; optional so legacy callers compile. */
    launchRunnerSteps?: number | null;
    launchRunnerAnchorPrice?: number | null;
    valuationAnchorPriceUsd?: number | null;
    valuationAnchorBinId?: number | null;
    valuationAnchorValueUsd?: number | null;
    /** Quote-token (token Y) USD price at the valuation-anchor print (#325). */
    valuationAnchorQuotePriceUsd?: number | null;
    /** Cash spent beyond the deposit (rent + entry fee + wrap). */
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
      /** Market cap (USD) of the non-major leg stamped at ENTER (v62); null = unknown. */
      entryMcapUsd?: number | null | undefined;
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
      /** Chain identity persisted on the row (migration v63). */
      chainId?: VenueChainId | undefined;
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
      /** Market cap (USD) of the non-major leg stamped at ENTER (v62); null = unknown. */
      entryMcapUsd?: number | null | undefined;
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
      /** Market cap (USD) of the non-major leg stamped at ENTER (v62); null = unknown. */
      entryMcapUsd?: number | null | undefined;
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

  readonly deletePosition: (positionId: string) => Effect.Effect<void, Error>;

  readonly markPaperExited: (positionId: string) => Effect.Effect<void, Error>;

  readonly closePosition: (
    positionId: string,
    realizedPnlUsd: number | null,
    realizedPnlSol?: number | null,
    /**
     * Settlement mark to persist on the closed row (paper cost-basis close
     * during a pool-read outage). Omitted/null keeps the stored value.
     */
    currentValueUsd?: number | null,
  ) => Effect.Effect<void, Error>;

  readonly markClosePendingVerification: (
    positionId: string,
    at: number,
  ) => Effect.Effect<void, Error>;

  readonly clearClosePendingVerification: (positionId: string) => Effect.Effect<void, Error>;

  readonly getPendingCloseVerificationPositions: () => Effect.Effect<ReadonlyArray<string>, Error>;

  /**
   * Projected closed-position PnL observations (position id, pool, realized
   * USD only) ordered newest-first. Bounded read for the pool kill switches
   * and System One loss-streak input; callers fall back to getClosedPositions
   * when an older layer lacks it.
   */
  readonly getClosedPnlObservations?: (query?: {
    readonly poolAddresses?: ReadonlyArray<string> | undefined;
    readonly perPoolLimit?: number | undefined;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly positionId: string;
      readonly poolAddress: string;
      readonly realizedPnlUsd: number | null;
      readonly depositedUsd?: number | null;
      readonly closedAt?: number | null;
    }>,
    Error
  >;

  /**
   * Pool-scoped projected closed rows carrying the fee claim, for the
   * default-off paper fee-vs-IL memory ENTRY gate (PRIS-251). Reads one pool
   * through `idx_positions_pool_closed_expr` instead of materialising the
   * whole closed ledger; an absent method falls back to getClosedPositions.
   */
  readonly getPoolClosedFeeIlHistory?: (
    poolAddress: string,
    options?: {
      readonly beforeClosedAtMs?: number | undefined;
      readonly limit?: number | undefined;
    },
  ) => Effect.Effect<
    ReadonlyArray<{
      readonly positionId: string;
      readonly poolAddress: string;
      readonly openedAt: number;
      readonly closedAt: number;
      readonly realizedPnlUsd: number | null;
      readonly cumulativeFeesClaimedUsd: number | null;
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
      /** Market cap (USD) of the non-major leg stamped at ENTER (v62); null = unknown. */
      entryMcapUsd?: number | null | undefined;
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

  /**
   * Closed rows with close time at/after `sinceMs` (SQL-bounded lookback for
   * diagnostic epoch-regression reads; never the whole ledger on a cycle).
   * Optional so lightweight mocks fall back to filtering getClosedPositions.
   */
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
          entryMcapUsd?: number | null | undefined;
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

  /**
   * Newest-first realized-PnL entries for the rolling halt window (AX-PERF):
   * SQL-side equivalent of filtering `getClosedPositions()` to known
   * (finite, non-null) realizations for the active denomination, applying the
   * override baseline (`COALESCE(closed_at, paper_exited_at) > since`), then
   * taking the newest `limit`. Returns at most `limit` light entries instead
   * of materializing the whole closed ledger (~40 columns/row, unbounded).
   */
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

  /** SUM(realized_pnl_usd) over rows with closed_at >= dayStartMs. */
  readonly getDailyRealizedPnlSum: (dayStartMs: number) => Effect.Effect<number, Error>;

  /**
   * SUM(realized_pnl_usd) over every closed/paper-exited row with a finite
   * known figure. Read-only; optional so lightweight DbApi mocks keep working
   * (the harness read model falls back to summing getClosedPositions).
   */
  readonly getRealizedPnlTotal?: () => Effect.Effect<number, Error>;

  /**
   * Closed-ledger realized totals (USD sum + SOL sum, SOL null when no row
   * carries a finite SOL figure). SQL aggregate twin of the harness fallback's
   * getClosedPositions reduce; optional so lightweight mocks keep using the
   * legacy full-ledger fallback.
   */
  readonly getClosedRealizedTotals?: () => Effect.Effect<
    {
      readonly realizedPnlUsd: number;
      readonly realizedPnlSol: number | null;
    },
    Error
  >;

  /**
   * Consistent position ledger snapshot (active + pending-close rows and the
   * closed-ledger realized totals) from ONE SQLite read transaction, so a
   * close committing mid-read can neither double-count nor vanish. Optional;
   * the harness read model falls back to separate reads when absent.
   */
  readonly readHarnessPositionSnapshot?: () => Effect.Effect<HarnessPositionSnapshot, Error>;

  /**
   * SUM(realized_pnl_sol) over rows with closed_at >= dayStartMs (SOL twin
   * of getDailyRealizedPnlSum, for the SOL daily baseline seed). Optional so
   * legacy mocks compile unchanged — an absent/failing read leaves the SOL
   * baseline unknown that day (fail-closed for the SOL gate, USD unchanged).
   */
  readonly getDailyRealizedPnlSumSol?:
    | ((dayStartMs: number) => Effect.Effect<number, Error>)
    | undefined;

  /** SUM(realized) over hot-window rows closed in [dayStartMs, +1d) (COALESCE
   *  of closed_at/paper_exited_at; NULL realized counts 0, as SQL SUM does). */
  readonly getHotWindowRealizedSumSince: (dayStartMs: number) => Effect.Effect<number, Error>;

  /**
   * Latest COALESCE(closed_at, paper_exited_at) among hot-window rows for
   * one pool closed at/after `sinceMs` with realized_pnl_usd < 0, or null.
   * Read at hot ENTER time, so settlement-actualized revisions count.
   * Optional so legacy mocks compile unchanged — an absent/failing read is
   * fail-open (no re-entry block).
   */
  readonly getLatestHotWindowLossCloseAt?: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<number | null, Error>;

  /**
   * AX-DERIVE measurement seam for the SOL lamport reserves: the measured cost
   * of transactions the engine actually submitted. `entryOverheadsUsd` is the
   * on-chain entry overhead recorded per position; `prepTxFeesUsd` is the
   * confirmed fee of individual prep-swap transactions (rent excluded, which is
   * what keeps the gas reserve fee-only). Optional: an absent reader falls back
   * to the static reserve floors.
   */
  /**
   * Measured SOL/USD daily closes from the local ledger: one close per UTC day
   * (the latest finite positive `positions.entry_sol_price_usd` timestamped
   * that day), ascending. Feeds the market-stage SOL daily ring cold-start
   * backfill; never synthetic/interpolated and empty on legacy DBs without the
   * column.
   */
  readonly getMeasuredSolDailyCloses?: () => Effect.Effect<
    ReadonlyArray<{ readonly day: string; readonly close: number }>,
    Error
  >;

  readonly getMeasuredSolCostSamples?: (limit: number) => Effect.Effect<
    {
      readonly entryOverheadsLamports: readonly number[];
      readonly prepTxFeesLamports: readonly number[];
      /** Recorded samples the read could not price (no usable SOL price on the
       *  row). Reported so the reserve's fallback audit row can say WHY it is
       *  static instead of claiming no sample exists. */
      readonly unpricedEntryOverheads: number;
      readonly unpricedPrepFees: number;
      /** T1-12: confirmed exit swap-shortfall fractions over recent settled
       *  EXIT receipts (receipt actuals only). Optional so legacy mocks stay
       *  valid; absent means no receipt sample. */
      readonly swapShortfallPctSamples?: readonly number[];
      readonly unpricedSwapShortfalls?: number;
    },
    Error
  >;

  /**
   * Newest PRICED losing close on one pool (realized_pnl_usd < 0; NULL and
   * non-finite realized never count), for the opt-in pool loss-memory ENTER
   * gate (POOL_LOSS_MEMORY_GATE_ENABLED). Returns the row identity so the
   * rejection audit row can cite it. Optional so legacy mocks compile
   * unchanged — an absent/failing read is fail-open.
   */
  readonly getLatestPoolLosingClose?: (poolAddress: string) => Effect.Effect<
    {
      readonly positionId: string;
      readonly realizedPnlUsd: number;
      readonly closedAt: number;
    } | null,
    Error
  >;

  /** Count of CLOSED non-hot-window rows for one pool opened in
   *  [dayStartMs, +1d) — the closed half of the churn-guard daily entry
   *  count (hot-window positions are exempt from the churn guard). */
  readonly countPoolClosedEntriesOpenedOnDay: (
    poolAddress: string,
    dayStartMs: number,
  ) => Effect.Effect<number, Error>;

  /** SUM(realized_pnl_usd) over closed paper rows (position_pubkey IS NULL). */
  readonly getPaperClosedRealizedSum: () => Effect.Effect<number, Error>;

  /** Events for ONE position (position_id index), oldest first — the
   *  per-position projection of `getPositionEvents`. */
  readonly getPositionEventsByPosition: (
    positionId: string,
  ) => Effect.Effect<ReadonlyArray<PositionEventRow>, Error>;

  /** Events for every closed position (closed_at / paper_exited_at set),
   *  oldest first within each position — the batched projection of
   *  `getPositionEventsByPosition` for ledger-wide reports. Optional so
   *  legacy mocks fall back to the per-position reads. */
  readonly getClosedPositionEvents?: () => Effect.Effect<ReadonlyArray<PositionEventRow>, Error>;

  /** Narrow per-cycle position update (mark + accrued fees + OOR counters):
   *  writes only the columns `refreshPositionValue`/`trackPositionRange`
   *  mutate, instead of the 39-column `savePosition` upsert. */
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

  /**
   * Re-derive realized PnL for positions closed at/after `sinceMs` and report
   * ledger drift / missing rent provenance (the per-cycle runtime invariant;
   * see engine/pnl-audit.ts). Resolves null when the read itself failed —
   * distinguishable from a successful empty audit so the caller can RETAIN
   * its watermark and retry the same window next cycle instead of silently
   * skipping the failed window's closes. Never fails as an Effect. Optional
   * so existing DbApi test doubles stay valid; production DbLive provides it.
   */
  readonly auditRecentCloses?: (sinceMs: number) => Effect.Effect<PnlAudit | null, Error>;

  /**
   * Clear a row's entry SOL stamp. `savePosition` upserts with `COALESCE`, so a
   * NULL stamp never overwrites the stored one — correct for every caller that
   * omits the field, wrong for the paper ENTER that REUSES a live identity
   * (same position id, previous entry's stamp). The invariant it protects: a
   * non-null `entry_sol_price_usd` on a row always describes that row's own
   * entry, because the SOL-denominated take-profit divides live exit proceeds
   * by it. Optional so existing DbApi test doubles stay valid; production
   * DbLive provides it.
   */
  readonly clearPositionEntrySolPrice?: (positionId: string) => Effect.Effect<void, Error>;

  readonly savePositionEvent: (event: {
    id: string;
    poolAddress: string;
    positionPubKey: string | null;
    positionId: string | null;
    event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
    valueUsd: number | null;
    feesUsd: number | null;
    valueSol?: number | null | undefined;
    feesSol?: number | null | undefined;
    solPriceUsd?: number | null | undefined;
    price: number | null;
    metadata?: JsonValue | null;
    createdAt: number;
  }) => Effect.Effect<void, Error>;

  readonly getPositionEvents: (
    poolAddress: string,
    limit?: number,
  ) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubKey: string | null;
      positionId: string | null;
      event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
      valueUsd: number | null;
      feesUsd: number | null;
      valueSol?: number | null | undefined;
      feesSol?: number | null | undefined;
      solPriceUsd?: number | null | undefined;
      price: number | null;
      metadata: string | null;
      createdAt: number;
    }>,
    Error
  >;

  readonly updatePositionValue: (
    positionId: string,
    currentValueUsd: number,
    highestValueUsd?: number,
  ) => Effect.Effect<void, Error>;
}
