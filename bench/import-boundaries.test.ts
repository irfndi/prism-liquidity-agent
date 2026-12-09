/**
 * Negative controls for scripts/check-import-boundaries.ts: the rule logic
 * must still FLAG violations (a checker that silently stops matching would
 * stay green on a clean tree forever — the failure mode the repo's
 * negative-control discipline exists to prevent).
 */
import { describe, it, expect } from "vitest";
import { brokenRule, specifiersIn } from "../scripts/check-import-boundaries.js";

describe("specifiersIn (scanner)", () => {
  it("extracts specifiers past intervening block comments", () => {
    expect(specifiersIn('import /* boundary note */ "../cli/index.js";')).toEqual([
      "../cli/index.js",
    ]);
    expect(specifiersIn('import /* a */ /* b */ "./program.js";')).toEqual(["./program.js"]);
    expect(specifiersIn('const x = require(/*c*/ "../bench/y.js");')).toEqual(["../bench/y.js"]);
  });

  it("extracts static, re-export, dynamic, template and multi-line forms", () => {
    const content = [
      'import { a } from "../engine/types.js";',
      'export { b } from "../ops/x.js";',
      "const m = import(`./program.js`);",
      'import {\n  c\n} from "../cli/y.js";',
    ].join("\n");
    expect(specifiersIn(content)).toEqual([
      "../engine/types.js",
      "../ops/x.js",
      "./program.js",
      "../cli/y.js",
    ]);
  });

  it("does not let one import's comment swallow the next import", () => {
    const content = [
      'import /* one */ { x } from "../cli/index.js";',
      'import /* two */ "./types.js";',
    ].join("\n");
    expect(specifiersIn(content)).toEqual(["../cli/index.js", "./types.js"]);
  });

  it("a commented engine->cli import is caught end-to-end by brokenRule", () => {
    for (const spec of specifiersIn('import /* note */ "../cli/index.js";')) {
      expect(brokenRule("engine/program.ts", spec)).not.toBeNull();
    }
  });
});

describe("brokenRule: engine layering", () => {
  it("flags engine -> cli/ops/bench at any depth, extensionless included", () => {
    expect(brokenRule("engine/program.ts", "../cli/index.js")).not.toBeNull();
    expect(brokenRule("engine/cycle/x.ts", "../../ops/backtest.js")).not.toBeNull();
    expect(brokenRule("engine/db-service.ts", "../bench/helpers.js")).not.toBeNull();
    expect(brokenRule("engine/db-service.ts", "../bench")).not.toBeNull();
  });

  it("allows intra-engine and package imports", () => {
    expect(brokenRule("engine/program.ts", "./strategy-service.js")).toBeNull();
    expect(brokenRule("engine/cycle/evaluate-pool.ts", "../types.js")).toBeNull();
    expect(brokenRule("engine/program.ts", "effect")).toBeNull();
    expect(brokenRule("engine/program.ts", "../engine/types.js")).toBeNull();
  });
});

describe("brokenRule: program.ts importer", () => {
  it("allows only engine/run-engine.ts, in every specifier form", () => {
    expect(brokenRule("engine/run-engine.ts", "./program.js")).toBeNull();
    expect(brokenRule("engine/strategy-service.ts", "./program.js")).not.toBeNull();
    expect(brokenRule("engine/strategy-service.ts", "./program")).not.toBeNull();
    expect(brokenRule("engine/strategy-service.ts", "./program.ts")).not.toBeNull();
    expect(brokenRule("cli/index.ts", "../engine/program.js")).not.toBeNull();
    expect(brokenRule("ops/backtest.ts", "../engine/program.js")).not.toBeNull();
  });

  it("does not flag similarly named modules", () => {
    expect(brokenRule("engine/program.ts", "./program-utils.js")).toBeNull();
    expect(brokenRule("engine/program.ts", "./cycle/program-helpers.js")).toBeNull();
  });
});

describe("brokenRule: production -> bench", () => {
  it("flags bench imports from cli/ops/scripts in all forms", () => {
    expect(brokenRule("cli/index.ts", "../bench/helpers.js")).not.toBeNull();
    expect(brokenRule("ops/backtest.ts", "../bench")).not.toBeNull();
    expect(brokenRule("scripts/verify.sh.ts", "../bench/x.js")).not.toBeNull();
  });

  it("allows the normal entrypoint -> engine direction", () => {
    expect(brokenRule("cli/index.ts", "../engine/program.js")).not.toBeNull(); // program rule, not bench
    expect(brokenRule("cli/index.ts", "../engine/run-engine.js")).toBeNull();
    expect(brokenRule("ops/backtest.ts", "../engine/strategy-service.js")).toBeNull();
  });
});
