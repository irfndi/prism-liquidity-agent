import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unresolvedBundleImports } from "../scripts/bundle-import-guard.js";

describe("release bundle import guard", () => {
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

  it("allows Bun/Node builtins, chunks, and the lazy OpenTUI native package", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-bundle-import-guard-ok-"));
    try {
      writeFileSync(
        join(root, "index.mjs"),
        [
          'import { Database } from "bun:sqlite";',
          'import { createRequire } from "node:module";',
          'import "buffer";',
          'import { native } from "@opentui/core-linux-x64";',
          'const local = await import("./local.mjs");',
        ].join("\n"),
      );
      expect(unresolvedBundleImports(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
