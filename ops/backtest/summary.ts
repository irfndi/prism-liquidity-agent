/**
 * The backtest summary: one plain report object per pool, and the text rendering of it.
 *
 * The compute path (`processBacktestPool`) builds a summary and logs it; nothing else reads
 * the intermediate state. That makes the summary the seam a second renderer can be diffed
 * against (the Blood leg in `native/blood/backtest_summary_frame.blood` formats the same
 * document — docs/blood-migration.md, "Stage 4").
 *
 * Every number here is printed with `fixed` (half-up over the decimal text) or as a plain
 * integer, so the output is a function of the payload and not of the machine's locale.
 */
import { renderBloodOrFallback } from "../../cli/blood-binary.js";
import { fixed } from "../../cli/fixed.js";
import type { BacktestConfigReport, BacktestPoolReport, WalkForwardBacktest } from "./types.js";

interface BacktestSummaryCi {
  readonly point: number | null;
  readonly low: number | null;
  readonly high: number | null;
}

interface BacktestSummaryRow {
  readonly config: string;
  readonly netPnlUsd: number;
  readonly feesUsd: number;
  readonly ilUsd: number;
  readonly rebalances: number;
  readonly winRatePct: number;
  readonly sharpe: number;
  readonly admits: number;
  readonly enterAttempts: number;
  readonly rejects: string;
  readonly exitWinRates: string;
  readonly avgHoldHours: string;
  readonly netPnlCi: BacktestSummaryCi;
  readonly profitFactorCi: BacktestSummaryCi;
}

interface BacktestSummaryStressRow {
  readonly scenario: string;
  readonly netPnlUsd: number;
  readonly feesUsd: number;
  readonly profitFactor: number | null;
}

interface BacktestSummaryWalkForward {
  readonly selectedConfig: string;
  readonly splitIndex: number;
  readonly trainTicks: number;
  readonly testTicks: number;
  readonly trainNetPnlUsd: number | null;
  readonly testNetPnlUsd: number | null;
  readonly testWinRatePct: number | null;
  readonly testSharpe: number | null;
}

/** The summary document: what the text report is rendered from. */
export interface BacktestSummary {
  readonly pool: string;
  readonly source: string;
  readonly days: number;
  readonly tickCount: number;
  readonly bestConfig: string;
  readonly rows: ReadonlyArray<BacktestSummaryRow>;
  readonly walkForward: BacktestSummaryWalkForward | null;
  readonly stressGrid: ReadonlyArray<BacktestSummaryStressRow>;
}

function ci(point: number | null, low: number | null, high: number | null): BacktestSummaryCi {
  return { point, low, high };
}

function joinCounts(
  record: Readonly<Record<string, number>> | undefined,
  scale: (value: number) => string = (value) => `${value}`,
): string {
  if (record === undefined || Object.keys(record).length === 0) return "-";
  return Object.entries(record)
    .map(([key, value]) => `${key}:${scale(value)}`)
    .join(" ");
}

function summarizeConfig(configReport: BacktestConfigReport): BacktestSummaryRow {
  const r = configReport.result;
  return {
    config: configReport.name,
    netPnlUsd: r.netPnlUsd,
    feesUsd: r.totalFeesUsd,
    ilUsd: r.totalIlUsd,
    rebalances: r.totalRebalances,
    winRatePct: r.winRate * 100,
    sharpe: r.sharpeRatio,
    admits: r.admitted ?? 0,
    enterAttempts: r.enterAttempts ?? 0,
    rejects: joinCounts(r.rejectionsByReason),
    exitWinRates: joinCounts(r.winrateByExitReason, (value) => `${fixed(value * 100, 0)}%`),
    avgHoldHours: joinCounts(r.avgHoldHoursByExitReason, (value) => fixed(value, 1)),
    netPnlCi: ci(
      configReport.netPnlCi.point,
      configReport.netPnlCi.low,
      configReport.netPnlCi.high,
    ),
    profitFactorCi: ci(
      configReport.profitFactorCi.point,
      configReport.profitFactorCi.low,
      configReport.profitFactorCi.high,
    ),
  };
}

function summarizeWalkForward(
  walkForward: WalkForwardBacktest | null,
): BacktestSummaryWalkForward | null {
  if (walkForward === null) return null;
  return {
    selectedConfig: walkForward.selectedConfig,
    splitIndex: walkForward.splitIndex,
    trainTicks: walkForward.trainTicks,
    testTicks: walkForward.testTicks,
    trainNetPnlUsd: walkForward.trainResult?.netPnlUsd ?? null,
    testNetPnlUsd: walkForward.testResult?.netPnlUsd ?? null,
    testWinRatePct: walkForward.testResult === null ? null : walkForward.testResult.winRate * 100,
    testSharpe: walkForward.testResult?.sharpeRatio ?? null,
  };
}

