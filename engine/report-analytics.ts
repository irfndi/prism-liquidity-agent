import { closedWinRatePct } from "./closed-trade-stats.js";
import { failOpenPromise } from "./promise-seam.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DbApi } from "./services.js";
import type { PositionEventRow } from "./contracts/db-positions.js";
import {
  readReportLatestSnapshotsKernel,
  readReportSnapshotsKernel,
  type ReportLedgerKernelDeps,
} from "./blood-report-ledger-kernel.js";
import { loadReportLedger, type LoadedReportLedger } from "./report-ledger.js";
import type { PositionRecord } from "./db-service.js";
import type { JsonValue, PoolSnapshot } from "./types.js";
import {
  MARKOUT_HORIZONS,
  summarizeMarkoutsByCohort,
  type CohortMarkoutSummary,
  type MarkoutRow,
  type PriceObservation,
} from "./markout.js";
import {
  METEORA_HISTORY_PROVENANCE,
  computeCapitalTimeMetrics,
  getMeteoraPortfolio,
  getMeteoraPortfolioTotal,
  type CapitalInterval,
  type CapitalTimeMetrics,
  type MeteoraHistoryClientOptions,
  type MeteoraPortfolioPage,
  type MeteoraPortfolioTotal,
} from "./meteora-history-service.js";
import {
  REPORT_CLOSE_PRICE_MAX_GAP_MS,
  REPORT_MAX_OPEN_POSITIONS,
  REPORT_MAX_SNAPSHOT_POOLS,
  REPORT_SNAPSHOT_LOOKBACK_MS,
  REPORT_SNAPSHOT_MAX_ROWS_PER_POOL,
} from "./report-limits.js";
import { binPriceFromSnapshot } from "./cycle/position-mark.js";
import {
  renderDailyCalendarHeatmap,
  renderPnlSparkline,
  renderPositionRangeBar,
  type DailyPnlRow,
} from "./ascii-charts.js";
import { HARNESS_ENVELOPE_SCHEMA_VERSION } from "./harness-contracts.js";
import {
  buildReportLpScore,
  buildReportLpScorePrimary,
  type ReportLpScoreBlock,
  type ReportLpScoreOptions,
} from "./lp-score.js";
import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  summarizeQuarantine,
  type LedgerClassification,
  type QuarantineReason,
} from "./ledger-classification.js";
import { computeLpHealthKpis } from "./lp-health-kpis.js";
import { RENT_BASIS_EPOCH_MS } from "./pnl-audit.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";
import { computeFeeEfficiency, decomposeEntryOverheadFromEvents } from "./book-economics.js";
import {
  buildReportFeeEfficiency,
  type ReportFeeEfficiencyBlock,
} from "./report-book-economics.js";
import { CYCLE_HEALTH_METADATA_KEY, parseCycleHealth } from "./cycle-health.js";
import type { SyntheticSettlementSummary } from "./synthetic-settlements.js";
import {
  readConfigHistory,
  type ConfigHistoryChange,
  type ConfigHistoryEvent,
} from "./config-history.js";
import {
  DEPLOY_EPOCH_THRESHOLDS,
  deployEpochTradeRows,
  readDeployEpochs,
  summarizeDeployEpochs,
  type ReportDeployEpochsBlock,
} from "./deploy-epochs.js";
import {
  summarizeFeeDisposition,
  type FeeDispositionEvent,
  type FeeDispositionSummary,
} from "./fee-disposition.js";
import {
  rangeWidthPctFromBins,
  summarizeRangeCohorts,
  summarizeTicketSizeCohorts,
  type ReportRangeCohortsBlock,
  type ReportTicketSizeCohortsBlock,
} from "./report-range-cohorts.js";
import {
  MARKET_STAGE_HISTORY_METADATA_KEY,
  readMarketStageStatus,
  type MarketStageStatusView,
} from "./market-stage-telemetry.js";
import {
  summarizeReportTradeExtras,
  summarizeReportTradeExtrasKernelPrimary,
  type ReportEquityCurvePoint,
  type ReportQuoteMintPerformance,
  type ReportTradeExtras,
} from "./report-quote-cohorts.js";

/**
 * Read-only profitability analytics for `prism report`, the MCP `prism_report`
 * tool, and the portfolio CLI's optional charts section.
 *
 * Three independent blocks, each with explicit provenance:
 *
 * - markouts: post-entry (and sign-adjusted post-exit) price moves at
 *   15m/1h/4h from stored pool snapshots, grouped by lane cohort. An exit is
 *   anchored to the close-time price observation (never the entry price); a
 *   horizon with no snapshot at/after the target time — or a close with no
 *   observation near `closedAt` — is UNKNOWN, never interpolated. Markout
 *   coverage: the snapshot read is pooled-capped (REPORT_MAX_SNAPSHOT_POOLS),
 *   and the block reports indexed/omitted pools + positions so a truncated
 *   cohort is never presented as the whole ledger;
 *   rows are built from CLOSED ledger rows (the PnL the report attributes),
 *   restricted to references inside the snapshot lookback window: a reference
 *   older than every stored snapshot has no print that describes it, so it
 *   would otherwise be "measured" against a much later price.
 * - capital-time: time-weighted deployed capital and return per capital-day
 *   from the FULL closed ledger (realized PnL only — unpriced rows are
 *   excluded, so a partial history understates rather than fabricates). No
 *   row cap: older closes are real capital-time and must stay in the aggregate.
 *   The block carries priced/total interval counts so USD/SOL totals can be
 *   read against their priced denominators.
 * - performance: closed-ledger totals plus a per-lane priced breakdown
 *   (net USD/SOL, fees, rewards, liquidity PnL, retained-fee %, avg ticket,
 *   unpriced count, modeled close costs from EXIT metadata) so the lanes
 *   destroying fee efficiency are visible without querying the DB.
 * - charts: ASCII sparkline/heatmap for daily realized PnL over the full
 *   closed ledger, plus a price-range bar per open position (entry `E` vs
 *   current `C`).
 *
 * Meteora Data API history is GROSS LP PnL (`provenance:
 * "meteora-datapi-gross"`) and is reported as a separate block that never
 * merges into net realized PnL. Every DB read is fail-open (empty block) so
 * the CLI/MCP surfaces never fail on a long-idle DB.
 */

/**
 * Snapshot-read coverage for the markout/chart blocks. The report reads
 * snapshots for at most `REPORT_MAX_SNAPSHOT_POOLS` pools; when the eligible
 * set is larger, the omitted pools are REPORTED here instead of silently
 * dropping trades from the cohort summaries (a truncation nobody could see
 * made recent trades look absent).
 */
export interface ReportSnapshotCoverage {
  /** Pools whose snapshots were read this report. */
  readonly indexedPools: number;
  /** Markout-eligible pools the cap omitted (0 = full coverage). */
  readonly omittedPools: number;
  /** Closed positions on omitted pools: absent from every cohort summary. */
  readonly omittedClosedPositions: number;
  /** Open positions on omitted (unindexed) pools: absent from the range-bar block. */
  readonly omittedOpenPositions: number;
  /**
   * Open positions dropped by the RANGE-BAR RENDER cap
   * (REPORT_MAX_OPEN_POSITIONS) — a display bound, not a cohort truncation:
   * open positions contribute no cohort statistics.
   */
  readonly rangeCapOmittedOpenPositions: number;
  /** The applied pool cap (REPORT_MAX_SNAPSHOT_POOLS). */
  readonly maxPools: number;
  /** The applied range-bar cap (REPORT_MAX_OPEN_POSITIONS). */
  readonly maxOpenPositions: number;
  /** True when every eligible pool and every open position was rendered. */
  readonly complete: boolean;
}

export interface ReportMarkoutBlock {
  readonly horizons: ReadonlyArray<{ readonly key: string; readonly horizonMs: number }>;
  /** One summary per lane cohort (sorted); empty counts are honest zeros. */
  readonly entryCohorts: ReadonlyArray<CohortMarkoutSummary>;
  readonly exitCohorts: ReadonlyArray<CohortMarkoutSummary>;
  readonly entryRows: number;
  readonly exitRows: number;
  /** Snapshot-read coverage: never silent about an omitted pool. */
  readonly coverage: ReportSnapshotCoverage;
}

export interface ReportChartsBlock {
  /** Sparkline over the daily realized PnL series (chronological). */
  readonly pnlSparkline: string;
  /** Calendar heatmap (Monday-first ISO weeks), empty when no priced days. */
  readonly dailyHeatmap: string;
  /** `E`/`C` bar per open position. */
  readonly positionRangeBars: ReadonlyArray<{
    readonly poolAddress: string;
    readonly poolName: string;
    readonly bar: string;
  }>;
}

export interface ReportMeteoraHistoryBlock {
  readonly available: boolean;
  /**
   * Whether a fetch was attempted this report. `available:false` with
   * `fetched:false` means the opt-in was off (or no wallet) — nothing was
   * requested; with `fetched:true` the Data API returned nothing.
   */
  readonly fetched: boolean;
  /** Why the block is (un)available: not-requested | no-wallet | fetched | fetch-empty. */
  readonly reason: "not-requested" | "no-wallet" | "fetched" | "fetch-empty";
  readonly provenance: typeof METEORA_HISTORY_PROVENANCE;
  readonly portfolioTotal: MeteoraPortfolioTotal | null;
  readonly portfolio: MeteoraPortfolioPage | null;
  readonly note: string;
}

/**
 * Per-lane priced breakdown: which lanes destroy fee efficiency. USD money
 * fields sum the lane's PRICED (finite USD realized) closes only;
 * `netRealizedPnlSol` sums the lane's SOL-priced subset (`solPricedTrades`
 * rows, which need not coincide with the USD-priced set) — read the counts
 * before comparing the two currencies.
 */
