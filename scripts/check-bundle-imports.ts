#!/usr/bin/env bun
/**
 * PR CI gate: the emitted release bundle must be self-contained.
 *
 * `bun run build` only compiles; it never proves the output runs without
 * node_modules. Release and canary tarballs run `scripts/build-bundle.ts`, which
 * asserts that property — but PR CI never did, so unresolved bare imports
 * (`@meteora-ag/dlmm-pro-sdk` in #1009, `effect/*` subpaths in #1017) passed PR
 * CI and only failed later in the canary bundle step. This command exposes the
 * same `assertSelfContainedBundles` guard as its own step so the PR that adds
 * the dependency fails immediately.
 *
 * Usage:
 *   bun run build && bun run check:bundle-imports
 */
import { existsSync } from "node:fs";
import { assertSelfContainedBundles } from "./bundle-import-guard.js";

const DIST_ROOT = "dist";

if (!existsSync(DIST_ROOT)) {
  console.error(`✖ ${DIST_ROOT}/ is missing — run \`bun run build\` before check:bundle-imports.`);
  process.exit(1);
}

assertSelfContainedBundles(DIST_ROOT);
console.log(`✓ ${DIST_ROOT}/ is self-contained (no unresolved bare imports)`);
