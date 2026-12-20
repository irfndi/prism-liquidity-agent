#!/usr/bin/env node
/**
 * Anti-slop Oxlint rule-test runner (Node only).
 *
 * Every `*.test.ts` in this directory is a standalone script built on
 * `RuleTester` from `oxlint/plugins-dev`. RuleTester drives oxlint's
 * raw-transfer parser, which refuses to run outside Node >= 22 — under Bun
 * it throws "`RuleTester` is not supported on ... other runtimes" — so these
 * tests can never join the Bun/vitest suite. They run here instead: each
 * test file as its own Node process (RuleTester keeps module-level lint
 * state, so isolation matters), discovered by glob so a new rule test is
 * gated automatically instead of needing a list edit.
 *
 * Invoked as `bun run test:lint-rules` (the script shells out to `node`)
 * and by the CI lint job. Exits 1 if any file fails, times out, contains no
 * `RuleTester...run(` call (an emptied test would otherwise pass silently),
 * or if no test files are found at all.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// SAFETY: `Bun` is only defined under the Bun runtime; typeof keeps this
// ReferenceError-free under Node.
if (typeof Bun !== "undefined") {
  console.error(
    "[lint-rule-tests] RuleTester (oxlint/plugins-dev) does not run under Bun. " +
      "Re-run via `bun run test:lint-rules`, which invokes this runner with Node.",
  );
  process.exit(1);
}

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "", 10);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  console.error(
    `[lint-rule-tests] Node >= 22 is required (RuleTester raw-transfer parser); found ${process.version}. ` +
      "CI pins Node via NODE_VERSION in .github/workflows/ci.yml.",
  );
  process.exit(1);
}

function discoverTests(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...discoverTests(path));
    else if (entry.isFile() && entry.name.endsWith(".test.ts")) found.push(path);
  }
  return found;
}

const testFiles = discoverTests(here).sort();
if (testFiles.length === 0) {
  console.error(`[lint-rule-tests] no *.test.ts files found under ${relative(process.cwd(), here)}`);
  process.exit(1);
}

const failures = [];
let runCases = 0;
for (const file of testFiles) {
  const label = relative(process.cwd(), file);
  const source = readFileSync(file, "utf8");
  const cases = source.match(/\.run\(/g)?.length ?? 0;
  if (!source.includes("RuleTester") || cases === 0) {
    failures.push(`${label}: no RuleTester run() call found (emptied test would silently pass)`);
    console.error(`FAIL ${label}: no RuleTester run() call found`);
    continue;
  }
  runCases += cases;
  // --experimental-strip-types: needed on Node 22.6-22.17, a no-op (still
  // accepted) on >= 22.18 / 23.6+ where stripping is on by default.
  const result = spawnSync(process.execPath, ["--experimental-strip-types", file], {
    cwd: process.cwd(),
    stdio: "inherit",
    timeout: 120_000,
  });
  if (result.error !== undefined) {
    failures.push(`${label}: failed to spawn (${result.error.message})`);
    console.error(`FAIL ${label}: failed to spawn: ${result.error.message}`);
  } else if (result.status !== 0) {
    failures.push(`${label}: exited ${result.status ?? "by signal"} (RuleTester assertion failed)`);
    console.error(`FAIL ${label}: exit code ${String(result.status)}`);
  } else {
    console.log(`ok ${label}`);
  }
}

if (failures.length > 0) {
  console.error(`[lint-rule-tests] ${failures.length}/${testFiles.length} test files failed:`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `[lint-rule-tests] passed: ${testFiles.length} test files, ${runCases} RuleTester.run cases (Node ${process.versions.node})`,
);