export interface ReportLanePerformance {
  readonly lane: string;
  readonly closedTrades: number;
  /** USD-priced closes (`n`): the population every USD field below sums. */
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  /** Priced closes with realized PnL exactly 0 (neither win nor loss). */
  readonly neutrals: number;
  /** Closes in this lane with a finite SOL realized PnL (the SOL subset). */
  readonly solPricedTrades: number;
  readonly netRealizedPnlUsd: number | null;
  readonly netRealizedPnlSol: number | null;
  /** Sum of deposits over the priced subset (avgTicketUsd denominator). */
  readonly totalDepositedUsd: number;
  readonly avgTicketUsd: number | null;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  /** net − fees − rewards (the price/IL + cost component); null when unpriced. */
  readonly liquidityPnlUsd: number | null;
  /**
   * Share of claimed fees surviving negative liquidity PnL, percent
   * (mirrors the LP-score retained-fee fraction); null when fees are 0.
   */
  readonly retainedFeePct: number | null;
  /**
   * Sum of `modeledCostsUsd` from each priced close's first EXIT event
   * metadata (the pnl-audit extraction); 0 when no EXIT metadata carries it.
   */
  readonly modeledCloseCostsUsd: number;
  /** Priced closes whose EXIT metadata carried a finite modeled cost. */
  readonly modeledCloseCostsTrades: number;
  /** Realized PnL net of booked costs (explicit alias of netRealizedPnlUsd). */
  readonly netAfterCostPnlUsd: number | null;
  /** netAfterCostPnlUsd / totalDepositedUsd × 100; null when unpriced/empty. */
  readonly netAfterCostPnlPct: number | null;
  /** Claimed fees / totalDepositedUsd × 100; null when unpriced/empty. */
  readonly grossFeeYieldOnDeployedPct: number | null;
}

export interface ReportPerformanceSummary {
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  /** Priced closes with realized PnL exactly 0: in the winRate denominator, in neither wins nor losses. */
  readonly neutrals: number;
  /**
   * Wins / pricedTrades × 100. Exact-zero closes are neutrals (above): they
   * dilute the rate rather than counting as half-wins — the Fabriq 0.01%
   * half-credit band lives in the LP-score diagnostic, not here.
   */
  readonly winRatePct: number | null;
  /** Gross wins / gross losses; null when there are no losses (never divide by zero). */
  readonly profitFactor: number | null;
  /** Sum of positive realized PnL across priced closes. */
  readonly grossProfitUsd: number;
  /** Absolute sum of negative realized PnL across priced closes (positive magnitude). */
  readonly grossLossUsd: number;
  readonly totalDepositedUsd: number;
  readonly netRealizedPnlUsd: number | null;
  readonly netRealizedPnlPct: number | null;
  readonly netRealizedPnlSol: number | null;
  readonly netRealizedPnlSolPct: number | null;
  /** Closes with a finite SOL realized PnL (the `netRealizedPnlSol` subset). */
  readonly solPricedTrades: number;
  /** SOL-subset rows that also carried a SOL basis (the `netRealizedPnlSolPct` population). */
  readonly solBasisTrades: number;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  /** Net realized PnL minus lifetime claimed fees + rewards (price/IL + cost component). */
  readonly netIlAdjustedPnlUsd: number | null;
  /** Most frequent lane over ALL closed trades (priced + unpriced); alphabetical on ties. */
  readonly topLane: string | null;
  /**
   * Most frequent bin step over closed trades on pools with a known bin step
   * (the capped snapshot read); smallest on ties. Null when none is known.
   */
  readonly topBinStep: number | null;
  /** Per-lane priced breakdown, sorted by lane name. See `ReportLanePerformance`. */
  readonly byLane: ReadonlyArray<ReportLanePerformance>;
  /** Per-quote-currency cohort breakdown over closed live trades (additive). */
  readonly byQuoteMint: ReadonlyArray<ReportQuoteMintPerformance>;
  /** Longest consecutive run of winning priced closes (chronological). */
  readonly maxWinStreak: number;
  /** Trailing consecutive winning priced closes at the end of the ledger. */
  readonly currentWinStreak: number;
  /** Mean hold time in hours across closes with valid open/close timestamps. */
  readonly avgHoldHours: number | null;
  /** Unclamped net realized PnL / claimed fees × 100 (can be negative or > 100). */
  readonly unclampedFeeRetentionPct: number | null;
  /** Clamped [0, 100] share of claimed fees surviving negative liquidity PnL. */
  readonly retainedFeePct: number | null;
  /** Measurement-only net-of-give-back fee retention (see `engine/lp-health-kpis.ts`). */
  readonly feeRetentionRatio?: number | null | undefined;
  /** Measurement-only fee-earning closes that still ended net negative (same module). */
  readonly roundtripRate?: number | null | undefined;
  /** Priced closes with positive fee/reward income that ended net negative. */
  readonly roundtripTrades?: number | undefined;
  /** Largest single-trade realized profit; null when no winning priced close exists. */
  readonly bestWinUsd: number | null;
  /** Chronological cumulative realized PnL series (privacy-safe: symbols only). */
  readonly equityCurve: ReadonlyArray<ReportEquityCurvePoint>;
  /** Non-economic quarantined closes excluded above (additive; ledger history kept). */
  readonly quarantinedTrades: number;
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
}

export interface ReportStrategyTimelineEvent {
  readonly id: string;
  readonly atMs: number;
  readonly appliedAtMs: number | null;
  readonly pending: boolean;
  readonly prismVersion: string;
  readonly configVersion: number;
  readonly source: string;
  readonly label: string | null;
  readonly changeCount: number;
  readonly changes: ReadonlyArray<ConfigHistoryChange>;
}

export interface ReportStrategyEpochPerformance {
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly solPricedTrades: number;
  readonly netRealizedPnlUsd: number | null;
  readonly netRealizedPnlSol: number | null;
  readonly winRatePct: number | null;
  readonly profitFactor: number | null;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  readonly netIlAdjustedPnlUsd: number | null;
}

export interface ReportStrategyEpoch {
  readonly epochId: string;
  readonly eventId: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly prismVersion: string | null;
  readonly configVersion: number | null;
  readonly source: string | null;
  readonly label: string | null;
  readonly changes: ReadonlyArray<ConfigHistoryChange>;
  /** Closed trades attributed by their ENTRY time to the config live then. */
  readonly performance: ReportStrategyEpochPerformance;
}

export interface ReportStrategyTimelineBlock {
  readonly events: ReadonlyArray<ReportStrategyTimelineEvent>;
  /** Applied config epochs (oldest first); pending events are not epochs yet. */
  readonly epochs: ReadonlyArray<ReportStrategyEpoch>;
  readonly pendingEvents: number;
  readonly note: string;
}

export interface ReportSyntheticSettlementBreakdown {
  readonly totalJobs: number;
  readonly confirmedJobs: number;
  /** Recovered SOL proceeds valued at settlement time (capital recovery, not profit). */
  readonly recoveredProceedsUsd: number;
  /** Confirmed settlement swap spread (`execution_cost_usd`), an unbooked cost. */
  readonly swapSpreadUsd: number;
}

export interface ReportSyntheticSettlementAccounting extends ReportSyntheticSettlementBreakdown {
  readonly rollback: ReportSyntheticSettlementBreakdown;
  readonly orphan: ReportSyntheticSettlementBreakdown;
  readonly rollbackOperations: {
    readonly total: number;
    readonly failed: number;
    readonly retryable: number;
  };
  readonly provenance: string;
}

/**
 * Additive economic view that includes synthetic settlement swap spread. It
 * deliberately does NOT modify `performance` or `lpScore` cohorts: synthetic
 * rollback/orphan jobs have no position row and stay out of closed-trade and
 * Fabriq-style diagnostics.
 */
export interface ReportEconomicAccounting {
  readonly closedTradeNetRealizedUsd: number | null;
  readonly unbookedSyntheticSettlementSpreadUsd: number;
  readonly economicNetIncludingSettlementSpreadUsd: number | null;
  readonly syntheticSettlements: ReportSyntheticSettlementAccounting;
  readonly note: string;
}

const SYNTHETIC_SETTLEMENT_PROVENANCE =
  "settlement_jobs.execution_cost_usd (confirmed rollback:/orphan: groups, all-history)";
const ECONOMIC_ACCOUNTING_NOTE =
  "Additive only — closed-trade performance and Fabriq/LP-score cohorts are unchanged. " +
  "Swap spread is the confirmed sale slippage cost vs sale-time spot for synthetic groups with no position row " +
  "(rollback:/orphan:); recovered proceeds are capital recovery, not profit. " +
  "Original failed-entry prep slippage/fees are not persisted and are not included.";

function mapSettlementBreakdown(
  breakdown: SyntheticSettlementSummary["rollback"],
): ReportSyntheticSettlementBreakdown {
  return {
    totalJobs: breakdown.totalJobs,
    confirmedJobs: breakdown.confirmedJobs,
    recoveredProceedsUsd: breakdown.outputUsd,
    swapSpreadUsd: breakdown.spreadUsd,
  };
}

function buildEconomicAccounting(
  performance: ReportPerformanceSummary,
  summary: SyntheticSettlementSummary,
): ReportEconomicAccounting {
  const spreadUsd =
    Number.isFinite(summary.spreadUsd) && summary.spreadUsd > 0 ? summary.spreadUsd : 0;
  const closedNet = performance.netRealizedPnlUsd;
  return {
    closedTradeNetRealizedUsd: closedNet,
    unbookedSyntheticSettlementSpreadUsd: spreadUsd,
    economicNetIncludingSettlementSpreadUsd: closedNet === null ? null : closedNet - spreadUsd,
    syntheticSettlements: {
      ...mapSettlementBreakdown(summary),
      rollback: mapSettlementBreakdown(summary.rollback),
      orphan: mapSettlementBreakdown(summary.orphan),
      rollbackOperations: summary.rollbackOperations,
      provenance: SYNTHETIC_SETTLEMENT_PROVENANCE,
    },
    note: ECONOMIC_ACCOUNTING_NOTE,
  };
}

