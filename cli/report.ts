import { Command } from "commander";
import { readFile, writeFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import { AdapterService, ConfigService, DbService } from "../engine/services.js";
import { buildReportAnalytics, type ReportAnalytics } from "../engine/report-analytics.js";
import { formatReportFeeEfficiencyLines } from "../engine/report-book-economics.js";
import { formatMarketStageStatusLines } from "../engine/market-stage-telemetry.js";
import { attachLpScoreSnapshots, parseFabriqSnapshots } from "../engine/lp-score-calibration.js";
import { renderPnlCardSvg, type PnlCardOptions } from "../engine/pnl-card.js";
import * as harnessContracts from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { requireBloodFrame } from "./blood-binary.js";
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

export interface ReportTextOptions {
  readonly charts?: boolean;
}

/**
 * Human-readable report body, rendered by Blood (`native/blood/report_frame.blood`)
 * from the `{ report, charts }` wrapper document. `--json` stays binary-free.
 */
export function renderReportText(
  report: ReportAnalytics,
  options: ReportTextOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism report",
    "report",
    JSON.stringify({ report, charts: options.charts === true }),
    "Run `prism report --json` to emit the JSON document without the renderer.",
    env,
  );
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
  console.log(renderReportText(report, { charts }));
  const feeEfficiencyLines = formatReportFeeEfficiencyLines(report.feeEfficiency);
  if (feeEfficiencyLines.length > 0) {
    console.log(["", ...feeEfficiencyLines].join("\n"));
  }
  const marketStageLines = formatMarketStageStatusLines(report.marketStage ?? null);
  if (marketStageLines.length > 0) {
    console.log(["", ...marketStageLines].join("\n"));
  }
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
    "Write a privacy-safe shareable PnL card SVG (net PnL, win streak, fee retention, equity staircase; default prism-pnl-card.svg; use '-' for stdout)",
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
SVG is self-contained inline SVG with no external resources and contains no
wallet addresses, pubkeys, RPC URLs, API keys, hostnames, or local paths.\n`,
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
