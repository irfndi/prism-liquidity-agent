#!/usr/bin/env bun
/**
 * Offline agent evals runner.
 *
 * Deterministic, zero-network, sub-5-second contract checks for the agent
 * surface: docs consistency, MCP/CLI parity, and safety fixtures. Run with
 * `bun run test:evals` locally or the `agent-evals` CI job.
 *
 * Usage:
 *   bun run evals/runner.ts           # human summary
 *   bun run evals/runner.ts --quiet   # failures only
 *   bun run evals/runner.ts --json    # machine-readable result
 *
 * Exit code 1 on the first failed check (remaining checks still run so the
 * report lists every broken contract in one pass).
 */
import { agentSurfaceChecks } from "./agent-surface.eval.js";
import { docsChecks } from "./docs-contract.eval.js";
import type { EvalCheck } from "./lib/harness.js";

const checks: readonly EvalCheck[] = [...docsChecks, ...agentSurfaceChecks];

interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const quiet = args.has("--quiet");
  const json = args.has("--json");
  const started = performance.now();
  const results: CheckResult[] = [];

  for (const check of checks) {
    try {
      await check.run();
      results.push({ name: check.name, ok: true });
      if (!quiet && !json) console.log(`  ok  ${check.name}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ name: check.name, ok: false, error });
      console.error(`FAIL  ${check.name}\n      ${error}`);
    }
  }

  const elapsedMs = Math.round(performance.now() - started);
  const failed = results.filter((result) => !result.ok);
  const summary = {
    ok: failed.length === 0,
    checks: results.length,
    failed: failed.length,
    elapsedMs,
    results,
  };

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (!quiet && failed.length === 0) {
    console.log(`\nagent evals ok (${results.length} checks, ${elapsedMs} ms, zero network)`);
  }

  if (failed.length > 0) process.exitCode = 1;
}

if (import.meta.main) await main();
