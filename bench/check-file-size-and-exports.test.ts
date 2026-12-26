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
 *   - the lexer must not let a division, a regex literal, JSX text, or a long
 *     comment hide (or invent) an export: each case below is a review finding
 *     reduced to one module pair.
 *   - the secret-scan allowlist must suppress captured public mints by VALUE,
 *     never by making the fixture file invisible to the scanner, and the CI
 *     history scan must keep `-m` so merge-conflict secrets stay scannable.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { BlacklistLive } from "../engine/blacklist-service.js";
import { BlacklistError } from "../engine/errors.js";
import { BlacklistService } from "../engine/services.js";
import {
  type CliModule,
  assertSafetyScreenWiring,
  registeredCommands,
  registeredMcpTools,
  stubCommands,
} from "../evals/agent-surface.eval.js";
import {
  DEFAULT_MAX_LINES,
  countLines,
  evaluateFileSizes,
  isRatchetedPath,
} from "../scripts/check-file-size.js";
import {
  auditOk,
  baseGuardError,
  codeOnly,
  evaluateExports,
  exportedSymbols,
  isProductionModule,
  isReportedModule,
  ledgerGrowth,
  nextBaseline,
  resolveBaseGrowth,
  resolveSpecifier,
} from "../scripts/check-unused-exports.js";
import { manifestVersion, syncSkillVersion } from "../scripts/sync-skill-version.js";

const lines = (path: string, count: number) => ({ path, lines: count });

