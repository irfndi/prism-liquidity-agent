/** Portfolio JSON projections for the active and history views. */
import type { PositionRecord } from "../../engine/db-service.js";
import { computePositionAnalytics, type PositionCloseCostInput } from "../../engine/pnl.js";
import { dailyRealizedPnl, type DailyPnlSummary } from "../../engine/explorer-service.js";
import { usdToSol } from "../../engine/sol-equity.js";
import { dailyClosesOf, formatAge } from "./portfolio-format.js";
import {
  computeSummary,
  computeSummaryWithEquity,
  type PortfolioSummary,
  type ShadowHedgePositionSummary,
} from "./portfolio-state.js";
import {
  computeClosedTradeStats,
  computePoolReconciliation,
  groupClosedTradeUnits,
  realizedPnlFor,
  type ClosedTradeStats,
  type ClosedTradeUnit,
  type HistoryEvidenceContext,
  type PoolReconciliation,
  type ShadowHedgeExitSummary,
} from "./portfolio-evidence.js";

export interface HistoryJsonOutput {
  positions: Array<{
    poolAddress: string;
    poolName: string;
    positionId: string;
    depositedUsd: number;
    exitValueUsd: number;
    feesClaimedUsd: number;
    rewardsClaimedUsd: number;
    realizedPnlUsd: number | null;
    realizedPnlPct: number | null;
    realizedPnlSol: number | null;
    closedAt: number | null;
    paperExitedAt: number | null;
    cohort?: string;
    exitReason?: string;
    /** Paper-only shadow hedge attribution when present on the EXIT event. */
    shadowHedge?: ShadowHedgeExitSummary | undefined;
    /** $0-basis unpriced row (adopted/dust empty reap; no PnL booked). */
    reapedZero?: boolean;
  }>;
  summary: PortfolioSummary;
  stats: ClosedTradeStats;
  daily: DailyPnlSummary;
  units?: ReadonlyArray<ClosedTradeUnit>;
  /** Per-pool engine-vs-principal-only reconciliation (see PoolReconciliation). */
  pools?: ReadonlyArray<PoolReconciliation>;
}

export function toHistoryJsonOutput(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
  days = 90,
  nowMs: number = Date.now(),
): HistoryJsonOutput {
  const output: HistoryJsonOutput = {
    positions: positions.map((pos) => historyPositionRow(pos, evidence)),
    summary: computeSummary(positions),
    stats: computeClosedTradeStats(positions),
    daily: dailyRealizedPnl(dailyClosesOf(positions), days, nowMs),
    pools: computePoolReconciliation(positions, evidence),
  };
  if (evidence.enterByPositionId !== undefined) {
    output.units = groupClosedTradeUnits(positions, evidence.enterByPositionId);
  }
  return output;
}

function attachHistoryEvidence(
  row: HistoryJsonOutput["positions"][number],
  positionId: string,
  evidence: HistoryEvidenceContext,
): void {
  const enter = evidence.enterByPositionId?.get(positionId);
  if (enter !== undefined) row.cohort = enter.cohort;
  const exitReason = evidence.exitReasonByPositionId?.get(positionId);
  if (exitReason !== undefined) row.exitReason = exitReason;
  const shadowHedge = evidence.shadowHedgeByPositionId?.get(positionId);
  if (shadowHedge !== undefined) row.shadowHedge = shadowHedge;
}

/** One history row, with cohort/exit-reason evidence attached when known. */
function historyPositionRow(
  pos: PositionRecord,
  evidence: HistoryEvidenceContext,
): HistoryJsonOutput["positions"][number] {
  const { pnlUsd, pnlPct } = realizedPnlFor(pos);
  const row: HistoryJsonOutput["positions"][number] = {
    poolAddress: pos.poolAddress,
    poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
    positionId: pos.positionId,
    depositedUsd: pos.depositedUsd,
    exitValueUsd: pos.currentValueUsd,
    feesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    rewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
    realizedPnlUsd: pnlUsd,
    realizedPnlPct: pnlPct,
    realizedPnlSol:
      pos.realizedPnlSol != null && Number.isFinite(pos.realizedPnlSol) ? pos.realizedPnlSol : null,
    closedAt: pos.closedAt,
    paperExitedAt: pos.paperExitedAt,
  };
  if (pos.depositedUsd === 0 && pnlUsd === null) row.reapedZero = true;
  attachHistoryEvidence(row, pos.positionId, evidence);
  return row;
}

