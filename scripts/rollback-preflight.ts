#!/usr/bin/env bun
/**
 * Read-only rollback preflight before canary promotion (#499 / #555 §1).
 *
 * Usage:
 *   bun run scripts/rollback-preflight.ts --backup <archive-dir> [--db <path>]
 *     [--config <path>] [--binary <path>] [--binary-version <semver>]
 *     [--bundle <path>] [--bundle-sha256 <hex>] [--json] [--now-ms <ms>]
 *
 * Verifies backup presence/integrity, live DB integrity, schema migration
 * compatibility, and binary/bundle/config compatibility without writing
 * anything. Exit code 0 = clean rollback ready, 1 = preflight failed.
 */
import { getPrismDbPath } from "../engine/paths.js";
import {
  collectRollbackPreflightFacts,
  evaluateRollbackPreflight,
  type RollbackPreflightReport,
} from "../engine/rollback-preflight.js";
import { isValidVersion } from "../engine/semver-utils.js";
import { getCurrentVersion } from "../engine/version.js";

interface Args {
  readonly backupDir: string;
  readonly dbPath: string;
  readonly configPath: string | null;
  readonly binaryPath: string | null;
  readonly binaryVersion: string | null;
  readonly bundlePath: string | null;
  readonly expectedBundleSha256: string | null;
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

// oxlint-disable-next-line complexity -- small flag parser; splitting hides accepted forms.
function parseArgs(argv: readonly string[]): Args {
  let backupDir: string | null = null;
  let dbPath: string | null = null;
  let configPath: string | null = null;
  let binaryPath: string | null = null;
  let binaryVersion: string | null = null;
  let bundlePath: string | null = null;
  let expectedBundleSha256: string | null = null;
  let json = false;
  let nowMs = Date.now();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--backup" || arg === "-b") {
      backupDir = requireValue(next, "--backup");
      index += 1;
    } else if (arg === "--db" || arg === "-d") {
      dbPath = requireValue(next, "--db");
      index += 1;
    } else if (arg === "--config") {
      configPath = requireValue(next, "--config");
      index += 1;
    } else if (arg === "--binary") {
      binaryPath = requireValue(next, "--binary");
      index += 1;
    } else if (arg === "--binary-version") {
      binaryVersion = requireValue(next, "--binary-version");
      index += 1;
    } else if (arg === "--bundle") {
      bundlePath = requireValue(next, "--bundle");
      index += 1;
    } else if (arg === "--bundle-sha256") {
      expectedBundleSha256 = requireValue(next, "--bundle-sha256");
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
  if (backupDir === null) throw new Error("Missing required option --backup <archive-dir>");
  return {
    backupDir,
    dbPath: dbPath ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath(),
    configPath,
    binaryPath,
    binaryVersion,
    bundlePath,
    expectedBundleSha256,
    json,
    nowMs,
  };
}

function detectBinaryVersion(binaryPath: string): string | null {
  try {
    const result = Bun.spawnSync([binaryPath, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    });
    if (result.exitCode !== 0) return null;
    const text = new TextDecoder().decode(result.stdout).trim().split(/\s+/)[0] ?? "";
    const version = text.replace(/^v/, "");
    return isValidVersion(version) ? version : null;
  } catch {
    return null;
  }
}

function printHuman(report: RollbackPreflightReport): void {
  console.log(
    `Rollback preflight — ${report.ready ? "READY" : "NOT READY"}` +
      (report.code === null ? "" : ` (${report.code})`),
  );
  console.log(
    `read-only: ${report.readOnly}, destructive steps: ${report.destructiveSteps.length}`,
  );
  for (const check of report.checks) {
    console.log(`${check.pass ? "PASS" : "FAIL"} ${check.name.padEnd(32)} ${check.detail}`);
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
    if (wantsJson) {
      console.log(
        JSON.stringify({ ok: false, ready: false, code: "invalid_args", error: message }),
      );
    } else {
      console.error(`rollback-preflight failed: ${message}`);
    }
    process.exitCode = 1;
    return;
  }
  const resolvedBinaryVersion =
    args.binaryPath !== null && args.binaryVersion === null
      ? detectBinaryVersion(args.binaryPath)
      : args.binaryVersion;
  const facts = await collectRollbackPreflightFacts({
    backupDir: args.backupDir,
    targetDbPath: args.dbPath,
    configPath: args.configPath,
    binaryPath: args.binaryPath,
    binaryVersion: resolvedBinaryVersion,
    bundlePath: args.bundlePath,
    expectedBundleSha256: args.expectedBundleSha256,
    currentVersion: getCurrentVersion(),
    nowMs: args.nowMs,
  });
  const report = evaluateRollbackPreflight(facts);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exitCode = report.ready ? 0 : 1;
}

void main();
