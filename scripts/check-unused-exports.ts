#!/usr/bin/env bun
/**
 * Static unused-export audit for `engine/` and `cli/`.
 *
 * A dead export is a second API nobody asked for: it survives refactors,
 * misleads readers, and grows the contract surface the move-only split has to
 * preserve. This gate finds exported symbols with no production importer.
 *
 * Rules (deliberately conservative — a false "used" costs one dead export, a
 * false "unused" would fail the build):
 *
 *   - imports count from `engine/`, `cli/`, `ops/`, and `scripts/`; tests
 *     (`*.test.ts`, `*.spec.ts`, `bench/`) never count as consumers
 *   - named imports, namespace imports (`import * as ns`), side-effect module
 *     imports, and re-exports (`export { X } from`, `export * from`) are all
 *     import edges
 *   - a namespace import or `export *` marks every export of the target as
 *     used (the static checker cannot see property access)
 *   - entry points and barrels are excluded from the report and listed in
 *     `SURFACE_EXCLUSIONS` with a reason; barrels still contribute import edges
 *   - dead exports present on origin/main are recorded in `BASELINE`; a NEW
 *     unlisted dead export fails, and a baseline entry that becomes used (or
 *     disappears) is stale and also fails — the ledger only shrinks
 *
 * The parser is a regex/line scanner, not a TypeScript program: the repo pins
 * the native TS 7 preview, which ships no compiler API to import. It handles
 * the declaration forms this codebase uses and documents the limits here.
 *
 * Usage:
 *   bun run scripts/check-unused-exports.ts          # human report
 *   bun run scripts/check-unused-exports.ts --quiet  # failures only
 *   bun run scripts/check-unused-exports.ts --json   # machine-readable report
 *
 * Exit code 1 on a new dead export, a stale baseline entry, or an unused
 * surface exclusion.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
const REPORT_ROOTS = ["engine/", "cli/"] as const;
const IMPORT_ROOTS = ["engine/", "cli/", "ops/", "scripts/"] as const;
const TEST_FILE_RE = /\.(?:test|spec)\.tsx?$/;

/**
 * Modules whose exports are a deliberate public surface rather than internal
 * wiring. Each entry needs a reason; an exclusion with no matching file fails
 * as stale.
 */
export const SURFACE_EXCLUSIONS: ReadonlyMap<string, string> = new Map([
  ["engine/index.ts", "process bootstrap entry point"],
  ["engine/run-engine.ts", "engine entry point (loads config + runs the loop)"],
  ["engine/services.ts", "service/type barrel — the Effect Context hub"],
  ["engine/types.ts", "shared type barrel"],
  ["engine/errors.ts", "tagged-error barrel"],
  ["cli/index.ts", "CLI entry point (command registry)"],
]);

/**
 * Dead exports measured on origin/main at fffa185d (2026-12-19) live in
 * `scripts/unused-exports-baseline.json`; each entry is debt to delete during
 * the modularization phases. Regenerate with `--write-baseline` after deleting
 * symbols — never to hide a newly added one.
 *
 * The in-memory baseline is empty so unit tests are hermetic; `main()` loads
 * the checked-in file.
 */
export const BASELINE: ReadonlyMap<string, string> = new Map();

export interface BaselineFile {
  readonly values: ReadonlyArray<string>;
  readonly types: ReadonlyArray<string>;
}

export interface ExportedSymbol {
  readonly module: string;
  readonly name: string;
  readonly line: number;
  readonly kind: "value" | "type";
}

export interface ExportReport {
  readonly ok: boolean;
  readonly unused: ReadonlyArray<ExportedSymbol>;
  readonly newUnused: ReadonlyArray<ExportedSymbol>;
  readonly staleBaseline: ReadonlyArray<string>;
  readonly staleExclusions: ReadonlyArray<string>;
  readonly scanned: number;
  readonly exported: number;
  readonly includeTypes: boolean;
}

