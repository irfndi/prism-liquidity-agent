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
import {
  computeCooldownArmKernel,
  evaluateMakerUnwindKernel,
  evaluateTremorExitKernel,
  type CooldownArmKernelInput,
} from "../engine/cycle/blood-exit-pipeline.js";
import type { TremorPositionState } from "../engine/tremor-exit.js";
import type { JsonValue, PoolCooldown } from "../engine/types.js";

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

class ReplyWorker extends BloodKernelWorker {
  readonly calls: Array<{ family: string; args: JsonValue }> = [];
  private readonly reply: () => Promise<string>;

  constructor(reply: () => Promise<string>) {
    super({ binary: null });
    this.reply = reply;
  }

  override request(family: string, args: JsonValue): Promise<string> {
    this.calls.push({ family, args });
    return this.reply();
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

// Frozen oracle for the retired TypeScript `evaluateTremorStep` predicate
// (Phase 4 batch 7); the committed `tremor-exit-cases.json` is the same oracle.
interface TremorExpectation {
  readonly exit: boolean;
  readonly reason: "bounce" | "rebreak" | null;
  readonly tremorCount: number;
  readonly armed: boolean;
  readonly inDip: boolean;
  readonly severeHitAtMs: number | null;
  readonly hasRecoveredSinceArm: boolean;
}

const TREMOR_FIXTURES: ReadonlyArray<{
  readonly name: string;
  readonly state: TremorPositionState | undefined;
  readonly pnlPct: number;
  readonly nowMs: number;
  readonly expected: TremorExpectation;
}> = [
  {
    name: "no-state-dip",
    state: undefined,
    pnlPct: -0.06,
    nowMs: 1_000_000,
    expected: {
      exit: false,
      reason: null,
      tremorCount: 1,
      armed: false,
      inDip: true,
      severeHitAtMs: null,
      hasRecoveredSinceArm: false,
    },
  },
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
    expected: {
      exit: false,
      reason: null,
      tremorCount: 2,
      armed: true,
      inDip: true,
      severeHitAtMs: null,
      hasRecoveredSinceArm: false,
    },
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
    expected: {
      exit: true,
      reason: "bounce",
      tremorCount: 2,
      armed: true,
      inDip: false,
      severeHitAtMs: null,
      hasRecoveredSinceArm: true,
    },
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
    expected: {
      exit: false,
      reason: null,
      tremorCount: 2,
      armed: true,
      inDip: true,
      severeHitAtMs: 1_000_000,
      hasRecoveredSinceArm: false,
    },
  },
];

function expectTremorVerdict(
  result: Awaited<ReturnType<typeof evaluateTremorExitKernel>>,
  expected: TremorExpectation,
  label?: string,
): void {
  expect(result.exit, label).toBe(expected.exit);
  expect(result.reason, label).toBe(expected.reason);
  expect(result.tremorCount, label).toBe(expected.tremorCount);
  expect(result.armed, label).toBe(expected.armed);
  expect(result.state.inDip, label).toBe(expected.inDip);
  expect(result.state.severeHitAtMs, label).toBe(expected.severeHitAtMs);
  expect(result.state.hasRecoveredSinceArm, label).toBe(expected.hasRecoveredSinceArm);
}

const MAKER_FIXTURES = [
  {
    name: "place-below",
    expected: {
      action: "place-maker-unwind" as const,
      lowerBinId: 101,
      upperBinId: 106,
      strategy: "bidask" as const,
      expectedEdgeBps: 91,
      timeoutAtMs: 2_800_000,
    },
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
    expected: {
      action: "hold-maker-unwind" as const,
      remainingMs: 1_300_000,
    },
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
    expected: {
      action: "force-taker-exit" as const,
      reason: "loss-cap" as const,
    },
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
  });

