import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserConfig } from "tsdown";
import { describe, expect, it } from "vitest";
import { unresolvedBundleImports } from "../scripts/bundle-import-guard.js";
import cliBundleConfig from "../tsdown.cli.config.js";
import engineBundleConfig from "../tsdown.config.js";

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
