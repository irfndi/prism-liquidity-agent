import { describe, expect, it } from "vitest";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  dlmmProPaperConfigFrom,
  evaluateDlmmProPaperLane,
  summarizeDlmmProPaperBook,
  type DlmmProPaperConfig,
} from "../engine/dlmm-pro-paper-service.js";
import { paperCloseCostsUsd } from "../engine/fee-capture.js";
import type { DlmmProPoolObservation } from "../engine/services.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import type { FeeSchedule } from "../engine/pool-kind.js";
import { CLMM_PAPER_CLOSE_COST_MODEL } from "../engine/venues/clmm-paper-kernel.js";
import { defaultAppConfig } from "./helpers.js";

/**
 * Paper-vs-live audit incidents this suite pins:
 * - FRONTIER-SOL 15:08Z: live (single-sided SOL bid below market) earned $0
 *   fees while paper fabricated +$2.11 from an always-in-range straddle and a
 *   silent 5× concentration factor.
 * - TAPP-SOL: live lost ~16% on a dump; paper's two-sided mark/accrual booked
 *   fee income the live position never earned.
 * - $25 canary tickets paid ~0.005 SOL entry overhead live and $0 paper.
 *
 * Failure modes:
 * 1. A SOL-quoted paper entry opening at market instead of the live
 *    below-market single-sided-Y band (and therefore accruing fees out of
 *    range).
 * 2. A quote-only mark that reports IL above the band, misses the exact CLMM
 *    curve inside it, or fails to take the full X downside below it.
 * 3. Fee accrual from the decayed 24h print or a concentration multiplier
 *    instead of the stable windowed minimum at the flat TVL share.
 * 4. Ranking by the scheduled forecast when measured stable APR says otherwise.
 * 5. Entry overhead missing from realized PnL (or fabricated as negative).
 * 6. Blacklist/freeze-enabled-unverified pools entering paper when live refuses.
 * 7. Any change leaking into the shared two-sided Raydium/Orca behavior or
 *    making legacy SOL book rows unreadable.
 */

const NOW = Date.parse("2026-12-15T15:08:00Z");
const SOL_POOL = "DlmmProHonestySolPool1111111111111111111111";
const USDC_POOL = "DlmmProHonestyUsdcPool111111111111111111111";
const SECOND_SOL_POOL = "DlmmProHonestySecondPool1111111111111111111";
const THIRD_SOL_POOL = "DlmmProHonestyThirdPool11111111111111111111";
const MEME_MINT = "HonestyMemeMint111111111111111111111111111";
const OTHER_MINT = "HonestyOtherMint11111111111111111111111111";
const FIXED_SCHEDULE: FeeSchedule = { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 };
const HOLD_HORIZON_MS = 12 * 3_600_000;

// Below-market single-sided Y geometry for price 1, tick 0, spacing 4, ±15%
// (decimals 9/9): width 3,028 ticks placed below the last full step.
const MIRROR_LOWER_TICK = -3_032;
const MIRROR_UPPER_TICK = -4;
const MIRROR_LOWER_PRICE = 0.7384625855838971;
const MIRROR_UPPER_PRICE = 0.9996000999800037;

function solObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: SOL_POOL,
    pairName: "FRONTIER/SOL",
    tokenX: { mint: MEME_MINT, symbol: "FRONTIER", decimals: 9 },
    tokenY: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
    priceNative: 1,
    currentTick: 0,
    tickSpacing: 4,
    spacingBps: 4,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeSchedule: FIXED_SCHEDULE,
    activationTimeMs: NOW - 96 * 3_600_000,
    isActive: true,
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: 1,
    expectedAverageFeePct: 1,
    expectedFeeAprPct: (1_000 * 365 * 100) / 500_000,
    expectedFees24hUsd: 1_000,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 150,
    poolCreatedAtMs: NOW - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: NOW,
    holdHorizonMs: HOLD_HORIZON_MS,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
  };
}

function usdcObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return solObservation({
    poolAddress: USDC_POOL,
    pairName: "FRONTIER/USDC",
    tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    priceNative: 1_000,
    tokenYPriceUsd: 1,
    ...overrides,
  });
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
    stablecoinMints: new Set([USDC_MINT]),
    ...overrides,
  };
}