  it("tremor-exit is Blood primary with the worker flag off and ignores shadow mode", async () => {
    resetBloodKernelShadowStats();
    const worker = new ReplyWorker(() =>
      Promise.resolve(
        JSON.stringify([
          {
            name: "exit-tremor-armed-bounce",
            exit: true,
            reason: 1,
            tremor_count: 2,
            armed: true,
            next_timestamps_ms: [900_000, 950_000],
            next_in_dip: false,
            next_severe_hit_at_ms: null,
            next_has_recovered_since_arm: true,
          },
        ]),
      ),
    );
    const fixture = TREMOR_FIXTURES.find((item) => item.name === "armed-bounce")!;
    const result = await evaluateTremorExitKernel(
      {
        positionId: fixture.name,
        state: fixture.state,
        pnlPct: fixture.pnlPct,
        nowMs: fixture.nowMs,
        config: TREMOR_CONFIG,
      },
      { worker, env: { PRISM_BLOOD_KERNEL_WORKER: "0", [BLOOD_KERNEL_SHADOW_FLAG]: "1" } },
    );
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.family).toBe("tremor-exit");
    expectTremorVerdict(result, fixture.expected, fixture.name);
    expect(result.valid).toBe(true);
    expect(result.reasoning).toContain("[tremor-exit] bounce exit");
    expect(bloodKernelShadowStats({})).toMatchObject({ calls: 1, mismatches: 0, fallbacks: 0 });
  });

  it("tremor-exit fails safe (no exit, prior state unchanged) when Blood is unavailable", async () => {
    const seeded = TREMOR_FIXTURES.find((item) => item.name === "armed-bounce")!;
    const missing = await evaluateTremorExitKernel(
      {
        positionId: seeded.name,
        state: seeded.state,
        pnlPct: seeded.pnlPct,
        nowMs: seeded.nowMs,
        config: TREMOR_CONFIG,
      },
      { env: { PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-tremor-exit-bin") } },
    );
    expect(missing.valid).toBe(false);
    expect(missing.exit).toBe(false);
    expect(missing.reasoning).toBeNull();
    expect(missing.state).toEqual(seeded.state);
    expect(missing.tremorCount).toBe(2);

    const failing = await evaluateTremorExitKernel(
      {
        positionId: seeded.name,
        state: seeded.state,
        pnlPct: seeded.pnlPct,
        nowMs: seeded.nowMs,
        config: TREMOR_CONFIG,
      },
      { worker: new FailingWorker({ binary: null }), env: {} },
    );
    expect(failing.valid).toBe(false);
    expect(failing.exit).toBe(false);
    expect(failing.state).toEqual(seeded.state);

    const malformed = await evaluateTremorExitKernel(
      {
        positionId: seeded.name,
        state: seeded.state,
        pnlPct: seeded.pnlPct,
        nowMs: seeded.nowMs,
        config: TREMOR_CONFIG,
      },
      { worker: new ReplyWorker(() => Promise.resolve("not-json")), env: {} },
    );
    expect(malformed.valid).toBe(false);
    expect(malformed.exit).toBe(false);
    expect(malformed.state).toEqual(seeded.state);

    const mismatched = await evaluateTremorExitKernel(
      {
        positionId: seeded.name,
        state: seeded.state,
        pnlPct: seeded.pnlPct,
        nowMs: seeded.nowMs,
        config: TREMOR_CONFIG,
      },
      {
        worker: new ReplyWorker(() => Promise.resolve(JSON.stringify([{ name: "wrong" }]))),
        env: {},
      },
    );
    expect(mismatched.valid).toBe(false);
    expect(mismatched.exit).toBe(false);
    expect(mismatched.state).toEqual(seeded.state);
  });

  it("tremor-exit fails safe without dispatching on disabled config and invalid inputs", async () => {
    const worker = new ReplyWorker(() => Promise.reject(new Error("must not be called")));
    const disabled = await evaluateTremorExitKernel(
      {
        positionId: "disabled",
        state: undefined,
        pnlPct: -0.075,
        nowMs: 1_000_000,
        config: { ...TREMOR_CONFIG, minDrops: 0 },
      },
      { worker, env: {} },
    );
    expect(disabled.valid).toBe(false);
    expect(disabled.exit).toBe(false);
    const invalidPnl = await evaluateTremorExitKernel(
      {
        positionId: "bad-pnl",
        state: undefined,
        pnlPct: Number.NaN,
        nowMs: 1_000_000,
        config: TREMOR_CONFIG,
      },
      { worker, env: {} },
    );
    expect(invalidPnl.valid).toBe(false);
    expect(invalidPnl.exit).toBe(false);
    expect(invalidPnl.pnlBps).toBeNull();
    expect(worker.calls).toHaveLength(0);
  });

  it("maker-unwind is Blood primary with the worker flag off and ignores shadow mode", async () => {
    resetBloodKernelShadowStats();
    const worker = new ReplyWorker(() =>
      Promise.resolve(
        JSON.stringify([
          {
            family: "verdict",
            name: "exit-maker-unwind",
            action: 1,
            reason: 0,
            lowerBinId: 101,
            upperBinId: 106,
            edgeBps: 91,
            timeoutAtMs: 2_800_000,
            remainingMs: 0,
          },
        ]),
      ),
    );
    const fixture = MAKER_FIXTURES.find((item) => item.name === "place-below")!;
    const result = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
      worker,
      env: { PRISM_BLOOD_KERNEL_WORKER: "0", [BLOOD_KERNEL_SHADOW_FLAG]: "1" },
    });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.family).toBe("maker-unwind");
    expect(result).toEqual(fixture.expected);
    expect(bloodKernelShadowStats({})).toMatchObject({ calls: 1, mismatches: 0, fallbacks: 0 });
  });

  it("maker-unwind fails safe (force taker exit) when Blood is unavailable or malformed", async () => {
    const fixture = MAKER_FIXTURES.find((item) => item.name === "place-below")!;
    const failSafe = { action: "force-taker-exit", reason: "invalid-input" };
    const missing = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
      env: { PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-maker-unwind-bin") },
    });
    expect(missing).toEqual(failSafe);
    const failing = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
      worker: new FailingWorker({ binary: null }),
      env: {},
    });
    expect(failing).toEqual(failSafe);
    const malformed = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
      worker: new ReplyWorker(() => Promise.resolve("not-json")),
      env: {},
    });
    expect(malformed).toEqual(failSafe);
    const outOfRange = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
      worker: new ReplyWorker(() =>
        Promise.resolve(
          JSON.stringify([
            {
              family: "verdict",
              name: "exit-maker-unwind",
              action: 9,
              reason: 0,
              lowerBinId: 0,
              upperBinId: 0,
              edgeBps: 0,
              timeoutAtMs: 0,
              remainingMs: 0,
            },
          ]),
        ),
      ),
      env: {},
    });
    expect(outOfRange).toEqual(failSafe);
  });

  it("maker-unwind fails safe without dispatching on non-integer inputs", async () => {
    const worker = new ReplyWorker(() => Promise.reject(new Error("must not be called")));
    const fixture = MAKER_FIXTURES.find((item) => item.name === "place-below")!;
    const result = await evaluateMakerUnwindKernel(
      { ...fixture.input, activeBinId: Number.NaN },
      fixture.config,
      { worker, env: {} },
    );
    expect(result).toEqual({ action: "force-taker-exit", reason: "invalid-input" });
    expect(worker.calls).toHaveLength(0);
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
        expect(result.valid, fixture.name).toBe(true);
        expectTremorVerdict(result, fixture.expected, fixture.name);
      }
      for (const fixture of MAKER_FIXTURES) {
        const result = await evaluateMakerUnwindKernel(fixture.input, fixture.config, {
          worker,
          env,
        });
        expect(result, fixture.name).toEqual(fixture.expected);
      }
      const stats = bloodKernelShadowStats(env);
      // 8 cooldown-arm kernels + 4 tremor + 3 maker-unwind = 15.
      expect(stats).toMatchObject({
        calls: 15,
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
