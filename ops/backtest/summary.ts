/**
 * The backtest summary: one plain report object per pool, and its Blood rendering.
 *
 * The compute path (`processBacktestPool`) builds the summary and prints it through
 * `native/blood/backtest_summary_frame.blood`; the summary document stays the seam a
 * second renderer consumes (docs/blood-migration.md, "Stage 4").
 */
import { requireBloodFrame } from "../../engine/blood-binary.js";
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
  readonly netPnlCi: BacktestSummaryCi;
  readonly profitFactorCi: BacktestSummaryCi;
  /**
   * Survivorship disclosure (additive): the strip ended with a position open.
   * `netPnlUsd` includes its end mark; `winRatePct` is realized-exit-only.
   */
  readonly openPositionAtEnd: boolean;
  readonly openPositionMarkDeltaUsd: number | null;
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

function joinCounts(record: Readonly<Record<string, number>> | undefined): string {
  if (record === undefined || Object.keys(record).length === 0) return "-";
  return Object.entries(record)
    .map(([key, value]) => `${key}:${value}`)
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
    openPositionAtEnd: r.openPositionAtEnd === true,
    openPositionMarkDeltaUsd: r.openPositionMarkDeltaUsd ?? null,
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

/**
 * The human summary: rendered in Blood (`native/blood/backtest_summary_frame.blood`) from
 * the summary document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderBacktestSummary(
  summary: BacktestSummary,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism backtest",
    "backtest-summary",
    JSON.stringify(summary),
    "Run `prism backtest --json` to emit the JSON report without the renderer.",
    env,
  );
}
