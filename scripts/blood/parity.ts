// Blood parity gate: diffs the TypeScript oracle against the Blood port of the
// pool-score integer kernels over the committed fixture table.
//
// Two checks, both must pass before the Blood leg counts as agreeing:
//   1. The fixture's expected values still match what the TypeScript oracle
//      computes today (a stale fixture is a failure, not a pass).
//   2. Every row's penalty bps and final centi match the Blood binary's answer.
//
// The Blood leg is OPTIONAL and non-blocking by design (Blood is pre-alpha):
// with no binary available this prints a SKIP and exits 0, exactly like the
// Lean harness's local skip. The dedicated CI job sets BLOOD_PARITY_REQUIRED=1
// so a missing toolchain fails there instead of silently skipping.
//
// Usage: bun run scripts/blood/parity.ts [--build]
//   BLOOD_BIN=/path/to/prism-blood-kernels   use an existing binary
//   BLOOD_PARITY_REQUIRED=1                  skip becomes a failure

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { poolScoreFinalCenti, poolScorePenaltyBps } from "../../engine/pool-score.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");
const FIXTURE = join(PACKAGE_DIR, "fixtures/pool-score-cases.json");
const BUILT_BIN = join(PACKAGE_DIR, ".out/prism-blood-kernels");

interface FixtureRow {
  readonly name: string;
  readonly depth_known: boolean;
  readonly depth_usd: number;
  readonly turnover_milli: number;
  readonly fee_bps: number;
  readonly fee_ceiling_bps: number;
  readonly fees_measured: boolean;
  readonly age_known: boolean;
  readonly age_hours: number;
  readonly snapshots_provided: boolean;
  readonly valid_snapshots: number;
  readonly volume24h_usd: number;
  readonly weighted_centi: number;
  readonly expectedPenaltyBps: number;
  readonly expectedFinalCenti: number;
}

interface BloodRow {
  readonly name: string;
  readonly penaltyBps: number;
  readonly finalCenti: number;
}

const required = process.env.BLOOD_PARITY_REQUIRED === "1";