function mirrorPosition(
  overrides: Partial<DlmmProPaperPositionRecord> = {},
): DlmmProPaperPositionRecord {
  return {
    positionId: "dlmm-pro-paper-honesty-open",
    poolAddress: SOL_POOL,
    venue: "meteora-dlmm-pro",
    pairName: "FRONTIER/SOL",
    tokenXMint: MEME_MINT,
    tokenXSymbol: "FRONTIER",
    tokenXDecimals: 9,
    tokenYMint: SOL_MINT,
    tokenYSymbol: "SOL",
    tokenYDecimals: 9,
    entryPriceNative: 1,
    entryQuotePriceUsd: 150,
    entryTick: 0,
    lowerTick: MIRROR_LOWER_TICK,
    upperTick: MIRROR_UPPER_TICK,
    tickSpacing: 4,
    lowerPrice: MIRROR_LOWER_PRICE,
    upperPrice: MIRROR_UPPER_PRICE,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: (1_000 * 365 * 100) / 500_000,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 10_000,
    entryPoolAgeHours: 96,
    openedAt: NOW - 13 * 3_600_000,
    lastAccruedAt: NOW - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

function closeCostsFor(ageMs: number, feesUsd: number): number {
  return paperCloseCostsUsd({
    positionSizeUsd: 100,
    ageDays: ageMs / 86_400_000,
    cumulativeGrossFeesUsd: feesUsd,
    ...CLMM_PAPER_CLOSE_COST_MODEL,
  });
}

describe("DLMM Pro paper geometry mirrors the live entry shape", () => {
  it("opens a SOL-quoted pool as a below-market single-sided SOL bid, never a straddle", async () => {
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [solObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    const position = changes.openedPositions[0]!;
    expect(position.tokenYMint).toBe(SOL_MINT);
    expect(position.entryTick).toBe(0);
    expect(position.upperTick).toBe(MIRROR_UPPER_TICK);
    expect(position.lowerTick).toBe(MIRROR_LOWER_TICK);
    expect(position.upperTick).toBeLessThan(position.entryTick ?? 0);
    expect(position.lowerTick).toBeLessThan(position.upperTick ?? 0);
    // The whole band sits strictly below market: it starts OUT OF RANGE ABOVE.
    expect(position.upperPrice).toBeLessThan(position.entryPriceNative);
    expect(position.lowerPrice).toBeLessThan(position.upperPrice);
    expect(position.currentValueUsd).toBe(100);
    expect(position.cumulativeFeesUsd).toBe(0);
    expect(position.entryQuotePriceUsd).toBe(150);
  });

  it("keeps live's two-sided straddle for a non-SOL-quoted pool", async () => {
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [usdcObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    const position = changes.openedPositions[0]!;
    expect(position.entryPriceNative).toBe(1_000);
    expect(position.lowerPrice).toBe(850);
    expect(position.upperPrice).toBe(1_150);
    expect(position.entryPriceNative).toBeGreaterThanOrEqual(position.lowerPrice);
    expect(position.entryPriceNative).toBeLessThanOrEqual(position.upperPrice);
    expect(position.lowerTick).toBe(-1_628);
    expect(position.upperTick).toBe(1_400);
  });

  it("fails closed when the live below-market grid is impossible", async () => {
    const brokenObservations: ReadonlyArray<Partial<DlmmProPoolObservation>> = [
      { tickSpacing: null },
      { tickSpacing: 0 },
      { currentTick: null },
      { currentTick: 1.5 },
      { tokenX: { mint: MEME_MINT, symbol: "FRONTIER", decimals: null } },
      { tokenY: { mint: SOL_MINT, symbol: "SOL", decimals: null } },
    ];
    for (const broken of brokenObservations) {
      const changes = await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig(),
        positions: [],
        observations: [solObservation(broken)],
      });
      expect(changes.openedPositions).toEqual([]);
    }
  });
});

describe("FRONTIER-SOL 15:08Z: out-of-range above books $0 fees", () => {
  it("keeps the flat/rally mark at the deposit and accrues exactly zero", async () => {
    const position = (
      await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig({ maxOpenPositions: 1 }),
        positions: [],
        observations: [solObservation()],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    for (const priceNative of [MIRROR_UPPER_PRICE, 1, 1.05, 1.5]) {
      // Huge live fee prints cannot create income while the bid sits above its
      // band: the real position earns nothing until price dips into it.
      const marked = await evaluateDlmmProPaperLane({
        now: NOW + 60_000,
        config: paperConfig(),
        positions: [position],
        observations: [
          solObservation({
            priceNative,
            fees1hUsd: 1_000,
            fees4hUsd: 5_000,
            fees12hUsd: 20_000,
            fees24hUsd: 100_000,
            observedAt: NOW + 60_000,
          }),
        ],
      });
      expect(marked.activeUpdates).toHaveLength(1);
      const active = marked.activeUpdates[0]!;
      expect(active.cumulativeFeesUsd).toBe(0);
      expect(active.currentValueUsd).toBeCloseTo(100, 10);
      expect(active.currentValueUsd).toBeGreaterThanOrEqual(100);
    }
  });
});

describe("single-sided SOL mark: exact CLMM curve in range and below", () => {
  it("values a halfway dip with the exact curve and accrues at the flat share", async () => {
    const position = (
      await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig({ maxOpenPositions: 1 }),
        positions: [],
        observations: [solObservation()],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    const midPrice = (MIRROR_LOWER_PRICE + MIRROR_UPPER_PRICE) / 2;
    const liquidity = 1 / (Math.sqrt(MIRROR_UPPER_PRICE) - Math.sqrt(MIRROR_LOWER_PRICE));
    const x = liquidity * (1 / Math.sqrt(midPrice) - 1 / Math.sqrt(MIRROR_UPPER_PRICE));
    const y = liquidity * (Math.sqrt(midPrice) - Math.sqrt(MIRROR_LOWER_PRICE));
    const expectedValueUsd = 100 * (x * midPrice + y);

    const marked = await evaluateDlmmProPaperLane({
      now: NOW + 60_000,
      config: paperConfig(),
      positions: [position],
      observations: [
        solObservation({
          priceNative: midPrice,
          // Stable daily = min(1×24, 3×6, 10×2, 100) = 18 USD/day, not the
          // decayed 24h burst (100) and not the scheduled forecast (1,000).
          fees1hUsd: 1,
          fees4hUsd: 3,
          fees12hUsd: 10,
          fees24hUsd: 100,
          observedAt: NOW + 60_000,
        }),
      ],
    });
    expect(marked.activeUpdates).toHaveLength(1);
    const active = marked.activeUpdates[0]!;
    expect(active.currentValueUsd).toBeCloseTo(expectedValueUsd, 9);
    expect(active.currentValueUsd).toBeLessThan(100);
    // Flat 1× TVL share, one minute at the stable $18/day base.
    expect(active.cumulativeFeesUsd).toBeCloseTo(18 * (100 / 500_000) * (60_000 / 86_400_000), 12);
    // 5× concentration or the scheduled base would be orders of magnitude larger.
    expect(active.cumulativeFeesUsd).toBeLessThan(0.00001);
  });

  it("reproduces the TAPP-SOL dump: a full fill at the lower edge loses ~16% with costs", async () => {
    // At the lower edge the bid is 100% token X; the exact mark is
    // x(lower) × lower, not a fabricated fee credit.
    const liquidity = 1 / (Math.sqrt(MIRROR_UPPER_PRICE) - Math.sqrt(MIRROR_LOWER_PRICE));
    const x = liquidity * (1 / Math.sqrt(MIRROR_LOWER_PRICE) - 1 / Math.sqrt(MIRROR_UPPER_PRICE));
    const expectedValueUsd = 100 * x * MIRROR_LOWER_PRICE;

    const timedOut = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig(),
      positions: [mirrorPosition({ openedAt: NOW - 13 * 3_600_000 })],
      observations: [
        solObservation({
          priceNative: MIRROR_LOWER_PRICE,
          fees1hUsd: 0,
          fees24hUsd: 0,
          observedAt: NOW,
        }),
      ],
    });
    expect(timedOut.closed).toHaveLength(1);
    expect(timedOut.closed[0]?.reason).toBe("timebox");
    const closed = timedOut.closedPositions[0]!;
    expect(closed.currentValueUsd).toBeCloseTo(expectedValueUsd, 9);
    expect(closed.cumulativeFeesUsd).toBe(0);
    const expectedCosts = closeCostsFor(13 * 3_600_000, 0);
    expect(closed.realizedPnlUsd).toBeCloseTo(
      expectedValueUsd - 100 - expectedCosts - 0.005 * 150,
      10,
    );
    // ~14% curve loss + ~1% close costs + 0.75% entry overhead ≈ the live -16%.
    expect((closed.realizedPnlUsd ?? 0) / 100).toBeLessThan(-0.15);
    expect((closed.realizedPnlUsd ?? 0) / 100).toBeGreaterThan(-0.2);
  });

  it("takes the full X downside below the band and stop-losses, never fee income", async () => {
    const position = (
      await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig({ maxOpenPositions: 1 }),
        positions: [],
        observations: [solObservation()],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    const dump = MIRROR_LOWER_PRICE * 0.8;
    const liquidity = 1 / (Math.sqrt(MIRROR_UPPER_PRICE) - Math.sqrt(MIRROR_LOWER_PRICE));
    const x = liquidity * (1 / Math.sqrt(MIRROR_LOWER_PRICE) - 1 / Math.sqrt(MIRROR_UPPER_PRICE));
    const expectedValueUsd = 100 * x * dump;

    const changes = await evaluateDlmmProPaperLane({
      now: NOW + 60_000,
      config: paperConfig(),
      positions: [position],
      observations: [
        solObservation({
          priceNative: dump,
          fees1hUsd: 1_000,
          fees24hUsd: 10_000,
          observedAt: NOW + 60_000,
        }),
      ],
    });
    expect(changes.closed).toHaveLength(1);
    expect(changes.closed[0]?.reason).toBe("stop-loss");
    const closed = changes.closedPositions[0]!;
    expect(closed.currentValueUsd).toBeCloseTo(expectedValueUsd, 9);
    expect(closed.cumulativeFeesUsd).toBe(0);
    const expectedCosts = closeCostsFor(60_000, 0);
    expect(closed.realizedPnlUsd).toBeCloseTo(
      expectedValueUsd - 100 - expectedCosts - 0.005 * 150,
      10,
    );
    expect(closed.realizedPnlUsd).toBeLessThan(-30);
  });
});

describe("candidate ordering uses measured stable APR, not the forecast", () => {
  it("admits the higher measured-APR pool even when its scheduled APR is lower", async () => {
    // A: scheduled 2% × $100k = $2,000/day (146% APR) but only $24/day measured.
    // B: scheduled 1% × $100k = $1,000/day (73% APR) but $1,200/day measured.
    const forecastHeavy = solObservation({
      poolAddress: SOL_POOL,
      feeSchedule: { mode: "fixed", cliffFeePct: 2, floorFeePct: 2 },
      feePctNow: 2,
      expectedAverageFeePct: 2,
      expectedFees24hUsd: 2_000,
      expectedFeeAprPct: (2_000 * 365 * 100) / 500_000,
      fees1hUsd: 1,
      fees24hUsd: 50,
    });
    const measuredHeavy = solObservation({
      poolAddress: SECOND_SOL_POOL,
      pairName: "SECOND/SOL",
      feeSchedule: FIXED_SCHEDULE,
      feePctNow: 1,
      expectedAverageFeePct: 1,
      expectedFees24hUsd: 1_000,
      expectedFeeAprPct: (1_000 * 365 * 100) / 500_000,
      fees1hUsd: 50,
      fees24hUsd: 2_000,
    });
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [forecastHeavy, measuredHeavy],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    expect(changes.openedPositions[0]?.poolAddress).toBe(SECOND_SOL_POOL);
    // The admission floor still uses the scheduled expected APR (live parity).
    expect(changes.openedPositions[0]?.entryFeeAprPct).toBeCloseTo(
      (1_000 * 365 * 100) / 500_000,
      8,
    );
  });

  it("falls back to the scheduled APR only when no measured print is usable", async () => {
    const noPrintHighForecast = solObservation({
      poolAddress: SOL_POOL,
      feeSchedule: { mode: "fixed", cliffFeePct: 2, floorFeePct: 2 },
      feePctNow: 2,
      expectedAverageFeePct: 2,
      expectedFees24hUsd: 2_000,
      expectedFeeAprPct: (2_000 * 365 * 100) / 500_000,
      fees24hUsd: null,
      fees1hUsd: null,
      fees4hUsd: null,
      fees12hUsd: null,
    });
    const noPrintLowForecast = solObservation({
      poolAddress: THIRD_SOL_POOL,
      pairName: "THIRD/SOL",
      fees24hUsd: null,
      fees1hUsd: null,
      fees4hUsd: null,
      fees12hUsd: null,
    });
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [noPrintHighForecast, noPrintLowForecast],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    // No usable measured window → the scheduled forecast is the sort key.
    expect(changes.openedPositions[0]?.poolAddress).toBe(SOL_POOL);
  });
});

describe("token-safety parity with live", () => {
  it("refuses a blacklisted pool", async () => {
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig(),
      positions: [],
      observations: [
        usdcObservation({
          safety: {
            blacklisted: true,
            verifiedX: true,
            verifiedY: true,
            freezeDisabledX: true,
            freezeDisabledY: true,
          },
        }),
      ],
    });
    expect(changes.openedPositions).toEqual([]);
  });

  it("refuses a freeze-enabled leg the provider did not verify", async () => {
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig(),
      positions: [],
      observations: [
        usdcObservation({
          safety: {
            blacklisted: false,
            verifiedX: null,
            verifiedY: true,
            freezeDisabledX: false,
            freezeDisabledY: true,
          },
        }),
      ],
    });
    expect(changes.openedPositions).toEqual([]);
  });

  it("accepts a verified freeze-enabled leg and a freeze-disabled leg", async () => {
    for (const safety of [
      {
        blacklisted: false,
        verifiedX: true,
        verifiedY: true,
        freezeDisabledX: false,
        freezeDisabledY: true,
      },
      {
        blacklisted: false,
        verifiedX: null,
        verifiedY: null,
        freezeDisabledX: true,
        freezeDisabledY: true,
      },
    ] as const) {
      const changes = await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig({ maxOpenPositions: 1 }),
        positions: [],
        observations: [usdcObservation({ safety })],
        makePositionId: (pool) => `paper-${pool}`,
      });
      expect(changes.openedPositions).toHaveLength(1);
    }
  });

  it("exempts the SOL leg and the configured stablecoin allowlist", async () => {
    const sol = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [
        solObservation({
          safety: {
            blacklisted: false,
            verifiedX: null,
            verifiedY: null,
            freezeDisabledX: true,
            freezeDisabledY: false,
          },
        }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(sol.openedPositions).toHaveLength(1);

    const stablecoinPool = usdcObservation({
      poolAddress: THIRD_SOL_POOL,
      pairName: "USDC/OTHER",
      tokenX: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
      tokenY: { mint: OTHER_MINT, symbol: "OTHER", decimals: 6 },
      priceNative: 1,
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 1,
      safety: {
        blacklisted: false,
        verifiedX: null,
        verifiedY: null,
        freezeDisabledX: false,
        freezeDisabledY: true,
      },
    });
    const stable = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [stablecoinPool],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(stable.openedPositions).toHaveLength(1);
  });

  it("fails open on unknown safety metadata (live does the same)", async () => {
    const changes = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig({ maxOpenPositions: 1 }),
      positions: [],
      observations: [usdcObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
  });
});

describe("entry overhead is debited from realized PnL", () => {
  it("charges 0.005 SOL at the entry SOL price on a timebox close", async () => {
    const timedOut = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig(),
      positions: [mirrorPosition()],
      observations: [],
    });
    expect(timedOut.closed).toHaveLength(1);
    expect(timedOut.closed[0]?.reason).toBe("timebox");
    const ageMs = 13 * 3_600_000;
    const expectedCosts = closeCostsFor(ageMs, 0);
    const expectedOverhead = 0.005 * 150;
    expect(timedOut.closed[0]?.closeCostsUsd).toBeCloseTo(expectedCosts, 10);
    expect(timedOut.closed[0]?.realizedPnlUsd).toBeCloseTo(
      0 - expectedCosts - expectedOverhead,
      10,
    );
    expect(timedOut.closed[0]?.realizedPnlUsd).toBeLessThan(-expectedOverhead);
  });

  it("uses the finite $0.30 fallback when the entry SOL price is unknown", async () => {
    const timedOut = await evaluateDlmmProPaperLane({
      now: NOW,
      config: paperConfig(),
      positions: [mirrorPosition({ entryQuotePriceUsd: null })],
      observations: [],
    });
    const expectedCosts = closeCostsFor(13 * 3_600_000, 0);
    expect(timedOut.closed[0]?.realizedPnlUsd).toBeCloseTo(0 - expectedCosts - 0.3, 10);
  });

  it("keeps the paper book summary consistent: closed realized includes overhead", async () => {
    const closed = (
      await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig(),
        positions: [mirrorPosition({ cumulativeFeesUsd: 0.5 })],
        observations: [],
      })
    ).closedPositions[0]!;
    const summary = summarizeDlmmProPaperBook([closed]);
    expect(summary.realizedPnlUsd).toBeCloseTo(closed.realizedPnlUsd ?? Number.NaN, 10);
    expect(summary.closedPositions).toBe(1);
  });
});

