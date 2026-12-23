import { Command } from "commander";
import { readFile, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { AdapterService, ConfigService, DbService } from "../engine/services.js";
import { buildReportAnalytics, type ReportAnalytics } from "../engine/report-analytics.js";
import type { LpScoreLeverReport } from "../engine/lp-score-types.js";
import type { ReportLpScoreBlock } from "../engine/lp-score.js";
import {
  attachLpScoreSnapshots,
  formatLpScoreSnapshotComparisons,
  parseFabriqSnapshots,
} from "../engine/lp-score-calibration.js";
import { renderPnlCardSvg, type PnlCardOptions } from "../engine/pnl-card.js";
import * as harnessContracts from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { buildCliPortfolioLayer } from "./runtime-adapter.js";
import { isJsonCliInvocation } from "./runtime.js";

/**
 * `prism report` — read-only profitability analytics.
 *
 * Blocks: markouts (entry/exit cohorts at 15m/1h/4h), capital-time metrics
 * (average deployed, capital-days, return per capital-day), and ASCII charts
 * (daily PnL sparkline/heatmap, per-position `E`/`C` range bars). The optional
 * `--live-history` flag adds the Meteora Data API GROSS LP history, always
 * tagged with its `meteora-datapi-gross` provenance and never merged into net
 * realized PnL.
 *
 * JSON output is stable and additive: existing fields never change meaning.
 */

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : value > 0 ? "+" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

/** SOL amounts are small (a $20 ticket is ~0.15 SOL): 2dp would render 0. */
function formatSol(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : value > 0 ? "+" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function cohortLine(
  label: string,
  horizons: ReportAnalytics["markouts"]["entryCohorts"][number]["horizons"],
): string {
  const parts = horizons.map((horizon) => {
    const stats = horizon.stats;
    if (stats.count === 0) return `${horizon.key} n=0`;
    return (
      `${horizon.key} n=${stats.count} mean ${formatPct(stats.meanPct)}` +
      ` ±${stats.standardErrorPct === null ? "n/a" : stats.standardErrorPct.toFixed(2)}` +
      ` win ${stats.winRatePct === null ? "n/a" : `${stats.winRatePct.toFixed(0)}%`}`
    );
  });
  return `  ${label}: ${parts.join(" · ")}`;
}

/**
 * Coverage line for a pool-capped snapshot read. A truncated cohort must never
 * read as the whole ledger, so the omitted pools/positions are named — and the
 * two omission reasons stay distinct: positions beyond the range-bar RENDER cap
 * only lose a bar (open positions contribute no cohort statistics), while
 * closed positions on unindexed pools are genuinely missing from the cohorts.
 */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatCoverageLine(coverage: ReportAnalytics["markouts"]["coverage"]): string | null {
  if (coverage.complete) return null;
  const reasons: string[] = [];
  if (coverage.omittedPools > 0) {
    const detail: string[] = [];
    if (coverage.omittedClosedPositions > 0) {
      detail.push(plural(coverage.omittedClosedPositions, "closed position"));
    }
    if (coverage.omittedOpenPositions > 0) {
      detail.push(plural(coverage.omittedOpenPositions, "open position"));
    }
    reasons.push(
      `${coverage.omittedPools} omitted by the ${coverage.maxPools}-pool cap` +
        (detail.length > 0 ? ` (${detail.join(", ")})` : ""),
    );
  } else if (coverage.omittedOpenPositions > 0) {
    reasons.push(`${plural(coverage.omittedOpenPositions, "open position")} on unindexed pools`);
  }
  if (coverage.rangeCapOmittedOpenPositions > 0) {
    reasons.push(
      `${plural(coverage.rangeCapOmittedOpenPositions, "open position")} beyond the ` +
        `${coverage.maxOpenPositions}-position range-bar render cap`,
    );
  }
  // The pool cap is the ONLY omission this line can prove: snapshot retention
  // can also drop a close baseline (an omitted exit the cohort silently lacks)
  // without appearing in `omittedClosedPositions`, so the assurance must not
  // claim the closed cohorts are complete.
  const effect =
    coverage.omittedClosedPositions > 0
      ? "cohort summaries understate those trades"
      : "range bars only — no closed positions omitted by the pool cap";
  return (
    `  coverage: ${coverage.indexedPools}/${coverage.indexedPools + coverage.omittedPools} eligible pools indexed — ` +
    `${reasons.join("; ")}; ${effect}`
  );
}

function formatMarkoutSection(markouts: ReportAnalytics["markouts"]): string[] {
  const lines = [`Markouts (priced rows: entry ${markouts.entryRows}, exit ${markouts.exitRows})`];
  const coverage = formatCoverageLine(markouts.coverage);
  if (coverage !== null) lines.push(coverage);
  if (markouts.entryCohorts.length === 0) {
    lines.push("  no entry cohorts with stored snapshot observations");
  }
  for (const cohort of markouts.entryCohorts) {
    lines.push(cohortLine(`entry ${cohort.cohort}`, cohort.horizons));
  }
  for (const cohort of markouts.exitCohorts) {
    lines.push(cohortLine(`exit ${cohort.cohort}`, cohort.horizons));
  }
  return lines;
}

function formatCapitalSection(capital: ReportAnalytics["capitalTime"]): string[] {
  const capitalDays = capital.capitalDays === null ? "n/a" : capital.capitalDays.toFixed(2);
  const timeInMarket =
    capital.timeInMarketPct === null ? "n/a" : `${capital.timeInMarketPct.toFixed(0)}%`;
  const lines = [
    `Capital-time (window ${capital.windowDays.toFixed(1)}d): avg deployed ` +
      `${formatUsd(capital.averageDeployedUsd)} · capital-days ${capitalDays} · ` +
      `return/capital-day ${formatPct(capital.returnOnCapitalDaysPct)} · ` +
      `time-in-market ${timeInMarket}`,
  ];
  if (capital.windowDays > 0) {
    lines.push(
      `  realized PnL in window ${formatUsd(capital.totalPnlUsd)} (${formatSol(capital.totalPnlSol)})`,
    );
  }
  return lines;
}

function formatLpCoverage(result: ReportLpScoreBlock["sol" | "usd"]): string {
  const coverage = result.coverage;
  const dust = coverage.excludedDust > 0 ? `, ${coverage.excludedDust} dust` : "";
  const incomplete =
    coverage.excludedIncomplete > 0 ? `, ${coverage.excludedIncomplete} incomplete` : "";
  const rentUnaccounted =
    coverage.excludedRentUnaccounted > 0
      ? `, ${coverage.excludedRentUnaccounted} rent-unaccounted`
      : "";
  const quarantined =
    coverage.excludedQuarantined > 0 ? `, ${coverage.excludedQuarantined} quarantined` : "";
  const open =
    coverage.includedOpen > 0
      ? `, ${coverage.includedOpen} open included (diagnostic)`
      : coverage.excludedOpen > 0
        ? `, ${coverage.excludedOpen} open excluded`
        : "";
  return `scored ${coverage.scored}/${coverage.closedInPeriod} closed${dust}${incomplete}${rentUnaccounted}${quarantined}${open}`;
}

function formatUsdPlain(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `$${value.toFixed(2)}`;
}

function formatDimension(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function formatLpScoreLine(
  label: string,
  currency: "sol" | "usd",
  result: ReportLpScoreBlock["sol" | "usd"],
): string {
  const coverageText = formatLpCoverage(result);
  if (result.status === "insufficient_data" || result.score === null) {
    return `  ${label}: n/a (${coverageText})`;
  }
  const dimensions = result.dimensions;
  const netPnl =
    currency === "sol" ? formatSol(result.metrics.netPnl) : formatUsd(result.metrics.netPnl);
  return (
    `  ${label}: ${result.score.toFixed(1)}/100 — ` +
    `profit ${formatDimension(dimensions.profitEarned)} · ` +
    `capital ${formatDimension(dimensions.capitalEfficiency)} · ` +
    `fee ${formatDimension(dimensions.feeEfficiency)} · ` +
    `consistency ${formatDimension(dimensions.consistency)} · ` +
    `loss control ${formatDimension(dimensions.lossControl)} ` +
    `(net ${netPnl}, ${coverageText}, ${result.status})`
  );
}

function formatLeverNumber(value: number | null, digits = 2): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

function formatLeverPointsPerUnit(points: number | null, unit: string): string {
  if (points === null) return "n/a";
  const sign = points > 0 ? "+" : "";
  return `${sign}${points.toFixed(2)} pts/${unit}`;
}

function formatLeverSensitivitySection(levers: LpScoreLeverReport, label: string): string[] {
  const lines = [
    `LP score levers (${label}; non-official, read-only — gap vs the external Fabriq snapshot, ` +
      `sensitivity = weighted points per unit of input on Prism's own curve)`,
    `  external basis: ${levers.externalSnapshot.source}`,
  ];
  for (const dimension of levers.dimensions) {
    const gap =
      dimension.weightedGapPoints === null
        ? "gap n/a"
        : `gap ${dimension.weightedGapPoints.toFixed(1)} weighted pts`;
    const fabriq =
      dimension.externalScore === null ? "n/a" : formatLeverNumber(dimension.externalScore, 1);
    const prism = formatLeverNumber(dimension.prismScore, 1);
    lines.push(
      `  ${dimension.label.padEnd(18)} fabriq ${fabriq.padStart(5)} · prism ${prism.padStart(5)} · ` +
        `target ${formatLeverNumber(dimension.benchmarkScore, 1).padStart(5)} (w ${dimension.weight.toFixed(2)}, ${gap}) · ` +
        `${dimension.curve} · ${formatLeverPointsPerUnit(dimension.pointsPerDriverUnit, dimension.driver.unit)} of ${dimension.driver.key}` +
        (dimension.driver.requiredForBenchmark === null
          ? ""
          : ` · target needs ${formatLeverNumber(dimension.driver.requiredForBenchmark, 2)}`),
    );
  }
  const top = levers.backlog.slice(0, 6);
  if (top.length > 0) {
    lines.push(
      "  ranked backlog (real engine knobs; expected points are curve-derived under each assumption):",
    );
    for (const item of top) {
      const points = item.expectedPoints === null ? "n/a" : `+${item.expectedPoints.toFixed(1)}`;
      const tag = item.speculative ? " [SPECULATIVE]" : ` [${item.confidence}]`;
      lines.push(
        `    #${item.rank} ${item.dimension} · ${points} pts${tag} — ${item.action} (${item.engineKnob})`,
      );
    }
  }
  return lines;
}

function formatLpScoreSection(lpScore: ReportLpScoreBlock): string[] {
  const windowLines = (window: ReportLpScoreBlock["windows"]["trailing7d"], label: string) => [
    formatLpScoreLine(`SOL (${label})`, "sol", window.sol),
    formatLpScoreLine(`USD (${label})`, "usd", window.usd),
  ];
  const active = lpScore.activeScope;
  const activeStatus = active.includedInScore
    ? "included in open-inclusive diagnostic"
    : "excluded from closed-only score";
  const lines = [
    `LP score diagnostic (${lpScore.period.label} + trailing 7d/30d, ${lpScore.calibration.profile} heuristic — not an official Fabriq score)`,
    formatLpScoreLine("SOL", "sol", lpScore.sol),
    formatLpScoreLine("USD", "usd", lpScore.usd),
    `  active scope: ${plural(active.positions, "position")} / ${plural(active.pools, "pool")} — ` +
      `deposited ${formatUsdPlain(active.depositedUsd)}, value now ${formatUsdPlain(active.currentValueUsd)}, ` +
      `unrealized ${formatUsd(active.unrealizedPnlUsd)} (${formatSol(active.unrealizedPnlSol)}); ${activeStatus}`,
    `  Fabriq policy coverage — unavailable locally (${lpScore.policyCoverage.rule}); ` +
      `local coverage is ledger-only — import a snapshot with --fabriq-snapshot to compare`,
    ...windowLines(lpScore.windows.trailing7d, "7d"),
    ...windowLines(lpScore.windows.trailing30d, "30d"),
  ];
  lines.push(...formatLeverSensitivitySection(lpScore.levers.usd, "USD"));
  if (lpScore.snapshotComparisons !== undefined && lpScore.snapshotComparisons.length > 0) {
    lines.push(...formatLpScoreSnapshotComparisons(lpScore.snapshotComparisons));
  }
  return lines;
}

interface CohortDisplayBucket {
  readonly label: string;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly winRatePct: number | null;
  readonly profitFactor: number | null;
  readonly netRealizedPnlUsd: number | null;
  readonly claimedFeesUsd: number;
  readonly netIlAdjustedPnlUsd: number | null;
  readonly medianHoldMinutes: number | null;
  readonly avgEntryOverheadUsd: number | null;
}

function formatCohortSection(
  header: string,
  buckets: ReadonlyArray<CohortDisplayBucket>,
  note: string,
): string[] {
  const lines = [header];
  for (const bucket of buckets) {
    if (bucket.closedTrades === 0) {
      lines.push(`  ${bucket.label}: n=0`);
      continue;
    }
    const win = bucket.winRatePct === null ? "n/a" : `${bucket.winRatePct.toFixed(1)}%`;
    const pf = bucket.profitFactor === null ? "n/a" : bucket.profitFactor.toFixed(2);
    const hold =
      bucket.medianHoldMinutes === null ? "n/a" : `${Math.round(bucket.medianHoldMinutes)}m`;
    const overhead =
      bucket.avgEntryOverheadUsd === null ? "n/a" : formatUsd(bucket.avgEntryOverheadUsd);
    lines.push(
      `  ${bucket.label}: n=${bucket.closedTrades} priced=${bucket.pricedTrades} ` +
        `net ${formatUsd(bucket.netRealizedPnlUsd)} fees ${formatUsd(bucket.claimedFeesUsd)} ` +
        `IL-adj ${formatUsd(bucket.netIlAdjustedPnlUsd)} entry overhead ${overhead} ` +
        `win ${win} PF ${pf} median hold ${hold}`,
    );
  }
  lines.push(`  ${note}`);
  return lines;
}

function formatRangeCohortsSection(rangeCohorts: ReportAnalytics["rangeCohorts"]): string[] {
  return formatCohortSection(
    `Range-width cohorts (${rangeCohorts.coveredTrades}/${rangeCohorts.closedTrades} closed trades with known range; ${rangeCohorts.unknownRangeTrades} unknown)`,
    rangeCohorts.buckets,
    rangeCohorts.note,
  );
}

function formatTicketSizeCohortsSection(
  ticketSizeCohorts: ReportAnalytics["ticketSizeCohorts"],
): string[] {
  return formatCohortSection(
    `Ticket-size cohorts (${ticketSizeCohorts.coveredTrades}/${ticketSizeCohorts.closedTrades} closed trades with known deposit; ${ticketSizeCohorts.unknownDepositTrades} unknown)`,
    ticketSizeCohorts.buckets,
    ticketSizeCohorts.note,
  );
}

function formatChartsSection(charts: ReportAnalytics["charts"]): string[] {
  const lines: string[] = [];
  if (charts.pnlSparkline.length > 0) lines.push(`  PnL sparkline: ${charts.pnlSparkline}`);
  if (charts.dailyHeatmap.length > 0) {
    lines.push("  Daily heatmap:");
    for (const row of charts.dailyHeatmap.split("\n")) lines.push(`    ${row}`);
  }
  if (charts.positionRangeBars.length > 0) {
    lines.push("  Position range bars (E=entry, C=current):");
    for (const bar of charts.positionRangeBars) {
      lines.push(`    ${bar.poolName} ${bar.bar}`);
    }
  }
  return lines;
}

function isoTime(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "?";
  return new Date(value).toISOString();
}

function formatHistoryChangeLine(
  change: ReportAnalytics["strategyTimeline"]["events"][number]["changes"][number],
): string {
  if (change.from === null) return `    + ${change.key} = ${change.to ?? ""}`;
  if (change.to === null) return `    - ${change.key} (was ${change.from})`;
  return `    ~ ${change.key}: ${change.from} -> ${change.to}`;
}

function formatTimelineEventLines(
  event: ReportAnalytics["strategyTimeline"]["events"][number],
): string[] {
  const status = event.pending ? "PENDING restart" : `applied ${isoTime(event.appliedAtMs)}`;
  const label = event.label !== null ? ` · ${event.label}` : "";
  const lines = [
    `  ${isoTime(event.atMs)} [${event.source}] prism ${event.prismVersion} · config v${event.configVersion} · ${status}${label}`,
  ];
  const shown = event.changes.slice(0, 10);
  for (const change of shown) lines.push(formatHistoryChangeLine(change));
  if (event.changes.length > shown.length) {
    lines.push(
      `    … ${event.changes.length - shown.length} more change(s); run prism config history`,
    );
  }
  return lines;
}

function formatEpochLine(epoch: ReportAnalytics["strategyTimeline"]["epochs"][number]): string {
  const version = epoch.prismVersion !== null ? `prism ${epoch.prismVersion}` : "prism unknown";
  const cfg = epoch.configVersion !== null ? `config v${epoch.configVersion}` : "config unknown";
  const source = epoch.source ?? "unrecorded";
  const perf = epoch.performance;
  const end = epoch.endedAtMs === null ? "now" : isoTime(epoch.endedAtMs);
  return (
    `    ${isoTime(epoch.startedAtMs)} -> ${end} · ${source} · ${version} · ${cfg}: ` +
    `trades ${perf.closedTrades} (priced ${perf.pricedTrades}) · PnL ${formatUsd(perf.netRealizedPnlUsd)} / ${formatSol(perf.netRealizedPnlSol)} · ` +
    `win ${formatPct(perf.winRatePct)} · fees ${formatUsd(perf.claimedFeesUsd)}`
  );
}

function formatStrategyTimelineSection(timeline: ReportAnalytics["strategyTimeline"]): string[] {
  const lines = ["Strategy timeline (config changes × Prism version × performance)"];
  if (timeline.events.length === 0) {
    lines.push(
      "  no config changes recorded yet — history starts on first engine boot / config change",
    );
    return lines;
  }
  for (const event of timeline.events) lines.push(...formatTimelineEventLines(event));
  if (timeline.epochs.length > 0) {
    lines.push("  Performance by config epoch (closed trades attributed at entry):");
    for (const epoch of timeline.epochs) lines.push(formatEpochLine(epoch));
  }
  return lines;
}

function formatDeployDelta(delta: ReportAnalytics["deployEpochs"]["epochs"][number]["delta"]) {
  if (delta === null) return "";
  return (
    ` · ΔPnL ${formatUsd(delta.netRealizedPnlUsd)}` +
    ` · Δwin ${delta.winRatePp === null ? "n/a" : `${delta.winRatePp >= 0 ? "+" : ""}${delta.winRatePp.toFixed(1)}pp`}` +
    ` · Δ$ ${formatUsd(delta.returnPerCapitalDayUsd)}/cap-day`
  );
}

function formatDeployRegression(
  regression: ReportAnalytics["deployEpochs"]["epochs"][number]["regression"],
): string {
  if (!regression.flagged) return "";
  return `  ⚠ REGRESSION vs previous epoch (${regression.reasons.join(" + ")})`;
}

function releaseLabel(epoch: ReportAnalytics["deployEpochs"]["epochs"][number]): string {
  if (epoch.prismVersion === null) return "before first deploy epoch";
  const commit = epoch.gitSha === null ? "" : ` @${epoch.gitSha.slice(0, 8)}`;
  const bundle = epoch.bundleSha === null ? "" : ` bundle ${epoch.bundleSha.slice(0, 8)}`;
  return `prism ${epoch.prismVersion}${commit}${bundle}`;
}

function formatDeployEpochLine(epoch: ReportAnalytics["deployEpochs"]["epochs"][number]): string {
  const end = epoch.endedAtMs === null ? "now" : isoTime(epoch.endedAtMs);
  const perCapitalDay =
    epoch.returnPerCapitalDayUsd === null ? "n/a" : formatUsd(epoch.returnPerCapitalDayUsd);
  const unpriced = epoch.unpricedTrades === 0 ? "" : `${epoch.unpricedTrades} unpriced, `;
  return (
    `    #${epoch.epochIndex} ${isoTime(epoch.startedAtMs)} -> ${end} · ${releaseLabel(epoch)}: ` +
    `closes ${epoch.closedTrades} (${unpriced}priced ${epoch.pricedTrades}; ` +
    `${epoch.wins}W/${epoch.losses}L/${epoch.neutrals}N) · ` +
    `PnL ${formatUsd(epoch.netRealizedPnlUsd)} · win ${formatPct(epoch.winRatePct)} · ` +
    `fees ${formatUsd(epoch.claimedFeesUsd)} · ${epoch.capitalDays.toFixed(2)} cap-days · ` +
    `${perCapitalDay}/cap-day` +
    formatDeployDelta(epoch.delta) +
    formatDeployRegression(epoch.regression)
  );
}

function formatDeployEpochsSection(deployEpochs: ReportAnalytics["deployEpochs"]): string[] {
  const lines = [
    "Deploy epochs (performance by release; closed trades attributed to the epoch they CLOSED in)",
  ];
  if (deployEpochs.epochs.length === 0) {
    lines.push(`  ${deployEpochs.note}`);
    return lines;
  }
  for (const epoch of deployEpochs.epochs) lines.push(formatDeployEpochLine(epoch));
  const t = deployEpochs.thresholds;
  lines.push(
    `  regression thresholds: ≥${t.minPricedTrades} priced closes in both epochs, win rate down ≥${t.winRateDropPp}pp, ` +
      `or net PnL down ≥${Math.round(t.pnlDropRelative * 100)}% and ≥$${t.pnlDropMinUsd.toFixed(2)}`,
  );
  return lines;
}

function formatEconomicAccountingSection(
  accounting: ReportAnalytics["economicAccounting"],
): string[] {
  const synthetic = accounting.syntheticSettlements;
  return [
    "Economic accounting (closed trades + synthetic settlement spread; separate from Fabriq/LP-score cohorts)",
    `  closed-trade net realized: ${formatUsd(accounting.closedTradeNetRealizedUsd)}`,
    `  unbooked synthetic settlement spread: ${formatUsd(-accounting.unbookedSyntheticSettlementSpreadUsd)} ` +
      `(${synthetic.confirmedJobs}/${synthetic.totalJobs} confirmed rollback/orphan jobs; ` +
      `recovered proceeds ${formatUsd(synthetic.recoveredProceedsUsd)})`,
    `  economic net incl. settlement spread: ${formatUsd(accounting.economicNetIncludingSettlementSpreadUsd)}`,
    `  note: ${accounting.note}`,
  ];
}

function formatMeteoraHistorySection(history: ReportAnalytics["meteoraHistory"]): string[] {
  if (!history.available) {
    // `fetched:false` = the opt-in never ran; `fetched:true` = attempted and
    // the Data API returned nothing. Either way the figures are GROSS.
    return [`Meteora history: ${history.note} Provenance: ${history.provenance}.`];
  }
  return [
    `Meteora history (${history.provenance} — gross LP PnL, NOT net realized):`,
    `  portfolio total: gross USD ${formatUsd(history.portfolioTotal?.grossLpPnlUsd ?? null)} · gross SOL ${history.portfolioTotal?.grossLpPnlSol ?? "n/a"}`,
  ];
}

/** Human-readable report body (exported for CLI tests). */
export function formatReportText(
  report: ReportAnalytics,
  options: { readonly charts?: boolean } = {},
): string {
  const lines: string[] = [];
  const generatedAt =
    Number.isFinite(report.generatedAtMs) && Math.abs(report.generatedAtMs) <= 8.64e15
      ? new Date(report.generatedAtMs).toISOString()
      : "unknown";
  lines.push(`Profitability report — ${generatedAt}`);
  lines.push("");
  lines.push(...formatMarkoutSection(report.markouts));
  lines.push("");
  lines.push(...formatCapitalSection(report.capitalTime));
  lines.push("");
  lines.push(...formatLpScoreSection(report.lpScore));
  lines.push("");
  lines.push(...formatRangeCohortsSection(report.rangeCohorts));
  lines.push("");
  lines.push(...formatTicketSizeCohortsSection(report.ticketSizeCohorts));
  lines.push("");
  lines.push(...formatEconomicAccountingSection(report.economicAccounting));
  if (report.performance.quarantinedTrades > 0) {
    lines.push(
      `Quarantined non-economic closes excluded from performance/LP cohorts: ${report.performance.quarantinedTrades} (by reason ${JSON.stringify(report.performance.quarantinedByReason)}; ledger history kept, repair with prism ledger-repair).`,
    );
  }
  lines.push("");
  lines.push("");
  lines.push(...formatDeployEpochsSection(report.deployEpochs));
  lines.push(...formatStrategyTimelineSection(report.strategyTimeline));
  if (options.charts === true) lines.push(...formatChartsSection(report.charts));
  lines.push("");
  lines.push(...formatMeteoraHistorySection(report.meteoraHistory));
  return lines.join("\n");
}

interface ReportCommandOptions {
  readonly json?: boolean;
  readonly charts?: boolean;
  readonly liveHistory?: boolean;
  readonly card?: boolean | string;
  readonly fabriqSnapshot?: string;
  readonly lpIncludeOpen?: boolean;
}

const DEFAULT_PNL_CARD_PATH = "prism-pnl-card.svg";

function isStringOption(value: boolean | string): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function resolveCardOutputPath(cardOption: boolean | string): string {
  if (!isStringOption(cardOption)) return DEFAULT_PNL_CARD_PATH;
  const trimmed = cardOption.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_PNL_CARD_PATH;
}

async function emitPnlCard(report: ReportAnalytics, cardOption: boolean | string): Promise<void> {
  const outputPath = resolveCardOutputPath(cardOption);
  const cardOptions: PnlCardOptions = {};
  const svg = renderPnlCardSvg(report, cardOptions);
  if (outputPath === "-") {
    console.log(svg);
    return;
  }
  await writeFile(outputPath, svg, "utf8");
  console.error(`PnL card written to ${outputPath}`);
}

async function maybeEmitPnlCard(
  report: ReportAnalytics,
  opts: ReportCommandOptions,
): Promise<boolean> {
  if (opts.card === undefined || opts.card === false) return false;
  await emitPnlCard(report, opts.card);
  return isStringOption(opts.card) && resolveCardOutputPath(opts.card) === "-";
}

function printJsonReport(report: ReportAnalytics): void {
  // SAFETY: JSON round-trip yields the exact JSON graph the CLI prints; ReportAnalytics is plain serializable data.
  const reportJson = JSON.parse(JSON.stringify(report)) as JsonValue;
  const validation = harnessContracts.validateCliEnvelope("report", reportJson);
  if (!validation.ok) {
    throw new Error(`report envelope contract violation: ${validation.issues.join("; ")}`);
  }
  console.log(JSON.stringify(report, null, 2));
}

function printHumanReport(report: ReportAnalytics, charts: boolean): void {
  console.log(formatReportText(report, { charts }));
  if (!charts) {
    console.log("\n(Tip: pass --charts for the full ASCII chart section.)");
  }
}

async function loadReport(opts: ReportCommandOptions): Promise<ReportAnalytics> {
  const program = buildCliPortfolioLayer();
  const report = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const config = yield* ConfigService;
      const adapter = yield* AdapterService;
      const wallet = adapter.hasWallet() ? adapter.getWalletAddress() : null;
      return yield* buildReportAnalytics({
        db,
        walletAddress: wallet,
        agentInstanceId: config.agentInstanceId,
        includeMeteoraHistory: opts.liveHistory === true,
        lpScoreOptions: { includeOpenPositions: opts.lpIncludeOpen === true },
      });
    }).pipe(Effect.provide(program)),
  );
  if (opts.fabriqSnapshot === undefined) return report;
  const snapshotText = await readFile(opts.fabriqSnapshot, "utf8");
  const snapshots = parseFabriqSnapshots(snapshotText);
  return { ...report, lpScore: attachLpScoreSnapshots(report.lpScore, snapshots) };
}

