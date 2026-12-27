import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  bloodKernelShadowStats,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  applyMinReentryFloor,
  computeCooldownForExit,
  mergePoolCooldown,
  nextOorExitCount,
  resolveReentryCooldownMs,
  type ExitCooldownConfig,
} from "../engine/cooldown.js";
import { evaluateMakerUnwind } from "../engine/maker-unwind.js";
import { evaluateTremorStep } from "../engine/tremor-exit.js";
import {
  settlementLegsFixedUsd,
  settlementShortfallBlocks,
} from "../engine/autonomous/settlement-execution.js";
import {
  computeCooldownArmKernel,
  evaluateMakerUnwindKernel,
  evaluateShortfallBlocksKernel,
  evaluateTremorExitKernel,
  type CooldownArmKernelInput,
} from "../engine/cycle/blood-exit-pipeline.js";
import type { PoolCooldown } from "../engine/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

class RecordingWorker extends BloodKernelWorker {
  readonly calls: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  response: ((items: ReadonlyArray<BloodKernelBatchItem>) => BloodKernelBatchOutcome[]) | null =
    null;
  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.calls.push([...items]);
    if (this.response !== null) return Promise.resolve(this.response(items));
    return Promise.reject(new Error("simulated worker failure"));
  }
}

class FailingWorker extends BloodKernelWorker {
  override request(): Promise<string> {
    return Promise.reject(new Error("simulated worker failure"));
  }
  override requestBatch(): Promise<BloodKernelBatchOutcome[]> {
    return Promise.reject(new Error("simulated worker failure"));
  }
}

const COOLDOWN_CONFIG: ExitCooldownConfig = {
  oorCooldownMs: 4 * 3_600_000,
  repeatOorCooldownMs: 12 * 3_600_000,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: true,
  feeDensityCooldownMinMs: 30 * 60_000,
  feeDensityHighPct: 0.002,
  feeDensityLowPct: 0.0002,
  lossCapCooldownMs: 12 * 3_600_000,
};

function tsCooldownArm(input: CooldownArmKernelInput): PoolCooldown | null {
  const trigger = input.trigger;
  const count = input.existingOorCount;
  if (trigger === "oor") {
    const duration = applyMinReentryFloor(
      computeCooldownForExit({
        trigger: "oor",
        consecutiveOorExits: count,
        config: input.config,
        feeDensityPpmPerDay: null,
      }),
      input.minReentryMs,
    );
    const next = nextOorExitCount("oor", count);
    return mergePoolCooldown(input.existingCooldown, {
      poolAddress: input.targetPoolAddress,
      cooldownUntil: input.nowMs + duration,
      reason: `OOR exit (#${next})`,
      consecutiveOorExits: next,
    });
  }
  if (trigger === "low-yield") {
    const duration = applyMinReentryFloor(
      computeCooldownForExit({
        trigger: "low-yield",
        consecutiveOorExits: count,
        config: input.config,
        feeDensityPpmPerDay: input.feeDensityPpmPerDay,
      }),
      input.minReentryMs,
    );
    return mergePoolCooldown(input.existingCooldown, {
      poolAddress: input.targetPoolAddress,
      cooldownUntil: input.nowMs + duration,
      reason: "Low yield exit",
      consecutiveOorExits: nextOorExitCount("low-yield", count),
    });
  }
  if (trigger === "loss-cap") {
    const duration = computeCooldownForExit({
      trigger: "loss-cap",
      consecutiveOorExits: count,
      config: input.config,
      feeDensityPpmPerDay: null,
    });
    if (duration > 0) {
      return mergePoolCooldown(input.existingCooldown, {
        poolAddress: input.targetPoolAddress,
        cooldownUntil: input.nowMs + applyMinReentryFloor(duration, input.minReentryMs),
        reason: "Loss-cap exit",
        consecutiveOorExits: count,
      });
    }
  }
  const generic = resolveReentryCooldownMs({
    exitReason: input.exitReason,
    realizedPnlUsd: input.realizedPnlUsd,
    winReentryCooldownMs: input.winReentryCooldownMs,
    winReentryMinNetUsd: input.winReentryMinNetUsd,
    minReentryCooldownMs: input.minReentryMs,
  });
  if (generic <= 0) return null;
  return mergePoolCooldown(input.existingCooldown, {
    poolAddress: input.targetPoolAddress,
    cooldownUntil: input.nowMs + generic,
    reason: input.winAware
      ? "Re-entry cooldown after exit (win-aware)"
      : "Re-entry cooldown after exit (churn throttle)",
    consecutiveOorExits: count,
  });
}

