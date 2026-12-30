import { Command, InvalidArgumentError } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import {
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
  readDbConfigOverrides,
} from "../engine/db-config.js";
import {
  parseSystemOneDailyBudgetUsd,
  SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,
} from "../engine/systemone-contract.js";
import {
  checkSystemOneReportSchema,
  readClosedPositionsInWindow,
  readSystemOneReportReservations,
  readSystemOneReportRows,
  SYSTEMONE_REPORT_DEFAULT_DAYS,
  SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES,
  SYSTEMONE_REPORT_DEFAULT_THRESHOLD,
  SYSTEMONE_VERDICT_RETENTION_DAYS,
  type SystemOneProviderBreakdownEntry,
  type SystemOneReport,
} from "../engine/systemone-report.js";
import { resolveSystemOneTarget } from "../engine/systemone-service.js";
import { buildSystemOneReportKernel } from "../engine/systemone-report-kernel.js";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";

const DESCRIPTION = "Inspect System One shadow judgments and outcome report";

function parsePositiveIntOption(raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || parsed < 1) {
    throw new InvalidArgumentError("must be a positive integer");
  }
  return Math.floor(parsed);
}

function parseLookbackDaysOption(raw: string): number {
  const days = parsePositiveIntOption(raw);
  if (days > SYSTEMONE_VERDICT_RETENTION_DAYS) {
    throw new InvalidArgumentError(
      `must be <= ${SYSTEMONE_VERDICT_RETENTION_DAYS} (System One verdict retention limit)`,
    );
  }
  return days;
}

function parseNonNegativeIntOption(raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || parsed < 0) {
    throw new InvalidArgumentError("must be a non-negative integer");
  }
  return Math.floor(parsed);
}

function parseThresholdOption(raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new InvalidArgumentError("must be a number between 0 and 1");
  }
  return parsed;
}

interface SystemOneProviderSelection {
  systemOneProvider?: string;
  systemOneModel?: string;
}

function parseFilterOption(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new InvalidArgumentError("must be a non-empty provider/model id");
  return trimmed;
}

/**
 * Configured System One provider/model for display: process env wins, then the
 * DB sidecar, then code defaults — the same precedence as the daily budget.
 */
function resolveConfiguredProviderModel(dbPath: string) {
  const envProvider = (process.env.SYSTEMONE_PROVIDER ?? "").trim();
  const envModel = (process.env.SYSTEMONE_MODEL ?? "").trim();
  const overrides = readDbConfigOverrides(dbPath);
  const dbProvider =
    envProvider === "" ? (overrides.get(dbConfigKey("SYSTEMONE_PROVIDER")) ?? "").trim() : "";
  const dbModel =
    envModel === "" ? (overrides.get(dbConfigKey("SYSTEMONE_MODEL")) ?? "").trim() : "";
  const partial: SystemOneProviderSelection = {};
  if (dbProvider !== "") partial.systemOneProvider = dbProvider;
  if (dbModel !== "") partial.systemOneModel = dbModel;
  const target = resolveSystemOneTarget(partial);
  return { provider: target.provider, model: target.model };
}

function parseDailyBudget(raw: string | undefined): number {
  return parseSystemOneDailyBudgetUsd(raw) ?? SYSTEMONE_DEFAULT_DAILY_BUDGET_USD;
}

function resolveEffectiveDailyBudget(dbPath: string): number {
  const envRaw = process.env.SYSTEMONE_DAILY_BUDGET_USD;
  if (envRaw !== undefined && envRaw.trim() !== "") return parseDailyBudget(envRaw);
  const overrides = readDbConfigOverrides(dbPath);
  const spec = findDbConfigSpec("SYSTEMONE_DAILY_BUDGET_USD");
  const raw = overrides.get(dbConfigKey("SYSTEMONE_DAILY_BUDGET_USD"));
  if (spec !== undefined && raw !== undefined) {
    const parsed = parseDbConfigValue(spec, raw);
    if (Object.prototype.toString.call(parsed) === "[object Number]") return Number(parsed);
  }
  return SYSTEMONE_DEFAULT_DAILY_BUDGET_USD;
}

function formatNullableNumber(value: number | null, digits = 3): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return value.toFixed(digits);
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

