#!/usr/bin/env bun
/**
 * Opt-in GPU batch evaluation for the Blood integer kernel families
 * (`pool-score`, `config-units`, `fee-il`).
 *
 * This is the dev/verification accelerator: parity sweeps, oracle replays and
 * parameter sweeps across many rows run on the GPU, and every row must match
 * the Blood CPU binary and the fixture's TypeScript oracle bit-for-bit. The
 * live per-call decision kernels stay on CPU Blood (launch overhead loses at
 * microsecond scale).
 *
 * The GPU path is default-off and fail-open:
 *   - without `--gpu` / `PRISM_BLOOD_GPU=1` the GPU leg does not run
 *   - no driver/device/clang (or a driver error) falls back to the Blood CPU
 *     binary, then to the TypeScript oracle's fixture expectations
 *
 * Usage:
 *   bun run scripts/blood/gpu-batch.ts [family...] [--gpu] [--verify] [--bench]
 *     --gpu                opt in to the GPU path (or PRISM_BLOOD_GPU=1)
 *     --verify             diff GPU rows against Blood CPU + fixture expectations
 *     --bench              CPU (Blood binary) vs GPU batch timings
 *     --rows N[,N...]      batch sizes for --bench (default: fixture + 1k/10k/50k)
 *     --rounds N           timed rounds per benchmark point (default 5)
 *     --json               machine-readable report
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { bloodBinaryPath } from "../../engine/blood-binary-path.js";
import { gpuStatus, runGpuBatch } from "./gpu-cuda.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BLOOD_DIR = join(ROOT, "native/blood");

const FAMILY_IDS = ["pool-score", "config-units", "fee-il"] as const;
type FamilyId = (typeof FAMILY_IDS)[number];

interface PackedTask {
  readonly kernel: string;
  readonly rows: number;
  readonly inColumns: number;
  readonly outColumns: number;
  readonly input: BigUint64Array;
  readonly booleanColumns: readonly number[];
}

interface PackedBatch {
  readonly tasks: PackedTask[];
  readonly expected: string[];
}

interface FamilySpec {
  readonly id: FamilyId;
  readonly fixture: string;
  readonly pack: (targetRows: number | undefined) => PackedBatch;
  readonly canonicalFromBlood: (text: string) => string[];
}

const boolCol = (value: boolean): bigint => (value ? 1n : 0n);
const tile = <T>(items: readonly T[], target: number): T[] => {
  const out: T[] = [];
  if (items.length === 0 || target <= 0) return out;
  for (let i = 0; i < target; i += 1) {
    const item = items[i % items.length];
    if (item !== undefined) out.push(item);
  }
  return out;
};

// ─── pool-score ──────────────────────────────────────────────────────────────

const poolCase = z.object({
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
type PoolCase = z.infer<typeof poolCase>;
const poolRow = z.object({
  name: z.string(),
  penaltyBps: z.number(),
  finalCenti: z.number(),
});

function loadPoolCases(): PoolCase[] {
  const parsed = z
    .object({ cases: z.array(poolCase).min(1) })
    .parse(JSON.parse(readFileSync(join(BLOOD_DIR, "fixtures/pool-score-cases.json"), "utf8")));
  return parsed.cases;
}

function packPool(targetRows: number | undefined): PackedBatch {
  const cases = targetRows === undefined ? loadPoolCases() : tile(loadPoolCases(), targetRows);
  const input = new BigUint64Array(cases.length * 12);
  const expected: string[] = [];
  cases.forEach((c, i) => {
    const base = i * 12;
    input[base] = boolCol(c.depth_known);
    input[base + 1] = BigInt(c.depth_usd);
    input[base + 2] = BigInt(c.turnover_milli);
    input[base + 3] = BigInt(c.fee_bps);
    input[base + 4] = BigInt(c.fee_ceiling_bps);
    input[base + 5] = boolCol(c.fees_measured);
    input[base + 6] = boolCol(c.age_known);
    input[base + 7] = BigInt(c.age_hours);
    input[base + 8] = boolCol(c.snapshots_provided);
    input[base + 9] = BigInt(c.valid_snapshots);
    input[base + 10] = BigInt(c.volume24h_usd);
    input[base + 11] = BigInt(c.weighted_centi);
    expected.push(`${c.name}|${c.expectedPenaltyBps}|${c.expectedFinalCenti}`);
  });
  return {
    tasks: [
      {
        kernel: "pool_score_batch",
        rows: cases.length,
        inColumns: 12,
        outColumns: 2,
        input,
        booleanColumns: [],
      },
    ],
    expected,
  };
}

// ─── config-units ────────────────────────────────────────────────────────────

const volatilityCase = z.object({
  name: z.string(),
  stddev_milli_bins: z.number(),
  bin_step_bps: z.number(),
  threshold_bps: z.number(),
  expected_price_bps_milli: z.number(),
  expected_high: z.boolean(),
});
const cycleCase = z.object({
  name: z.string(),
  duration_ms: z.number(),
  cycle_ms: z.number(),
  expected_effective_cycles: z.number(),
});
type VolatilityCase = z.infer<typeof volatilityCase>;
type CycleCase = z.infer<typeof cycleCase>;
const volatilityRow = z.object({
  family: z.literal("volatility"),
  name: z.string(),
  price_bps_milli: z.number(),
  high: z.boolean(),
});
const cycleRow = z.object({
  family: z.literal("cycles"),
  name: z.string(),
  effective_cycles: z.number(),
});

function loadConfigUnits(): { volatility: VolatilityCase[]; cycles: CycleCase[] } {
  return z
    .object({
      volatility: z.array(volatilityCase).min(1),
      cycles: z.array(cycleCase).min(1),
    })
    .parse(JSON.parse(readFileSync(join(BLOOD_DIR, "fixtures/config-units-cases.json"), "utf8")));
}

function packConfigUnits(targetRows: number | undefined): PackedBatch {
  const fixture = loadConfigUnits();
  const volatility =
    targetRows === undefined
      ? fixture.volatility
      : tile(fixture.volatility, Math.ceil(targetRows / 2));
  const cycles =
    targetRows === undefined
      ? fixture.cycles
      : tile(fixture.cycles, targetRows - volatility.length);
  const vInput = new BigUint64Array(volatility.length * 3);
  const expected: string[] = [];
  volatility.forEach((c, i) => {
    const base = i * 3;
    vInput[base] = BigInt(c.stddev_milli_bins);
    vInput[base + 1] = BigInt(c.bin_step_bps);
    vInput[base + 2] = BigInt(c.threshold_bps);
    expected.push(`${c.name}|${c.expected_price_bps_milli}|${c.expected_high}`);
  });
  const cInput = new BigUint64Array(cycles.length * 2);
  cycles.forEach((c, i) => {
    const base = i * 2;
    cInput[base] = BigInt(c.duration_ms);
    cInput[base + 1] = BigInt(c.cycle_ms);
    expected.push(`${c.name}|${c.expected_effective_cycles}`);
  });
  const tasks: PackedTask[] = [];
  if (volatility.length > 0) {
    tasks.push({
      kernel: "config_units_volatility_batch",
      rows: volatility.length,
      inColumns: 3,
      outColumns: 2,
      input: vInput,
      booleanColumns: [1],
    });
  }
  if (cycles.length > 0) {
    tasks.push({
      kernel: "config_units_cycles_batch",
      rows: cycles.length,
      inColumns: 2,
      outColumns: 1,
      input: cInput,
      booleanColumns: [],
    });
  }
  return { tasks, expected };
}

// ─── fee-il ──────────────────────────────────────────────────────────────────

const feeIlCase = z.object({
  name: z.string(),
  fees_micro_usd: z.number(),
  tvl_micro_usd: z.number(),
  ratio_ppt: z.number(),
  elapsed_ms: z.number(),
  conc_ppb: z.number(),
  has_drift: z.boolean(),
  bin_step: z.number(),
  min_fee_il_ppb: z.number(),
  candidate_threshold_ppb: z.number(),
  fees_measured: z.boolean(),
  mature: z.boolean(),
  bin_utilization_known: z.boolean(),
  il_protection_enabled: z.boolean(),
  expected_exit_fires: z.boolean(),
  expected_enter_blocked: z.boolean(),
  expected_candidate_passes: z.boolean(),
});
type FeeIlCase = z.infer<typeof feeIlCase>;
const feeIlRow = z.object({
  name: z.string(),
  exitFires: z.boolean(),
  enterBlocked: z.boolean(),
  candidatePasses: z.boolean(),
});

function loadFeeIlCases(): FeeIlCase[] {
  const parsed = z
    .object({ cases: z.array(feeIlCase).min(1) })
    .parse(JSON.parse(readFileSync(join(BLOOD_DIR, "fixtures/fee-il-cases.json"), "utf8")));
  return parsed.cases;
}

function packFeeIl(targetRows: number | undefined): PackedBatch {
  const cases = targetRows === undefined ? loadFeeIlCases() : tile(loadFeeIlCases(), targetRows);
  const input = new BigUint64Array(cases.length * 13);
  const expected: string[] = [];
  cases.forEach((c, i) => {
    const base = i * 13;
    input[base] = BigInt(c.fees_micro_usd);
    input[base + 1] = BigInt(c.tvl_micro_usd);
    input[base + 2] = BigInt(c.ratio_ppt);
    input[base + 3] = BigInt(c.elapsed_ms);
    input[base + 4] = BigInt(c.conc_ppb);
    input[base + 5] = boolCol(c.has_drift);
    input[base + 6] = BigInt(c.bin_step);
    input[base + 7] = BigInt(c.min_fee_il_ppb);
    input[base + 8] = BigInt(c.candidate_threshold_ppb);
    input[base + 9] = boolCol(c.fees_measured);
    input[base + 10] = boolCol(c.mature);
    input[base + 11] = boolCol(c.bin_utilization_known);
    input[base + 12] = boolCol(c.il_protection_enabled);
    expected.push(
      `${c.name}|${c.expected_exit_fires}|${c.expected_enter_blocked}|${c.expected_candidate_passes}`,
    );
  });
  return {
    tasks: [
      {
        kernel: "fee_il_batch",
        rows: cases.length,
        inColumns: 13,
        outColumns: 3,
        input,
        booleanColumns: [0, 1, 2],
      },
    ],
    expected,
  };
}

function canonicalFromPoolBlood(text: string): string[] {
  return z
    .array(poolRow)
    .parse(JSON.parse(text))
    .map((row) => `${row.name}|${row.penaltyBps}|${row.finalCenti}`);
}

function canonicalFromConfigUnitsBlood(text: string): string[] {
  const rows = z.array(z.union([volatilityRow, cycleRow])).parse(JSON.parse(text));
  return rows.map((row) =>
    row.family === "volatility"
      ? `${row.name}|${row.price_bps_milli}|${row.high}`
      : `${row.name}|${row.effective_cycles}`,
  );
}

function canonicalFromFeeIlBlood(text: string): string[] {
  return z
    .array(feeIlRow)
    .parse(JSON.parse(text))
    .map((row) => `${row.name}|${row.exitFires}|${row.enterBlocked}|${row.candidatePasses}`);
}

const FAMILIES: Record<FamilyId, FamilySpec> = {
  "pool-score": {
    id: "pool-score",
    fixture: "fixtures/pool-score-cases.json",
    pack: packPool,
    canonicalFromBlood: canonicalFromPoolBlood,
  },
  "config-units": {
    id: "config-units",
    fixture: "fixtures/config-units-cases.json",
    pack: packConfigUnits,
    canonicalFromBlood: canonicalFromConfigUnitsBlood,
  },
  "fee-il": {
    id: "fee-il",
    fixture: "fixtures/fee-il-cases.json",
    pack: packFeeIl,
    canonicalFromBlood: canonicalFromFeeIlBlood,
  },
};

// ─── Execution ───────────────────────────────────────────────────────────────

interface FamilyOutput {
  readonly canonical: string[];
  readonly kernelMs: number;
  readonly totalMs: number;
}

function decodeOutputs(batch: PackedBatch, outputs: BigUint64Array[]): string[] {
  const canonical: string[] = [];
  let rowOffset = 0;
  batch.tasks.forEach((task, index) => {
    const output = outputs[index];
    if (output === undefined) return;
    for (let i = 0; i < task.rows; i += 1) {
      const expectedRow = batch.expected[rowOffset + i] ?? "";
      const name = expectedRow.slice(0, expectedRow.indexOf("|"));
      const parts: string[] = [name];
      for (let c = 0; c < task.outColumns; c += 1) {
        const value = output[i * task.outColumns + c] ?? 0n;
        const asBool = task.booleanColumns.includes(c);
        parts.push(asBool ? (value === 1n ? "true" : "false") : value.toString());
      }
      canonical.push(parts.join("|"));
    }
    rowOffset += task.rows;
  });
  return canonical;
}

type GpuFamilyOutcome =
  | { readonly ok: true; readonly output: FamilyOutput }
  | { readonly ok: false; readonly reason: string };

function runGpuFamily(family: FamilyId, targetRows: number | undefined): GpuFamilyOutcome {
  const batch = FAMILIES[family].pack(targetRows);
  const outputs: BigUint64Array[] = [];
  let kernelMs = 0;
  let totalMs = 0;
  for (const task of batch.tasks) {
    const result = runGpuBatch(task.kernel, task.input, task.rows, task.inColumns, task.outColumns);
    if (!result.ok || result.output === undefined) {
      return { ok: false, reason: result.reason ?? "gpu run failed" };
    }
    outputs.push(result.output);
    kernelMs += result.kernelMs ?? 0;
    totalMs += result.totalMs ?? 0;
  }
  return { ok: true, output: { canonical: decodeOutputs(batch, outputs), kernelMs, totalMs } };
}

function runBloodBinary(binary: string, family: FamilyId, fixturePath: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), `blood-gpu-${family}-`));
  const out = join(dir, "results.json");
  execFileSync(binary, [family, fixturePath, out], {
    encoding: "utf8",
    timeout: 600_000,
    stdio: "pipe",
  });
  return FAMILIES[family].canonicalFromBlood(readFileSync(out, "utf8"));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return sorted[mid] ?? 0;
}

interface VerifyReport {
  readonly family: FamilyId;
  readonly gpuVsBlood: "match" | "mismatch" | "skipped";
  readonly gpuVsFixture: "match" | "mismatch" | "skipped";
  readonly rows: number;
  readonly diffs: string[];
}

function verifyFamily(family: FamilyId, binary: string | null): VerifyReport {
  const spec = FAMILIES[family];
  const gpu = runGpuFamily(family, undefined);
  if (!gpu.ok) {
    return { family, gpuVsBlood: "skipped", gpuVsFixture: "skipped", rows: 0, diffs: [gpu.reason] };
  }
  const canonical = gpu.output.canonical;
  const batch = spec.pack(undefined);
  const fixtureDiffs: string[] = [];
  canonical.forEach((line, i) => {
    const want = batch.expected[i];
    if (want !== line) fixtureDiffs.push(`row ${i}: gpu=${line} fixture=${want ?? "<missing>"}`);
  });
  let bloodDiffs: string[] = [];
  const bloodDiffsList: string[] = [];
  let gpuVsBlood: VerifyReport["gpuVsBlood"] = "skipped";
  if (binary !== null) {
    const blood = runBloodBinary(binary, family, join(BLOOD_DIR, spec.fixture));
    if (blood.length !== canonical.length) {
      bloodDiffsList.push(`row count gpu=${canonical.length} blood=${blood.length}`);
    }
    canonical.forEach((line, i) => {
      const want = blood[i];
      if (want !== line) bloodDiffsList.push(`row ${i}: gpu=${line} blood=${want ?? "<missing>"}`);
    });
    bloodDiffs = bloodDiffsList;
    gpuVsBlood = bloodDiffs.length === 0 ? "match" : "mismatch";
  }
  return {
    family,
    gpuVsBlood,
    gpuVsFixture: fixtureDiffs.length === 0 ? "match" : "mismatch",
    rows: canonical.length,
    diffs: [...bloodDiffs, ...fixtureDiffs].slice(0, 20),
  };
}

// ─── Benchmarks ──────────────────────────────────────────────────────────────

interface BenchPoint {
  readonly rows: number;
  readonly cpuMs: number;
  readonly gpuMs: number;
  readonly gpuKernelMs: number;
  readonly cpuRowsPerSec: number;
  readonly gpuRowsPerSec: number;
  readonly speedup: number;
}

interface ScaledFixture {
  readonly json: string;
  readonly rows: number;
}

function scaledFixtureJson(family: FamilyId, targetRows: number): ScaledFixture {
  if (family === "pool-score") {
    const cases = tile(loadPoolCases(), targetRows).map(
      ({ expectedPenaltyBps, expectedFinalCenti, ...rest }) => ({
        ...rest,
        expectedPenaltyBps,
        expectedFinalCenti,
      }),
    );
    return { json: JSON.stringify({ cases }), rows: cases.length };
  }
  if (family === "fee-il") {
    const cases = tile(loadFeeIlCases(), targetRows);
    return { json: JSON.stringify({ cases }), rows: cases.length };
  }
  const fixture = loadConfigUnits();
  const volatility = tile(fixture.volatility, Math.ceil(targetRows / 2));
  const cycles = tile(fixture.cycles, targetRows - volatility.length);
  return { json: JSON.stringify({ volatility, cycles }), rows: volatility.length + cycles.length };
}

function benchFamily(
  family: FamilyId,
  binary: string,
  rowTargets: number[],
  rounds: number,
): BenchPoint[] {
  const points: BenchPoint[] = [];
  const dir = mkdtempSync(join(tmpdir(), `blood-gpu-bench-${family}-`));
  for (const targetRows of rowTargets) {
    const fixture = scaledFixtureJson(family, targetRows);
    const fixturePath = join(dir, `fixture-${fixture.rows}.json`);
    writeFileSync(fixturePath, fixture.json);
    const outPath = join(dir, `out-${fixture.rows}.json`);
    const cpuSamples: number[] = [];
    for (let r = 0; r < rounds; r += 1) {
      const started = performance.now();
      execFileSync(binary, [family, fixturePath, outPath], {
        encoding: "utf8",
        timeout: 600_000,
        stdio: "pipe",
      });
      cpuSamples.push(performance.now() - started);
    }
    const batch = FAMILIES[family].pack(fixture.rows);
    const gpuSamples: number[] = [];
    const kernelSamples: number[] = [];
    for (let r = 0; r < rounds; r += 1) {
      let total = 0;
      let kernel = 0;
      let ok = true;
      for (const task of batch.tasks) {
        const result = runGpuBatch(
          task.kernel,
          task.input,
          task.rows,
          task.inColumns,
          task.outColumns,
        );
        if (!result.ok) {
          ok = false;
          break;
        }
        total += result.totalMs ?? 0;
        kernel += result.kernelMs ?? 0;
      }
      if (!ok) throw new Error("gpu run failed during bench");
      gpuSamples.push(total);
      kernelSamples.push(kernel);
    }
    const cpuMs = median(cpuSamples);
    const gpuMs = median(gpuSamples);
    points.push({
      rows: fixture.rows,
      cpuMs: Number(cpuMs.toFixed(3)),
      gpuMs: Number(gpuMs.toFixed(3)),
      gpuKernelMs: Number(median(kernelSamples).toFixed(3)),
      cpuRowsPerSec: Math.round((fixture.rows / cpuMs) * 1000),
      gpuRowsPerSec: Math.round((fixture.rows / gpuMs) * 1000),
      speedup: Number((cpuMs / gpuMs).toFixed(2)),
    });
  }
  return points;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function option(name: string, fallback: string | undefined): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const requestedFamilies = process.argv
  .slice(2)
  .filter(
    (arg) =>
      !arg.startsWith("--") &&
      !/^[0-9,]+$/.test(arg) &&
      option("--rows", undefined) !== arg &&
      option("--rounds", undefined) !== arg,
  );
const selectedFamilies: FamilyId[] =
  requestedFamilies.length === 0
    ? [...FAMILY_IDS]
    : FAMILY_IDS.filter((id) => requestedFamilies.includes(id));
if (selectedFamilies.length === 0) {
  process.stderr.write(`no such GPU kernel family: ${requestedFamilies.join(", ")}\n`);
  process.exit(2);
}

const gpuOptIn = process.argv.includes("--gpu") || process.env["PRISM_BLOOD_GPU"] === "1";
const doBench = process.argv.includes("--bench");
const doVerify = process.argv.includes("--verify") || !doBench;
const jsonOutput = process.argv.includes("--json");
const rounds = Math.max(1, Number.parseInt(option("--rounds", "5") ?? "5", 10) || 5);
const rowsOption = option("--rows", undefined);
const benchRows =
  rowsOption !== undefined
    ? rowsOption
        .split(",")
        .map((part) => Number.parseInt(part, 10))
        .filter((n) => Number.isFinite(n) && n > 0)
    : [1_000, 10_000, 50_000];

const binary = bloodBinaryPath(process.env);
const status = gpuOptIn
  ? gpuStatus()
  : { ok: false, reason: "GPU path is opt-in (pass --gpu or set PRISM_BLOOD_GPU=1)" };

if (!gpuOptIn) {
  process.stderr.write(
    `${status.reason}; using CPU Blood${binary === null ? " (binary not found)" : ` (${binary})`}\n`,
  );
}

if (doVerify) {
  if (!gpuOptIn || !status.ok) {
    if (binary === null) {
      process.stderr.write(
        "SKIP: GPU path off and no Blood CPU binary; nothing proven by this run.\n",
      );
      process.exit(0);
    }
    for (const family of selectedFamilies) {
      const blood = runBloodBinary(binary, family, join(BLOOD_DIR, FAMILIES[family].fixture));
      const expected = FAMILIES[family].pack(undefined).expected;
      const diffs = expected.filter((line, i) => blood[i] !== line);
      if (diffs.length > 0) {
        process.stderr.write(`${family} CPU blood vs fixture: ${diffs.length} mismatch(es)\n`);
        process.exit(1);
      }
      process.stdout.write(
        `${family}: CPU blood matches fixture (${blood.length} rows); GPU path off\n`,
      );
    }
    process.exit(0);
  }
  const reports: VerifyReport[] = [];
  let ok = true;
  for (const family of selectedFamilies) {
    const report = verifyFamily(family, binary);
    reports.push(report);
    ok = ok && report.gpuVsBlood !== "mismatch" && report.gpuVsFixture === "match";
    if (!jsonOutput) {
      process.stdout.write(
        `${family}: gpu-vs-blood=${report.gpuVsBlood} gpu-vs-fixture=${report.gpuVsFixture} rows=${report.rows}\n`,
      );
      for (const diff of report.diffs) process.stderr.write(`  ${diff}\n`);
    }
  }
  if (jsonOutput) process.stdout.write(`${JSON.stringify({ verify: reports }, null, 2)}\n`);
  if (!ok) process.exit(1);
}

if (doBench) {
  if (!gpuOptIn || !status.ok) {
    process.stderr.write(
      "SKIP bench: GPU path unavailable; CPU Blood timing only is not reported here.\n",
    );
    process.exit(0);
  }
  if (binary === null) {
    process.stderr.write(
      "FAIL bench: Blood CPU binary not found (run `bun run verify:blood` or set PRISM_BLOOD_BIN).\n",
    );
    process.exit(1);
  }
  const bench: Record<string, BenchPoint[]> = {};
  for (const family of selectedFamilies) {
    bench[family] = benchFamily(family, binary, benchRows, rounds);
  }
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify({ gpu: status, bench }, null, 2)}\n`);
  } else {
    process.stdout.write(`GPU: ${status.device ?? "?"} (sm_${status.computeCapability ?? "?"})\n`);
    for (const [family, points] of Object.entries(bench)) {
      process.stdout.write(`${family}\n`);
      process.stdout.write(
        `  rows     cpu_ms     gpu_ms   kernel_ms   cpu_rows/s   gpu_rows/s   speedup\n`,
      );
      for (const p of points) {
        process.stdout.write(
          `  ${String(p.rows).padStart(6)}  ${String(p.cpuMs).padStart(8)}  ${String(p.gpuMs).padStart(8)}  ${String(p.gpuKernelMs).padStart(10)}  ${String(p.cpuRowsPerSec).padStart(10)}  ${String(p.gpuRowsPerSec).padStart(10)}  ${String(p.speedup).padStart(7)}x\n`,
        );
      }
    }
  }
}
