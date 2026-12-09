#!/usr/bin/env bun
/**
 * Mutation smoke gate — zero-dependency poor-man's mutation testing.
 *
 * Stryker cannot run on this repo's pinned TypeScript 7 (`tsc`'s
 * `parseConfigFileTextToJson` API was removed; Stryker's tsconfig
 * preprocessor crashes on it). So instead of a general mutator, this script
 * applies a small set of CURATED semantic mutants to the pure kernels
 * (pnl / fee-capture / cooldown), runs each mutant's targeted tests, and
 * requires every mutant to be KILLED (at least one targeted test fails).
 * A surviving mutant means the targeted suite would not catch that exact
 * regression — the same signal a full mutation run exists to produce, for
 * the arithmetic that protects the ledger.
 *
 * Safety: the script refuses to start when a target file already has
 * uncommitted changes (git diff), restores each file in a `finally`, installs
 * SIGINT/SIGTERM/SIGHUP handlers that restore the in-flight mutant before
 * exiting (a bare `finally` does NOT run on signal death — and this repo
 * mandates `timeout 300`, which SIGTERMs long runs), and verifies the
 * restoration byte-for-byte. A mutant whose search string occurs != 1 time
 * is a setup error, never a guess. A baseline (unmutated) targeted run must
 * pass first, so a pre-existing failure can never masquerade as a kill; a
 * mutant run that times out / is signalled / exits non-1 is an ERROR, not a
 * kill (only a genuine vitest failure exit 1 counts).
 *
 * Usage: bun run scripts/mutation-smoke.ts   (or: bun run test:mutation)
 * Exit 1 if the baseline fails, a mutant survives, or a mutant cannot be
 * applied. Runs in CI weekly + on demand (.github/workflows/mutation.yml);
 * intentionally NOT part of the per-PR verify gate (minutes, not seconds).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

interface Mutant {
  readonly name: string;
  readonly file: string;
  readonly search: string;
  readonly replace: string;
  readonly tests: ReadonlyArray<string>;
}

const MUTANTS: ReadonlyArray<Mutant> = [
  {
    name: "pnl realized: cost basis added instead of subtracted",
    file: "engine/pnl.ts",
    search: "+ cumulativeRewardsClaimedUsd - costBasisUsd;",
    replace: "+ cumulativeRewardsClaimedUsd + costBasisUsd;",
    tests: ["bench/property-pnl.test.ts", "bench/pnl-audit.test.ts"],
  },
  {
    name: "pnl fee APR: annualization inverted (age/year instead of year/age)",
    file: "engine/pnl.ts",
    search: "(feesClaimedUsd / costBasisUsd) * (YEAR_MS / ageMs) * 100",
    replace: "(feesClaimedUsd / costBasisUsd) * (ageMs / YEAR_MS) * 100",
    tests: ["bench/property-pnl.test.ts"],
  },
  {
    name: "fee-capture live costs: only one tx charged instead of entry+exit",
    file: "engine/fee-capture.ts",
    search: "return Math.max(swap * params.positionSizeUsd + 2 * tx + harvestRate * ageDays, 0);",
    replace: "return Math.max(swap * params.positionSizeUsd + 1 * tx + harvestRate * ageDays, 0);",
    tests: ["bench/fee-capture.test.ts"],
  },
  {
    name: "fee-capture paper costs: round trip halved to one swap leg+tx",
    file: "engine/fee-capture.ts",
    search: "const roundTrip = 2 * swap * params.positionSizeUsd + 2 * tx;",
    replace: "const roundTrip = 1 * swap * params.positionSizeUsd + 1 * tx;",
    tests: ["bench/fee-capture.test.ts"],
  },
  {
    name: "cooldown OOR escalation: threshold off by one (>= becomes >)",
    file: "engine/cooldown.ts",
    search: "consecutiveOorExits + 1 >= config.maxOorCooldownExits",
    replace: "consecutiveOorExits + 1 > config.maxOorCooldownExits",
    tests: ["bench/property-cooldown.test.ts"],
  },
  {
    name: "cooldown interpolation: span widened by the floor instead of narrowed",
    file: "engine/cooldown.ts",
    search: "ceilingMs - t * (ceilingMs - floorMs)",
    replace: "ceilingMs - t * (ceilingMs + floorMs)",
    tests: ["bench/property-cooldown.test.ts"],
  },
  {
    name: "pnl-audit identity: exit sweep double-counted instead of backed out",
    file: "engine/pnl-audit.ts",
    search: "Math.max(0, row.feesUsd - row.sweepFeeUsd)",
    replace: "Math.max(0, row.feesUsd + row.sweepFeeUsd)",
    tests: ["bench/pnl-audit.test.ts"],
  },
];

const BASELINE_TESTS: ReadonlyArray<string> = [
  "bench/property-pnl.test.ts",
  "bench/pnl-audit.test.ts",
  "bench/fee-capture.test.ts",
  "bench/property-cooldown.test.ts",
];

interface RunOutcome {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly outputTail: string;
}

function runTests(files: ReadonlyArray<string>): RunOutcome {
  const result = Bun.spawnSync([process.execPath, "--bun", "vitest", "run", ...files], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const text = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
  return {
    exitCode: result.exitCode,
    signalCode: result.signalCode == null ? null : String(result.signalCode),
    outputTail: text.slice(-1500),
  };
}

/** In-flight mutant awaiting restore, for the signal handlers below. */
let pendingRestore: { readonly path: string; readonly content: string } | null = null;