export interface ReportAnalytics {
  readonly schemaVersion: number;
  readonly generatedAtMs: number;
  readonly markouts: ReportMarkoutBlock;
  readonly capitalTime: CapitalTimeMetrics;
  readonly charts: ReportChartsBlock;
  readonly meteoraHistory: ReportMeteoraHistoryBlock;
  readonly performance: ReportPerformanceSummary;
  /** Range-width cohort diagnostic (micro/narrow/wide/ultra-wide) over closed trades. */
  readonly rangeCohorts: ReportRangeCohortsBlock;
  /** Ticket-size cohort diagnostic (<$15 … $60+) over closed trades. */
  readonly ticketSizeCohorts: ReportTicketSizeCohortsBlock;
  /** Fabriq-aligned internal LP score diagnostic (month-to-date, SOL + USD). */
  readonly lpScore: ReportLpScoreBlock;
  /** Strategy/config change timeline with per-epoch performance attribution. */
  readonly strategyTimeline: ReportStrategyTimelineBlock;
  /**
   * Deploy epochs (release identity actually booted) with per-epoch closed-trade
   * performance, the delta against the previous epoch, and a regression flag.
   */
  readonly deployEpochs: ReportDeployEpochsBlock;
  /** Additive economic view incl. synthetic settlement spread (unchanged closed-trade cohorts). */
  readonly economicAccounting: ReportEconomicAccounting;
  /** Where claimed fees went: idle wallet tokens vs compounded vs converted to SOL/quote. */
  readonly feeDisposition: FeeDispositionSummary;
  /** Additive fee-efficiency view: capital deployed %, gross fee yield, net-after-cost PnL per lane/ticket bucket. */
  readonly feeEfficiency: ReportFeeEfficiencyBlock;
  /** Latest shadow market-stage classification + bounded recent history (additive; null before first cycle). */
  readonly marketStage?: MarketStageStatusView | null | undefined;
}

export interface ReportAnalyticsInput {
  readonly db: DbApi;
  readonly nowMs?: number | undefined;
  /** Wallet for the optional Meteora Data API gross-history block and synthetic settlement summary. */
  readonly walletAddress?: string | null | undefined;
  /** Agent instance scope for settlement-job reads (defaults to "primary"). */
  readonly agentInstanceId?: string | undefined;
  /** Include the keyless Data API history fetch (network); default false. */
  readonly includeMeteoraHistory?: boolean | undefined;
  readonly meteoraHistoryOptions?: MeteoraHistoryClientOptions | undefined;
  /** LP-score diagnostic options (e.g. optional open-position inclusion). */
  readonly lpScoreOptions?: ReportLpScoreOptions | undefined;
  /** Local SQLite ledger path; when set the read-only Blood `report-ledger` kernel is primary. */
  readonly dbPath?: string | undefined;
  /** Blood kernel deps override (tests / outage simulation). */
  readonly ledgerKernelDeps?: ReportLedgerKernelDeps | undefined;
}

interface SnapshotIndex {
  readonly byPool: ReadonlyMap<string, ReadonlyArray<PoolSnapshot>>;
  /**
   * Per-pool oldest retained observation timestamp, present only when the
   * per-pool row cap discarded earlier snapshots. Markout horizons targeting
   * at/before this instant lost the print that describes them.
   */
  readonly observationFloorByPool: ReadonlyMap<string, number>;
}

interface SnapshotReadResult {
  readonly index: SnapshotIndex;
  readonly latestByPool: ReadonlyMap<string, PoolSnapshot> | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const METEORA_HISTORY_NOTE =
  "gross LP/token-leg PnL from the Meteora Data API — NOT comparable to net realized PnL (no swap costs, settlement slippage, rent, or gas)";
const METEORA_HISTORY_NOT_REQUESTED_NOTE =
  "not requested — pass --live-history to fetch gross LP/token-leg PnL from the Meteora Data API (never comparable to net realized PnL: no swap costs, settlement slippage, rent, or gas)";
const METEORA_HISTORY_NO_WALLET_NOTE =
  "no wallet configured — gross LP/token-leg PnL from the Meteora Data API needs a wallet address (never comparable to net realized PnL: no swap costs, settlement slippage, rent, or gas)";
const METEORA_HISTORY_FETCH_EMPTY_NOTE =
  "fetch attempted — the Meteora Data API returned no portfolio for this wallet (gross LP/token-leg PnL only; never comparable to net realized PnL)";

function finitePositive(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function cohortOf(positionMode: string | null | undefined): string {
  return positionMode ?? "normal";
}

function observationsOf(
  snapshots: ReadonlyArray<PoolSnapshot> | undefined,
): ReadonlyArray<PriceObservation> {
  if (snapshots === undefined) return [];
  return snapshots
    .map((snapshot) => ({ atMs: snapshot.timestamp, price: snapshot.currentPrice }))
    .filter((observation) => Number.isFinite(observation.atMs) && observation.price > 0)
    .sort((left, right) => left.atMs - right.atMs);
}

/** Price observations per pool, built once: a long ledger reuses each array. */
function observationIndex(
  index: SnapshotIndex,
): ReadonlyMap<string, ReadonlyArray<PriceObservation>> {
  const byPool = new Map<string, ReadonlyArray<PriceObservation>>();
  for (const [pool, snapshots] of index.byPool) byPool.set(pool, observationsOf(snapshots));
  return byPool;
}

/**
 * Exit-price observation for a close: the last snapshot at or before
 * `closedAtMs`, else the first one after it, and only while it sits inside
 * `REPORT_CLOSE_PRICE_MAX_GAP_MS`. Markouts are measured from the price the
 * position actually exited at; the entry price is the wrong baseline as soon
 * as the price moved, and a stale snapshot is not the exit price either.
 * `observations` is ascending (see `observationsOf`).
 *
 * `observationFloorMs` (oldest RETAINED row after the history cap) makes a
 * discarded close print UNKNOWN: when no retained observation sits at/before
 * `closedAtMs` but older rows were discarded, the print that would have been
 * the baseline is gone — the first post-close row is a DIFFERENT baseline and
 * measuring from it would fabricate a markout. With no floor (nothing trimmed)
 * the post-close fallback is the documented proxy.
 */
function closePriceObservation(
  observations: ReadonlyArray<PriceObservation>,
  closedAtMs: number,
  observationFloorMs?: number,
): PriceObservation | null {
  let low = 0;
  let high = observations.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (observations[mid]!.atMs <= closedAtMs) low = mid + 1;
    else high = mid;
  }
  const nearestBefore = low > 0 ? observations[low - 1] : undefined;
  if (
    nearestBefore !== undefined &&
    closedAtMs - nearestBefore.atMs <= REPORT_CLOSE_PRICE_MAX_GAP_MS
  ) {
    return nearestBefore;
  }
  if (nearestBefore === undefined && observationFloorMs !== undefined) {
    // Retention discarded every print at/before the close: the baseline is
    // unknown, never the next post-close price.
    return null;
  }
  const nearestAfter = observations[low];
  if (nearestAfter === undefined) return null;
  return nearestAfter.atMs - closedAtMs <= REPORT_CLOSE_PRICE_MAX_GAP_MS ? nearestAfter : null;
}

function entryReference(position: PositionRecord): PriceObservation | null {
  const price = finitePositive(position.entryPriceUsd);
  return price === null ? null : { atMs: position.timestamp, price };
}

/**
 * Exit reference: the close TIME (so horizons are post-exit) with the
 * close-time PRICE (so the sign-adjusted move is measured from what the
 * position actually exited at). A close whose baseline print was trimmed by
 * retention is UNKNOWN rather than re-based on a later observation.
 */
function exitReference(
  position: PositionRecord,
  observations: ReadonlyArray<PriceObservation>,
  observationFloorMs?: number,
): PriceObservation | null {
  const closedAtMs = position.closedAt ?? position.paperExitedAt;
  if (closedAtMs == null || !Number.isFinite(closedAtMs)) return null;
  const closePrice = closePriceObservation(observations, closedAtMs, observationFloorMs);
  if (closePrice === null) return null;
  return { atMs: closedAtMs, price: closePrice.price };
}

/** Reference time for a markout side, before the price is resolved. */
function referenceTimeOf(position: PositionRecord, side: "entry" | "exit"): number | null {
  return side === "entry" ? position.timestamp : (position.closedAt ?? position.paperExitedAt);
}

/**
 * Snapshot lookback guard. A reference outside the window has no stored print
 * describing it: measuring from the first in-window observation would report a
 * days-later move as a 15m markout, so the row stays UNKNOWN instead.
 */
function insideSnapshotWindow(referenceMs: number | null, windowStartMs: number): boolean {
  return referenceMs != null && Number.isFinite(referenceMs) && referenceMs >= windowStartMs;
}

function markoutRowFor(
  position: PositionRecord,
  observations: ReadonlyArray<PriceObservation>,
  side: "entry" | "exit",
  windowStartMs: number,
  observationFloorMs: number | undefined,
): MarkoutRow | null {
  const referenceMs = referenceTimeOf(position, side);
  if (!insideSnapshotWindow(referenceMs, windowStartMs)) return null;
  const reference =
    side === "entry"
      ? entryReference(position)
      : exitReference(position, observations, observationFloorMs);
  if (reference === null) return null;
  return {
    cohort: cohortOf(position.positionMode),
    atMs: reference.atMs,
    price: reference.price,
    side,
    observations,
    ...(observationFloorMs !== undefined ? { observationFloorMs } : undefined),
  };
}

function markoutRowsFor(
  positions: ReadonlyArray<PositionRecord>,
  observationsByPool: ReadonlyMap<string, ReadonlyArray<PriceObservation>>,
  observationFloorByPool: ReadonlyMap<string, number>,
  side: "entry" | "exit",
  windowStartMs: number,
): MarkoutRow[] {
  const rows: MarkoutRow[] = [];
  for (const position of positions) {
    const observations = observationsByPool.get(position.poolAddress);
    if (observations === undefined || observations.length === 0) continue;
    const row = markoutRowFor(
      position,
      observations,
      side,
      windowStartMs,
      observationFloorByPool.get(position.poolAddress),
    );
    if (row !== null) rows.push(row);
  }
  return rows;
}

function sortedClosedPositions(rows: ReadonlyArray<PositionRecord>): ReadonlyArray<PositionRecord> {
  // Newest-first only orders the snapshot pool priority; the set itself is
  // kept whole so every aggregate sees the same trade population.
  return [...rows].sort((left, right) => {
    const leftAt = left.closedAt ?? left.paperExitedAt ?? 0;
    const rightAt = right.closedAt ?? right.paperExitedAt ?? 0;
    return rightAt - leftAt;
  });
}

/**
 * Report performance cohorts are trusted-only: backfill rows with an unknown
 * or zero deposit (no basis to score) and live closes whose entry overhead was
 * never measured (rent-unaccounted — stored 0/NULL) stay out of performance,
 * markout, capital-time, daily and strategy-epoch totals. The LP diagnostic
 * receives the unfiltered ledger so its coverage block still counts those
 * exclusions honestly.
 */
export function isReportPerformanceCohortPosition(
  position: PositionRecord,
  classification?: LedgerClassification,
): boolean {
  if (classification !== undefined && !classification.economic) return false;
  const depositedUsd = finiteNumberOrNull(position.depositedUsd);
  if (depositedUsd === null || depositedUsd <= 0) return false;
  const closedAt = position.closedAt ?? position.paperExitedAt;
  if (position.positionPubKey != null && closedAt !== null && closedAt >= RENT_BASIS_EPOCH_MS) {
    return hasMeasuredEntryOverhead(position.entryOverheadUsd);
  }
  return true;
}

function buildSnapshotIndex(
  pools: ReadonlyArray<string>,
  rowsByPool: ReadonlyMap<string, ReadonlyArray<PoolSnapshot>>,
): SnapshotIndex {
  const byPool = new Map<string, ReadonlyArray<PoolSnapshot>>();
  const observationFloorByPool = new Map<string, number>();
  for (const pool of pools) {
    const rows = rowsByPool.get(pool) ?? [];
    // Retention keeps the NEWEST rows. When trimming discards older rows
    // their timestamps are the floor: a horizon anchored before it has no
    // surviving observation and must stay UNKNOWN rather than be measured
    // against a much later price.
    const discarded = rows.slice(0, Math.max(0, rows.length - REPORT_SNAPSHOT_MAX_ROWS_PER_POOL));
    const lastDiscarded = discarded.at(-1);
    if (lastDiscarded !== undefined && Number.isFinite(lastDiscarded.timestamp)) {
      observationFloorByPool.set(pool, lastDiscarded.timestamp);
    }
    byPool.set(pool, rows.slice(-REPORT_SNAPSHOT_MAX_ROWS_PER_POOL));
  }
  return { byPool, observationFloorByPool };
}

function readSnapshots(
  ledger: LoadedReportLedger,
  pools: ReadonlyArray<string>,
  startMs: number,
  endMs: number,
): Effect.Effect<SnapshotReadResult, never> {
  return Effect.gen(function* () {
    if (ledger.dbPath !== undefined) {
      const kernel = readReportSnapshotsKernel(ledger.dbPath, pools, startMs, endMs, ledger.deps);
      if (kernel !== null) {
        const grouped = new Map<string, PoolSnapshot[]>();
        for (const snapshot of kernel.snapshots) {
          const list = grouped.get(snapshot.poolAddress);
          if (list === undefined) grouped.set(snapshot.poolAddress, [snapshot]);
          else list.push(snapshot);
        }
        return {
          index: buildSnapshotIndex(pools, grouped),
          latestByPool: kernel.latestByPool,
        };
      }
    }
    const grouped = new Map<string, ReadonlyArray<PoolSnapshot>>();
    for (const pool of pools) {
      const rows = yield* ledger.db
        .getLightSnapshots(pool, startMs, endMs)
        .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<PoolSnapshot>>([])));
      grouped.set(pool, rows);
    }
    return { index: buildSnapshotIndex(pools, grouped), latestByPool: undefined };
  });
}

