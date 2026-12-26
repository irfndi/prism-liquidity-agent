import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "tsdown";
import { describe, expect, it } from "vitest";
import { unresolvedBundleImports } from "../scripts/bundle-import-guard.js";
import cliBundleConfig from "../tsdown.cli.config.js";
import engineBundleConfig from "../tsdown.config.js";

const ciWorkflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url)),
  "utf8",
);

/** Extract the YAML block for one top-level job (two-space indentation). */
function ciJobBlock(name: string): string {
  const marker = `\n  ${name}:\n`;
  const start = ciWorkflow.indexOf(marker);
  if (start === -1) throw new Error(`missing ci.yml job ${name}`);
  const rest = ciWorkflow.slice(start + marker.length);
  const next = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

/** Both release configs use the array form; other forms are out of scope here. */
function alwaysBundlePatterns(config: UserConfig): ReadonlyArray<string | RegExp> {
  const bundle = config.deps?.alwaysBundle;
  return Array.isArray(bundle) ? bundle : [];
}

/** Mirrors tsdown's matching for the exact strings and regexes used here. */
function matchesAlwaysBundle(pattern: string | RegExp, specifier: string): boolean {
  return pattern instanceof RegExp ? pattern.test(specifier) : pattern === specifier;
}

describe("release bundle import guard", () => {
  it("bundles Effect subpath imports in both release configs", () => {
    for (const [name, config] of [
      ["tsdown.config.ts", engineBundleConfig],
      ["tsdown.cli.config.ts", cliBundleConfig],
    ] as const) {
      const patterns = alwaysBundlePatterns(config);
      for (const specifier of ["effect", "effect/Effect", "effect/Schema"]) {
        expect(
          patterns.some((pattern) => matchesAlwaysBundle(pattern, specifier)),
          `${name} deps.alwaysBundle must cover ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it("runs the bundle self-containment check in CI's build job right after the build", () => {
    const build = ciJobBlock("build");
    const buildStep = build.indexOf("- name: Build engine bundle");
    const guardStep = build.indexOf("- name: Check bundle self-containment");
    expect(buildStep).toBeGreaterThan(-1);
    expect(guardStep).toBeGreaterThan(buildStep);
    expect(build.slice(guardStep)).toContain("run: bun run check:bundle-imports");
    // The guard must be the very next step after the bundle is emitted, so the
    // check always scans fresh output; it runs only in the build job because
    // that is the job every PR executes.
    const afterBuild = build.slice(buildStep + 1);
    const nextStep = afterBuild.search(/\n {6}- name:/);
    expect(nextStep).toBeGreaterThan(-1);
    expect(afterBuild.slice(nextStep + 1).split("\n")[0]).toBe(
      "      - name: Check bundle self-containment",
    );
    expect(ciWorkflow.match(/run: bun run check:bundle-imports/g)).toHaveLength(1);
  });

  it("flags unresolved bare imports including subpaths while allowing builtins and chunks", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-bundle-import-guard-"));
    try {
      mkdirSync(join(root, "cli"), { recursive: true });
      writeFileSync(
        join(root, "cli", "index.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "path";',
          'import { chunk } from "./chunk-abc.mjs";',
          'import { BN } from "@coral-xyz/anchor";',
          'import { bytes } from "@coral-xyz/anchor/dist/cjs/utils/bytes";',
          'const zod = await import("zod/v4");',
          'const re = /import "not-a-real-import"/;',
          '// from "comment-import" should be ignored',
          "const generated = 'require(\"codegen-only-module\")';",
        ].join("\n"),
      );
      expect(unresolvedBundleImports(root)).toEqual([
        "cli/index.mjs: @coral-xyz/anchor",
        "cli/index.mjs: @coral-xyz/anchor/dist/cjs/utils/bytes",
        "cli/index.mjs: zod/v4",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows Bun/Node builtins and chunks", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-bundle-import-guard-ok-"));
    try {
      writeFileSync(
        join(root, "index.mjs"),
        [
          'import { Database } from "bun:sqlite";',
          'import { createRequire } from "node:module";',
          'import "buffer";',
          'const local = await import("./local.mjs");',
        ].join("\n"),
      );
      expect(unresolvedBundleImports(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