// oxlint-disable-next-line complexity -- header attribution lines + verdict/spend/coverage/expectancy/reliability sections in one formatter.
export function formatSystemOneReportText(report: SystemOneReport): string {
  const lines = [
    `System One report (last ${report.windowDays}d)`,
    `  verdicts: total ${report.verdicts.total} ok ${report.verdicts.ok} failed ${report.verdicts.failed} ` +
      `localSkips ${report.verdicts.localSkips} ` +
      `failureRate ${formatNullableNumber(report.verdicts.failureRate)} ` +
      `cacheHitRate ${formatNullableNumber(report.verdicts.cacheHitRate)} ` +
      `halveApplied ${report.verdicts.halveApplied}`,
    `  spend: ${formatUsd(report.verdicts.estimatedSpendUsd)} window / ${formatUsd(report.verdicts.spendTodayUsd)} today ` +
      `(daily budget ${formatUsd(report.verdicts.dailyBudgetUsd)}; within=${report.verdicts.withinDailyBudget})`,
    `  coverage: ${report.coverage.closedLinked} linked closed / ${report.coverage.closedPositionsInWindow} closed in window ` +
      `(rate ${formatNullableNumber(report.coverage.coverageRate)}); ` +
      `verdict linkage ${report.coverage.linkedVerdicts}/${report.verdicts.total} ` +
      `(rate ${formatNullableNumber(report.coverage.verdictLinkageRate)})`,
    `  calibration: ${report.calibration.available ? "observed event labels" : (report.calibration.reason ?? "unavailable")} ` +
      `(wired=${report.calibration.pipelineWired}, labeledVerdicts=${report.calibration.labeledVerdicts}, ` +
      `linkedLabelSamples=${report.calibration.linkedLabelSamples})`,
    `  brier: drain_risk=${formatNullableNumber(report.brier.drain_risk)} (base ${formatNullableNumber(report.brierBaseRate.drain_risk)}) ` +
      `wash_manipulation=${formatNullableNumber(report.brier.wash_manipulation)} (base ${formatNullableNumber(report.brierBaseRate.wash_manipulation)}) ` +
      `spike_exhaustion=${formatNullableNumber(report.brier.spike_exhaustion)} (base ${formatNullableNumber(report.brierBaseRate.spike_exhaustion)}) ` +
      `regime_stress=${formatNullableNumber(report.brier.regime_stress)} (base ${formatNullableNumber(report.brierBaseRate.regime_stress)})`,
    `  expectancy @ stress >= ${report.expectancy.threshold}:`,
    `    high: n=${report.expectancy.high.count} winRate=${formatNullableNumber(report.expectancy.high.winRate)} ` +
      `PF=${formatNullableNumber(report.expectancy.high.profitFactor)} netPnL=${formatUsd(report.expectancy.high.netPnlUsd)}`,
    `    low:  n=${report.expectancy.low.count} winRate=${formatNullableNumber(report.expectancy.low.winRate)} ` +
      `PF=${formatNullableNumber(report.expectancy.low.profitFactor)} netPnL=${formatUsd(report.expectancy.low.netPnlUsd)}`,
    `  readyForPromotion: ${report.readyForPromotion ? "yes" : "no"} ` +
      `(minSamples=${report.promotionChecks.minSamplesMet}, perCohort=${report.promotionChecks.perCohortMinSamples}, ` +
      `cohorts=${report.promotionChecks.bothCohortsPresent}, positiveHighNet=${report.promotionChecks.positiveHighNetPnl}, ` +
      `positiveHighAvg=${report.promotionChecks.positiveHighAvgPnl}, lift=${report.promotionChecks.expectancyLift}, ` +
      `calibration=${report.promotionChecks.calibrationAvailable}, brierVsBase=${report.promotionChecks.brierBeatsBaseRate}, ` +
      `singleProvider=${report.promotionChecks.singleProviderModel})`,
  ];
  // Configured provider/model + active filter + per-provider breakdowns go
  // right under the title so mixed-provider history (e.g. a discontinued
  // provider's failures) never reads as the active provider's health.
  const formatSpend = (value: number): string => `$${value.toFixed(4)}`;
  const breakdownLine = (entry: SystemOneProviderBreakdownEntry): string =>
    `    ${entry.model === null ? entry.provider : `${entry.provider}/${entry.model}`}: ` +
    `total ${entry.total} ok ${entry.ok} failed ${entry.failed} localSkips ${entry.localSkips} ` +
    `failureRate ${formatNullableNumber(entry.failureRate)} ` +
    `cacheHitRate ${formatNullableNumber(entry.cacheHitRate)} spend ${formatSpend(entry.estimatedSpendUsd)}`;
  const headerLines: Array<string> = [];
  if (report.configured.provider !== null || report.configured.model !== null) {
    headerLines.push(
      `  configured: provider=${report.configured.provider ?? "n/a"} model=${report.configured.model ?? "n/a"}`,
    );
  }
  if (report.filter.provider !== null || report.filter.model !== null) {
    headerLines.push(
      `  filter: provider=${report.filter.provider ?? "any"} model=${report.filter.model ?? "any"}`,
    );
  }
  const modelsPerProvider = new Map<string, number>();
  for (const entry of report.providers.byProviderModel) {
    modelsPerProvider.set(entry.provider, (modelsPerProvider.get(entry.provider) ?? 0) + 1);
  }
  if ([...modelsPerProvider.values()].some((count) => count > 1)) {
    headerLines.push("  by provider:");
    for (const entry of report.providers.byProvider) headerLines.push(breakdownLine(entry));
  }
  if (report.providers.byProviderModel.length > 0) {
    headerLines.push("  by provider/model:");
    for (const entry of report.providers.byProviderModel) headerLines.push(breakdownLine(entry));
  }
  if (headerLines.length > 0) lines.splice(1, 0, ...headerLines);
  for (const key of [
    "drain_risk",
    "wash_manipulation",
    "spike_exhaustion",
    "regime_stress",
  ] as const) {
    const buckets = report.reliability[key].filter((bucket) => bucket.count > 0);
    if (buckets.length === 0) continue;
    lines.push(`  reliability ${key}:`);
    for (const bucket of buckets) {
      lines.push(
        `    [${bucket.lower.toFixed(1)}, ${bucket.upper.toFixed(1)}): n=${bucket.count} ` +
          `avgPred=${formatNullableNumber(bucket.avgPrediction)} winRate=${formatNullableNumber(bucket.actualWinRate)}`,
      );
    }
  }
  return lines.join("\n");
}

