#!/usr/bin/env bun
/**
 * Import-boundary checker.
 *
 * The layering rules that used to live only as prose in AGENTS.md, enforced
 * mechanically (same pattern as docs-audit / check-toolchain):
 *
 *   - `engine/**` must not import from `cli/`, `ops/`, or `bench/`
 *     (the engine is the bottom layer; entrypoints and tests sit above it)
 *   - only `engine/run-engine.ts` may import `engine/program.ts`
 *     (service implementations must never reach back into the scan loop;
 *     program.ts imports them, not the other way around)
 *   - `cli/`, `ops/`, and `scripts/` must not import from `bench/`
 *     (production code never depends on test code)
 *
 * Static and dynamic relative imports are both scanned (whole-file scan, so
 * multi-line `from "..."` imports count; quoted and template-literal
 * specifiers, `require(...)`, and extensionless specifiers included). Bare
 * package specifiers are out of scope.
 *
 * Limitations (best-effort tripwire, not a proof): import-shaped text inside
 * comments/strings can false-positive (fail-safe direction), and computed
 * specifiers (`import(someVar)`) are invisible. The negative controls in
 * bench/import-boundaries.test.ts pin the rule logic itself.
 *
 * Usage:
 *   bun run scripts/check-import-boundaries.ts          # all violations
 *   bun run scripts/check-import-boundaries.ts --quiet  # violations only
 *
 * Exit code 1 on any violation.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Block comments may sit between the keyword and the specifier
// (`import /* note */ "../cli/x.js"` is valid and must still be caught).
// The comment body is tempered — it cannot cross the first `*/` — otherwise
// backtracking would swallow a following forbidden import into the comment
// match of an earlier import and never surface its specifier.
const IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)(?:\/\*(?:(?!\*\/)[\s\S])*?\*\/\s*)*["'`]([^"'`]+)["'`]/g;

/** Every import/require/dynamic-import specifier in `content`, in order. */
export function specifiersIn(content: string): string[] {
  return [...content.matchAll(IMPORT_RE)].map((m) => m[1] ?? "");
}

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly rule: string;
}

const ENGINE_PROGRAM_IMPORTER = "engine/run-engine.ts";

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(path));
    else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") || entry.name.endsWith(".mts"))
    )
      out.push(path);
  }
  return out.sort();
}

/**
 * The boundary rule a specifier breaks in `file`, or null when it is legal.
 * Exported for the negative-control tests in bench/import-boundaries.test.ts.
 */
export function brokenRule(file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const segments = specifier.split("/");
  const importsProgram = /(^|\/)program(\.js|\.ts)?$/.test(specifier);
  if (importsProgram && file !== ENGINE_PROGRAM_IMPORTER) {
    return "only engine/run-engine.ts may import engine/program.ts";
  }
  if (file.startsWith("engine/")) {
    // Any upward hop into a top-level sibling layer (../cli, ../../ops/x, ../bench).
    const escapesToLayer = segments.some((s) => s === "cli" || s === "ops" || s === "bench");
    return escapesToLayer && segments.includes("..")
      ? "engine must not import from cli/, ops/, or bench/"
      : null;
  }
  return segments.includes("bench") ? "production code must not import from bench/" : null;
}

function checkFile(file: string): Violation[] {
  const content = readFileSync(file, "utf8");
  const violations: Violation[] = [];
  for (const match of content.matchAll(IMPORT_RE)) {
    const specifier = match[1] ?? "";
    const rule = brokenRule(file, specifier);
    if (rule !== null) {
      violations.push({
        file,
        line: content.slice(0, match.index).split("\n").length,
        specifier,
        rule,
      });
    }
  }
  return violations;
}

function main(): void {
  const quiet = process.argv.includes("--quiet");
  const files = ["engine", "cli", "ops", "scripts"].flatMap(tsFiles);
  const violations = files.flatMap(checkFile);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.file}:${v.line}  ${v.specifier}  (${v.rule})`);
    }
    console.error(`\n${violations.length} import-boundary violation(s).`);
    process.exit(1);
  }
  if (!quiet) console.log(`import boundaries ok (${files.length} files scanned)`);
}

if (import.meta.main) main();