/** True when `path` participates in the production import graph. */
export function isProductionModule(path: string): boolean {
  if (!SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  if (TEST_FILE_RE.test(path)) return false;
  return IMPORT_ROOTS.some((root) => path.startsWith(root));
}

/** True when `path` is reported (engine + cli only). */
export function isReportedModule(path: string): boolean {
  return REPORT_ROOTS.some((root) => path.startsWith(root)) && isProductionModule(path);
}

/**
 * Resolve a relative specifier against a known module set, mirroring the
 * NodeNext `.js`-specifier convention used by the import-boundary checker.
 */
export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = normalize(join(dirname(fromFile), specifier));
  const candidates: string[] = [base];
  const jsSuffix = /\.(?:js|jsx|mjs|cjs)$/.exec(base);
  if (jsSuffix !== null) {
    const stem = base.slice(0, -jsSuffix[0].length);
    for (const ext of SOURCE_EXTENSIONS) candidates.push(`${stem}${ext}`);
  }
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.push(`${base}${ext}`, join(base, `index${ext}`));
  }
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function lineAt(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

/** Names in a `{ a, b as c }` specifier block (the `type` modifier is dropped). */
function specifierNames(body: string): string[] {
  const names: string[] = [];
  for (const part of body.split(",")) {
    const cleaned = part.replace(/^\s*type\s+/, "").trim();
    if (cleaned.length === 0) continue;
    const imported = cleaned.split(/\s+as\s+/)[0] ?? cleaned;
    if (imported.length > 0) names.push(imported);
  }
  return names;
}

/** Exported name of one `a` / `a as b` / `type T as U` specifier. */
function exportedSpecifierName(part: string): string | undefined {
  const cleaned = part.replace(/^\s*type\s+/, "").trim();
  if (cleaned.length === 0) return undefined;
  const alias = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(cleaned);
  return alias?.[1] ?? cleaned.split(/\s+/)[0];
}

/** `export const/function/class/interface/type` declarations. */
function declarationSymbols(path: string, content: string): ExportedSymbol[] {
  const declaration =
    /^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(const|let|var|function\*?|class|interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/gm;
  const symbols: ExportedSymbol[] = [];
  for (const match of content.matchAll(declaration)) {
    const keyword = match[1] ?? "";
    const name = match[2];
    if (name === undefined) continue;
    const kind = keyword === "interface" || keyword === "type" ? "type" : "value";
    symbols.push({ module: path, name, line: lineAt(content, match.index), kind });
  }
  return symbols;
}

/** `export { a, b as c }` blocks that are not re-exports. */
function namedExportSymbols(path: string, content: string): ExportedSymbol[] {
  // Block specifiers cannot contain `}`; inspect what follows the closing
  // brace instead of a lookahead, which would backtrack into a later block.
  const named = /^export\s+(type\s+)?\{([^}]*)\}/gm;
  const symbols: ExportedSymbol[] = [];
  for (const match of content.matchAll(named)) {
    const after = content.slice((match.index ?? 0) + match[0].length);
    if (/^\s*from\b/.test(after)) continue;
    const blockIsType = (match[1] ?? "").length > 0;
    const line = lineAt(content, match.index);
    for (const part of (match[2] ?? "").split(",")) {
      const explicitType = /^\s*type\s+/.test(part);
      const name = exportedSpecifierName(part);
      if (name === undefined) continue;
      const kind = blockIsType || explicitType ? "type" : "value";
      symbols.push({ module: path, name, line, kind });
    }
  }
  return symbols;
}

/** Exported symbols declared by a module (re-exports excluded — they are edges). */
export function exportedSymbols(path: string, content: string): ExportedSymbol[] {
  return [...declarationSymbols(path, content), ...namedExportSymbols(path, content)];
}

interface ImportEdge {
  readonly from: string;
  readonly to: string;
  readonly names: ReadonlySet<string>;
  readonly all: boolean;
}

function targetOf(from: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  return resolveSpecifier(from, specifier, known) ?? undefined;
}

function edge(
  from: string,
  to: string | undefined,
  names: Iterable<string>,
  all: boolean,
): ImportEdge | undefined {
  return to === undefined ? undefined : { from, to, names: new Set(names), all };
}

function compact(edges: ReadonlyArray<ImportEdge | undefined>): ImportEdge[] {
  return edges.filter((candidate): candidate is ImportEdge => candidate !== undefined);
}

/** `import { a } from "x"` / `import type { T } from "x"` / namespace imports. */
function namedImportEdges(path: string, content: string, known: ReadonlySet<string>): ImportEdge[] {
  const pattern = /\bimport\s+(?:type\s+)?([\s\S]*?)\bfrom\s+["']([^"']+)["']/g;
  const edges: Array<ImportEdge | undefined> = [];
  for (const match of content.matchAll(pattern)) {
    const clause = match[1] ?? "";
    const braces = /\{([\s\S]*?)\}/.exec(clause);
    const all = /\*\s+as\s+[A-Za-z_$][\w$]*/.test(clause) || braces === null;
    edges.push(
      edge(path, targetOf(path, match[2] ?? "", known), specifierNames(braces?.[1] ?? ""), all),
    );
  }
  return compact(edges);
}

/** `import "./x.js"` — a side-effect module load. */
function sideEffectEdges(path: string, content: string, known: ReadonlySet<string>): ImportEdge[] {
  const pattern = /\bimport\s+["']([^"']+)["']/g;
  return compact(
    [...content.matchAll(pattern)].map((match) =>
      edge(path, targetOf(path, match[1] ?? "", known), [], true),
    ),
  );
}

/** `export { a } from "x"` / `export type { T } from "x"`. */
function namedReExportEdges(
  path: string,
  content: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const pattern = /^export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm;
  return compact(
    [...content.matchAll(pattern)].map((match) =>
      edge(path, targetOf(path, match[2] ?? "", known), specifierNames(match[1] ?? ""), false),
    ),
  );
}

/** `export * from "x"` / `export * as ns from "x"`. */
function starReExportEdges(
  path: string,
  content: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const pattern = /^export\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s*["']([^"']+)["']/gm;
  return compact(
    [...content.matchAll(pattern)].map((match) =>
      edge(path, targetOf(path, match[1] ?? "", known), [], true),
    ),
  );
}

/** `import("./x.js")` — the checker cannot see which members are read. */
function dynamicImportEdges(
  path: string,
  content: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const pattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  return compact(
    [...content.matchAll(pattern)].map((match) =>
      edge(path, targetOf(path, match[1] ?? "", known), [], true),
    ),
  );
}

/**
 * Every production import/re-export edge in `content`. `all` is true for
 * namespace imports, side-effect imports, `export *`, and dynamic imports:
 * the checker cannot statically see which members are read.
 */
export function importEdges(
  path: string,
  content: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  return [
    ...namedImportEdges(path, content, known),
    ...sideEffectEdges(path, content, known),
    ...namedReExportEdges(path, content, known),
    ...starReExportEdges(path, content, known),
    ...dynamicImportEdges(path, content, known),
  ];
}

function collectEdges(
  modules: ReadonlyMap<string, string>,
  known: ReadonlySet<string>,
): ImportEdge[] {
  return [...modules]
    .filter(([path]) => isProductionModule(path))
    .flatMap(([path, content]) => importEdges(path, content, known));
}

function collectExports(modules: ReadonlyMap<string, string>): Map<string, ExportedSymbol[]> {
  const byModule = new Map<string, ExportedSymbol[]>();
  for (const [path, content] of modules) {
    if (isProductionModule(path)) byModule.set(path, exportedSymbols(path, content));
  }
  return byModule;
}

function usedKeys(
  edges: ReadonlyArray<ImportEdge>,
  exportsByModule: ReadonlyMap<string, ExportedSymbol[]>,
): Set<string> {
  const used = new Set<string>();
  for (const importEdge of edges) {
    for (const symbol of exportsByModule.get(importEdge.to) ?? []) {
      if (importEdge.all || importEdge.names.has(symbol.name)) {
        used.add(`${importEdge.to}::${symbol.name}`);
      }
    }
  }
  return used;
}

function unusedExports(
  exportsByModule: ReadonlyMap<string, ExportedSymbol[]>,
  used: ReadonlySet<string>,
  exclusions: ReadonlyMap<string, string>,
): ExportedSymbol[] {
  const unused: ExportedSymbol[] = [];
  for (const [path, symbols] of exportsByModule) {
    if (!isReportedModule(path) || exclusions.has(path)) continue;
    for (const symbol of symbols) {
      if (!used.has(`${path}::${symbol.name}`)) unused.push(symbol);
    }
  }
  return unused.sort((a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name));
}

function mergedBaseline(
  values: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, string>,
  includeTypes: boolean,
): ReadonlyMap<string, string> {
  if (!includeTypes) return values;
  const merged = new Map(values);
  for (const [key, reason] of types) merged.set(key, reason);
  return merged;
}

/** Pure audit: same inputs, same report. */
export function evaluateExports(
  modules: ReadonlyMap<string, string>,
  options: {
    readonly baseline?: ReadonlyMap<string, string>;
    readonly baselineTypes?: ReadonlyMap<string, string>;
    readonly exclusions?: ReadonlyMap<string, string>;
    readonly includeTypes?: boolean;
  } = {},
): ExportReport {
  const exclusions = options.exclusions ?? SURFACE_EXCLUSIONS;
  const includeTypes = options.includeTypes ?? false;
  const baseline = mergedBaseline(
    options.baseline ?? BASELINE,
    options.baselineTypes ?? BASELINE,
    includeTypes,
  );

  const known = new Set(modules.keys());
  const exportsByModule = collectExports(modules);
  const used = usedKeys(collectEdges(modules, known), exportsByModule);
  const unused = unusedExports(exportsByModule, used, exclusions);
  const audited = includeTypes ? unused : unused.filter((symbol) => symbol.kind === "value");
  const newUnused = audited.filter((symbol) => !baseline.has(`${symbol.module}::${symbol.name}`));
  const unusedKeys = new Set(audited.map((symbol) => `${symbol.module}::${symbol.name}`));
  const staleBaseline = [...baseline.keys()].filter((key) => !unusedKeys.has(key)).sort();
  const staleExclusions = [...exclusions.keys()].filter((path) => !known.has(path)).sort();

  return {
    ok: newUnused.length === 0 && staleBaseline.length === 0 && staleExclusions.length === 0,
    unused,
    newUnused,
    staleBaseline,
    staleExclusions,
    scanned: [...modules.keys()].filter(isProductionModule).length,
    exported: [...exportsByModule.values()].reduce((sum, list) => sum + list.length, 0),
    includeTypes,
  };
}

const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), "unused-exports-baseline.json");

