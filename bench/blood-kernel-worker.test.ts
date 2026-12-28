import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  BloodKernelWorkerError,
  bloodKernelShadowEnabled,
  bloodKernelShadowStats,
  bloodKernelWorkerEnabled,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
  runBloodKernelBatchWithFallback,
  runBloodKernelPrimary,
  runBloodKernelWithFallback,
} from "../engine/blood-kernels-worker.js";
import {
  poolScoreFinalCentiOracle as poolScoreFinalCenti,
  poolScorePenaltyBpsOracle as poolScorePenaltyBps,
} from "../scripts/blood/oracle-pool-score.js";
import { evaluateTaEnterBlocked } from "../engine/cycle/blood-ta-enter-guard.js";
import type { TaSignal } from "../engine/ta-signals.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

const SCORE_ARGS = {
  cases: [
    {
      name: "healthy",
      depth_known: true,
      depth_usd: 1_000_000,
      turnover_milli: 1_000,
      fee_bps: 50,
      fee_ceiling_bps: 200,
      fees_measured: true,
      age_known: true,
      age_hours: 168,
      snapshots_provided: false,
      valid_snapshots: 0,
      volume24h_usd: 1_000_000,
      weighted_centi: 8_000,
    },
  ],
};

const scoreRowsSchema = z.array(
  z.object({ name: z.string(), penaltyBps: z.number(), finalCenti: z.number() }),
);

