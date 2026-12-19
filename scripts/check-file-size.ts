#!/usr/bin/env bun
/**
 * Shrink-only file-size ratchet.
 *
 * God files do not appear overnight; they grow one convenient edit at a time.
 * This gate makes that growth visible and expensive:
 *
 *   - every production `.ts`/`.tsx` file under `engine/`, `cli/`, `ops/`, and
 *     `scripts/` is capped at `DEFAULT_MAX_LINES` (2,000)
 *   - files already above the cap are allowlisted at their exact current size
 *     (plus a temporary, explicitly reasoned headroom while a parallel change
 *     is in flight) and may only shrink from there
 *   - an allowlisted file that drops to the default cap or below MUST be
 *     removed from the allowlist in the same change, otherwise the entry is
 *     stale and the gate fails. The boundary is inclusive: at exactly
 *     `DEFAULT_MAX_LINES` the entry is already redundant (the file passes the
 *     default cap), and keeping it would let the file regrow past 2,000 lines
 *     while CI stayed green
 *   - a provisional cap (a file a parallel change is expected to create) is
 *     only an exception while the file is actually over the default cap: once
 *     it exists at or below `DEFAULT_MAX_LINES` the entry is stale too, so the
 *     provisional exception cannot become permanent
 *
 * The ratchet only ever tightens: lowering a cap is always allowed, raising
 * one needs an explicit review of this file. The split plan that burns the
 * allowlist down lives in `docs/plan/2026-12-19-god-file-modularization.md`.
 *
 * Test files are out of scope (they are allowed to be long fixtures); only
 * shipped production modules are ratcheted.
 *
 * Usage:
 *   bun run scripts/check-file-size.ts          # violations + summary
 *   bun run scripts/check-file-size.ts --quiet  # violations only
 *   bun run scripts/check-file-size.ts --json   # machine-readable report
 *
 * Exit code 1 on any new god file, any cap increase, or any stale allowlist
 * entry.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** Default cap for every production module not listed in `FILE_CAPS`. */
export const DEFAULT_MAX_LINES = 2000;

/** Extra lines a parallel change in flight is allowed before the ratchet tightens. */
export const HEADROOM_LINES = 400;

/**
 * Existing over-cap modules and their current maximum size. Caps are exact
 * unless a comment says otherwise. Every entry must be deleted once the file
 * drops below `DEFAULT_MAX_LINES`.
 *
 * Measured on origin/main at fffa185d (2026-12-19). Phase 1B (adapter/config
 * leaf extraction) tightened `adapter-service` and `config-service` to their
 * measured close sizes. The +400 headroom stays on program/db only: parallel
 * PR C is editing those files before phases 1-6 land, and the ratchet must not
 * block it. Tighten each cap to the real line count as the phase lands.
 */
export const FILE_CAPS: ReadonlyMap<string, number> = new Map([
  // ── Phase 1-4 targets (temporary +400 headroom on program/db) ─────────────
  ["engine/program.ts", 25590 + HEADROOM_LINES],
  ["engine/adapter-service.ts", 9297],
  ["engine/config-service.ts", 4488],
  ["engine/db-service.ts", 4227 + HEADROOM_LINES],
  // ── Declining allowlist: exact current size, shrink only ──────────────────
  ["ops/backtest.ts", 3284],
  ["engine/autonomous-runtime.ts", 2922],
  ["engine/services.ts", 2353],
  ["engine/tx-history-reconcile.ts", 2213],
  ["cli/config.ts", 2162],
]);

/**
 * Caps for files that a parallel change is expected to create. Unlike
 * `FILE_CAPS`, a missing file is not stale: the cap only applies once the file
 * exists. Once it does exist at or below `DEFAULT_MAX_LINES` the entry is
 * stale (`stale-provisional`) and must be deleted, so the exception cannot
 * outlive the over-cap window it was written for.
 *
 * Empty today: `cli/report.ts` landed at 186 lines, so its provisional entry
 * was removed in the same change (the reporting split stays under the default
 * cap). The mechanism stays for the remaining phase extractions.
 */
export const PROVISIONAL_CAPS: ReadonlyMap<string, number> = new Map([]);

export interface FileLineCount {
  readonly path: string;
  readonly lines: number;
}

export interface FileSizeViolation {
  readonly path: string;
  readonly lines: number;
  readonly cap: number;
  readonly reason:
    | "over-cap"
    | "new-god-file"
    | "stale-allowlist"
    | "stale-provisional"
    | "missing-allowlisted-file";
}

export interface FileSizeReport {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<FileSizeViolation>;
  readonly checked: number;
}

/**
 * Pure ratchet evaluation: `files` are the scanned production modules (tests
 * already excluded), `caps` and `provisional` are the allowlists. Missing
 * provisional files are ignored by design; missing/undersized allowlisted
 * files are stale entries, and so is a provisional file that now fits the
 * default cap.
 */
export function evaluateFileSizes(
  files: ReadonlyArray<FileLineCount>,
  caps: ReadonlyMap<string, number> = FILE_CAPS,
  provisional: ReadonlyMap<string, number> = PROVISIONAL_CAPS,
): FileSizeReport {
  const byPath = new Map(files.map((file) => [file.path, file.lines]));
  const violations = [
    ...newGodFileViolations(files, caps, provisional),
    ...allowlistViolations(caps, byPath),
    ...provisionalViolations(provisional, byPath),
  ];
  return { ok: violations.length === 0, violations, checked: files.length };
}

