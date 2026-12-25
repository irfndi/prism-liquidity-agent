/**
 * Closed-trade cohort diagnostics for the local ledger.
 *
 * - Range-width cohorts (Revert-style): bucket closed positions by the
 *   geometric total width of their ENTRY range
 *   (`(1 + binStep/10_000)^bins - 1`) so fee / net-realized performance can
 *   be compared across micro, narrow, wide, and ultra-wide ranges.
 * - Ticket-size cohorts: bucket by deposited USD so dust tickets and fixed
 *   per-ticket costs are visible separately from larger concentrated tickets.
 *
 * Both keep Prism's ledger semantics: PnL is net realized USD (fees,
 * divergence/IL, and costs already booked), never gross APR, and unknown
 * metadata is counted separately rather than fabricated into a bucket.
 */

import { hasMeasuredEntryOverhead } from "./pnl.js";
import {
  computeFeeEfficiency,
  summarizeOverheadDecomposition,
  type OverheadDecomposition,
} from "./book-economics.js";

export type RangeCohortKey = "micro" | "narrow" | "wide" | "ultra-wide";
export type TicketSizeCohortKey = "dust" | "small" | "mid" | "large" | "whale";

interface RangeCohortBucketDefinition {
  readonly key: RangeCohortKey;
  readonly label: string;
}

const RANGE_COHORT_BUCKETS: ReadonlyArray<RangeCohortBucketDefinition> = [
  { key: "micro", label: "<5%" },
  { key: "narrow", label: "5-20%" },
  { key: "wide", label: "20-50%" },
  { key: "ultra-wide", label: "50%+" },
];

interface TicketSizeCohortBucketDefinition {
  readonly key: TicketSizeCohortKey;
  readonly label: string;
  readonly minUsd: number;
  readonly maxUsd: number | null;
}

const TICKET_SIZE_COHORT_BUCKETS: ReadonlyArray<TicketSizeCohortBucketDefinition> = [
  { key: "dust", label: "<$15", minUsd: 0, maxUsd: 15 },
  { key: "small", label: "$15-25", minUsd: 15, maxUsd: 25 },
  { key: "mid", label: "$25-40", minUsd: 25, maxUsd: 40 },
  { key: "large", label: "$40-60", minUsd: 40, maxUsd: 60 },
  { key: "whale", label: "$60+", minUsd: 60, maxUsd: null },
];

const RANGE_COHORT_NOTE =
  "diagnostic only: geometric total range width from ENTRY bins and pool binStep; net realized PnL includes fees, divergence/IL, and costs (not gross APR)";
const TICKET_SIZE_COHORT_NOTE =
  "diagnostic only: buckets closed trades by deposited USD; net realized PnL includes fees, divergence/IL, and costs (not gross APR)";

export interface ClosedTradeCohortInput {
  readonly rangeWidthPct: number | null;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  readonly cumulativeRewardsClaimedUsd: number | null;
  readonly openedAtMs: number | null;
  readonly closedAtMs: number | null;
  /** Measured entry overhead (rent + entry tx fee + prep slippage) for this close. */
  readonly entryOverheadUsd: number | null;
  /** Refundable-rent vs sunk-cost decomposition when ENTER/EXIT metadata supports it. */
  readonly overheadDecomposition?: OverheadDecomposition | null | undefined;
}

interface ClosedTradeCohortStatsFields {
  readonly label: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly winRatePct: number | null;
  readonly profitFactor: number | null;
  readonly totalDepositedUsd: number;
  readonly netRealizedPnlUsd: number | null;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  readonly netIlAdjustedPnlUsd: number | null;
  readonly medianHoldMinutes: number | null;
  /** Mean measured entry overhead across closes that recorded one; null when none did. */
  readonly avgEntryOverheadUsd: number | null;
  /** Gross claimed fees / deployed capital × 100 (closed-trade cohort). */
  readonly grossFeeYieldOnDeployedPct: number | null;
  /** Realized PnL net of booked costs (explicit alias of netRealizedPnlUsd). */
  readonly netAfterCostPnlUsd: number | null;
  /** netAfterCostPnlUsd / totalDepositedUsd × 100; null when unpriced/empty. */
  readonly netAfterCostPnlPct: number | null;
  /** Mean refundable rent across closes with a measured decomposition; null when none. */
  readonly avgRefundableRentUsd: number | null;
  /** Mean sunk entry cost across closes with a measured decomposition; null when none. */
  readonly avgSunkEntryCostUsd: number | null;
  /** Mean unallocated (bundled) overhead; null when none measured. */
  readonly avgUnallocatedEntryOverheadUsd: number | null;
  /** Closes whose entry-overhead decomposition was complete (rent + sunk resolved). */
  readonly overheadDecompositionCompleteTrades: number;
}

export interface RangeCohortStats extends ClosedTradeCohortStatsFields {
  readonly key: RangeCohortKey;
}

export interface TicketSizeCohortStats extends ClosedTradeCohortStatsFields {
  readonly key: TicketSizeCohortKey;
}

