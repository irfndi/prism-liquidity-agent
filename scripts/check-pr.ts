#!/usr/bin/env bun
/**
 * Local pre-push gate.
 *
 * One command that mirrors the fast CI gates a push has to pass, so a red PR
 * is caught before the push instead of after. Steps run in CI order and every
 * step reports `PASS <step>` / `FAIL <step>` (or `SKIP <step> (<reason>)`);
 * a failing step never hides the ones after it, and the process exits 1 with
 * the failing steps named.
 *
 * Steps: toolchain, import boundaries, file-size ratchet, unused-export
 * audit, migration-version guard, lint + knip, format:check, docs:audit,
 * anti-slop rule tests (Node-only; skipped when node is absent), agent evals,
 * Blood fixture staleness, and the changeset gate against origin/main.
 *
 * Usage:
 *   bun run scripts/check-pr.ts
 */
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

interface StepOutcome {
  readonly name: string;
  readonly outcome: "PASS" | "FAIL" | "SKIP";
  readonly detail?: string;
}

interface GateStep {
  readonly name: string;
  readonly run: () => StepOutcome;
}

function pass(name: string): StepOutcome {
  return { name, outcome: "PASS" };
}

function fail(name: string): StepOutcome {
  return { name, outcome: "FAIL" };
}

function skip(name: string, detail: string): StepOutcome {
  return { name, outcome: "SKIP", detail };
}

function runCommand(name: string, command: readonly string[]): StepOutcome {
  console.log(`\n▶ ${name}`);
  const result = Bun.spawnSync([...command], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  return (result.exitCode ?? 1) === 0 ? pass(name) : fail(name);
}

function bunStep(name: string, args: readonly string[] = []): GateStep {
  return {
    name,
    run: () => runCommand(name, ["bun", "run", name, ...args]),
  };
}

function nodeAvailable(): boolean {
  const result = Bun.spawnSync(["node", "--version"], {
    cwd: ROOT,
    stdout: "ignore",
    stderr: "ignore",
  });
  return (result.exitCode ?? 1) === 0;
}

function lintRulesStep(): GateStep {
  return {
    name: "test:lint-rules",
    run: () =>
      nodeAvailable()
        ? runCommand("test:lint-rules", ["bun", "run", "test:lint-rules"])
        : skip("test:lint-rules", "node is not available on PATH"),
  };
}

function hasOriginMain(): boolean {
  const result = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "origin/main"], {
    cwd: ROOT,
    stdout: "ignore",
    stderr: "ignore",
  });
  return (result.exitCode ?? 1) === 0;
}

function changesetStep(): GateStep {
  const name = "check:changeset";
  return {
    name,
    run: () =>
      hasOriginMain()
        ? runCommand(name, ["bun", "run", "scripts/check-changeset.ts", "--base", "origin/main"])
        : skip(name, "origin/main not found; fetch the base branch to run the changeset gate"),
  };
}

const STEPS: readonly GateStep[] = [
  bunStep("check:toolchain"),
  bunStep("check:boundaries", ["--quiet"]),
  bunStep("check:file-size", ["--quiet"]),
  bunStep("check:unused-exports", ["--quiet"]),
  bunStep("check:migrations"),
  bunStep("lint"),
  bunStep("format:check"),
  bunStep("docs:audit", ["--quiet"]),
  lintRulesStep(),
  bunStep("test:evals", ["--quiet"]),
  bunStep("check:blood-fixtures"),
  changesetStep(),
];

/** Scheduled step names, in execution order (asserted by the fleet-failure evals). */
export const GATE_STEP_NAMES: readonly string[] = STEPS.map((step) => step.name);

function report(outcome: StepOutcome): void {
  if (outcome.outcome === "SKIP") {
    console.log(`SKIP ${outcome.name} (${outcome.detail ?? "skipped"})`);
    return;
  }
  console.log(`${outcome.outcome} ${outcome.name}`);
}

function main(): void {
  const outcomes: StepOutcome[] = [];
  for (const step of STEPS) {
    const outcome = step.run();
    report(outcome);
    outcomes.push(outcome);
  }
  const failed = outcomes.filter((outcome) => outcome.outcome === "FAIL");
  if (failed.length === 0) {
    console.log(`\nPASS check:pr (${outcomes.length} steps)`);
    return;
  }
  console.error(
    `\nFAIL check:pr — failing steps: ${failed.map((outcome) => outcome.name).join(", ")}`,
  );
  process.exitCode = 1;
}

if (import.meta.main) main();
