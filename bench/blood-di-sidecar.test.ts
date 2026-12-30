/**
 * Spike: the DI-wired Blood kernel binary (`needs { tls.Tls }`, `tls.Disabled`
 * selected at `main`) driven by a tiny TypeScript supervisor over NDJSON.
 *
 * Test/bench only — no production import path uses this supervisor. It starts
 * the binary as a single `serve` process, sends single and batch requests,
 * restarts it after a kill, and reports RSS and p95 latency alongside the
 * existing `BloodKernelWorker` child for comparison.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import type { JsonValue } from "../engine/types.js";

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

const singleResponseSchema = z.object({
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

type SidecarResponse = z.infer<typeof singleResponseSchema>;
type SidecarBatchResponse = z.infer<typeof batchResponseSchema>;

interface SupervisorLog {
  readonly event: "spawn" | "exit" | "restart" | "write_error";
  readonly pid: number | null;
  readonly detail?: string;
}

interface PendingRequest {
  readonly kind: "single" | "batch";
  readonly resolve: (value: SidecarResponse | SidecarBatchResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Minimal supervisor: owns spawn, one-request-at-a-time NDJSON framing, pending
 * promise lifecycle, restart after exit, and structured lifecycle log entries.
 * Secrets, config, and persistent logging stay out of this spike.
 */
class BloodSidecarSupervisor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private lineBuffer = "";
  private nextRequestId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private stderrTail = "";
  readonly logs: SupervisorLog[] = [];

  constructor(private readonly binary: string) {}

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  stderr(): string {
    return this.stderrTail;
  }

  async request(family: string, args: JsonValue): Promise<SidecarResponse> {
    const id = `req-${this.nextRequestId}`;
    this.nextRequestId += 1;
    const raw = await this.send(
      id,
      "single",
      `${JSON.stringify({ id, family, args: JSON.stringify(args) })}\n`,
    );
    return singleResponseSchema.parse(raw);
  }

  async batch(
    items: ReadonlyArray<{ readonly family: string; readonly args: unknown }>,
  ): Promise<SidecarBatchResponse> {
    const id = `batch-${this.nextRequestId}`;
    this.nextRequestId += 1;
    const batch = items.map((item) => ({ family: item.family, args: JSON.stringify(item.args) }));
    const raw = await this.send(id, "batch", `${JSON.stringify({ id, batch })}\n`);
    return batchResponseSchema.parse(raw);
  }

  restart(): void {
    const child = this.child;
    if (child === null) return;
    this.child = null;
    this.lineBuffer = "";
    this.rejectPending(new Error("sidecar restarted"));
    child.kill("SIGKILL");
    this.logs.push({ event: "restart", pid: child.pid ?? null });
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.lineBuffer = "";
    this.rejectPending(new Error("sidecar closed"));
    child?.kill("SIGKILL");
  }

  private send(
    id: string,
    kind: "single" | "batch",
    line: string,
  ): Promise<SidecarResponse | SidecarBatchResponse> {
    this.ensureStarted();
    const child = this.child;
    if (child === null) return Promise.reject(new Error("sidecar failed to start"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`sidecar request timed out: ${id}`));
      }, 5_000);
      this.pending.set(id, { kind, resolve, reject, timer });
      child.stdin.write(line, (error) => {
        if (error === undefined || error === null) return;
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        this.logs.push({ event: "write_error", pid: child.pid ?? null, detail: error.message });
        pending.reject(new Error(`sidecar write failed: ${error.message}`));
      });
    });
  }

  private ensureStarted(): void {
    if (this.child !== null) return;
    const child = spawn(this.binary, ["serve"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.logs.push({ event: "spawn", pid: child.pid ?? null });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2_048);
    });
    child.on("exit", (code, signal) => {
      this.logs.push({
        event: "exit",
        pid: child.pid ?? null,
        detail: `${code ?? "null"}/${signal ?? "null"}`,
      });
      if (this.child !== child) return;
      this.child = null;
      this.rejectPending(new Error(`sidecar exited (${code ?? "null"}/${signal ?? "null"})`));
    });
  }

  private onStdout(chunk: string): void {
    this.lineBuffer += chunk;
    let newline = this.lineBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.lineBuffer.slice(0, newline);
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line.trim().length > 0) this.onLine(line);
      newline = this.lineBuffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    const parsed: unknown = JSON.parse(line);
    const id = z.object({ id: z.string().nullable() }).parse(parsed).id;
    if (id === null) return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (pending.kind === "single") {
      pending.resolve(singleResponseSchema.parse(parsed));
    } else {
      pending.resolve(batchResponseSchema.parse(parsed));
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index] ?? 0;
}

function readRssBytes(pid: number | null): number | null {
  if (pid === null) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    const kb = match?.[1];
    if (kb !== undefined) return Number(kb) * 1024;
  } catch {
    // fall through to ps
  }
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