function restorePending(): void {
  if (pendingRestore !== null) {
    writeFileSync(pendingRestore.path, pendingRestore.content);
    pendingRestore = null;
  }
}

function installSignalHandlers(): void {
  const exits = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const;
  for (const [signal, code] of exits) {
    process.on(signal, () => {
      restorePending();
      process.exit(code);
    });
  }
}

/** Refuse to run over uncommitted edits to a mutant target (restore would clobber them). */
function refuseDirtyTargets(): void {
  const targets = [...new Set(MUTANTS.map((m) => m.file))];
  const result = Bun.spawnSync(["git", "-C", ROOT, "diff", "--quiet", "--", ...targets], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode === 1) {
    console.error(
      `FAIL: mutant target(s) have uncommitted changes — commit or stash first:\n  ${targets.join("\n  ")}`,
    );
    process.exit(1);
  }
}

function applyMutant(mutant: Mutant): string {
  const path = join(ROOT, mutant.file);
  const original = readFileSync(path, "utf8");
  const occurrences = original.split(mutant.search).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `${mutant.name}: search string occurs ${occurrences}x in ${mutant.file} (expected exactly 1) — mutant stale, refusing to guess`,
    );
  }
  writeFileSync(path, original.replace(mutant.search, mutant.replace));
  return original;
}

function restoreMutant(path: string, original: string): void {
  writeFileSync(path, original);
  pendingRestore = null;
  if (readFileSync(path, "utf8") !== original) {
    throw new Error(`restore verification failed for ${path} — file differs from original`);
  }
}

/**
 * True when the mutant is killed (targeted tests genuinely fail, vitest
 * exit 1). Exit 0 = survived. Anything else (timeout/signal/other) throws —
 * infra noise must never masquerade as a kill. Restores the file.
 */
function checkMutant(mutant: Mutant): boolean {
  const path = join(ROOT, mutant.file);
  const original = applyMutant(mutant);
  pendingRestore = { path, content: original };
  try {
    const outcome = runTests(mutant.tests);
    if (outcome.exitCode === 1) return true;
    if (outcome.exitCode === 0) return false;
    throw new Error(
      `${mutant.name}: test run ended abnormally (exit=${String(outcome.exitCode)}, signal=${outcome.signalCode ?? "none"}); tail:\n${outcome.outputTail}`,
    );
  } finally {
    restoreMutant(path, original);
  }
}

function main(): void {
  installSignalHandlers();
  refuseDirtyTargets();
  console.log("== mutation baseline (unmutated targeted tests must pass) ==");
  const baseline = runTests(BASELINE_TESTS);
  if (baseline.exitCode !== 0) {
    console.error(
      `FAIL: baseline targeted tests already failing (exit=${String(baseline.exitCode)}, signal=${baseline.signalCode ?? "none"}); tail:\n${baseline.outputTail}`,
    );
    process.exit(1);
  }
  const survivors: string[] = [];
  for (const mutant of MUTANTS) {
    let killed = false;
    try {
      killed = checkMutant(mutant);
    } catch (error) {
      console.error(
        `SETUP-ERROR ${mutant.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    console.log(`${killed ? "KILLED  " : "SURVIVED"}  ${mutant.name}`);
    if (!killed) survivors.push(mutant.name);
  }
  if (survivors.length > 0) {
    console.error(
      `\nFAIL: ${survivors.length} mutant(s) survived — the targeted suites miss real regressions:`,
    );
    for (const name of survivors) console.error(`  - ${name}`);
    process.exit(1);
  }
  console.log(`\nOK: all ${MUTANTS.length} mutants killed.`);
}

main();
