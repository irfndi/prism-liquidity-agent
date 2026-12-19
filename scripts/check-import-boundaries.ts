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
 *   - `engine/`, `cli/`, and `ops/` must be free of static import cycles
 *     (type-only imports included: they still couple module graphs and bloom
 *     into runtime cycles when a value import is added later)
 *
 * Static and dynamic relative imports are both scanned (whole-file scan, so
 * multi-line `from "..."` imports count; quoted and template-literal
 * specifiers, `require(...)`, and extensionless specifiers included). Bare
 * package specifiers are out of scope.
 *
 * Limitations (best-effort tripwire, not a proof): import-shaped text inside
 * comments/strings can false-positive (fail-safe direction), and computed
 * specifiers (`import(someVar)`) are invisible. The negative controls in
 * bench/import-boundaries.test.ts pin the rule + cycle logic itself.
 *
 * Usage:
 *   bun run scripts/check-import-boundaries.ts          # all violations
 *   bun run scripts/check-import-boundaries.ts --quiet  # violations only
 *
 * Exit code 1 on any violation or cycle.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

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
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts"] as const;

/**
 * Cycles that cannot be removed in this change because an endpoint is owned by
 * an open PR. Key = the FULL SCC membership (sorted, de-duplicated member
 * paths joined by "|") — never a representative cycle path, so a module that
 * joins an allowlisted component produces a different key and fails the check.
 * This is a temporary, explicitly reviewed exception: a stale entry FAILS the
 * check (the cycle is gone, so the allowlist must be deleted), and every
 * entry must name the owning PR plus the follow-up.
 */
const ALLOWED_CYCLES = new Map<string, string>([
  [
    "engine/adapter-retry.ts|engine/config-service.ts|engine/config-toml.ts|" +
      "engine/copy-trading-signals.ts|engine/db-config.ts|engine/db-service.ts|" +
      "engine/dexscreener-service.ts|engine/errors.ts|engine/gecko-terminal-service.ts|" +
      "engine/orca-market-service.ts|engine/raydium-market-service.ts|engine/services.ts|" +
      "engine/strategy-service.ts|engine/systemone-contract.ts|engine/systemone-gate.ts|" +
      "engine/systemone-models.ts|engine/systemone-service.ts",
    "type-only services.ts hub: every edge OUT of services.ts is `import type` " +
      "(pool-stat / service-result shapes it re-exports), so there is no runtime cycle. " +
      "Follow-up: move those shapes into types.ts and drop the hub imports. PR #515 owns " +
      "the db-service HarnessPositionSnapshot edge. The key is the FULL component, so a " +
      "module joining or leaving the hub fails this check instead of slipping through.",
  ],
]);

/**
 * Sorted, de-duplicated SCC membership joined by "|": the allowlist identity.
 * Keying on the FULL component (never a representative path) is what stops a
 * new module from joining an allowlisted component unnoticed — any membership
 * change produces a different key.
 */
export function cycleKey(members: ReadonlyArray<string>): string {
  return [...new Set(members)].sort().join("|");
}

/** The allowlist reason for `cycle`, or undefined when it is not allowlisted. */
export function allowedCycleReason(
  cycle: ImportCycle,
  allowed: ReadonlyMap<string, string> = ALLOWED_CYCLES,
): string | undefined {
  return allowed.get(cycleKey(cycle.members));
}

/**
 * Allowlist keys with no current matching component. Computed even when the
 * tree has no cycles at all, so deleting the last cycle still fails until its
 * allowlist entry is deleted (the stale-entry guarantee).
 */
export function staleAllowedKeys(
  cycles: ReadonlyArray<ImportCycle>,
  allowed: ReadonlyMap<string, string> = ALLOWED_CYCLES,
): string[] {
  const activeKeys = new Set(cycles.map((cycle) => cycleKey(cycle.members)));
  return [...allowed.keys()].filter((key) => !activeKeys.has(key));
}

function isSourceFile(path: string): boolean {
  return SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(path));
    else if (entry.isFile() && isSourceFile(entry.name)) out.push(path);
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

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a relative specifier against the source tree, mirroring TypeScript's
 * NodeNext/`.js`-specifier convention: `./x.js` may name `x.ts`, and a
 * directory specifier may name its `index.ts`. Returns null for bare packages,
 * unreadable specifiers, and targets outside the scanned tree.
 */
export function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = normalize(join(dirname(fromFile), specifier));
  const candidates = new Set<string>([base]);
  const jsSuffix = /\.(?:js|jsx|mjs|cjs)$/.exec(base);
  if (jsSuffix !== null) {
    const stem = base.slice(0, -jsSuffix[0].length);
    for (const ext of SOURCE_EXTENSIONS) candidates.add(`${stem}${ext}`);
  }
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.add(`${base}${ext}`);
    candidates.add(join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * One cyclic strongly-connected component. `members` (sorted) is the
 * allowlist identity; `path` is a closed walk used only for diagnostics and
 * may visit only a subset of the component.
 */
export interface ImportCycle {
  readonly members: ReadonlyArray<string>;
  readonly path: ReadonlyArray<string>;
}

function graphOf(files: ReadonlyArray<string>): Map<string, string[]> {
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const targets: string[] = [];
    for (const specifier of specifiersIn(readFileSync(file, "utf8"))) {
      const target = resolveRelativeImport(file, specifier);
      if (target !== null && known.has(target)) targets.push(target);
    }
    graph.set(file, targets);
  }
  return graph;
}

