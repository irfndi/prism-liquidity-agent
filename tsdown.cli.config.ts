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
  // Automatic JSX runtime from @opentui/solid for cli/tui.tsx (the root
  // tsconfig uses jsx:preserve for source runs via the bunfig preload).
  tsconfig: "tsconfig.cli.json",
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
      "effect",
      "commander",
      "@clack/prompts",
      /^@coral-xyz\/anchor(?:\/|$)/,
      /^@modelcontextprotocol\/sdk(?:\/|$)/,
      "bs58",
      "@solana/web3.js",
      "@solana/spl-token",
      "@meteora-ag/dlmm",
      /^zod(?:\/|$)/,
      // TUI stack (cli/tui.tsx): JS inlined; the native platform package
      // (@opentui/core-<os>-<arch>) is staged into the bundle tarball's
      // node_modules by scripts/build-bundle.ts (see also AX-F).
      /^@opentui\/core(?:\/|$)/,
      "@opentui/solid",
      "@opentui/solid/jsx-runtime",
      "solid-js",
      "solid-js/dist/solid.js",
    ],
  },
});