export interface PortfolioJsonOutput {
  positions: Array<{
    poolAddress: string;
    poolName: string;
    positionId: string;
    positionPubKey: string | null;
    closePendingVerificationAt: number | null;
    depositedUsd: number;
    currentValueUsd: number;
    unrealizedPnlUsd: number;
    unrealizedPnlPct: number;
    estimatedCloseCostUsd: number;
    netIfClosedPnlUsd: number;
    entryPriceUsd: number | null;
    feesClaimedUsd: number;
    rewardsClaimedUsd: number;
    hodlValueUsd: number | null;
    ilVsHodlUsd: number | null;
    timeInRangePct: number | null;
    feeAprPct: number | null;
    activeBinId: number;
    lowerBinId: number;
    upperBinId: number;
    timestamp: number;
    outOfRangeSince: number | null;
    age: string;
    /** Paper-only shadow hedge state when persisted for this position. */
    shadowHedge?: ShadowHedgePositionSummary | undefined;
  }>;
  /** Wallet liquid balance read (null when unreadable). Issue #149. */
  wallet: { balanceUsd: number | null; balanceSol: number | null; known: boolean };
  /** True equity summary = positions + wallet. Issue #149. */
  equity: PortfolioSummary;
}

export function toJsonOutput(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number> = new Map(),
  walletBalanceUsd: number | null = null,
  solPriceUsd: number | null = null,
  shadowHedgeByPositionId?: ReadonlyMap<string, ShadowHedgePositionSummary>,
  closeCosts?: PositionCloseCostInput,
): PortfolioJsonOutput {
  return {
    wallet: {
      balanceUsd: walletBalanceUsd,
      balanceSol:
        walletBalanceUsd !== null && Number.isFinite(walletBalanceUsd)
          ? usdToSol(walletBalanceUsd, solPriceUsd)
          : null,
      known: walletBalanceUsd !== null && Number.isFinite(walletBalanceUsd),
    },
    equity: computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd),
    positions: positions.map((pos) => {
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
        prices.get(pos.poolAddress) ?? null,
        Date.now(),
      );
      const shadowHedge = shadowHedgeByPositionId?.get(pos.positionId);
      return {
        poolAddress: pos.poolAddress,
        poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
        positionId: pos.positionId,
        positionPubKey: pos.positionPubKey,
        closePendingVerificationAt: pos.closePendingVerificationAt ?? null,
        depositedUsd: pos.depositedUsd,
        currentValueUsd: pos.currentValueUsd,
        unrealizedPnlUsd: analytics.unrealizedPnlUsd,
        unrealizedPnlPct: analytics.unrealizedPnlPct,
        estimatedCloseCostUsd: analytics.estimatedCloseCostUsd,
        netIfClosedPnlUsd: analytics.netIfClosedPnlUsd,
        entryPriceUsd: pos.entryPriceUsd,
        feesClaimedUsd: analytics.feesClaimedUsd,
        rewardsClaimedUsd: analytics.rewardsClaimedUsd,
        hodlValueUsd: analytics.hodlValueUsd,
        ilVsHodlUsd: analytics.ilVsHodlUsd,
        timeInRangePct: analytics.timeInRangePct,
        feeAprPct: analytics.feeAprPct,
        activeBinId: pos.activeBinId,
        lowerBinId: pos.lowerBinId,
        upperBinId: pos.upperBinId,
        timestamp: pos.timestamp,
        outOfRangeSince: pos.outOfRangeSince,
        age: formatAge(pos.timestamp),
        ...(shadowHedge !== undefined ? { shadowHedge } : undefined),
      };
    }),
  };
}