function representativeCycle(
  component: ReadonlySet<string>,
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> {
  // Every node in a strongly-connected component has an outgoing edge inside
  // the component, so walking one such edge per node must revisit a node.
  const position = new Map<string, number>();
  const path: string[] = [];
  let current = [...component].sort()[0] ?? "";
  while (!position.has(current)) {
    position.set(current, path.length);
    path.push(current);
    const next = (graph.get(current) ?? []).find((candidate) => component.has(candidate));
    if (next === undefined) return [...component].sort();
    current = next;
  }
  return [...path.slice(position.get(current) ?? 0), current];
}

/**
 * Static cycles across `files` (Tarjan SCCs; a component >1 is cyclic, and a
 * self-import is the size-1 case). Exported for the negative-control tests.
 */
interface TarjanState {
  index: number;
  readonly indices: Map<string, number>;
  readonly lowLink: Map<string, number>;
  readonly stack: string[];
  readonly onStack: Set<string>;
  readonly components: Array<Set<string>>;
}

function popComponent(node: string, state: TarjanState): Set<string> {
  const component = new Set<string>();
  let member = "";
  do {
    member = state.stack.pop() ?? "";
    state.onStack.delete(member);
    component.add(member);
  } while (member !== node);
  return component;
}

function visitNeighbor(
  node: string,
  next: string,
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
  state: TarjanState,
): void {
  const low = state.lowLink.get(node) ?? 0;
  if (!state.indices.has(next)) {
    visitNode(next, graph, state);
    state.lowLink.set(node, Math.min(low, state.lowLink.get(next) ?? 0));
    return;
  }
  if (state.onStack.has(next)) {
    state.lowLink.set(node, Math.min(low, state.indices.get(next) ?? 0));
  }
}

function visitNode(
  node: string,
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
  state: TarjanState,
): void {
  state.indices.set(node, state.index);
  state.lowLink.set(node, state.index);
  state.index += 1;
  state.stack.push(node);
  state.onStack.add(node);
  for (const next of graph.get(node) ?? []) visitNeighbor(node, next, graph, state);
  if (state.lowLink.get(node) !== state.indices.get(node)) return;
  const component = popComponent(node, state);
  if (component.size > 1 || (graph.get(node) ?? []).includes(node)) {
    state.components.push(component);
  }
}

export function findImportCycles(files: ReadonlyArray<string>): ImportCycle[] {
  const graph = graphOf(files);
  const state: TarjanState = {
    index: 0,
    indices: new Map(),
    lowLink: new Map(),
    stack: [],
    onStack: new Set(),
    components: [],
  };
  for (const file of files) {
    if (!state.indices.has(file)) visitNode(file, graph, state);
  }
  return state.components
    .map((component) => ({
      members: [...component].sort(),
      path: representativeCycle(component, graph),
    }))
    .sort((a, b) => cycleKey(a.members).localeCompare(cycleKey(b.members)));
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

function reportViolations(violations: ReadonlyArray<Violation>): boolean {
  if (violations.length === 0) return false;
  for (const v of violations) {
    console.error(`${v.file}:${v.line}  ${v.specifier}  (${v.rule})`);
  }
  console.error(`\n${violations.length} import-boundary violation(s).`);
  return true;
}

function reportCycles(cycles: ReadonlyArray<ImportCycle>, quiet: boolean): boolean {
  let failed = false;
  // Stale entries are checked even when no cycles remain: removing the last
  // cycle must fail until its allowlist entry is deleted.
  for (const key of staleAllowedKeys(cycles)) {
    console.error(`stale allowed cycle (${key}): no longer exists — delete the allowlist entry.`);
    failed = true;
  }
  for (const cycle of cycles) {
    const reason = allowedCycleReason(cycle);
    if (reason !== undefined) {
      if (!quiet) console.log(`cycle (allowed): ${cycle.path.join(" -> ")}\n  ${reason}`);
      continue;
    }
    console.error(`cycle: ${cycle.path.join(" -> ")}`);
    if (cycle.members.length > new Set(cycle.path).size) {
      console.error(`  component members: ${cycle.members.join(", ")}`);
    }
    failed = true;
  }
  if (failed) console.error(`\ncircular dependency cycle(s) found.`);
  return failed;
}

function main(): void {
  const quiet = process.argv.includes("--quiet");
  const files = ["engine", "cli", "ops", "scripts"].flatMap(tsFiles);
  // scripts/ participates in the boundary rules but is build tooling, not a
  // runtime layer: cycle detection covers the engine + entrypoint graph only.
  const cycleFiles = files.filter((file) =>
    ["engine/", "cli/", "ops/"].some((prefix) => file.startsWith(prefix)),
  );
  const boundaryFailed = reportViolations(files.flatMap(checkFile));
  const cycleFailed = reportCycles(findImportCycles(cycleFiles), quiet);
  if (boundaryFailed || cycleFailed) process.exit(1);
  if (!quiet)
    console.log(`import boundaries ok (${files.length} files scanned, no disallowed cycles)`);
}

if (import.meta.main) main();
