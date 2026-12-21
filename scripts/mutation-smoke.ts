#!/usr/bin/env bun
/**
 * Mutation smoke gate — zero-dependency poor-man's mutation testing.
 *
 * Stryker cannot run on this repo's pinned TypeScript 7 (`tsc`'s
 * `parseConfigFileTextToJson` API was removed; Stryker's tsconfig
 * preprocessor crashes on it). So instead of a general mutator, this script
 * applies a set of CURATED semantic mutants across the pure kernels and safety
 * boundaries (pnl / fee-capture / cooldown / sizing / risk / TA / settlement /
 * proposal queue), runs each mutant's targeted tests, and
 * requires every mutant to be KILLED (at least one targeted test fails).
 * A surviving mutant means the targeted suite would not catch that exact
 * regression — the same signal a full mutation run exists to produce, for
 * the arithmetic that protects the ledger.
 *
 * Safety: the script refuses to start when a target file already has
 * uncommitted changes (git diff), restores each file in a `finally`, and
 * verifies the restoration byte-for-byte. Test runs are ASYNC subprocesses
 * (Bun.spawnSync blocks the event loop and defers JS signal callbacks):
 * SIGINT/SIGTERM/SIGHUP handlers record the signal and kill the active
 * child, the awaiting run resolves abnormally, the finally restores the
 * mutant, and the loop stops before any next mutant. A mutant whose search
 * string occurs != 1 time is a setup error, never a guess. A baseline
 * (unmutated) targeted run must pass first, so a pre-existing failure can
 * never masquerade as a kill; a mutant run that times out / is signalled /
 * exits non-1 is an ERROR, not a kill (only vitest exit 1 counts).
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
    search: "return Math.max(swap + 2 * tx + harvestRate * ageDays, 0);",
    replace: "return Math.max(swap + 1 * tx + harvestRate * ageDays, 0);",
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
    search: "const priorFees = Math.max(0, row.feesUsd - row.sweepFeeUsd);",
    replace: "const priorFees = Math.max(0, row.feesUsd + row.sweepFeeUsd);",
    tests: ["bench/pnl-audit.test.ts"],
  },
  {
    name: "risk EXIT precedence: capital-protection EXIT gated on confidence",
    file: "engine/risk-service.ts",
    search: 'if (decision.action === "EXIT") {',
    replace: 'if (decision.action === "EXIT" && decision.confidence > 2) {',
    tests: ["bench/risk-exit-precedence.test.ts"],
  },
  {
    name: "settlement actualization: residual identity adds realized instead of subtracting",
    file: "engine/autonomous/settlement-actualization.ts",
    search:
      "input.withdrawnNetUsd +\n    input.priorFeesUsd +\n    input.rewardsUsd -\n    input.depositedUsd -\n    input.actualRealizedUsd",
    replace:
      "input.withdrawnNetUsd +\n    input.priorFeesUsd +\n    input.rewardsUsd -\n    input.depositedUsd +\n    input.actualRealizedUsd",
    tests: ["bench/program-autonomous-token.test.ts"],
  },
  {
    name: "settlement proceeds: v39 direct-leg total ignored (falls back to v35 SOL-only)",
    file: "engine/autonomous/settlement-actualization.ts",
    search: "const directLegUsd = position.settlementDirectLegProceedsUsd;",
    replace: "const directLegUsd = null;",
    tests: ["bench/program-autonomous-token.test.ts"],
  },
  {
    name: "min-ticket boundary: equal-to-minimum ticket rejected (strict < becomes <=)",
    file: "engine/entry-sizing.ts",
    search: "return sizeUsd < minTicketUsd;",
    replace: "return sizeUsd <= minTicketUsd;",
    tests: ["bench/entry-sizing.test.ts"],
  },
  {
    name: "dynamic max-pct cap: inverted from min to max (breaches equity percentage ceiling)",
    file: "engine/entry-sizing.ts",
    search: "return Math.min(staticMax, dynamicMax);",
    replace: "return Math.max(staticMax, dynamicMax);",
    tests: ["bench/entry-sizing.test.ts"],
  },
  {
    name: "dynamic min-pct floor: multiplies instead of divides by equity*pct",
    file: "engine/entry-sizing.ts",
    search: "const dynamicMin = pct > 0 && equity > 0 ? equity * pct : 0;",
    replace: "const dynamicMin = pct > 0 && equity > 0 ? equity / pct : 0;",
    tests: ["bench/entry-sizing.test.ts"],
  },
  {
    name: "safety pause: EXIT blocked alongside new-capital actions",
    file: "engine/autonomous/safety-pauses.ts",
    search: 'return action === "EXIT" || action === "HOLD";',
    replace: 'return action === "HOLD";',
    tests: ["bench/program-autonomous-token.test.ts"],
  },
  {
    name: "safety pause: shadow mode starts blocking decisions",
    file: "engine/autonomous/safety-pauses.ts",
    search: 'if (autonomousMode === "shadow") return null;',
    replace: 'if (autonomousMode === "shadow" && false) return null;',
    tests: ["bench/program-autonomous-token.test.ts"],
  },
  {
    name: "settlement both-legs-or-NULL: $0-output positive-intent leg accepted",
    file: "engine/autonomous/settlement-actualization.ts",
    search: "(!jobHasPositiveIntent(job) || job.outputUsd > 0)",
    replace: "(!jobHasPositiveIntent(job) || job.outputUsd >= 0)",
    tests: [
      "bench/program-autonomous-token.test.ts",
      "bench/property-invariants-and-api-fuzz.test.ts",
    ],
  },
  {
    name: "settlement both-legs-or-NULL: unpriced direct leg treated as priced",
    file: "engine/autonomous/settlement-actualization.ts",
    search: "const directPriced = directProceedsUsd !== null;",
    replace: "const directPriced = true;",
    tests: ["bench/program-autonomous-token.test.ts"],
  },
  {
    name: "TA profit-only gate: admits losing projected P&L",
    file: "engine/ta-exhaustion.ts",
    search: "return Number.isFinite(netPnlUsd) && netPnlUsd >= minimum;",
    replace: "return Number.isFinite(netPnlUsd);",
    tests: ["bench/ta-exhaustion.test.ts"],
  },
  {
    name: "proposal approved-protection: same-pool insert replaces a human-approved row",
    file: "engine/db/proposals.ts",
    search: 'const approved = samePool.find((row) => row.status === "approved");',
    replace: 'const approved = samePool.find((row) => row.status === "rejected");',
    tests: ["bench/proposals-db.test.ts"],
  },
  {
    name: "risk position size cap: ignores existing pool exposure (doubles headroom)",
    file: "engine/risk-service.ts",
    search: "if (decision.positionSizeUsd <= maxSize) {",
    replace: "if (decision.positionSizeUsd <= maxSize * 2) {",
    tests: ["bench/multi-position.test.ts"],
  },
  {
    name: "cooldown merge: shorter exit write replaces active longer horizon",
    file: "engine/cooldown.ts",
    search: "cooldownUntil: Math.max(existingUntil, candidateUntil),",
    replace: "cooldownUntil: candidateUntil,",
    tests: ["bench/cooldown-density.test.ts"],
  },
  {
    name: "rotation arm freshness: future timestamp accepted as fresh",
    file: "engine/market-runner.ts",
    search: "return ageMs >= 0 && ageMs < ttlMs;",
    replace: "return ageMs < ttlMs;",
    tests: ["bench/market-runner.test.ts"],
  },
  {
    name: "copy-signal health: future-skewed envelope age left negative",
    file: "engine/copy-signal-feed.ts",
    search: "const ageMs = Math.max(0, now - newest);",
    replace: "const ageMs = now - newest;",
    tests: ["bench/copy-signal-feed.test.ts", "bench/copy-signal-v2.test.ts"],
  },
  {
    name: "token metadata cache: future fetchedAt trusted as non-stale",
    file: "engine/token-metadata-cache.ts",
    search: "if (fetchedAt > now) return true;\n  return now - fetchedAt > TOKEN_META_HARD_TTL_MS;",
    replace: "return now - fetchedAt > TOKEN_META_HARD_TTL_MS;",
    tests: ["bench/token-metadata-cache.test.ts"],
  },
  {
    name: "metadata price layer: future priceFetchedAt accepted as fresh",
    file: "engine/adapter/live/prices-and-metadata.ts",
    search: "metadataFetchedAt > now ||",
    replace: "false ||",
    tests: ["bench/adapter-prices.test.ts"],
  },
  {
    name: "copy-signal consumer: failed feed fetch re-hits feed for every decision",
    file: "engine/copy-trading-signals.ts",
    search:
      "const backsOff = feedFailure !== null && feedFailure.key === feedKey && now < feedFailure.retryAt;",
    replace: "const backsOff = false;",
    tests: ["bench/copy-trading-signals.test.ts"],
  },
];

const BASELINE_TESTS: ReadonlyArray<string> = [
  "bench/property-pnl.test.ts",
  "bench/pnl-audit.test.ts",
  "bench/fee-capture.test.ts",
  "bench/property-cooldown.test.ts",
  "bench/risk-exit-precedence.test.ts",
  "bench/program-autonomous-token.test.ts",
  "bench/entry-sizing.test.ts",
  "bench/ta-exhaustion.test.ts",
  "bench/proposals-db.test.ts",
  "bench/multi-position.test.ts",
  "bench/property-invariants-and-api-fuzz.test.ts",
  "bench/cooldown-density.test.ts",
  "bench/market-runner.test.ts",
  "bench/copy-signal-feed.test.ts",
  "bench/copy-signal-v2.test.ts",
  "bench/copy-trading-signals.test.ts",
  "bench/token-metadata-cache.test.ts",
  "bench/adapter-prices.test.ts",
];

interface RunOutcome {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly outputTail: string;
}

/**
 * Runs vitest ASYNCHRONOUSLY: `Bun.spawnSync` blocks the event loop and
 * defers JS signal callbacks until it returns — a SIGTERM during a mutant run
 * could then be handled only after later mutants had started.
 * With async waiting, the handler runs promptly: it records the signal and
 * kills the active child; the awaiting runTests resolves abnormally, the
 * finally restores the mutant file, and the loop stops before any next mutant.
 */
