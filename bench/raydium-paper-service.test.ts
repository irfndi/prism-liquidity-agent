import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  computeRaydiumClmmFeeShare,
  computeRaydiumClmmLpValueUsd,
  computeRaydiumPaperFeeAccrual,
  evaluateRaydiumPaperExit,
  evaluateRaydiumPaperLane,
  summarizeRaydiumPaperBook,
  type RaydiumPaperConfig,
} from "../engine/raydium-paper-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import { paperCloseCostsUsd } from "../engine/fee-capture.js";
import type { RaydiumPaperPositionRecord } from "../engine/types.js";
import { RBLX_SOL_CLMM_POOL, SOL_USDC_AMM_V4_POOL } from "./fixtures/raydium.js";

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const BASE_CONFIG: RaydiumPaperConfig = {
  portfolioUsd: 1_000,
  entrySizeUsd: 100,
  maxOpenPositions: 3,
  refreshIntervalMs: 60_000,
  minTvlUsd: 20_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 24,
  rangeHalfWidthPct: 0.15,
  takeProfitPct: 0.1,
  stopLossPct: 0.15,
  maxHoldMs: 12 * 3_600_000,
};

function rblxObservation(overrides: Partial<RaydiumPoolObservation> = {}): RaydiumPoolObservation {
  const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, OBSERVED_AT)!;
  // Mirror the enriched provider output: CLMM openTime is 0 so DexScreener
  // supplies age (~96 days) in production.
  return { ...base, poolAgeHours: base.poolAgeHours ?? 96, ...overrides };
}

function makePosition(
  overrides: Partial<RaydiumPaperPositionRecord> = {},
): RaydiumPaperPositionRecord {
  return {
    positionId: "raydium-paper-pool-1",
    poolAddress: RBLX_SOL_CLMM_POOL.id,
    venue: "raydium-clmm",
    pairName: "RBLX/WSOL",
    tokenAMint: RBLX_SOL_CLMM_POOL.mintA.address,
    tokenASymbol: "RBLX",
    tokenADecimals: 6,
    tokenBMint: RBLX_SOL_CLMM_POOL.mintB.address,
    tokenBSymbol: "WSOL",
    tokenBDecimals: 9,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 20_831.87,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: 1_000_000,
    lastAccruedAt: 1_000_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("computeRaydiumClmmLpValueUsd", () => {
  it("values the position at exactly the deposit at entry and moves with IL/token exposure", async () => {
    const base = {
      depositedUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
    };
    expect(computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 100 })).toBeCloseTo(100, 10);
    const up = computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 110 });
    const down = computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 90 });
    expect(up).toBeGreaterThan(100);
    expect(up).toBeLessThan(110); // held exposure capped by tokenB conversion
    expect(down).toBeLessThan(100);
    expect(down).toBeGreaterThan(90);
  });

  it("is flat above the range (all token B) and linear in price below the range (all token A)", async () => {
    const base = {
      depositedUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
    };
    const atUpper = computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 115 });
    expect(computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 150 })).toBeCloseTo(atUpper, 10);
    const low1 = computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 70 });
    const low2 = computeRaydiumClmmLpValueUsd({ ...base, currentPrice: 35 });
    expect(low2 / low1).toBeCloseTo(0.5, 10);
  });

  it("falls back to the deposit (never NaN/negative) on invalid inputs", async () => {
    expect(
      computeRaydiumClmmLpValueUsd({
        depositedUsd: 100,
        entryPrice: 100,
        lowerPrice: 110,
        upperPrice: 90,
        currentPrice: 100,
      }),
    ).toBe(100);
    expect(
      computeRaydiumClmmLpValueUsd({
        depositedUsd: 100,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
        currentPrice: Number.NaN,
      }),
    ).toBe(100);
    expect(
      computeRaydiumClmmLpValueUsd({
        depositedUsd: -5,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
        currentPrice: 100,
      }),
    ).toBe(0);
  });

  it("scales by quote-token USD movement and uses ratio 1 when either quote price is unknown", async () => {
    const base = {
      depositedUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
      currentPrice: 100,
    };
    const native = computeRaydiumClmmLpValueUsd(base);
    expect(native).toBeCloseTo(100, 10);
    expect(
      computeRaydiumClmmLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 150,
      }),
    ).toBeCloseTo(native, 10);
    expect(
      computeRaydiumClmmLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 300,
      }),
    ).toBeCloseTo(native * 2, 10);
    expect(
      computeRaydiumClmmLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 75,
      }),
    ).toBeCloseTo(native * 0.5, 10);
    expect(
      computeRaydiumClmmLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: null,
      }),
    ).toBeCloseTo(native, 10);
    expect(
      computeRaydiumClmmLpValueUsd({
        ...base,
        entryQuotePriceUsd: null,
        currentQuotePriceUsd: 300,
      }),
    ).toBeCloseTo(native, 10);
  });

  it("satisfies monotonicity/non-negativity/finite invariants across random valid ranges", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1_000_000, noNaN: true }),
        fc.double({ min: 0.01, max: 0.9, noNaN: true }),
        fc.double({ min: 0.01, max: 5, noNaN: true }),
        fc.double({ min: 0.001, max: 10, noNaN: true }),
        (deposited, halfWidth, priceMove, ratio) => {
          const entry = 100;
          const lower = entry * (1 - halfWidth);
          const upper = entry * (1 + halfWidth);
          const atEntry = computeRaydiumClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: entry,
          });
          expect(Number.isFinite(atEntry)).toBe(true);
          expect(atEntry).toBeCloseTo(deposited, 6);
          const p1 = entry * ratio;
          const p2 = p1 * (1 + priceMove);
          const v1 = computeRaydiumClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: p1,
          });
          const v2 = computeRaydiumClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: p2,
          });
          expect(v1).toBeGreaterThanOrEqual(0);
          expect(v2).toBeGreaterThanOrEqual(v1 - 1e-6);
          expect(Number.isFinite(v2)).toBe(true);
        },
      ),
      { numRuns: 200, seed: 101 },
    );
  });
});