const responseSchema = z.object({
  id: z.string().nullable(),
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

const batchResponseSchema = z.object({
  id: z.string().nullable(),
  ok: z.boolean(),
  count: z.number(),
  results: z.array(
    z.object({
      family: z.string(),
      ok: z.boolean(),
      result: z.string().optional(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    }),
  ),
});

const mismatchLogSchema = z.object({
  level: z.literal("warn"),
  event: z.literal("blood_kernel_shadow_mismatch"),
  family: z.string(),
  pool: z.string().nullable(),
  totalMismatches: z.number(),
  suppressedSinceLastLog: z.number(),
  bloodDigest: z.string(),
  tsDigest: z.string(),
  message: z.string(),
});

function scoreArgsNamed(name: string) {
  return { cases: [{ ...SCORE_ARGS.cases[0], name }] };
}

function healthyOracleRow() {
  const bps = poolScorePenaltyBps({
    depthUsd: 1_000_000,
    turnoverMilli: 1_000,
    volume24hUsd: 1_000_000,
    feeRateBps: 50,
    feeRateCeilingBps: 200,
    ageHours: 168,
    snapshotsProvided: false,
    validSnapshotCount: 0,
  }).bps;
  return { name: "healthy", penaltyBps: bps, finalCenti: poolScoreFinalCenti(8_000, bps) };
}

function writeHangingWorker(dir: string): string {
  const path = join(dir, "hanging-worker.sh");
  writeFileSync(path, "#!/bin/sh\nread line\nsleep 5\n", "utf8");
  chmodSync(path, 0o755);
  return path;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function runServe(
  binary: string,
  input: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["serve"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("serve process did not exit on EOF"));
    }, 5_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function workerLine(id: string, family: string, args: string): string {
  return `${JSON.stringify({ id, family, args })}\n`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function buildTestBinary(): Promise<{ readonly binary: string; readonly dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "blood-worker-"));
  const binary = join(dir, "prism-blood-kernels");
  execFileSync("blood", ["build", "-o", binary], {
    cwd: PACKAGE_DIR,
    stdio: "pipe",
    timeout: 180_000,
  });
  return { binary, dir };
}

function signalOf(extendedTop: boolean, brokenSupport: boolean): TaSignal {
  return {
    percentB: extendedTop ? 1.2 : 0.4,
    supertrendDirection: extendedTop ? "down" : "up",
    supportPrice: brokenSupport ? null : 100,
    brokenSupport,
    atSupport: false,
    athProximity: 0.8,
    extendedTop,
  };
}

const TA_ENTER_FIXTURES: ReadonlyArray<{
  readonly name: string;
  readonly enabled: boolean;
  readonly signal: TaSignal | null;
}> = [
  { name: "disabled-known-extended", enabled: false, signal: signalOf(true, false) },
  { name: "disabled-null", enabled: false, signal: null },
  { name: "calm", enabled: true, signal: signalOf(false, false) },
  { name: "extended-top", enabled: true, signal: signalOf(true, false) },
  { name: "broken-support", enabled: true, signal: signalOf(false, true) },
  { name: "extended-top-and-broken", enabled: true, signal: signalOf(true, true) },
  { name: "unknown-signal", enabled: true, signal: null },
];

describe("Blood kernel per-family soak counters", () => {
  const SHADOW_ENV = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
  const rowSchema = z.array(z.object({ name: z.string(), value: z.number() }));
  const oracleRow = () => [{ name: "row", value: 1 }];

  it("tracks calls, mismatches, fallbacks and lastMismatchAt per family and resets them", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    try {
      worker.request = async () => JSON.stringify(oracleRow());
      await runBloodKernelWithFallback({
        family: "volume-auth",
        args: {},
        schema: rowSchema,
        fallback: oracleRow,
        worker,
        env: SHADOW_ENV,
      });
      worker.request = async () => JSON.stringify([{ name: "row", value: 2 }]);
      await runBloodKernelWithFallback({
        family: "entry-band",
        args: {},
        schema: rowSchema,
        fallback: oracleRow,
        worker,
        env: SHADOW_ENV,
        nowMs: () => 4_000,
        warn: () => {},
      });
      const stats = bloodKernelShadowStats(SHADOW_ENV);
      expect(stats.families["volume-auth"]).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 0,
        lastMismatchAt: null,
      });
      expect(stats.families["entry-band"]).toMatchObject({
        calls: 1,
        mismatches: 1,
        fallbacks: 0,
        lastMismatchAt: new Date(4_000).toISOString(),
      });
      expect(stats.families["volume-auth"]?.p95LatencyMs).toBeGreaterThanOrEqual(0);
      expect(stats.families["entry-band"]?.p95LatencyMs).toBeGreaterThanOrEqual(0);

      resetBloodKernelShadowStats();
      expect(bloodKernelShadowStats(SHADOW_ENV).families).toEqual({});
    } finally {
      worker.close();
    }
  });

  it("suppresses in-flight stats writes after a reset", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    let release: ((value: string) => void) | undefined;
    worker.request = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });
    try {
      const pending = runBloodKernelWithFallback({
        family: "volume-auth",
        args: {},
        schema: rowSchema,
        fallback: oracleRow,
        worker,
        env: SHADOW_ENV,
      });
      await Promise.resolve();
      resetBloodKernelShadowStats();
      release?.(JSON.stringify([{ name: "row", value: 2 }]));
      await pending;
      expect(bloodKernelShadowStats(SHADOW_ENV).families).toEqual({});
    } finally {
      worker.close();
    }
  });

  it("suppresses in-flight primary stats writes after a reset", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    const rowSchema = z.array(z.object({ name: z.string(), value: z.number() }));
    let release: ((value: string) => void) | undefined;
    let reject: ((error: Error) => void) | undefined;
    worker.request = () =>
      new Promise<string>((resolve, fail) => {
        release = resolve;
        reject = fail;
      });
    try {
      const pendingSuccess = runBloodKernelPrimary({
        family: "volume-auth",
        args: {},
        schema: rowSchema,
        worker,
        env: SHADOW_ENV,
      });
      await Promise.resolve();
      resetBloodKernelShadowStats();
      release?.(JSON.stringify(oracleRow()));
      await pendingSuccess;
      expect(bloodKernelShadowStats(SHADOW_ENV).families).toEqual({});

      const pendingFailure = runBloodKernelPrimary({
        family: "volume-auth",
        args: {},
        schema: rowSchema,
        worker,
        env: SHADOW_ENV,
      });
      await Promise.resolve();
      resetBloodKernelShadowStats();
      reject?.(new Error("worker exploded"));
      const outcome = await pendingFailure;
      expect(outcome.ok).toBe(false);
      expect(bloodKernelShadowStats(SHADOW_ENV).families).toEqual({});
    } finally {
      worker.close();
    }
  });

  it("tracks batched per-family calls and fallbacks", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    try {
      worker.requestBatch = async (items) =>
        items.map((item) =>
          item.family === "volume-auth"
            ? { family: item.family, ok: true, result: JSON.stringify(oracleRow()) }
            : {
                family: item.family,
                ok: false,
                error: { code: "kernel_error", message: "boom" },
              },
        );
      await runBloodKernelBatchWithFallback(
        [
          { family: "volume-auth", args: {}, schema: rowSchema, fallback: oracleRow },
          { family: "bin-utilization", args: {}, schema: rowSchema, fallback: oracleRow },
        ],
        { worker, env: SHADOW_ENV },
      );
      const stats = bloodKernelShadowStats(SHADOW_ENV);
      expect(stats.families["volume-auth"]).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 0,
      });
      expect(stats.families["bin-utilization"]).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 1,
      });
    } finally {
      worker.close();
    }
  });
});

