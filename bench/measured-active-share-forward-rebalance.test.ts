import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import {
  cappedConcentrationShare,
  expectedEnterProfitUsd,
  forwardRebalanceBenefitUsd,
  measuredActiveShare,
  rangeActiveShare,
  runnerSignedNetVelocityUsd,
} from "../engine/fee-capture.js";
import { rebalanceVerdictKernel } from "../engine/blood-rebalance-force-kernels.js";
import { AuditService, DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { BinArray } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "CrowdedActiveBinExpectedProfit1111111111111111";
const TOKEN_X = "So11111111111111111111111111111111111111112";
const TOKEN_Y = "CrowdedQuoteMint11111111111111111111111111";
const ACTIVE_BIN = 5000;
const BIN_STEP = 10;

/** Retired uncapped reference-span share (kept as the negative-control oracle). */
function uncappedReferenceShare(params: {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly rangeHalfWidthBins: number;
  readonly binStep: number;
}): number {
  const spanPct = 2 * params.rangeHalfWidthBins * params.binStep * 0.0001;
  const concentration = Math.max(2 / spanPct, 1);
  return Math.min((params.positionSizeUsd / params.poolTvlUsd) * concentration, 1);
}

const BASE_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  paperPortfolioUsd: 300,
  maxOpenPositions: 3,
  maxPositionsPerPool: 1,
  maxPerPoolAllocationPct: 0.4,
  maxEntrySizeUsd: 100,
  maxEntrySizePct: 0.4,
  entrySizeFloorUsd: 10,
  minEntrySizeUsd: 10,
  maxRebalanceRangeBins: 200,
  volatilityAdaptiveRanges: false,
  entryRangeHalfWidthBins: 0,
  taGateEnabled: true,
  ilProtectionEnabled: false,
  jupiterTokenRiskEnabled: false,
  exitImpactEnabled: false,
  entrySizeActiveBinDepthFraction: 0,
};

function crowdedPool() {
  return makePool({
    address: POOL,
    tokenX: TOKEN_X,
    tokenY: TOKEN_Y,
    binStep: BIN_STEP,
    activeBinId: ACTIVE_BIN,
    currentPrice: 100,
    tvlUsd: 200_000,
    volume24hUsd: 800_000,
    fees24hUsd: 15_000,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
  });
}

function crowdedDatapi() {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === POOL
          ? makeDatapiStats({
              address: POOL,
              tvlUsd: 200_000,
              volume24hUsd: 800_000,
              fees24hUsd: 15_000,
              tokenXPriceUsd: 100,
              tokenYPriceUsd: 1,
            })
          : null,
      ),
  };
}

function crowdedBins(): BinArray {
  const lower = ACTIVE_BIN - 50;
  const upper = ACTIVE_BIN + 50;
  return {
    lowerBinId: lower,
    upperBinId: upper,
    bins: Array.from({ length: upper - lower + 1 }, (_, i) => {
      const binId = lower + i;
      // The active bin holds $1,000,000; every other bin holds $100.
      const usd = binId === ACTIVE_BIN ? 1_000_000 : 100;
      return {
        binId,
        price: 100,
        reserveX: BigInt(Math.round((usd / 100) * 1e9)),
        reserveY: 0n,
        liquiditySupply: 1_000_000_000n,
      };
    }),
    activeBinId: ACTIVE_BIN,
    binStep: BIN_STEP,
    reservesKnown: true,
  };
}

async function runExpectedProfitCycle(getBinArray: () => BinArray): Promise<{
  readonly positions: ReadonlyArray<unknown>;
  readonly decisions: ReadonlyArray<DecisionRow>;
}> {
  const layer = makeTestLayer({
    adapter: makeAdapter(
      { [POOL]: crowdedPool() },
      { getBinArray: () => Effect.succeed(getBinArray()) },
    ),
    datapi: crowdedDatapi(),
    configOverrides: BASE_CONFIG,
  });
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, { fallbackMs: 3_000 });
    const db = yield* DbService;
    const audit = yield* AuditService;
    return {
      positions: yield* db.getAllPositions(),
      decisions: yield* audit.getRecentDecisions(200),
    };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          positions: ReadonlyArray<unknown>;
          decisions: ReadonlyArray<DecisionRow>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

