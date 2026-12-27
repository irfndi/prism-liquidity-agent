/** Portfolio human-readable renderer: builds the Blood document and renders it. */
import type { PositionRecord } from "../../engine/db-service.js";
import { computePositionAnalytics, type PositionCloseCostInput } from "../../engine/pnl.js";
import { dailyRealizedPnl } from "../../engine/explorer-service.js";
import { renderDailyCalendarHeatmap, renderPnlSparkline } from "../../engine/ascii-charts.js";
import { requireBloodFrame } from "../../engine/blood-binary.js";
import { dailyClosesOf, formatAge, sanitizeSymbol } from "./portfolio-common.js";
import type { PortfolioSummary } from "./portfolio-state.js";
import {
  computeClosedTradeStats,
  computePoolReconciliation,
  groupClosedTradeUnits,
  realizedPnlFor,
  type ClosedTradeStats,
  type ClosedTradeUnit,
  type EnterEvidence,
  type HistoryEvidenceContext,
  type PoolReconciliation,
} from "./portfolio-evidence.js";

interface PortfolioPositionView {
  readonly poolName: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly poolAddress: string;
  readonly positionId: string;
  readonly closePending: boolean;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly netIfClosedPnlUsd: number;
  readonly estimatedCloseCostUsd: number;
  readonly feesClaimedUsd: number;
  readonly rewardsClaimedUsd: number;
  readonly ilVsHodlUsd: number | null;
  readonly timeInRangePct: number | null;
  readonly activeBinId: number;
  readonly age: string;
  readonly outOfRangeAge: string | null;
}

interface PortfolioSummaryView {
  readonly totalDepositedUsd: number;
  readonly totalCurrentValueUsd: number;
  readonly totalUnrealizedPnlUsd: number;
  readonly totalUnrealizedPnlPct: number;
  readonly totalFeesClaimedUsd: number;
  readonly totalRewardsClaimedUsd: number;
  readonly positionCount: number;
  readonly walletBalanceUsd: number | null;
  readonly totalEquityUsd: number;
  readonly walletKnown: boolean;
  readonly totalRealizedPnlSol: number | null;
  readonly solPriceUsd: number | null;
  readonly totalEquitySol: number | null;
}

interface PortfolioHistoryPositionView {
  readonly poolName: string;
  readonly poolAddress: string;
  readonly positionId: string;
  readonly cohort: string | null;
  readonly pairId: string | null;
  readonly exitReason: string | null;
  readonly depositedUsd: number;
  readonly exitValueUsd: number;
  readonly feesClaimedUsd: number;
  readonly rewardsClaimedUsd: number;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlPct: number | null;
  readonly realizedPnlSol: number | null;
  readonly exitedAtMs: number | null;
  readonly reapedZero: boolean;
}

interface PortfolioStatsView {
  readonly count: number;
  readonly totalRows: number;
  readonly missingOutcomes: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly netPnlSol: number | null;
  readonly expectancyUsd: number | null;
  readonly profitFactor: number | null;
  readonly maxDrawdownUsd: number | null;
}

interface PortfolioUnitView {
  readonly kind: string;
  readonly complete: boolean;
  readonly legs: number;
  readonly deployedUsd: number;
  readonly netPnlUsd: number | null;
  readonly expectancyPct: number | null;
  readonly exposureTimeDays: number | null;
  readonly missingOutcomes: number;
}

interface PortfolioExitReasonView {
  readonly reason: string;
  readonly count: number;
  readonly totalRows: number;
  readonly missingOutcomes: number;
  readonly netPnlUsd: number | null;
}

interface PortfolioPoolView {
  readonly poolName: string;
  readonly trades: number;
  readonly pricedCount: number;
  readonly unpricedCount: number;
  readonly reapedZeroCount: number;
  readonly depositsUsd: number;
  readonly feesClaimedUsd: number;
  readonly engineRealizedUsd: number | null;
  readonly engineRealizedOnPrincipalRowsUsd: number | null;
  readonly principalExcludedPriced: number;
  readonly principalOnlyPnlUsd: number | null;
  readonly overheadPlusModeledUsd: number | null;
}

interface PortfolioDailyDayView {
  readonly date: string;
  readonly pnlUsd: number | null;
  readonly pricedCloses: number;
  readonly unknownCloses: number;
  readonly closes: number;
  readonly complete: boolean;
}

interface PortfolioDailyView {
  readonly days: number;
  readonly totalPnlUsd: number | null;
  readonly greenDays: number;
  readonly redDays: number;
  readonly flatDays: number;
  readonly pricedCloses: number;
  readonly unknownCloses: number;
  readonly series: ReadonlyArray<PortfolioDailyDayView>;
}

interface PortfolioChartsView {
  readonly pnlSparkline: string;
  readonly dailyHeatmap: string;
}

interface PortfolioHistoryView {
  readonly positions: ReadonlyArray<PortfolioHistoryPositionView>;
  readonly stats: PortfolioStatsView;
  readonly units: ReadonlyArray<PortfolioUnitView> | null;
  readonly exitReasons: ReadonlyArray<PortfolioExitReasonView> | null;
  readonly pools: ReadonlyArray<PortfolioPoolView>;
  readonly daily: PortfolioDailyView;
  readonly charts: PortfolioChartsView | null;
}