describe("Raydium CLMM paper fee share/accrual", () => {
  it("computes a bounded concentration share (cap 5x, clamp 100%) and fails closed on bad inputs", async () => {
    const narrow = computeRaydiumClmmFeeShare({
      positionSizeUsd: 100,
      poolTvlUsd: 20_000,
      entryPrice: 100,
      lowerPrice: 99,
      upperPrice: 101,
    });
    expect(narrow).toBeCloseTo((100 / 20_000) * 5, 10);
    const wide = computeRaydiumClmmFeeShare({
      positionSizeUsd: 100,
      poolTvlUsd: 20_000,
      entryPrice: 100,
      lowerPrice: 10,
      upperPrice: 300,
    });
    expect(wide).toBeCloseTo(100 / 20_000, 10);
    expect(
      computeRaydiumClmmFeeShare({
        positionSizeUsd: 100_000,
        poolTvlUsd: 1_000,
        entryPrice: 100,
        lowerPrice: 99,
        upperPrice: 101,
      }),
    ).toBe(1);
    expect(
      computeRaydiumClmmFeeShare({
        positionSizeUsd: 100,
        poolTvlUsd: 0,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
      }),
    ).toBe(0);
  });

  it("accrues only in range, caps elapsed at 2x interval, and never fabricates fees", async () => {
    const base = {
      fees24hUsd: 500,
      poolTvlUsd: 20_000,
      positionSizeUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
      refreshIntervalMs: 60_000,
    };
    const oneMin = computeRaydiumPaperFeeAccrual({
      ...base,
      currentPrice: 100,
      elapsedMs: 60_000,
    });
    expect(oneMin).toBeGreaterThan(0);
    expect(computeRaydiumPaperFeeAccrual({ ...base, currentPrice: 130, elapsedMs: 60_000 })).toBe(
      0,
    );
    expect(computeRaydiumPaperFeeAccrual({ ...base, currentPrice: 80, elapsedMs: 60_000 })).toBe(0);
    const capped = computeRaydiumPaperFeeAccrual({
      ...base,
      currentPrice: 100,
      elapsedMs: 600_000,
    });
    const twiceInterval = computeRaydiumPaperFeeAccrual({
      ...base,
      currentPrice: 100,
      elapsedMs: 120_000,
    });
    expect(capped).toBeCloseTo(twiceInterval, 12);
    expect(
      computeRaydiumPaperFeeAccrual({
        ...base,
        fees24hUsd: 0,
        currentPrice: 100,
        elapsedMs: 60_000,
      }),
    ).toBe(0);
    expect(computeRaydiumPaperFeeAccrual({ ...base, currentPrice: 100, elapsedMs: 0 })).toBe(0);
    expect(
      computeRaydiumPaperFeeAccrual({
        ...base,
        currentPrice: 100,
        elapsedMs: 60_000,
        refreshIntervalMs: 0,
      }),
    ).toBe(0);
  });

  it("always returns a finite non-negative accrual/share for random finite inputs", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10, max: 10, noNaN: true }),
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true }),
        (fees, tvl, size, elapsed, interval) => {
          const accrual = computeRaydiumPaperFeeAccrual({
            fees24hUsd: fees,
            poolTvlUsd: tvl,
            positionSizeUsd: size,
            entryPrice: 100,
            lowerPrice: 85,
            upperPrice: 115,
            currentPrice: 100,
            elapsedMs: elapsed,
            refreshIntervalMs: interval,
          });
          expect(Number.isFinite(accrual)).toBe(true);
          expect(accrual).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 200, seed: 102 },
    );
  });
});

