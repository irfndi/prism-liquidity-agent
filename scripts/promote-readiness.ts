#!/usr/bin/env bun
/**
 * v1.0.0 graduation readiness gate (#499 / #555 §1).
 *
 * Usage:
 *   bun run scripts/promote-readiness.ts --db <path> [--json]
 *     [--min-live-days 90] [--min-priced-closes 100] [--min-profit-factor 1.1]
 *     [--max-drawdown-pct 20] [--min-mean-pnl-usd 0] [--now-ms <ms>]
 *
 * Single machine-readable pass/fail report over a read-only SQLite ledger.
 * Exit code 0 = ready, 1 = not ready / unreadable / invalid thresholds.
 */
import { getPrismDbPath } from "../engine/paths.js";
import {
  DEFAULT_PROMOTION_THRESHOLDS,
  evaluatePromotionReadiness,
  evaluatePromotionReadinessPrimary,
  loadPromotionReadinessInput,
  type PromotionReadinessReport,
  type PromotionThresholds,
} from "../engine/promotion-readiness.js";
import { getCurrentVersion } from "../engine/version.js";

interface Args {
  readonly dbPath: string;
  readonly json: boolean;
  readonly thresholds: PromotionThresholds;
  readonly nowMs: number;
}

function parseNumeric(value: string | undefined, flag: string): number {
  if (value === undefined || value.trim() === "") throw new Error(`Missing value for ${flag}`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${flag} value: ${value}`);
  return parsed;
}

// oxlint-disable-next-line complexity -- small flag parser; splitting hides accepted forms.
function parseArgs(argv: readonly string[]): Args {
  let dbPath: string | null = null;
  let json = false;
  let nowMs = Date.now();
  let minLiveDays = DEFAULT_PROMOTION_THRESHOLDS.minLiveDays;
  let minPricedCloses = DEFAULT_PROMOTION_THRESHOLDS.minPricedCloses;
  let minProfitFactor = DEFAULT_PROMOTION_THRESHOLDS.minProfitFactor;
  let maxDrawdownPct = DEFAULT_PROMOTION_THRESHOLDS.maxDrawdownPct;
  let minMeanNetPnlUsd = DEFAULT_PROMOTION_THRESHOLDS.minMeanNetPnlUsd;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--db" || arg === "-d") {
      if (next === undefined) throw new Error("Missing value for --db");
      dbPath = next;
      index += 1;
    } else if (arg === "--json" || arg === "-j") {
      json = true;
    } else if (arg === "--min-live-days") {
      minLiveDays = parseNumeric(next, "--min-live-days");
      index += 1;
    } else if (arg === "--min-priced-closes") {
      minPricedCloses = parseNumeric(next, "--min-priced-closes");
      index += 1;
    } else if (arg === "--min-profit-factor") {
      minProfitFactor = parseNumeric(next, "--min-profit-factor");
      index += 1;
    } else if (arg === "--max-drawdown-pct") {
      maxDrawdownPct = parseNumeric(next, "--max-drawdown-pct");
      index += 1;
    } else if (arg === "--min-mean-pnl-usd") {
      minMeanNetPnlUsd = parseNumeric(next, "--min-mean-pnl-usd");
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
    thresholds: {
      minLiveDays,
      minPricedCloses,
      minProfitFactor,
      maxDrawdownPct,
      minMeanNetPnlUsd,
    },
    nowMs,
  };
}

function printHuman(report: PromotionReadinessReport): void {
  console.log(
    `v1.0.0 promotion readiness — ${report.ready ? "READY" : "NOT READY"}` +
      (report.code === null ? "" : ` (${report.code})`),
  );
  console.log(
    `binary ${report.binaryVersion}, max supported schema ${report.maxSupportedSchemaVersion}`,
  );
  for (const check of report.checks) {
    console.log(
      `${check.pass ? "PASS" : "FAIL"} ${check.name.padEnd(28)} actual=${check.actual} required=${check.required}`,
    );
  }
  if (report.failures.length > 0) console.log(`failures: ${report.failures.join("; ")}`);
}

async function main(): Promise<void> {
  const wantsJson = process.argv.includes("--json") || process.argv.includes("-j");
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson)
      console.log(
        JSON.stringify({ ok: false, ready: false, code: "invalid_args", error: message }),
      );
    else console.error(`promote-readiness failed: ${message}`);
    process.exitCode = 1;
    return;
  }
  const input = loadPromotionReadinessInput(args.dbPath, getCurrentVersion());
  const report = await evaluatePromotionReadinessPrimary(input, args.thresholds, args.nowMs).catch(
    () => evaluatePromotionReadiness(input, args.thresholds, args.nowMs),
  );
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exitCode = report.ready ? 0 : 1;
}

await main();