export interface PortfolioDocument {
  readonly kind: "positions" | "summary" | "history";
  readonly active: ReadonlyArray<PortfolioPositionView>;
  readonly pending: ReadonlyArray<PortfolioPositionView>;
  readonly summary: PortfolioSummaryView | null;
  readonly history: PortfolioHistoryView | null;
}

function summaryView(summary: PortfolioSummary): PortfolioSummaryView {
  return {
    totalDepositedUsd: summary.totalDepositedUsd,
    totalCurrentValueUsd: summary.totalCurrentValueUsd,
    totalUnrealizedPnlUsd: summary.totalUnrealizedPnlUsd,
    totalUnrealizedPnlPct: summary.totalUnrealizedPnlPct,
    totalFeesClaimedUsd: summary.totalFeesClaimedUsd,
    totalRewardsClaimedUsd: summary.totalRewardsClaimedUsd,
    positionCount: summary.positionCount,
    walletBalanceUsd: summary.walletBalanceUsd,
    totalEquityUsd: summary.totalEquityUsd,
    walletKnown: summary.walletKnown,
    totalRealizedPnlSol: summary.totalRealizedPnlSol ?? null,
    solPriceUsd: summary.solPriceUsd ?? null,
    totalEquitySol: summary.totalEquitySol ?? null,
  };
}

function positionView(
  pos: PositionRecord,
  currentPriceUsd: number | null,
  closeCosts: PositionCloseCostInput | undefined,
  nowMs: number,
): PortfolioPositionView {
  const analytics = computePositionAnalytics(
    {
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      entryPriceUsd: pos.entryPriceUsd,
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
      openedAtMs: pos.timestamp,
      outOfRangeSinceMs: pos.outOfRangeSince,
      inRangeMs: pos.inRangeMs,
      trackedRangeMs: pos.trackedRangeMs,
      ...(closeCosts !== undefined ? { closeCosts } : undefined),
    },
    currentPriceUsd,
    nowMs,
  );
  return {
    poolName: `${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`,
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    poolAddress: pos.poolAddress,
    positionId: pos.positionId,
    closePending: pos.closePendingVerificationAt != null,
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    unrealizedPnlUsd: analytics.unrealizedPnlUsd,
    unrealizedPnlPct: analytics.unrealizedPnlPct,
    netIfClosedPnlUsd: analytics.netIfClosedPnlUsd,
    estimatedCloseCostUsd: analytics.estimatedCloseCostUsd,
    feesClaimedUsd: analytics.feesClaimedUsd,
    rewardsClaimedUsd: analytics.rewardsClaimedUsd,
    ilVsHodlUsd: analytics.ilVsHodlUsd,
    timeInRangePct: analytics.timeInRangePct,
    activeBinId: pos.activeBinId,
    age: formatAge(pos.timestamp, nowMs),
    outOfRangeAge: pos.outOfRangeSince != null ? formatAge(pos.outOfRangeSince, nowMs) : null,
  };
}

export function buildPositionsDocument(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number>,
  summary: PortfolioSummary,
  closeCosts?: PositionCloseCostInput,
  nowMs: number = Date.now(),
): PortfolioDocument {
  const views = positions.map((pos) =>
    positionView(pos, prices.get(pos.poolAddress) ?? null, closeCosts, nowMs),
  );
  return {
    kind: "positions",
    active: views.filter((position) => !position.closePending),
    pending: views.filter((position) => position.closePending),
    summary: summaryView(summary),
    history: null,
  };
}

export function buildSummaryDocument(summary: PortfolioSummary): PortfolioDocument {
  return {
    kind: "summary",
    active: [],
    pending: [],
    summary: summaryView(summary),
    history: null,
  };
}

function statsView(stats: ClosedTradeStats): PortfolioStatsView {
  return {
    count: stats.count,
    totalRows: stats.totalRows,
    missingOutcomes: stats.missingOutcomes,
    wins: stats.wins,
    losses: stats.losses,
    winRatePct: stats.winRatePct,
    netPnlUsd: stats.netPnlUsd,
    netPnlSol: stats.netPnlSol,
    expectancyUsd: stats.expectancyUsd,
    profitFactor: stats.profitFactor,
    maxDrawdownUsd: stats.maxDrawdownUsd,
  };
}

function unitViews(units: ReadonlyArray<ClosedTradeUnit>): PortfolioUnitView[] {
  return units.map((unit) => ({
    kind: unit.kind,
    complete: unit.complete,
    legs: unit.legs,
    deployedUsd: unit.deployedUsd,
    netPnlUsd: unit.netPnlUsd,
    expectancyPct: unit.expectancyPct,
    exposureTimeDays: unit.exposureTimeDays,
    missingOutcomes: unit.missingOutcomes,
  }));
}