interface LoadedBaseline {
  readonly values: ReadonlyMap<string, string>;
  readonly types: ReadonlyMap<string, string>;
}

/** Load the checked-in debt ledger; a missing file means an empty baseline. */
export function loadBaseline(path: string = BASELINE_PATH): LoadedBaseline {
  if (!existsSync(path)) return { values: new Map(), types: new Map() };
  // SAFETY: the baseline is a generated, checked-in JSON file with two string
  // arrays; anything else is a corrupt ledger and should fail loudly below.
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<BaselineFile>;
  const toMap = (keys: ReadonlyArray<string> | undefined) =>
    new Map((keys ?? []).map((key) => [key, "measured dead export (origin/main)"]));
  return { values: toMap(raw.values), types: toMap(raw.types) };
}

function writeBaseline(report: ExportReport): void {
  const values = report.unused.filter((symbol) => symbol.kind === "value");
  const types = report.unused.filter((symbol) => symbol.kind === "type");
  const file: BaselineFile = {
    values: values.map((symbol) => `${symbol.module}::${symbol.name}`),
    types: types.map((symbol) => `${symbol.module}::${symbol.name}`),
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(file, null, 2)}\n`);
  console.log(
    `wrote ${BASELINE_PATH} (${file.values.length} value seeds, ${file.types.length} type seeds)`,
  );
}

function trackedModules(): Map<string, string> {
  const out = execFileSync("git", ["ls-files", "-z", ...IMPORT_ROOTS], { encoding: "utf8" });
  const modules = new Map<string, string>();
  for (const path of out.split("\0")) {
    if (path.length === 0 || !isProductionModule(path) || !existsSync(path)) continue;
    modules.set(path, readFileSync(path, "utf8"));
  }
  return modules;
}

function reportFailures(report: ExportReport): void {
  for (const symbol of report.newUnused) {
    console.error(
      `${symbol.module}:${symbol.line}  exported ${symbol.kind} "${symbol.name}" has no production importer. ` +
        `Delete it (or make it module-private); adding it to the baseline needs a review of this gate.`,
    );
  }
  for (const key of report.staleBaseline) {
    console.error(`stale baseline entry (${key}): now used or deleted — drop the entry.`);
  }
  for (const path of report.staleExclusions) {
    console.error(`stale surface exclusion (${path}): file no longer exists — drop the exclusion.`);
  }
}

function failureSummary(report: ExportReport): string {
  return (
    `\n${report.newUnused.length} new dead export(s), ${report.staleBaseline.length} stale ` +
    `baseline entr${report.staleBaseline.length === 1 ? "y" : "ies"}, ` +
    `${report.staleExclusions.length} stale exclusion(s).`
  );
}

function reportSuccess(report: ExportReport): void {
  const audited = report.includeTypes
    ? report.unused.length
    : report.unused.filter((symbol) => symbol.kind === "value").length;
  console.log(
    `unused-export audit ok (${report.scanned} modules, ${report.exported} exports, ` +
      `${audited} baseline dead ${report.includeTypes ? "exports" : "value exports"})`,
  );
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const includeTypes = args.has("--include-types");
  const baseline = loadBaseline();
  const report = evaluateExports(trackedModules(), {
    baseline: baseline.values,
    baselineTypes: baseline.types,
    includeTypes,
  });
  if (args.has("--write-baseline")) {
    writeBaseline(report);
    return;
  }
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  reportFailures(report);
  if (!report.ok) {
    console.error(failureSummary(report));
    process.exitCode = 1;
    return;
  }
  if (!args.has("--quiet")) reportSuccess(report);
}

if (import.meta.main) main();