const EXISTING: PoolCooldown = {
  poolAddress: "pool-a",
  cooldownUntil: 2_000_000,
  reason: "OOR exit (#1)",
  consecutiveOorExits: 1,
};

const ARM_FIXTURES: ReadonlyArray<{ name: string; input: CooldownArmKernelInput }> = [
  {
    name: "oor-fresh",
    input: {
      trigger: "oor",
      targetPoolAddress: "pool-a",
      existingCooldown: null,
      existingOorCount: 0,
      minReentryMs: 300_000,
      genericDurationMs: 0,
      winAware: false,
      winEligible: false,
      winReentryCooldownMs: 300_000,
      winReentryMinNetUsd: 0.05,
      exitReason: "[oor-exit] out of range",
      realizedPnlUsd: null,
      config: COOLDOWN_CONFIG,
      feeDensityPpmPerDay: null,
      nowMs: 1_000_000,
    },
  },
  {
    name: "oor-escalated-merge",
    input: {
      trigger: "oor",
      targetPoolAddress: "pool-a",
      existingCooldown: EXISTING,
      existingOorCount: 2,
      minReentryMs: 300_000,
      genericDurationMs: 0,
      winAware: false,
      winEligible: false,
      winReentryCooldownMs: 300_000,
      winReentryMinNetUsd: 0.05,
      exitReason: "[oor-exit] out of range",
      realizedPnlUsd: null,
      config: COOLDOWN_CONFIG,
      feeDensityPpmPerDay: null,
      nowMs: 1_000_000,
    },
  },
  {
    name: "low-yield-midband",
    input: {
      trigger: "low-yield",
      targetPoolAddress: "pool-a",
      existingCooldown: null,
      existingOorCount: 1,
      minReentryMs: 300_000,
      genericDurationMs: 0,
      winAware: false,
      winEligible: false,
      winReentryCooldownMs: 300_000,
      winReentryMinNetUsd: 0.05,
      exitReason: "[low-yield] thin fees",
      realizedPnlUsd: -1.2,
      config: COOLDOWN_CONFIG,
      feeDensityPpmPerDay: 900,
      nowMs: 1_000_000,
    },
  },
  {
    name: "generic-win-aware",
    input: {
      trigger: null,
      targetPoolAddress: "pool-a",
      existingCooldown: EXISTING,
      existingOorCount: 1,
      minReentryMs: 2 * 3_600_000,
      genericDurationMs: 300_000,
      winAware: true,
      winEligible: true,
      winReentryCooldownMs: 300_000,
      winReentryMinNetUsd: 0.05,
      exitReason: "[tp-target] take profit",
      realizedPnlUsd: 1.25,
      config: COOLDOWN_CONFIG,
      feeDensityPpmPerDay: null,
      nowMs: 2_500_000,
    },
  },
  {
    name: "generic-loss-fail-closed",
    input: {
      trigger: null,
      targetPoolAddress: "pool-a",
      existingCooldown: null,
      existingOorCount: 0,
      minReentryMs: 2 * 3_600_000,
      genericDurationMs: 2 * 3_600_000,
      winAware: false,
      winEligible: false,
      winReentryCooldownMs: 300_000,
      winReentryMinNetUsd: 0.05,
      exitReason: "[trailing-stop] stop",
      realizedPnlUsd: -0.4,
      config: COOLDOWN_CONFIG,
      feeDensityPpmPerDay: null,
      nowMs: 1_000_000,
    },
  },
];

