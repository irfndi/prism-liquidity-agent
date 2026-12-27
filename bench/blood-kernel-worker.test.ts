import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  BloodKernelWorkerError,
  bloodKernelWorkerEnabled,
  createBloodKernelWorker,
  runBloodKernelWithFallback,
} from "../engine/blood-kernels-worker.js";
import { poolScoreFinalCenti, poolScorePenaltyBps } from "../engine/pool-score.js";
import { evaluateTaEnterBlocked } from "../engine/cycle/blood-ta-enter-guard.js";
import { isTaEnterBlocked, type TaSignal } from "../engine/ta-signals.js";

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

  it("wired TA enter guard flag off skips the worker and matches TypeScript", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      for (const fixture of TA_ENTER_FIXTURES) {
        const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
          worker,
          env: {},
        });
        expect(result, fixture.name).toBe(isTaEnterBlocked(fixture.enabled, fixture.signal));
      }
      expect(worker.activePid).toBeNull();
      expect(worker.isRunning).toBe(false);
    } finally {
      worker.close();
    }
  });

  it("wired TA enter guard flag on matches TypeScript across representative fixtures", async () => {
    const worker = createBloodKernelWorker({ binary });
    const env = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
    try {
      for (const fixture of TA_ENTER_FIXTURES) {
        const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
          worker,
          env,
        });
        expect(result, fixture.name).toBe(isTaEnterBlocked(fixture.enabled, fixture.signal));
      }
      expect(worker.activePid).not.toBeNull();
      expect(worker.restarts).toBe(0);
    } finally {
      worker.close();
    }
  });
});
