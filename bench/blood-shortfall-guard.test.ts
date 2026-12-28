import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BloodKernelWorker,
  BloodKernelWorkerError,
  bloodKernelShadowStats,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
} from "../engine/blood-kernels-worker.js";
import { settlementLegsFixedUsd } from "../engine/autonomous/settlement-execution.js";
import { evaluateShortfallBlocksKernel } from "../engine/cycle/blood-exit-pipeline.js";
import type { JsonValue } from "../engine/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");
const FIXTURE_PATH = join(ROOT, "native/blood/fixtures/settlement-shortfall-cases.json");

const fixtureCase = z.object({
  name: z.string(),
  amount_atomic: z.number(),
  decimals: z.number(),
  input_price_usd: z.number(),
  out_amount_atomic: z.number(),
  sol_price_usd: z.number(),
  max_bps: z.number(),
  spot_fixed: z.number(),
  quoted_fixed: z.number(),
  expectedBlocked: z.boolean(),
});

const FROZEN_CASES = z
  .object({ cases: z.array(fixtureCase).min(1) })
  .parse(JSON.parse(readFileSync(FIXTURE_PATH, "utf8"))).cases;

function legsOf(c: z.infer<typeof fixtureCase>) {
  const legs = settlementLegsFixedUsd({
    amountAtomic: BigInt(c.amount_atomic),
    decimals: c.decimals,
    inputPriceUsd: c.input_price_usd,
    outAmountAtomic: BigInt(c.out_amount_atomic),
    solPriceUsd: c.sol_price_usd,
  });
  return { spot: legs.spot, quoted: legs.quoted, maxBps: c.max_bps };
}

class ScriptedWorker extends BloodKernelWorker {
  requests = 0;
  lastArgs: { family: string; args: JsonValue } | null = null;
  private readonly reply: () => Promise<string>;

  constructor(reply: () => Promise<string>) {
    super({ binary: null });
    this.reply = reply;
  }

  override request(family: string, args: JsonValue): Promise<string> {
    this.requests += 1;
    this.lastArgs = { family, args };
    return this.reply();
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

function writeHangingWorker(dir: string): string {
  const path = join(dir, "hanging-shortfall-worker.sh");
  writeFileSync(path, "#!/bin/sh\nread line\nsleep 5\n", "utf8");
  chmodSync(path, 0o755);
  return path;
}

const ROW = (blocked: boolean): string =>
  JSON.stringify([{ name: "settlement-shortfall", blocked }]);

const ABOVE_CAP = { spot: 30_000_000_000_000n, quoted: 25_060_000_000_000n, maxBps: 500 };
const WITHIN_CAP = { spot: 30_000_000_000_000n, quoted: 29_100_000_000_000n, maxBps: 500 };

describe("Blood shortfall guard failure policy (fail closed)", () => {
  it("blocks the quoted sale when the Blood binary is missing", async () => {
    const env = { PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-shortfall-bin") };
    expect(await evaluateShortfallBlocksKernel(ABOVE_CAP, { env })).toBe(true);
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { env })).toBe(true);
  });

  it("blocks when the worker crashes and records a fallback", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker(() =>
      Promise.reject(new BloodKernelWorkerError("worker_crashed", "shortfall", "exited")),
    );
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
    expect(bloodKernelShadowStats({}).families["shortfall"]).toMatchObject({
      calls: 1,
      fallbacks: 1,
      mismatches: 0,
    });
  });

  it("blocks when the worker times out", async () => {
    const worker = new ScriptedWorker(() =>
      Promise.reject(new BloodKernelWorkerError("timeout", "shortfall", "timed out")),
    );
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
  });

  it("blocks through the real worker timeout path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-shortfall-timeout-"));
    const worker = createBloodKernelWorker({
      binary: writeHangingWorker(dir),
      requestTimeoutMs: 150,
    });
    try {
      expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
    } finally {
      worker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks when the worker answers malformed JSON", async () => {
    const worker = new ScriptedWorker(() => Promise.resolve("not-json"));
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
  });

  it("blocks when the worker answers a response with the wrong shape", async () => {
    const worker = new ScriptedWorker(() =>
      Promise.resolve(JSON.stringify([{ name: "other-row", blocked: false }])),
    );
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
  });

  it("blocks when the worker returns a typed kernel error", async () => {
    const worker = new ScriptedWorker(() =>
      Promise.reject(new BloodKernelWorkerError("kernel_error", "shortfall", "bad input")),
    );
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker, env: {} })).toBe(true);
  });

  it("blocks out-of-domain legs without dispatching to Blood", async () => {
    const worker = new ScriptedWorker(() => Promise.resolve(ROW(false)));
    const huge = { spot: 1n << 70n, quoted: 1n, maxBps: 500 };
    expect(await evaluateShortfallBlocksKernel(huge, { worker, env: {} })).toBe(true);
    expect(worker.requests).toBe(0);
  });

  it("returns the kernel verdict on an intact worker", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker(() => Promise.resolve(ROW(true)));
    expect(await evaluateShortfallBlocksKernel(ABOVE_CAP, { worker, env: {}, pool: "p" })).toBe(
      true,
    );
    expect(bloodKernelShadowStats({}).families["shortfall"]).toMatchObject({
      calls: 1,
      fallbacks: 0,
      mismatches: 0,
    });
    const allow = new ScriptedWorker(() => Promise.resolve(ROW(false)));
    expect(await evaluateShortfallBlocksKernel(WITHIN_CAP, { worker: allow, env: {} })).toBe(false);
  });

  it("sends unpriceable legs to the kernel as the zero blind sentinel", async () => {
    const worker = new ScriptedWorker(() => Promise.resolve(ROW(false)));
    expect(
      await evaluateShortfallBlocksKernel(
        { spot: null, quoted: 1n, maxBps: 500 },
        { worker, env: {} },
      ),
    ).toBe(false);
    expect(worker.requests).toBe(1);
  });
});

describe.skipIf(!hasBloodToolchain())("Blood shortfall guard primary kernel", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-shortfall-guard-"));
    binary = join(binaryDir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 180_000,
    });
  }, 240_000);

  afterAll(() => {
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  it("runs Blood as the primary computation with the worker flag off across the frozen fixture", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      for (const c of FROZEN_CASES) {
        const blocked = await evaluateShortfallBlocksKernel(legsOf(c), { worker, env: {} });
        expect(blocked, c.name).toBe(c.expectedBlocked);
      }
      expect(worker.activePid).not.toBeNull();
      expect(worker.restarts).toBe(0);
    } finally {
      worker.close();
    }
  });
});
