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
import { CLMM_PAPER_CLOSE_COST_MODEL } from "../engine/venues/clmm-paper-kernel.js";
import type { FeeSchedule } from "../engine/pool-kind.js";
import { expectedAverageFeePctFromNow } from "../engine/venues/dlmm-pro-readonly.js";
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
  it("maps config fields and defaults the hold horizon to 12h", async () => {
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
      lossCooldownMs: 0,
      trailingTpActivationPct: 0,
      trailingTpDropPct: 0,
      holdHorizonMs: 6 * 3_600_000,
      stablecoinMints: base.stablecoinMints,
      maxPoolAgeHours: 0,
      solQuoteOnly: false,
      minVolume30mUsd: 0,
      minFeeTvl30mPct: 0,
      minFeeTvl1hPct: 0,
      minBaseFeePct: 0,
      requireLaunchpad: false,
      requireFeeScheduler: false,
      schedulerMeasuredFeeBasis: false,
    });
    const defaults = dlmmProPaperConfigFrom(defaultAppConfig(), 60_000);
    expect(defaults.holdHorizonMs).toBe(12 * 3_600_000);
    expect(defaults.portfolioUsd).toBe(1_000);
    expect(defaults.maxOpenPositions).toBe(3);
  });
});

describe("DLMM Pro paper admission", () => {
  it("enters a healthy active pool with scheduled fee APR and tick-aligned bounds", async () => {
    const changes = await evaluateDlmmProPaperLane({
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

  it("fails closed for unknown/unhealthy market and access states", async () => {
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
      { actionsDisabled: true },
      { actionsDisabled: null },
    ];
    for (const overrides of rejected) {
      const changes = await evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config: paperConfig(),
        positions: [],
        observations: [observation(overrides)],
      });
      expect(changes.openedPositions).toEqual([]);
    }
  });

  it("rejects a cliff-fee pool on expected average fee, never on a transient raw spike", async () => {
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
    const rejected = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [],
      observations: [cliffObservation],
    });
    expect(rejected.openedPositions).toEqual([]);

    // The same pool qualifies when the intended hold horizon is the single
    // cliff period (expected average 1% over 1h → 73% APR).
    const accepted = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ holdHorizonMs: 3_600_000 }),
      positions: [],
      observations: [cliffObservation],
    });
    expect(accepted.openedPositions).toHaveLength(1);
    expect(accepted.openedPositions[0]?.entryFeeAprPct).toBeCloseTo(FIXED_EXPECTED_APR, 8);
  });

  it("evaluates decaying scheduled fees at nowMs rather than the cached observation timestamp", async () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 1,
      periodSeconds: 10,
      decayPerPeriodPct: 1.5,
    };
    const cached = observation({
      feeSchedule: schedule,
      activationTimeMs: OBSERVED_AT,
      observedAt: OBSERVED_AT,
      // Stale fields produced at observation time (would pass the floor if trusted).
      expectedAverageFeePct: 6.25,
      expectedFees24hUsd: 6_250,
      expectedFeeAprPct: (6_250 * 365 * 100) / 500_000,
      feePctNow: 10,
    });
    const now = OBSERVED_AT + 30_000;
    const horizonMs = 60_000;
    const avgNow = expectedAverageFeePctFromNow(schedule, OBSERVED_AT, now, horizonMs);
    expect(avgNow).not.toBeNull();
    const expectedAprNow = (((avgNow ?? 0) / 100) * 100_000 * 365 * 100) / 500_000;
    expect(expectedAprNow).toBeLessThan(300);

    // At observation time the same cached observation clears the 300% APR floor.
    const atObservation = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ minFeeAprPct: 300, holdHorizonMs: horizonMs }),
      positions: [],
      observations: [cached],
    });
    expect(atObservation.openedPositions).toHaveLength(1);

    // 30s later the decaying schedule must be re-evaluated at nowMs: the
    // stale cached expected APR no longer qualifies.
    const atNow = await evaluateDlmmProPaperLane({
      now,
      config: paperConfig({ minFeeAprPct: 300, holdHorizonMs: horizonMs }),
      positions: [],
      observations: [cached],
    });
    expect(atNow.openedPositions).toEqual([]);

    // With a low floor it enters, and entry metadata carries the nowMs metrics.
    const opened = await evaluateDlmmProPaperLane({
      now,
      config: paperConfig({ minFeeAprPct: 5, holdHorizonMs: horizonMs }),
      positions: [],
      observations: [cached],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(opened.openedPositions).toHaveLength(1);
    expect(opened.openedPositions[0]?.entryFeeAprPct).toBeCloseTo(expectedAprNow, 8);
    // feePctNow at nowMs (30s elapsed, 3 periods, 5.5%) not observation's 10%.
    expect(opened.openedPositions[0]?.entryFeeRatePpm).toBe(55_000);
  });

  it("respects slots, virtual cash, duplicate observations, and non-finite config", async () => {
    const secondPool = "DlmmProPaperSecondPool111111111111111111111";
    const thirdPool = "DlmmProPaperThirdPool1111111111111111111111";
    const duplicate = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [],
      observations: [observation(), observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(duplicate.openedPositions).toHaveLength(1);

    const capped = await evaluateDlmmProPaperLane({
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
      const changes = await evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config,
        positions: [],
        observations: [observation()],
      });
      expect(changes.openedPositions).toEqual([]);
    }
  });
});

