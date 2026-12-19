/**
 * Negative controls for the Phase 0 ratchets:
 *
 *   - `scripts/check-file-size.ts` must still FAIL a new god file, a cap
 *     increase, and a stale allowlist entry. A ratchet that only ever prints
 *     "ok" is decoration.
 *   - `scripts/check-unused-exports.ts` must still FAIL a newly exported
 *     symbol with no production importer, and must not flag imports from
 *     tests, namespace imports, or barrel re-exports (the false-positive
 *     classes that would make the gate unusable).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_LINES,
  countLines,
  evaluateFileSizes,
  isRatchetedPath,
} from "../scripts/check-file-size.js";
import {
  evaluateExports,
  exportedSymbols,
  isProductionModule,
  isReportedModule,
  resolveSpecifier,
} from "../scripts/check-unused-exports.js";

const lines = (path: string, count: number) => ({ path, lines: count });

describe("file-size ratchet", () => {
  it("fails a new file above the default cap", () => {
    const report = evaluateFileSizes(
      [lines("engine/new-god.ts", DEFAULT_MAX_LINES + 1)],
      new Map(),
      new Map(),
    );
    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      {
        path: "engine/new-god.ts",
        lines: DEFAULT_MAX_LINES + 1,
        cap: DEFAULT_MAX_LINES,
        reason: "new-god-file",
      },
    ]);
  });

  it("allows a file exactly at the cap", () => {
    expect(
      evaluateFileSizes([lines("engine/edge.ts", DEFAULT_MAX_LINES)], new Map(), new Map()).ok,
    ).toBe(true);
  });

  it("fails an allowlisted file that grows past its cap", () => {
    const caps = new Map([["engine/program.ts", 10_000]]);
    const report = evaluateFileSizes([lines("engine/program.ts", 10_001)], caps, new Map());
    expect(report.ok).toBe(false);
    expect(report.violations[0]?.reason).toBe("over-cap");
  });

  it("fails a stale allowlist entry below the default cap", () => {
    const caps = new Map([["engine/shrunk.ts", 2_500]]);
    const report = evaluateFileSizes([lines("engine/shrunk.ts", 1_999)], caps, new Map());
    expect(report.ok).toBe(false);
    expect(report.violations[0]?.reason).toBe("stale-allowlist");
  });

  it("fails a missing allowlisted file but ignores a missing provisional file", () => {
    const caps = new Map([["engine/gone.ts", 3_000]]);
    const provisional = new Map([["cli/report.ts", DEFAULT_MAX_LINES]]);
    const report = evaluateFileSizes([], caps, provisional);
    expect(report.violations.map((violation) => violation.reason)).toEqual([
      "missing-allowlisted-file",
    ]);
  });

  it("still enforces a provisional cap once the file exists", () => {
    const provisional = new Map([["cli/report.ts", 2_400]]);
    const report = evaluateFileSizes([lines("cli/report.ts", 2_401)], new Map(), provisional);
    expect(report.violations[0]).toMatchObject({ reason: "over-cap", cap: 2_400 });
  });

  it("counts lines like wc -l and scopes the scan to production modules", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb\n")).toBe(2);
    expect(isRatchetedPath("engine/program.ts")).toBe(true);
    expect(isRatchetedPath("cli/report.tsx")).toBe(true);
    expect(isRatchetedPath("engine/program.test.ts")).toBe(false);
    expect(isRatchetedPath("bench/helpers.ts")).toBe(false);
    expect(isRatchetedPath("cloudflare/workers/api/index.ts")).toBe(false);
  });
});

describe("unused-export audit", () => {
  it("reports an export with no importer and ignores a used one", () => {
    const modules = new Map([
      ["engine/a.ts", "export const used = 1;\nexport const dead = 2;\n"],
      ["engine/b.ts", 'import { used } from "./a.js";\nconsole.log(used);\n'],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.ok).toBe(false);
    expect(report.newUnused.map((symbol) => symbol.name)).toEqual(["dead"]);
  });

  it("does not count test importers as consumers", () => {
    const modules = new Map([
      ["engine/a.ts", "export const dead = 1;\n"],
      ["bench/a.test.ts", 'import { dead } from "../engine/a.js";\nconsole.log(dead);\n'],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.newUnused.map((symbol) => symbol.name)).toEqual(["dead"]);
  });

  it("treats namespace imports and dynamic imports as using every export", () => {
    const modules = new Map([
      ["engine/a.ts", "export const one = 1;\nexport const two = 2;\n"],
      ["engine/b.ts", 'import * as a from "./a.js";\nconsole.log(a.one);\n'],
      ["engine/c.ts", 'const mod = await import("./a.js");\nconsole.log(mod);\n'],
    ]);
    expect(
      evaluateExports(modules, { baseline: new Map(), exclusions: new Map() }).unused,
    ).toHaveLength(0);
  });

  it("counts barrel re-exports as consumers and does not report the re-export itself", () => {
    const modules = new Map([
      ["engine/a.ts", "export const moved = 1;\n"],
      ["engine/barrel.ts", 'export { moved } from "./a.js";\n'],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.unused).toHaveLength(0);
  });

  it("separates value and type exports (types are opt-in)", () => {
    const modules = new Map([
      ["engine/a.ts", "export interface Shape { x: number }\nexport const value = 1;\n"],
    ]);
    const valuesOnly = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(valuesOnly.newUnused.map((symbol) => symbol.name)).toEqual(["value"]);
    const withTypes = evaluateExports(modules, {
      baseline: new Map(),
      exclusions: new Map(),
      includeTypes: true,
    });
    expect(withTypes.newUnused.map((symbol) => symbol.name)).toEqual(["Shape", "value"]);
  });

  it("fails a stale baseline entry and accepts a matching one", () => {
    const modules = new Map([["engine/a.ts", "export const dead = 1;\n"]]);
    const matching = evaluateExports(modules, {
      baseline: new Map([["engine/a.ts::dead", "seed"]]),
      exclusions: new Map(),
    });
    expect(matching.ok).toBe(true);
    const stale = evaluateExports(modules, {
      baseline: new Map([["engine/a.ts::gone", "seed"]]),
      exclusions: new Map(),
    });
    expect(stale.ok).toBe(false);
    expect(stale.staleBaseline).toEqual(["engine/a.ts::gone"]);
  });

  it("excludes the declared surface and fails a stale exclusion", () => {
    const modules = new Map([["engine/services.ts", "export const hub = 1;\n"]]);
    const excluded = evaluateExports(modules, {
      baseline: new Map(),
      exclusions: new Map([["engine/services.ts", "barrel"]]),
    });
    expect(excluded.unused).toHaveLength(0);
    const stale = evaluateExports(modules, {
      baseline: new Map(),
      exclusions: new Map([["engine/missing.ts", "barrel"]]),
    });
    expect(stale.ok).toBe(false);
    expect(stale.staleExclusions).toEqual(["engine/missing.ts"]);
  });

  it("parses declaration and named-export forms without inventing symbols", () => {
    const content = [
      "export const a = 1;",
      "export async function b(): Promise<void> {}",
      "export class C {}",
      "export type D = string;",
      "export interface E { x: number }",
      "const local = 1;",
      "export { local as renamed, type D as D2 };",
      'export { external } from "./other.js";',
    ].join("\n");
    expect(exportedSymbols("engine/forms.ts", content).map((symbol) => symbol.name)).toEqual([
      "a",
      "b",
      "C",
      "D",
      "E",
      "renamed",
      "D2",
    ]);
  });

  it("resolves .js, extensionless, and directory specifiers", () => {
    const known = new Set(["engine/a.ts", "engine/dir/index.ts", "cli/b.tsx"]);
    expect(resolveSpecifier("engine/x.ts", "./a.js", known)).toBe("engine/a.ts");
    expect(resolveSpecifier("engine/x.ts", "./a", known)).toBe("engine/a.ts");
    expect(resolveSpecifier("engine/x.ts", "./dir", known)).toBe("engine/dir/index.ts");
    expect(resolveSpecifier("cli/x.ts", "./b.js", known)).toBe("cli/b.tsx");
    expect(resolveSpecifier("engine/x.ts", "effect", known)).toBeNull();
  });

  it("scopes production and reported modules correctly", () => {
    expect(isProductionModule("engine/a.ts")).toBe(true);
    expect(isProductionModule("engine/a.test.ts")).toBe(false);
    expect(isProductionModule("bench/a.ts")).toBe(false);
    expect(isReportedModule("engine/a.ts")).toBe(true);
    expect(isReportedModule("ops/backtest.ts")).toBe(false);
  });
});