function readChildRssByBinary(parentPid: number, binary: string): number | null {
  try {
    const out = execFileSync("ps", ["-o", "pid=,rss=,args=", "--ppid", String(parentPid)], {
      encoding: "utf8",
      stdio: "pipe",
    });
    for (const line of out.split("\n")) {
      if (!line.includes(binary)) continue;
      const parts = line.trim().split(/\s+/);
      const rssKb = Number(parts[1]);
      if (Number.isFinite(rssKb) && rssKb > 0) return rssKb * 1024;
    }
  } catch {
    return null;
  }
  return null;
}

const ITERATIONS = 200;
const WARMUP = 20;

async function measureSupervisorLatency(supervisor: BloodSidecarSupervisor): Promise<{
  readonly medianMs: number;
  readonly p95Ms: number;
}> {
  for (let i = 0; i < WARMUP; i += 1) {
    const response = await supervisor.request("pool-score", SCORE_ARGS);
    expect(response.ok).toBe(true);
  }
  const samples: number[] = [];
  for (let i = 0; i < ITERATIONS; i += 1) {
    const started = performance.now();
    const response = await supervisor.request("pool-score", SCORE_ARGS);
    samples.push(performance.now() - started);
    expect(response.ok).toBe(true);
  }
  return { medianMs: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95) };
}

describe.skipIf(!hasBloodToolchain())("Blood DI sidecar spike", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-di-sidecar-"));
    binary = join(binaryDir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 240_000,
    });
  }, 300_000);

  afterAll(() => {
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  it("serves single and batch NDJSON and restarts after a kill", async () => {
    const supervisor = new BloodSidecarSupervisor(binary);
    try {
      const single = await supervisor.request("pool-score", SCORE_ARGS);
      expect(single).toMatchObject({ family: "pool-score", ok: true });
      expect(single.id).not.toBeNull();

      const batch = await supervisor.batch([
        { family: "pool-score", args: SCORE_ARGS },
        { family: "pool-score", args: SCORE_ARGS },
      ]);
      expect(batch.count).toBe(2);
      expect(batch.results.map((item) => item.family)).toEqual(["pool-score", "pool-score"]);
      expect(batch.results.every((item) => item.ok)).toBe(true);

      const firstPid = supervisor.pid();
      expect(firstPid).not.toBeNull();
      supervisor.restart();
      const afterRestart = await supervisor.request("pool-score", SCORE_ARGS);
      expect(afterRestart.ok).toBe(true);
      const secondPid = supervisor.pid();
      expect(secondPid).not.toBeNull();
      expect(secondPid).not.toBe(firstPid);
      expect(supervisor.logs.map((entry) => entry.event)).toContain("spawn");
      expect(supervisor.logs.map((entry) => entry.event)).toContain("restart");
    } finally {
      supervisor.close();
    }
  });

  it("measures sidecar RSS and p95 latency against the production worker child", async () => {
    const supervisor = new BloodSidecarSupervisor(binary);
    const worker = createBloodKernelWorker({ binary });
    try {
      const sidecarLatency = await measureSupervisorLatency(supervisor);
      const sidecarRss = readRssBytes(supervisor.pid());
      const hostRss = process.memoryUsage().rss;

      for (let i = 0; i < WARMUP; i += 1) {
        await worker.request("pool-score", SCORE_ARGS);
      }
      const workerSamples: number[] = [];
      for (let i = 0; i < ITERATIONS; i += 1) {
        const started = performance.now();
        await worker.request("pool-score", SCORE_ARGS);
        workerSamples.push(performance.now() - started);
      }
      const workerLatency = {
        medianMs: percentile(workerSamples, 0.5),
        p95Ms: percentile(workerSamples, 0.95),
      };
      const workerRss = readChildRssByBinary(process.pid, binary);

      const summary = {
        iterations: ITERATIONS,
        sidecar: {
          rssMiB: sidecarRss === null ? null : sidecarRss / (1024 * 1024),
          medianMs: sidecarLatency.medianMs,
          p95Ms: sidecarLatency.p95Ms,
        },
        productionWorkerChild: {
          rssMiB: workerRss === null ? null : workerRss / (1024 * 1024),
          medianMs: workerLatency.medianMs,
          p95Ms: workerLatency.p95Ms,
        },
        supervisorHostRssMiB: hostRss / (1024 * 1024),
      };
      console.log(`blood-di-sidecar ${JSON.stringify(summary)}`);

      expect(sidecarRss).not.toBeNull();
      expect(sidecarRss ?? Number.MAX_SAFE_INTEGER).toBeLessThan(64 * 1024 * 1024);
      expect(sidecarLatency.p95Ms).toBeLessThan(50);
      expect(workerLatency.p95Ms).toBeLessThan(50);
    } finally {
      supervisor.close();
      worker.close();
    }
  });
});