describe("measured active-bin share in economic gates", () => {
  beforeEach(() => {
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(0);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });

  it("crowded active bin fails [expected-profit] where uncapped activeShareEstimate falsely passed", async () => {
    const size = 100;
    const rangeHalfWidthBins = 25;
    const uncappedShare = uncappedReferenceShare({
      positionSizeUsd: size,
      poolTvlUsd: 200_000,
      rangeHalfWidthBins,
      binStep: BIN_STEP,
    });
    const measured = measuredActiveShare({
      positionSizeUsd: size,
      lowerBinId: ACTIVE_BIN - rangeHalfWidthBins,
      upperBinId: ACTIVE_BIN + rangeHalfWidthBins,
      activeBinId: ACTIVE_BIN,
      valuedBins: [{ binId: ACTIVE_BIN, usd: 1_000_000 }],
    });
    expect(measured).not.toBeNull();
    expect(uncappedShare).toBeGreaterThan(measured!.share * 1_000);

    const profitParams = {
      dailyFeesUsd: 15_000,
      positionSizeUsd: size,
      poolTvlUsd: 200_000,
      rangeHalfWidthBins,
      binStep: BIN_STEP,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
      timeInRangePct: 0.65,
    };
    const uncappedProfit = expectedEnterProfitUsd({
      ...profitParams,
      activeBinShare: uncappedShare,
    });
    const measuredProfit = expectedEnterProfitUsd({
      ...profitParams,
      activeBinShare: measured!.share,
    });
    expect(uncappedProfit).not.toBeNull();
    expect(measuredProfit).not.toBeNull();
    expect(uncappedProfit!).toBeGreaterThan(0);
    expect(measuredProfit!).toBeLessThanOrEqual(0);

    // Control: bins without on-chain reserves (reservesKnown undefined) use
    // the capped fallback share and clear the gate.
    const control = await runExpectedProfitCycle(() =>
      makeBinArray(ACTIVE_BIN, rangeHalfWidthBins),
    );
    const controlEnter = control.decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(controlEnter, stringifySafe(control.decisions)).toBeDefined();
    expect(control.positions).toHaveLength(1);

    // Crowded measured active bin: the same pool now fails [expected-profit].
    const crowded = await runExpectedProfitCycle(crowdedBins);
    expect(crowded.positions).toHaveLength(0);
    expect(
      crowded.decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[expected-profit]"),
      ),
      stringifySafe(crowded.decisions),
    ).toBe(true);
    expect(crowded.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 30_000);

  it("capped concentration fallback never exceeds the 5× cap", () => {
    const params = {
      positionSizeUsd: 1000,
      poolTvlUsd: 1_000_000,
      rangeHalfWidthBins: 5,
      binStep: 40,
    };
    // Uncapped concentration would be 50× (share 0.05); capped is 5× (0.005).
    expect(uncappedReferenceShare(params)).toBeCloseTo(0.05, 12);
    expect(cappedConcentrationShare(params)).toBeCloseTo(0.005, 12);
    expect(
      rangeActiveShare({
        ...params,
        activeBinId: 5000,
        lowerBinId: 4995,
        upperBinId: 5005,
        valuedBins: null,
      }),
    ).toBeCloseTo(0.005, 12);

    const baseVelocity = {
      fees24hUsd: 1000,
      poolTvlUsd: 1_000_000,
      positionSizeUsd: 1000,
      rangeHalfWidthBins: 5,
      binStep: 40,
      volatilityStddev: 0,
      swapCostPct: 0,
      harvestCostUsd: 0,
      conversionCostPct: 0,
      timeInRangePct: 1,
      maxExitsPerDay: 10,
    };
    const cappedVelocity = runnerSignedNetVelocityUsd(baseVelocity);
    const uncappedVelocity = runnerSignedNetVelocityUsd({
      ...baseVelocity,
      activeBinShare: 0.05,
    });
    expect(cappedVelocity).not.toBeNull();
    expect(uncappedVelocity).not.toBeNull();
    expect(cappedVelocity!).toBeCloseTo((1000 * 0.005) / 1000, 12);
    expect(uncappedVelocity!).toBeCloseTo(10 * cappedVelocity!, 10);
  });

  it("measuredActiveBinLiquidityUsd derives the measured uniform share", () => {
    const viaLiquidity = runnerSignedNetVelocityUsd({
      fees24hUsd: 1000,
      poolTvlUsd: 200_000,
      positionSizeUsd: 100,
      rangeHalfWidthBins: 20,
      binStep: 10,
      volatilityStddev: 0,
      swapCostPct: 0,
      harvestCostUsd: 0,
      conversionCostPct: 0,
      timeInRangePct: 1,
      maxExitsPerDay: 10,
      measuredActiveBinLiquidityUsd: 1_000_000,
    });
    const positionPerBin = 100 / 41;
    const expectedShare = positionPerBin / (positionPerBin + 1_000_000);
    expect(viaLiquidity).toBeCloseTo((1000 * expectedShare) / 100, 12);
  });
});

describe("forward rebalance benefit", () => {
  it("prices incremental forward capture minus rent, gas and crystallized IL", () => {
    const benefit = forwardRebalanceBenefitUsd({
      dailyFeesUsd: 1000,
      positionSizeUsd: 600,
      poolTvlUsd: 100_000,
      binStep: 10,
      activeBinId: 5000,
      currentLowerBinId: 4960,
      currentUpperBinId: 4980,
      newLowerBinId: 4990,
      newUpperBinId: 5010,
      holdingDays: 1,
      valuedBins: [{ binId: 5000, usd: 100 }],
      rentCostUsd: 20,
      gasCostUsd: 1,
      crystallizedIlUsd: 5,
    });
    const newShare = 600 / 21 / (600 / 21 + 100);
    expect(benefit.currentCaptureUsd).toBe(0); // active bin out of the old range
    expect(benefit.newCaptureUsd).toBeCloseTo(1000 * newShare, 8);
    expect(benefit.incrementalFeesUsd).toBeCloseTo(1000 * newShare, 8);
    expect(benefit.estimatedCostUsd).toBeCloseTo(21, 8);
    expect(benefit.crystallizedIlDebitUsd).toBeCloseTo(5, 8);
    expect(benefit.netBenefitUsd).toBeCloseTo(1000 * newShare - 26, 8);
  });

  it("rebalance verdict withholds force-rebalance at non-positive carry", async () => {
    const base = {
      effectiveMinNetBenefitUsd: 10,
      recoveryProb: 0.2,
      forceThreshold: 0.3,
    };
    expect(await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: -5 })).toBe("none");
    expect(await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: 0 })).toBe("none");
    // Positive forward carry bypasses the min floor only on the force path.
    expect(await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: 0.01 })).toBe("force");
    // Threshold 0 is the force-path OFF switch: probability 0 must not force
    // (the prism-new top-chase regression). The normal gate still applies.
    expect(
      await rebalanceVerdictKernel({
        ...base,
        recoveryProb: 0,
        forceThreshold: 0,
        adjustedNetBenefitUsd: 11,
      }),
    ).toBe("benefit");
    expect(
      await rebalanceVerdictKernel({
        ...base,
        recoveryProb: 0,
        forceThreshold: 0,
        adjustedNetBenefitUsd: 0.01,
      }),
    ).toBe("none");
    // Normal path still requires clearing the effective minimum.
    expect(
      await rebalanceVerdictKernel({
        ...base,
        recoveryProb: 0.5,
        adjustedNetBenefitUsd: 5,
      }),
    ).toBe("none");
    expect(
      await rebalanceVerdictKernel({
        ...base,
        recoveryProb: 0.5,
        adjustedNetBenefitUsd: 11,
      }),
    ).toBe("benefit");
  });
});