describe("candidate admission + exit rules", () => {
  it("admits only healthy Raydium CLMM pools under the configured floors", async () => {
    const admitted = async (observation: RaydiumPoolObservation): Promise<boolean> => {
      const changes = await evaluateRaydiumPaperLane({
        now: OBSERVED_AT,
        config: BASE_CONFIG,
        positions: [],
        observations: [observation],
      });
      return changes.openedPositions.length === 1;
    };
    expect(await admitted(rblxObservation())).toBe(true);
    expect(await admitted(rblxObservation({ venue: "raydium-amm-v4" }))).toBe(false);
    expect(await admitted(rblxObservation({ tvlUsd: 10_000 }))).toBe(false);
    expect(await admitted(rblxObservation({ feeAprPct: 10 }))).toBe(false);
    expect(await admitted(rblxObservation({ feeAprPct: null }))).toBe(false);
    expect(await admitted(rblxObservation({ poolAgeHours: 1 }))).toBe(false);
    expect(await admitted(rblxObservation({ priceNative: null }))).toBe(false);
    expect(await admitted(rblxObservation({ volume24hUsd: 0 }))).toBe(false);
    expect(await admitted(rblxObservation({ tickSpacing: null }))).toBe(false);
    const amm = parseRaydiumPool(SOL_USDC_AMM_V4_POOL, OBSERVED_AT)!;
    expect(await admitted(amm)).toBe(false);
  });

  it("preserves inclusive exit boundaries with precision-aware comparisons", async () => {
    const now = 2_000_000;
    const hold = { ...BASE_CONFIG, maxHoldMs: 10_000_000 };
    expect(
      evaluateRaydiumPaperExit(makePosition({ currentValueUsd: 110 }), now, hold)?.reason,
    ).toBe("take-profit");
    expect(
      evaluateRaydiumPaperExit(makePosition({ currentValueUsd: 44 }), now, {
        ...hold,
        stopLossPct: 0.56,
      })?.reason,
    ).toBe("stop-loss");
    expect(
      evaluateRaydiumPaperExit(makePosition({ currentValueUsd: 109.99 }), now, hold),
    ).toBeNull();
    expect(
      evaluateRaydiumPaperExit(makePosition({ currentValueUsd: 44.01 }), now, {
        ...hold,
        stopLossPct: 0.56,
      }),
    ).toBeNull();
  });

  it("evaluates exit precedence and subtracts modeled close costs from realized PnL", async () => {
    const now = 2_000_000;
    const hold = { ...BASE_CONFIG, maxHoldMs: 10_000_000 };
    expect(evaluateRaydiumPaperExit(makePosition(), now, hold)).toBeNull();
    const stop = evaluateRaydiumPaperExit(
      makePosition({ currentValueUsd: 80, openedAt: 1_999_000 }),
      now,
      hold,
    );
    expect(stop?.reason).toBe("stop-loss");
    const take = evaluateRaydiumPaperExit(
      makePosition({ currentValueUsd: 112, openedAt: 1_999_000 }),
      now,
      hold,
    );
    expect(take?.reason).toBe("take-profit");
    // timebox only when neither SL nor TP is hit; openedAt old enough
    const time = evaluateRaydiumPaperExit(makePosition({ currentValueUsd: 100 }), now, {
      ...BASE_CONFIG,
      maxHoldMs: 500_000,
    });
    expect(time?.reason).toBe("timebox");
    const expectedCosts = paperCloseCostsUsd({
      positionSizeUsd: 100,
      ageDays: (now - 1_000_000) / 86_400_000,
      cumulativeGrossFeesUsd: 0,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
    });
    expect(time?.closeCostsUsd).toBeCloseTo(expectedCosts, 10);
    expect(time?.realizedPnlUsd).toBeCloseTo(0 - expectedCosts, 10);
    expect(
      evaluateRaydiumPaperExit(makePosition({ closedAt: now, currentValueUsd: 10 }), now, hold),
    ).toBeNull();
  });
});