const TREMOR_CONFIG = { minDrops: 2, dropPct: 0.05, bouncePct: 0.025 };

const TREMOR_FIXTURES = [
  { name: "no-state-dip", state: undefined, pnlPct: -0.06, nowMs: 1_000_000 },
  {
    name: "second-dip-bounce",
    state: {
      tremorTimestampsMs: [900_000],
      inDip: false,
      severeHitAtMs: null,
      hasRecoveredSinceArm: false,
    },
    pnlPct: -0.06,
    nowMs: 1_000_000,
  },
  {
    name: "armed-bounce",
    state: {
      tremorTimestampsMs: [900_000, 950_000],
      inDip: true,
      severeHitAtMs: null,
      hasRecoveredSinceArm: false,
    },
    pnlPct: -0.02,
    nowMs: 1_000_000,
  },
  {
    name: "severe-rebreak",
    state: {
      tremorTimestampsMs: [900_000],
      inDip: false,
      severeHitAtMs: 990_000,
      hasRecoveredSinceArm: false,
    },
    pnlPct: -0.09,
    nowMs: 1_000_000,
  },
];

const MAKER_FIXTURES = [
  {
    name: "place-below",
    input: {
      oorSide: "below" as const,
      activeBinId: 100,
      binStep: 20,
      hasTokenX: true,
      isQuoteStableOrSolX: false,
      positionSizeUsd: 125.5,
      unrealizedPnlBps: -320,
      recentDriftBps: -120,
      estimatedTakerImpactBps: 80,
      baseFeeRateBps: 45,
      relistGasCostUsd: 0.42,
      unwindStartedAtMs: null,
      nowMs: 1_000_000,
      lossCapBreached: false,
    },
    config: {
      enabled: true,
      widthBins: 6,
      maxTimeoutMs: 1_800_000,
      maxLossBps: -500,
      minExpectedSaveBps: 30,
      maxDowntrendBps: -300,
    },
  },
  {
    name: "active-hold",
    input: {
      oorSide: "below" as const,
      activeBinId: 100,
      binStep: 20,
      hasTokenX: true,
      isQuoteStableOrSolX: false,
      positionSizeUsd: 125.5,
      unrealizedPnlBps: -120,
      recentDriftBps: -10,
      estimatedTakerImpactBps: 80,
      baseFeeRateBps: 45,
      relistGasCostUsd: 0.42,
      unwindStartedAtMs: 500_000,
      nowMs: 1_000_000,
      lossCapBreached: false,
    },
    config: {
      enabled: true,
      widthBins: 6,
      maxTimeoutMs: 1_800_000,
      maxLossBps: -500,
      minExpectedSaveBps: 30,
      maxDowntrendBps: -300,
    },
  },
  {
    name: "loss-cap-stop",
    input: {
      oorSide: "below" as const,
      activeBinId: 100,
      binStep: 20,
      hasTokenX: true,
      isQuoteStableOrSolX: false,
      positionSizeUsd: 80,
      unrealizedPnlBps: -900,
      recentDriftBps: -50,
      estimatedTakerImpactBps: 80,
      baseFeeRateBps: 45,
      relistGasCostUsd: 0.42,
      unwindStartedAtMs: 500_000,
      nowMs: 1_000_000,
      lossCapBreached: true,
    },
    config: {
      enabled: true,
      widthBins: 6,
      maxTimeoutMs: 1_800_000,
      maxLossBps: -500,
      minExpectedSaveBps: 30,
      maxDowntrendBps: -300,
    },
  },
];