export const reportCommand = new Command("report")
  .description("Report System One verdicts: Brier scores, reliability buckets, and expectancy lift")
  .option("-j, --json", "Emit JSON")
  .option(
    "--days <n>",
    `Lookback window in days (default ${SYSTEMONE_REPORT_DEFAULT_DAYS}, max ${SYSTEMONE_VERDICT_RETENTION_DAYS} retention)`,
    parseLookbackDaysOption,
  )
  .option(
    "--min-samples <n>",
    `Minimum closed linked samples required for readiness (default ${SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES})`,
    parseNonNegativeIntOption,
  )
  .option(
    "--threshold <n>",
    `Stress threshold for high/low cohorts (default ${SYSTEMONE_REPORT_DEFAULT_THRESHOLD})`,
    parseThresholdOption,
  )
  .option(
    "--provider <id>",
    "Restrict verdicts/reservations/coverage/calibration/expectancy to one provider id (e.g. opencode-go)",
    parseFilterOption,
  )
  .option(
    "--model <id>",
    "Restrict the report to one model id (e.g. gemini-decision-2)",
    parseFilterOption,
  )
  .option("-d, --db <path>", "SQLite database path")
  .action(
    // oxlint-disable-next-line complexity -- option defaults + schema guard + report/format/error envelope.
    async (options: {
      readonly json?: boolean;
      readonly days?: number;
      readonly minSamples?: number;
      readonly threshold?: number;
      readonly provider?: string;
      readonly model?: string;
      readonly db?: string;
    }) => {
      const days = options.days ?? SYSTEMONE_REPORT_DEFAULT_DAYS;
      const minSamples = options.minSamples ?? SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES;
      const threshold = options.threshold ?? SYSTEMONE_REPORT_DEFAULT_THRESHOLD;
      const nowMs = Date.now();
      const sinceMs = nowMs - days * 86_400_000;
      const dbPath = options.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
      const filter = {
        provider: options.provider ?? null,
        model: options.model ?? null,
      };
      try {
        const rows = readSystemOneReportRows(dbPath, sinceMs, filter);
        const reservations = readSystemOneReportReservations(dbPath, sinceMs, filter);
        const schema = checkSystemOneReportSchema(dbPath);
        if (!schema.ready) {
          const message =
            "System One tables not initialized in this database (schema too old or System One never run here). Check SQLITE_DB_PATH or run prism dev/doctor to migrate.";
          if (options.json === true) {
            console.log(
              JSON.stringify({
                ok: false,
                code: "report_tables_missing",
                error: message,
                missingTables: schema.missingTables,
              }),
            );
          } else {
            console.error(`System One report unavailable: ${message}`);
          }
          process.exitCode = 1;
          return;
        }
        const configured = resolveConfiguredProviderModel(dbPath);
        const worker = createBloodKernelWorker();
        let report: Awaited<ReturnType<typeof buildSystemOneReportKernel>>;
        try {
          report = await buildSystemOneReportKernel(
            rows,
            {
              days,
              minSamples,
              threshold,
              dailyBudgetUsd: resolveEffectiveDailyBudget(dbPath),
              nowMs,
              reservations,
              provider: filter.provider,
              model: filter.model,
              configuredProvider: configured.provider,
              configuredModel: configured.model,
              closedPositionsInWindow: readClosedPositionsInWindow(dbPath, sinceMs, nowMs),
            },
            { worker },
          );
        } finally {
          worker.close();
        }
        if (options.json === true) {
          console.log(JSON.stringify({ ok: true, ...report, report }, null, 2));
          return;
        }
        console.log(formatSystemOneReportText(report));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json === true) {
          console.log(JSON.stringify({ ok: false, code: "report_read_failed", error: message }));
        } else {
          console.error(`System One report failed: ${message}`);
        }
        process.exitCode = 1;
      }
    },
  );

export const systemoneCommand = new Command("systemone").description(DESCRIPTION);
systemoneCommand.addCommand(reportCommand);
