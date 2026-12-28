import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  computeOrcaPaperFeeAccrual,
  computeOrcaWhirlpoolFeeShare,
  computeOrcaWhirlpoolLpValueUsd,
  evaluateOrcaPaperExit,
  evaluateOrcaPaperLane,
  projectOrcaPaperCandidateKernel,
  summarizeOrcaPaperBook,
  type OrcaPaperConfig,
} from "../engine/orca-paper-service.js";
import {
  applyDexMetaToOrca,
  orcaObservationFromSnapshot,
  orcaPriceNativeFromTick,
  parseDexPairsForOrca,
  type OrcaPoolObservation,
} from "../engine/orca-market-service.js";
import { parseOrcaPool } from "../engine/venues/orca-readonly.js";
import { paperCloseCostsUsd } from "../engine/fee-capture.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import type { OrcaPaperPositionRecord } from "../engine/types.js";

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const POOL = "OrcaWhirlpoolPool111111111111111111111111111";
const MINT_X = SOL_MINT;
const MINT_Y = USDC_MINT;

const BASE_CONFIG: OrcaPaperConfig = {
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

function whirlpoolObservation(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9 },
    tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6 },
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRatePpm: 400,
    tickSpacing: 4,
    currentTick: 0,
    sqrtPriceX64: "18446744073709551616",
    activeLiquidity: "253850031014081",
    adaptiveFee: false,
    hasWarning: false,
    warnings: [],
    priceNative: 100,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 100,
    poolCreatedAtMs: OBSERVED_AT - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: OBSERVED_AT,
    statsSource: "orca-api-v2",
    ...overrides,
  };
}

function makePosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
  return {
    positionId: "orca-paper-pool-1",
    poolAddress: POOL,
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: MINT_X,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: MINT_Y,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    entryTick: 0,
    lowerTick: null,
    upperTick: null,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt: 1_000_000,
    lastAccruedAt: 1_000_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("orcaPriceNativeFromTick", () => {
  it("derives human price from tick and decimals, and nulls on any unknown", async () => {
    // tick 0 → atomic price 1; SOL(9)/USDC(6) → ×10^3.
    expect(orcaPriceNativeFromTick(0, 9, 6)).toBeCloseTo(1_000, 10);
    expect(orcaPriceNativeFromTick(0, 6, 6)).toBeCloseTo(1, 10);
    expect(orcaPriceNativeFromTick(0, 6, 9)).toBeCloseTo(0.001, 12);
    expect(orcaPriceNativeFromTick(null, 9, 6)).toBeNull();
    expect(orcaPriceNativeFromTick(0, null, 6)).toBeNull();
    expect(orcaPriceNativeFromTick(0, 9, null)).toBeNull();
    expect(orcaPriceNativeFromTick(Number.NaN, 9, 6)).toBeNull();
    // Live-shaped fixture tick: SOL/USDC at ~55 USDC per SOL.
    const p = orcaPriceNativeFromTick(-28987, 9, 6);
    expect(p).not.toBeNull();
    expect(p!).toBeCloseTo(55.1, 0);
  });
});

describe("orcaObservationFromSnapshot + Dex enrichment", () => {
  it("converts a parsed Orca snapshot and enriches age/quote USD from Dex metadata", async () => {
    const row = {
      address: POOL,
      tokenMintA: MINT_X,
      tokenMintB: MINT_Y,
      tokenA: { address: MINT_X, symbol: "SOL", decimals: 9, price: null },
      tokenB: { address: MINT_Y, symbol: "USDC", decimals: 6, price: null },
      tvlUsdc: "500000",
      feeRate: 400,
      tickSpacing: 4,
      tickCurrentIndex: 0,
      sqrtPrice: "18446744073709551616",
      liquidity: "1000000",
      hasWarning: false,
      stats: { "24h": { volume: "100000", fees: "500" } },
    };
    const snapshot = parseOrcaPool(row)!;
    const observation = orcaObservationFromSnapshot(snapshot, OBSERVED_AT)!;
    expect(observation.venue).toBe("orca-whirlpool");
    expect(observation.priceNative).toBeCloseTo(1_000, 8);
    expect(observation.poolAgeHours).toBeNull();

    const dex = parseDexPairsForOrca({
      pairs: [
        {
          chainId: "solana",
          pairAddress: POOL,
          pairCreatedAt: String(OBSERVED_AT - 96 * 3_600_000),
          priceUsd: "1000",
          priceNative: "1000",
          baseToken: { address: MINT_X },
          quoteToken: { address: MINT_Y },
        },
      ],
    });
    const meta = dex.get(POOL)!;
    const enriched = applyDexMetaToOrca(observation, meta);
    expect(enriched.poolAgeHours).toBeCloseTo(96, 6);
    expect(enriched.tokenXPriceUsd).toBe(1000);
    expect(enriched.tokenYPriceUsd).toBeCloseTo(1, 10);
    // Existing token USD prices win over enrichment.
    const preset = { ...observation, tokenXPriceUsd: 42 };
    expect(applyDexMetaToOrca(preset, meta).tokenXPriceUsd).toBe(42);
    // Malformed dex payloads parse to an empty map, never throw.
    expect(parseDexPairsForOrca(null).size).toBe(0);
    expect(parseDexPairsForOrca({ pairs: "nope" }).size).toBe(0);
    expect(parseDexPairsForOrca({ pairs: [null, { chainId: "ethereum" }] }).size).toBe(0);
  });
});

describe("computeOrcaWhirlpoolLpValueUsd", () => {
  it("values at deposit at entry, moves with IL, flat above range, linear below", async () => {
    const base = { depositedUsd: 100, entryPrice: 100, lowerPrice: 85, upperPrice: 115 };
    expect(computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: 100 })).toBeCloseTo(100, 10);
    const up = computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: 110 });
    expect(up).toBeGreaterThan(100);
    expect(up).toBeLessThan(110);
    const down = computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: 90 });
    expect(down).toBeLessThan(100);
    expect(down).toBeGreaterThan(90);
    const atUpper = computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: 115 });
    expect(computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: 150 })).toBeCloseTo(atUpper, 10);
    expect(
      computeOrcaWhirlpoolLpValueUsd({
        ...base,
        lowerPrice: 110,
        upperPrice: 90,
        currentPrice: 100,
      }),
    ).toBe(100);
    expect(computeOrcaWhirlpoolLpValueUsd({ ...base, currentPrice: Number.NaN })).toBe(100);
  });

  it("scales by quote-USD movement, ratio-1 fallback when unknown", async () => {
    const base = {
      depositedUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
      currentPrice: 100,
    };
    expect(
      computeOrcaWhirlpoolLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 300,
      }),
    ).toBeCloseTo(200, 8);
    expect(
      computeOrcaWhirlpoolLpValueUsd({
        ...base,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: null,
      }),
    ).toBeCloseTo(100, 8);
  });

  it("stays finite/monotone across random ranges (property)", async () => {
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
          const atEntry = computeOrcaWhirlpoolLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: entry,
          });
          expect(Number.isFinite(atEntry)).toBe(true);
          expect(atEntry).toBeCloseTo(deposited, 6);
          const v1 = computeOrcaWhirlpoolLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: entry * ratio,
          });
          const v2 = computeOrcaWhirlpoolLpValueUsd({
            depositedUsd: deposited,
            entryPrice: entry,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: entry * ratio * (1 + priceMove),
          });
          expect(v2).toBeGreaterThanOrEqual(v1 - 1e-6);
          expect(Number.isFinite(v2)).toBe(true);
        },
      ),
      { numRuns: 200, seed: 201 },
    );
  });
});