export interface ReportRangeCohortsBlock {
  readonly buckets: ReadonlyArray<RangeCohortStats>;
  readonly closedTrades: number;
  readonly coveredTrades: number;
  readonly unknownRangeTrades: number;
  readonly note: string;
}

export interface ReportTicketSizeCohortsBlock {
  readonly buckets: ReadonlyArray<TicketSizeCohortStats>;
  readonly closedTrades: number;
  readonly coveredTrades: number;
  readonly unknownDepositTrades: number;
  readonly note: string;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/**
 * Geometric total price width of a bin range: `(1 + binStep/10_000)^bins − 1`
 * (covers lower..upper inclusive). Null on unknown/malformed inputs — never a
 * guessed width.
 */
export function rangeWidthPctFromBins(input: {
  readonly binStep: number | null | undefined;
  readonly lowerBinId: number | null | undefined;
  readonly upperBinId: number | null | undefined;
}): number | null {
  const step = finiteNumberOrNull(input.binStep);
  const lower = finiteNumberOrNull(input.lowerBinId);
  const upper = finiteNumberOrNull(input.upperBinId);
  if (step === null || step <= 0) return null;
  if (lower === null || upper === null || !Number.isInteger(lower) || !Number.isInteger(upper)) {
    return null;
  }
  if (upper < lower) return null;
  const bins = upper - lower + 1;
  const width = (Math.pow(1 + step / 10_000, bins) - 1) * 100;
  return Number.isFinite(width) && width >= 0 ? width : null;
}

function rangeCohortKeyForWidth(widthPct: number | null | undefined): RangeCohortKey | null {
  const width = finiteNumberOrNull(widthPct);
  if (width === null || width < 0) return null;
  if (width < 5) return "micro";
  if (width < 20) return "narrow";
  if (width < 50) return "wide";
  return "ultra-wide";
}

function ticketSizeCohortKeyForDeposit(
  depositedUsd: number | null | undefined,
): TicketSizeCohortKey | null {
  const deposit = finiteNumberOrNull(depositedUsd);
  if (deposit === null || deposit <= 0) return null;
  for (const bucket of TICKET_SIZE_COHORT_BUCKETS) {
    if (deposit >= bucket.minUsd && (bucket.maxUsd === null || deposit < bucket.maxUsd)) {
      return bucket.key;
    }
  }
  return null;
}

function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function sumFinite(
  rows: ReadonlyArray<ClosedTradeCohortInput>,
  pick: (row: ClosedTradeCohortInput) => number | null,
  options: { readonly nonNegative?: boolean } = {},
): number {
  let total = 0;
  for (const row of rows) {
    const value = finiteNumberOrNull(pick(row));
    if (value !== null && (options.nonNegative !== true || value >= 0)) total += value;
  }
  return total;
}

function holdMinutesOf(row: ClosedTradeCohortInput): number | null {
  const opened = finiteNumberOrNull(row.openedAtMs);
  const closed = finiteNumberOrNull(row.closedAtMs);
  if (opened === null || closed === null || closed < opened) return null;
  return (closed - opened) / 60_000;
}

function medianHoldMinutesOf(rows: ReadonlyArray<ClosedTradeCohortInput>): number | null {
  const durations: number[] = [];
  for (const row of rows) {
    const minutes = holdMinutesOf(row);
    if (minutes !== null) durations.push(minutes);
  }
  return median(durations);
}

interface BucketRealizedStats {
  readonly pricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly grossProfitUsd: number;
  readonly grossLossUsd: number;
  readonly netRealizedPnlUsd: number;
}

function realizedStatsOf(rows: ReadonlyArray<ClosedTradeCohortInput>): BucketRealizedStats {
  const stats = {
    pricedTrades: 0,
    wins: 0,
    losses: 0,
    neutrals: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
    netRealizedPnlUsd: 0,
  };
  for (const row of rows) {
    const realized = finiteNumberOrNull(row.realizedPnlUsd);
    if (realized === null) continue;
    stats.pricedTrades += 1;
    stats.netRealizedPnlUsd += realized;
    if (realized > 0) {
      stats.wins += 1;
      stats.grossProfitUsd += realized;
    } else if (realized < 0) {
      stats.losses += 1;
      stats.grossLossUsd += Math.abs(realized);
    } else {
      stats.neutrals += 1;
    }
  }
  return stats;
}

function avgEntryOverheadUsdOf(rows: ReadonlyArray<ClosedTradeCohortInput>): number | null {
  let total = 0;
  let measured = 0;
  for (const row of rows) {
    const overhead = row.entryOverheadUsd;
    if (overhead === null || !hasMeasuredEntryOverhead(overhead)) continue;
    total += overhead;
    measured += 1;
  }
  return measured > 0 ? total / measured : null;
}

function summarizeCohortFields(
  rows: ReadonlyArray<ClosedTradeCohortInput>,
): Omit<ClosedTradeCohortStatsFields, "label"> {
  const realized = realizedStatsOf(rows);
  const claimedFeesUsd = sumFinite(rows, (row) => row.cumulativeFeesClaimedUsd);
  const claimedRewardsUsd = sumFinite(rows, (row) => row.cumulativeRewardsClaimedUsd);
  const totalDepositedUsd = sumFinite(rows, (row) => row.depositedUsd, { nonNegative: true });
  const priced = realized.pricedTrades > 0;
  const netRealizedPnlUsd = priced ? realized.netRealizedPnlUsd : null;
  const feeEfficiency = computeFeeEfficiency({
    deployedCapitalUsd: totalDepositedUsd,
    claimedFeesUsd,
    netAfterCostPnlUsd: netRealizedPnlUsd,
  });
  const overhead = summarizeOverheadDecomposition(rows.map((row) => row.overheadDecomposition));
  return {
    closedTrades: rows.length,
    pricedTrades: realized.pricedTrades,
    unpricedTrades: rows.length - realized.pricedTrades,
    wins: realized.wins,
    losses: realized.losses,
    neutrals: realized.neutrals,
    winRatePct: priced ? (realized.wins / realized.pricedTrades) * 100 : null,
    profitFactor:
      realized.grossLossUsd > 0 ? realized.grossProfitUsd / realized.grossLossUsd : null,
    totalDepositedUsd,
    netRealizedPnlUsd,
    claimedFeesUsd,
    claimedRewardsUsd,
    netIlAdjustedPnlUsd: priced
      ? realized.netRealizedPnlUsd - claimedFeesUsd - claimedRewardsUsd
      : null,
    medianHoldMinutes: medianHoldMinutesOf(rows),
    avgEntryOverheadUsd: avgEntryOverheadUsdOf(rows),
    grossFeeYieldOnDeployedPct: feeEfficiency.grossFeeYieldOnDeployedPct,
    netAfterCostPnlUsd: netRealizedPnlUsd,
    netAfterCostPnlPct: feeEfficiency.netAfterCostPnlPct,
    avgRefundableRentUsd: overhead.avgRefundableRentUsd,
    avgSunkEntryCostUsd: overhead.avgSunkCostUsd,
    avgUnallocatedEntryOverheadUsd: overhead.avgUnallocatedOverheadUsd,
    overheadDecompositionCompleteTrades: overhead.completeRows,
  };
}

function summarizeRangeBucket(
  definition: RangeCohortBucketDefinition,
  rows: ReadonlyArray<ClosedTradeCohortInput>,
): RangeCohortStats {
  return {
    ...summarizeCohortFields(rows),
    key: definition.key,
    label: definition.label,
  };
}

function summarizeTicketSizeBucket(
  definition: TicketSizeCohortBucketDefinition,
  rows: ReadonlyArray<ClosedTradeCohortInput>,
): TicketSizeCohortStats {
  return {
    ...summarizeCohortFields(rows),
    key: definition.key,
    label: definition.label,
  };
}

/** Fixed-order range buckets plus explicit unknown-range coverage counts. */
export function summarizeRangeCohorts(
  rows: ReadonlyArray<ClosedTradeCohortInput>,
): ReportRangeCohortsBlock {
  const groups = new Map<RangeCohortKey, ClosedTradeCohortInput[]>(
    RANGE_COHORT_BUCKETS.map((bucket) => [bucket.key, []]),
  );
  let unknownRangeTrades = 0;
  for (const row of rows) {
    const key = rangeCohortKeyForWidth(row.rangeWidthPct);
    if (key === null) {
      unknownRangeTrades += 1;
    } else {
      groups.get(key)!.push(row);
    }
  }
  const buckets = RANGE_COHORT_BUCKETS.map((definition) =>
    summarizeRangeBucket(definition, groups.get(definition.key)!),
  );
  return {
    buckets,
    closedTrades: rows.length,
    coveredTrades: rows.length - unknownRangeTrades,
    unknownRangeTrades,
    note: RANGE_COHORT_NOTE,
  };
}

/** Fixed-order deposit-size buckets plus unknown-deposit coverage counts. */
export function summarizeTicketSizeCohorts(
  rows: ReadonlyArray<ClosedTradeCohortInput>,
): ReportTicketSizeCohortsBlock {
  const groups = new Map<TicketSizeCohortKey, ClosedTradeCohortInput[]>(
    TICKET_SIZE_COHORT_BUCKETS.map((bucket) => [bucket.key, []]),
  );
  let unknownDepositTrades = 0;
  for (const row of rows) {
    const key = ticketSizeCohortKeyForDeposit(row.depositedUsd);
    if (key === null) {
      unknownDepositTrades += 1;
    } else {
      groups.get(key)!.push(row);
    }
  }
  const buckets = TICKET_SIZE_COHORT_BUCKETS.map((definition) =>
    summarizeTicketSizeBucket(definition, groups.get(definition.key)!),
  );
  return {
    buckets,
    closedTrades: rows.length,
    coveredTrades: rows.length - unknownDepositTrades,
    unknownDepositTrades,
    note: TICKET_SIZE_COHORT_NOTE,
  };
}