function isSaneLedgerTimestamp(value: number | null | undefined, nowMs: number): value is number {
  return value != null && Number.isFinite(value) && Math.abs(value) <= 8.64e15 && value <= nowMs;
}

function dailyPnlRows(
  closed: ReadonlyArray<PositionRecord>,
  days: number,
  nowMs: number,
): DailyPnlRow[] {
  const startMs = nowMs - days * DAY_MS;
  const totals = new Map<string, number>();
  for (const position of closed) {
    const closedAt = position.closedAt ?? position.paperExitedAt;
    const pnl = position.realizedPnlUsd;
    if (!isSaneLedgerTimestamp(closedAt, nowMs) || closedAt < startMs) continue;
    if (pnl === null || !Number.isFinite(pnl)) continue;
    const day = new Date(closedAt).toISOString().slice(0, 10);
    totals.set(day, (totals.get(day) ?? 0) + pnl);
  }
  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, pnlUsd]) => ({ date, pnlUsd }));
}

function capitalIntervals(closed: ReadonlyArray<PositionRecord>, nowMs: number): CapitalInterval[] {
  const intervals: CapitalInterval[] = [];
  for (const position of closed) {
    const closedAt = position.closedAt ?? position.paperExitedAt;
    const openedAt = position.timestamp;
    if (
      !isSaneLedgerTimestamp(closedAt, nowMs) ||
      !isSaneLedgerTimestamp(openedAt, nowMs) ||
      openedAt > closedAt ||
      !Number.isFinite(position.depositedUsd) ||
      !(position.depositedUsd > 0)
    ) {
      continue;
    }
    intervals.push({
      depositedUsd: position.depositedUsd,
      openedAtMs: openedAt,
      closedAtMs: closedAt,
      pnlUsd: position.realizedPnlUsd,
      pnlSol: position.realizedPnlSol ?? null,
      entrySolPriceUsd: position.entrySolPriceUsd ?? null,
    });
  }
  return intervals;
}

