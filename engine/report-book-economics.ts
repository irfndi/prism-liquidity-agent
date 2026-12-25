/**
 * Additive fee-efficiency report block (issue #590): capital deployed %,
 * gross fee yield on deployed capital, and net-after-cost PnL overall and per
 * lane / ticket-size bucket. Pure over closed-trade aggregates; existing
 * report fields and parsers stay unchanged.
 */

import { computeFeeEfficiency } from "./book-economics.js";

interface FeeEfficiencyLaneInput {
  readonly lane: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly netRealizedPnlUsd: number | null;
}

interface FeeEfficiencyBucketInput {
  readonly key: string;
  readonly label: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly netRealizedPnlUsd: number | null;
}

interface ReportFeeEfficiencyRow {
  readonly key: string;
  readonly label: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  /** Closed-trade deposits deployed in this cohort. */
  readonly deployedCapitalUsd: number;
  readonly claimedFeesUsd: number;
  readonly grossFeeYieldOnDeployedPct: number | null;
  readonly netAfterCostPnlUsd: number | null;
  readonly netAfterCostPnlPct: number | null;
}

export interface ReportFeeEfficiencyBlock {
  /** Average deployed capital / stored book equity × 100; null when unknown. */
  readonly capitalDeployedPct: number | null;
  readonly equityUsd: number | null;
  readonly averageDeployedUsd: number | null;
  readonly grossFeeYieldOnDeployedPct: number | null;
  readonly netAfterCostPnlUsd: number | null;
  readonly netAfterCostPnlPct: number | null;
  readonly byLane: ReadonlyArray<ReportFeeEfficiencyRow>;
  readonly byTicketBucket: ReadonlyArray<ReportFeeEfficiencyRow>;
  readonly note: string;
}

const FEE_EFFICIENCY_NOTE =
  "diagnostic only: gross fee yield = claimed fees / deployed capital; net-after-cost PnL is realized net of booked costs; capital deployed % = average deployed capital / stored book equity (null when equity is unknown)";

function feeEfficiencyRow(input: {
  readonly key: string;
  readonly label: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly netRealizedPnlUsd: number | null;
}): ReportFeeEfficiencyRow {
  const metrics = computeFeeEfficiency({
    deployedCapitalUsd: input.totalDepositedUsd,
    claimedFeesUsd: input.claimedFeesUsd,
    netAfterCostPnlUsd: input.netRealizedPnlUsd,
  });
  return {
    key: input.key,
    label: input.label,
    closedTrades: input.closedTrades,
    pricedTrades: input.pricedTrades,
    deployedCapitalUsd: input.totalDepositedUsd,
    claimedFeesUsd: input.claimedFeesUsd,
    grossFeeYieldOnDeployedPct: metrics.grossFeeYieldOnDeployedPct,
    netAfterCostPnlUsd: metrics.netAfterCostPnlUsd,
    netAfterCostPnlPct: metrics.netAfterCostPnlPct,
  };
}

export function buildReportFeeEfficiency(input: {
  readonly equityUsd: number | null;
  readonly averageDeployedUsd: number | null;
  readonly performance: {
    readonly totalDepositedUsd: number;
    readonly claimedFeesUsd: number;
    readonly netRealizedPnlUsd: number | null;
    readonly byLane: ReadonlyArray<FeeEfficiencyLaneInput>;
  };
  readonly ticketSizeCohorts: {
    readonly buckets: ReadonlyArray<FeeEfficiencyBucketInput>;
  };
}): ReportFeeEfficiencyBlock {
  const equityUsd =
    input.equityUsd != null && Number.isFinite(input.equityUsd) && input.equityUsd > 0
      ? input.equityUsd
      : null;
  const averageDeployedUsd =
    input.averageDeployedUsd != null &&
    Number.isFinite(input.averageDeployedUsd) &&
    input.averageDeployedUsd >= 0
      ? input.averageDeployedUsd
      : null;
  const overall = computeFeeEfficiency({
    deployedCapitalUsd: input.performance.totalDepositedUsd,
    claimedFeesUsd: input.performance.claimedFeesUsd,
    netAfterCostPnlUsd: input.performance.netRealizedPnlUsd,
  });
  return {
    capitalDeployedPct:
      equityUsd !== null && averageDeployedUsd !== null
        ? (averageDeployedUsd / equityUsd) * 100
        : null,
    equityUsd,
    averageDeployedUsd,
    grossFeeYieldOnDeployedPct: overall.grossFeeYieldOnDeployedPct,
    netAfterCostPnlUsd: overall.netAfterCostPnlUsd,
    netAfterCostPnlPct: overall.netAfterCostPnlPct,
    byLane: input.performance.byLane.map((lane) =>
      feeEfficiencyRow({
        key: lane.lane,
        label: lane.lane,
        closedTrades: lane.closedTrades,
        pricedTrades: lane.pricedTrades,
        totalDepositedUsd: lane.totalDepositedUsd,
        claimedFeesUsd: lane.claimedFeesUsd,
        netRealizedPnlUsd: lane.netRealizedPnlUsd,
      }),
    ),
    byTicketBucket: input.ticketSizeCohorts.buckets.map((bucket) =>
      feeEfficiencyRow({
        key: bucket.key,
        label: bucket.label,
        closedTrades: bucket.closedTrades,
        pricedTrades: bucket.pricedTrades,
        totalDepositedUsd: bucket.totalDepositedUsd,
        claimedFeesUsd: bucket.claimedFeesUsd,
        netRealizedPnlUsd: bucket.netRealizedPnlUsd,
      }),
    ),
    note: FEE_EFFICIENCY_NOTE,
  };
}

function formatPct(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(1)}%`;
}

function formatUsd(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(2)}`;
}

function formatRow(row: ReportFeeEfficiencyRow): string {
  return `${row.label}: fee yield ${formatPct(row.grossFeeYieldOnDeployedPct)}, net ${formatUsd(row.netAfterCostPnlUsd)} (${formatPct(row.netAfterCostPnlPct)})`;
}

/** Concise human lines appended after the Blood report frame. */
export function formatReportFeeEfficiencyLines(block: ReportFeeEfficiencyBlock): string[] {
  const lines = [
    `Fee efficiency: capital deployed ${formatPct(block.capitalDeployedPct)} · ` +
      `gross fee yield ${formatPct(block.grossFeeYieldOnDeployedPct)} · ` +
      `net after cost ${formatUsd(block.netAfterCostPnlUsd)} (${formatPct(block.netAfterCostPnlPct)})`,
  ];
  if (block.byLane.length > 0) {
    lines.push(`  Lanes: ${block.byLane.map(formatRow).join(" | ")}`);
  }
  const populatedBuckets = block.byTicketBucket.filter((bucket) => bucket.closedTrades > 0);
  if (populatedBuckets.length > 0) {
    lines.push(`  Tickets: ${populatedBuckets.map(formatRow).join(" | ")}`);
  }
  return lines;
}