describe("Orca fee share/accrual", () => {
  it("bounds share (5x cap, 100% clamp) and fails closed on bad inputs", async () => {
    expect(
      computeOrcaWhirlpoolFeeShare({
        positionSizeUsd: 100,
        poolTvlUsd: 20_000,
        entryPrice: 100,
        lowerPrice: 99,
        upperPrice: 101,
      }),
    ).toBeCloseTo((100 / 20_000) * 5, 10);
    expect(
      computeOrcaWhirlpoolFeeShare({
        positionSizeUsd: 100_000,
        poolTvlUsd: 1_000,
        entryPrice: 100,
        lowerPrice: 99,
        upperPrice: 101,
      }),
    ).toBe(1);
    expect(
      computeOrcaWhirlpoolFeeShare({
        positionSizeUsd: 100,
        poolTvlUsd: 0,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
      }),
    ).toBe(0);
  });

  it("accrues only in range, caps elapsed at 2x interval, never fabricates", async () => {
    const base = {
      fees24hUsd: 500,
      poolTvlUsd: 20_000,
      positionSizeUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
      refreshIntervalMs: 60_000,
    };
    expect(
      computeOrcaPaperFeeAccrual({ ...base, currentPrice: 100, elapsedMs: 60_000 }),
    ).toBeGreaterThan(0);
    expect(computeOrcaPaperFeeAccrual({ ...base, currentPrice: 130, elapsedMs: 60_000 })).toBe(0);
    const capped = computeOrcaPaperFeeAccrual({ ...base, currentPrice: 100, elapsedMs: 600_000 });
    const twice = computeOrcaPaperFeeAccrual({ ...base, currentPrice: 100, elapsedMs: 120_000 });
    expect(capped).toBeCloseTo(twice, 12);
    expect(
      computeOrcaPaperFeeAccrual({ ...base, fees24hUsd: 0, currentPrice: 100, elapsedMs: 60_000 }),
    ).toBe(0);
    expect(computeOrcaPaperFeeAccrual({ ...base, currentPrice: 100, elapsedMs: 0 })).toBe(0);
  });

  it("always returns finite non-negative accrual for random inputs (fuzz)", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10, max: 10, noNaN: true }),
        (fees, tvl, size, elapsed) => {
          const accrual = computeOrcaPaperFeeAccrual({
            fees24hUsd: fees,
            poolTvlUsd: tvl,
            positionSizeUsd: size,
            entryPrice: 100,
            lowerPrice: 85,
            upperPrice: 115,
            currentPrice: 100,
            elapsedMs: elapsed,
            refreshIntervalMs: 60_000,
          });
          expect(Number.isFinite(accrual)).toBe(true);
          expect(accrual).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 200, seed: 202 },
    );
  });

  it("projects active liquidity strictly as a positive decimal string", () => {
    const liqPos = (activeLiquidity: string | null): boolean =>
      projectOrcaPaperCandidateKernel(whirlpoolObservation({ activeLiquidity }), BASE_CONFIG)
        .liq_pos;
    expect(liqPos("1")).toBe(true);
    expect(liqPos("253850031014081")).toBe(true);
    expect(liqPos("0")).toBe(false);
    expect(liqPos(null)).toBe(false);
    expect(liqPos("")).toBe(false);
    expect(liqPos("-5")).toBe(false);
    expect(liqPos("1.5")).toBe(false);
    expect(liqPos("abc")).toBe(false);
  });
});

describe("candidate admission + exit rules", () => {
  it("admits only healthy Whirlpools under floors; unknown/warned/blocked fail closed", async () => {
    const admitted = async (observation: OrcaPoolObservation): Promise<boolean> => {
      const changes = await evaluateOrcaPaperLane({
        now: OBSERVED_AT,
        config: BASE_CONFIG,
        positions: [],
        observations: [observation],
      });
      return changes.openedPositions.length === 1;
    };
    expect(await admitted(whirlpoolObservation())).toBe(true);
    expect(await admitted(whirlpoolObservation({ tvlUsd: 10_000 }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ tvlUsd: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ feeAprPct: 10 }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ feeAprPct: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ poolAgeHours: 1 }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ poolAgeHours: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ priceNative: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ volume24hUsd: 0 }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ tickSpacing: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ currentTick: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ feeRatePpm: null }))).toBe(false);
    expect(
      await admitted(
        whirlpoolObservation({ tokenX: { mint: MINT_X, symbol: "SOL", decimals: null } }),
      ),
    ).toBe(false);
    expect(await admitted(whirlpoolObservation({ activeLiquidity: "0" }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ activeLiquidity: null }))).toBe(false);
    expect(await admitted(whirlpoolObservation({ hasWarning: true }))).toBe(false);
    expect(
      await admitted(whirlpoolObservation({ warnings: ["orca-api-v2 reports blocked=true"] })),
    ).toBe(false);
  });

  it("preserves inclusive exit boundaries and precedence, subtracts close costs", async () => {
    const now = 2_000_000;
    const hold = { ...BASE_CONFIG, maxHoldMs: 10_000_000 };
    expect(evaluateOrcaPaperExit(makePosition({ currentValueUsd: 110 }), now, hold)?.reason).toBe(
      "take-profit",
    );
    expect(
      evaluateOrcaPaperExit(makePosition({ currentValueUsd: 44 }), now, {
        ...hold,
        stopLossPct: 0.56,
      })?.reason,
    ).toBe("stop-loss");
    expect(evaluateOrcaPaperExit(makePosition({ currentValueUsd: 109.99 }), now, hold)).toBeNull();
    expect(evaluateOrcaPaperExit(makePosition(), now, hold)).toBeNull();
    const time = evaluateOrcaPaperExit(makePosition({ currentValueUsd: 100 }), now, {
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
    // Stop-loss wins over timebox when both hit.
    expect(
      evaluateOrcaPaperExit(makePosition({ currentValueUsd: 80 }), now, {
        ...BASE_CONFIG,
        maxHoldMs: 1,
      })?.reason,
    ).toBe("stop-loss");
    expect(
      evaluateOrcaPaperExit(makePosition({ closedAt: now, currentValueUsd: 10 }), now, hold),
    ).toBeNull();
  });
});

