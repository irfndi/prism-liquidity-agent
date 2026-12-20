/** Portfolio human-readable formatting: positions, summary, history, charts. */
import type { PositionRecord } from "../../engine/db-service.js";
import { computePositionAnalytics, type PositionCloseCostInput } from "../../engine/pnl.js";
import { dailyRealizedPnl } from "../../engine/explorer-service.js";
import { renderDailyCalendarHeatmap, renderPnlSparkline } from "../../engine/ascii-charts.js";
import { sanitizeSymbol } from "./portfolio-common.js";
import type { PortfolioSummary } from "./portfolio-state.js";
import {
  computeClosedTradeStats,
  computePoolReconciliation,
  groupClosedTradeUnits,
  realizedPnlFor,
  type ClosedTradeStats,
  type ClosedTradeUnit,
  type HistoryEvidenceContext,
  type PoolReconciliation,
} from "./portfolio-evidence.js";

function formatCurrency(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatPct(value: number): string {
  const sign = value >= 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function colorize(text: string, colorCode: string): string {
  if (process.env.NO_COLOR || !process.stdout.isTTY) return text;
  return `${colorCode}${text}\x1b[0m`;
}

export function formatPosition(
  pos: PositionRecord,
  currentPriceUsd: number | null,
  closeCosts?: PositionCloseCostInput,
): string {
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
    Date.now(),
  );
  const pnlText = `${formatCurrency(analytics.unrealizedPnlUsd)} (${formatPct(analytics.unrealizedPnlPct)})`;
  const coloredPnl = colorize(pnlText, analytics.unrealizedPnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m");

  const poolName = `${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`;
  const range = `[${pos.lowerBinId}–${pos.upperBinId}]`;
  const age = formatAge(pos.timestamp);
  const ilText =
    analytics.ilVsHodlUsd != null
      ? colorize(
          `${analytics.ilVsHodlUsd >= 0 ? "+" : ""}${formatCurrency(analytics.ilVsHodlUsd)}`,
          analytics.ilVsHodlUsd >= 0 ? "\x1b[32m" : "\x1b[31m",
        )
      : "n/a";
  const inRangeText =
    analytics.timeInRangePct != null ? `${analytics.timeInRangePct.toFixed(1)}%` : "n/a";

  return [
    `  ${poolName} ${range}`,
    `    Pool:       ${pos.poolAddress}`,
    `    Position:   ${pos.positionId}`,
    pos.closePendingVerificationAt != null
      ? "    Status:     EXIT PENDING chain verification (still counted as exposure)"
      : "",
    `    Deposited:  ${formatCurrency(pos.depositedUsd)}`,
    `    Current:    ${formatCurrency(pos.currentValueUsd)}`,
    `    P&L:        ${coloredPnl}`,
    `    Net if closed: ${formatCurrency(analytics.netIfClosedPnlUsd)} (est. close cost ${formatCurrency(analytics.estimatedCloseCostUsd)})`,
    `    Fees:       ${formatCurrency(analytics.feesClaimedUsd)}`,
    analytics.rewardsClaimedUsd > 0
      ? `    Rewards:    ${formatCurrency(analytics.rewardsClaimedUsd)}`
      : "",
    `    IL vs HODL: ${ilText}`,
    `    In range:   ${inRangeText}`,
    `    Active bin: ${pos.activeBinId}`,
    `    Age:        ${age}`,
    pos.outOfRangeSince != null ? `    ⚠ Out of range since ${formatAge(pos.outOfRangeSince)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function formatAge(timestampMs: number): string {
  const diffMs = Date.now() - timestampMs;
  if (diffMs < 0) return "just now";

  const totalMinutes = Math.floor(diffMs / (60 * 1000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const remainingMinutesAfterDays = totalMinutes % (24 * 60);
  const hours = Math.floor(remainingMinutesAfterDays / 60);
  const minutes = remainingMinutesAfterDays % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function formatSummary(summary: PortfolioSummary): string {
  const pnlText = `${formatCurrency(summary.totalUnrealizedPnlUsd)} (${formatPct(summary.totalUnrealizedPnlPct)})`;
  const coloredPnl = colorize(
    pnlText,
    summary.totalUnrealizedPnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m",
  );

  return [
    "Portfolio Summary",
    "=================",
    `  Positions:        ${summary.positionCount}`,
    `  Total Deposited:  ${formatCurrency(summary.totalDepositedUsd)}`,
    ...(summary.walletKnown
      ? [`  Wallet Balance:  ${formatCurrency(summary.walletBalanceUsd ?? 0)}`]
      : []),
    `  Total Current:    ${formatCurrency(summary.totalCurrentValueUsd)}`,
    `  Total Equity:     ${formatCurrency(summary.totalEquityUsd)}`,
    ...(summary.totalEquitySol != null
      ? [
          `  Total Equity (SOL): ${formatSol(summary.totalEquitySol)} @ $${(summary.solPriceUsd ?? 0).toFixed(2)}/SOL`,
        ]
      : []),
    `  Fees Claimed:     ${formatCurrency(summary.totalFeesClaimedUsd)}`,
    ...(summary.totalRewardsClaimedUsd > 0
      ? [`  Rewards Claimed:  ${formatCurrency(summary.totalRewardsClaimedUsd)}`]
      : []),
    `  Unrealized P&L:   ${coloredPnl}`,
    ...(summary.totalRealizedPnlSol != null
      ? [`  Realized (SOL):   ${formatSol(summary.totalRealizedPnlSol)}`]
      : []),
  ].join("\n");
}

/** SOL amount with sign and 4dp (SOL PnL is small-denomination). */
function formatSol(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(4)} SOL`;
}

export function formatPositionsList(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number>,
  closeCosts?: PositionCloseCostInput,
): string {
  if (positions.length === 0) {
    return "No active positions.\n";
  }

  const active = positions.filter((position) => position.closePendingVerificationAt == null);
  const pending = positions.filter((position) => position.closePendingVerificationAt != null);
  const lines: string[] = [];
  if (active.length > 0) {
    lines.push(`Active Positions (${active.length})`, "=".repeat(40));
    for (const pos of active) {
      lines.push(formatPosition(pos, prices.get(pos.poolAddress) ?? null, closeCosts), "");
    }
  }
  if (pending.length > 0) {
    lines.push(`Pending Close Verification (${pending.length})`, "=".repeat(40));
    for (const pos of pending) {
      lines.push(formatPosition(pos, prices.get(pos.poolAddress) ?? null, closeCosts), "");
    }
  }

  return lines.join("\n");
}

function formatStatsLine(stats: ClosedTradeStats): string {
  const winRate = stats.winRatePct != null ? `${stats.winRatePct.toFixed(1)}%` : "n/a";
  const expectancy = stats.expectancyUsd != null ? formatCurrency(stats.expectancyUsd) : "n/a";
  const profitFactor = stats.profitFactor != null ? stats.profitFactor.toFixed(3) : "n/a";
  const net = stats.netPnlUsd != null ? formatCurrency(stats.netPnlUsd) : "n/a";
  const maxDrawdown = stats.maxDrawdownUsd != null ? formatCurrency(stats.maxDrawdownUsd) : "n/a";
  const netSol = stats.netPnlSol != null ? formatSol(stats.netPnlSol) : "n/a";
  return [
    `Closed: ${stats.count}/${stats.totalRows} priced (unknown ${stats.missingOutcomes}; W ${stats.wins} / L ${stats.losses}, win rate ${winRate})`,
    `Net: ${net} (SOL: ${netSol}), expectancy/trade: ${expectancy}`,
    `Profit factor: ${profitFactor}, max drawdown: ${maxDrawdown}`,
  ].join("\n  ");
}
/** Daily realized-PnL closes view: one entry per exited position (UTC close day). */
export function dailyClosesOf(positions: ReadonlyArray<PositionRecord>) {
  return positions.map((pos) => ({
    closedAtMs: pos.closedAt ?? pos.paperExitedAt,
    realizedPnlUsd: pos.realizedPnlUsd,
    realizedPnlSol: pos.realizedPnlSol ?? null,
  }));
}

/**
 * Daily green/red calendar for the trailing window (UTC). Days with only
 * unpriced closes render as unknown — never as flat/$0 days.
 */
export function formatDailyCalendar(
  positions: ReadonlyArray<PositionRecord>,
  days = 90,
  nowMs: number = Date.now(),
): string {
  const daily = dailyRealizedPnl(dailyClosesOf(positions), days, nowMs);
  const lines = [
    `Daily realized PnL (last ${daily.days}d, UTC): net ${daily.totalPnlUsd !== null ? formatCurrency(daily.totalPnlUsd) : "n/a"} · green ${daily.greenDays} / red ${daily.redDays} / flat ${daily.flatDays} days · ${daily.pricedCloses} priced closes, ${daily.unknownCloses} unpriced`,
  ];
  const active = daily.series
    .filter((d) => d.closes > 0)
    .reverse()
    .slice(0, 14);
  for (const day of active) {
    const amount =
      day.pnlUsd !== null
        ? `${formatCurrency(day.pnlUsd)} (${day.pricedCloses} priced close${day.pricedCloses === 1 ? "" : "s"})`
        : `unknown (${day.unknownCloses} unpriced close${day.unknownCloses === 1 ? "" : "s"})`;
    const partial = day.pnlUsd !== null && !day.complete ? ` +${day.unknownCloses} unpriced` : "";
    lines.push(`  ${day.date}  ${amount}${partial}`);
  }
  return lines.join("\n");
}

/**
 * Optional ASCII chart tail for `portfolio history --charts`: a PnL sparkline
 * and a Monday-first daily heatmap over the same priced-close series the
 * calendar uses (unpriced days are omitted, never rendered as $0).
 */
export function formatHistoryCharts(
  positions: ReadonlyArray<PositionRecord>,
  days = 90,
  nowMs: number = Date.now(),
): string {
  const daily = dailyRealizedPnl(dailyClosesOf(positions), days, nowMs);
  const rows = daily.series
    .filter((day) => day.pnlUsd !== null)
    .map((day) => ({ date: day.date, pnlUsd: day.pnlUsd ?? 0 }));
  const lines = ["Charts"];
  lines.push("-".repeat(40));
  const sparkline = renderPnlSparkline(rows.map((row) => row.pnlUsd));
  lines.push(`  PnL sparkline: ${sparkline.length > 0 ? sparkline : "n/a"}`);
  const heatmap = renderDailyCalendarHeatmap(rows);
  if (heatmap.length > 0) {
    lines.push("  Daily heatmap:");
    for (const row of heatmap.split("\n")) lines.push(`    ${row}`);
  } else {
    lines.push("  Daily heatmap: n/a");
  }
  return lines.join("\n");
}

export function formatHistoryList(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
  days = 90,
  charts = false,
): string {
  if (positions.length === 0) {
    return "No exited positions.\n";
  }

  const lines: string[] = [];
  lines.push(`Exited Positions (${positions.length})`);
  lines.push("=".repeat(40));

  for (const pos of positions) {
    lines.push(...formatClosedPosition(pos, evidence));
  }

  lines.push("Closed-trade evidence");
  lines.push("-".repeat(40));
  lines.push(...formatEvidenceTail(positions, evidence));
  lines.push(formatDailyCalendar(positions, days));
  if (charts) lines.push(formatHistoryCharts(positions, days));
  lines.push("");

  return lines.join("\n");
}

/** Colored USD realized text for one closed row ("n/a" when unpriced). */
function closedPnlText(pos: PositionRecord): string {
  const { pnlUsd, pnlPct } = realizedPnlFor(pos);
  const pnlText =
    pnlUsd != null && pnlPct != null ? `${formatCurrency(pnlUsd)} (${formatPct(pnlPct)})` : "n/a";
  return pnlUsd != null ? colorize(pnlText, pnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m") : pnlText;
}

/** Realized-PnL lines for one closed row (USD + SOL + exit stamp + reaped note). */
function formatClosedPnlLines(pos: PositionRecord): string[] {
  const { pnlUsd } = realizedPnlFor(pos);
  const exitedAt = pos.closedAt ?? pos.paperExitedAt;
  const solText =
    pos.realizedPnlSol != null && Number.isFinite(pos.realizedPnlSol)
      ? formatSol(pos.realizedPnlSol)
      : "n/a";
  const lines = [
    `    Realized P&L: ${closedPnlText(pos)}`,
    `    Realized (SOL): ${solText}`,
    `    Exited:     ${exitedAt != null ? new Date(exitedAt).toISOString() : "N/A"}`,
  ];
  if (pos.depositedUsd === 0 && pnlUsd === null) {
    lines.push(`    Note:       reaped $0-basis row (adopted/dust; no PnL booked)`);
  }
  return lines;
}

/** One closed position block (identity, cohort, exit reason, realized PnL). */
function formatClosedPosition(pos: PositionRecord, evidence: HistoryEvidenceContext): string[] {
  const lines = [
    `  ${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`,
    `    Pool:       ${pos.poolAddress}`,
    `    Position:   ${pos.positionId}`,
  ];
  lines.push(...formatClosedPositionEvidence(pos, evidence));
  lines.push(
    `    Deposited:  ${formatCurrency(pos.depositedUsd)}`,
    `    Exit Value: ${formatCurrency(pos.currentValueUsd)}`,
    `    Fees:       ${formatCurrency(pos.cumulativeFeesClaimedUsd)}`,
  );
  if (pos.cumulativeRewardsClaimedUsd > 0) {
    lines.push(`    Rewards:    ${formatCurrency(pos.cumulativeRewardsClaimedUsd)}`);
  }
  lines.push(...formatClosedPnlLines(pos));
  lines.push("");
  return lines;
}

/** Evidence tail: overall stats plus unit and exit-reason breakdowns. */
function formatEvidenceTail(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): string[] {
  const lines = [
    `  ${formatStatsLine(computeClosedTradeStats(positions)).replaceAll("\n", "\n  ")}`,
  ];

  if (evidence.enterByPositionId !== undefined) {
    lines.push("  By unit (split-vs-single at equal capital: compare expectancy %)");
    for (const unit of groupClosedTradeUnits(positions, evidence.enterByPositionId)) {
      lines.push(`    ${formatUnitLine(unit)}`);
    }
  }
  if (evidence.exitReasonByPositionId !== undefined) {
    lines.push(...formatExitReasonLines(positions, evidence.exitReasonByPositionId));
  }
  lines.push(...formatPoolReconciliationLines(positions, evidence));
  return lines;
}

/**
 * Per-pool reconciliation lines: engine realized vs principal-only
 * (external-aggregator style, exit-time spot gross), with the exact drag
 * (entry overhead + modeled/actualized close costs) between them.
 */
function formatPoolReconciliationLines(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): string[] {
  const pools = computePoolReconciliation(positions, evidence);
  if (pools.length === 0) return [];
  const lines = ["  By pool (engine realized = principal-only − overhead − modeled costs)"];
  for (const pool of pools) lines.push(`    ${formatPoolReconciliationLine(pool)}`);
  return lines;
}

function formatPoolReconciliationLine(pool: PoolReconciliation): string {
  const engine = pool.engineRealizedUsd != null ? formatCurrency(pool.engineRealizedUsd) : "n/a";
  const principal =
    pool.principalOnlyPnlUsd != null ? formatCurrency(pool.principalOnlyPnlUsd) : "n/a";
  const drag =
    pool.overheadPlusModeledUsd != null ? formatCurrency(pool.overheadPlusModeledUsd) : "n/a";
  const reaped = pool.reapedZeroCount > 0 ? `, reaped $0 ×${pool.reapedZeroCount}` : "";
  const excluded =
    pool.principalExcludedPriced > 0
      ? `, principal excludes ${pool.principalExcludedPriced} legacy priced (engine on principal rows ${pool.engineRealizedOnPrincipalRowsUsd != null ? formatCurrency(pool.engineRealizedOnPrincipalRowsUsd) : "n/a"})`
      : "";
  return `${sanitizeSymbol(pool.poolName)}: trades ${pool.trades} (priced ${pool.pricedCount}, unpriced ${pool.unpricedCount}${reaped}), deposits ${formatCurrency(pool.depositsUsd)}, engine ${engine}, principal-only ${principal}, overhead+costs ${drag}, fees ${formatCurrency(pool.feesClaimedUsd)}${excluded}`;
}
/** Cohort/pair/exit-reason evidence lines for one closed position. */
function formatClosedPositionEvidence(
  pos: PositionRecord,
  evidence: HistoryEvidenceContext,
): string[] {
  const lines: string[] = [];
  const enter = evidence.enterByPositionId?.get(pos.positionId);
  if (enter !== undefined) {
    lines.push(`    Cohort:     ${enter.cohort}`);
    if (enter.pairId !== null && enter.pairId !== pos.positionId) {
      lines.push(`    Pair:       ${enter.pairId}`);
    }
  }
  const exitReason = evidence.exitReasonByPositionId?.get(pos.positionId);
  if (exitReason !== undefined) lines.push(`    Exit:       ${exitReason}`);
  return lines;
}

/** One unit summary line (legs, deployed, net, capital-normalized expectancy). */
function formatUnitLine(unit: ClosedTradeUnit): string {
  const net = unit.netPnlUsd != null ? formatCurrency(unit.netPnlUsd) : "n/a";
  const expectancy = unit.expectancyPct != null ? `${unit.expectancyPct.toFixed(2)}%` : "n/a";
  const exposure = unit.exposureTimeDays != null ? `${unit.exposureTimeDays.toFixed(2)}d` : "n/a";
  const status = unit.complete ? "complete" : `incomplete (missing ${unit.missingOutcomes})`;
  return `${unit.kind}: ${status}, legs=${unit.legs}, deployed ${formatCurrency(unit.deployedUsd)}, net ${net}, expectancy ${expectancy}, exposure ${exposure}`;
}

/** Exit-reason breakdown lines (net per reason tag, alphabetical). */
function formatExitReasonLines(
  positions: ReadonlyArray<PositionRecord>,
  exitReasonByPositionId: ReadonlyMap<string, string>,
): string[] {
  const byReason = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const reason = exitReasonByPositionId.get(pos.positionId) ?? "unknown";
    const group = byReason.get(reason) ?? [];
    group.push(pos);
    byReason.set(reason, group);
  }
  const lines = ["  By exit reason"];
  const sorted = [...byReason.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [reason, group] of sorted) {
    const stats = computeClosedTradeStats(group);
    const net = stats.netPnlUsd != null ? formatCurrency(stats.netPnlUsd) : "n/a";
    lines.push(
      `    ${reason}: n=${stats.count}/${stats.totalRows} priced (unknown ${stats.missingOutcomes}), net ${net}`,
    );
  }
  return lines;
}