/** Stored book equity from the last cycle heartbeat (wallet + open marks); fail-open null. */
function readStoredBookEquityUsd(
  ledger: LoadedReportLedger,
  openPositions: ReadonlyArray<PositionRecord>,
): Effect.Effect<number | null, never> {
  return ledger.metadata(CYCLE_HEALTH_METADATA_KEY).pipe(
    Effect.map((raw) => {
      const health = parseCycleHealth(raw);
      const walletBalanceUsd = health?.walletBalanceUsd;
      if (walletBalanceUsd == null || !Number.isFinite(walletBalanceUsd) || walletBalanceUsd < 0) {
        return null;
      }
      const openValueUsd = openPositions.reduce(
        (sum, position) =>
          sum +
          (Number.isFinite(position.currentValueUsd) ? Math.max(0, position.currentValueUsd) : 0),
        0,
      );
      const equity = walletBalanceUsd + openValueUsd;
      return Number.isFinite(equity) && equity > 0 ? equity : null;
    }),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function positionRangeBars(
  open: ReadonlyArray<PositionRecord>,
  index: SnapshotIndex,
): ReportChartsBlock["positionRangeBars"] {
  const bars: Array<{ poolAddress: string; poolName: string; bar: string }> = [];
  for (const position of open) {
    const entryPrice = finitePositive(position.entryPriceUsd);
    const latest = index.byPool.get(position.poolAddress)?.at(-1);
    if (entryPrice === null || latest === undefined) continue;
    const lowerPrice = binPriceFromSnapshot(latest, position.lowerBinId);
    const upperPrice = binPriceFromSnapshot(latest, position.upperBinId);
    if (lowerPrice === null || upperPrice === null) continue;
    const bar = renderPositionRangeBar(
      entryPrice,
      latest.currentPrice,
      Math.min(lowerPrice, upperPrice),
      Math.max(lowerPrice, upperPrice),
    );
    if (bar.length === 0) continue;
    bars.push({
      poolAddress: position.poolAddress,
      poolName: `${position.tokenXSymbol}/${position.tokenYSymbol}`,
      bar,
    });
  }
  return bars;
}

function emptyCharts(): ReportChartsBlock {
  return { pnlSparkline: "", dailyHeatmap: "", positionRangeBars: [] };
}

function meteoraHistoryBlock(input: {
  readonly fetched: boolean;
  readonly reason: ReportMeteoraHistoryBlock["reason"];
  readonly portfolioTotal: MeteoraPortfolioTotal | null;
  readonly portfolio: MeteoraPortfolioPage | null;
  readonly note: string;
}): ReportMeteoraHistoryBlock {
  return {
    available: input.portfolioTotal !== null || input.portfolio !== null,
    fetched: input.fetched,
    reason: input.reason,
    provenance: METEORA_HISTORY_PROVENANCE,
    portfolioTotal: input.portfolioTotal,
    portfolio: input.portfolio,
    note: input.note,
  };
}

function readMeteoraHistory(
  walletAddress: string | null | undefined,
  options: MeteoraHistoryClientOptions | undefined,
  include: boolean,
): Effect.Effect<ReportMeteoraHistoryBlock, never> {
  const wallet = walletAddress?.trim() ?? "";
  if (!include) {
    return Effect.succeed(
      meteoraHistoryBlock({
        fetched: false,
        reason: "not-requested",
        portfolioTotal: null,
        portfolio: null,
        note: METEORA_HISTORY_NOT_REQUESTED_NOTE,
      }),
    );
  }
  if (wallet.length === 0) {
    return Effect.succeed(
      meteoraHistoryBlock({
        fetched: false,
        reason: "no-wallet",
        portfolioTotal: null,
        portfolio: null,
        note: METEORA_HISTORY_NO_WALLET_NOTE,
      }),
    );
  }
  return Effect.gen(function* () {
    const clientOptions = options ?? {};
    const portfolioTotal = yield* Effect.tryPromise({
      try: () => getMeteoraPortfolioTotal(wallet, clientOptions),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    const portfolio = yield* Effect.tryPromise({
      try: () => getMeteoraPortfolio(wallet, {}, clientOptions),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    const fetchedAny = portfolioTotal !== null || portfolio !== null;
    return meteoraHistoryBlock({
      fetched: true,
      reason: fetchedAny ? "fetched" : "fetch-empty",
      portfolioTotal,
      portfolio,
      note: fetchedAny ? METEORA_HISTORY_NOTE : METEORA_HISTORY_FETCH_EMPTY_NOTE,
    });
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(
        meteoraHistoryBlock({
          fetched: true,
          reason: "fetch-empty",
          portfolioTotal: null,
          portfolio: null,
          note: METEORA_HISTORY_FETCH_EMPTY_NOTE,
        }),
      ),
    ),
  );
}

interface SnapshotPoolSelection {
  readonly pools: string[];
  readonly coverage: ReportSnapshotCoverage;
}

/** A close can still contribute a markout reference inside the lookback window. */
function markoutEligible(position: PositionRecord, windowStartMs: number): boolean {
  return (
    insideSnapshotWindow(position.timestamp, windowStartMs) ||
    insideSnapshotWindow(position.closedAt ?? position.paperExitedAt, windowStartMs)
  );
}

/**
 * Which pools get their snapshots read, under `REPORT_MAX_SNAPSHOT_POOLS` — and
 * what that cap omitted.
 *
 * Open positions come FIRST: a working set whose range bar is the report's
 * live signal must never be starved by a long closed ledger. Remaining
 * capacity goes to closed pools that can still contribute a markout reference
 * (an entry or exit inside the lookback window); closed pools older than the
 * window cannot be measured and never take a slot.
 *
 * The full eligible ordering is built before the cap applies, so the caller
 * can report exactly how many pools/positions were left out instead of
 * presenting a truncated cohort as the whole ledger.
 */
function snapshotPoolSelection(
  closed: ReadonlyArray<PositionRecord>,
  open: ReadonlyArray<PositionRecord>,
  windowStartMs: number,
): SnapshotPoolSelection {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const consider = (poolAddress: string): void => {
    if (seen.has(poolAddress)) return;
    seen.add(poolAddress);
    ordered.push(poolAddress);
  };
  for (const position of open) consider(position.poolAddress);
  const eligibleClosed = closed.filter((position) => markoutEligible(position, windowStartMs));
  for (const position of eligibleClosed) consider(position.poolAddress);
  const pools = ordered.slice(0, REPORT_MAX_SNAPSHOT_POOLS);
  const indexed = new Set(pools);
  const omitted = (poolAddress: string): boolean => !indexed.has(poolAddress);
  const omittedClosedPositions = eligibleClosed.filter((position) =>
    omitted(position.poolAddress),
  ).length;
  // Open positions are rendered under their own cap. A position dropped by it
  // is omitted from the report exactly like one on an unindexed pool, so it
  // must be counted (and block `complete`) instead of disappearing silently —
  // but it is a RENDER cap, not a cohort truncation: open positions never enter
  // the closed cohorts, so the formatter must not claim they understate trades.
  const renderedOpenCount = Math.min(open.length, REPORT_MAX_OPEN_POSITIONS);
  const omittedOpenPositions = open.filter(
    (position, index) => index < renderedOpenCount && omitted(position.poolAddress),
  ).length;
  const rangeCapOmittedOpenPositions = open.length - renderedOpenCount;
  return {
    pools,
    coverage: {
      indexedPools: pools.length,
      omittedPools: ordered.length - pools.length,
      omittedClosedPositions,
      omittedOpenPositions,
      rangeCapOmittedOpenPositions,
      maxPools: REPORT_MAX_SNAPSHOT_POOLS,
      maxOpenPositions: REPORT_MAX_OPEN_POSITIONS,
      complete:
        ordered.length === pools.length &&
        omittedClosedPositions === 0 &&
        omittedOpenPositions === 0 &&
        rangeCapOmittedOpenPositions === 0,
    },
  };
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function finiteOrZero(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? value : 0;
}

function topByCount<T extends string | number>(
  counts: ReadonlyMap<T, number>,
  compare: (left: T, right: T) => number,
): T | null {
  let best: T | null = null;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && compare(key, best) < 0)) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

type PricedClosedPosition = PositionRecord & { realizedPnlUsd: number };

interface UsdPerformanceTotals {
  readonly pricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly grossProfitUsd: number;
  readonly grossLossUsd: number;
  readonly netRealizedPnlUsd: number | null;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
}

function computeUsdPerformance(priced: ReadonlyArray<PricedClosedPosition>): UsdPerformanceTotals {
  let wins = 0;
  let losses = 0;
  let neutrals = 0;
  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let netRealizedPnlUsd = 0;
  let totalDepositedUsd = 0;
  let claimedFeesUsd = 0;
  let claimedRewardsUsd = 0;
  for (const position of priced) {
    const pnl = position.realizedPnlUsd;
    netRealizedPnlUsd += pnl;
    if (pnl > 0) {
      wins += 1;
      grossProfitUsd += pnl;
    } else if (pnl < 0) {
      losses += 1;
      grossLossUsd += Math.abs(pnl);
    } else {
      neutrals += 1;
    }
    totalDepositedUsd += finiteOrZero(position.depositedUsd);
    claimedFeesUsd += finiteOrZero(position.cumulativeFeesClaimedUsd);
    claimedRewardsUsd += finiteOrZero(position.cumulativeRewardsClaimedUsd);
  }
  return {
    pricedTrades: priced.length,
    wins,
    losses,
    neutrals,
    grossProfitUsd,
    grossLossUsd,
    netRealizedPnlUsd: priced.length > 0 ? netRealizedPnlUsd : null,
    totalDepositedUsd,
    claimedFeesUsd,
    claimedRewardsUsd,
  };
}

interface SolPerformanceTotals {
  readonly netRealizedPnlSol: number | null;
  readonly netRealizedPnlSolPct: number | null;
  readonly solPricedTrades: number;
  readonly solBasisTrades: number;
}

function solBasisForPosition(position: PositionRecord): number | null {
  const entrySol = finiteNumberOrNull(position.entrySolPriceUsd);
  const deposited = finiteNumberOrNull(position.depositedUsd);
  if (entrySol === null || entrySol <= 0 || deposited === null || deposited <= 0) return null;
  return deposited / entrySol;
}

function computeSolPerformance(closed: ReadonlyArray<PositionRecord>): SolPerformanceTotals {
  let solPnlTotal = 0;
  let solPnlRows = 0;
  let solMatchedPnl = 0;
  let solBasis = 0;
  let solBasisRows = 0;
  for (const position of closed) {
    const pnlSol = finiteNumberOrNull(position.realizedPnlSol);
    if (pnlSol === null) continue;
    solPnlTotal += pnlSol;
    solPnlRows += 1;
    const basis = solBasisForPosition(position);
    if (basis === null) continue;
    solBasis += basis;
    solBasisRows += 1;
    solMatchedPnl += pnlSol;
  }
  return {
    netRealizedPnlSol: solPnlRows > 0 ? solPnlTotal : null,
    netRealizedPnlSolPct:
      solBasisRows > 0 && solBasis > 0 ? (solMatchedPnl / solBasis) * 100 : null,
    solPricedTrades: solPnlRows,
    solBasisTrades: solBasisRows,
  };
}

interface LaneBinStepTotals {
  readonly topLane: string | null;
  readonly topBinStep: number | null;
}

function positiveBinStep(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function countLanesAndBinSteps(
  closed: ReadonlyArray<PositionRecord>,
  binStepsByPool: ReadonlyMap<string, number>,
): LaneBinStepTotals {
  const laneCounts = new Map<string, number>();
  const binStepCounts = new Map<number, number>();
  for (const position of closed) {
    const lane = position.positionMode ?? "normal";
    laneCounts.set(lane, (laneCounts.get(lane) ?? 0) + 1);
    const binStep = positiveBinStep(binStepsByPool.get(position.poolAddress));
    if (binStep !== null) binStepCounts.set(binStep, (binStepCounts.get(binStep) ?? 0) + 1);
  }
  return {
    topLane: topByCount(laneCounts, (left, right) => left.localeCompare(right)),
    topBinStep: topByCount(binStepCounts, (left, right) => left - right),
  };
}

function retainedFeePctOf(feesUsd: number, liquidityPnlUsd: number | null): number | null {
  if (!(feesUsd > 0) || liquidityPnlUsd === null) return null;
  const fraction = Math.min(Math.max((feesUsd + Math.min(liquidityPnlUsd, 0)) / feesUsd, 0), 1);
  return fraction * 100;
}

interface LaneSolTotals {
  readonly solPricedTrades: number;
  readonly netRealizedPnlSol: number;
}

/** SOL-priced subset over ALL lane rows (independent of the USD-priced set). */
function laneSolTotals(rows: ReadonlyArray<PositionRecord>): LaneSolTotals {
  let solPricedTrades = 0;
  let netRealizedPnlSol = 0;
  for (const position of rows) {
    const pnlSol = finiteNumberOrNull(position.realizedPnlSol);
    if (pnlSol !== null) {
      solPricedTrades += 1;
      netRealizedPnlSol += pnlSol;
    }
  }
  return { solPricedTrades, netRealizedPnlSol };
}

function computeLanePerformance(
  lane: string,
  rows: ReadonlyArray<PositionRecord>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReportLanePerformance {
  const priced: PricedClosedPosition[] = [];
  const { solPricedTrades, netRealizedPnlSol } = laneSolTotals(rows);
  let wins = 0;
  let losses = 0;
  let neutrals = 0;
  let totalDepositedUsd = 0;
  let claimedFeesUsd = 0;
  let claimedRewardsUsd = 0;
  let modeledCloseCostsUsd = 0;
  let modeledCloseCostsTrades = 0;
  for (const position of rows) {
    const pnlUsd = finiteNumberOrNull(position.realizedPnlUsd);
    if (pnlUsd === null) continue;
    priced.push({ ...position, realizedPnlUsd: pnlUsd });
    if (pnlUsd > 0) wins += 1;
    else if (pnlUsd < 0) losses += 1;
    else neutrals += 1;
    totalDepositedUsd += finiteOrZero(position.depositedUsd);
    claimedFeesUsd += finiteOrZero(position.cumulativeFeesClaimedUsd);
    claimedRewardsUsd += finiteOrZero(position.cumulativeRewardsClaimedUsd);
    const modeled = modeledCostsByPosition.get(position.positionId);
    if (modeled !== undefined) {
      modeledCloseCostsUsd += modeled;
      modeledCloseCostsTrades += 1;
    }
  }
  const netRealizedPnlUsd = priced.reduce((sum, row) => sum + row.realizedPnlUsd, 0);
  const netUsdOrNull = priced.length > 0 ? netRealizedPnlUsd : null;
  const liquidityPnlUsd =
    netUsdOrNull === null ? null : netUsdOrNull - claimedFeesUsd - claimedRewardsUsd;
  const feeEfficiency = computeFeeEfficiency({
    deployedCapitalUsd: totalDepositedUsd,
    claimedFeesUsd,
    netAfterCostPnlUsd: netUsdOrNull,
  });
  return {
    lane,
    closedTrades: rows.length,
    pricedTrades: priced.length,
    unpricedTrades: rows.length - priced.length,
    wins,
    losses,
    neutrals,
    solPricedTrades,
    netRealizedPnlUsd: netUsdOrNull,
    netRealizedPnlSol: solPricedTrades > 0 ? netRealizedPnlSol : null,
    totalDepositedUsd,
    avgTicketUsd: priced.length > 0 ? totalDepositedUsd / priced.length : null,
    claimedFeesUsd,
    claimedRewardsUsd,
    liquidityPnlUsd,
    retainedFeePct: retainedFeePctOf(claimedFeesUsd, liquidityPnlUsd),
    modeledCloseCostsUsd,
    modeledCloseCostsTrades,
    netAfterCostPnlUsd: netUsdOrNull,
    netAfterCostPnlPct: feeEfficiency.netAfterCostPnlPct,
    grossFeeYieldOnDeployedPct: feeEfficiency.grossFeeYieldOnDeployedPct,
  };
}

function computeByLane(
  closed: ReadonlyArray<PositionRecord>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReadonlyArray<ReportLanePerformance> {
  const rowsByLane = new Map<string, PositionRecord[]>();
  for (const position of closed) {
    const lane = cohortOf(position.positionMode);
    const rows = rowsByLane.get(lane);
    if (rows === undefined) rowsByLane.set(lane, [position]);
    else rows.push(position);
  }
  return [...rowsByLane.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([lane, rows]) => computeLanePerformance(lane, rows, modeledCostsByPosition));
}

/** `modeledCostsUsd` from the first EXIT event's metadata (pnl-audit extraction). */
function modeledCostsFromExitMetadata(metadata: string | null): number | null {
  if (metadata === null) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const value = (parsed as { readonly modeledCostsUsd?: JsonValue }).modeledCostsUsd;
    if (Object.prototype.toString.call(value) !== "[object Number]") return null;
    // SAFETY: The preceding branch establishes the asserted primitive type before this operation.
    const modeled = value as number;
    return Number.isFinite(modeled) ? modeled : null;
  } catch {
    return null;
  }
}

interface LedgerMetadataView {
  readonly provenanceKind: string | null;
  readonly emptyReap: boolean | null;
  readonly entryFillVerified: boolean | null;
  readonly entryLowerBinId: number | null;
  readonly entryUpperBinId: number | null;
  readonly repaired: boolean;
  readonly modeledCostsUsd: number | null;
}

const LedgerMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  emptyReap: Schema.optional(Schema.Union([Schema.Boolean, Schema.Null])),
  fillVerified: Schema.optional(Schema.Union([Schema.Boolean, Schema.Null])),
  lowerBinId: Schema.optional(Schema.Union([Schema.Number, Schema.Null])),
  upperBinId: Schema.optional(Schema.Union([Schema.Number, Schema.Null])),
  chainLedgerRepaired: Schema.optional(Schema.Union([Schema.Number, Schema.Boolean, Schema.Null])),
});
const LedgerMetadataJson = Schema.fromJsonString(LedgerMetadataSchema);
type LedgerMetadataJsonView = Schema.Schema.Type<typeof LedgerMetadataSchema>;

function decodeLedgerMetadata(metadata: string | null): LedgerMetadataJsonView | null {
  if (metadata === null) return null;
  try {
    return Schema.decodeUnknownSync(LedgerMetadataJson)(metadata);
  } catch {
    return null;
  }
}

const EMPTY_LEDGER_METADATA: LedgerMetadataJsonView = {};

function eventMetadata(
  events: ReadonlyArray<{ readonly event: string; readonly metadata: string | null }>,
  name: string,
): string | null {
  const found = events.find((event) => event.event === name);
  return found?.metadata ?? null;
}

function ledgerMetadataFromEvents(
  events: ReadonlyArray<{ readonly event: string; readonly metadata: string | null }>,
): LedgerMetadataView {
  const exitMetadata = eventMetadata(events, "EXIT");
  const enterMetadata = eventMetadata(events, "ENTER");
  const exitMeta = decodeLedgerMetadata(exitMetadata) ?? EMPTY_LEDGER_METADATA;
  const enterMeta = decodeLedgerMetadata(enterMetadata) ?? EMPTY_LEDGER_METADATA;
  return {
    provenanceKind: nonEmptyKind(exitMeta.kind) ?? nonEmptyKind(enterMeta.kind),
    emptyReap: exitMeta.emptyReap === true ? true : null,
    entryFillVerified: enterMeta.fillVerified ?? null,
    entryLowerBinId: finiteNumberOrNull(enterMeta.lowerBinId),
    entryUpperBinId: finiteNumberOrNull(enterMeta.upperBinId),
    repaired: exitMeta.chainLedgerRepaired === 1 || exitMeta.chainLedgerRepaired === true,
    modeledCostsUsd: modeledCostsFromExitMetadata(exitMetadata),
  };
}

function nonEmptyKind(kind: string | null | undefined): string | null {
  return kind != null && kind.length > 0 ? kind : null;
}

/**
 * Per-position EXIT/ENTER metadata views (modeled costs + quarantine
 * classification inputs), read from position events fail-open per position:
 * a failed read contributes no entry (classification falls back to the
 * position-row fields alone), never a fabricated provenance.
 */
function readExitLedgerMetadata(
  db: DbApi,
  closed: ReadonlyArray<PositionRecord>,
  batchedEvents: ReadonlyArray<PositionEventRow> | null,
): Effect.Effect<
  {
    readonly byPosition: ReadonlyMap<
      string,
      LedgerMetadataView & { readonly classification: LedgerClassification }
    >;
    readonly eventsByPosition: ReadonlyMap<string, ReadonlyArray<FeeDispositionEvent>>;
  },
  never
> {
  return Effect.gen(function* () {
    const byPosition = new Map<
      string,
      LedgerMetadataView & { readonly classification: LedgerClassification }
    >();
    const eventsByPosition = new Map<string, ReadonlyArray<FeeDispositionEvent>>();
    const groupedEvents =
      batchedEvents === null
        ? null
        : (() => {
            const grouped = new Map<string, Array<(typeof batchedEvents)[number]>>();
            for (const event of batchedEvents) {
              if (event.positionId === null) continue;
              const list = grouped.get(event.positionId);
              if (list === undefined) grouped.set(event.positionId, [event]);
              else list.push(event);
            }
            return grouped;
          })();
    for (const position of closed) {
      const events =
        groupedEvents !== null
          ? (groupedEvents.get(position.positionId) ?? [])
          : yield* db
              .getPositionEventsByPosition(position.positionId)
              .pipe(Effect.catch(() => Effect.succeed([])));
      const view = ledgerMetadataFromEvents(events);
      byPosition.set(position.positionId, {
        ...view,
        classification: classifyLedgerRow({
          depositedUsd: position.depositedUsd,
          realizedPnlUsd: position.realizedPnlUsd,
          provenanceKind: view.provenanceKind,
          emptyReap: view.emptyReap,
          entryFillVerified: view.entryFillVerified,
          repaired: view.repaired,
        }),
      });
      eventsByPosition.set(
        position.positionId,
        events.map((event) => ({
          event: event.event,
          valueUsd: event.valueUsd,
          feesUsd: event.feesUsd,
          metadata: event.metadata,
        })),
      );
    }
    return { byPosition, eventsByPosition };
  });
}

function modeledCostsByPositionFrom(
  closed: ReadonlyArray<PositionRecord>,
  metadataByPosition: ReadonlyMap<string, LedgerMetadataView>,
): ReadonlyMap<string, number> {
  const costs = new Map<string, number>();
  for (const position of closed) {
    if (finiteNumberOrNull(position.realizedPnlUsd) === null) continue;
    const modeled = metadataByPosition.get(position.positionId)?.modeledCostsUsd ?? null;
    if (modeled !== null) costs.set(position.positionId, modeled);
  }
  return costs;
}

/**
 * Closed-ledger profitability summary (pure): win rate / profit factor over
 * priced closes, USD and SOL net realized PnL, claimed fees vs the
 * IL-adjusted (ex-fees) component, the most common lane/bin step, and the
 * per-lane priced breakdown. Unpriced closes never enter PnL math; absent
 * values stay null, never zero.
 */
function computePerformanceSummary(
  closed: ReadonlyArray<PositionRecord>,
  binStepsByPool: ReadonlyMap<string, number>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
  quarantine?: {
    readonly quarantinedTrades: number;
    readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
  },
  precomputedExtras?: ReportTradeExtras,
): ReportPerformanceSummary {
  const priced = closed.filter(
    (position): position is PricedClosedPosition =>
      position.realizedPnlUsd !== null &&
      position.realizedPnlUsd !== undefined &&
      Number.isFinite(position.realizedPnlUsd),
  );
  const usd = computeUsdPerformance(priced);
  const sol = computeSolPerformance(closed);
  const laneBin = countLanesAndBinSteps(closed, binStepsByPool);
  const netPct =
    usd.netRealizedPnlUsd !== null && usd.totalDepositedUsd > 0
      ? (usd.netRealizedPnlUsd / usd.totalDepositedUsd) * 100
      : null;
  const winRatePct = closedWinRatePct(usd.wins, usd.pricedTrades);
  const profitFactor = usd.grossLossUsd > 0 ? usd.grossProfitUsd / usd.grossLossUsd : null;
  const netIlAdjustedPnlUsd =
    usd.netRealizedPnlUsd === null
      ? null
      : usd.netRealizedPnlUsd - usd.claimedFeesUsd - usd.claimedRewardsUsd;
  const extras = precomputedExtras ?? summarizeReportTradeExtras(closed);
  // Measurement-only LP health KPIs over the same closed cohort. Priced-only
  // by construction (unpriced closes are disclosed by their counts, never
  // assumed to be zero PnL).
  const lpHealth = computeLpHealthKpis(
    closed.map((position) => ({
      realizedPnlUsd: position.realizedPnlUsd,
      claimedFeesUsd: position.cumulativeFeesClaimedUsd,
      claimedRewardsUsd: position.cumulativeRewardsClaimedUsd,
    })),
  );

  return {
    closedTrades: closed.length,
    pricedTrades: usd.pricedTrades,
    unpricedTrades: closed.length - usd.pricedTrades,
    wins: usd.wins,
    losses: usd.losses,
    neutrals: usd.neutrals,
    winRatePct,
    profitFactor,
    grossProfitUsd: usd.grossProfitUsd,
    grossLossUsd: usd.grossLossUsd,
    totalDepositedUsd: usd.totalDepositedUsd,
    netRealizedPnlUsd: usd.netRealizedPnlUsd,
    netRealizedPnlPct: netPct,
    netRealizedPnlSol: sol.netRealizedPnlSol,
    netRealizedPnlSolPct: sol.netRealizedPnlSolPct,
    solPricedTrades: sol.solPricedTrades,
    solBasisTrades: sol.solBasisTrades,
    claimedFeesUsd: usd.claimedFeesUsd,
    claimedRewardsUsd: usd.claimedRewardsUsd,
    netIlAdjustedPnlUsd,
    topLane: laneBin.topLane,
    topBinStep: laneBin.topBinStep,
    byLane: computeByLane(closed, modeledCostsByPosition),
    byQuoteMint: extras.byQuoteMint,
    maxWinStreak: extras.maxWinStreak,
    currentWinStreak: extras.currentWinStreak,
    avgHoldHours: extras.avgHoldHours,
    unclampedFeeRetentionPct: extras.unclampedFeeRetentionPct,
    retainedFeePct: extras.retainedFeePct,
    feeRetentionRatio: lpHealth.feeRetentionRatio,
    roundtripRate: lpHealth.roundtripRate,
    roundtripTrades: lpHealth.roundtripCloses,
    bestWinUsd: extras.bestWinUsd,
    equityCurve: extras.equityCurve,
    quarantinedTrades: quarantine?.quarantinedTrades ?? 0,
    quarantinedByReason: quarantine?.quarantinedByReason ?? emptyQuarantineByReason(),
  };
}

function indexedBinStep(index: SnapshotIndex, pool: string): number | null {
  return positiveBinStep(index.byPool.get(pool)?.at(-1)?.binStep);
}

function readLatestSnapshots(
  ledger: LoadedReportLedger,
  pools: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, PoolSnapshot | null>, never> {
  if (pools.length === 0) return Effect.succeed(new Map());
  if (ledger.dbPath !== undefined) {
    const kernel = readReportLatestSnapshotsKernel(ledger.dbPath, pools, ledger.deps);
    if (kernel !== null) {
      const result = new Map<string, PoolSnapshot | null>();
      for (const pool of pools) result.set(pool, kernel.get(pool) ?? null);
      return Effect.succeed(result);
    }
  }
  return Effect.gen(function* () {
    const readLatest = ledger.db.getLatestLightSnapshot ?? ledger.db.getLatestSnapshot;
    const result = new Map<string, PoolSnapshot | null>();
    for (const pool of pools) {
      if (readLatest === undefined) {
        result.set(pool, null);
        continue;
      }
      const snapshot = yield* readLatest(pool).pipe(Effect.catch(() => Effect.succeed(null)));
      result.set(pool, snapshot);
    }
    return result;
  });
}

/**
 * Resolve the latest known bin step for closed-trade pools (bounded to the
 * report snapshot pool cap). Uses the already-indexed snapshot when available,
 * then the kernel's latest snapshot rows, then one latest-light-snapshot read
 * per missing pool (fail-open).
 */
function readClosedPoolBinSteps(
  ledger: LoadedReportLedger,
  closed: ReadonlyArray<PositionRecord>,
  index: SnapshotIndex,
  latestByPool: ReadonlyMap<string, PoolSnapshot> | undefined,
): Effect.Effect<ReadonlyMap<string, number>, never> {
  return Effect.gen(function* () {
    const binSteps = new Map<string, number>();
    const pools = [...new Set(closed.map((position) => position.poolAddress))].slice(
      0,
      REPORT_MAX_SNAPSHOT_POOLS,
    );
    const pending: string[] = [];
    for (const pool of pools) {
      const fromIndex = indexedBinStep(index, pool);
      if (fromIndex !== null) {
        binSteps.set(pool, fromIndex);
        continue;
      }
      const fromLatest = positiveBinStep(latestByPool?.get(pool)?.binStep);
      if (fromLatest !== null) binSteps.set(pool, fromLatest);
      else pending.push(pool);
    }
    if (pending.length > 0) {
      const latest = yield* readLatestSnapshots(ledger, pending);
      for (const pool of pending) {
        const binStep = positiveBinStep(latest.get(pool)?.binStep);
        if (binStep !== null) binSteps.set(pool, binStep);
      }
    }
    return binSteps;
  });
}

/**
 * Build the analytics report. Every block degrades independently: a failed
 * snapshot read yields empty charts/markouts, a failed closed-position read
 * yields empty capital-time numbers, and the Data API block is skipped unless
 * explicitly requested.
 */
const STRATEGY_TIMELINE_NOTE =
  "closed trades are attributed by ENTRY time to the config epoch that was APPLIED then (pending changes made in CLI are not live until engine restart/hot-reload); exact config values are redacted local ledger data, never live account secrets";

function timelineEventOf(event: ConfigHistoryEvent): ReportStrategyTimelineEvent {
  return {
    id: event.id,
    atMs: event.timestamp,
    appliedAtMs: event.appliedAt,
    pending: event.appliedAt === null,
    prismVersion: event.prismVersion,
    configVersion: event.configVersion,
    source: event.source,
    label: event.label,
    changeCount: event.changes.length,
    changes: event.changes,
  };
}

function epochPerformanceOf(
  positions: ReadonlyArray<PositionRecord>,
  binStepsByPool: ReadonlyMap<string, number>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReportStrategyEpochPerformance {
  const summary = computePerformanceSummary(positions, binStepsByPool, modeledCostsByPosition);
  return {
    closedTrades: summary.closedTrades,
    pricedTrades: summary.pricedTrades,
    unpricedTrades: summary.unpricedTrades,
    wins: summary.wins,
    losses: summary.losses,
    neutrals: summary.neutrals,
    solPricedTrades: summary.solPricedTrades ?? 0,
    netRealizedPnlUsd: summary.netRealizedPnlUsd,
    netRealizedPnlSol: summary.netRealizedPnlSol,
    winRatePct: summary.winRatePct,
    profitFactor: summary.profitFactor,
    totalDepositedUsd: summary.totalDepositedUsd,
    claimedFeesUsd: summary.claimedFeesUsd,
    claimedRewardsUsd: summary.claimedRewardsUsd,
    netIlAdjustedPnlUsd: summary.netIlAdjustedPnlUsd,
  };
}

type AppliedHistoryEvent = ConfigHistoryEvent & { readonly appliedAt: number };

function isAppliedHistoryEvent(event: ConfigHistoryEvent): event is AppliedHistoryEvent {
  return event.appliedAt !== null;
}

function sortAppliedHistory(history: ReadonlyArray<ConfigHistoryEvent>): AppliedHistoryEvent[] {
  return history
    .filter(isAppliedHistoryEvent)
    .sort((left, right) =>
      left.appliedAt === right.appliedAt
        ? left.timestamp - right.timestamp
        : left.appliedAt - right.appliedAt,
    );
}

function epochForPosition(
  position: PositionRecord,
  applied: ReadonlyArray<AppliedHistoryEvent>,
): AppliedHistoryEvent | null {
  let matched: AppliedHistoryEvent | null = null;
  for (const event of applied) {
    if (event.appliedAt <= position.timestamp) matched = event;
    else break;
  }
  return matched;
}

interface EpochAssignment {
  readonly byEpoch: Map<string, PositionRecord[]>;
  readonly unrecorded: PositionRecord[];
}

function assignPositionsToEpochs(
  closed: ReadonlyArray<PositionRecord>,
  applied: ReadonlyArray<AppliedHistoryEvent>,
): EpochAssignment {
  const byEpoch = new Map<string, PositionRecord[]>();
  const unrecorded: PositionRecord[] = [];
  for (const position of closed) {
    const matched = epochForPosition(position, applied);
    if (matched === null) {
      unrecorded.push(position);
      continue;
    }
    const bucket = byEpoch.get(matched.id);
    if (bucket === undefined) byEpoch.set(matched.id, [position]);
    else bucket.push(position);
  }
  return { byEpoch, unrecorded };
}

function unrecordedEpochBlock(
  unrecorded: ReadonlyArray<PositionRecord>,
  firstAppliedAt: number | null,
  binStepsByPool: ReadonlyMap<string, number>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReportStrategyEpoch {
  return {
    epochId: "unrecorded",
    eventId: null,
    startedAtMs: Math.min(...unrecorded.map((position) => position.timestamp)),
    endedAtMs: firstAppliedAt,
    prismVersion: null,
    configVersion: null,
    source: null,
    label: "before config history was recorded",
    changes: [],
    performance: epochPerformanceOf(unrecorded, binStepsByPool, modeledCostsByPosition),
  };
}

function epochBlockForEvent(
  event: AppliedHistoryEvent,
  next: AppliedHistoryEvent | undefined,
  positions: ReadonlyArray<PositionRecord>,
  binStepsByPool: ReadonlyMap<string, number>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReportStrategyEpoch {
  return {
    epochId: event.id,
    eventId: event.id,
    startedAtMs: event.appliedAt,
    endedAtMs: next?.appliedAt ?? null,
    prismVersion: event.prismVersion,
    configVersion: event.configVersion,
    source: event.source,
    label: event.label,
    changes: event.changes,
    performance: epochPerformanceOf(positions, binStepsByPool, modeledCostsByPosition),
  };
}

function buildStrategyTimeline(
  history: ReadonlyArray<ConfigHistoryEvent>,
  closed: ReadonlyArray<PositionRecord>,
  binStepsByPool: ReadonlyMap<string, number>,
  modeledCostsByPosition: ReadonlyMap<string, number>,
): ReportStrategyTimelineBlock {
  const events = history.map(timelineEventOf);
  const applied = sortAppliedHistory(history);
  const assignment = assignPositionsToEpochs(closed, applied);
  const epochs: ReportStrategyEpoch[] = [];
  if (assignment.unrecorded.length > 0) {
    epochs.push(
      unrecordedEpochBlock(
        assignment.unrecorded,
        applied[0]?.appliedAt ?? null,
        binStepsByPool,
        modeledCostsByPosition,
      ),
    );
  }
  for (let index = 0; index < applied.length; index += 1) {
    const event = applied[index]!;
    epochs.push(
      epochBlockForEvent(
        event,
        applied[index + 1],
        assignment.byEpoch.get(event.id) ?? [],
        binStepsByPool,
        modeledCostsByPosition,
      ),
    );
  }
  return {
    events,
    epochs,
    pendingEvents: events.filter((event) => event.pending).length,
    note: STRATEGY_TIMELINE_NOTE,
  };
}

export interface ReportAnalyticsLedgerView {
  readonly report: ReportAnalytics;
  /** Raw closed ledger rows, unfiltered and in read order (the calendar card cohort). */
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  /** Ledger-open rows (neither closed, paper-exited nor pending close). */
  readonly openPositions: ReadonlyArray<PositionRecord>;
}

/**
 * Build the analytics report together with the ledger rows it was computed
 * from, so a caller that also needs the closed/open positions (the report
 * cards) consumes this one Blood `report-ledger` read instead of issuing a
 * second ledger read of its own.
 */
export function buildReportAnalyticsWithLedger(
  input: ReportAnalyticsInput,
): Effect.Effect<ReportAnalyticsLedgerView, never> {
  return Effect.gen(function* () {
    const requestedNow = input.nowMs;
    const nowMs =
      requestedNow !== undefined &&
      Number.isFinite(requestedNow) &&
      Math.abs(requestedNow) <= 8.64e15
        ? requestedNow
        : Date.now();
    const wallet = input.walletAddress?.trim() ?? "";
    const agentInstanceId = input.agentInstanceId ?? "primary";
    const ledger = yield* loadReportLedger(input, wallet, agentInstanceId);
    const allClosed = sortedClosedPositions(ledger.closedRaw);
    const ledgerRead = yield* readExitLedgerMetadata(input.db, allClosed, ledger.closedEvents);
    const ledgerMetadataByPosition = ledgerRead.byPosition;
    const classificationOf = (position: PositionRecord): LedgerClassification =>
      ledgerMetadataByPosition.get(position.positionId)?.classification ??
      classifyLedgerRow({
        depositedUsd: position.depositedUsd,
        realizedPnlUsd: position.realizedPnlUsd,
      });
    const quarantineSummary = summarizeQuarantine(
      allClosed.map((position) => ({
        positionId: position.positionId,
        classification: classificationOf(position),
      })),
    );
    const closed = allClosed.filter((position) =>
      isReportPerformanceCohortPosition(position, classificationOf(position)),
    );
    const open = ledger.open;
    const storedEquityUsd = yield* readStoredBookEquityUsd(ledger, open);
    const windowStartMs = nowMs - REPORT_SNAPSHOT_LOOKBACK_MS;
    const selection = snapshotPoolSelection(closed, open, windowStartMs);
    // Read extra close-price context BEFORE the lookback window: a close just
    // inside the window can have its only valid baseline print just outside it
    // (e.g. a close at W+1m anchored by a print at W−1m). Trimming it made the
    // post-close fallback measure from a later, different baseline and report a
    // fabricated markout. Reference eligibility stays restricted to the window
    // (`insideSnapshotWindow`); only the context read widens.
    const snapshotQueryStartMs = windowStartMs - REPORT_CLOSE_PRICE_MAX_GAP_MS;
    const snapshotRead = yield* readSnapshots(ledger, selection.pools, snapshotQueryStartMs, nowMs);
    const index = snapshotRead.index;
    const observations = observationIndex(index);
    const floors = index.observationFloorByPool;
    const entryRows = markoutRowsFor(closed, observations, floors, "entry", windowStartMs);
    const exitRows = markoutRowsFor(closed, observations, floors, "exit", windowStartMs);
    const daily = dailyPnlRows(closed, 30, nowMs);
    const binStepsByPool = yield* readClosedPoolBinSteps(
      ledger,
      closed,
      index,
      snapshotRead.latestByPool,
    );
    const modeledCostsByPosition = modeledCostsByPositionFrom(closed, ledgerMetadataByPosition);
    const tradeExtras = yield* Effect.tryPromise({
      try: () => summarizeReportTradeExtrasKernelPrimary(closed),
      catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.orDie);
    const lpScorePositions = allClosed.map((position) => ({
      ...position,
      provenanceKind: ledgerMetadataByPosition.get(position.positionId)?.provenanceKind ?? null,
      emptyReap: ledgerMetadataByPosition.get(position.positionId)?.emptyReap ?? null,
      entryFillVerified:
        ledgerMetadataByPosition.get(position.positionId)?.entryFillVerified ?? null,
      repaired: ledgerMetadataByPosition.get(position.positionId)?.repaired ?? false,
    }));
    const performance = computePerformanceSummary(
      closed,
      binStepsByPool,
      modeledCostsByPosition,
      {
        quarantinedTrades: quarantineSummary.count,
        quarantinedByReason: quarantineSummary.byReason,
      },
      tradeExtras,
    );
    const feeDisposition = summarizeFeeDisposition(
      closed.flatMap((position) => ledgerRead.eventsByPosition.get(position.positionId) ?? []),
    );
    const closedCohortRows = closed.map((position) => {
      const metadata = ledgerMetadataByPosition.get(position.positionId);
      const binStep = binStepsByPool.get(position.poolAddress);
      return {
        rangeWidthPct: rangeWidthPctFromBins({
          binStep: binStep ?? null,
          lowerBinId: metadata?.entryLowerBinId ?? null,
          upperBinId: metadata?.entryUpperBinId ?? null,
        }),
        depositedUsd: position.depositedUsd,
        realizedPnlUsd: position.realizedPnlUsd,
        cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: position.cumulativeRewardsClaimedUsd,
        openedAtMs: position.timestamp,
        closedAtMs: position.closedAt,
        entryOverheadUsd: position.entryOverheadUsd ?? null,
        overheadDecomposition: decomposeEntryOverheadFromEvents({
          entryOverheadUsd: position.entryOverheadUsd ?? null,
          events: ledgerRead.eventsByPosition.get(position.positionId) ?? [],
        }),
      };
    });
    const rangeCohorts = summarizeRangeCohorts(closedCohortRows);
    const ticketSizeCohorts = summarizeTicketSizeCohorts(closedCohortRows);
    const capitalTime = computeCapitalTimeMetrics(capitalIntervals(closed, nowMs), { nowMs });
    const feeEfficiency = buildReportFeeEfficiency({
      equityUsd: storedEquityUsd,
      averageDeployedUsd: capitalTime.averageDeployedUsd,
      performance,
      ticketSizeCohorts,
    });
    const syntheticSummary = ledger.syntheticSummary;
    const metadataSource = { getMetadataByPrefix: ledger.metadataByPrefix };
    const configHistory = yield* readConfigHistory(metadataSource);
    const deployMarkers = yield* readDeployEpochs(metadataSource);
    const marketStageRaw = yield* ledger.metadata(MARKET_STAGE_HISTORY_METADATA_KEY);
    const marketStage = readMarketStageStatus(marketStageRaw);
    const meteoraHistory = yield* readMeteoraHistory(
      input.walletAddress,
      input.meteoraHistoryOptions,
      input.includeMeteoraHistory === true,
    );
    const report: ReportAnalytics = {
      schemaVersion: HARNESS_ENVELOPE_SCHEMA_VERSION,
      generatedAtMs: nowMs,
      markouts: {
        horizons: MARKOUT_HORIZONS.map((horizon) => ({
          key: horizon.key,
          horizonMs: horizon.horizonMs,
        })),
        entryCohorts: summarizeMarkoutsByCohort(entryRows),
        exitCohorts: summarizeMarkoutsByCohort(exitRows),
        entryRows: entryRows.length,
        exitRows: exitRows.length,
        coverage: selection.coverage,
      },
      capitalTime,
      charts: {
        ...emptyCharts(),
        pnlSparkline: renderPnlSparkline(daily.map((row) => row.pnlUsd)),
        dailyHeatmap: renderDailyCalendarHeatmap(daily),
        positionRangeBars: positionRangeBars(open.slice(0, REPORT_MAX_OPEN_POSITIONS), index),
      },
      meteoraHistory,
      performance,
      rangeCohorts,
      ticketSizeCohorts,
      economicAccounting: buildEconomicAccounting(performance, syntheticSummary),
      feeDisposition,
      feeEfficiency,
      // Open positions are threaded in so the LP diagnostic's excludedOpen
      // count is real (they never score — closed-only by design). Pass the
      // unfiltered ledger so coverage still counts rent-unaccounted/unknown-
      // deposit exclusions.
      lpScore: yield* failOpenPromise(
        "report-analytics:lp-score",
        () => buildReportLpScorePrimary(lpScorePositions, nowMs, open, input.lpScoreOptions),
        () => buildReportLpScore(lpScorePositions, nowMs, open, input.lpScoreOptions),
      ),
      strategyTimeline: buildStrategyTimeline(
        configHistory,
        closed,
        binStepsByPool,
        modeledCostsByPosition,
      ),
      deployEpochs: yield* failOpenPromise(
        "report-analytics:summarize-deploy-epochs",
        () => summarizeDeployEpochs(deployEpochTradeRows(closed), deployMarkers),
        () => ({
          epochs: [],
          markers: 0,
          thresholds: DEPLOY_EPOCH_THRESHOLDS,
          note: "deploy epochs unavailable",
        }),
      ),
      marketStage,
    };
    return { report, closedPositions: ledger.closedRaw, openPositions: ledger.open };
  });
}

export function buildReportAnalytics(
  input: ReportAnalyticsInput,
): Effect.Effect<ReportAnalytics, never> {
  return buildReportAnalyticsWithLedger(input).pipe(Effect.map((view) => view.report));
}