/** Project a finished pool report onto the summary (the numbers the table prints). */
export function buildBacktestSummary(report: BacktestPoolReport): BacktestSummary {
  const best = report.configs.find((configReport) => configReport.name === report.bestConfig);
  return {
    pool: report.poolAddress,
    source: report.source,
    days: report.days,
    tickCount: report.tickCount,
    bestConfig: report.bestConfig,
    rows: report.configs.map(summarizeConfig),
    walkForward: summarizeWalkForward(report.walkForward),
    stressGrid: (best?.stressGrid ?? []).map((row) => ({
      scenario: row.scenario.name,
      netPnlUsd: row.netPnlUsd,
      feesUsd: row.totalFeesUsd,
      profitFactor: row.profitFactor,
    })),
  };
}

function padStart(text: string, width: number): string {
  return text.length >= width ? text : `${" ".repeat(width - text.length)}${text}`;
}

function padEnd(text: string, width: number): string {
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${fixed(Math.abs(value), 2)}`;
}

function metric(value: number | null, scale: (v: number) => string): string {
  return value === null ? "n/a" : scale(value);
}

/** The human summary: a pure function of the summary document. */
export function formatBacktestSummary(summary: BacktestSummary): string {
  const lines: string[] = [];
  lines.push(`pool     ${summary.pool}`);
  lines.push(`source   ${summary.source}`);
  lines.push(`days     ${summary.days}  ticks ${summary.tickCount}`);
  lines.push(`best     ${summary.bestConfig}`);
  lines.push("");
  lines.push(
    `  ${padEnd("config", 18)}${padStart("net pnl", 11)}${padStart("fees", 11)}${padStart("il", 11)}${padStart("rebal", 7)}${padStart("win %", 7)}${padStart("sharpe", 8)}${padStart("admits", 9)}  rejects`,
  );
  for (const row of summary.rows) {
    lines.push(
      `  ${padEnd(row.config, 18)}${padStart(signedUsd(row.netPnlUsd), 11)}${padStart(signedUsd(row.feesUsd), 11)}${padStart(signedUsd(row.ilUsd), 11)}${padStart(String(row.rebalances), 7)}${padStart(`${fixed(row.winRatePct, 1)}%`, 7)}${padStart(fixed(row.sharpe, 2), 8)}${padStart(`${row.admits}/${row.enterAttempts}`, 9)}  ${row.rejects}`,
    );
  }
  lines.push("");
  for (const row of summary.rows) {
    lines.push(
      `  ci ${padEnd(row.config, 18)} net ${metric(row.netPnlCi.point, signedUsd)} [${metric(row.netPnlCi.low, signedUsd)}, ${metric(row.netPnlCi.high, signedUsd)}]  pf ${metric(row.profitFactorCi.point, (v) => fixed(v, 2))} [${metric(row.profitFactorCi.low, (v) => fixed(v, 2))}, ${metric(row.profitFactorCi.high, (v) => fixed(v, 2))}]`,
    );
  }
  const walkForward = summary.walkForward;
  lines.push("");
  if (walkForward === null) {
    lines.push("  walk-forward none");
  } else {
    lines.push(
      `  walk-forward selected=${walkForward.selectedConfig} split=${walkForward.splitIndex} train=${walkForward.trainTicks} test=${walkForward.testTicks}`,
    );
    lines.push(
      `    train ${metric(walkForward.trainNetPnlUsd, signedUsd)}  oos ${metric(walkForward.testNetPnlUsd, signedUsd)}  oos win ${metric(walkForward.testWinRatePct, (v) => `${fixed(v, 1)}%`)}  oos sharpe ${metric(walkForward.testSharpe, (v) => fixed(v, 2))}`,
    );
  }
  lines.push("");
  lines.push(`  stress grid (${summary.stressGrid.length})`);
  for (const row of summary.stressGrid) {
    lines.push(
      `    ${padEnd(row.scenario, 22)} net ${signedUsd(row.netPnlUsd)}  pf ${metric(row.profitFactor, (v) => fixed(v, 2))}`,
    );
  }
  return lines.join("\n");
}

/**
 * The human summary: rendered in Blood (`native/blood/backtest_summary_frame.blood`)
 * when its binary resolves, else the TypeScript formatter with one line on stderr.
 */
export function renderBacktestSummary(
  summary: BacktestSummary,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return renderBloodOrFallback(
    "backtest-summary",
    JSON.stringify(summary),
    () => formatBacktestSummary(summary),
    {
      unavailable: "Blood renderer unavailable — using the TypeScript formatter.",
      failed: "Blood renderer failed — using the TypeScript formatter.",
    },
    env,
  );
}