const fixtureRowSchema = z.object({
  name: z.string(),
  depth_known: z.boolean(),
  depth_usd: z.number(),
  turnover_milli: z.number(),
  fee_bps: z.number(),
  fee_ceiling_bps: z.number(),
  fees_measured: z.boolean(),
  age_known: z.boolean(),
  age_hours: z.number(),
  snapshots_provided: z.boolean(),
  valid_snapshots: z.number(),
  volume24h_usd: z.number(),
  weighted_centi: z.number(),
  expectedPenaltyBps: z.number(),
  expectedFinalCenti: z.number(),
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

const bloodRowSchema = z.object({
  name: z.string(),
  penaltyBps: z.number(),
  finalCenti: z.number(),
  finalScore: z.number().optional(),
});

const bloodOutputSchema = z.array(bloodRowSchema);

function loadCases(): ReadonlyArray<FixtureRow> {
  const parsed = fixtureSchema.safeParse(JSON.parse(readFileSync(FIXTURE, "utf8")));
  if (!parsed.success) {
    throw new Error(`fixture is malformed (${FIXTURE}): ${parsed.error.message}`);
  }
  return parsed.data.cases;
}

/** Check 1: the fixture is still a snapshot of current TypeScript behaviour. */
function checkFixtureFreshness(cases: ReadonlyArray<FixtureRow>): string[] {
  const stale: string[] = [];
  for (const c of cases) {
    const bps = poolScorePenaltyBps({
      depthUsd: c.depth_known ? c.depth_usd : null,
      turnoverMilli: c.turnover_milli,
      volume24hUsd: c.volume24h_usd,
      feeRateBps: c.fees_measured ? c.fee_bps : null,
      feeRateCeilingBps: c.fee_ceiling_bps,
      ageHours: c.age_known ? c.age_hours : null,
      snapshotsProvided: c.snapshots_provided,
      validSnapshotCount: c.valid_snapshots,
    }).bps;
    const centi = poolScoreFinalCenti(c.weighted_centi, bps);
    if (bps !== c.expectedPenaltyBps || centi !== c.expectedFinalCenti) {
      stale.push(
        `${c.name}: TS now says bps=${bps} centi=${centi}, fixture says bps=${c.expectedPenaltyBps} centi=${c.expectedFinalCenti}`,
      );
    }
  }
  return stale;
}

function hasBlood(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function resolveBinary(rebuild: boolean): string | undefined {
  if (process.env.BLOOD_BIN) {
    return existsSync(process.env.BLOOD_BIN) ? process.env.BLOOD_BIN : undefined;
  }
  if (!rebuild && existsSync(BUILT_BIN)) return BUILT_BIN;
  if (!hasBlood()) return undefined;
  const started = Date.now();
  execFileSync("blood", ["build", "-o", BUILT_BIN], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
    timeout: 600_000,
    stdio: "pipe",
  });
  process.stdout.write(`blood build: ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
  return existsSync(BUILT_BIN) ? BUILT_BIN : undefined;
}

function loadBloodRows(path: string): ReadonlyArray<BloodRow> {
  const parsed = bloodOutputSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new Error(`blood output is malformed (${path}): ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Check 2: the Blood binary answers the same for every row. */
function checkBlood(bin: string, cases: ReadonlyArray<FixtureRow>): string[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-parity-"));
  const out = join(dir, "results.json");
  const started = Date.now();
  execFileSync(bin, [FIXTURE, out], { encoding: "utf8", timeout: 120_000, stdio: "pipe" });
  const runMs = Date.now() - started;
  const rows = loadBloodRows(out);
  process.stdout.write(
    `blood run: ${rows.length} rows in ${runMs}ms (${(rows.length / Math.max(runMs, 1)).toFixed(1)}k rows/s)\n`,
  );
  if (rows.length !== cases.length) {
    return [`row count: blood=${rows.length} fixture=${cases.length}`];
  }
  const diffs: string[] = [];
  for (const [i, expected] of cases.entries()) {
    const got = rows[i];
    if (!got) {
      diffs.push(`row ${i} (${expected.name}): blood returned no row`);
      continue;
    }
    if (got.name !== expected.name) {
      diffs.push(`row ${i}: name order blood=${got.name} fixture=${expected.name}`);
      continue;
    }
    if (got.penaltyBps !== expected.expectedPenaltyBps) {
      diffs.push(
        `${expected.name}: penaltyBps blood=${got.penaltyBps} ts=${expected.expectedPenaltyBps}`,
      );
    }
    if (got.finalCenti !== expected.expectedFinalCenti) {
      diffs.push(
        `${expected.name}: finalCenti blood=${got.finalCenti} ts=${expected.expectedFinalCenti}`,
      );
    }
  }
  return diffs;
}

function report(kind: string, diffs: ReadonlyArray<string>): boolean {
  if (diffs.length === 0) return true;
  process.stderr.write(`${kind}: ${diffs.length} mismatch(es)\n`);
  for (const d of diffs.slice(0, 20)) process.stderr.write(`  ${d}\n`);
  if (diffs.length > 20) process.stderr.write(`  ... ${diffs.length - 20} more\n`);
  return false;
}

const cases = loadCases();
const stale = checkFixtureFreshness(cases);
const okFixture = report("fixture staleness", stale);

const bin = resolveBinary(process.argv.includes("--build"));
if (!bin) {
  const why = "no Blood binary and no `blood` on PATH";
  if (required) {
    process.stderr.write(`FAIL: BLOOD_PARITY_REQUIRED=1 but ${why}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `SKIP: ${why} — Blood parity NOT proven by this run. Install Blood (https://blood-lang.org) or set BLOOD_BIN.\n`,
  );
  process.exit(okFixture ? 0 : 1);
}

const diffs = checkBlood(bin, cases);
const okBlood = report("blood parity", diffs);

if (okFixture && okBlood) {
  process.stdout.write(
    `OK: ${cases.length} cases agree across TS and Blood (penalty bps + final centi)\n`,
  );
  process.exit(0);
}
process.exit(1);
