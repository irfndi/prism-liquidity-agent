import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

// bigint-buffer's default node entry calls require('bindings') at module load and
// warns "bigint: Failed to load bindings" whenever the native addon is missing —
// always, inside the single-file bundle (no node_modules). Its dist/browser.js is
// the identical pure-JS implementation with no bindings require, so alias to it
// and the warning source is never bundled.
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
  entry: ["engine/index.ts"],
  format: ["esm"],
  target: "node26",
  outDir: "dist",
  clean: true,
  // Release artifacts are executed, never consumed as a library: nothing in
  // the repo, CI, or the bundle loader reads `.map` files or `dist/index.d.mts`.
  // Keeping them doubled the shipped bundle (maps alone were ~25 MB). A
  // production build ships code only; add maps back behind a debug flag/rebuild.
  sourcemap: false,
  dts: false,
  alias: {
    "bigint-buffer": bigintBufferPureJs,
  },
  // See tsdown.cli.config.ts: release bundles ship without node_modules and
  // bare imports resolve from bun's global cache — which broke v0.1.9 (issue
  // #179). Bundle every runtime dependency.
  deps: {
    neverBundle: ["bun:sqlite"],
    onlyBundle: false,
    alwaysBundle: [
      "sqlite-vec",
      /^@coral-xyz\/anchor(?:\/|$)/,
      "bs58",
      "@solana/web3.js",
      "@solana/spl-token",
      "@meteora-ag/dlmm",
      "@meteora-ag/dlmm-pro-sdk",
      // Effect is imported through its subpaths (`effect/Effect`, `effect/Layer`,
      // `effect/Schema`, …) for colder starts; a bare "effect" pattern matches
      // only the barrel and leaves those subpaths external (unresolved at runtime).
      /^effect(?:\/|$)/,
      /^zod(?:\/|$)/,
      /^viem(?:\/|$)/,
    ],
  },
});