describe("evaluateRaydiumPaperLane", () => {
  it("opens the top-ranked qualified candidates within slots and virtual cash", async () => {
    const observations = [
      rblxObservation({ feeAprPct: 120 }),
      rblxObservation({
        poolAddress: "PoolB",
        pairName: "AAA/SOL",
        feeAprPct: 900,
        tvlUsd: 30_000,
      }),
      rblxObservation({
        poolAddress: "PoolC",
        pairName: "BBB/SOL",
        feeAprPct: 600,
        tvlUsd: 40_000,
      }),
      rblxObservation({
        poolAddress: "PoolLow",
        pairName: "LOW/SOL",
        feeAprPct: 10,
      }),
    ];
    const changes = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, maxOpenPositions: 2 },
      positions: [],
      observations,
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions.map((position) => position.poolAddress)).toEqual([
      "PoolB",
      "PoolC",
    ]);
    expect(changes.openedPositions.every((position) => position.venue === "raydium-clmm")).toBe(
      true,
    );
    expect(changes.openedPositions[0]!.positionId).toBe("paper-PoolB");
    expect(changes.openedPositions[0]!.lowerPrice).toBeCloseTo(
      changes.openedPositions[0]!.entryPriceNative * 0.85,
      8,
    );
    expect(changes.openedPositions[0]!.upperPrice).toBeCloseTo(
      changes.openedPositions[0]!.entryPriceNative * 1.15,
      8,
    );
  });

  it("respects available virtual cash and max-open slots across refreshes", async () => {
    const first = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, portfolioUsd: 250, entrySizeUsd: 100, maxOpenPositions: 3 },
      positions: [],
      observations: [
        rblxObservation({ feeAprPct: 900 }),
        rblxObservation({ poolAddress: "PoolB", pairName: "AAA/SOL", feeAprPct: 800 }),
        rblxObservation({ poolAddress: "PoolC", pairName: "BBB/SOL", feeAprPct: 700 }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    // $250 portfolio: two $100 entries, $50 left → third skipped.
    expect(first.openedPositions).toHaveLength(2);
    const second = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: { ...BASE_CONFIG, portfolioUsd: 250, entrySizeUsd: 100, maxOpenPositions: 3 },
      positions: first.openedPositions,
      observations: [
        rblxObservation({ feeAprPct: 900 }),
        rblxObservation({ poolAddress: "PoolB", pairName: "AAA/SOL", feeAprPct: 800 }),
        rblxObservation({ poolAddress: "PoolC", pairName: "BBB/SOL", feeAprPct: 700 }),
      ],
    });
    // Existing open pools are excluded; no cash for a third.
    expect(second.openedPositions).toHaveLength(0);
  });

  it("accrues fees + marks open positions, and leaves positions without an observation untouched", async () => {
    const position = makePosition({
      entryPriceNative: 100,
      lowerPrice: 85,
      upperPrice: 115,
      openedAt: OBSERVED_AT,
      lastAccruedAt: OBSERVED_AT,
    });
    const changes = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: BASE_CONFIG,
      positions: [position],
      observations: [
        rblxObservation({ priceNative: 105, fees24hUsd: 500, tvlUsd: 20_000, feeAprPct: 900 }),
      ],
    });
    expect(changes.activeUpdates).toHaveLength(1);
    const updated = changes.activeUpdates[0]!;
    expect(updated.cumulativeFeesUsd).toBeGreaterThan(0);
    expect(updated.currentValueUsd).toBeGreaterThan(100);
    expect(updated.lastAccruedAt).toBe(OBSERVED_AT + 60_000);
    expect(changes.closedPositions).toHaveLength(0);

    const untouched = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: BASE_CONFIG,
      positions: [position],
      observations: [],
    });
    expect(untouched.activeUpdates).toHaveLength(0);
    expect(untouched.closedPositions).toHaveLength(0);
    expect(untouched.openedPositions).toHaveLength(0);
  });

  it("scales an open position mark by quote-only USD movement and falls back to ratio 1 when quote USD is missing", async () => {
    const base = makePosition({
      openedAt: OBSERVED_AT,
      lastAccruedAt: OBSERVED_AT,
      entryPriceNative: 100,
      lowerPrice: 85,
      upperPrice: 115,
      entryQuotePriceUsd: 100,
    });
    const moved = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: BASE_CONFIG,
      positions: [base],
      observations: [
        rblxObservation({
          priceNative: 100,
          tokenBPriceUsd: 95,
          fees24hUsd: 0,
          feeAprPct: 900,
        }),
      ],
    });
    expect(moved.activeUpdates).toHaveLength(1);
    expect(moved.activeUpdates[0]!.currentValueUsd).toBeCloseTo(95, 8);

    const unknownCurrent = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: BASE_CONFIG,
      positions: [base],
      observations: [
        rblxObservation({
          priceNative: 100,
          tokenBPriceUsd: null,
          fees24hUsd: 0,
          feeAprPct: 900,
        }),
      ],
    });
    expect(unknownCurrent.activeUpdates).toHaveLength(1);
    expect(unknownCurrent.activeUpdates[0]!.currentValueUsd).toBeCloseTo(100, 8);

    const halvedQuote = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT + 60_000,
      config: BASE_CONFIG,
      positions: [base],
      observations: [
        rblxObservation({
          priceNative: 100,
          tokenBPriceUsd: 50,
          fees24hUsd: 0,
          feeAprPct: 900,
        }),
      ],
    });
    expect(halvedQuote.closed).toHaveLength(1);
    expect(halvedQuote.closed[0]?.reason).toBe("stop-loss");
    expect(halvedQuote.closed[0]!.realizedPnlUsd).toBeLessThan(0);
  });

  it("closes take-profit/stop-loss positions with realized PnL and excludes the pool from same-cycle re-entry", async () => {
    const openAt = OBSERVED_AT - 60_000;
    const position = makePosition({
      openedAt: openAt,
      lastAccruedAt: openAt,
      entryPriceNative: 100,
      lowerPrice: 85,
      upperPrice: 115,
    });
    const tpConfig = { ...BASE_CONFIG, takeProfitPct: 0.02 };
    const takeProfit = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: tpConfig,
      positions: [position],
      observations: [rblxObservation({ priceNative: 116, feeAprPct: 900 })],
    });
    expect(takeProfit.closedPositions).toHaveLength(1);
    expect(takeProfit.closed[0]).toMatchObject({
      positionId: position.positionId,
      poolAddress: position.poolAddress,
      reason: "take-profit",
    });
    expect(takeProfit.closed[0]!.realizedPnlUsd).toBeGreaterThan(0);
    expect(takeProfit.openedPositions).toHaveLength(0);

    const stopLoss = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [position],
      observations: [rblxObservation({ priceNative: 70, feeAprPct: 900 })],
    });
    expect(stopLoss.closed[0]?.reason).toBe("stop-loss");
    expect(stopLoss.closed[0]!.realizedPnlUsd).toBeLessThan(0);
    expect(stopLoss.openedPositions).toHaveLength(0);
  });

  it("counts realized losses against virtual cash (never clamps a loss to zero for sizing)", async () => {
    const oldOpen = makePosition({
      positionId: "old-loss",
      openedAt: OBSERVED_AT - 10_000_000,
      lastAccruedAt: OBSERVED_AT - 60_000,
      entryPriceNative: 100,
      lowerPrice: 85,
      upperPrice: 115,
    });
    const changes = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, portfolioUsd: 100, entrySizeUsd: 100 },
      positions: [oldOpen],
      observations: [
        rblxObservation({ priceNative: 70 }),
        rblxObservation({
          poolAddress: "PoolNew",
          pairName: "AAA/SOL",
          priceNative: 10,
          feeAprPct: 900,
        }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.closed).toHaveLength(1);
    expect(changes.closed[0]!.realizedPnlUsd).toBeLessThan(0);
    // Starting cash $100, loss consumed part of it → cannot fund a fresh $100 entry.
    expect(changes.openedPositions).toHaveLength(0);
  });

  it("timebox-closes an open position even when its pool observation is missing (no locked slot/cash)", async () => {
    const openedAt = OBSERVED_AT - 13 * 3_600_000;
    const stale = makePosition({
      openedAt,
      lastAccruedAt: openedAt,
      entryPriceNative: 100,
      lowerPrice: 85,
      upperPrice: 115,
    });
    const changes = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [stale],
      observations: [],
    });
    expect(changes.activeUpdates).toHaveLength(0);
    expect(changes.closedPositions).toHaveLength(1);
    expect(changes.closed).toHaveLength(1);
    expect(changes.closed[0]).toMatchObject({
      positionId: stale.positionId,
      reason: "timebox",
    });
    expect(Number.isFinite(changes.closed[0]!.realizedPnlUsd)).toBe(true);
    expect(changes.closed[0]!.realizedPnlUsd).toBeLessThan(0); // close costs on a flat mark

    // Still within the timebox: unchanged (existing untouched semantics hold).
    const young = { ...stale, openedAt: OBSERVED_AT - 3_600_000 };
    const early = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [young],
      observations: [],
    });
    expect(early.closedPositions).toHaveLength(0);
    expect(early.activeUpdates).toHaveLength(0);
  });

  it("dedupes duplicate observations so one pool cannot open twice in a call", async () => {
    const changes = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [],
      observations: [rblxObservation(), rblxObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
  });

  it("fails closed on non-finite pure config values instead of opening everything", async () => {
    const observations = [
      rblxObservation({ feeAprPct: 900 }),
      rblxObservation({ poolAddress: "PoolB", pairName: "AAA/SOL", feeAprPct: 800 }),
    ];
    for (const config of [
      { ...BASE_CONFIG, maxOpenPositions: Number.NaN },
      { ...BASE_CONFIG, portfolioUsd: Number.NaN },
      { ...BASE_CONFIG, entrySizeUsd: Number.NaN },
    ]) {
      const changes = await evaluateRaydiumPaperLane({
        now: OBSERVED_AT,
        config,
        positions: [],
        observations,
      });
      expect(changes.openedPositions).toHaveLength(0);
    }
  });

  it("summarizes open/closed book totals", async () => {
    const positions = [
      makePosition({ currentValueUsd: 105, cumulativeFeesUsd: 2 }),
      makePosition({
        positionId: "closed",
        depositedUsd: 100,
        currentValueUsd: 100,
        cumulativeFeesUsd: 5,
        closedAt: OBSERVED_AT,
        closeReason: "take-profit",
        realizedPnlUsd: 1.5,
      }),
    ];
    expect(summarizeRaydiumPaperBook(positions)).toEqual({
      openPositions: 1,
      closedPositions: 1,
      openDepositedUsd: 100,
      openValueUsd: 105,
      openFeesUsd: 2,
      openUnrealizedPnlUsd: 7,
      realizedPnlUsd: 1.5,
      openEquityUsd: 107,
    });
  });
});