/** Repository text files under `dir`, with build output and deps excluded. */
function repositoryTextFiles(root: URL, dir: string): string[] {
  const textFile =
    /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|mdx|toml|ya?ml|sh|bash|zsh|ps1|py|rs|lean|tla|cfg|txt)$/;
  const skipped = new Set(["node_modules", "dist", "target", ".lake", "tmp", ".git"]);
  return readdirSync(new URL(`${dir}/`, root), { recursive: true, encoding: "utf8" })
    .filter((name) => textFile.test(name))
    .filter((name) => !name.split("/").some((part) => skipped.has(part)))
    .map((name) => join(dir, name));
}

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

  it("fails an allowlist entry at exactly the default cap", () => {
    // At the boundary the entry is already redundant, and keeping it would let
    // the file regrow past 2,000 lines with CI green.
    const caps = new Map([["engine/services.ts", 2_353]]);
    const report = evaluateFileSizes(
      [lines("engine/services.ts", DEFAULT_MAX_LINES)],
      caps,
      new Map(),
    );
    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      {
        path: "engine/services.ts",
        lines: DEFAULT_MAX_LINES,
        cap: 2_353,
        reason: "stale-allowlist",
      },
    ]);
    // One line over the default cap is a live exception again.
    expect(
      evaluateFileSizes([lines("engine/services.ts", DEFAULT_MAX_LINES + 1)], caps, new Map()).ok,
    ).toBe(true);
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
  /** `module::name` for every dead export in the fixture modules. */
  const unusedNames = (modules: ReadonlyArray<readonly [string, string]>): string[] =>
    evaluateExports(new Map(modules), { baseline: new Map(), exclusions: new Map() }).unused.map(
      (symbol) => `${symbol.module}::${symbol.name}`,
    );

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

  it("tracks a default export as the exported name `default`", () => {
    // Codex P2 #2: `export default function` was invisible to the audit, so a
    // dead default export bypassed the ratchet entirely.
    expect(exportedSymbols("engine/d.ts", "export default function dead() {}")).toEqual([
      { module: "engine/d.ts", name: "default", line: 1, kind: "value" },
    ]);
    expect(exportedSymbols("engine/d.ts", "export default class Dead {}")).toEqual([
      { module: "engine/d.ts", name: "default", line: 1, kind: "value" },
    ]);
    expect(exportedSymbols("engine/d.ts", "const value = 1;\nexport default value;")).toEqual([
      { module: "engine/d.ts", name: "default", line: 2, kind: "value" },
    ]);
    // The local name is not importable, so it must not become a symbol.
    expect(
      exportedSymbols("engine/d.ts", "export default function dead() {}").map(
        (symbol) => symbol.name,
      ),
    ).not.toContain("dead");
    // A default export nobody imports is dead.
    expect(unusedNames([["engine/d.ts", "export default function dead() {}"]])).toEqual([
      "engine/d.ts::default",
    ]);
    // `import X from` reads exactly the default export…
    expect(
      unusedNames([
        ["engine/d.ts", "export default function live() {}"],
        ["engine/u.ts", 'import alive from "./d.js";\nconsole.log(alive);'],
      ]),
    ).toEqual([]);
    // …and so does `export { default as X } from`.
    expect(
      unusedNames([
        ["engine/d.ts", "export default function live() {}"],
        ["engine/barrel.ts", 'export { default as live } from "./d.js";'],
      ]),
    ).toEqual([]);
    // A default import must not credit the target's NAMED exports.
    expect(
      unusedNames([
        ["engine/d.ts", "export default 1;\nexport const named = 2;"],
        ["engine/u.ts", 'import alive from "./d.js";\nconsole.log(alive);'],
      ]),
    ).toEqual(["engine/d.ts::named"]);
  });

  it("ignores a default export written inside a comment or string", () => {
    const content = [
      "// export default function ghost() {}",
      'const text = "export default function phantom() {}";',
      "export default function real() {}",
    ].join("\n");
    expect(exportedSymbols("engine/d.ts", content)).toEqual([
      { module: "engine/d.ts", name: "default", line: 3, kind: "value" },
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

  it("prefers a file over a directory index for an extensionless specifier", () => {
    // tsc and Bun both pick `part.tsx`; crediting `part/index.ts` instead marks
    // the real export unused.
    const known = new Set(["engine/part.tsx", "engine/part/index.ts"]);
    expect(resolveSpecifier("engine/x.ts", "./part", known)).toBe("engine/part.tsx");
    const modules = new Map([
      ["engine/part.tsx", "export const live = 1;\n"],
      ["engine/part/index.ts", "export const other = 1;\n"],
      ["engine/use.ts", 'import { live } from "./part";\nconsole.log(live);\n'],
    ]);
    expect(evaluateExports(modules, { baseline: new Map(), exclusions: new Map() }).unused).toEqual(
      [expect.objectContaining({ module: "engine/part/index.ts", name: "other" })],
    );
  });

  it("scopes production and reported modules correctly", () => {
    expect(isProductionModule("engine/a.ts")).toBe(true);
    expect(isProductionModule("engine/a.test.ts")).toBe(false);
    expect(isProductionModule("bench/a.ts")).toBe(false);
    expect(isReportedModule("engine/a.ts")).toBe(true);
    expect(isReportedModule("ops/backtest.ts")).toBe(false);
  });
});

/**
 * Lexer findings from review: each test is the smallest program that used to
 * hide (or fabricate) an export, so a future "simplification" of the lexer
 * fails here instead of silently disabling the gate.
 */
describe("unused-export lexer context", () => {
  const unusedNames = (modules: ReadonlyArray<readonly [string, string]>): string[] =>
    evaluateExports(new Map(modules), { baseline: new Map(), exclusions: new Map() }).unused.map(
      (symbol) => `${symbol.module}::${symbol.name}`,
    );

  it("keeps an import after an identifier named `of` used as a divisor", () => {
    // `of` is in the keyword list for `for..of`, but here it is a variable and
    // the slash is division: treating `./a.js` as a regex body dropped the edge.
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", ["const of = 2;", 'void (of / (await import("./a.js")).value);'].join("\n")],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("recognizes a regex literal after a control-flow header", () => {
    // After `if (ready)` the slash starts a regex, so the quote inside it is
    // not a string opener that would mask the next line's export.
    const content = ['if (ready) /["]/.test(text);', "export const real = 1;"].join("\n");
    expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual(["real"]);
    expect(codeOnly(content).includes("export const real")).toBe(true);
  });

  it("keeps a division after a call's closing paren", () => {
    const content = ["const half = total() / 2;", "export const real = 1;"].join("\n");
    expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual(["real"]);
  });

  it("recognizes a regex literal after the `in` operator", () => {
    // `in` is an operator, so the quote inside the regex must not open a
    // string that hides the next line's export.
    const content = ['const present = "x" in /["]/.test(text);', "export const real = 1;"].join(
      "\n",
    );
    expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual(["real"]);
  });

  it("recognizes a regex literal after the `for…of` separator", () => {
    for (const header of ["for", "for await"]) {
      const content = [
        `${header} (const char of /["]/.exec(text) ?? []) {`,
        "  void char;",
        "}",
        "export const real = 1;",
      ].join("\n");
      expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual([
        "real",
      ]);
    }
  });

  it("keeps comments out of the slash-classification token history", () => {
    // #discussion_r4989540032: a comment between `await` and `(` left BOTH
    // token slots as `await`, so the `for` header disappeared, `of` read as a
    // variable, and the quote in `/["]/` opened a string that hid the export.
    for (const header of ["for await /* note */", "for await /* multi\n line */"]) {
      const content = [
        `${header} (const char of /["]/.exec(text) ?? []) {`,
        "  void char;",
        "}",
        "export const real = 1;",
      ].join("\n");
      expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual([
        "real",
      ]);
    }
    // The raw-source lookback had the same trivia problem: `obj. <comment> in`
    // is member access, so `/` divides and the import path's slash cannot be
    // mistaken for a regex terminator that swallows the edge.
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      [
        "engine/b.ts",
        [
          "const obj = { in: 2 };",
          'const ratio = obj. /* note */ in / (await import("./a.js")).value;',
          "console.log(ratio);",
        ].join("\n"),
      ],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("reads a top-level export and import after a trailing-dot number", () => {
    // `1.` is a decimal point, not member access; the next statement is code.
    expect(
      exportedSymbols("engine/a.ts", ["const n = 1.", "export const real = 1;"].join("\n")),
    ).toEqual([{ module: "engine/a.ts", name: "real", line: 2, kind: "value" }]);
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'const n = 1.\nimport { value } from "./a.js";\nconsole.log(n, value);\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("does not treat a `$import` call as a module import", () => {
    // `$` is not a regex word character, so `\bimport\b` matched inside
    // `$import` and credited every export of the target module.
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'const $import = () => 1;\n$import("./a.js");\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual(["engine/a.ts::value"]);
  });

  it("keeps a namespace import whose binding is named `from`", () => {
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'import * as from from "./a.js";\nconsole.log(from.value);\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("credits a dynamic import with an options argument", () => {
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      [
        "engine/b.ts",
        'const mod = await import("./a.js", { with: { type: "json" } });\nconsole.log(mod);\n',
      ],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("recognizes a regex literal inside a template interpolation", () => {
    const content = ['const text = `${/["]/.source}`;', "export const real = 1;"].join("\n");
    expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual(["real"]);
  });

  it("keeps imports written inside a template interpolation", () => {
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'const text = `${(await import("./a.js")).value}`;\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("does not treat JSX text as a string literal", () => {
    const content = ["const label = <text>Don't</text>;", "export const real = 1;"].join("\n");
    expect(exportedSymbols("engine/label.tsx", content).map((symbol) => symbol.name)).toEqual([
      "real",
    ]);
  });

  it("keeps JSX expression bodies as code", () => {
    const content = ["export const view = <Box n={compute(1)} />;", "export const after = 1;"].join(
      "\n",
    );
    expect(exportedSymbols("engine/view.tsx", content).map((symbol) => symbol.name)).toEqual([
      "view",
      "after",
    ]);
  });

  it("reads `type` as a binding when no name follows it", () => {
    const modules = [
      ["engine/a.ts", "export const type = 1;\n"],
      ["engine/b.ts", 'import { type } from "./a.js";\nconsole.log(type);\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
    expect(exportedSymbols("engine/c.ts", "const type = 1;\nexport { type as renamed };")).toEqual([
      { module: "engine/c.ts", name: "renamed", line: 2, kind: "value" },
    ]);
  });

  it("still reads `type` as the modifier when a name follows it", () => {
    expect(
      exportedSymbols(
        "engine/a.ts",
        'export type { Shape } from "./x.js";\nexport { type A as B };',
      ),
    ).toEqual([{ module: "engine/a.ts", name: "B", line: 2, kind: "type" }]);
  });

  it("recognizes an indented top-level export but not an object property", () => {
    const content = [
      "const registry = { export: 1 };",
      "  export const indented = 2;",
      "const exportLike = { nested: { export: 3 } };",
      "export function named() {}",
    ].join("\n");
    expect(exportedSymbols("engine/a.ts", content).map((symbol) => symbol.name)).toEqual([
      "indented",
      "named",
    ]);
  });

  it("treats `from` as a delimiter only after the import clause", () => {
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'import from, { value } from "./a.js";\nconsole.log(from, value);\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("does not lose an edge behind a long comment", () => {
    const padding = "/* " + " ".repeat(4_000) + " */";
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", `import { value } ${padding} from "./a.js";\nconsole.log(value);\n`],
    ] as const;
    expect(unusedNames(modules)).toEqual([]);
  });

  it("does not treat a property access as an import", () => {
    const modules = [
      ["engine/a.ts", "export const value = 1;\n"],
      ["engine/b.ts", 'const api = { import: () => 1 };\napi.import("./a.js");\n'],
    ] as const;
    expect(unusedNames(modules)).toEqual(["engine/a.ts::value"]);
  });

  it("reports a dead export whose only mentions are strings", () => {
    const modules = [
      [
        "engine/a.ts",
        'export const value = 1;\nconst text = "import { value } from \\"./a.js\\"";\n',
      ],
    ] as const;
    expect(unusedNames(modules)).toEqual(["engine/a.ts::value"]);
  });
});

describe("unused-export ledger", () => {
  it("keeps value and type seeds separate in the opt-in type audit", () => {
    // The interface became an unused constant: the stale type seed must not
    // accept it just because module and name still match.
    const modules = new Map([["engine/a.ts", "export const Thing = 1;\n"]]);
    const report = evaluateExports(modules, {
      baseline: new Map(),
      baselineTypes: new Map([["engine/a.ts::Thing", "seed"]]),
      exclusions: new Map(),
      includeTypes: true,
    });
    expect(report.ok).toBe(false);
    expect(report.newUnused).toEqual([
      { module: "engine/a.ts", name: "Thing", line: 1, kind: "value" },
    ]);
    expect(report.staleBaseline).toEqual(["engine/a.ts::Thing [type]"]);
    // The value-only CI run has no type seed to satisfy either.
    expect(
      evaluateExports(modules, {
        baseline: new Map(),
        baselineTypes: new Map([["engine/a.ts::Thing", "seed"]]),
        exclusions: new Map(),
      }).newUnused.map((symbol) => symbol.name),
    ).toEqual(["Thing"]);
  });

  it("accepts an unchanged type seed", () => {
    const modules = new Map([["engine/a.ts", "export interface Thing { x: number }\n"]]);
    const report = evaluateExports(modules, {
      baseline: new Map(),
      baselineTypes: new Map([["engine/a.ts::Thing", "seed"]]),
      exclusions: new Map(),
      includeTypes: true,
    });
    expect(report.ok).toBe(true);
  });

  it("seeds the full ledger when no baseline exists", () => {
    const report = evaluateExports(
      new Map([
        ["engine/a.ts", "export const dead = 1;\n"],
        ["engine/b.ts", "export interface Shape { x: number }\n"],
      ]),
      { baseline: new Map(), exclusions: new Map(), includeTypes: true },
    );
    const next = nextBaseline(report);
    expect(next.seeded).toBe(true);
    expect(next.file.values).toEqual(["engine/a.ts::dead"]);
    expect(next.file.types).toEqual(["engine/b.ts::Shape"]);
  });

  it("rejects ledger additions against the base revision", () => {
    // CI compares the checkout's ledger with the PR base: unchanged and shrunk
    // ledgers pass, and a key added to bless a new dead export fails.
    const base = {
      values: new Map([["engine/a.ts::kept", "seed"]]),
      types: new Map([["engine/t.ts::Shape", "seed"]]),
    };
    expect(
      ledgerGrowth(
        {
          values: new Map([["engine/a.ts::kept", "seed"]]),
          types: new Map([["engine/t.ts::Shape", "seed"]]),
        },
        base,
      ),
    ).toEqual({ values: [], types: [] });
    expect(ledgerGrowth({ values: new Map(), types: new Map() }, base)).toEqual({
      values: [],
      types: [],
    });
    expect(
      ledgerGrowth(
        {
          values: new Map([
            ["engine/a.ts::kept", "seed"],
            ["engine/b.ts::fresh", "seed"],
          ]),
          types: new Map([["engine/c.ts::Grown", "seed"]]),
        },
        base,
      ),
    ).toEqual({ values: ["engine/b.ts::fresh"], types: ["engine/c.ts::Grown"] });
  });

  it("regenerates shrink-only: stale keys leave, new debt never enters", () => {
    const report = evaluateExports(
      new Map([
        ["engine/a.ts", "export const kept = 1;\n"],
        ["engine/b.ts", "export const fresh = 1;\n"],
      ]),
      { baseline: new Map(), exclusions: new Map() },
    );
    const next = nextBaseline(report, {
      values: new Map([
        ["engine/a.ts::kept", "seed"],
        ["engine/b.ts::deleted", "seed"],
      ]),
      types: new Map([["engine/c.ts::Gone", "seed"]]),
    });
    expect(next.seeded).toBe(false);
    expect(next.file.values).toEqual(["engine/a.ts::kept"]);
    expect(next.file.types).toEqual([]);
    expect(next.dropped).toBe(2);
    expect(next.ignored).toEqual(["engine/b.ts::fresh"]);
  });
});

describe("unused-export ledger base guard", () => {
  const empty = { values: new Map<string, string>(), types: new Map<string, string>() };
  const pullRequest = { GITHUB_BASE_REF: "main" };

  it("fails closed when CI cannot resolve the PR base ref", () => {
    // `fetch-depth: 1` leaves no `origin/main`; silently skipping the growth
    // guard would let a PR add a dead export and its seed together.
    const growth = resolveBaseGrowth(empty, pullRequest, () => undefined);
    expect(growth).toEqual({ kind: "missing", ref: "origin/main" });
    expect(baseGuardError(growth, pullRequest)).toContain("cannot resolve base ref origin/main");
    // A local run without GITHUB_BASE_REF stays lenient: no origin/main fetch.
    expect(baseGuardError(growth, {})).toBeUndefined();
  });

  it("seeds only after a tree lookup confirms the ledger is absent", () => {
    // First PR introducing the ledger: the base commit exists but has no file.
    const run = (args: ReadonlyArray<string>) => {
      if (args[0] === "rev-parse") return "abc1234\n";
      if (args[0] === "ls-tree") return "";
      return undefined;
    };
    const growth = resolveBaseGrowth(empty, pullRequest, run);
    expect(growth).toEqual({ kind: "seeded", ref: "abc1234" });
    expect(baseGuardError(growth, pullRequest)).toBeUndefined();
  });

  it("fails closed when the ledger exists at the base but cannot be read", () => {
    // `git show` also exits non-zero for a missing blob; only a tree listing
    // may turn that into "first seeding", or a corrupt read disables the guard.
    const run = (args: ReadonlyArray<string>) => {
      if (args[0] === "rev-parse") return "abc1234\n";
      if (args[0] === "ls-tree") return "scripts/unused-exports-baseline.json\n";
      return undefined;
    };
    const growth = resolveBaseGrowth(empty, pullRequest, run);
    expect(growth.kind).toBe("unreadable");
    expect(baseGuardError(growth, pullRequest)).toContain("cannot read abc1234:scripts/");
  });

  it("pins the comparison to the PR merge checkout's first parent", () => {
    // Reviewer finding: the lint job fetched `origin/<base>` after the merge
    // checkout, so a base advance could turn a seed removed from the newer base
    // into phantom growth. `HEAD^1` is immutable.
    const calls: string[][] = [];
    const run = (args: ReadonlyArray<string>) => {
      calls.push([...args]);
      if (args[0] === "rev-parse") return "base1234\n";
      if (args[0] === "show") return '{"values":[],"types":[]}';
      return undefined;
    };
    const growth = resolveBaseGrowth(
      empty,
      { ...pullRequest, GITHUB_EVENT_NAME: "pull_request" },
      run,
    );
    expect(growth).toEqual({
      kind: "guarded",
      ref: "base1234",
      growth: { values: [], types: [] },
    });
    expect(calls.some((args) => args.includes("HEAD^1^{commit}"))).toBe(true);
    expect(calls.every((args) => !args.includes("origin/main^{commit}"))).toBe(true);
    // The pin only works when the checkout carries the merge commit's parent:
    // the lint job's shallow checkout must keep depth 2.
    const ci = readFileSync(
      fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url)),
      "utf8",
    );
    const lintStart = ci.indexOf("  lint:");
    const lintEnd = ci.indexOf("\n  test:", lintStart);
    expect(ci.slice(lintStart, lintEnd > lintStart ? lintEnd : undefined)).toContain(
      "fetch-depth: 2",
    );
  });

  it("reports ledger growth as not-ok for the JSON payload and the exit status", () => {
    // The JSON `ok` used to mirror only the source audit, so `--json` printed
    // ok:true while the process exited 1 on ledger growth.
    expect(auditOk({ ok: true }, true)).toBe(false);
    expect(auditOk({ ok: false }, false)).toBe(false);
    expect(auditOk({ ok: true }, false)).toBe(true);
  });

  it("exits 1 from the real CLI when the CI base ref is absent", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const result = spawnSync(process.execPath, ["scripts/check-unused-exports.ts", "--quiet"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GITHUB_BASE_REF: "phase0-missing-base-ref" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot resolve base ref origin/phase0-missing-base-ref");
  });
});

describe("secret-scan allowlist", () => {
  const root = new URL("..", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  // Decoded at the TOML boundary: a missing or non-string entry fails here,
  // so the assertions below can never read a fabricated allowlist.
  const allowlist = () =>
    Schema.decodeUnknownSync(
      Schema.Struct({
        allowlist: Schema.Struct({
          regexes: Schema.Array(Schema.String),
          paths: Schema.Array(Schema.String),
        }),
      }),
    )(Bun.TOML.parse(read(".gitleaks.toml"))).allowlist;

  it("suppresses captured mints by value, never by hiding the fixture file", () => {
    const { regexes, paths } = allowlist();
    // A path entry would prune the whole fixture from `gitleaks dir`, so a
    // credential copied into it would never be scanned.
    expect(paths.filter((path) => path.includes("fixtures"))).toEqual([]);
    const fixture = read("native/rust/fixtures/screener-page.json");
    const mints = new Set(
      [...fixture.matchAll(/"(?:tokenX|tokenY)":\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/g)].map(
        (match) => match[1] ?? "",
      ),
    );
    expect(mints.size).toBeGreaterThan(0);
    const allowlisted = regexes.map((source) => new RegExp(source));
    const unlisted = [...mints].filter((mint) => !allowlisted.some((re) => re.test(mint)));
    expect(unlisted).toEqual([]);
  });

  it("anchors every value regex so a longer key never inherits the exception", () => {
    const { regexes } = allowlist();
    expect(regexes.length).toBeGreaterThan(0);
    // Gitleaks tests these against the extracted secret value, so an unanchored
    // entry suppresses every longer value that merely contains it.
    const unanchored = regexes.filter((source) => !source.startsWith("^") || !source.endsWith("$"));
    expect(unanchored).toEqual([]);
  });

  it("never path-allowlists a source, test, fixture, or documentation file", () => {
    const { paths } = allowlist();
    expect(paths.length).toBeGreaterThan(0);
    const roots = [
      "engine",
      "cli",
      "bench",
      "ops",
      "scripts",
      "docs",
      "cloudflare",
      "profiles",
      "native/rust/fixtures",
    ];
    const files = roots.flatMap((dir) => repositoryTextFiles(root, dir));
    expect(files.length).toBeGreaterThan(0);
    // A path entry prunes the whole file from `gitleaks dir` (and from git-mode
    // findings for it), so a credential pasted into a matching source/test/doc
    // file would never be scanned. `paths` stays for generated build output.
    const pruned = paths.flatMap((source) => {
      const matcher = new RegExp(source);
      return files.filter((file) => matcher.test(file));
    });
    expect(pruned).toEqual([]);
  });

  it("keeps merge diffs in the CI history scan", () => {
    const workflow = read(".github/workflows/secret-scan.yml");
    // `git log -p` emits no diff for a merge commit; without `-m` a secret
    // introduced by a conflict resolution and removed later is invisible.
    expect(workflow).toContain('--log-opts="-m ${RANGE}"');
    expect(workflow).toContain("gitleaks dir .");
  });

  it("scans every push without inheriting CI's docs-only path filter", () => {
    // #pullrequestreview-6425826167: ci.yml skips docs/assets-only pushes to
    // keep CI fast, and it used to own the scanner too — so a direct docs push
    // that leaked a key ran neither gitleaks mode and had no PR run to cover
    // it. The scanner lives in its own unfiltered workflow.
    const scanText = read(".github/workflows/secret-scan.yml");
    const scan = Schema.decodeUnknownSync(
      Schema.Struct({
        on: Schema.Struct({
          push: Schema.Struct({
            branches: Schema.Array(Schema.String),
            "paths-ignore": Schema.optional(Schema.Unknown),
          }),
        }),
        jobs: Schema.Struct({ "secret-scan": Schema.Unknown }),
      }),
    )(Bun.YAML.parse(scanText));
    expect(scan.on.push.branches).toEqual(["main", "master"]);
    expect(scan.on.push["paths-ignore"]).toBeUndefined();
    const ci = read(".github/workflows/ci.yml");
    expect(ci).not.toContain("gitleaks");
    // The fast docs-only push path still skips the full suite.
    expect(ci).toContain("paths-ignore:");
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

describe("agent-surface eval MCP extraction", () => {
  // PR #522 review finding: a tool registered through a method reference is
  // invisible to a direct-call matcher, so `prism_approve` could escape the
  // no-approval rule. Extraction must fail closed on every alias shape.
  it.each([
    ['const add = server.registerTool;\nadd("prism_approve", {}, handler);'],
    ['const { registerTool } = server;\nregisterTool("prism_approve", {}, handler);'],
    ['const add = server.registerTool.bind(server);\nadd("prism_approve", {}, handler);'],
    ['server["registerTool"]("prism_approve", {}, handler);'],
    ["server['registerTool']('prism_approve', {}, handler);"],
    ["server[`registerTool`](`prism_approve`, {}, handler);"],
    ['server.tool("prism_approve", {}, handler);'],
  ])("fails closed on an aliased registration: %s", (source) => {
    expect(() => registeredMcpTools(source)).toThrow(/unrecognized MCP tool registration/);
  });

  // PR #522 review finding: a computed method name contains neither the
  // literal `registerTool` token nor the `.tool(...)` alias, so a matcher that
  // only looks for those misses the registration entirely — and `prism_approve`
  // would never reach the no-approval rule. The construct itself must fail.
  it.each([
    [
      'const method = "register" + "Tool";\nserver[method]("prism_approve", {}, handler);',
      /server\[method\]/,
    ],
    [
      'const method = ["register", "Tool"].join("");\nserver[method]("prism_approve", {}, handler);',
      /server\[method\]/,
    ],
    [
      'Reflect.get(server, "register" + "Tool")("prism_approve", {}, handler);',
      /Reflect\.get\(server/,
    ],
    [
      'Object.getOwnPropertyDescriptor(server, "registerTool")?.value("prism_approve", {}, handler);',
      /Object\.getOwnPropertyDescriptor\(server/,
    ],
    ["registerAllTools(server);", /registerAllTools\(server\)/],
    ["const alias = server;", /const alias = server/],
  ])("fails closed on a computed or forwarded registration: %s", (source, located) => {
    expect(() => registeredMcpTools(source)).toThrow(located);
    // The failure must name the offending line, so the fix is obvious from CI.
    expect(() => registeredMcpTools(source)).toThrow(/line \d+: /);
  });

  it("fails closed exactly on the reported computed-registration shape", () => {
    // Verbatim shape from #discussion_r4989394783.
    const source = [
      'const server = new McpServer({ name: "prism" });',
      'const method = "register" + "Tool";',
      'server[method]("prism_approve", {}, async () => ({}));',
    ].join("\n");
    expect(() => registeredMcpTools(source)).toThrow(/unrecognized MCP tool registration/);
    expect(() => registeredMcpTools(source)).toThrow(/line 3: /);
  });

  it("still parses direct registrations and ignores commented-out calls", () => {
    const tools = registeredMcpTools(
      [
        '// server.registerTool("prism_approve", {}, handler) is not a registration;',
        'server.registerTool("prism_status", {}, handler);',
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_status"]);
  });

  it("follows the receiver the server is actually bound to", () => {
    const tools = registeredMcpTools(
      [
        'const mcp = new McpServer({ name: "prism" });',
        'mcp.registerTool("prism_status", {}, handler);',
        "await mcp.connect(new StdioServerTransport());",
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_status"]);
  });

  it("uses the binding's captured offset for a single-letter server name", () => {
    // #discussion_r4989540023: `match[0].indexOf("s")` finds the `s` in `const`,
    // so the declaration never matched and the real call looked like an escape.
    const tools = registeredMcpTools(
      [
        'const s = new McpServer({ name: "prism" });',
        's.registerTool("prism_status", {}, handler);',
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_status"]);
  });

  it("ignores a registration spelled inside description text", () => {
    // #discussion_r4989540028: prose in an ordinary string is data, not a call.
    const tools = registeredMcpTools(
      [
        'const server = new McpServer({ name: "prism" });',
        'const help = `server.registerTool("prism_example", {}, handler) is documented`;',
        'server.registerTool("prism_status", {}, handler);',
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_status"]);
  });

  it("sees a registration hidden in a template substitution", () => {
    // Codex P2 #1 / #discussion_r4989540026: `${...}` is executable code, not
    // template text. The old mask blanked the whole template, so
    // `prism_approve` never reached the no-approval rule.
    const tools = registeredMcpTools(
      [
        'const server = new McpServer({ name: "prism" });',
        'const hidden = `${server.registerTool("prism_approve", {}, handler)}`;',
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_approve"]);
  });

  it("fails closed when a substitution forwards the server binding", () => {
    expect(() =>
      registeredMcpTools(
        [
          'const server = new McpServer({ name: "prism" });',
          "const text = `${String(server)}`;",
        ].join("\n"),
      ),
    ).toThrow(/must only be used as/);
  });

  it("resolves a tool name split across lines by `+`", () => {
    // #discussion_r4989540018: the old first-argument pattern stopped at the
    // newline and accepted `"prism_"` as the whole name.
    const tools = registeredMcpTools(
      [
        'const server = new McpServer({ name: "prism" });',
        "server.registerTool(",
        '  "prism_"',
        '    + "status",',
        "  {},",
        "  handler,",
        ");",
      ].join("\n"),
    );
    expect([...tools]).toEqual(["prism_status"]);
    // An unresolved second operand is a hole in the audit, not a prefix.
    expect(() =>
      registeredMcpTools(
        [
          'const server = new McpServer({ name: "prism" });',
          'server.registerTool("prism_" + dynamicSuffix(), {}, handler);',
        ].join("\n"),
      ),
    ).toThrow(/cannot resolve the MCP tool name/);
  });

  it("keeps block-comment newlines so diagnostics name the real line", () => {
    // A multiline comment used to be blanked without its newlines, so `locate`
    // pointed at line 2 for an offence on line 6.
    expect(() =>
      registeredMcpTools(
        [
          'const server = new McpServer({ name: "prism" });',
          "/*",
          " multi",
          " line",
          "*/",
          'server.tool("prism_approve", {}, handler);',
        ].join("\n"),
      ),
    ).toThrow(/line 6: /);
  });
});

/** Every shipped CLI source, keyed like the eval's root-command resolver. */
function cliModules(): CliModule[] {
  const dir = fileURLToPath(new URL("../cli/", import.meta.url));
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => ({ path: `cli/${name}`, source: readFileSync(join(dir, name), "utf8") }));
}

describe("agent-surface eval root commands", () => {
  // PR #522 review finding (#discussion_r4989460924): every exported
  // `*Command` counted as a root command, so `prism report` passed on
  // `prism systemone report` and `prism compact` on `prism db compact`.
  it("counts a command only where the root program registers it", () => {
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          "const groups = [",
          '  { stubs: [{ name: "systemone" }], load: exported(async () => [(await import("./systemone.js")).systemoneCommand]) },',
          '  { stubs: [{ name: "db" }], load: exported(async () => [(await import("./db-maintenance.js")).dbCommand]) },',
          '  { stubs: [{ name: "status" }], load: exported(async () => [(await import("./status.js")).statusCommand]) },',
          "];",
          'program.command("bare-name");',
        ].join("\n"),
      },
      {
        path: "cli/systemone.ts",
        source: [
          'export const reportCommand = new Command("report");',
          'export const systemoneCommand = new Command("systemone");',
          "systemoneCommand.addCommand(reportCommand);",
        ].join("\n"),
      },
      {
        path: "cli/db-maintenance.ts",
        source: [
          'export const compactCommand = new Command("compact");',
          'export const dbCommand = new Command("db");',
          "dbCommand.addCommand(compactCommand);",
        ].join("\n"),
      },
      { path: "cli/status.ts", source: 'export const statusCommand = new Command("status");' },
    ];
    const commands = [...registeredCommands(modules)].sort();
    // The nested exports are attached to a parent and never handed to the
    // root program, so an agent doc advertising them must fail the eval.
    expect(commands).toEqual(["bare-name", "db", "status", "systemone"]);
  });

  it("resolves a statically imported command passed to program.addCommand", () => {
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          'import { statusCommand } from "./status.js";',
          "program.addCommand(statusCommand);",
        ].join("\n"),
      },
      { path: "cli/status.ts", source: 'export const statusCommand = new Command("status");' },
    ];
    expect([...registeredCommands(modules)]).toEqual(["status"]);
  });

  it("does not register a command that is only imported", () => {
    // #discussion_r4989540015: an import used for an example/help line does
    // not make the command root-level (`report` stays `systemone report`).
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          'import { reportCommand } from "./systemone.js";',
          'program.addHelpText("after", `Run prism report for the report`);',
          "console.log(reportCommand.name());",
        ].join("\n"),
      },
      {
        path: "cli/systemone.ts",
        source: [
          'export const reportCommand = new Command("report");',
          'export const systemoneCommand = new Command("systemone");',
        ].join("\n"),
      },
    ];
    expect([...registeredCommands(modules)]).toEqual([]);
  });

  it("includes a root alias attached to a real command", () => {
    // #discussion_r4989540008: `prism upgrade` is valid (`.alias("upgrade")`),
    // so documentation using it must pass the parity check.
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          "const groups = [",
          '  { stubs: [{ name: "update", alias: "upgrade" }], load: exported(async () => {',
          '    const m = await import("./update.js");',
          '    m.updateCommand.alias("upgrade");',
          "    return [m.updateCommand];",
          "  }) },",
          "];",
        ].join("\n"),
      },
      { path: "cli/update.ts", source: 'export const updateCommand = new Command("update");' },
    ];
    const commands = registeredCommands(modules);
    expect(commands.has("update")).toBe(true);
    expect(commands.has("upgrade")).toBe(true);
  });

  it("does not let a stub satisfy command parity by itself", () => {
    // #discussion_r4989540013: the stub keeps rendering `approve` in help, but
    // the loader no longer returns it, so it is not an installed command.
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          "const groups = [",
          '  { stubs: [{ name: "propose" }, { name: "approve" }], load: registrar(async (program) => {',
          '    const m = await import("./proposals.js");',
          "    for (const cmd of [m.proposeCommand]) program.addCommand(cmd);",
          "  }) },",
          "];",
        ].join("\n"),
      },
      {
        path: "cli/proposals.ts",
        source: [
          'export const proposeCommand = new Command("propose");',
          'export const approveCommand = new Command("approve");',
        ].join("\n"),
      },
    ];
    const installed = registeredCommands(modules);
    const stubs = stubCommands(modules);
    expect([...installed]).toEqual(["propose"]);
    expect([...stubs].sort()).toEqual(["approve", "propose"]);
    // The eval compares the sets separately; a stale stub must fail.
    expect([...stubs].filter((name) => !installed.has(name))).toEqual(["approve"]);
  });

  it("fails closed when the root module is missing", () => {
    expect(() => registeredCommands([])).toThrow(/cli\/index\.ts is missing/);
  });

  it("excludes the nested commands of the shipped CLI and includes its aliases", () => {
    const commands = registeredCommands(cliModules());
    expect(commands.size).toBeGreaterThan(40);
    expect(commands.has("systemone")).toBe(true);
    expect(commands.has("db")).toBe(true);
    // `update` carries `.alias("upgrade")`, so both invoke real root commands.
    expect(commands.has("update")).toBe(true);
    expect(commands.has("upgrade")).toBe(true);
    // `report` became a first-class root command with the v0.8 reporting split
    // (cli/report.ts); the remaining names stay nested under their parents.
    expect(commands.has("report")).toBe(true);
    for (const nested of ["compact", "show", "migrate", "disable"]) {
      expect(commands.has(nested)).toBe(false);
    }
    // Every stub the lazy dispatcher advertises is backed by a real command.
    expect([...stubCommands(cliModules())].filter((name) => !commands.has(name))).toEqual([]);
  });

  it("does not count a commented-out registration", () => {
    const modules: CliModule[] = [
      {
        path: "cli/index.ts",
        source: [
          '// program.command("ghost");',
          '// program.addCommand(new Command("phantom"));',
          'program.command("real");',
        ].join("\n"),
      },
    ];
    expect([...registeredCommands(modules)]).toEqual(["real"]);
  });
});

describe("agent-surface eval safety wiring", () => {
  const programSource = () =>
    [
      // The scan-loop assembly lives beside its entrypoint module: program.ts
      // re-exports `program`/`buildLayer` from here, so the wiring assertions
      // read the module that actually holds them.
      "../engine/cycle/program-runtime.ts",
      "../engine/cycle/live-pool-screening.ts",
      "../engine/cycle/live-pool-valuation.ts",
      "../engine/cycle/live-evaluate-pool.ts",
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"))
      .join("\n");

  /**
   * A complete wiring fixture: the service handle, the screen, the scan-loop
   * call site, the entry-gate carry, and the ENTER gate. Only the mutation
   * under test varies, so a failure points at its own invariant.
   */
  const wiring = (options: {
    readonly screen: string;
    readonly gate?: string;
    readonly entryGate?: string;
  }): string =>
    [
      "const blacklist = yield* BlacklistService;",
      options.screen,
      "const safetyScreen = yield* screenPoolSafety(pool, cycleId);",
      "const safetyRejected = safetyScreen.rejections !== null;",
      "const entryGates = yield* runEntryGatesWithPositionMaintenance();",
      "const safetyRejected = entryGates.safetyRejected;",
      options.gate ?? "let enterGateRejected = gateDegraded || safetyRejected || !eligible;",
      "function runEntryGatesWithPositionMaintenance() {",
      "  return runPoolEntryGates().pipe(Effect.catch((err) => Effect.succeed(err)));",
      "}",
      "function runPoolEntryGates() {",
      options.entryGate ?? "  return { halt: null, safetyRejected, metrics };",
      "}",
    ].join("\n");

  const SCREEN = "function screenPoolSafety(): Effect.Effect<{ rejections: unknown }, never> {";

  /** `screenPoolSafety` with the production checkPool → classify → reject chain. */
  const screen = (parts: {
    readonly call?: string;
    readonly order?: string;
    readonly reject?: string;
  }) =>
    [
      SCREEN,
      `  const blacklistRejection = yield* ${parts.call ?? "blacklist.checkPool(pool, x, y)"}.pipe(`,
      "    Effect.as(null as string | null),",
      parts.order ??
        [
          "    Effect.catchIf((err): err is BlacklistError => err instanceof BlacklistError, (err) => Effect.succeed(err.message)),",
          "    Effect.catch((err) => Effect.succeed(null)),",
        ].join("\n"),
      "  );",
      "  if (blacklistRejection !== null) {",
      parts.reject ?? "    return { rejections: yield* rejectForSafety(blacklistRejection) };",
      "  }",
      "  return { rejections: null };",
      "}",
    ].join("\n");

  it("accepts the shipped safety screen", () => {
    expect(() => assertSafetyScreenWiring(programSource())).not.toThrow();
  });

  it("accepts a fixture that satisfies the production shape", () => {
    // The negative controls below are only meaningful if the baseline passes.
    expect(() => assertSafetyScreenWiring(wiring({ screen: screen({}) }))).not.toThrow();
  });

  it("fails closed when the scan loop stops calling the safety screen", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({ screen: screen({}) }).replace("yield* screenPoolSafety(", "yield* screenPools("),
      ),
    ).toThrow(/must run the safety screen/);
  });

  it("fails closed when the blacklist gate is not called", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({ screen: screen({ call: "blacklist.isTokenBlacklisted(pool)" }) }),
      ),
    ).toThrow(/must call `blacklist.checkPool/);
  });

  it("fails closed when a blacklist hit is not classified as BlacklistError", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({
          screen: screen({
            order: [
              "    Effect.catchIf((err): err is Error => err instanceof Error, (err) => Effect.succeed(err.message)),",
              "    Effect.catch((err) => Effect.succeed(null)),",
            ].join("\n"),
          }),
        }),
      ),
    ).toThrow(/classified as `BlacklistError`/);
  });

  it("fails closed when the fail-open catch runs before the classification", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({
          screen: screen({
            order: [
              "    Effect.catch((err) => Effect.succeed(null)),",
              "    Effect.catchIf((err): err is BlacklistError => err instanceof BlacklistError, (err) => Effect.succeed(err.message)),",
            ].join("\n"),
          }),
        }),
      ),
    ).toThrow(/BEFORE the fail-open catch/);
  });

  it("fails closed when the blacklist branch discards the rejection", () => {
    // The scan loop reads the RETURNED `rejections`, not the audit record:
    // calling `rejectForSafety` without returning its result rejects nothing.
    expect(() =>
      assertSafetyScreenWiring(
        wiring({
          screen: screen({ reject: "    yield* rejectForSafety(blacklistRejection);" }),
        }),
      ),
    ).toThrow(/must RETURN `rejectForSafety/);
  });

  it("fails closed when safetyRejected stops seeding the ENTER gate", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({
          screen: screen({}),
          gate: "let enterGateRejected = gateDegraded || !eligible;",
        }),
      ),
    ).toThrow(/must seed the durable ENTER gate/);
  });

  it("fails closed when the entry-gate result hardcodes safetyRejected:false", () => {
    // Every endpoint expression still holds (`entryGates.safetyRejected` and
    // `|| safetyRejected ||`), but the carried flag is dropped on the way.
    expect(() =>
      assertSafetyScreenWiring(
        wiring({
          screen: screen({}),
          entryGate: "  return { halt: null, safetyRejected: false, metrics };",
        }),
      ),
    ).toThrow(/carry the screen's `safetyRejected`/);
  });

  it("fails closed when the maintained wrapper stops returning real gate results", () => {
    expect(() =>
      assertSafetyScreenWiring(
        wiring({ screen: screen({}) }).replace(
          "return runPoolEntryGates().pipe",
          "return Effect.succeed({ halt: null, safetyRejected }).pipe",
        ),
      ),
    ).toThrow(/must return the real gate result/);
  });
});