describe("DLMM Pro paper admission filters (opt-in)", () => {
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  const solQuoted = (overrides: Partial<DlmmProPoolObservation> = {}) =>
    observation({
      tokenX: { mint: MINT_X, symbol: "BONK", decimals: 6 },
      tokenY: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
      ...overrides,
    });
  const open = async (config: Partial<DlmmProPaperConfig>, obs: DlmmProPoolObservation) =>
    (
      await evaluateDlmmProPaperLane({
        now: OBSERVED_AT,
        config: paperConfig(config),
        positions: [],
        observations: [obs],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions;
  const youngBase = {
    poolCreatedAtMs: OBSERVED_AT - 2 * 3_600_000,
    activationTimeMs: OBSERVED_AT - 2 * 3_600_000,
    poolAgeHours: 2,
  } as const;

  it("keeps current behavior with every knob at its default-off value", async () => {
    const plain = observation();
    expect(await open({}, plain)).toHaveLength(1);
    expect(
      await open(
        {},
        observation({ poolAgeHours: 500, poolCreatedAtMs: OBSERVED_AT - 500 * 3_600_000 }),
      ),
    ).toHaveLength(1);
    expect(
      await open({}, observation({ volume30mUsd: null, feeTvlRatio30mPct: null })),
    ).toHaveLength(1);
  });

  it("rejects pools older than maxPoolAgeHours (and unknown age) when armed", async () => {
    expect(await open({ maxPoolAgeHours: 24 }, observation({ poolAgeHours: 96 }))).toEqual([]);
    expect(await open({ maxPoolAgeHours: 24 }, observation({ poolAgeHours: null }))).toEqual([]);
    expect(await open({ maxPoolAgeHours: 24 }, observation({ poolAgeHours: 24 }))).toHaveLength(1);
    expect(
      await open({ maxPoolAgeHours: 24, minPoolAgeHours: 0 }, observation(youngBase)),
    ).toHaveLength(1);
  });

  it("restricts admission to SOL-quoted pools when solQuoteOnly is armed", async () => {
    expect(await open({ solQuoteOnly: true }, observation())).toEqual([]);
    expect(await open({ solQuoteOnly: true }, solQuoted())).toHaveLength(1);
  });

  it("fails closed on unknown short-window volume and fee/TVL floors", async () => {
    const hot30m = observation({
      volume30mUsd: 25_000,
      feeTvlRatio30mPct: 12,
      feeTvlRatio1hPct: 8,
    });
    expect(await open({ minVolume30mUsd: 20_000 }, hot30m)).toHaveLength(1);
    expect(await open({ minVolume30mUsd: 20_000 }, observation({ volume30mUsd: 19_999 }))).toEqual(
      [],
    );
    expect(await open({ minVolume30mUsd: 20_000 }, observation())).toEqual([]);
    expect(await open({ minFeeTvl30mPct: 10 }, hot30m)).toHaveLength(1);
    expect(await open({ minFeeTvl30mPct: 10 }, observation({ feeTvlRatio30mPct: 9 }))).toEqual([]);
    expect(await open({ minFeeTvl30mPct: 10 }, observation())).toEqual([]);
    expect(await open({ minFeeTvl1hPct: 8 }, hot30m)).toHaveLength(1);
    expect(await open({ minFeeTvl1hPct: 8 }, observation({ feeTvlRatio1hPct: 7 }))).toEqual([]);
    expect(await open({ minFeeTvl1hPct: 8 }, observation())).toEqual([]);
  });

  it("detects launch provenance and fee-scheduler pools", async () => {
    expect(
      await open({ requireLaunchpad: true }, observation({ launchpad: "pump.fun" })),
    ).toHaveLength(1);
    expect(await open({ requireLaunchpad: true }, observation({ launchpad: null }))).toEqual([]);
    expect(await open({ requireLaunchpad: true }, observation({ launchpad: "  " }))).toEqual([]);
    expect(
      await open({ requireFeeScheduler: true }, observation({ hasFeeScheduler: true })),
    ).toHaveLength(1);
    expect(
      await open({ requireFeeScheduler: true }, observation({ hasFeeScheduler: false })),
    ).toEqual([]);
    expect(
      await open({ requireFeeScheduler: true }, observation({ hasFeeScheduler: null })),
    ).toEqual([]);
    expect(await open({ minBaseFeePct: 2 }, observation({ baseFeePct: 3 }))).toHaveLength(1);
    expect(await open({ minBaseFeePct: 2 }, observation({ baseFeePct: 1 }))).toEqual([]);
    expect(await open({ minBaseFeePct: 2 }, observation({ baseFeePct: null }))).toEqual([]);
  });

  it("admits fee-scheduler pools on measured fee/TVL only when the basis knob is armed", async () => {
    const schedulerPool = observation({
      feeSchedule: null,
      hasFeeScheduler: true,
      activationTimeMs: OBSERVED_AT - 2 * 3_600_000,
      poolCreatedAtMs: OBSERVED_AT - 2 * 3_600_000,
      poolAgeHours: 2,
      expectedAverageFeePct: null,
      expectedFees24hUsd: null,
      expectedFeeAprPct: null,
      feeTvlRatio30mPct: 1, // 1% fee/TVL per 30m → 17,520% APR measured
      feeTvlRatio1hPct: 2,
    });
    // Default: fail-closed on a scheduler pool with no exposed schedule.
    expect(await open({ minPoolAgeHours: 0 }, schedulerPool)).toEqual([]);
    const opened = await open(
      { minPoolAgeHours: 0, schedulerMeasuredFeeBasis: true, requireFeeScheduler: true },
      schedulerPool,
    );
    expect(opened).toHaveLength(1);
    expect(opened[0]?.entryFeeAprPct).toBeCloseTo(17_520, 6);
    // No measured window means no fee basis → still rejected.
    expect(
      await open(
        { minPoolAgeHours: 0, schedulerMeasuredFeeBasis: true },
        observation({ ...schedulerPool, feeTvlRatio30mPct: null, feeTvlRatio1hPct: null }),
      ),
    ).toEqual([]);
  });

  it("supports a sub-hour max hold timebox for quick launch trades", async () => {
    const existing = makePosition({
      openedAt: OBSERVED_AT - 50 * 60_000,
      lastAccruedAt: OBSERVED_AT - 60_000,
    });
    const stillOpen = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT - 10 * 60_000,
      config: paperConfig({ maxHoldMs: 45 * 60_000 }),
      positions: [existing],
      observations: [observation()],
    });
    expect(stillOpen.closed).toEqual([]);
    const timedOut = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig({ maxHoldMs: 45 * 60_000 }),
      positions: [existing],
      observations: [observation()],
    });
    expect(timedOut.closed[0]?.reason).toBe("timebox");
  });
});

