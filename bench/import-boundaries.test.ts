/**
 * Negative controls for scripts/check-import-boundaries.ts: the rule logic
 * must still FLAG violations (a checker that silently stops matching would
 * stay green on a clean tree forever — the failure mode the repo's
 * negative-control discipline exists to prevent).
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_SDK_PACKAGES,
  SDK_FREE_ROOTS,
  SDK_PACKAGES,
  allowedCycleReason,
  brokenRule,
  cycleKey,
  findImportCycles,
  resolveRelativeImport,
  specifiersIn,
  staleAllowedKeys,
  staticSdkChain,
} from "../scripts/check-import-boundaries.js";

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
    expect(brokenRule("ops/backtest/replay/evaluate-pool.ts", "../types.js")).toBeNull();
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

describe("resolveRelativeImport", () => {
  it("maps NodeNext .js specifiers and extensionless directories to source files", () => {
    expect(resolveRelativeImport("engine/run-engine.ts", "./program.js")).toBe("engine/program.ts");
    expect(resolveRelativeImport("ops/backtest/simulator.ts", "./replay/evaluate-pool")).toBe(
      "ops/backtest/replay/evaluate-pool.ts",
    );
    expect(resolveRelativeImport("engine/program.ts", "effect")).toBeNull();
  });
});

describe("findImportCycles (negative controls)", () => {
  it("detects a value cycle, a self-import, and a type-only cycle", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-boundary-cycles-"));
    try {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      const self = path.join(dir, "self.ts");
      writeFileSync(a, 'import { b } from "./b.js";\n');
      writeFileSync(b, 'import { a } from "./a.js";\n');
      writeFileSync(self, 'export * from "./self.js";\n');
      const cycles = findImportCycles([a, b, self]);
      expect(cycles).toHaveLength(2);
      const pair = cycles.find((cycle) => cycle.members.includes(a) && cycle.members.includes(b));
      expect(pair).toBeDefined();
      expect(pair?.path[0]).toBe(pair?.path.at(-1));
      expect(cycles.some((cycle) => cycle.path[0] === self && cycle.path.at(-1) === self)).toBe(
        true,
      );

      const typeA = path.join(dir, "type-a.ts");
      const typeB = path.join(dir, "type-b.ts");
      writeFileSync(typeA, 'import type { B } from "./type-b.js";\nexport interface A { b: B }\n');
      writeFileSync(typeB, 'import type { A } from "./type-a.js";\nexport interface B { a: A }\n');
      expect(findImportCycles([typeA, typeB])).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports no cycle for a one-way graph", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-boundary-acyclic-"));
    try {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      writeFileSync(a, 'import { b } from "./b.js";\n');
      writeFileSync(b, "export const b = 1;\n");
      expect(findImportCycles([a, b])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cycle allowlist identity (negative controls)", () => {
  // The regression: an allowlisted 2-node SCC grows a third member, but the
  // representative closed walk still visits only the original pair. Keying the
  // allowlist on that path would silently bless the expanded component.
  it("rejects an expanded 3-node SCC whose allowlisted pair is still its representative path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-boundary-expanded-scc-"));
    try {
      const db = path.join(dir, "db-service.ts");
      const services = path.join(dir, "services.ts");
      const newcomer = path.join(dir, "zz-cycle.ts");
      // db -> services -> db is the allowlisted pair; db -> zz -> db joins a
      // third node, and db's first in-component edge still points at services.
      writeFileSync(db, 'import { s } from "./services.js";\nimport { z } from "./zz-cycle.js";\n');
      writeFileSync(services, 'import { d } from "./db-service.js";\n');
      writeFileSync(newcomer, 'import { d } from "./db-service.js";\n');
      const allowlistedPair = new Map([[cycleKey([db, services]), "pair only"]]);

      const expanded = findImportCycles([db, services, newcomer]);
      expect(expanded).toHaveLength(1);
      const expandedCycle = expanded[0];
      if (expandedCycle === undefined) throw new Error("expected one expanded SCC");
      // The representative path alone WOULD have matched the old allowlist...
      expect(expandedCycle.path).toEqual([db, services, db]);
      // ...but the full membership key differs, so the component is rejected.
      expect(cycleKey(expandedCycle.members)).not.toBe(cycleKey([db, services]));
      expect(allowedCycleReason(expandedCycle, allowlistedPair)).toBeUndefined();
      expect(staleAllowedKeys(expanded, allowlistedPair)).toEqual([cycleKey([db, services])]);

      // The untouched 2-node pair keeps its exception.
      writeFileSync(db, 'import { s } from "./services.js";\n');
      const pairOnly = findImportCycles([db, services]);
      expect(pairOnly).toHaveLength(1);
      const pairCycle = pairOnly[0];
      if (pairCycle === undefined) throw new Error("expected one pair SCC");
      expect(allowedCycleReason(pairCycle, allowlistedPair)).toBe("pair only");
      expect(staleAllowedKeys(pairOnly, allowlistedPair)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects stale allowlist entries when no cycles remain", () => {
    const allowed = new Map([["engine/a.ts|engine/b.ts", "already fixed"]]);
    // Empty cycles must still be checked: an allowlist entry that survived its
    // cycle is stale, and the check must FAIL until the entry is deleted.
    expect(staleAllowedKeys([], allowed)).toEqual(["engine/a.ts|engine/b.ts"]);
    expect(staleAllowedKeys([], new Map())).toEqual([]);
  });

  it("keeps engine/, cli/, and ops/ cycle-free with zero allowlist entries", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const tsFiles = (relDir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(path.join(root, relDir), { withFileTypes: true })) {
        const rel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) out.push(...tsFiles(rel));
        else if (entry.isFile() && /\.(?:ts|tsx|mts)$/.test(entry.name)) {
          out.push(path.join(root, rel));
        }
      }
      return out;
    };
    const files = ["engine", "cli", "ops"].flatMap(tsFiles).sort();
    expect(findImportCycles(files)).toEqual([]);
  });
});

describe("cold-start boundary (#578): light command paths stay off the Solana SDK", () => {
  it("flags a static chain into the SDK graph, however deep, and reports the chain", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-chain-"));
    try {
      const root = path.join(dir, "runtime.ts");
      const middle = path.join(dir, "adapter.ts");
      writeFileSync(middle, 'import DLMM from "@meteora-ag/dlmm";\n');
      writeFileSync(root, 'import { x } from "./adapter.js";\n');
      // The bug this catches: a shared CLI module (root) regaining the eager
      // adapter edge. The guard must name the whole chain, not just the leaf.
      expect(staticSdkChain(root)).toEqual([root, middle, "@meteora-ag/dlmm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not flag a dynamic import, which is the supported lazy shape", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-lazy-"));
    try {
      const root = path.join(dir, "runtime.ts");
      writeFileSync(root, 'export async function load() { return import("./adapter.js"); }\n');
      writeFileSync(path.join(dir, "adapter.ts"), 'import DLMM from "@meteora-ag/dlmm";\n');
      expect(staticSdkChain(root)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches SDK package subpaths, not just the package root", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-subpath-"));
    try {
      const root = path.join(dir, "runtime.ts");
      // A real emitted form (web3's CJS build). A root-only matcher returns
      // null here and certifies a dependency it never inspected.
      writeFileSync(root, 'import x from "@solana/web3.js/lib/index.cjs.js";\n');
      expect(staticSdkChain(root)).toEqual([root, "@solana/web3.js/lib/index.cjs.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches comment-injected and same-line static imports", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-forms-"));
    try {
      const injected = path.join(dir, "injected.ts");
      writeFileSync(injected, 'import /* note */ "@solana/web3.js";\n');
      expect(staticSdkChain(injected)).toEqual([injected, "@solana/web3.js"]);

      const sameLine = path.join(dir, "same-line.ts");
      writeFileSync(sameLine, 'import "effect"; import "@solana/web3.js";\n');
      expect(staticSdkChain(sameLine)).toEqual([sameLine, "@solana/web3.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores type-only statements, which erase and have no lazy equivalent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-type-"));
    try {
      const root = path.join(dir, "types.ts");
      writeFileSync(
        root,
        'import type { PublicKey } from "@solana/web3.js";\nexport type { Keypair } from "@coral-xyz/anchor";\n',
      );
      expect(staticSdkChain(root)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still flags a value import whose default binding is named `type`", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-type-binding-"));
    try {
      const root = path.join(dir, "default-named-type.ts");
      // `import type from "pkg"` declares a VALUE binding called `type`; a
      // pattern that strips anything starting with `type` misses it entirely.
      writeFileSync(root, 'import type from "@meteora-ag/dlmm";\nconsole.log(type);\n');
      expect(staticSdkChain(root)).toEqual([root, "@meteora-ag/dlmm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours a per-root forbidden list (status may keep web3, never the adapter)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sdk-root-"));
    try {
      const web3Only = path.join(dir, "web3-only.ts");
      writeFileSync(web3Only, 'import { Keypair } from "@solana/web3.js";\n');
      expect(staticSdkChain(web3Only, SDK_PACKAGES)).toEqual([web3Only, "@solana/web3.js"]);
      expect(staticSdkChain(web3Only, ADAPTER_SDK_PACKAGES)).toBeNull();

      const adapter = path.join(dir, "adapter.ts");
      writeFileSync(adapter, 'import DLMM from "@meteora-ag/dlmm";\n');
      expect(staticSdkChain(adapter, ADAPTER_SDK_PACKAGES)).toEqual([adapter, "@meteora-ag/dlmm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the real cold-start roots clear of the SDK packages they are held to", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    for (const { entry, forbidden } of SDK_FREE_ROOTS) {
      expect({ entry, chain: staticSdkChain(path.join(root, entry), forbidden) }).toEqual({
        entry,
        chain: null,
      });
    }
  });
});