function exitReasonViews(
  positions: ReadonlyArray<PositionRecord>,
  exitReasonByPositionId: ReadonlyMap<string, string>,
): PortfolioExitReasonView[] {
  const byReason = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const reason = exitReasonByPositionId.get(pos.positionId) ?? "unknown";
    const group = byReason.get(reason) ?? [];
    group.push(pos);
    byReason.set(reason, group);
  }
  const sorted = [...byReason.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return sorted.map(([reason, group]) => {
    const stats = computeClosedTradeStats(group);
    return {
      reason,
      count: stats.count,
      totalRows: stats.totalRows,
      missingOutcomes: stats.missingOutcomes,
      netPnlUsd: stats.netPnlUsd,
    };
  });
}

function poolViews(pools: ReadonlyArray<PoolReconciliation>): PortfolioPoolView[] {
  return pools.map((pool) => ({
    poolName: sanitizeSymbol(pool.poolName),
    trades: pool.trades,
    pricedCount: pool.pricedCount,
    unpricedCount: pool.unpricedCount,
    reapedZeroCount: pool.reapedZeroCount,
    depositsUsd: pool.depositsUsd,
    feesClaimedUsd: pool.feesClaimedUsd,
    engineRealizedUsd: pool.engineRealizedUsd,
    engineRealizedOnPrincipalRowsUsd: pool.engineRealizedOnPrincipalRowsUsd,
    principalExcludedPriced: pool.principalExcludedPriced,
    principalOnlyPnlUsd: pool.principalOnlyPnlUsd,
    overheadPlusModeledUsd: pool.overheadPlusModeledUsd,
  }));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function pairIdOf(enter: EnterEvidence | undefined, positionId: string): string | null {
  if (enter === undefined || enter.pairId === null || enter.pairId === positionId) return null;
  return enter.pairId;
}

function historyPositionView(
  pos: PositionRecord,
  evidence: HistoryEvidenceContext,
): PortfolioHistoryPositionView {
  const { pnlUsd, pnlPct } = realizedPnlFor(pos);
  const enter = evidence.enterByPositionId?.get(pos.positionId);
  return {
    poolName: `${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`,
    poolAddress: pos.poolAddress,
    positionId: pos.positionId,
    cohort: enter?.cohort ?? null,
    pairId: pairIdOf(enter, pos.positionId),
    exitReason: evidence.exitReasonByPositionId?.get(pos.positionId) ?? null,
    depositedUsd: pos.depositedUsd,
    exitValueUsd: pos.currentValueUsd,
    feesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    rewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
    realizedPnlUsd: pnlUsd,
    realizedPnlPct: pnlPct,
    realizedPnlSol: finiteOrNull(pos.realizedPnlSol),
    exitedAtMs: pos.closedAt ?? pos.paperExitedAt ?? null,
    reapedZero: pos.depositedUsd === 0 && pnlUsd === null,
  };
}

export function buildHistoryDocument(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
  days = 90,
  charts = false,
  nowMs: number = Date.now(),
): PortfolioDocument {
  const daily = dailyRealizedPnl(dailyClosesOf(positions), days, nowMs);
  const chartRows = daily.series
    .filter((day) => day.pnlUsd !== null)
    .map((day) => ({ date: day.date, pnlUsd: day.pnlUsd ?? 0 }));
  return {
    kind: "history",
    active: [],
    pending: [],
    summary: null,
    history: {
      positions: positions.map((pos) => historyPositionView(pos, evidence)),
      stats: statsView(computeClosedTradeStats(positions)),
      units:
        evidence.enterByPositionId !== undefined
          ? unitViews(groupClosedTradeUnits(positions, evidence.enterByPositionId))
          : null,
      exitReasons:
        evidence.exitReasonByPositionId !== undefined
          ? exitReasonViews(positions, evidence.exitReasonByPositionId)
          : null,
      pools: poolViews(computePoolReconciliation(positions, evidence)),
      daily: {
        days: daily.days,
        totalPnlUsd: daily.totalPnlUsd,
        greenDays: daily.greenDays,
        redDays: daily.redDays,
        flatDays: daily.flatDays,
        pricedCloses: daily.pricedCloses,
        unknownCloses: daily.unknownCloses,
        series: daily.series.map((day) => ({
          date: day.date,
          pnlUsd: day.pnlUsd,
          pricedCloses: day.pricedCloses,
          unknownCloses: day.unknownCloses,
          closes: day.closes,
          complete: day.complete,
        })),
      },
      charts: charts
        ? {
            pnlSparkline: renderPnlSparkline(chartRows.map((row) => row.pnlUsd)),
            dailyHeatmap: renderDailyCalendarHeatmap(chartRows),
          }
        : null,
    },
  };
}

/**
 * Render the portfolio text view in Blood (`native/blood/portfolio_frame.blood`). Missing or
 * failing Blood binaries fail with an actionable message pointing at `--json`.
 */
export function renderPortfolioReport(
  command: string,
  document: PortfolioDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    command,
    "portfolio",
    JSON.stringify(document),
    `Run \`${command} --json\` to emit the JSON document without the renderer.`,
    env,
  );
}
