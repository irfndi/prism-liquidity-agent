#!/usr/bin/env bun
/**
 * Offline agent evals runner.
 *
 * Deterministic, zero-network, sub-5-second contract checks for the agent
 * surface: docs consistency, MCP/CLI parity, and safety fixtures. Run with
 * `bun run test:evals` locally or the `agent-evals` CI job.
 *
 * The suites import engine modules that pull in `engine/db.ts`, which imports
 * the generated `engine/sqlite-vec-embedded.ts` (gitignored, written by
 * `scripts/postinstall.js` / `scripts/generate-vec-embed.ts`). A fresh
 * worktree without that file would fail the import with
 * "Cannot find module './sqlite-vec-embedded.js'", so the runner generates it
 * before dynamically importing any suite.
 *
 * Usage:
 *   bun run evals/runner.ts           # human summary
 *   bun run evals/runner.ts --quiet   # failures only
 *   bun run evals/runner.ts --json    # machine-readable result
 *
 * Exit code 1 on the first failed check (remaining checks still run so the
 * report lists every broken contract in one pass).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalCheck } from "./lib/harness.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EMBED_PATH = join(ROOT, "engine", "sqlite-vec-embedded.ts");

interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
}

interface Options {
  readonly quiet: boolean;
  readonly json: boolean;
}

function ensureVecEmbed(): boolean {
  if (existsSync(EMBED_PATH)) return true;
  console.error("evals: engine/sqlite-vec-embedded.ts is missing; generating it...");
  const result = Bun.spawnSync(["bun", "run", "scripts/generate-vec-embed.ts"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((result.exitCode ?? 1) !== 0) {
    const stderr = result.stderr.toString().trim();
    console.error(
      `evals: failed to generate engine/sqlite-vec-embedded.ts (exit ${result.exitCode ?? "unknown"}).` +
        ` Run \`bun run scripts/generate-vec-embed.ts\` (or re-run \`bun install\`) and retry.` +
        (stderr.length > 0 ? `\n${stderr}` : ""),
    );
    return false;
  }
  if (!existsSync(EMBED_PATH)) {
    console.error(
      "evals: scripts/generate-vec-embed.ts exited 0 but engine/sqlite-vec-embedded.ts is still missing; re-run `bun install`.",
    );
    return false;
  }
  return true;
}

async function loadChecks(): Promise<readonly EvalCheck[]> {
  const [{ agentSurfaceChecks }, { docsChecks }] = await Promise.all([
    import("./agent-surface.eval.js"),
    import("./docs-contract.eval.js"),
  ]);
  return [...docsChecks, ...agentSurfaceChecks];
}

async function runChecks(checks: readonly EvalCheck[], options: Options): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    try {
      await check.run();
      results.push({ name: check.name, ok: true });
      if (!options.quiet && !options.json) console.log(`  ok  ${check.name}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ name: check.name, ok: false, error });
      console.error(`FAIL  ${check.name}\n      ${error}`);
    }
  }
  return results;
}

function report(results: readonly CheckResult[], elapsedMs: number, options: Options): void {
  const failed = results.filter((result) => !result.ok);
  const summary = {
    ok: failed.length === 0,
    checks: results.length,
    failed: failed.length,
    elapsedMs,
    results,
  };

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (!options.quiet && failed.length === 0) {
    console.log(`\nagent evals ok (${results.length} checks, ${elapsedMs} ms, zero network)`);
  }

  if (failed.length > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (!ensureVecEmbed()) {
    process.exitCode = 1;
    return;
  }
  const args = new Set(process.argv.slice(2));
  const options: Options = { quiet: args.has("--quiet"), json: args.has("--json") };
  const started = performance.now();
  const checks = await loadChecks();
  const results = await runChecks(checks, options);
  report(results, Math.round(performance.now() - started), options);
}

if (import.meta.main) await main();
