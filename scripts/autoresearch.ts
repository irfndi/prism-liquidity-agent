#!/usr/bin/env bun
/**
 * Bounded walk-forward autoresearch over profile thresholds (#555 §1).
 *
 * Usage:
 *   bun run scripts/autoresearch.ts --db <path> [--profile profiles/default.toml]
 *     [--seed 42] [--iterations 32] [--windows 3]
 *     [--min-window-samples 10] [--min-total-samples 20]
 *     [--out <report.json>] [--json] [--now-ms <ms>]
 *
 * Reads closed-position outcomes from `signal_snapshots` (read-only), searches
 * a bounded, safety-constrained threshold space with seeded determinism, and
 * validates candidates on strictly out-of-sample walk-forward folds. Emits an
 * advisory report/artifact only — it never writes a profile or promotes a
 * candidate.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTORESEARCH_DEFAULT_MAX_ITERATIONS,
  AUTORESEARCH_DEFAULT_MIN_TOTAL_SAMPLES,
  AUTORESEARCH_DEFAULT_MIN_WINDOW_SAMPLES,
  AUTORESEARCH_DEFAULT_SEED,
  AUTORESEARCH_DEFAULT_WINDOWS,
  AUTORESEARCH_TUNABLE_KEYS,
  loadAutoresearchSamples,
  resolveAutoresearchBaseline,
  runAutoresearch,
  type AutoresearchReport,
} from "../engine/autoresearch.js";
import {
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  isEnvOnlyConfigTomlKey,
  parseConfigTomlText,
} from "../engine/config-toml.js";
import { getPrismDbPath } from "../engine/paths.js";

interface Args {
  readonly dbPath: string;
  readonly profilePath: string;
  readonly seed: number;
  readonly iterations: number;
  readonly windows: number;
  readonly minWindowSamples: number;
  readonly minTotalSamples: number;
  readonly outPath: string | null;
  readonly json: boolean;
  readonly nowMs: number;
}

function parseNumeric(value: string | undefined, flag: string): number {
  if (value === undefined || value.trim() === "") throw new Error(`Missing value for ${flag}`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${flag} value: ${value}`);
  return parsed;
}

function requireValue(next: string | undefined, flag: string): string {
  if (next === undefined || next.trim() === "") throw new Error(`Missing value for ${flag}`);
  return next;
}

function defaultProfilePath(): string {
  const local = resolve(process.cwd(), "profiles/default.toml");
  if (existsSync(local)) return local;
  return fileURLToPath(new URL("../profiles/default.toml", import.meta.url));
}

// oxlint-disable-next-line complexity -- small flag parser; splitting hides accepted forms.
function parseArgs(argv: readonly string[]): Args {
  let dbPath: string | null = null;
  let profilePath: string | null = null;
  let seed = AUTORESEARCH_DEFAULT_SEED;
  let iterations = AUTORESEARCH_DEFAULT_MAX_ITERATIONS;
  let windows = AUTORESEARCH_DEFAULT_WINDOWS;
  let minWindowSamples = AUTORESEARCH_DEFAULT_MIN_WINDOW_SAMPLES;
  let minTotalSamples = AUTORESEARCH_DEFAULT_MIN_TOTAL_SAMPLES;
  let outPath: string | null = null;
  let json = false;
  let nowMs = Date.now();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--db" || arg === "-d") {
      dbPath = requireValue(next, "--db");
      index += 1;
    } else if (arg === "--profile") {
      profilePath = requireValue(next, "--profile");
      index += 1;
    } else if (arg === "--seed") {
      seed = parseNumeric(next, "--seed");
      index += 1;
    } else if (arg === "--iterations") {
      iterations = parseNumeric(next, "--iterations");
      index += 1;
    } else if (arg === "--windows") {
      windows = parseNumeric(next, "--windows");
      index += 1;
    } else if (arg === "--min-window-samples") {
      minWindowSamples = parseNumeric(next, "--min-window-samples");
      index += 1;
    } else if (arg === "--min-total-samples") {
      minTotalSamples = parseNumeric(next, "--min-total-samples");
      index += 1;
    } else if (arg === "--out") {
      outPath = requireValue(next, "--out");
      index += 1;
    } else if (arg === "--json" || arg === "-j") {
      json = true;
    } else if (arg === "--now-ms") {
      nowMs = parseNumeric(next, "--now-ms");
      index += 1;
    } else if (arg !== undefined && arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    dbPath: dbPath ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath(),
    profilePath: profilePath ?? defaultProfilePath(),
    seed,
    iterations,
    windows,
    minWindowSamples,
    minTotalSamples,
    outPath,
    json,
    nowMs,
  };
}

function formatNumber(value: number | null, digits = 2): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

function printFoldRow(fold: AutoresearchReport["folds"][number]): void {
  console.log(
    `fold ${fold.fold}: testStart=${new Date(fold.testStartMs).toISOString()} train=${fold.trainSampleCount} ` +
      `purged=${fold.purgedTrainSampleCount} test=${fold.testSampleCount} ` +
      `selected=${fold.selectedCandidateId ?? "none"} netDelta=${formatNumber(fold.testNetPnlUsdDelta)}`,
  );
}

function printRecommendation(report: AutoresearchReport): void {
  if (report.recommendation === null) {
    console.log(`recommendation: none (${report.recommendationReason ?? "no improvement"})`);
    return;
  }
  const changes = report.recommendation.changes
    .map((change) => `${change.key}:${change.from}->${change.to}`)
    .join(", ");
  console.log(`recommendation: ${report.recommendation.candidateId} (${changes})`);
}

function printHuman(report: AutoresearchReport): void {
  console.log(
    `Autoresearch — ${report.ok ? "OK" : "FAILED"}` +
      (report.code === null ? "" : ` (${report.code})`),
  );
  console.log(
    `source: eligible=${report.source.eligibleSamples} total=${report.source.totalSamples} ` +
      `excludedUnknownProvenance=${report.source.excludedUnknownProvenance}`,
  );
  console.log(
    `baseline: ${AUTORESEARCH_TUNABLE_KEYS.map((key) => `${key}=${report.baseline.values[key]}`).join(" ")}`,
  );
  console.log(
    `candidates: generated=${report.candidates.generated} evaluated=${report.candidates.evaluated} rejected=${report.candidates.rejected.length}`,
  );
  for (const fold of report.folds) printFoldRow(fold);
  const oos = report.outOfSample;
  console.log(
    `out-of-sample: selectedNet=${formatNumber(oos.selectedMetrics?.netPnlUsd ?? null)} ` +
      `baselineNet=${formatNumber(oos.baselineMetrics?.netPnlUsd ?? null)} ` +
      `netDelta=${formatNumber(oos.netPnlUsdDelta)} beatsBaseline=${oos.beatsBaseline}`,
  );
  printRecommendation(report);
  console.log("no profile was written and no candidate was promoted (advisory report only).");
  if (report.failures.length > 0) console.log(`failures: ${report.failures.join("; ")}`);
}

function failInvalidArgs(message: string, wantsJson: boolean): void {
  if (wantsJson) console.log(JSON.stringify({ ok: false, code: "invalid_args", error: message }));
  else console.error(`autoresearch failed: ${message}`);
  process.exitCode = 1;
}

interface ProfileLoad {
  readonly ok: boolean;
  readonly values: ReadonlyMap<string, string>;
  readonly error: string | null;
}

function loadProfileValues(profilePath: string): ProfileLoad {
  if (!existsSync(profilePath)) {
    return { ok: false, values: new Map(), error: `profile not found: ${profilePath}` };
  }
  const parsed = parseConfigTomlText(readFileSync(profilePath, "utf8"));
  if (parsed.parseError !== null) {
    return {
      ok: false,
      values: parsed.values,
      error: `profile parse failed: ${parsed.parseError}`,
    };
  }
  const unknown = findUnknownConfigTomlKeys(parsed.values).map((entry) => entry.key);
  if (unknown.length > 0) {
    return {
      ok: false,
      values: parsed.values,
      error: `unknown profile keys: ${unknown.join(", ")}`,
    };
  }
  const retired = findRetiredConfigTomlKeys(parsed.values);
  if (retired.length > 0) {
    return {
      ok: false,
      values: parsed.values,
      error: `retired profile keys: ${retired.join(", ")}`,
    };
  }
  const envOnly = [...parsed.values.keys()].filter(isEnvOnlyConfigTomlKey);
  if (envOnly.length > 0) {
    return {
      ok: false,
      values: parsed.values,
      error: `env-only profile keys: ${envOnly.join(", ")}`,
    };
  }
  return { ok: true, values: parsed.values, error: null };
}

function failRun(code: string, message: string, wantsJson: boolean): void {
  if (wantsJson) console.log(JSON.stringify({ ok: false, code, error: message }));
  else console.error(`autoresearch failed: ${message}`);
  process.exitCode = 1;
}

function loadValidatedProfile(
  profilePath: string,
  wantsJson: boolean,
): ReadonlyMap<string, string> | null {
  const profile = loadProfileValues(profilePath);
  if (!profile.ok) {
    failRun("invalid_profile", profile.error ?? "profile invalid", wantsJson);
    return null;
  }
  const baseline = resolveAutoresearchBaseline(profile.values);
  if (!baseline.ok) {
    const message = baseline.violations
      .map((violation) => `${violation.rule}:${violation.key ?? "profile"}:${violation.detail}`)
      .join("; ");
    failRun("invalid_profile", message, wantsJson);
    return null;
  }
  return profile.values;
}

function main(): void {
  const wantsJson = process.argv.includes("--json") || process.argv.includes("-j");
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    failInvalidArgs(error instanceof Error ? error.message : String(error), wantsJson);
    return;
  }
  const profileValues = loadValidatedProfile(args.profilePath, wantsJson);
  if (profileValues === null) return;
  const source = loadAutoresearchSamples(args.dbPath);
  const report = runAutoresearch({
    baselineValues: profileValues,
    samples: source.samples,
    sourceReadable: source.readable,
    sourceReason: source.reason,
    options: {
      seed: args.seed,
      maxIterations: args.iterations,
      windows: args.windows,
      minWindowSamples: args.minWindowSamples,
      minTotalSamples: args.minTotalSamples,
      nowMs: args.nowMs,
    },
  });
  if (args.outPath !== null) {
    writeFileSync(args.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exitCode = report.ok ? 0 : 1;
}

main();
