import { Command } from "commander";
import { readFile, writeFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import { AdapterService, ConfigService, DbService } from "../engine/services.js";
import {
  buildReportAnalyticsWithLedger,
  type ReportAnalytics,
  type ReportAnalyticsLedgerView,
} from "../engine/report-analytics.js";
import { formatReportFeeEfficiencyLines } from "../engine/report-book-economics.js";
import { formatMarketStageStatusLines } from "../engine/market-stage-telemetry.js";
import { attachLpScoreSnapshots, parseFabriqSnapshots } from "../engine/lp-score-calibration.js";
import {
  aggregateDailyCalendarDays,
  renderPnlCalendarCardSvg,
  renderPnlCardSvg,
  renderPositionPnlCardSvg,
  type PnlCalendarCardOptions,
  type PnlCalendarDay,
  type PnlCardOptions,
  type PnlPositionCardOptions,
} from "../engine/pnl-card.js";
import type { PositionRecord } from "../engine/db/position-types.js";
import * as harnessContracts from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
import { buildCliPortfolioLayer } from "./runtime-adapter.js";
import { isJsonCliInvocation, resolveCliDbPath } from "./runtime.js";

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
  readonly cardKind?: string;
  readonly position?: string;
  readonly fabriqSnapshot?: string;
  readonly lpIncludeOpen?: boolean;
}

type CardKind = "summary" | "calendar" | "position";

interface CardRequest {
  readonly kind: CardKind;
  readonly positionId: string | null;
}

interface LoadedReport {
  readonly report: ReportAnalytics;
  readonly calendarDays: ReadonlyArray<PnlCalendarDay>;
  readonly position: PositionRecord | null;
}

const DEFAULT_PNL_CARD_PATH = "prism-pnl-card.svg";
const CALENDAR_WINDOW_DAYS = 30;

function resolveCardKind(raw: string | undefined): CardKind {
  if (raw === undefined) return "summary";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "summary" || normalized === "calendar" || normalized === "position") {
    return normalized;
  }
  throw new Error(`invalid --card-kind "${raw}" (expected summary, calendar, or position)`);
}

/**
 * Card requests are validated before any DB work: an invalid kind, a
 * position card without `--position`, or `--position` on another kind exits 1
 * instead of silently rendering the summary card.
 */
function resolveCardRequest(opts: ReportCommandOptions): CardRequest {
  const kind = resolveCardKind(opts.cardKind);
  const hasCard = opts.card !== undefined && opts.card !== false;
  if (!hasCard) {
    if (opts.cardKind !== undefined) throw new Error("--card-kind requires --card");
    if (opts.position !== undefined) throw new Error("--position requires --card-kind position");
    return { kind: "summary", positionId: null };
  }
  if (kind === "position") {
    const positionId = opts.position?.trim() ?? "";
    if (positionId.length === 0) {
      throw new Error("--card-kind position requires --position <positionId>");
    }
    return { kind, positionId };
  }
  if (opts.position !== undefined) {
    throw new Error("--position is only valid with --card-kind position");
  }
  return { kind, positionId: null };
}

function isStringOption(value: boolean | string): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function resolveCardOutputPath(cardOption: boolean | string): string {
  if (!isStringOption(cardOption)) return DEFAULT_PNL_CARD_PATH;
  const trimmed = cardOption.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_PNL_CARD_PATH;
}

function renderCardSvg(loaded: LoadedReport, kind: CardKind): string {
  switch (kind) {
    case "calendar": {
      const cardOptions: PnlCalendarCardOptions = {
        generatedAtMs: loaded.report.generatedAtMs,
        windowDays: CALENDAR_WINDOW_DAYS,
      };
      return renderPnlCalendarCardSvg(loaded.calendarDays, cardOptions);
    }
    case "position": {
      const position = loaded.position;
      if (position === null) throw new Error("position card requested without a loaded position");
      const cardOptions: PnlPositionCardOptions = {
        generatedAtMs: loaded.report.generatedAtMs,
      };
      return renderPositionPnlCardSvg(position, cardOptions);
    }
    default: {
      const cardOptions: PnlCardOptions = {};
      return renderPnlCardSvg(loaded.report, cardOptions);
    }
  }
}