const SHORTFALL_FIXTURES = [
  {
    name: "above-cap",
    input: {
      amountAtomic: 1_000_000n,
      decimals: 6,
      inputPriceUsd: 2.5,
      outAmountAtomic: 20_000_000n,
      solPriceUsd: 100,
      maxBps: 500,
    },
    expected: true,
  },
  {
    name: "within-cap",
    input: {
      amountAtomic: 1_000_000n,
      decimals: 6,
      inputPriceUsd: 2.5,
      outAmountAtomic: 24_800_000n,
      solPriceUsd: 100,
      maxBps: 500,
    },
    expected: false,
  },
];

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe("Blood exit pipeline wiring (flags off / fallback / shadow)", () => {
  it("flag off is identical to today and never touches the worker", async () => {
    const worker = new RecordingWorker({ binary: null });
    for (const fixture of ARM_FIXTURES) {
      const result = await computeCooldownArmKernel(fixture.input, { worker, env: {} });
      expect(result, fixture.name).toEqual(tsCooldownArm(fixture.input));
    }
    for (const fixture of TREMOR_FIXTURES) {
      const result = await evaluateTremorExitKernel(
        { positionId: fixture.name, ...fixture, config: TREMOR_CONFIG },
        { worker, env: {} },
      );
      expect(result, fixture.name).toEqual(
        evaluateTremorStep({
          state: fixture.state,
          pnlPct: fixture.pnlPct,
          nowMs: fixture.nowMs,
          config: TREMOR_CONFIG,
        }),
      );
    }
    for (const fixture of MAKER_FIXTURES) {
      const result = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
        worker,
        env: {},
      });
      expect(result, fixture.name).toEqual(evaluateMakerUnwind(fixture.input, fixture.config));
    }
    for (const fixture of SHORTFALL_FIXTURES) {
      const legs = settlementLegsFixedUsd(fixture.input);
      const result = await evaluateShortfallBlocksKernel(
        {
          spot: legs.spot,
          quoted: legs.quoted,
          maxBps: fixture.input.maxBps,
          fallback: settlementShortfallBlocks(fixture.input),
        },
        { worker, env: {} },
      );
      expect(result, fixture.name).toBe(fixture.expected);
    }
    expect(worker.calls).toHaveLength(0);
    expect(worker.isRunning).toBe(false);
  });

  it("falls back to the TypeScript computation when the worker fails", async () => {
    const worker = new FailingWorker({ binary: null });
    const env = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
    for (const fixture of ARM_FIXTURES) {
      const result = await computeCooldownArmKernel(fixture.input, { worker, env });
      expect(result, fixture.name).toEqual(tsCooldownArm(fixture.input));
    }
    for (const fixture of TREMOR_FIXTURES) {
      const result = await evaluateTremorExitKernel(
        { positionId: fixture.name, ...fixture, config: TREMOR_CONFIG },
        { worker, env },
      );
      expect(result, fixture.name).toEqual(
        evaluateTremorStep({
          state: fixture.state,
          pnlPct: fixture.pnlPct,
          nowMs: fixture.nowMs,
          config: TREMOR_CONFIG,
        }),
      );
    }
    for (const fixture of MAKER_FIXTURES) {
      const result = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
        worker,
        env,
      });
      expect(result, fixture.name).toEqual(evaluateMakerUnwind(fixture.input, fixture.config));
    }
    for (const fixture of SHORTFALL_FIXTURES) {
      const legs = settlementLegsFixedUsd(fixture.input);
      const fallback = settlementShortfallBlocks(fixture.input);
      const result = await evaluateShortfallBlocksKernel(
        {
          spot: legs.spot,
          quoted: legs.quoted,
          maxBps: fixture.input.maxBps,
          fallback,
        },
        { worker, env },
      );
      expect(result, fixture.name).toBe(fixture.expected);
      expect(result, fixture.name).toBe(fallback);
    }
  });

  it("shadow mismatch returns the TypeScript value and records the mismatch", async () => {
    resetBloodKernelShadowStats();
    const worker = new RecordingWorker({ binary: null });
    worker.response = (items) =>
      items.map((item) => ({
        family: item.family,
        ok: true,
        result: JSON.stringify([
          {
            name: "exit-tremor-shadow",
            exit: true,
            reason: 1,
            tremor_count: 99,
            armed: true,
            next_timestamps_ms: [],
            next_in_dip: false,
            next_severe_hit_at_ms: null,
            next_has_recovered_since_arm: false,
          },
        ]),
      }));
    const env = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
    const fixture = { state: undefined, pnlPct: -0.06, nowMs: 1_000_000 };
    const result = await evaluateTremorExitKernel(
      { positionId: "shadow-pool", ...fixture, config: TREMOR_CONFIG },
      { worker, env, pool: "pool-shadow" },
    );
    expect(result).toEqual(
      evaluateTremorStep({
        state: fixture.state,
        pnlPct: fixture.pnlPct,
        nowMs: fixture.nowMs,
        config: TREMOR_CONFIG,
      }),
    );
    expect(bloodKernelShadowStats(env)).toMatchObject({
      calls: 1,
      mismatches: 1,
      fallbacks: 0,
      lastMismatchFamily: "tremor-exit",
    });
  });

  it("batches all kernels needed for a cooldown arm into one request", async () => {
    const worker = new RecordingWorker({ binary: null });
    const env = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
    const lowYield = ARM_FIXTURES.find((fixture) => fixture.name === "low-yield-midband");
    const generic = ARM_FIXTURES.find((fixture) => fixture.name === "generic-win-aware");
    expect(lowYield).toBeDefined();
    expect(generic).toBeDefined();
    if (lowYield === undefined || generic === undefined) return;
    await computeCooldownArmKernel(lowYield.input, { worker, env });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.map((item) => item.family)).toEqual(["low-yield", "cooldown"]);
    await computeCooldownArmKernel(generic.input, { worker, env });
    expect(worker.calls).toHaveLength(2);
    expect(worker.calls[1]?.map((item) => item.family)).toEqual(["cooldown", "cooldown-win"]);
  });
});