export const reportCommand = new Command("report")
  .description(
    "Profitability analytics: markouts, capital-time, strategy timeline, and ASCII charts",
  )
  .option("-j, --json", "Output as JSON")
  .option("--charts", "Include ASCII charts in human output")
  .option(
    "--live-history",
    "Include Meteora Data API gross LP history (network; gross provenance, never net PnL)",
  )
  .option(
    "--card [outputPath]",
    "Write a privacy-safe shareable PnL card SVG (default prism-pnl-card.svg; use '-' for stdout)",
  )
  .option(
    "--fabriq-snapshot <path>",
    "Compare lpScore against a local manual Fabriq snapshot fixture (JSON or CSV; no network)",
  )
  .option(
    "--lp-include-open",
    "Diagnostic only: include active positions in lpScore (default closed-only Fabriq scope)",
  )
  .addHelpText(
    "after",
    `\nExamples:
  $ prism report                 # Markouts + capital-time + charts
  $ prism report --json          # Stable JSON for scripts and harnesses
  $ prism report --live-history  # Add the Data API GROSS history block
  $ prism report --fabriq-snapshot snapshot.json  # Calibration comparison
  $ prism report --lp-include-open                # Open-inclusive diagnostic
  $ prism report --card card.svg # Shareable privacy-safe PnL card SVG
  $ prism report --card -        # PnL card SVG on stdout

The report reads only the local SQLite ledger (plus the optional keyless
Data API history fetch and a local manual snapshot fixture). Gross history is
tagged "meteora-datapi-gross" and is never merged into realized PnL. The --card
SVG contains no wallet addresses, pubkeys, RPC URLs, API keys, hostnames, or
local paths.\n`,
  )
  .action(async function (this: Command, opts: ReportCommandOptions) {
    const allOpts = this.optsWithGlobals();
    const isJson = opts.json === true || allOpts.json === true || isJsonCliInvocation();
    try {
      const report = await loadReport(opts);
      if (await maybeEmitPnlCard(report, opts)) return;
      if (isJson) {
        printJsonReport(report);
        return;
      }
      printHumanReport(report, opts.charts === true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`✗ Failed to build report: ${message}`);
      process.exit(1);
    }
  });
