/**
 * Normal-lane maker-unwind policy (`engine/maker-unwind.ts` + Blood kernel).
 *
 * The Blood `maker-unwind` kernel is the primary and only policy computation
 * since Phase 4 batch 8; the TypeScript module keeps the config/types and the
 * committed fixture is the frozen oracle. These tests cover the safety
 * invariants through the real kernel worker and the deterministic A/B
 * benchmark (which dispatches every step through the same kernel).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { evaluateMakerUnwindKernel } from "../engine/cycle/blood-exit-pipeline.js";
import {
  DEFAULT_MAKER_UNWIND_CONFIG,
  resolveMakerUnwindConfig,
  type MakerUnwindConfig,
  type MakerUnwindForceExitReason,
  type MakerUnwindInput,
  type MakerUnwindOorSide,
} from "../engine/maker-unwind.js";
import {
  makerUnwindAskBinThresholdsBps,
  makerUnwindAskBinWeightsBps,
  runMakerUnwindAbBenchmark,
  type MakerUnwindAbOptions,
  type MakerUnwindAbRegimeResult,
  type MakerUnwindAbResult,
} from "../ops/maker-unwind-ab.js";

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

const HAS_BLOOD_TOOLCHAIN = hasBloodToolchain();
let binaryDir = "";
let worker: ReturnType<typeof createBloodKernelWorker>;

beforeAll(() => {
  if (!HAS_BLOOD_TOOLCHAIN) return;
  binaryDir = mkdtempSync(join(tmpdir(), "blood-maker-unwind-kernel-"));
  const binary = join(binaryDir, "prism-blood-kernels");
  execFileSync("blood", ["build", "-o", binary], {
    cwd: PACKAGE_DIR,
    stdio: "pipe",
    timeout: 180_000,
  });
  worker = createBloodKernelWorker({ binary });
}, 240_000);

afterAll(() => {
  worker?.close();
  if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
});

function kernelDeps() {
  return { worker, env: {} };
}

const ENABLED: Partial<MakerUnwindConfig> = { enabled: true };
const NUM_RUNS = 50;

const BASE_INPUT: MakerUnwindInput = {
  oorSide: "below",
  activeBinId: 5_000,
  binStep: 20,
  hasTokenX: true,
  isQuoteStableOrSolX: false,
  positionSizeUsd: 100,
  unrealizedPnlBps: 0,
  recentDriftBps: 0,
  estimatedTakerImpactBps: 150,
  baseFeeRateBps: 25,
  relistGasCostUsd: 0.02,
  unwindStartedAtMs: null,
  nowMs: 1_000_000,
  lossCapBreached: false,
};

function input(overrides: Partial<MakerUnwindInput> = {}): MakerUnwindInput {
  return { ...BASE_INPUT, ...overrides };
}

function evalMaker(policyInput: MakerUnwindInput, config?: Partial<MakerUnwindConfig>) {
  return evaluateMakerUnwindKernel(policyInput, config, kernelDeps());
}

function regimeResult(
  result: MakerUnwindAbResult,
  regime: MakerUnwindAbRegimeResult["regime"],
): MakerUnwindAbRegimeResult {
  const found = result.regimes.find((entry) => entry.regime === regime);
  if (found === undefined) throw new Error(`missing regime ${regime}`);
  return found;
}

describe("maker-unwind config", () => {
  it("defaults to disabled so live wiring must opt in", () => {
    expect(DEFAULT_MAKER_UNWIND_CONFIG).toEqual({
      enabled: false,
      widthBins: 6,
      minOffsetBins: 1,
      maxTimeoutMs: 30 * 60_000,
      maxLossBps: -500,
      minExpectedSaveBps: 30,
      maxDowntrendBps: -300,
    });
  });

  it("resolves partial overrides over defaults without mutating defaults", () => {
    const resolved = resolveMakerUnwindConfig({ enabled: true, widthBins: 3 });
    expect(resolved).toEqual({ ...DEFAULT_MAKER_UNWIND_CONFIG, enabled: true, widthBins: 3 });
    expect(DEFAULT_MAKER_UNWIND_CONFIG.enabled).toBe(false);
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("maker-unwind — Blood primary kernel", () => {
  it("defaults to disabled so live wiring must opt in", async () => {
    expect(await evalMaker(input())).toEqual({
      action: "force-taker-exit",
      reason: "disabled",
    });
  });

  it("places a single-sided Ask BidAsk range strictly above the active bin", async () => {
    const verdict = await evalMaker(input(), ENABLED);
    expect(verdict).toEqual({
      action: "place-maker-unwind",
      lowerBinId: 5_001,
      upperBinId: 5_006,
      strategy: "bidask",
      expectedEdgeBps: 173,
      timeoutAtMs: 1_000_000 + 30 * 60_000,
    });
  });

  it("honors custom widthBins and minOffsetBins while staying above active", async () => {
    const verdict = await evalMaker(input({ activeBinId: 42 }), {
      enabled: true,
      widthBins: 4,
      minOffsetBins: 3,
    });
    expect(verdict).toEqual({
      action: "place-maker-unwind",
      lowerBinId: 45,
      upperBinId: 48,
      strategy: "bidask",
      expectedEdgeBps: 173,
      timeoutAtMs: 1_000_000 + 30 * 60_000,
    });
  });

  it("lossCapBreached always forces a taker exit even when everything else is hostile", async () => {
    const hostile = input({
      lossCapBreached: true,
      isQuoteStableOrSolX: true,
      hasTokenX: false,
      activeBinId: Number.NaN,
      nowMs: Number.NaN,
      unrealizedPnlBps: Number.NaN,
    });
    // Malformed (non-integer) inputs fail safe to force-taker-exit
    // invalid-input: the exit still fires, but an integer-only kernel cannot
    // claim a loss-cap verdict from a NaN.
    expect(await evalMaker(hostile, ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "invalid-input",
    });
    expect(await evalMaker(hostile)).toEqual({
      action: "force-taker-exit",
      reason: "invalid-input",
    });
  });

  it("unrealizedPnlBps at or below maxLossBps forces a taker exit", async () => {
    expect(await evalMaker(input({ unrealizedPnlBps: -500 }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "loss-cap",
    });
    expect(await evalMaker(input({ unrealizedPnlBps: -501 }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "loss-cap",
    });
    expect((await evalMaker(input({ unrealizedPnlBps: -499 }), ENABLED)).action).toBe(
      "place-maker-unwind",
    );
  });

  it("overrides an already-active maker-unwind window", async () => {
    const active = input({
      unwindStartedAtMs: 1_000_000,
      nowMs: 1_060_000,
      lossCapBreached: true,
    });
    expect(await evalMaker(active, ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "loss-cap",
    });
    const pnlBreach = input({
      unwindStartedAtMs: 1_000_000,
      nowMs: 1_060_000,
      unrealizedPnlBps: -650,
    });
    expect(await evalMaker(pnlBreach, ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "loss-cap",
    });
  });

  it("respects a custom maxLossBps boundary", async () => {
    expect(
      await evalMaker(input({ unrealizedPnlBps: -200 }), {
        enabled: true,
        maxLossBps: -200,
      }),
    ).toEqual({ action: "force-taker-exit", reason: "loss-cap" });
    expect(
      (
        await evalMaker(input({ unrealizedPnlBps: -199 }), {
          enabled: true,
          maxLossBps: -200,
        })
      ).action,
    ).toBe("place-maker-unwind");
  });

  it("forces a taker exit at and past maxTimeoutMs", async () => {
    const maxTimeoutMs = DEFAULT_MAKER_UNWIND_CONFIG.maxTimeoutMs;
    expect(
      await evalMaker(
        input({ unwindStartedAtMs: 1_000_000, nowMs: 1_000_000 + maxTimeoutMs }),
        ENABLED,
      ),
    ).toEqual({ action: "force-taker-exit", reason: "timeout" });
    expect(
      await evalMaker(
        input({ unwindStartedAtMs: 1_000_000, nowMs: 1_000_000 + maxTimeoutMs + 1 }),
        ENABLED,
      ),
    ).toEqual({ action: "force-taker-exit", reason: "timeout" });
  });

  it("holds with exact remainingMs inside the window", async () => {
    expect(
      await evalMaker(input({ unwindStartedAtMs: 1_000_000, nowMs: 1_060_000 }), ENABLED),
    ).toEqual({
      action: "hold-maker-unwind",
      remainingMs: DEFAULT_MAKER_UNWIND_CONFIG.maxTimeoutMs - 60_000,
    });
    expect(
      await evalMaker(
        input({
          unwindStartedAtMs: 1_000_000,
          nowMs: 1_000_000 + DEFAULT_MAKER_UNWIND_CONFIG.maxTimeoutMs - 1,
        }),
        ENABLED,
      ),
    ).toEqual({ action: "hold-maker-unwind", remainingMs: 1 });
  });

  it("timeout still wins inside an active window when placement-only gates would fail", async () => {
    const expired = input({
      unwindStartedAtMs: 1_000_000,
      nowMs: 1_000_000 + DEFAULT_MAKER_UNWIND_CONFIG.maxTimeoutMs,
      oorSide: "in",
      recentDriftBps: 0,
      estimatedTakerImpactBps: 0,
      baseFeeRateBps: 0,
    });
    expect(await evalMaker(expired, ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "timeout",
    });
  });

  it("fails closed on inverted timestamps", async () => {
    expect(
      await evalMaker(input({ unwindStartedAtMs: 1_000_001, nowMs: 1_000_000 }), ENABLED),
    ).toEqual({ action: "force-taker-exit", reason: "invalid-input" });
  });

  it("never unwinds a quote/stable X leg or an empty X leg", async () => {
    expect(await evalMaker(input({ isQuoteStableOrSolX: true }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "quote-leg-x",
    });
    expect(await evalMaker(input({ hasTokenX: false }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "no-token-x",
    });
  });

  it("rejects quote/empty X legs even inside an active window", async () => {
    expect(
      await evalMaker(
        input({
          unwindStartedAtMs: 1_000_000,
          nowMs: 1_030_000,
          isQuoteStableOrSolX: true,
        }),
        ENABLED,
      ),
    ).toEqual({ action: "force-taker-exit", reason: "quote-leg-x" });
    expect(
      await evalMaker(
        input({ unwindStartedAtMs: 1_000_000, nowMs: 1_030_000, hasTokenX: false }),
        ENABLED,
      ),
    ).toEqual({ action: "force-taker-exit", reason: "no-token-x" });
  });

  it("rejects non-below OOR sides for placement", async () => {
    const nonBelow: readonly MakerUnwindOorSide[] = ["above", "in", "unknown"];
    for (const oorSide of nonBelow) {
      expect(await evalMaker(input({ oorSide }), ENABLED)).toEqual({
        action: "force-taker-exit",
        reason: "not-oor-below",
      });
    }
  });

  it("rejects a downtrend break at and below maxDowntrendBps, including active windows", async () => {
    expect(await evalMaker(input({ recentDriftBps: -300 }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "downtrend-break",
    });
    expect(await evalMaker(input({ recentDriftBps: -301 }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "downtrend-break",
    });
    expect((await evalMaker(input({ recentDriftBps: -299 }), ENABLED)).action).toBe(
      "place-maker-unwind",
    );
    expect(
      await evalMaker(
        input({
          unwindStartedAtMs: 1_000_000,
          nowMs: 1_030_000,
          recentDriftBps: -350,
        }),
        ENABLED,
      ),
    ).toEqual({ action: "force-taker-exit", reason: "downtrend-break" });
  });

  it("requires expectedEdgeBps = takerImpact + baseFee - gasCostBps >= minExpectedSaveBps", async () => {
    expect((await evalMaker(input(), { enabled: true, minExpectedSaveBps: 173 })).action).toBe(
      "place-maker-unwind",
    );
    expect(await evalMaker(input(), { enabled: true, minExpectedSaveBps: 174 })).toEqual({
      action: "force-taker-exit",
      reason: "unprofitable-vs-gas",
    });
  });

  it("never places with a negative expectedEdgeBps even when minExpectedSaveBps is 0", async () => {
    const negativeEdge = input({ estimatedTakerImpactBps: -10, baseFeeRateBps: 0 });
    expect(await evalMaker(negativeEdge, { enabled: true, minExpectedSaveBps: 0 })).toEqual({
      action: "force-taker-exit",
      reason: "unprofitable-vs-gas",
    });
  });

  it("fails closed on small tickets where relist gas exceeds the edge", async () => {
    expect(await evalMaker(input({ positionSizeUsd: 1 }), ENABLED)).toEqual({
      action: "force-taker-exit",
      reason: "unprofitable-vs-gas",
    });
    expect(
      await evalMaker(input({ positionSizeUsd: 1_000, relistGasCostUsd: 0.01 }), ENABLED),
    ).toMatchObject({ action: "place-maker-unwind", expectedEdgeBps: 174 });
  });

  it("never emits place-maker-unwind with lowerBinId <= activeBinId", async () => {
    for (const activeBinId of [-100, 0, 5_000, 900_000]) {
      for (const widthBins of [1, 2, 6, 20]) {
        for (const minOffsetBins of [1, 2, 10]) {
          const verdict = await evalMaker(input({ activeBinId }), {
            enabled: true,
            widthBins,
            minOffsetBins,
          });
          expect(verdict.action).toBe("place-maker-unwind");
          if (verdict.action !== "place-maker-unwind") continue;
          expect(verdict.lowerBinId).toBe(activeBinId + minOffsetBins);
          expect(verdict.lowerBinId).toBeGreaterThan(activeBinId);
          expect(verdict.upperBinId).toBe(verdict.lowerBinId + widthBins - 1);
          expect(verdict.upperBinId).toBeGreaterThanOrEqual(verdict.lowerBinId);
          expect(verdict.strategy).toBe("bidask");
          expect(verdict.expectedEdgeBps).toBe(173);
        }
      }
    }
  });

  it("fails closed on NaN/Infinity/non-integer inputs", async () => {
    const malformed: Array<Partial<MakerUnwindInput>> = [
      { activeBinId: Number.NaN },
      { activeBinId: 5_000.5 },
      { binStep: Number.POSITIVE_INFINITY },
      { binStep: 0 },
      { positionSizeUsd: Number.NaN },
      { positionSizeUsd: 0 },
      { positionSizeUsd: -10 },
      { unrealizedPnlBps: Number.NaN },
      { unrealizedPnlBps: Number.NEGATIVE_INFINITY },
      { recentDriftBps: Number.NaN },
      { estimatedTakerImpactBps: Number.POSITIVE_INFINITY },
      { baseFeeRateBps: Number.NaN },
      { relistGasCostUsd: Number.NaN },
      { relistGasCostUsd: -0.01 },
      { nowMs: Number.NaN },
      { nowMs: 1_000_000.5 },
      { unwindStartedAtMs: Number.NaN },
      { unwindStartedAtMs: 1_000_001, nowMs: 1_000_000 },
    ];
    const invalidReason: MakerUnwindForceExitReason = "invalid-input";
    for (const override of malformed) {
      expect(await evalMaker(input(override), ENABLED), JSON.stringify(override)).toEqual({
        action: "force-taker-exit",
        reason: invalidReason,
      });
    }
  });

  it("fails closed on malformed config", async () => {
    const badConfigs: Array<Partial<MakerUnwindConfig>> = [
      { enabled: true, widthBins: 0 },
      { enabled: true, widthBins: Number.NaN },
      { enabled: true, minOffsetBins: 0 },
      { enabled: true, minOffsetBins: -1 },
      { enabled: true, maxTimeoutMs: 0 },
      { enabled: true, maxLossBps: Number.NaN },
      { enabled: true, minExpectedSaveBps: -1 },
      { enabled: true, minExpectedSaveBps: Number.POSITIVE_INFINITY },
      { enabled: true, maxDowntrendBps: 0.5 },
    ];
    for (const config of badConfigs) {
      expect(await evalMaker(input(), config), JSON.stringify(config)).toEqual({
        action: "force-taker-exit",
        reason: "invalid-input",
      });
    }
  });

  const validConfigArb = fc.record({
    enabled: fc.boolean(),
    widthBins: fc.integer({ min: 1, max: 40 }),
    minOffsetBins: fc.integer({ min: 1, max: 10 }),
    maxTimeoutMs: fc.integer({ min: 1, max: 7_200_000 }),
    maxLossBps: fc.integer({ min: -5_000, max: -1 }),
    minExpectedSaveBps: fc.integer({ min: 0, max: 1_000 }),
    maxDowntrendBps: fc.integer({ min: -5_000, max: -1 }),
  });

  const rawInputArb = fc.record({
    oorSide: fc.constantFrom("below", "above", "in", "unknown"),
    activeBinId: fc.integer({ min: -10_000, max: 1_000_000 }),
    binStep: fc.integer({ min: 1, max: 200 }),
    hasTokenX: fc.boolean(),
    isQuoteStableOrSolX: fc.boolean(),
    positionSizeUsd: fc.integer({ min: 1, max: 100_000 }),
    unrealizedPnlBps: fc.integer({ min: -5_000, max: 5_000 }),
    recentDriftBps: fc.integer({ min: -2_000, max: 2_000 }),
    estimatedTakerImpactBps: fc.integer({ min: 0, max: 500 }),
    baseFeeRateBps: fc.integer({ min: 0, max: 200 }),
    gasCents: fc.integer({ min: 0, max: 100 }),
    startedOffset: fc.integer({ min: 0, max: 7_200_000 }),
    active: fc.boolean(),
    nowMs: fc.integer({ min: 0, max: 10_000_000 }),
    lossCapBreached: fc.boolean(),
  });

  function buildInput(raw: {
    readonly oorSide: MakerUnwindOorSide;
    readonly activeBinId: number;
    readonly binStep: number;
    readonly hasTokenX: boolean;
    readonly isQuoteStableOrSolX: boolean;
    readonly positionSizeUsd: number;
    readonly unrealizedPnlBps: number;
    readonly recentDriftBps: number;
    readonly estimatedTakerImpactBps: number;
    readonly baseFeeRateBps: number;
    readonly gasCents: number;
    readonly startedOffset: number;
    readonly active: boolean;
    readonly nowMs: number;
    readonly lossCapBreached: boolean;
  }): MakerUnwindInput {
    return {
      oorSide: raw.oorSide,
      activeBinId: raw.activeBinId,
      binStep: raw.binStep,
      hasTokenX: raw.hasTokenX,
      isQuoteStableOrSolX: raw.isQuoteStableOrSolX,
      positionSizeUsd: raw.positionSizeUsd,
      unrealizedPnlBps: raw.unrealizedPnlBps,
      recentDriftBps: raw.recentDriftBps,
      estimatedTakerImpactBps: raw.estimatedTakerImpactBps,
      baseFeeRateBps: raw.baseFeeRateBps,
      relistGasCostUsd: raw.gasCents / 100,
      unwindStartedAtMs: raw.active ? Math.max(0, raw.nowMs - raw.startedOffset) : null,
      nowMs: raw.nowMs,
      lossCapBreached: raw.lossCapBreached,
    };
  }

  it("loss cap always wins and place geometry is always strictly above active", async () => {
    await fc.assert(
      fc.asyncProperty(rawInputArb, validConfigArb, async (raw, config) => {
        const evalInput = buildInput(raw);
        const verdict = await evalMaker(evalInput, config);
        if (evalInput.lossCapBreached || evalInput.unrealizedPnlBps <= config.maxLossBps) {
          expect(verdict).toEqual({ action: "force-taker-exit", reason: "loss-cap" });
          return;
        }
        if (verdict.action === "place-maker-unwind") {
          expect(verdict.lowerBinId).toBe(evalInput.activeBinId + config.minOffsetBins);
          expect(verdict.lowerBinId).toBeGreaterThan(evalInput.activeBinId);
          expect(verdict.upperBinId).toBeGreaterThanOrEqual(verdict.lowerBinId);
          expect(verdict.upperBinId).toBe(verdict.lowerBinId + config.widthBins - 1);
          expect(verdict.strategy).toBe("bidask");
          expect(verdict.expectedEdgeBps).toBeGreaterThanOrEqual(config.minExpectedSaveBps);
          expect(verdict.expectedEdgeBps).toBeGreaterThanOrEqual(0);
          expect(verdict.timeoutAtMs).toBe(evalInput.nowMs + config.maxTimeoutMs);
        }
        if (verdict.action === "hold-maker-unwind") {
          expect(evalInput.unwindStartedAtMs).not.toBeNull();
          const elapsed = evalInput.nowMs - (evalInput.unwindStartedAtMs ?? 0);
          expect(verdict.remainingMs).toBeGreaterThan(0);
          expect(verdict.remainingMs).toBe(config.maxTimeoutMs - elapsed);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("timeout always forces a taker exit when an active window reaches maxTimeoutMs", async () => {
    await fc.assert(
      fc.asyncProperty(
        validConfigArb,
        fc.integer({ min: 0, max: 10 }),
        async (config, overshoot) => {
          const startedAtMs = 5_000_000;
          const evalInput: MakerUnwindInput = {
            ...BASE_INPUT,
            activeBinId: 5_000,
            binStep: 20,
            positionSizeUsd: 100,
            unrealizedPnlBps: 0,
            recentDriftBps: 0,
            estimatedTakerImpactBps: 150,
            baseFeeRateBps: 25,
            relistGasCostUsd: 0.02,
            unwindStartedAtMs: startedAtMs,
            nowMs: startedAtMs + config.maxTimeoutMs + overshoot,
            lossCapBreached: false,
          };
          const verdict = await evalMaker(evalInput, config);
          expect(verdict).toEqual({ action: "force-taker-exit", reason: "timeout" });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("NaN in any numeric field fails closed to invalid-input", async () => {
    const numericFields = [
      "activeBinId",
      "binStep",
      "positionSizeUsd",
      "unrealizedPnlBps",
      "recentDriftBps",
      "estimatedTakerImpactBps",
      "baseFeeRateBps",
      "relistGasCostUsd",
      "nowMs",
    ] as const;
    for (const field of numericFields) {
      expect(await evalMaker(input({ [field]: Number.NaN }), ENABLED), field).toEqual({
        action: "force-taker-exit",
        reason: "invalid-input",
      });
    }
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)(
  "runMakerUnwindAbBenchmark — deterministic A/B results",
  () => {
    const run = (options?: MakerUnwindAbOptions) =>
      runMakerUnwindAbBenchmark({ ...options, kernelDeps: kernelDeps() });

    it("is bit-identical across repeat runs and exposes four regimes", async () => {
      const first = await run();
      const second = await run();
      expect(first).toEqual(second);
      expect(JSON.parse(JSON.stringify(first))).toEqual(first);
      expect(first.regimes.map((entry) => entry.regime)).toEqual([
        "post-dip-bounce",
        "mean-reverting-chop",
        "slow-bleed",
        "flash-crash",
      ]);
      expect(first.config.enabled).toBe(true);
    });

    it("post-dip bounce improves net PnL and fee retention under Arm B", async () => {
      const result = await run();
      const bounce = regimeResult(result, "post-dip-bounce");
      expect(bounce.makerUnwind.exitReasons).toEqual({ filled: 1 });
      expect(bounce.makerUnwind.netPnlUsd).toBeGreaterThan(bounce.takerExit.netPnlUsd);
      expect(bounce.makerUnwind.feeRetentionPct).toBeGreaterThan(bounce.takerExit.feeRetentionPct);
      expect(bounce.makerUnwind.worstCaseLossUsd).toBe(0);
      expect(bounce.makerUnwind.averageUnwindDurationMs).toBeGreaterThan(0);
      expect(bounce.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.config.maxTimeoutMs,
      );
      expect(bounce.deltaNetPnlUsd).toBeGreaterThan(0);
      expect(bounce.deltaFeeRetentionPct).toBeGreaterThan(0);
    });

    it("mean-reverting chop improves net PnL and fee retention under Arm B", async () => {
      const result = await run();
      const chop = regimeResult(result, "mean-reverting-chop");
      expect(chop.makerUnwind.exitReasons).toEqual({ filled: 1 });
      expect(chop.makerUnwind.netPnlUsd).toBeGreaterThan(chop.takerExit.netPnlUsd);
      expect(chop.makerUnwind.feeRetentionPct).toBeGreaterThan(chop.takerExit.feeRetentionPct);
      expect(chop.makerUnwind.averageUnwindDurationMs).toBeGreaterThan(0);
      expect(chop.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.config.maxTimeoutMs,
      );
    });

    it("flash crash exits on the loss-cap mark trigger; canonical fees keep the net loss within the cap", async () => {
      const result = await run();
      const crash = regimeResult(result, "flash-crash");
      const notional = result.model.positionSizeUsd;
      const maxLossBoundUsd = (notional * Math.abs(result.config.maxLossBps)) / 10_000;
      expect(crash.makerUnwind.exitReasons).toEqual({ "loss-cap": 1 });
      expect(crash.makerUnwind.worstCaseLossUsd).toBeGreaterThan(0);
      expect(crash.makerUnwind.worstCaseLossUsd).toBeLessThanOrEqual(maxLossBoundUsd);
      expect(crash.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.model.stepIntervalMs,
      );
      const tailNetUsd =
        (notional * result.model.grossFeesBps) / 10_000 -
        (notional * 2_200) / 10_000 -
        (notional * result.model.estimatedTakerImpactBps) / 10_000;
      expect(crash.makerUnwind.worstCaseLossUsd).toBeLessThan(Math.abs(tailNetUsd) / 3);
    });

    it("slow bleed never hangs past timeout and stays loss-bounded", async () => {
      const result = await run();
      const bleed = regimeResult(result, "slow-bleed");
      const notional = result.model.positionSizeUsd;
      const maxLossBoundUsd = (notional * Math.abs(result.config.maxLossBps)) / 10_000;
      expect(bleed.makerUnwind.exitReasons).toEqual({ timeout: 1 });
      expect(bleed.makerUnwind.averageUnwindDurationMs).toBe(result.config.maxTimeoutMs);
      expect(bleed.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.config.maxTimeoutMs,
      );
      expect(bleed.makerUnwind.worstCaseLossUsd).toBeLessThanOrEqual(maxLossBoundUsd);
    });

    it("aggregate reports finite metrics and worst loss bounded by maxLossBps", async () => {
      const result = await run();
      const notional = result.model.positionSizeUsd;
      const maxLossBoundUsd = (notional * Math.abs(result.config.maxLossBps)) / 10_000;
      expect(result.aggregate.makerUnwind.worstCaseLossUsd).toBeLessThanOrEqual(maxLossBoundUsd);
      expect(result.aggregate.makerUnwind.feeRetentionPct).toBeGreaterThan(
        result.aggregate.takerExit.feeRetentionPct,
      );
      expect(result.aggregate.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.config.maxTimeoutMs,
      );
      expect(result.aggregate.takerExit.exitReasons).toEqual({ "immediate-taker-exit": 4 });
      for (const metrics of [
        result.aggregate.takerExit,
        result.aggregate.makerUnwind,
        ...result.regimes.flatMap((entry) => [entry.takerExit, entry.makerUnwind]),
      ]) {
        expect(Number.isFinite(metrics.netPnlUsd)).toBe(true);
        expect(Number.isFinite(metrics.feeRetentionPct)).toBe(true);
        expect(Number.isFinite(metrics.worstCaseLossUsd)).toBe(true);
        expect(Number.isFinite(metrics.averageUnwindDurationMs)).toBe(true);
      }
    });

    it("honors a tighter timeout override across every regime", async () => {
      const options: MakerUnwindAbOptions = { config: { maxTimeoutMs: 120_000 } };
      const result = await run(options);
      expect(result.config.maxTimeoutMs).toBe(120_000);
      for (const regime of result.regimes) {
        expect(regime.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(120_000);
      }
      expect(regimeResult(result, "post-dip-bounce").makerUnwind.exitReasons).toEqual({
        timeout: 1,
      });
      expect(regimeResult(result, "mean-reverting-chop").makerUnwind.exitReasons).toEqual({
        timeout: 1,
      });
    });

    it("honors a tighter loss-cap override and exits the bleed before timeout", async () => {
      const result = await run({ config: { maxLossBps: -100 } });
      const bleed = regimeResult(result, "slow-bleed");
      expect(bleed.makerUnwind.exitReasons).toEqual({ "loss-cap": 1 });
      expect(bleed.makerUnwind.averageUnwindDurationMs).toBeLessThan(result.config.maxTimeoutMs);
      expect(bleed.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(
        result.model.stepIntervalMs * 20,
      );
    });

    it("rejects tiny tickets up front via the gas edge gate", async () => {
      const result = await run({ positionSizeUsd: 1 });
      for (const regime of result.regimes) {
        expect(regime.makerUnwind.exitReasons).toEqual({ "unprofitable-vs-gas": 1 });
        expect(regime.makerUnwind.averageUnwindDurationMs).toBe(0);
      }
    });

    it("uses geometric compounded bin thresholds, never rounded downward", async () => {
      expect(makerUnwindAskBinThresholdsBps(65, 2, 1)).toEqual([65, 131]);
      const result = await run({ binStep: 65, config: { widthBins: 2 } });
      const chop = regimeResult(result, "mean-reverting-chop");
      expect(chop.makerUnwind.exitReasons).toEqual({ "path-exhausted": 1 });
    });

    it("processes a mid-interval timeout deadline at exact timeoutAtMs on the last-observed price", async () => {
      const result = await run({ config: { maxTimeoutMs: 90_000 } });
      const bleed = regimeResult(result, "slow-bleed");
      expect(bleed.makerUnwind.exitReasons).toEqual({ timeout: 1 });
      expect(bleed.makerUnwind.averageUnwindDurationMs).toBe(90_000);

      const bounce = regimeResult(result, "post-dip-bounce");
      expect(bounce.makerUnwind.exitReasons).toEqual({ timeout: 1 });
      expect(bounce.makerUnwind.averageUnwindDurationMs).toBe(90_000);

      const weights = makerUnwindAskBinWeightsBps(
        result.model.binStep,
        result.config.widthBins,
        result.config.minOffsetBins,
      );
      const thresholds = makerUnwindAskBinThresholdsBps(
        result.model.binStep,
        result.config.widthBins,
        result.config.minOffsetBins,
      );
      const filledWeight = weights[0] ?? 0;
      const firstThreshold = thresholds[0] ?? 0;
      const lastPriceBps = 40;
      const valueNumerator = filledWeight * firstThreshold + (10_000 - filledWeight) * lastPriceBps;
      const takerImpactNumerator = (10_000 - filledWeight) * result.model.estimatedTakerImpactBps;
      const marketPnlBps = Math.round((valueNumerator - takerImpactNumerator) / 10_000);
      const makerFeesBps = Math.round((filledWeight * result.model.baseFeeRateBps) / 10_000);
      const expectedNetPnlUsd =
        (result.model.positionSizeUsd * result.model.grossFeesBps) / 10_000 +
        (result.model.positionSizeUsd * marketPnlBps) / 10_000 +
        (result.model.positionSizeUsd * makerFeesBps) / 10_000 -
        result.model.relistGasCostUsd;
      expect(bounce.makerUnwind.netPnlUsd).toBeCloseTo(expectedNetPnlUsd, 3);

      for (const regime of result.regimes) {
        expect(regime.makerUnwind.averageUnwindDurationMs).toBeLessThanOrEqual(90_000);
      }
    });

    it("returns the policy invalid-input exit for widthBins Infinity without throwing", async () => {
      const result = await run({
        config: { widthBins: Number.POSITIVE_INFINITY },
      });
      for (const regime of result.regimes) {
        expect(regime.makerUnwind.exitReasons).toEqual({ "invalid-input": 1 });
        expect(regime.makerUnwind.averageUnwindDurationMs).toBe(0);
      }
    });

    it("respects an explicit enabled=false config override", async () => {
      const result = await run({ config: { enabled: false } });
      expect(result.config.enabled).toBe(false);
      for (const regime of result.regimes) {
        expect(regime.makerUnwind.exitReasons).toEqual({ disabled: 1 });
        expect(regime.makerUnwind.averageUnwindDurationMs).toBe(0);
      }
    });
  },
);

describe("maker-unwind ask bin allocation", () => {
  it("weights Ask BidAsk bins by SDK ascending weights over compounded prices", () => {
    const binStep = 20;
    const widthBins = 6;
    const minOffsetBins = 1;
    const weights = makerUnwindAskBinWeightsBps(binStep, widthBins, minOffsetBins);
    expect(weights).toHaveLength(widthBins);
    expect(weights.reduce((sum, weight) => sum + weight, 0)).toBe(10_000);
    for (let index = 1; index < weights.length; index += 1) {
      expect(weights[index] ?? 0).toBeGreaterThan(weights[index - 1] ?? 0);
    }
    const step = 1 + binStep / 10_000;
    const raw = Array.from(
      { length: widthBins },
      (_, index) => (index + 1) / step ** (minOffsetBins + index),
    );
    const total = raw.reduce((sum, weight) => sum + weight, 0);
    raw.forEach((weight, index) => {
      const expectedShareBps = (weight / total) * 10_000;
      expect(Math.abs((weights[index] ?? 0) - expectedShareBps)).toBeLessThanOrEqual(1);
    });
    const uniformBps = 10_000 / widthBins;
    expect(weights[0] ?? 0).toBeLessThan(uniformBps);
    expect(weights[widthBins - 1] ?? 0).toBeGreaterThan(uniformBps);
  });
});