describe("DLMM Pro paper lifecycle: marks, accrual, exits, costs", () => {
  it("marks in-range positions, accrues scheduled fee income, and stops accruing out of range", async () => {
    const position = makePosition();
    const marked = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [position],
      observations: [observation({ priceNative: 1_050, fees24hUsd: 999_999 })],
    });
    expect(marked.activeUpdates).toHaveLength(1);
    const active = marked.activeUpdates[0]!;
    expect(active.currentValueUsd).toBeGreaterThan(100);
    // Expected fees = 1% × $100k = $1000/day (raw fees24hUsd ignored for the
    // legacy two-sided row). DLMM Pro accrues the honest flat TVL share —
    // (100/500k) = 0.0002, no 5× concentration — for one minute.
    const expectedAccrual = FIXED_EXPECTED_FEES * (100 / 500_000) * (60_000 / 86_400_000);
    expect(active.cumulativeFeesUsd).toBeCloseTo(expectedAccrual, 10);
    expect(active.lastAccruedAt).toBe(OBSERVED_AT);

    for (const price of [1_400, 830]) {
      const oor = await evaluateDlmmProPaperLane({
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

  it("closes on take-profit and stop-loss with precedence and no same-cycle re-entry", async () => {
    const existing = makePosition();
    const takeProfit = await evaluateDlmmProPaperLane({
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

    const stopLoss = await evaluateDlmmProPaperLane({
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
    const both = await evaluateDlmmProPaperLane({
      now: OBSERVED_AT + 13 * 3_600_000,
      config: paperConfig(),
      positions: [makePosition({ openedAt: OBSERVED_AT - 13 * 3_600_000 })],
      observations: [observation({ priceNative: 700, observedAt: OBSERVED_AT })],
    });
    expect(both.closed[0]?.reason).toBe("stop-loss");
  });

  it("timebox-closes with missing observations and debits modeled close costs exactly once", async () => {
    const openedAt = OBSERVED_AT - 13 * 3_600_000;
    const existing = makePosition({
      openedAt,
      lastAccruedAt: OBSERVED_AT - 60_000,
      currentValueUsd: 104,
      cumulativeFeesUsd: 1.5,
    });
    const timedOut = await evaluateDlmmProPaperLane({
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
    // Live entry overhead (0.005 SOL): this row is not SOL-quoted, so the
    // paper lane applies the finite $0.30 fallback rather than a fake SOL price.
    const entryOverheadUsd = 0.3;
    expect(timedOut.closed[0]?.realizedPnlUsd).toBeCloseTo(
      104 + 1.5 - 100 - expectedCosts - entryOverheadUsd,
      10,
    );
    expect(timedOut.closedPositions[0]?.realizedPnlUsd).toBeCloseTo(
      timedOut.closed[0]?.realizedPnlUsd ?? Number.NaN,
      10,
    );
  });

  it("summarizes the isolated paper book", async () => {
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
