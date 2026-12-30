/**
 * Normal-lane fast 1h-fee decay EXIT (#575): pure predicate, cooldown
 * classification, replay kernel + driver parity, and live paper wiring.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import {
  describeFeeDecayExit,
  isFeeDecayNormalLane,
  measureFeeDecayFees1h,
} from "../engine/fee-decay-exit.js";
import {
  replayFeeDecayFires as feeDecayExitFires,
  replayUpdateFeeDecayPeak as updateFeeDecayPeak,
} from "../scripts/blood/oracle-replay-fee-decay.js";
import { classifyExitCooldownTrigger } from "../engine/cycle/program-policy.js";
import { evaluateReplayPool, type ReplayPosition } from "../ops/backtest/replay/evaluate-pool.js";
import { runBacktestFromTicks, snapshotsToTicks, type BacktestConfig } from "../ops/backtest.js";
import type { PoolMetrics, PoolSnapshot } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "FeeDecayPool11111111111111111111111111111111";

type DecisionWithConfidence = DecisionRow & { readonly confidence?: number };

const baseFeeDecayInput = {
  enabled: true,
  normalLane: true,
  ageMs: 900_000,
  minAgeMs: 900_000,
  decayPct: 0.25,
  currentFees1hUsd: 24.99,
  peakFees1hUsd: 100,
  holdBiasEnabled: false,
  inRange: true,
  nonUnderwater: true,
} as const;

describe("fee-decay pure kernel (#575)", () => {
  it("measures only datapi 1h fees (fee/TVL ratio percent -> USD) and fails closed", async () => {
    expect(measureFeeDecayFees1h("datapi", 3.47, 53_000)).toBeCloseTo(1_839.1, 9);
    expect(measureFeeDecayFees1h("datapi", 0, 53_000)).toBe(0);
    expect(measureFeeDecayFees1h("geckoterminal", 3.47, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h("heuristic", 3.47, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h(undefined, 3.47, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h("datapi", null, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h("datapi", -1, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h("datapi", Number.NaN, 53_000)).toBeNull();
    expect(measureFeeDecayFees1h("datapi", 3.47, 0)).toBeNull();
    expect(measureFeeDecayFees1h("datapi", 3.47, Number.NaN)).toBeNull();
  });

  it("tracks a monotone per-position peak and preserves it on unmeasured readings", async () => {
    expect(updateFeeDecayPeak(null, 12)).toBe(12);
    expect(updateFeeDecayPeak(12, 13)).toBe(13);
    expect(updateFeeDecayPeak(13, 5)).toBe(13);
    expect(updateFeeDecayPeak(13, null)).toBe(13);
    expect(updateFeeDecayPeak(13, Number.NaN)).toBe(13);
    expect(updateFeeDecayPeak(13, -1)).toBe(13);
    expect(updateFeeDecayPeak(undefined, 4)).toBe(4);
    expect(updateFeeDecayPeak(Number.NaN, 4)).toBe(4);
    expect(updateFeeDecayPeak(null, null)).toBeNull();

    expect(updateFeeDecayPeak(null, 10)).toBe(10);
    expect(updateFeeDecayPeak(10, 5)).toBe(10);
    expect(updateFeeDecayPeak(10, null)).toBe(10);
    expect(updateFeeDecayPeak(10, 12)).toBe(12);
    expect(updateFeeDecayPeak(null, null)).toBeNull();
  });

  it("classifies launch/hot-window lanes out and normal (incl. fallen-angel) in", async () => {
    expect(isFeeDecayNormalLane("launch")).toBe(false);
    expect(isFeeDecayNormalLane("hot-window")).toBe(false);
    expect(isFeeDecayNormalLane("normal")).toBe(true);
    expect(isFeeDecayNormalLane(null)).toBe(true);
    expect(isFeeDecayNormalLane(undefined)).toBe(true);
    expect(isFeeDecayNormalLane("fallen-angel")).toBe(true);
  });

  it("fires strictly below decayPct of the peak after min age, with a positive-cent peak", async () => {
    expect(feeDecayExitFires(baseFeeDecayInput)).toBe(true);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, currentFees1hUsd: 25 })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, currentFees1hUsd: 0 })).toBe(true);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, enabled: false })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, normalLane: false })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, ageMs: 899_999 })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, ageMs: 0, minAgeMs: 0 })).toBe(true);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, ageMs: Number.NaN })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, minAgeMs: -1 })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, currentFees1hUsd: null })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, peakFees1hUsd: null })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, currentFees1hUsd: Number.NaN })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, peakFees1hUsd: -1 })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, decayPct: 0 })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, decayPct: Number.NaN })).toBe(false);
    // Sub-cent peak is the dust cliff guard: no measurable fee flow to decay.
    expect(
      feeDecayExitFires({
        ...baseFeeDecayInput,
        peakFees1hUsd: 0.004,
        currentFees1hUsd: 0,
      }),
    ).toBe(false);
    expect(
      feeDecayExitFires({
        ...baseFeeDecayInput,
        peakFees1hUsd: 0.01,
        currentFees1hUsd: 0,
      }),
    ).toBe(true);
  });

  it("respects hold bias only for in-range non-underwater positions", async () => {
    expect(feeDecayExitFires({ ...baseFeeDecayInput, holdBiasEnabled: true })).toBe(false);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, holdBiasEnabled: true, inRange: false })).toBe(
      true,
    );
    expect(
      feeDecayExitFires({ ...baseFeeDecayInput, holdBiasEnabled: true, nonUnderwater: false }),
    ).toBe(true);
    expect(feeDecayExitFires({ ...baseFeeDecayInput, holdBiasEnabled: false })).toBe(true);
  });

  it("formats the reasoning detail and classifies the exit as a low-yield cooldown", async () => {
    const detail = describeFeeDecayExit({
      currentFees1hUsd: 25,
      peakFees1hUsd: 100,
      decayPct: 0.25,
      ageMs: 1_800_000,
    });
    expect(detail).toContain("1h fees $25.00 < 25% of peak $100.00");
    expect(detail).toContain("age 30m");
    expect(classifyExitCooldownTrigger("[fee-decay] 1h fees below peak", undefined, 3)).toBe(
      "low-yield",
    );
  });

  it("classifies a position loss-cap exit as its own long cooldown", async () => {
    expect(
      classifyExitCooldownTrigger(
        "[position-loss-cap] mark PnL $-5.12 (-10.2% of deposit) ≤ -10% floor",
        undefined,
        3,
      ),
    ).toBe("loss-cap");
  });

  it("classifies an IL-dominance exit as an escalating OOR cooldown", async () => {
    expect(
      classifyExitCooldownTrigger(
        "[il-dominance] $6.05 IL exceeds 2× cumulative fees ($3.02) while out of range",
        undefined,
        3,
      ),
    ).toBe("oor");
  });
});

const replayMetrics: PoolMetrics = {
  // SAFETY: fixture carries the fields the replay kernel reads.
  pool: { tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
  // SAFETY: fixture carries the fields the replay kernel reads.
  binArray: {} as PoolMetrics["binArray"],
  tvlVelocity: 0,
  feeIlRatio: 3,
  volumeAuthenticity: 0.9,
  binUtilization: 0.8,
  provenance: "datapi",
  binUtilizationKnown: true,
  farmAprPct: null,
};

const replayPosition: ReplayPosition = {
  poolAddress: "pool-a",
  positionPubKey: "position-1",
  lowerBinId: 90,
  upperBinId: 110,
  depositedUsd: 1_000,
  currentValueUsd: 1_050,
  highestValueUsd: 1_050,
  outOfRange: false,
};

const replayBase = {
  poolAddress: "pool-a",
  activeBinId: 100,
  metrics: replayMetrics,
  openPositions: [],
  portfolioValueUsd: 10_000,
  recentPnlUsd: 0,
  trailingStopPct: 0.1,
  risk: {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  },
  proposedSizeUsd: 1_000,
  ilProtectionEnabled: true,
  feeDecayExitEnabled: true,
  feeDecayExitPct: 0.25,
  feeDecayExitMinAgeMs: 900_000,
  positionAgeMs: 900_000,
  feeDecayCurrentFees1hUsd: 20,
  feeDecayPeakFees1hUsd: 100,
} as const;

describe("fee-decay replay kernel parity (#575)", () => {
  it("fires [fee-decay] at confidence 0.8 and fails closed on missing/unknown inputs", async () => {
    const fired = await evaluateReplayPool({ ...replayBase, position: replayPosition });
    expect(fired.decision.action).toBe("EXIT");
    expect(fired.decision.confidence).toBe(0.8);
    expect(fired.decision.reasoning).toContain("[fee-decay]");

    const disabled = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      feeDecayExitEnabled: false,
    });
    expect(disabled.decision.action).toBe("HOLD");
    const noCurrent = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      feeDecayCurrentFees1hUsd: null,
    });
    expect(noCurrent.decision.action).toBe("HOLD");
    const noPeak = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      feeDecayPeakFees1hUsd: null,
    });
    expect(noPeak.decision.action).toBe("HOLD");
    const immature = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      positionAgeMs: 899_999,
    });
    expect(immature.decision.action).toBe("HOLD");
    const missingAge = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      positionAgeMs: undefined,
    });
    expect(missingAge.decision.action).toBe("HOLD");
    expect(
      (
        await evaluateReplayPool({
          ...replayBase,
          position: replayPosition,
          feeDecayCurrentFees1hUsd: 25,
        })
      ).decision.action,
    ).toBe("HOLD");
  });

  it("excludes launch and hot-window lanes; respects hold bias", async () => {
    const launch = await evaluateReplayPool({
      ...replayBase,
      position: { ...replayPosition, positionMode: "launch" as const },
    });
    expect(launch.decision.action).toBe("HOLD");
    const hot = await evaluateReplayPool({
      ...replayBase,
      position: { ...replayPosition, positionMode: "hot-window" as const },
    });
    expect(hot.decision.action).toBe("HOLD");

    const suppressed = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      holdBiasEnabled: true,
    });
    expect(suppressed.decision.action).toBe("HOLD");
    const oor = await evaluateReplayPool({
      ...replayBase,
      position: { ...replayPosition, outOfRange: true },
      holdBiasEnabled: true,
    });
    expect(oor.decision.action).toBe("EXIT");
    expect(oor.decision.reasoning).toContain("[fee-decay]");
    const underwater = await evaluateReplayPool({
      ...replayBase,
      position: { ...replayPosition, currentValueUsd: 800, highestValueUsd: 1_000 },
      trailingStopPct: 0.9,
      holdBiasEnabled: true,
    });
    expect(underwater.decision.action).toBe("EXIT");
    expect(underwater.decision.reasoning).toContain("[fee-decay]");
  });

  it("respects exit precedence and leaves the trailing breach counter untouched", async () => {
    // Higher-precedence TA/IL/volume-auth exits still win over fee-decay.
    const volumeAuth = await evaluateReplayPool({
      ...replayBase,
      position: replayPosition,
      metrics: { ...replayMetrics, volumeAuthenticity: 0.5 },
    });
    expect(volumeAuth.decision.reasoning).toContain("[volume-authenticity]");

    const il = await evaluateReplayPool({
      ...replayBase,
      position: {
        ...replayPosition,
        outOfRange: true,
        hodlValueUsd: 1_500,
        cumulativeFeesClaimedUsd: 0,
      },
    });
    expect(il.decision.reasoning).toContain("IL dominance:");

    // Fee-decay (0.8) preempts slower fee/IL (0.75), yield-regression (1),
    // and the trailing stop; the trailing breach counter passes through.
    const feeDecayFirst = await evaluateReplayPool({
      ...replayBase,
      trailingStopPct: 0.1,
      trailingBreachCount: 1,
      position: {
        ...replayPosition,
        // Decayed fee signal must win over the trailing drawdown too.
        currentValueUsd: 800,
        highestValueUsd: 1_000,
      },
      metrics: { ...replayMetrics, feeIlRatio: 0.4, volumeAuthenticity: 0.95 },
      yieldMature: true,
      yieldEntryAprPct: 500,
    });
    expect(feeDecayFirst.decision.action).toBe("EXIT");
    expect(feeDecayFirst.decision.reasoning).toContain("[fee-decay]");
    expect(feeDecayFirst.decision.confidence).toBe(0.8);
    expect(feeDecayFirst.trailingBreachCount).toBe(1);
  });
});

describe("fee-decay replay driver wiring (#575)", () => {
  const snapshot = (overrides: Partial<PoolSnapshot> = {}): PoolSnapshot => ({
    poolAddress: POOL,
    timestamp: 1_800_000_000_000,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 720_000,
    fees24hUsd: 7_200,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(5000),
    statsSource: "datapi",
    ...overrides,
  });
  const ticks = (
    ratios: ReadonlyArray<{ ratio1h: number; statsSource?: "datapi" | "geckoterminal" }>,
  ) =>
    snapshotsToTicks(
      ratios.map((r, k) =>
        snapshot({
          timestamp: 1_800_000_000_000 + k * 600_000,
          feeTvlRatio1h: r.ratio1h,
          statsSource: r.statsSource ?? "datapi",
        }),
      ),
    );
  const config = (enabled: boolean): BacktestConfig => ({
    halfWidth: 10,
    driftThreshold: 10,
    minHoldTicks: 1,
    minNetBenefitUsd: 0,
    maxRebalances: 5,
    maxPositionsPerPool: 2,
    minPoolTvlUsd: 25_000,
    ilProtectionEnabled: false,
    taExhaustionEnabled: false,
    minYieldExitAgeMs: 86_400_000,
    feeDecayExitEnabled: enabled,
    feeDecayExitPct: 0.25,
    feeDecayExitMinAgeMs: 0,
  });

  it("fires only after a post-entry high-to-low measured datapi 1h fee decay", async () => {
    const series = [
      { ratio1h: 7.2 },
      { ratio1h: 7.2 },
      { ratio1h: 7.2 },
      { ratio1h: 0.72 },
      { ratio1h: 0.72 },
      { ratio1h: 0.72 },
    ];
    const on = await runBacktestFromTicks(ticks(series), config(true));
    expect(on.exitsByReason?.["fee-decay"] ?? 0).toBeGreaterThan(0);
    const off = await runBacktestFromTicks(ticks(series), config(false));
    expect(off.exitsByReason?.["fee-decay"] ?? 0).toBe(0);
  });

  it("never seeds the peak from pre-entry fees and never fires on unmeasured sources", async () => {
    const lowOnly = ticks(Array.from({ length: 6 }, () => ({ ratio1h: 0.72 })));
    const seededLow = await runBacktestFromTicks(lowOnly, config(true));
    expect(seededLow.exitsByReason?.["fee-decay"] ?? 0).toBe(0);

    const gecko = await runBacktestFromTicks(
      ticks([
        { ratio1h: 7.2, statsSource: "geckoterminal" },
        { ratio1h: 7.2, statsSource: "geckoterminal" },
        { ratio1h: 0.72, statsSource: "geckoterminal" },
        { ratio1h: 0.72, statsSource: "geckoterminal" },
        { ratio1h: 0.72, statsSource: "geckoterminal" },
      ]),
      config(true),
    );
    expect(gecko.exitsByReason?.["fee-decay"] ?? 0).toBe(0);
  });
});

function runPaperCycles(opts: {
  readonly ratios: ReadonlyArray<number | null>;
  readonly positionAgeMs?: number;
  readonly feeDecayExitMinAgeMs?: number;
  readonly holdBiasEnabled?: boolean;
  readonly position?: Partial<Parameters<typeof makePosition>[0]>;
  readonly config?: Partial<AppConfig>;
}) {
  const calls: Array<number | null> = [];
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 300 }),
    }),
    datapi: {
      getPoolData: () => {
        const ratio = opts.ratios[Math.min(calls.length, opts.ratios.length - 1)] ?? null;
        calls.push(ratio);
        return Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            feeTvlRatio1h: ratio,
          }),
        );
      },
    },
    configOverrides: {
      paperTrading: true,
      scanIntervalMs: 300,
      watchlistPools: [POOL],
      feeDecayExitEnabled: true,
      feeDecayExitPct: 0.25,
      feeDecayExitMinAgeMs: opts.feeDecayExitMinAgeMs ?? 0,
      holdBiasEnabled: opts.holdBiasEnabled ?? false,
      ...opts.config,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const basePosition = makePosition({
      poolAddress: POOL,
      timestamp: Date.now() - (opts.positionAgeMs ?? 3_600_000),
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
    });
    // Spread test overrides last: makePosition's later defaults would
    // otherwise overwrite range/OOR fields (e.g. lowerBinId/upperBinId).
    yield* db.savePosition({ ...basePosition, ...opts.position });
    yield* runProgramCycle(program, { cycles: opts.ratios.length, fallbackMs: 4_000 });
    const audit = yield* AuditService;
    return asOwner<ReadonlyArray<DecisionWithConfidence>>(yield* audit.getRecentDecisions(200));
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionWithConfidence>, Error, never>>(
      Effect.provide(test, layer),
    ),
  ).then((decisions) => ({ decisions, calls }));
}

describe("fee-decay live/paper wiring (#575)", () => {
  it("seeds the peak on the first post-entry observation, then exits on decay", async () => {
    // Cycle 1 (ratio 5 -> $5,000 1h fees) seeds peak; cycle 2 (0.5 -> $500)
    // is below 25% of peak, so [fee-decay] fires at confidence 0.8.
    const { decisions, calls } = await runPaperCycles({ ratios: [5, 0.5] });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const exit = decisions.find((d) => d.reasoning.includes("[fee-decay]"));
    expect(exit).toBeDefined();
    expect(exit?.action).toBe("EXIT");
    expect(exit?.confidence).toBe(0.8);
    expect(exit?.reasoning).toContain("1h fees $500.00 < 25% of peak $5000.00");
  }, 15_000);

  it("does not look ahead to historical pool fees: a low first observation seeds a low peak", async () => {
    const { decisions } = await runPaperCycles({
      ratios: [0.5, 0.5],
    });
    expect(decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);
  }, 15_000);

  it("holds before the minimum age and when datapi 1h fees are unmeasured", async () => {
    const immature = await runPaperCycles({
      ratios: [5, 0.5],
      positionAgeMs: 60_000,
      feeDecayExitMinAgeMs: 900_000,
    });
    expect(immature.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);

    const unmeasured = await runPaperCycles({
      ratios: [5, null],
      positionAgeMs: 3_600_000,
    });
    expect(unmeasured.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);
  }, 25_000);

  it("suppresses in-range non-underwater positions under hold bias, but not OOR positions", async () => {
    const suppressed = await runPaperCycles({
      ratios: [5, 0.5],
      holdBiasEnabled: true,
    });
    expect(suppressed.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);

    const oor = await runPaperCycles({
      ratios: [5, 0.5],
      holdBiasEnabled: true,
      position: {
        outOfRangeSince: Date.now() - 60_000,
        lowerBinId: 4900,
        upperBinId: 4950,
      },
    });
    expect(oor.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(true);
  }, 25_000);

  it("excludes launch and hot-window positions from the normal-lane gate", async () => {
    const launch = await runPaperCycles({
      ratios: [5, 0.5],
      position: { positionMode: "launch" },
      config: {
        launchVolumeDecayExitPct: 0,
        launchTimeboxHours: 1000,
        launchExitDrawdownPct: 0.99,
        launchTakeProfitPct: 0,
      },
    });
    expect(launch.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);

    const hot = await runPaperCycles({
      ratios: [5, 0.5],
      position: { positionMode: "hot-window" },
      config: { hotWindowEnabled: false },
    });
    expect(hot.decisions.some((d) => d.reasoning.includes("[fee-decay]"))).toBe(false);
  }, 25_000);
});