/** Files outside both ledgers must fit the default cap. */
function newGodFileViolations(
  files: ReadonlyArray<FileLineCount>,
  caps: ReadonlyMap<string, number>,
  provisional: ReadonlyMap<string, number>,
): FileSizeViolation[] {
  return files
    .filter((file) => !caps.has(file.path) && !provisional.has(file.path))
    .filter((file) => file.lines > DEFAULT_MAX_LINES)
    .map((file) => ({
      path: file.path,
      lines: file.lines,
      cap: DEFAULT_MAX_LINES,
      reason: "new-god-file" as const,
    }));
}

/** Allowlisted files may shrink, never grow; dropping below the cap is stale. */
function allowlistViolations(
  caps: ReadonlyMap<string, number>,
  byPath: ReadonlyMap<string, number>,
): FileSizeViolation[] {
  const violations: FileSizeViolation[] = [];
  for (const [path, cap] of caps) {
    const lines = byPath.get(path);
    if (lines === undefined) {
      violations.push({ path, lines: 0, cap, reason: "missing-allowlisted-file" });
    } else if (lines > cap) {
      violations.push({ path, lines, cap, reason: "over-cap" });
    } else if (lines <= DEFAULT_MAX_LINES) {
      // The file no longer needs an exception: leaving the entry would let it
      // silently regrow up to the stale cap. At exactly the default cap the
      // entry is already redundant (`newGodFileViolations` exempts it), so the
      // boundary is inclusive — otherwise the file could grow past 2,000 lines
      // again while the stale cap kept CI green.
      violations.push({ path, lines, cap, reason: "stale-allowlist" });
    }
  }
  return violations;
}

/** A provisional cap applies only while the expected file is over the default. */
function provisionalViolations(
  provisional: ReadonlyMap<string, number>,
  byPath: ReadonlyMap<string, number>,
): FileSizeViolation[] {
  const violations: FileSizeViolation[] = [];
  for (const [path, cap] of provisional) {
    const lines = byPath.get(path);
    if (lines === undefined) continue;
    if (lines > cap) {
      violations.push({ path, lines, cap, reason: "over-cap" });
    } else if (lines <= DEFAULT_MAX_LINES) {
      // The file landed and already fits the default cap: keeping the
      // provisional exception would let it regrow above 2,000 lines without CI
      // failing, so the entry is stale and must be deleted.
      violations.push({ path, lines, cap, reason: "stale-provisional" });
    }
  }
  return violations;
}

const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
const SCAN_ROOTS = ["engine", "cli", "ops", "scripts"] as const;
const TEST_FILE_RE = /\.(?:test|spec)\.tsx?$/;

/** True when `path` is a shipped production module the ratchet covers. */
export function isRatchetedPath(path: string): boolean {
  if (!SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  if (TEST_FILE_RE.test(path)) return false;
  return SCAN_ROOTS.some((root) => path.startsWith(`${root}/`));
}

/** Count lines the way `wc -l` does: a trailing newline does not add a line. */
export function countLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = 0;
  for (const char of content) {
    if (char === "\n") lines += 1;
  }
  return content.endsWith("\n") ? lines : lines + 1;
}

function trackedProductionFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z", ...SCAN_ROOTS], { encoding: "utf8" });
  return out
    .split("\0")
    .filter((path) => path.length > 0 && isRatchetedPath(path) && existsSync(path))
    .sort();
}

function scan(): FileLineCount[] {
  return trackedProductionFiles().map((path) => ({
    path,
    lines: countLines(readFileSync(path, "utf8")),
  }));
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const quiet = args.has("--quiet");
  const json = args.has("--json");
  const files = scan();
  const report = evaluateFileSizes(files);

  if (json) {
    console.log(JSON.stringify({ ...report, defaultMaxLines: DEFAULT_MAX_LINES }, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  for (const violation of report.violations) {
    if (violation.reason === "new-god-file") {
      console.error(
        `${violation.path}: ${violation.lines} lines exceeds the ${violation.cap}-line default cap. ` +
          `Split it into focused modules (see docs/plan/2026-12-19-god-file-modularization.md) ` +
          `instead of adding a cap here.`,
      );
    } else if (violation.reason === "over-cap") {
      console.error(
        `${violation.path}: ${violation.lines} lines exceeds its ${violation.cap}-line ratchet cap. ` +
          `Shrink the file; raising a cap needs an explicit review of scripts/check-file-size.ts.`,
      );
    } else if (violation.reason === "stale-allowlist") {
      console.error(
        `${violation.path}: ${violation.lines} lines is below the ${DEFAULT_MAX_LINES}-line default cap ` +
          `but still has a ${violation.cap}-line allowlist entry. Delete the stale entry.`,
      );
    } else if (violation.reason === "stale-provisional") {
      console.error(
        `${violation.path}: ${violation.lines} lines no longer needs the ${violation.cap}-line ` +
          `provisional cap (the default cap is ${DEFAULT_MAX_LINES}). Delete the provisional entry.`,
      );
    } else {
      console.error(
        `${violation.path}: allowlisted at ${violation.cap} lines but the file is missing. ` +
          `Delete the stale entry.`,
      );
    }
  }

  if (!report.ok) {
    console.error(`\n${report.violations.length} file-size violation(s).`);
    process.exitCode = 1;
    return;
  }
  if (!quiet) {
    const allowlisted = [...FILE_CAPS.keys()].filter((path) =>
      files.some((file) => file.path === path),
    ).length;
    console.log(
      `file-size ratchet ok (${report.checked} production files, ` +
        `${allowlisted} allowlisted above ${DEFAULT_MAX_LINES} lines)`,
    );
  }
}

if (import.meta.main) main();