let activeChild: { kill: () => void } | null = null;
let cancelledSignal: "SIGINT" | "SIGTERM" | "SIGHUP" | null = null;

async function runTests(files: ReadonlyArray<string>): Promise<RunOutcome> {
  const proc = Bun.spawn([process.execPath, "--bun", "vitest", "run", ...files], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  activeChild = proc;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, 240_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return {
      exitCode: timedOut || cancelledSignal !== null ? null : exitCode,
      signalCode: timedOut ? "timeout" : cancelledSignal,
      outputTail: (stdout + stderr).slice(-1500),
    };
  } finally {
    clearTimeout(timer);
    activeChild = null;
  }
}

/** In-flight mutant awaiting restore (its finally also restores; belt and braces). */
let pendingRestore: { readonly path: string; readonly content: string } | null = null;

function restorePending(): void {
  if (pendingRestore !== null) {
    writeFileSync(pendingRestore.path, pendingRestore.content);
    pendingRestore = null;
  }
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

function installSignalHandlers(): void {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) {
    process.on(signal, () => {
      cancelledSignal = signal;
      activeChild?.kill();
    });
  }
}

function exitCodeForSignal(): number {
  if (cancelledSignal === null) return 1;
  return SIGNAL_EXIT_CODES[cancelledSignal];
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
async function checkMutant(mutant: Mutant): Promise<boolean> {
  const path = join(ROOT, mutant.file);
  const original = applyMutant(mutant);
  pendingRestore = { path, content: original };
  try {
    const outcome = await runTests(mutant.tests);
    if (outcome.exitCode === 1) return true;
    if (outcome.exitCode === 0) return false;
    throw new Error(
      `${mutant.name}: test run ended abnormally (exit=${String(outcome.exitCode)}, signal=${outcome.signalCode ?? "none"}); tail:\n${outcome.outputTail}`,
    );
  } finally {
    restoreMutant(path, original);
  }
}

async function main(): Promise<void> {
  installSignalHandlers();
  refuseDirtyTargets();
  console.log("== mutation baseline (unmutated targeted tests must pass) ==");
  const baseline = await runTests(BASELINE_TESTS);
  if (baseline.exitCode !== 0) {
    console.error(
      `FAIL: baseline targeted tests already failing (exit=${String(baseline.exitCode)}, signal=${baseline.signalCode ?? "none"}); tail:\n${baseline.outputTail}`,
    );
    process.exit(1);
  }
  const { survivors, setupErrors } = await runAllMutants();
  restorePending();
  if (cancelledSignal !== null) {
    console.error(
      `\nCANCELLED by ${cancelledSignal} — in-flight mutant restored, remaining mutants not run.`,
    );
    process.exit(exitCodeForSignal());
  }
  if (survivors.length > 0) {
    console.error(
      `\nFAIL: ${survivors.length} mutant(s) survived — the targeted suites miss real regressions:`,
    );
    for (const name of survivors) console.error(`  - ${name}`);
  }
  if (setupErrors.length > 0) {
    console.error(
      `\nFAIL: ${setupErrors.length} mutant(s) could not be applied or run — fix the harness before trusting a green:`,
    );
    for (const entry of setupErrors) console.error(`  - ${entry}`);
  }
  if (survivors.length > 0 || setupErrors.length > 0) process.exit(1);
  console.log(`\nOK: all ${MUTANTS.length} mutants killed.`);
}

interface MutantRunResult {
  readonly survivors: ReadonlyArray<string>;
  readonly setupErrors: ReadonlyArray<string>;
}

/**
 * Run every mutant in order until cancellation. A harness failure (stale
 * search string, abnormal test-run exit) is a SETUP-ERROR, never reported as
 * a survivor — the two diagnoses need different fixes.
 */
async function runAllMutants(): Promise<MutantRunResult> {
  const survivors: string[] = [];
  const setupErrors: string[] = [];
  for (const mutant of MUTANTS) {
    if (cancelledSignal !== null) break;
    try {
      const killed = await checkMutant(mutant);
      if (cancelledSignal !== null) break;
      console.log(`${killed ? "KILLED  " : "SURVIVED"}  ${mutant.name}`);
      if (!killed) survivors.push(mutant.name);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`SETUP-ERROR ${mutant.name}: ${detail}`);
      setupErrors.push(`${mutant.name}: ${detail}`);
    }
  }
  return { survivors, setupErrors };
}

main().catch((error) => {
  restorePending();
  console.error(
    `FAIL: mutation-smoke crashed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(cancelledSignal === null ? 1 : exitCodeForSignal());
});