describe("production blacklist screening", () => {
  // PR #522 review finding (#discussion_r4989460921): the eval proved only
  // `BlacklistService.checkPool` in isolation. The gate must still reject a
  // blacklisted leg when the pool's other leg is an allowlisted stablecoin,
  // and must fail with the `BlacklistError` the production caller classifies.
  it("rejects a blacklisted token paired with an allowlisted stablecoin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-blacklist-test-"));
    const tokenPath = join(dir, "tokens.json");
    const deployerPath = join(dir, "deployers.json");
    try {
      writeFileSync(tokenPath, JSON.stringify(["TokenBlocked111"]));
      writeFileSync(deployerPath, JSON.stringify(["DeployerBlocked111"]));
      const layer = BlacklistLive({
        deployerBlacklistPath: deployerPath,
        tokenBlacklistPath: tokenPath,
      });
      const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const blacklist = yield* BlacklistService;
            const token = yield* blacklist
              .checkPool("Pool111", "TokenBlocked111", usdc)
              .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));
            const deployer = yield* blacklist
              .checkPool("Pool222", "TokenAllowed111", usdc, "DeployerBlocked111")
              .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));
            const allowed = yield* blacklist
              .checkPool("Pool333", "TokenAllowed111", "TokenAllowed222")
              .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));
            return { token, deployer, allowed };
          }),
          layer,
        ),
      );
      expect(outcome.token).toBeInstanceOf(BlacklistError);
      expect(outcome.token?.message).toMatch(/Token X TokenBlocked111 is blacklisted/);
      expect(outcome.deployer).toBeInstanceOf(BlacklistError);
      expect(outcome.deployer?.message).toMatch(/deployer DeployerBlocked111 is blacklisted/);
      expect(outcome.allowed).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
