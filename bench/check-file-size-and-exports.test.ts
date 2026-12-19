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
  codeOnly,
  evaluateExports,
  exportedSymbols,
  isProductionModule,
  isReportedModule,
  resolveSpecifier,
} from "../scripts/check-unused-exports.js";
import { manifestVersion, syncSkillVersion } from "../scripts/sync-skill-version.js";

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

  it("fails a provisional entry whose file now fits the default cap", () => {
    const provisional = new Map([["cli/report.ts", 2_400]]);
    for (const count of [DEFAULT_MAX_LINES, DEFAULT_MAX_LINES - 1]) {
      const report = evaluateFileSizes([lines("cli/report.ts", count)], new Map(), provisional);
      expect(report.ok).toBe(false);
      expect(report.violations).toEqual([
        { path: "cli/report.ts", lines: count, cap: 2_400, reason: "stale-provisional" },
      ]);
    }
    // Between the default cap and the provisional cap the exception is live.
    expect(
      evaluateFileSizes([lines("cli/report.ts", DEFAULT_MAX_LINES + 1)], new Map(), provisional).ok,
    ).toBe(true);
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

  it("ignores declarations and imports written inside comments or strings", () => {
    const content = [
      "/**",
      " * export const fromComment = 1;",
      " */",
      "// export const fromLineComment = 1;",
      "const help = `",
      "export const fromTemplate = 1;",
      "`;",
      'const quoted = "export const fromString = 1;";',
      "const pattern = /\\bimport\\s+[\"']/;",
      "export const real = 1;",
    ].join("\n");
    expect(exportedSymbols("engine/lookalike.ts", content).map((symbol) => symbol.name)).toEqual([
      "real",
    ]);
    expect(codeOnly('const x = "export const y";').includes("export")).toBe(false);
  });

  it("keeps comments out of named import, re-export, and local export specifiers", () => {
    const modules = new Map([
      ["engine/a.ts", "export const real = 1;\n"],
      [
        "engine/b.ts",
        [
          "import {",
          "  /* required for the side effect */ real,",
          '} from "./a.js";',
          "console.log(real);",
        ].join("\n"),
      ],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.unused).toHaveLength(0);
    expect(report.ok).toBe(true);

    const local = ["const internal = 1;", "export { /* reason */ internal as renamed };"].join(
      "\n",
    );
    expect(exportedSymbols("engine/c.ts", local).map((symbol) => symbol.name)).toEqual(["renamed"]);
  });

  it("does not let a side-effect import swallow the next import declaration", () => {
    const modules = new Map([
      ["engine/a.ts", "export const real = 1;\n"],
      [
        "engine/b.ts",
        [
          'import "./init.js";',
          "const options = {};",
          'import { real } from "./a.js";',
          "console.log(options, real);",
        ].join("\n"),
      ],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.newUnused).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("treats a commented multiline re-export as an edge, not a symbol", () => {
    const modules = new Map([
      ["engine/a.ts", "export const moved = 1;\n"],
      [
        "engine/barrel.ts",
        ["export {", "  /* keep this comment */ moved,", '} from "./a.js";'].join("\n"),
      ],
    ]);
    const report = evaluateExports(modules, { baseline: new Map(), exclusions: new Map() });
    expect(report.unused).toHaveLength(0);
    expect(exportedSymbols("engine/barrel.ts", modules.get("engine/barrel.ts") ?? "")).toEqual([]);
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

describe("skill version sync", () => {
  const skill = [
    "---",
    "name: prism",
    'version: "0.7.3"',
    "description: >",
    "  Operate Prism.",
    "---",
    "",
    "# Prism",
  ].join("\n");

  it("rewrites only the frontmatter version and is idempotent", () => {
    const synced = syncSkillVersion(skill, "0.8.0");
    expect(synced).toBeTypeOf("string");
    expect(synced).toContain('version: "0.8.0"');
    expect(synced).not.toContain('version: "0.7.3"');
    expect(synced?.replace('version: "0.8.0"', 'version: "0.7.3"')).toBe(skill);
    expect(syncSkillVersion(synced ?? "", "0.8.0")).toBe(synced);
  });

  it("refuses a skill without a versioned frontmatter", () => {
    expect(syncSkillVersion("# Prism\n", "0.8.0")).toBeUndefined();
    expect(syncSkillVersion("---\nname: prism\n---\n", "0.8.0")).toBeUndefined();
  });

  it("validates the package manifest version", () => {
    expect(manifestVersion({ version: "1.2.3" })).toBe("1.2.3");
    expect(() => manifestVersion({ version: "" })).toThrow(/non-empty string version/);
    expect(() => manifestVersion({})).toThrow(/non-empty string version/);
  });
});
