import { describe, expect, it } from "vitest";
import { paperCloseCostsUsd } from "../engine/fee-capture.js";
import {
  dlmmProPaperConfigFrom,
  evaluateDlmmProPaperLane,
  summarizeDlmmProPaperBook,
  type DlmmProPaperConfig,
} from "../engine/dlmm-pro-paper-service.js";
import type { DlmmProPoolObservation } from "../engine/services.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import { expectedAverageFeePctFromNow } from "../engine/venues/dlmm-pro-readonly.js";
import { CLMM_PAPER_CLOSE_COST_MODEL } from "../engine/venues/clmm-paper-kernel.js";
import { feePctAt, type FeeSchedule } from "../engine/pool-kind.js";
import { defaultAppConfig } from "./helpers.js";

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const POOL = "DlmmProPaperPool111111111111111111111111111";
const MINT_X = "PaperMintX1111111111111111111111111111111";
const MINT_Y = "PaperMintY1111111111111111111111111111111";
const FIXED_SCHEDULE: FeeSchedule = { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 };
const HOLD_HORIZON_MS = 12 * 3_600_000;
// fixed 1% on $100k 24h volume = $1000/day; on $500k TVL = 73% APR.
const FIXED_EXPECTED_FEES = 1_000;
const FIXED_EXPECTED_APR = (FIXED_EXPECTED_FEES * 365 * 100) / 500_000;

function observation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9 },
    tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6 },
    priceNative: 1_000,
    currentTick: 0,
    tickSpacing: 4,
    spacingBps: 4,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeSchedule: FIXED_SCHEDULE,
    activationTimeMs: OBSERVED_AT - 96 * 3_600_000,
    isActive: true,
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: 1,
    expectedAverageFeePct: 1,
    expectedFeeAprPct: FIXED_EXPECTED_APR,
    expectedFees24hUsd: FIXED_EXPECTED_FEES,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    poolCreatedAtMs: OBSERVED_AT - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: OBSERVED_AT,
    holdHorizonMs: HOLD_HORIZON_MS,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
  };
}

function paperConfig(overrides: Partial<DlmmProPaperConfig> = {}): DlmmProPaperConfig {
  return {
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
    holdHorizonMs: HOLD_HORIZON_MS,
    ...overrides,
  };
}