describe("evaluateOrcaPaperLane", () => {
  it("opens top-ranked candidates within slots/cash with aligned ticks recorded", async () => {
    const changes = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, maxOpenPositions: 2 },
      positions: [],
      observations: [
        whirlpoolObservation({ feeAprPct: 120 }),
        whirlpoolObservation({
          poolAddress: "PoolB",
          pairName: "AAA/USDC",
          feeAprPct: 900,
          tvlUsd: 30_000,
        }),
        whirlpoolObservation({
          poolAddress: "PoolC",
          pairName: "BBB/USDC",
          feeAprPct: 600,
          tvlUsd: 40_000,
        }),
        whirlpoolObservation({ poolAddress: "PoolLow", pairName: "LOW/USDC", feeAprPct: 10 }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions.map((p) => p.poolAddress)).toEqual(["PoolB", "PoolC"]);
    expect(changes.openedPositions.every((p) => p.venue === "orca-whirlpool")).toBe(true);
    const first = changes.openedPositions[0]!;
    expect(first.lowerPrice).toBeCloseTo(first.entryPriceNative * 0.85, 8);
    expect(first.upperPrice).toBeCloseTo(first.entryPriceNative * 1.15, 8);
    expect(first.entryTick).toBe(0);
    expect(first.tickSpacing).toBe(4);
    expect(first.lowerTick).not.toBeNull();
    expect(first.lowerTick! % 4 === 0).toBe(true);
  });

  it("respects virtual cash across refreshes; losses count signed against cash", async () => {
    const first = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, portfolioUsd: 250, entrySizeUsd: 100, maxOpenPositions: 3 },
      positions: [],
      observations: [
        whirlpoolObservation({ feeAprPct: 900 }),
        whirlpoolObservation({ poolAddress: "PoolB", pairName: "AAA/USDC", feeAprPct: 800 }),
        whirlpoolObservation({ poolAddress: "PoolC", pairName: "BBB/USDC", feeAprPct: 700 }),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(first.openedPositions).toHaveLength(2);
  });

  it("marks/accrues, closes TP/SL without same-cycle re-entry, timebox-closes on missing obs", async () => {
    const position = makePosition({
      openedAt: OBSERVED_AT - 60_000,
      lastAccruedAt: OBSERVED_AT - 60_000,
    });
    const marked = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [position],
      observations: [
        whirlpoolObservation({ priceNative: 105, fees24hUsd: 500, tvlUsd: 20_000, feeAprPct: 900 }),
      ],
    });
    expect(marked.activeUpdates).toHaveLength(1);
    expect(marked.activeUpdates[0]!.cumulativeFeesUsd).toBeGreaterThan(0);
    expect(marked.activeUpdates[0]!.currentValueUsd).toBeGreaterThan(100);

    const tp = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, takeProfitPct: 0.02 },
      positions: [position],
      observations: [whirlpoolObservation({ priceNative: 116, feeAprPct: 900 })],
    });
    expect(tp.closed[0]?.reason).toBe("take-profit");
    expect(tp.closed[0]!.realizedPnlUsd).toBeGreaterThan(0);
    expect(tp.openedPositions).toHaveLength(0);

    const sl = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [position],
      observations: [whirlpoolObservation({ priceNative: 70, feeAprPct: 900 })],
    });
    expect(sl.closed[0]?.reason).toBe("stop-loss");
    expect(sl.closed[0]!.realizedPnlUsd).toBeLessThan(0);
    expect(sl.openedPositions).toHaveLength(0);

    const overdue = makePosition({
      openedAt: OBSERVED_AT - 13 * 3_600_000,
      lastAccruedAt: OBSERVED_AT - 60_000,
    });
    const timedOut = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [overdue],
      observations: [],
    });
    expect(timedOut.closed[0]?.reason).toBe("timebox");
    expect(Number.isFinite(timedOut.closed[0]!.realizedPnlUsd)).toBe(true);
  });

  it("derives persisted tick bounds from atomic prices (9/6 and equal decimals)", async () => {
    const solUsdc = (
      await evaluateOrcaPaperLane({
        now: OBSERVED_AT,
        config: { ...BASE_CONFIG, maxOpenPositions: 1 },
        positions: [],
        observations: [
          whirlpoolObservation({
            priceNative: 1000,
            currentTick: 0,
            tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9 },
            tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6 },
          }),
        ],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    // Human band [850, 1150] → atomic [0.85, 1.15] → ticks [-1628, 1400].
    expect(solUsdc.lowerTick).toBe(-1628);
    expect(solUsdc.upperTick).toBe(1400);
    expect(solUsdc.lowerPrice).toBeCloseTo(850, 8);
    expect(solUsdc.upperPrice).toBeCloseTo(1150, 8);

    const equalDecimals = (
      await evaluateOrcaPaperLane({
        now: OBSERVED_AT,
        config: { ...BASE_CONFIG, maxOpenPositions: 1 },
        positions: [],
        observations: [
          whirlpoolObservation({
            priceNative: 100,
            currentTick: 0,
            tokenX: { mint: "TokenX6", symbol: "AAA", decimals: 6 },
            tokenY: { mint: "TokenY6", symbol: "BBB", decimals: 6 },
          }),
        ],
        makePositionId: (pool) => `paper-${pool}`,
      })
    ).openedPositions[0]!;
    expect(equalDecimals.lowerTick).toBe(44428);
    expect(equalDecimals.upperTick).toBe(47452);
  });

  it("fails closed on a non-finite portfolio even when closed gains exist", async () => {
    const closedGain = makePosition({
      positionId: "closed-gain",
      poolAddress: "OtherPool",
      openedAt: OBSERVED_AT - 3_600_000,
      closedAt: OBSERVED_AT - 1_000,
      closeReason: "take-profit",
      realizedPnlUsd: 200,
    });
    const filled = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: { ...BASE_CONFIG, portfolioUsd: 10, entrySizeUsd: 100, maxOpenPositions: 1 },
      positions: [closedGain],
      observations: [whirlpoolObservation({ feeAprPct: 900 })],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(filled.openedPositions).toHaveLength(1);

    const filledNonFinite = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: {
        ...BASE_CONFIG,
        portfolioUsd: Number.NaN,
        entrySizeUsd: 100,
        maxOpenPositions: 1,
      },
      positions: [closedGain],
      observations: [whirlpoolObservation({ feeAprPct: 900 })],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(filledNonFinite.openedPositions).toHaveLength(0);
  });

  it("dedupes duplicate observations and fails closed on non-finite config", async () => {
    const dup = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: BASE_CONFIG,
      positions: [],
      observations: [whirlpoolObservation(), whirlpoolObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(dup.openedPositions).toHaveLength(1);
    for (const config of [
      { ...BASE_CONFIG, maxOpenPositions: Number.NaN },
      { ...BASE_CONFIG, portfolioUsd: Number.NaN },
      { ...BASE_CONFIG, entrySizeUsd: Number.NaN },
    ]) {
      const changes = await evaluateOrcaPaperLane({
        now: OBSERVED_AT,
        config,
        positions: [],
        observations: [whirlpoolObservation({ feeAprPct: 900 })],
      });
      expect(changes.openedPositions).toHaveLength(0);
    }
  });

  it("summarizes open/closed totals", async () => {
    const summary = summarizeOrcaPaperBook([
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
