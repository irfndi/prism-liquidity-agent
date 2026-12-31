import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

// See tsdown.config.ts: bigint-buffer's dist/browser.js is the bindings-free
// pure-JS entry, so the bundle never inlines require('bindings') and never warns.
const bigintBufferPureJs = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "node_modules/bigint-buffer/dist/browser.js",
);

// bigint-buffer is a transitive dep of @solana/web3.js; fail fast at config
// load with a clear message instead of bundling a broken alias path.
if (!existsSync(bigintBufferPureJs)) {
  throw new Error(
    "bigint-buffer (transitive dep of @solana/web3.js) is missing — run `bun install` first",
  );
}

export default defineConfig({
  entry: ["cli/index.ts"],
  format: ["esm"],
  target: "node26",
  outDir: "dist/cli",
  clean: true,
  // See tsdown.config.ts: the release bundle executes the CLI and never loads
  // its source maps, so emitting them only inflated the tarball (~25 MB).
  sourcemap: false,
  dts: false,
  alias: {
    "bigint-buffer": bigintBufferPureJs,
  },
  // Release bundles ship without node_modules and the runtime resolves bare
  // imports from bun's global cache — which can hold the WRONG effect major
  // (issue #179: v0.1.9 bundle called Context.Service against cached effect 3).
  // Bundle every runtime dependency so the artifact is version-consistent and
  // self-contained.
  deps: {
    neverBundle: ["bun:sqlite"],
    onlyBundle: false,
    alwaysBundle: [
      "sqlite-vec",
      // See tsdown.config.ts: match `effect` subpaths, not just the barrel.
      /^effect(?:\/|$)/,
      "commander",
      "@clack/prompts",
      /^@coral-xyz\/anchor(?:\/|$)/,
      /^@modelcontextprotocol\/sdk(?:\/|$)/,
      "bs58",
      "@solana/web3.js",
      "@solana/spl-token",
      "@meteora-ag/dlmm",
      "@meteora-ag/dlmm-pro-sdk",
      /^zod(?:\/|$)/,
      /^viem(?:\/|$)/,
    ],
  },
});