function makePosition(
  overrides: Partial<DlmmProPaperPositionRecord> = {},
): DlmmProPaperPositionRecord {
  return {
    positionId: "dlmm-pro-paper-pool-1",
    poolAddress: POOL,
    venue: "meteora-dlmm-pro",
    pairName: "SOL/USDC",
    tokenXMint: MINT_X,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: MINT_Y,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 1_000,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -1_628,
    upperTick: 1_400,
    tickSpacing: 4,
    lowerPrice: 850,
    upperPrice: 1_150,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: FIXED_EXPECTED_APR,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 10_000,
    entryPoolAgeHours: 96,
    openedAt: OBSERVED_AT - 60_000,
    lastAccruedAt: OBSERVED_AT - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("dlmmProPaperConfigFrom", () => {
  it("maps config fields and defaults the hold horizon to 12h", () => {
    const base = defaultAppConfig({
      dlmmProPaperPortfolioUsd: 500,
      dlmmProPaperEntrySizeUsd: 50,
      dlmmProPaperMaxOpenPositions: 4,
      dlmmProPaperMinTvlUsd: 30_000,
      dlmmProPaperMinFeeAprPct: 80,
      dlmmProPaperMinPoolAgeHours: 12,
      dlmmProPaperHoldHorizonHours: 6,
      dlmmProPaperRangeHalfWidthPct: 0.2,
      dlmmProPaperTakeProfitPct: 0.08,
      dlmmProPaperStopLossPct: 0.12,
      dlmmProPaperMaxHoldHours: 8,
    });
    const resolved = dlmmProPaperConfigFrom(base, 30_000);
    expect(resolved).toEqual({
      portfolioUsd: 500,
      entrySizeUsd: 50,
      maxOpenPositions: 4,
      refreshIntervalMs: 30_000,
      minTvlUsd: 30_000,
      minFeeAprPct: 80,
      minPoolAgeHours: 12,
      rangeHalfWidthPct: 0.2,
      takeProfitPct: 0.08,
      stopLossPct: 0.12,
      maxHoldMs: 8 * 3_600_000,
      holdHorizonMs: 6 * 3_600_000,
    });
    const defaults = dlmmProPaperConfigFrom(defaultAppConfig(), 60_000);
    expect(defaults.holdHorizonMs).toBe(12 * 3_600_000);
    expect(defaults.portfolioUsd).toBe(1_000);
    expect(defaults.maxOpenPositions).toBe(3);
  });
});

describe("DLMM Pro paper admission", () => {
  it("enters a healthy active pool with scheduled fee APR and tick-aligned bounds", () => {
    const changes = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    const position = changes.openedPositions[0]!;
    expect(position).toMatchObject({
      positionId: `paper-${POOL}`,
      poolAddress: POOL,
      venue: "meteora-dlmm-pro",
      pairName: "SOL/USDC",
      entryPriceNative: 1_000,
      entryQuotePriceUsd: 1,
      entryTick: 0,
      tickSpacing: 4,
      lowerPrice: 850,
      upperPrice: 1_150,
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesUsd: 0,
      entryFeeAprPct: FIXED_EXPECTED_APR,
      entryTvlUsd: 500_000,
      entryFeeRatePpm: 10_000,
      entryPoolAgeHours: 96,
      openedAt: OBSERVED_AT,
      lastAccruedAt: OBSERVED_AT,
      closedAt: null,
      closeReason: null,
      realizedPnlUsd: null,
    });
    expect(position.lowerTick).toBe(-1_628);
    expect(position.upperTick).toBe(1_400);
  });

  it("fails closed for unknown/unhealthy market and access states", () => {
    const rejected: ReadonlyArray<Partial<DlmmProPoolObservation>> = [
      { tvlUsd: null },
      { tvlUsd: 10_000 },
      { volume24hUsd: null },
      { volume24hUsd: 0 },
      { tvlUsd: 0 },
      { poolAgeHours: null },
      { poolAgeHours: 1 },
      { priceNative: null },
      { priceNative: 0 },
      { tickSpacing: null },
      { currentTick: null },
      { tokenX: { mint: MINT_X, symbol: "SOL", decimals: null } },
      { tokenY: { mint: MINT_Y, symbol: "USDC", decimals: null } },
      { feeSchedule: null },
      { volume24hUsd: 10_000 },
      { poolEnterEligibility: { eligible: false, reasons: ["deposits not confirmed open"] } },
      { isActive: false },
      { isActive: null },
      { activationTimeMs: null },
      { activationTimeMs: OBSERVED_AT + 3_600_000 },
      { circuitBreakerTripped: true },
      { circuitBreakerTripped: null },
      { actionsDisabled: true },
      { actionsDisabled: null },
    ];
    for (const overrides of rejected) {
      const changes = evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config: paperConfig(),
        positions: [],
        observations: [observation(overrides)],
      });
      expect(changes.openedPositions).toEqual([]);
    }
  });

  it("rejects a cliff-fee pool on expected average fee, never on a transient raw spike", () => {
    // $100k raw 24h fees would imply an absurd APR, but the decaying schedule
    // averages only 0.125% over the 12h hold horizon → 9.125% APR < 50% floor.
    const cliffSchedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 1,
      floorFeePct: 0,
      periodSeconds: 3_600,
      decayPerPeriodPct: 0.5,
    };
    const cliffObservation = observation({
      feeSchedule: cliffSchedule,
      activationTimeMs: OBSERVED_AT,
      feePctNow: 1,
      fees24hUsd: 100_000,
      expectedAverageFeePct: 0.125,
      expectedFees24hUsd: 125,
      expectedFeeAprPct: (125 * 365 * 100) / 500_000,
    });
    const rejected = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [],
      observations: [cliffObservation],
    });
    expect(rejected.openedPositions).toEqual([]);

    // The same pool qualifies when the intended hold horizon is the single
    // cliff period (expected average 1% over 1h → 73% APR).
    const accepted = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ holdHorizonMs: 3_600_000 }),
      positions: [],
      observations: [cliffObservation],
    });
    expect(accepted.openedPositions).toHaveLength(1);
    expect(accepted.openedPositions[0]?.entryFeeAprPct).toBeCloseTo(FIXED_EXPECTED_APR, 8);
  });

  it("evaluates time-dependent scheduled fees at evaluation time, not cached observedAt", () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 0,
      periodSeconds: 3_600,
      decayPerPeriodPct: 1,
    };
    const staleCached = observation({
      feeSchedule: schedule,
      activationTimeMs: OBSERVED_AT,
      observedAt: OBSERVED_AT,
      feePctNow: 10,
      expectedAverageFeePct: 4.75,
      expectedFees24hUsd: 4_750,
      expectedFeeAprPct: (4_750 * 365 * 100) / 500_000,
    });
    const evalNow = OBSERVED_AT + 5 * 3_600_000;
    const expectedAvgAtEval =
      expectedAverageFeePctFromNow(schedule, OBSERVED_AT, evalNow, HOLD_HORIZON_MS) ?? Number.NaN;
    const expectedFeesAtEval = (expectedAvgAtEval / 100) * 100_000;
    const expectedAprAtEval = (expectedFeesAtEval * 365 * 100) / 500_000;
    const staleApr = (4_750 * 365 * 100) / 500_000;
    expect(expectedAvgAtEval).toBeLessThan(4.75);
    expect(expectedAprAtEval).toBeLessThan(staleApr);

    // Admission floor sits between the decayed APR and the stale cached APR:
    // stale observation time would admit, evaluation time must reject.
    const rejected = evaluateDlmmProPaperLane({
      now: evalNow,
      config: paperConfig({ minFeeAprPct: (expectedAprAtEval + staleApr) / 2 }),
      positions: [],
      observations: [staleCached],
    });
    expect(rejected.openedPositions).toEqual([]);

    // Entry metadata uses evaluation time, not the cached observedAt values.
    const admitted = evaluateDlmmProPaperLane({
      now: evalNow,
      config: paperConfig({ minFeeAprPct: 1 }),
      positions: [],
      observations: [staleCached],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(admitted.openedPositions).toHaveLength(1);
    const opened = admitted.openedPositions[0]!;
    expect(opened.entryFeeAprPct).toBeCloseTo(expectedAprAtEval, 8);
    expect(opened.entryFeeRatePpm).toBe(
      Math.round((feePctAt(schedule, 5 * 3_600) ?? Number.NaN) * 10_000),
    );
    expect(opened.entryFeeRatePpm).toBe(50_000);

    // Fee accrual for an open position also uses the evaluation-time view.
    const active = evaluateDlmmProPaperLane({
      now: evalNow,
      config: paperConfig({ minFeeAprPct: 1 }),
      positions: [makePosition({ openedAt: OBSERVED_AT, lastAccruedAt: evalNow - 60_000 })],
      observations: [staleCached],
    });
    expect(active.activeUpdates).toHaveLength(1);
    const expectedAccrual = expectedFeesAtEval * 0.001 * (60_000 / 86_400_000);
    expect(active.activeUpdates[0]?.cumulativeFeesUsd).toBeCloseTo(expectedAccrual, 10);
  });

  it("respects slots, virtual cash, duplicate observations, and non-finite config", () => {
    const secondPool = "DlmmProPaperSecondPool111111111111111111111";
    const thirdPool = "DlmmProPaperThirdPool1111111111111111111111";
    const duplicate = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [],
      observations: [observation(), observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(duplicate.openedPositions).toHaveLength(1);

    const capped = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ portfolioUsd: 250, maxOpenPositions: 3 }),
      positions: [],
      observations: [
        observation({ feeSchedule: FIXED_SCHEDULE }),
        observation({ poolAddress: secondPool, pairName: "AAA/USDC" }),
        observation({ poolAddress: thirdPool, pairName: "BBB/USDC" }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(capped.openedPositions).toHaveLength(2);

    for (const config of [
      paperConfig({ maxOpenPositions: Number.NaN }),
      paperConfig({ portfolioUsd: Number.NaN }),
      paperConfig({ entrySizeUsd: Number.NaN }),
      paperConfig({ holdHorizonMs: Number.NaN }),
    ]) {
      const changes = evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config,
        positions: [],
        observations: [observation()],
      });
      expect(changes.openedPositions).toEqual([]);
    }
  });
});