describe.skipIf(!hasBloodToolchain())("Blood exit pipeline flag-on parity", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(async () => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-exit-"));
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

  it("matches TypeScript across the fixtures with the worker flag on", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = {
      [BLOOD_KERNEL_WORKER_FLAG]: "1",
      [BLOOD_KERNEL_SHADOW_FLAG]: "1",
    };
    try {
      for (const fixture of ARM_FIXTURES) {
        const result = await computeCooldownArmKernel(fixture.input, { worker, env });
        expect(result, fixture.name).toEqual(tsCooldownArm(fixture.input));
      }
      for (const fixture of TREMOR_FIXTURES) {
        const result = await evaluateTremorExitKernel(
          { positionId: fixture.name, ...fixture, config: TREMOR_CONFIG },
          { worker, env },
        );
        expect(result, fixture.name).toEqual(
          evaluateTremorStep({
            state: fixture.state,
            pnlPct: fixture.pnlPct,
            nowMs: fixture.nowMs,
            config: TREMOR_CONFIG,
          }),
        );
      }
      for (const fixture of MAKER_FIXTURES) {
        const result = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
          worker,
          env,
        });
        expect(result, fixture.name).toEqual(evaluateMakerUnwind(fixture.input, fixture.config));
      }
      for (const fixture of SHORTFALL_FIXTURES) {
        const legs = settlementLegsFixedUsd(fixture.input);
        const result = await evaluateShortfallBlocksKernel(
          {
            spot: legs.spot,
            quoted: legs.quoted,
            maxBps: fixture.input.maxBps,
            fallback: settlementShortfallBlocks(fixture.input),
          },
          { worker, env },
        );
        expect(result, fixture.name).toBe(fixture.expected);
      }
      const stats = bloodKernelShadowStats(env);
      // 8 cooldown-arm kernels + 4 tremor + 3 maker-unwind + 2 shortfall = 17.
      expect(stats).toMatchObject({
        calls: 17,
        mismatches: 0,
        fallbacks: 0,
        restarts: 0,
        lastMismatchFamily: null,
      });
    } finally {
      worker.close();
    }
  });
});