describe("output-token fee collection: dumps pay Y, pumps pay X", () => {
  const HIGH_FEES = {
    tvlUsd: 1_000,
    fees1hUsd: 24_000,
    fees4hUsd: 24_000,
    fees12hUsd: 24_000,
    fees24hUsd: 24_000,
  } as const;

  it("books a dump's fee in quote cash and keeps the cushion on a further crash", async () => {
    const position = (
      await evaluateDlmmProPaperLane({
        now: NOW,
        config: paperConfig({ maxOpenPositions: 1, minTvlUsd: 0 }),
        positions: [],
        observations: [solObservation(HIGH_FEES)],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    expect(position).toBeDefined();
    const firstPrice = (MIRROR_LOWER_PRICE + MIRROR_UPPER_PRICE) / 2;
    const first = await evaluateDlmmProPaperLane({
      now: NOW + 60_000,
      config: paperConfig({ takeProfitPct: 0.5, stopLossPct: 0.5 }),
      positions: [position],
      observations: [
        solObservation({
          ...HIGH_FEES,
          collectFeeMode: 0,
          priceNative: firstPrice,
          observedAt: NOW + 60_000,
        }),
      ],
    });
    expect(first.activeUpdates).toHaveLength(1);
    const firstActive = first.activeUpdates[0]!;
    const feeCredit = firstActive.cumulativeFeesUsd;
    expect(feeCredit).toBeGreaterThan(0);

    // A further dump with zero fee flow: the X mark falls, but the fee is
    // quote cash (Y), so it must not be re-marked down with X.
    const secondPrice = MIRROR_LOWER_PRICE + (firstPrice - MIRROR_LOWER_PRICE) * 0.2;
    const second = await evaluateDlmmProPaperLane({
      now: NOW + 120_000,
      config: paperConfig({ takeProfitPct: 0.5, stopLossPct: 0.5 }),
      positions: [firstActive],
      observations: [
        solObservation({
          ...HIGH_FEES,
          collectFeeMode: 0,
          priceNative: secondPrice,
          fees1hUsd: 0,
          fees4hUsd: 0,
          fees12hUsd: 0,
          fees24hUsd: 0,
          observedAt: NOW + 120_000,
        }),
      ],
    });
    expect(second.activeUpdates).toHaveLength(1);
    const secondActive = second.activeUpdates[0]!;
    expect(secondActive.currentValueUsd).toBeLessThan(firstActive.currentValueUsd);
    expect(secondActive.cumulativeFeesUsd).toBeCloseTo(feeCredit, 12);
    // The fee cushion is the full quote-cash credit. An input-token (X)
    // counterfactual would have depreciated by the further price drop.
    const xFeeCounterfactual = feeCredit * (secondPrice / firstPrice);
    expect(secondActive.cumulativeFeesUsd).toBeGreaterThan(xFeeCounterfactual);
    expect(secondActive.currentValueUsd + secondActive.cumulativeFeesUsd).toBeGreaterThan(
      secondActive.currentValueUsd + xFeeCounterfactual,
    );
  });

  it("attributes a two-sided pump's fee to X and OnlyY pumps to Y", async () => {
    const legacy = mirrorPosition({
      positionId: "dlmm-pro-paper-legacy-pump",
      entryTick: 0,
      lowerTick: -1_628,
      upperTick: 1_400,
      lowerPrice: 0.85,
      upperPrice: 1.15,
      entryQuotePriceUsd: 1,
      openedAt: NOW - 60_000,
      lastAccruedAt: NOW - 60_000,
    });
    const pumpConfig = paperConfig({ takeProfitPct: 0.5, stopLossPct: 0.5 });
    const pumpObservation = (overrides: Partial<DlmmProPoolObservation> = {}) =>
      solObservation({
        ...HIGH_FEES,
        priceNative: 1.1,
        tokenXPriceUsd: 1,
        tokenYPriceUsd: 1,
        observedAt: NOW,
        ...overrides,
      });

    const outputToken = await evaluateDlmmProPaperLane({
      now: NOW,
      config: pumpConfig,
      positions: [legacy],
      observations: [pumpObservation({ collectFeeMode: 0 })],
    });
    expect(outputToken.activeUpdates).toHaveLength(1);
    expect(outputToken.activeUpdates[0]!.cumulativeFeesUsd).toBeGreaterThan(0);

    // The pump's fee is in X: an unpriceable X leg credits nothing.
    const unpricedX = await evaluateDlmmProPaperLane({
      now: NOW,
      config: pumpConfig,
      positions: [legacy],
      observations: [
        pumpObservation({ collectFeeMode: 0, tokenXPriceUsd: null, tokenYPriceUsd: 1 }),
      ],
    });
    expect(unpricedX.activeUpdates).toHaveLength(1);
    expect(unpricedX.activeUpdates[0]!.cumulativeFeesUsd).toBe(0);

    // OnlyY pays Y on the same pump, so an unpriced X leg is irrelevant.
    const onlyY = await evaluateDlmmProPaperLane({
      now: NOW,
      config: pumpConfig,
      positions: [legacy],
      observations: [
        pumpObservation({ collectFeeMode: 1, tokenXPriceUsd: null, tokenYPriceUsd: 1 }),
      ],
    });
    expect(onlyY.activeUpdates).toHaveLength(1);
    expect(onlyY.activeUpdates[0]!.cumulativeFeesUsd).toBeGreaterThan(0);
  });
});

describe("legacy rows and the shared Raydium/Orca model stay intact", () => {
  it("classifies a pre-change SOL-quoted straddle as legacy (shared mark, not mirror)", async () => {
    const legacy = mirrorPosition({
      positionId: "dlmm-pro-paper-legacy-straddle",
      entryTick: 0,
      lowerTick: -1_628,
      upperTick: 1_400,
      lowerPrice: 0.85,
      upperPrice: 1.15,
      openedAt: NOW - 60_000,
    });
    const marked = await evaluateDlmmProPaperLane({
      now: NOW + 60_000,
      config: paperConfig(),
      positions: [legacy],
      observations: [solObservation({ priceNative: 1.1, observedAt: NOW + 60_000 })],
    });
    expect(marked.activeUpdates).toHaveLength(1);
    // A two-sided in-range mark appreciates with price; a quote-only bid never exceeds deposit.
    expect(marked.activeUpdates[0]?.currentValueUsd).toBeGreaterThan(100);
    expect(marked.activeUpdates[0]?.currentValueUsd).toBeLessThan(110);
  });

  it("leaves the venue-neutral config mapping (no DLMM-specific state) unchanged", async () => {
    const base = defaultAppConfig({
      dlmmProPaperPortfolioUsd: 250,
      dlmmProPaperEntrySizeUsd: 25,
      dlmmProPaperMaxOpenPositions: 2,
    });
    const resolved = dlmmProPaperConfigFrom(base, 30_000);
    expect(resolved.portfolioUsd).toBe(250);
    expect(resolved.entrySizeUsd).toBe(25);
    expect(resolved.maxOpenPositions).toBe(2);
    expect(resolved.stablecoinMints).toBe(base.stablecoinMints);
    // Raydium/Orca do not use this config type; shared resolveClmmPaperConfig stays identical.
    expect(resolved.refreshIntervalMs).toBe(30_000);
    expect(resolved.holdHorizonMs).toBe(12 * 3_600_000);
  });
});