describe("DLMM Pro paper lifecycle: marks, accrual, exits, costs", () => {
  it("marks in-range positions, accrues scheduled fee income, and stops accruing out of range", () => {
    const position = makePosition();
    const marked = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [position],
      observations: [observation({ priceNative: 1_050, fees24hUsd: 999_999 })],
    });
    expect(marked.activeUpdates).toHaveLength(1);
    const active = marked.activeUpdates[0]!;
    expect(active.currentValueUsd).toBeGreaterThan(100);
    // Expected fees = 1% × $100k = $1000/day (raw fees24hUsd ignored).
    // share = (100/500k) × 5 = 0.001; one-minute accrual = 0.0006944.
    const expectedAccrual = FIXED_EXPECTED_FEES * 0.001 * (60_000 / 86_400_000);
    expect(active.cumulativeFeesUsd).toBeCloseTo(expectedAccrual, 10);
    expect(active.lastAccruedAt).toBe(OBSERVED_AT);

    for (const price of [1_400, 830]) {
      const oor = evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config: paperConfig(),
        positions: [makePosition({ cumulativeFeesUsd: 0.5 })],
        observations: [observation({ priceNative: price })],
      });
      expect(oor.activeUpdates).toHaveLength(1);
      expect(oor.activeUpdates[0]?.cumulativeFeesUsd).toBe(0.5);
      expect(Number.isFinite(oor.activeUpdates[0]?.currentValueUsd)).toBe(true);
    }
  });

  it("closes on take-profit and stop-loss with precedence and no same-cycle re-entry", () => {
    const existing = makePosition();
    const takeProfit = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ takeProfitPct: 0.02 }),
      positions: [existing],
      observations: [observation({ priceNative: 1_300 })],
      makePositionId: (pool) => `reentered-${pool}`,
    });
    expect(takeProfit.closed).toHaveLength(1);
    expect(takeProfit.closed[0]?.reason).toBe("take-profit");
    expect(takeProfit.closedPositions[0]?.closeReason).toBe("take-profit");
    expect(takeProfit.closed[0]?.realizedPnlUsd).toBeGreaterThan(0);
    expect(takeProfit.openedPositions).toEqual([]);

    const stopLoss = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [existing],
      observations: [observation({ priceNative: 700 })],
      makePositionId: (pool) => `reentered-${pool}`,
    });
    expect(stopLoss.closed).toHaveLength(1);
    expect(stopLoss.closed[0]?.reason).toBe("stop-loss");
    expect(stopLoss.closed[0]?.realizedPnlUsd).toBeLessThan(0);
    expect(stopLoss.openedPositions).toEqual([]);

    // Stop-loss wins over timebox when both conditions hold.
    const both = evaluateDlmmProPaperLane({
      now: OBSERVED_AT + 13 * 3_600_000,
      config: paperConfig(),
      positions: [makePosition({ openedAt: OBSERVED_AT - 13 * 3_600_000 })],
      observations: [observation({ priceNative: 700, observedAt: OBSERVED_AT })],
    });
    expect(both.closed[0]?.reason).toBe("stop-loss");
  });

  it("timebox-closes with missing observations and debits modeled close costs exactly once", () => {
    const openedAt = OBSERVED_AT - 13 * 3_600_000;
    const existing = makePosition({
      openedAt,
      lastAccruedAt: OBSERVED_AT - 60_000,
      currentValueUsd: 104,
      cumulativeFeesUsd: 1.5,
    });
    const timedOut = evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [existing],
      observations: [],
    });
    expect(timedOut.closed).toHaveLength(1);
    expect(timedOut.closed[0]?.reason).toBe("timebox");
    expect(timedOut.closedPositions[0]?.closedAt).toBe(OBSERVED_AT);
    expect(timedOut.openedPositions).toEqual([]);

    const expectedCosts = paperCloseCostsUsd({
      positionSizeUsd: 100,
      ageDays: (OBSERVED_AT - openedAt) / 86_400_000,
      cumulativeGrossFeesUsd: 1.5,
      ...CLMM_PAPER_CLOSE_COST_MODEL,
    });
    expect(expectedCosts).toBeGreaterThan(0);
    expect(timedOut.closed[0]?.closeCostsUsd).toBeCloseTo(expectedCosts, 10);
    expect(timedOut.closed[0]?.realizedPnlUsd).toBeCloseTo(104 + 1.5 - 100 - expectedCosts, 10);
    expect(timedOut.closedPositions[0]?.realizedPnlUsd).toBeCloseTo(
      timedOut.closed[0]?.realizedPnlUsd ?? Number.NaN,
      10,
    );
  });

  it("summarizes the isolated paper book", () => {
    const summary = summarizeDlmmProPaperBook([
      makePosition({ currentValueUsd: 105, cumulativeFeesUsd: 2 }),
      makePosition({
        positionId: "closed",
        currentValueUsd: 100,
        cumulativeFeesUsd: 5,
        closedAt: OBSERVED_AT,
        closeReason: "take-profit",
        realizedPnlUsd: 1.5,
      }),
    ]);
    expect(summary).toEqual({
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