describe.skipIf(!hasBloodToolchain())("Blood kernel NDJSON worker", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(async () => {
    const built = await buildTestBinary();
    binary = built.binary;
    binaryDir = built.dir;
  }, 240_000);

  afterAll(() => {
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  it("round-trips a request and matches the in-process TS kernel", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      const raw = await worker.request("pool-score", SCORE_ARGS);
      const rows = scoreRowsSchema.parse(JSON.parse(raw));
      const row = rows[0];
      expect(row?.name).toBe("healthy");
      const bps = poolScorePenaltyBps({
        depthUsd: 1_000_000,
        turnoverMilli: 1_000,
        volume24hUsd: 1_000_000,
        feeRateBps: 50,
        feeRateCeilingBps: 200,
        ageHours: 168,
        snapshotsProvided: false,
        validSnapshotCount: 0,
      }).bps;
      expect(row?.penaltyBps).toBe(bps);
      expect(row?.finalCenti).toBe(poolScoreFinalCenti(8_000, bps));
    } finally {
      worker.close();
    }
  });

  it("handles malformed lines without dying and keeps serving", async () => {
    const input =
      "not-json\n" +
      workerLine("2", "pool-score", JSON.stringify(SCORE_ARGS)) +
      workerLine("3", "no-such-family", "{}") +
      workerLine("4", "pool-score", "{}") +
      workerLine("5", "pool-score", JSON.stringify(SCORE_ARGS));
    const result = await runServe(binary, input);
    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => responseSchema.parse(JSON.parse(line)));
    expect(lines).toMatchObject([
      { id: null, ok: false, error: { code: "malformed_json" } },
      { id: "2", ok: true },
      { id: "3", ok: false, error: { code: "unknown_family" } },
      { id: "4", ok: false, error: { code: "malformed_args" } },
      { id: "5", ok: true },
    ]);
  });

  it("restarts the worker after it crashes", async () => {
    const worker: BloodKernelWorker = createBloodKernelWorker({ binary });
    try {
      await worker.request("pool-score", SCORE_ARGS);
      const firstPid = worker.activePid;
      expect(firstPid).not.toBeNull();
      if (firstPid !== null) process.kill(firstPid, "SIGKILL");
      await waitFor(() => !worker.isRunning);
      expect(worker.restarts).toBe(0);
      const raw = await worker.request("pool-score", SCORE_ARGS);
      expect(scoreRowsSchema.parse(JSON.parse(raw))).toHaveLength(1);
      expect(worker.restarts).toBe(1);
      expect(worker.activePid).not.toBe(firstPid);
    } finally {
      worker.close();
    }
  });

  it("surfaces typed kernel errors without wedging the worker", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      await expect(worker.request("no-such-family", {})).rejects.toBeInstanceOf(
        BloodKernelWorkerError,
      );
      const raw = await worker.request("pool-score", SCORE_ARGS);
      expect(scoreRowsSchema.parse(JSON.parse(raw))).toHaveLength(1);
    } finally {
      worker.close();
    }
  });

  it("falls back to the in-process kernel when disabled or unavailable", async () => {
    const enabled = bloodKernelWorkerEnabled({ [BLOOD_KERNEL_WORKER_FLAG]: "1" });
    const disabled = bloodKernelWorkerEnabled({ [BLOOD_KERNEL_WORKER_FLAG]: "0" });
    expect(enabled).toBe(true);
    expect(disabled).toBe(false);
    expect(bloodKernelWorkerEnabled({})).toBe(false);

    const fallbackRows = [{ name: "fallback", penaltyBps: 10_000, finalCenti: 8_000 }];
    const off = await runBloodKernelWithFallback({
      family: "pool-score",
      args: SCORE_ARGS,
      schema: scoreRowsSchema,
      fallback: () => fallbackRows,
      env: {},
    });
    expect(off).toBe(fallbackRows);

    const missingBinary = await runBloodKernelWithFallback({
      family: "pool-score",
      args: SCORE_ARGS,
      schema: scoreRowsSchema,
      fallback: () => fallbackRows,
      env: {
        [BLOOD_KERNEL_WORKER_FLAG]: "true",
        PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-blood-kernels"),
      },
    });
    expect(missingBinary).toBe(fallbackRows);

    const worker = createBloodKernelWorker({ binary });
    try {
      const workerError = await runBloodKernelWithFallback({
        family: "no-such-family",
        args: {},
        schema: scoreRowsSchema,
        fallback: () => fallbackRows,
        worker,
        env: { [BLOOD_KERNEL_WORKER_FLAG]: "1" },
      });
      expect(workerError).toBe(fallbackRows);
    } finally {
      worker.close();
    }
  });

  it("wired TA enter guard runs Blood primary with the worker flag off", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      for (const fixture of TA_ENTER_FIXTURES) {
        const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
          worker,
          env: {},
        });
        const expected =
          fixture.enabled &&
          fixture.signal !== null &&
          (fixture.signal.extendedTop || fixture.signal.brokenSupport);
        expect(result, fixture.name).toBe(expected);
      }
      expect(worker.activePid).not.toBeNull();
      expect(worker.restarts).toBe(0);
    } finally {
      worker.close();
    }
  });

  it("writes one NDJSON line for a whole batch with per-item errors", async () => {
    const line = `${JSON.stringify({
      id: "b1",
      batch: [
        { family: "pool-score", args: JSON.stringify(SCORE_ARGS) },
        { family: "no-such-family", args: "{}" },
        { family: "pool-score", args: "{}" },
      ],
    })}\n`;
    const result = await runServe(binary, line);
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = batchResponseSchema.parse(JSON.parse(lines[0] ?? ""));
    expect(parsed.id).toBe("b1");
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBe(3);
    expect(parsed.results[0]).toMatchObject({ family: "pool-score", ok: true });
    expect(parsed.results[1]).toMatchObject({
      family: "no-such-family",
      ok: false,
      error: { code: "unknown_family" },
    });
    expect(parsed.results[2]).toMatchObject({
      family: "pool-score",
      ok: false,
      error: { code: "malformed_args" },
    });
  });

  it("returns batch outcomes in request order with isolated per-item errors", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      const outcomes = await worker.requestBatch([
        { family: "pool-score", args: scoreArgsNamed("first") },
        { family: "no-such-family", args: {} },
        { family: "pool-score", args: {} },
        { family: "pool-score", args: scoreArgsNamed("second") },
      ]);
      expect(outcomes).toHaveLength(4);
      const first = outcomes[0];
      expect(first).toMatchObject({ family: "pool-score", ok: true });
      if (first?.ok === true) {
        expect(scoreRowsSchema.parse(JSON.parse(first.result))[0]?.name).toBe("first");
      }
      expect(outcomes[1]).toMatchObject({
        family: "no-such-family",
        ok: false,
        error: { code: "unknown_family" },
      });
      expect(outcomes[2]).toMatchObject({
        family: "pool-score",
        ok: false,
        error: { code: "malformed_args" },
      });
      const second = outcomes[3];
      expect(second).toMatchObject({ family: "pool-score", ok: true });
      if (second?.ok === true) {
        expect(scoreRowsSchema.parse(JSON.parse(second.result))[0]?.name).toBe("second");
      }
    } finally {
      worker.close();
    }
  });

  it("completes a batch round-trip in one stdio exchange under a millisecond", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      const items = Array.from({ length: 8 }, (_, index) => ({
        family: "pool-score",
        args: scoreArgsNamed(`case-${index}`),
      }));
      await worker.requestBatch(items);
      // Retry the timing window under load so a busy CI worker does not make a
      // sub-millisecond round-trip look slower than it is.
      let p50 = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3 && p50 >= 1; attempt += 1) {
        const samples: number[] = [];
        for (let run = 0; run < 20; run += 1) {
          const started = performance.now();
          const outcomes = await worker.requestBatch(items);
          samples.push(performance.now() - started);
          expect(outcomes).toHaveLength(items.length);
        }
        p50 = median(samples);
      }
      expect(p50).toBeLessThan(1);
    } finally {
      worker.close();
    }
  });

  it("restarts the worker after a crash and serves the next batch", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      await worker.requestBatch([{ family: "pool-score", args: SCORE_ARGS }]);
      const firstPid = worker.activePid;
      expect(firstPid).not.toBeNull();
      if (firstPid !== null) process.kill(firstPid, "SIGKILL");
      await waitFor(() => !worker.isRunning);
      expect(worker.restarts).toBe(0);
      const outcomes = await worker.requestBatch([
        { family: "pool-score", args: scoreArgsNamed("after-crash") },
      ]);
      expect(outcomes[0]).toMatchObject({ family: "pool-score", ok: true });
      expect(worker.restarts).toBe(1);
      expect(worker.activePid).not.toBe(firstPid);
    } finally {
      worker.close();
    }
  });

  it("times out a stalled worker and fails open to TypeScript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-hang-"));
    const hanging = writeHangingWorker(dir);
    const worker = createBloodKernelWorker({ binary: hanging, requestTimeoutMs: 120 });
    try {
      let timedOutCode: string | null = null;
      try {
        await worker.request("pool-score", SCORE_ARGS);
      } catch (error) {
        timedOutCode = error instanceof BloodKernelWorkerError ? error.code : String(error);
      }
      expect(timedOutCode).toBe("timeout");
      expect(worker.isRunning).toBe(false);

      resetBloodKernelShadowStats();
      const fallbackRows = [{ name: "fallback", penaltyBps: 10_000, finalCenti: 8_000 }];
      const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
      const out = await runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: scoreRowsSchema,
        fallback: () => fallbackRows,
        worker,
        env,
      });
      expect(out).toBe(fallbackRows);
      const stats = bloodKernelShadowStats(env);
      expect(stats.calls).toBe(1);
      expect(stats.fallbacks).toBe(1);
      expect(stats.mismatches).toBe(0);
    } finally {
      worker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps shadow mode off by default with no worker spawned and unchanged behavior", async () => {
    resetBloodKernelShadowStats();
    expect(bloodKernelShadowEnabled({})).toBe(false);
    expect(bloodKernelShadowEnabled({ [BLOOD_KERNEL_SHADOW_FLAG]: "0" })).toBe(false);
    expect(bloodKernelShadowEnabled({ [BLOOD_KERNEL_SHADOW_FLAG]: "true" })).toBe(true);
    const worker = createBloodKernelWorker({ binary });
    try {
      const fallbackRows = [{ name: "fallback", penaltyBps: 10_000, finalCenti: 8_000 }];
      const out = await runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: scoreRowsSchema,
        fallback: () => fallbackRows,
        worker,
        env: {},
      });
      expect(out).toBe(fallbackRows);
      expect(worker.activePid).toBeNull();
      expect(worker.isRunning).toBe(false);
      expect(bloodKernelShadowStats({})).toMatchObject({
        workerEnabled: false,
        shadowEnabled: false,
        calls: 0,
        mismatches: 0,
        fallbacks: 0,
      });
    } finally {
      worker.close();
    }
  });

  it("compares Blood against the TS oracle in shadow mode and counts a clean call", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
    const warnLines: string[] = [];
    try {
      const oracleRow = healthyOracleRow();
      const out = await runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: scoreRowsSchema,
        fallback: () => [oracleRow],
        worker,
        env,
        pool: "pool-alpha",
        warn: (line) => warnLines.push(line),
      });
      expect(out).toEqual([oracleRow]);
      expect(warnLines).toHaveLength(0);
      const stats = bloodKernelShadowStats(env);
      expect(stats).toMatchObject({
        shadowEnabled: true,
        workerEnabled: false,
        calls: 1,
        mismatches: 0,
        fallbacks: 0,
        lastMismatchFamily: null,
        latencySamples: 1,
      });
      expect(stats.p95LatencyMs).toBeGreaterThan(0);
    } finally {
      worker.close();
    }
  });

  it("compares Blood against the already-transformed oracle value", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
    const nameSchema = scoreRowsSchema.transform((rows) => rows[0]?.name ?? "");
    try {
      const out = await runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: nameSchema,
        fallback: () => "healthy",
        worker,
        env,
      });
      expect(out).toBe("healthy");
      expect(bloodKernelShadowStats(env)).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 0,
      });
    } finally {
      worker.close();
    }
  });

  it("returns the Blood value when worker and shadow flags are combined", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = {
      [BLOOD_KERNEL_WORKER_FLAG]: "1",
      [BLOOD_KERNEL_SHADOW_FLAG]: "1",
    };
    try {
      const oracleRow = healthyOracleRow();
      const out = await runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: scoreRowsSchema,
        fallback: () => [oracleRow],
        worker,
        env,
      });
      expect(out).toEqual([oracleRow]);
      expect(bloodKernelShadowStats(env)).toMatchObject({
        workerEnabled: true,
        shadowEnabled: true,
        calls: 1,
        mismatches: 0,
        fallbacks: 0,
      });
    } finally {
      worker.close();
    }
  });

  it("counts, redacts and rate-limits shadow mismatches per family and pool", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
    const warnLines: string[] = [];
    let now = 1_000_000;
    const mismatchedOracle = [{ name: "oracle-mismatch", penaltyBps: 1, finalCenti: 2 }];
    const runShadow = (pool: string) =>
      runBloodKernelWithFallback({
        family: "pool-score",
        args: SCORE_ARGS,
        schema: scoreRowsSchema,
        fallback: () => mismatchedOracle,
        worker,
        env,
        pool,
        warn: (line) => warnLines.push(line),
        mismatchLogIntervalMs: 60_000,
        nowMs: () => now,
      });
    try {
      for (let i = 0; i < 3; i += 1) {
        expect(await runShadow("pool-alpha")).toBe(mismatchedOracle);
      }
      expect(warnLines).toHaveLength(1);
      const stats = bloodKernelShadowStats(env);
      expect(stats).toMatchObject({
        calls: 3,
        mismatches: 3,
        fallbacks: 0,
        loggedMismatches: 1,
        suppressedMismatches: 2,
        lastMismatchFamily: "pool-score",
        lastMismatchAt: new Date(now).toISOString(),
      });
      const line = warnLines[0] ?? "";
      const log = mismatchLogSchema.parse(JSON.parse(line));
      expect(log).toMatchObject({
        level: "warn",
        event: "blood_kernel_shadow_mismatch",
        family: "pool-score",
        pool: "pool-alpha",
        totalMismatches: 1,
        suppressedSinceLastLog: 0,
        message: "Blood kernel shadow result differs from the TypeScript oracle for pool-score",
      });
      expect(log.bloodDigest).not.toBe(log.tsDigest);
      expect(line).not.toContain("healthy");
      expect(line).not.toContain("oracle-mismatch");

      now += 1_000;
      await runShadow("pool-beta");
      expect(warnLines).toHaveLength(2);

      now += 61_000;
      await runShadow("pool-alpha");
      expect(warnLines).toHaveLength(3);
      const later = mismatchLogSchema.parse(JSON.parse(warnLines[2] ?? ""));
      expect(later).toMatchObject({
        family: "pool-score",
        pool: "pool-alpha",
        totalMismatches: 5,
        suppressedSinceLastLog: 2,
      });
    } finally {
      worker.close();
    }
  });

  it("records per-family soak counters for the Blood-primary TA gate", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    try {
      const enabledFixtures = TA_ENTER_FIXTURES.filter((fixture) => fixture.enabled);
      for (const fixture of enabledFixtures) {
        await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
          worker,
          env: {},
          pool: "pool-ta",
        });
      }
      const stats = bloodKernelShadowStats({});
      expect(stats.families["exit-ta-guards"]).toMatchObject({
        calls: enabledFixtures.length,
        mismatches: 0,
        fallbacks: 0,
      });
    } finally {
      worker.close();
    }
  });

  it("counts a TA gate fallback and fails open when the worker errors", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    try {
      worker.request = async () => Promise.reject(new Error("simulated TA worker failure"));
      const result = await evaluateTaEnterBlocked(true, TA_ENTER_FIXTURES[3]!.signal, {
        worker,
        env: {},
        pool: "pool-ta",
      });
      expect(result).toBe(false);
      expect(bloodKernelShadowStats({}).families["exit-ta-guards"]).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 1,
      });
    } finally {
      worker.close();
    }
  });

  it("counts a shadow fallback when the worker returns a typed error", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
    const fallbackRows = [{ name: "fallback", penaltyBps: 10_000, finalCenti: 8_000 }];
    try {
      const out = await runBloodKernelWithFallback({
        family: "no-such-family",
        args: {},
        schema: scoreRowsSchema,
        fallback: () => fallbackRows,
        worker,
        env,
      });
      expect(out).toBe(fallbackRows);
      expect(bloodKernelShadowStats(env)).toMatchObject({
        calls: 1,
        mismatches: 0,
        fallbacks: 1,
      });
    } finally {
      worker.close();
    }
  });
});