async function emitPnlCard(
  loaded: LoadedReport,
  cardOption: boolean | string,
  kind: CardKind,
): Promise<void> {
  const outputPath = resolveCardOutputPath(cardOption);
  const svg = renderCardSvg(loaded, kind);
  if (outputPath === "-") {
    console.log(svg);
    return;
  }
  await writeFile(outputPath, svg, "utf8");
  console.error(`PnL card written to ${outputPath}`);
}

async function maybeEmitPnlCard(
  loaded: LoadedReport,
  opts: ReportCommandOptions,
  kind: CardKind,
): Promise<boolean> {
  if (opts.card === undefined || opts.card === false) return false;
  await emitPnlCard(loaded, opts.card, kind);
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

/**
 * The report's ledger read already carries every open and closed row; only a
 * pending-close row (in neither set) needs the row read.
 */
function ledgerPosition(
  view: ReportAnalyticsLedgerView,
  positionId: string,
): PositionRecord | null {
  return (
    view.openPositions.find((candidate) => candidate.positionId === positionId) ??
    view.closedPositions.find((candidate) => candidate.positionId === positionId) ??
    null
  );
}

async function loadReport(opts: ReportCommandOptions, card: CardRequest): Promise<LoadedReport> {
  const dbPath = resolveCliDbPath();
  const program = buildCliPortfolioLayer(dbPath);
  const loaded = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const config = yield* ConfigService;
      const adapter = yield* AdapterService;
      const wallet = adapter.hasWallet() ? adapter.getWalletAddress() : null;
      const view = yield* buildReportAnalyticsWithLedger({
        db,
        dbPath,
        walletAddress: wallet,
        agentInstanceId: config.agentInstanceId,
        includeMeteoraHistory: opts.liveHistory === true,
        lpScoreOptions: { includeOpenPositions: opts.lpIncludeOpen === true },
      });
      const report = view.report;
      const wantsCard = opts.card !== undefined && opts.card !== false;
      let calendarDays: ReadonlyArray<PnlCalendarDay> = [];
      let position: PositionRecord | null = null;
      if (wantsCard && card.kind === "calendar") {
        calendarDays = aggregateDailyCalendarDays(
          view.closedPositions,
          report.generatedAtMs,
          CALENDAR_WINDOW_DAYS,
        );
      }
      if (wantsCard && card.kind === "position") {
        const positionId = card.positionId ?? "";
        const row = ledgerPosition(view, positionId) ?? (yield* db.getPosition(positionId));
        if (row === null) {
          return yield* Effect.fail(
            new Error(`position "${positionId}" not found in the local ledger (open or closed)`),
          );
        }
        position = row;
      }
      return { report, calendarDays, position };
    }).pipe(Effect.provide(program)),
  );
  if (opts.fabriqSnapshot === undefined) return loaded;
  const snapshotText = await readFile(opts.fabriqSnapshot, "utf8");
  const snapshots = parseFabriqSnapshots(snapshotText);
  return {
    ...loaded,
    report: {
      ...loaded.report,
      lpScore: attachLpScoreSnapshots(loaded.report.lpScore, snapshots),
    },
  };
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
    "--card-kind <kind>",
    "Card mode for --card: summary (default), calendar (UTC daily PnL grid), or position (single position)",
  )
  .option("--position <positionId>", "Open or closed position id for --card-kind position")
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
  $ prism report --card calendar.svg --card-kind calendar
  $ prism report --card position.svg --card-kind position --position <positionId>

The report reads only the local SQLite ledger (plus the optional keyless
Data API history fetch and a local manual snapshot fixture). Gross history is
tagged "meteora-datapi-gross" and is never merged into realized PnL. The --card
SVG is self-contained inline SVG with no external resources and contains no
wallet addresses, pubkeys, pool addresses, RPC URLs, API keys, hostnames, or
local paths. Calendar and position cards keep the same privacy contract and
show UTC timestamps.\n`,
  )
  .action(async function (this: Command, opts: ReportCommandOptions) {
    const allOpts = this.optsWithGlobals();
    const isJson = opts.json === true || allOpts.json === true || isJsonCliInvocation();
    try {
      const card = resolveCardRequest(opts);
      const loaded = await loadReport(opts, card);
      if (await maybeEmitPnlCard(loaded, opts, card.kind)) return;
      if (isJson) {
        printJsonReport(loaded.report);
        return;
      }
      printHumanReport(loaded.report, opts.charts === true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`✗ Failed to build report: ${message}`);
      process.exit(1);
    }
  });
