/**
 * Revert-style range-width cohort diagnostic for closed trades.
 *
 * Buckets closed positions by the geometric total width of their ENTRY range
 * (`(1 + binStep/10_000)^bins - 1`) so gross-fee / net-realized performance
 * can be compared across micro, narrow, wide, and ultra-wide ranges. Mirrors
 * the cohort framing used by Revert Finance's public LP studies while keeping
 * Prism's own ledger semantics: PnL is net realized USD (fees, divergence/IL,
 * and costs already booked), never gross APR, and unknown range metadata is
 * counted separately rather than fabricated into a bucket.
 */

export type RangeCohortKey = "micro" | "narrow" | "wide" | "ultra-wide";

export interface RangeCohortBucketDefinition {
  readonly key: RangeCohortKey;
  readonly label: string;
}

export const RANGE_COHORT_BUCKETS: ReadonlyArray<RangeCohortBucketDefinition> = [
  { key: "micro", label: "<5%" },
  { key: "narrow", label: "5-20%" },
  { key: "wide", label: "20-50%" },
  { key: "ultra-wide", label: "50%+" },
];

export const RANGE_COHORT_NOTE =
  "diagnostic only: geometric total range width from ENTRY bins and pool binStep; net realized PnL includes fees, divergence/IL, and costs (not gross APR)";

export interface RangeCohortTradeInput {
  readonly rangeWidthPct: number | null;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  readonly cumulativeRewardsClaimedUsd: number | null;
  readonly openedAtMs: number | null;
  readonly closedAtMs: number | null;
}

export interface RangeCohortStats {
  readonly key: RangeCohortKey;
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
}

export interface ReportRangeCohortsBlock {
  readonly buckets: ReadonlyArray<RangeCohortStats>;
  readonly closedTrades: number;
  readonly coveredTrades: number;
  readonly unknownRangeTrades: number;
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

export function rangeCohortKeyForWidth(widthPct: number | null | undefined): RangeCohortKey | null {
  const width = finiteNumberOrNull(widthPct);
  if (width === null || width < 0) return null;
  if (width < 5) return "micro";
  if (width < 20) return "narrow";
  if (width < 50) return "wide";
  return "ultra-wide";
}

function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function sumFinite(
  rows: ReadonlyArray<RangeCohortTradeInput>,
  pick: (row: RangeCohortTradeInput) => number | null,
  options: { readonly nonNegative?: boolean } = {},
): number {
  let total = 0;
  for (const row of rows) {
    const value = finiteNumberOrNull(pick(row));
    if (value !== null && (options.nonNegative !== true || value >= 0)) total += value;
  }
  return total;
}

function holdMinutesOf(row: RangeCohortTradeInput): number | null {
  const opened = finiteNumberOrNull(row.openedAtMs);
  const closed = finiteNumberOrNull(row.closedAtMs);
  if (opened === null || closed === null || closed < opened) return null;
  return (closed - opened) / 60_000;
}

function medianHoldMinutesOf(rows: ReadonlyArray<RangeCohortTradeInput>): number | null {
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

function realizedStatsOf(rows: ReadonlyArray<RangeCohortTradeInput>): BucketRealizedStats {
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

function summarizeBucket(
  definition: RangeCohortBucketDefinition,
  rows: ReadonlyArray<RangeCohortTradeInput>,
): RangeCohortStats {
  const realized = realizedStatsOf(rows);
  const claimedFeesUsd = sumFinite(rows, (row) => row.cumulativeFeesClaimedUsd);
  const claimedRewardsUsd = sumFinite(rows, (row) => row.cumulativeRewardsClaimedUsd);
  const priced = realized.pricedTrades > 0;
  return {
    key: definition.key,
    label: definition.label,
    closedTrades: rows.length,
    pricedTrades: realized.pricedTrades,
    unpricedTrades: rows.length - realized.pricedTrades,
    wins: realized.wins,
    losses: realized.losses,
    neutrals: realized.neutrals,
    winRatePct: priced ? (realized.wins / realized.pricedTrades) * 100 : null,
    profitFactor:
      realized.grossLossUsd > 0 ? realized.grossProfitUsd / realized.grossLossUsd : null,
    totalDepositedUsd: sumFinite(rows, (row) => row.depositedUsd, { nonNegative: true }),
    netRealizedPnlUsd: priced ? realized.netRealizedPnlUsd : null,
    claimedFeesUsd,
    claimedRewardsUsd,
    netIlAdjustedPnlUsd: priced
      ? realized.netRealizedPnlUsd - claimedFeesUsd - claimedRewardsUsd
      : null,
    medianHoldMinutes: medianHoldMinutesOf(rows),
  };
}

/** Fixed-order range buckets plus explicit unknown-range coverage counts. */
export function summarizeRangeCohorts(
  rows: ReadonlyArray<RangeCohortTradeInput>,
): ReportRangeCohortsBlock {
  const groups = new Map<RangeCohortKey, RangeCohortTradeInput[]>(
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
    summarizeBucket(definition, groups.get(definition.key)!),
  );
  return {
    buckets,
    closedTrades: rows.length,
    coveredTrades: rows.length - unknownRangeTrades,
    unknownRangeTrades,
    note: RANGE_COHORT_NOTE,
  };
}
