#!/usr/bin/env bun
/**
 * Out-of-sample System One holdout calibration (#555 §1).
 *
 * Usage:
 *   bun run scripts/calibration-holdout.ts --db <path> [--json]
 *     [--split-at <iso|ms>] [--train-fraction 0.6] [--min-samples 30]
 *     [--threshold 0.5] [--now-ms <ms>]
 *
 * Reads closed positions, System One verdicts, and signal snapshots from a
 * read-only SQLite database, splits strictly by timestamp (purging straddling
 * samples), and reports Brier/ECE/net-PF-lift for depositPick, toxicFlow,
 * recoveryHold, and regimeStress on the untouched holdout window. Exits 1
 * when calibration is not ready (insufficient samples or unmeasured data).
 */
import {
  HOLDOUT_DEFAULT_FILTER_THRESHOLD,
  HOLDOUT_DEFAULT_MIN_SAMPLES,
  HOLDOUT_DEFAULT_TRAIN_FRACTION,
  HOLDOUT_QUESTIONS,
  buildCalibrationHoldoutReport,
  loadCalibrationHoldoutSource,
  type CalibrationHoldoutOptions,
  type HoldoutQuestionReport,
} from "../engine/calibration-holdout.js";
import { getPrismDbPath } from "../engine/paths.js";

interface Args {
  readonly dbPath: string;
  readonly json: boolean;
  readonly splitAtMs: number | null;
  readonly trainFraction: number;
  readonly minSamples: number;
  readonly threshold: number;
  readonly nowMs: number;
}

function parseNumeric(value: string | undefined, flag: string): number {
  if (value === undefined || value.trim() === "") throw new Error(`Missing value for ${flag}`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${flag} value: ${value}`);
  return parsed;
}

function parseSplitAt(value: string | undefined): number {
  if (value === undefined || value.trim() === "") throw new Error("Missing value for --split-at");
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid --split-at value: ${value}`);
  return parsed;
}

// oxlint-disable-next-line complexity -- small flag parser; splitting hides accepted forms.
function parseArgs(argv: readonly string[]): Args {
  let dbPath: string | null = null;
  let json = false;
  let splitAtMs: number | null = null;
  let trainFraction = HOLDOUT_DEFAULT_TRAIN_FRACTION;
  let minSamples = HOLDOUT_DEFAULT_MIN_SAMPLES;
  let threshold = HOLDOUT_DEFAULT_FILTER_THRESHOLD;
  let nowMs = Date.now();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--db" || arg === "-d") {
      if (next === undefined) throw new Error("Missing value for --db");
      dbPath = next;
      index += 1;
    } else if (arg === "--json" || arg === "-j") {
      json = true;
    } else if (arg === "--split-at") {
      splitAtMs = parseSplitAt(next);
      index += 1;
    } else if (arg === "--train-fraction") {
      trainFraction = parseNumeric(next, "--train-fraction");
      index += 1;
    } else if (arg === "--min-samples") {
      minSamples = parseNumeric(next, "--min-samples");
      index += 1;
    } else if (arg === "--threshold") {
      threshold = parseNumeric(next, "--threshold");
      index += 1;
    } else if (arg === "--now-ms") {
      nowMs = parseNumeric(next, "--now-ms");
      index += 1;
    } else if (arg !== undefined && arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    dbPath: dbPath ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath(),
    json,
    splitAtMs,
    trainFraction,
    minSamples,
    threshold,
    nowMs,
  };
}

function formatNumber(value: number | null, digits = 4): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function formatPfLift(question: HoldoutQuestionReport): string {
  if (!question.pfLift.available) return "n/a";
  if (question.pfLift.profitFactorLift !== null) return question.pfLift.profitFactorLift.toFixed(3);
  if (question.pfLift.profitFactorLiftUnbounded === "positive") return "unbounded+";
  if (question.pfLift.profitFactorLiftUnbounded === "negative") return "unbounded-";
  return "n/a";
}

function formatSplit(splitAtMs: number | null): string {
  return splitAtMs === null ? "n/a" : new Date(splitAtMs).toISOString();
}

function questionStatus(question: HoldoutQuestionReport): string {
  return question.holdout.available ? "ok" : (question.holdout.reason ?? "unavailable");
}

function printQuestionRow(question: HoldoutQuestionReport): void {
  console.log(
    `${question.question.padEnd(15)} ${String(question.holdout.measured).padStart(8)}  ` +
      `${formatNumber(question.holdout.brier).padEnd(6)}  ${formatNumber(question.holdout.ece).padEnd(6)}  ` +
      `${formatNumber(question.holdout.baseBrier).padEnd(6)}  ${formatPfLift(question).padEnd(9)} ${questionStatus(question)}`,
  );
}

function signalBaselineStatus(
  baseline: ReturnType<typeof buildCalibrationHoldoutReport>["signalBaseline"],
): string {
  return baseline.available ? "ok" : (baseline.reason ?? "unavailable");
}

function signalBaselinePf(
  baseline: ReturnType<typeof buildCalibrationHoldoutReport>["signalBaseline"],
): string {
  if (baseline.holdout?.profitFactorUnbounded === true) return "unbounded";
  return formatNumber(baseline.holdout?.profitFactor ?? null, 3);
}

function printHuman(report: ReturnType<typeof buildCalibrationHoldoutReport>): void {
  console.log(
    `Calibration holdout — split ${report.split.method} @ ${formatSplit(report.split.splitAtMs)} ` +
      `(train=${report.split.trainSamples}, holdout=${report.split.holdoutSamples}, purged=${report.split.purgedSamples})`,
  );
  console.log(
    `sources: closed=${report.sources.closedPositions} live=${report.sources.liveClosedPositions} ` +
      `paper=${report.sources.paperClosedPositions} verdicts=${report.sources.verdicts} ` +
      `snapshots=${report.sources.signalSnapshots} joined=${report.sources.joinedSamples}`,
  );
  console.log("question        measured  Brier   ECE     base    PF lift   status");
  for (const key of HOLDOUT_QUESTIONS) printQuestionRow(report.questions[key]);
  const baseline = report.signalBaseline;
  console.log(
    `signal baseline: holdout=${baseline.holdoutSamples} PF=${signalBaselinePf(baseline)} ` +
      `winRate=${formatPercent(baseline.holdout?.winRate ?? null)} status=${signalBaselineStatus(baseline)}`,
  );
  if (report.calibrationReady) {
    console.log("READY: out-of-sample calibration gates hold on the holdout window.");
  } else {
    console.log(`NOT READY (${report.code ?? "unknown"}): ${report.failures.join("; ")}`);
  }
}

function main(): void {
  const wantsJson = process.argv.includes("--json") || process.argv.includes("-j");
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) console.log(JSON.stringify({ ok: false, code: "invalid_args", error: message }));
    else console.error(`calibration-holdout failed: ${message}`);
    process.exitCode = 1;
    return;
  }
  const source = loadCalibrationHoldoutSource(args.dbPath);
  const options: CalibrationHoldoutOptions = {
    minSamples: args.minSamples,
    filterThreshold: args.threshold,
    trainFraction: args.trainFraction,
    splitAtMs: args.splitAtMs,
    nowMs: args.nowMs,
  };
  const report = buildCalibrationHoldoutReport(source, options);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exitCode = report.ok ? 0 : 1;
}

main();
