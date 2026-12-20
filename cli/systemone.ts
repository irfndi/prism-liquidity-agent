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
  buildSystemOneReport,
  checkSystemOneReportSchema,
  readSystemOneReportReservations,
  readSystemOneReportRows,
  SYSTEMONE_REPORT_DEFAULT_DAYS,
  SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES,
  SYSTEMONE_REPORT_DEFAULT_THRESHOLD,
  SYSTEMONE_VERDICT_RETENTION_DAYS,
  type SystemOneReport,
} from "../engine/systemone-report.js";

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
    `  coverage: ${report.coverage.closedLinkedSamples} closed linked samples / ${report.verdicts.total} verdicts ` +
      `(rate ${formatNullableNumber(report.coverage.coverageRate)})`,
    `  calibration: ${report.calibration.available ? "observed event labels" : (report.calibration.reason ?? "unavailable")}`,
    `  brier: drain_risk=${formatNullableNumber(report.brier.drain_risk)} ` +
      `wash_manipulation=${formatNullableNumber(report.brier.wash_manipulation)} ` +
      `spike_exhaustion=${formatNullableNumber(report.brier.spike_exhaustion)} ` +
      `regime_stress=${formatNullableNumber(report.brier.regime_stress)}`,
    `  expectancy @ stress >= ${report.expectancy.threshold}:`,
    `    high: n=${report.expectancy.high.count} winRate=${formatNullableNumber(report.expectancy.high.winRate)} ` +
      `PF=${formatNullableNumber(report.expectancy.high.profitFactor)} netPnL=${formatUsd(report.expectancy.high.netPnlUsd)}`,
    `    low:  n=${report.expectancy.low.count} winRate=${formatNullableNumber(report.expectancy.low.winRate)} ` +
      `PF=${formatNullableNumber(report.expectancy.low.profitFactor)} netPnL=${formatUsd(report.expectancy.low.netPnlUsd)}`,
    `  readyForPromotion: ${report.readyForPromotion ? "yes" : "no"} ` +
      `(minSamples=${report.promotionChecks.minSamplesMet}, cohorts=${report.promotionChecks.bothCohortsPresent}, ` +
      `positiveHighNet=${report.promotionChecks.positiveHighNetPnl}, lift=${report.promotionChecks.expectancyLift})`,
  ];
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
  .option("-d, --db <path>", "SQLite database path")
  .action(
    // oxlint-disable-next-line complexity -- option defaults + schema guard + report/format/error envelope.
    (options: {
      readonly json?: boolean;
      readonly days?: number;
      readonly minSamples?: number;
      readonly threshold?: number;
      readonly db?: string;
    }) => {
      const days = options.days ?? SYSTEMONE_REPORT_DEFAULT_DAYS;
      const minSamples = options.minSamples ?? SYSTEMONE_REPORT_DEFAULT_MIN_SAMPLES;
      const threshold = options.threshold ?? SYSTEMONE_REPORT_DEFAULT_THRESHOLD;
      const nowMs = Date.now();
      const sinceMs = nowMs - days * 86_400_000;
      const dbPath = options.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
      try {
        const rows = readSystemOneReportRows(dbPath, sinceMs);
        const reservations = readSystemOneReportReservations(dbPath, sinceMs);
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
        const report = buildSystemOneReport(rows, {
          days,
          minSamples,
          threshold,
          dailyBudgetUsd: resolveEffectiveDailyBudget(dbPath),
          nowMs,
          reservations,
        });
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
