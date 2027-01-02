import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  bloodKernelShadowStats,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
} from "../engine/blood-kernels-worker.js";
import {
  PROBED_BLOOD_KERNEL_FAMILIES,
  probeBloodKernelFamilies,
} from "../engine/blood-kernel-probe.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe("Blood kernel soak probe", () => {
  it("dispatches a representative fixture for every wired family", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    worker.request = async () => Promise.reject(new Error("simulated worker failure"));
    worker.requestBatch = async (items) =>
      items.map((item) => ({
        family: item.family,
        ok: false,
        error: { code: "kernel_error", message: "simulated item failure" },
      }));
    try {
      const report = await probeBloodKernelFamilies({ worker });
      expect(report.families.map((family) => family.family)).toEqual([
        ...PROBED_BLOOD_KERNEL_FAMILIES,
      ]);
      for (const family of report.families) {
        expect(family.executed, family.family).toBe(true);
        expect(family.calls, family.family).toBeGreaterThan(0);
      }
      expect(report.workerEnabled).toBe(true);
      expect(report.shadowEnabled).toBe(true);
      expect(report.ok).toBe(false);
    } finally {
      worker.close();
    }
  });

  it("rejects unknown family names instead of silently skipping them", async () => {
    const worker = createBloodKernelWorker({ binary: null });
    try {
      await expect(
        probeBloodKernelFamilies({ worker, families: ["shortfall", "no-such-family"] }),
      ).rejects.toThrow("unknown kernel family: no-such-family");
    } finally {
      worker.close();
    }
  });

  it("rejects a bounded but incorrect risk-budget-kelly result", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    worker.request = async (family) => {
      if (family !== "risk-budget-kelly") throw new Error(`unexpected family ${family}`);
      return JSON.stringify([
        {
          name: "lp-sizing",
          risk_budget_size_micro_usd: 0,
          kelly_multiplier_bps: 10_000,
          final_size_micro_usd: 0,
        },
      ]);
    };
    try {
      const report = await probeBloodKernelFamilies({
        worker,
        families: ["risk-budget-kelly"],
      });
      expect(report.ok).toBe(false);
      expect(report.families[0]).toMatchObject({
        family: "risk-budget-kelly",
        executed: true,
        mismatches: 1,
        fallbacks: 0,
      });
    } finally {
      worker.close();
    }
  });

  it("can target a single rare family", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    worker.request = async () => Promise.reject(new Error("simulated worker failure"));
    worker.requestBatch = async (items) =>
      items.map((item) => ({
        family: item.family,
        ok: false,
        error: { code: "kernel_error", message: "simulated item failure" },
      }));
    try {
      const report = await probeBloodKernelFamilies({ worker, families: ["shortfall"] });
      expect(report.families.map((family) => family.family)).toEqual(["shortfall"]);
      expect(report.families[0]).toMatchObject({ executed: true, calls: 1, mismatches: 0 });
    } finally {
      worker.close();
    }
  });
});

describe.skipIf(!hasBloodToolchain())("Blood kernel soak probe (real binary)", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-probe-"));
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

  it("proves every wired family executes and agrees with the TypeScript oracle", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    try {
      const report = await probeBloodKernelFamilies({ worker });
      expect(report.ok).toBe(true);
      expect(report.families).toHaveLength(PROBED_BLOOD_KERNEL_FAMILIES.length);
      for (const family of report.families) {
        expect(family.executed, family.family).toBe(true);
        expect(family.calls, family.family).toBeGreaterThan(0);
        expect(family.mismatches, family.family).toBe(0);
        expect(family.fallbacks, family.family).toBe(0);
      }
      const stats = bloodKernelShadowStats({
        [BLOOD_KERNEL_WORKER_FLAG]: "1",
        [BLOOD_KERNEL_SHADOW_FLAG]: "1",
      });
      for (const family of PROBED_BLOOD_KERNEL_FAMILIES) {
        expect(stats.families[family]?.calls, family).toBeGreaterThan(0);
      }
    } finally {
      worker.close();
    }
  });
});
