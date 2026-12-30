import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  configWarnings,
  type AppConfig,
} from "../engine/config-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import type { OrcaPoolObservation } from "../engine/orca-market-service.js";
import {
  computeOrcaPaperFeeAccrual,
  computeOrcaWhirlpoolFeeShare,
  computeOrcaWhirlpoolLpValueUsd,
  evaluateOrcaPaperExit,
  evaluateOrcaPaperLane,
  summarizeOrcaPaperBook,
} from "../engine/orca-paper-service.js";
import {
  computeRaydiumClmmFeeShare,
  computeRaydiumClmmLpValueUsd,
  computeRaydiumPaperFeeAccrual,
  evaluateRaydiumPaperExit,
  evaluateRaydiumPaperLane,
  summarizeRaydiumPaperBook,
} from "../engine/raydium-paper-service.js";
import {
  alignedTickRangeForPriceBand,
  CLMM_PAPER_CLOSE_COST_MODEL,
  computeClmmFeeShare,
  computeClmmLpValueUsd,
  computeClmmPaperFeeAccrual,
  evaluateClmmPaperExit,
  finitePositive,
  isClmmPriceInRange,
  normalizeClmmPaperObservation,
  priceBandAround,
  resolveClmmPaperConfig,
  type ClmmPaperConfig,
} from "../engine/venues/clmm-paper-kernel.js";
import {
  assertVenueExecutionMode,
  getVenueSpec,
  isLiveExecutionSupported,
  listVenues,
  VENUE_IDS,
  VENUE_REGISTRY,
  VENUE_REGISTRY_VERSION,
  venueById,
} from "../engine/venue.js";
import { tickFromPrice } from "../engine/venue-math.js";
import { RBLX_SOL_CLMM_POOL } from "./fixtures/raydium.js";
import type { OrcaPaperPositionRecord, RaydiumPaperPositionRecord } from "../engine/types.js";

/**
 * Failure modes this suite exists to catch:
 * 1. Registry drift: a missing/extra venue, wrong program ID, or non-DLMM
 *    venue accidentally claiming live execution.
 * 2. Execution-mode bypass: assertVenueExecutionMode allowing live mode for a
 *    paper-only venue, or config validation letting RAYDIUM_LIVE_ENABLED=true
 *    survive into resolved config.
 * 3. CLMM kernel math: invalid inputs producing NaN/negative values, accrual
 *    outside the range or beyond the 2x refresh cap, exit precedence or
 *    realized-PnL conservation drift, tick alignment escaping spacing bounds.
 * 4. Raydium/Orca parity: identical normalized CLMM inputs producing
 *    different marks, fees, exits, or opened/closed book rows.
 */

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const PARITY_POOL = "ParityClmmPool1111111111111111111111111111";

const BASE_CONFIG: ClmmPaperConfig = {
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
  lossCooldownMs: 0,
  trailingTpActivationPct: 0,
  trailingTpDropPct: 0,
};

async function loadConfig(): Promise<AppConfig> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

function raydiumObservation(
  overrides: Partial<RaydiumPoolObservation> = {},
): RaydiumPoolObservation {
  const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, OBSERVED_AT);
  if (base === null) throw new Error("Raydium fixture must parse");
  return {
    ...base,
    venue: "raydium-clmm",
    poolAddress: PARITY_POOL,
    pairName: "SOL/USDC",
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRate: 0.0015,
    tickSpacing: 4,
    priceNative: 100,
    tokenAPriceUsd: 1,
    tokenBPriceUsd: 100,
    poolAgeHours: 96,
    ...overrides,
  };
}

function orcaObservation(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: PARITY_POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: "MintX", symbol: "SOL", decimals: 9 },
    tokenY: { mint: "MintY", symbol: "USDC", decimals: 6 },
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

function raydiumPosition(
  overrides: Partial<RaydiumPaperPositionRecord> = {},
): RaydiumPaperPositionRecord {
  return {
    positionId: "paper-parity",
    poolAddress: PARITY_POOL,
    venue: "raydium-clmm",
    pairName: "SOL/USDC",
    tokenAMint: "MintA",
    tokenASymbol: "X",
    tokenADecimals: 6,
    tokenBMint: "MintB",
    tokenBSymbol: "Y",
    tokenBDecimals: 9,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: OBSERVED_AT,
    lastAccruedAt: OBSERVED_AT,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

function orcaPosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
  return {
    positionId: "paper-parity",
    poolAddress: PARITY_POOL,
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: "MintX",
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: "MintY",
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
    openedAt: OBSERVED_AT,
    lastAccruedAt: OBSERVED_AT,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("venue protocol capabilities registry", () => {
  beforeEach(() => {
    clearConfigWarnings();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("registers exactly the four allowed venues with canonical program IDs", async () => {
    expect(VENUE_REGISTRY_VERSION).toBe(1);
    expect(VENUE_IDS).toEqual([
      "meteora-dlmm",
      "meteora-dlmm-pro",
      "raydium-clmm",
      "orca-whirlpool",
      "meteora-damm-v2",
    ]);
    expect(Object.keys(VENUE_REGISTRY).sort()).toEqual([...VENUE_IDS].sort());
    expect(listVenues()).toHaveLength(5);
    expect(listVenues().map((spec) => spec.id)).toEqual([...VENUE_IDS]);

    const programIds: Record<(typeof VENUE_IDS)[number], string> = {
      "meteora-dlmm": "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
      "meteora-dlmm-pro": "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
      "raydium-clmm": "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
      "orca-whirlpool": "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
      "meteora-damm-v2": "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
    };
    for (const id of VENUE_IDS) {
      const spec = VENUE_REGISTRY[id];
      expect(getVenueSpec(id)).toBe(spec);
      expect(spec.programId).toBe(programIds[id]);
      // Single source with the legacy 7-venue capability registry.
      expect(spec.programId).toBe(venueById(id).programId);
      expect(spec.supportsPaperExecution).toBe(true);
      expect(spec.dataSources.length).toBeGreaterThan(0);
      expect(Number.isFinite(spec.maxBinsOrTicksPerPosition)).toBe(true);
      expect(spec.maxBinsOrTicksPerPosition).toBeGreaterThanOrEqual(0);
      expect(spec.defaultMinRangeHalfWidthPct).toBeGreaterThanOrEqual(0);
      expect(spec.defaultMinRangeHalfWidthPct).toBeLessThan(1);
    }
    expect(VENUE_REGISTRY["meteora-dlmm"].liquidityModel).toBe("dlmm-bins");
    expect(VENUE_REGISTRY["meteora-dlmm-pro"].liquidityModel).toBe("clmm-ticks");
    expect(VENUE_REGISTRY["raydium-clmm"].liquidityModel).toBe("clmm-ticks");
    expect(VENUE_REGISTRY["orca-whirlpool"].liquidityModel).toBe("clmm-ticks");
    expect(VENUE_REGISTRY["meteora-damm-v2"].liquidityModel).toBe("cpmm-dynamic");
    const dlmmPro = VENUE_REGISTRY["meteora-dlmm-pro"];
    expect(dlmmPro.programId).toBe("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
    expect(dlmmPro.executionMode).toBe("paper-only");
    expect(dlmmPro.supportsLiveExecution).toBe(false);
    expect(dlmmPro.supportsPaperExecution).toBe(true);
    expect(dlmmPro.maxBinsOrTicksPerPosition).toBe(45);
    expect(dlmmPro.feeClaimModel).toBe("claimable-fees");
    expect(dlmmPro.dataSources).toContain("dlmm-pro-api");
    expect(dlmmPro.dataSources).toContain("solana-rpc");
    expect(dlmmPro.dataSources).not.toContain("meteora-datapi");
  });

  it("fails closed on unknown venue ids and specs only Meteora DLMM as live", async () => {
    expect(getVenueSpec("unknown-venue")).toBeNull();
    expect(getVenueSpec("")).toBeNull();
    expect(getVenueSpec(" raydium-clmm")).toBeNull();
    for (const id of VENUE_IDS) {
      expect(isLiveExecutionSupported(id)).toBe(id === "meteora-dlmm");
      expect(VENUE_REGISTRY[id].supportsLiveExecution).toBe(id === "meteora-dlmm");
      expect(VENUE_REGISTRY[id].executionMode).toBe(
        id === "meteora-dlmm" ? "live-and-paper" : "paper-only",
      );
      expect(VENUE_REGISTRY[id].supportsBinSlices).toBe(id === "meteora-dlmm");
      expect(VENUE_REGISTRY[id].supportsAutoCompound).toBe(id === "meteora-dlmm");
    }
    expect(isLiveExecutionSupported("meteora-dlmm-pro")).toBe(false);
    expect(isLiveExecutionSupported("unknown-venue")).toBe(false);
    expect(isLiveExecutionSupported("")).toBe(false);
    expect(VENUE_REGISTRY["raydium-clmm"].supportsActiveTickFeeEstimate).toBe(true);
    expect(VENUE_REGISTRY["orca-whirlpool"].supportsActiveTickFeeEstimate).toBe(true);
    expect(VENUE_REGISTRY["meteora-dlmm-pro"].supportsActiveTickFeeEstimate).toBe(true);
    expect(VENUE_REGISTRY["meteora-dlmm"].supportsActiveTickFeeEstimate).toBe(false);
    expect(VENUE_REGISTRY["meteora-damm-v2"].supportsActiveTickFeeEstimate).toBe(false);
  });

  it("assertVenueExecutionMode allows paper everywhere, live only on Meteora DLMM", async () => {
    for (const id of VENUE_IDS) {
      expect(assertVenueExecutionMode(id, true)).toBe(VENUE_REGISTRY[id]);
    }
    expect(assertVenueExecutionMode("meteora-dlmm", false)).toBe(VENUE_REGISTRY["meteora-dlmm"]);
    for (const id of [
      "meteora-dlmm-pro",
      "raydium-clmm",
      "orca-whirlpool",
      "meteora-damm-v2",
    ] as const) {
      expect(() => assertVenueExecutionMode(id, false)).toThrow(
        /paper-only.*live execution is disabled by construction/,
      );
    }
    expect(() => assertVenueExecutionMode("unknown-venue", true)).toThrow(/unknown venue/);
    expect(() => assertVenueExecutionMode("unknown-venue", false)).toThrow(/unknown venue/);
  });

  it("config validation forces RAYDIUM_LIVE_ENABLED off for the paper-only registry venue", async () => {
    vi.stubEnv("RAYDIUM_LIVE_ENABLED", "true");
    const cfg = await loadConfig();
    expect(cfg.raydiumLiveEnabled).toBe(false);
    expect(configWarnings).toContainEqual({
      name: "RAYDIUM_LIVE_ENABLED",
      raw: "true",
      applied: "false",
    });
  });
});

describe("shared CLMM paper kernel invariants", () => {
  it("normalizes pool observations fail-closed (invalid numbers -> null, never NaN)", async () => {
    const valid = normalizeClmmPaperObservation({
      poolAddress: "Pool1",
      priceNative: 100,
      tvlUsd: 0,
      fees24hUsd: 50,
      volume24hUsd: 10,
      feeAprPct: 0,
      poolAgeHours: 24,
      quotePriceUsd: 2,
    });
    expect(valid).toEqual({
      poolAddress: "Pool1",
      priceNative: 100,
      tvlUsd: 0,
      fees24hUsd: 50,
      volume24hUsd: 10,
      feeAprPct: 0,
      poolAgeHours: 24,
      quotePriceUsd: 2,
    });
    const invalid = normalizeClmmPaperObservation({
      poolAddress: "Pool2",
      priceNative: Number.NaN,
      tvlUsd: -1,
      fees24hUsd: Number.POSITIVE_INFINITY,
      volume24hUsd: Number.NaN,
      feeAprPct: Number.NaN,
      poolAgeHours: -5,
      quotePriceUsd: 0,
    });
    expect(invalid).toEqual({
      poolAddress: "Pool2",
      priceNative: null,
      tvlUsd: null,
      fees24hUsd: null,
      volume24hUsd: null,
      feeAprPct: null,
      poolAgeHours: null,
      quotePriceUsd: null,
    });
  });

  it("rejects unknown/unsafe floor inputs via the clmm-paper admission kernel", async () => {
    const admitted = async (observation: RaydiumPoolObservation): Promise<boolean> => {
      const changes = await evaluateRaydiumPaperLane({
        now: OBSERVED_AT,
        config: BASE_CONFIG,
        positions: [],
        observations: [observation],
      });
      return changes.openedPositions.length === 1;
    };
    expect(await admitted(raydiumObservation())).toBe(true);
    for (const broken of [
      raydiumObservation({ tvlUsd: Number.NaN }),
      raydiumObservation({ tvlUsd: 19_999 }),
      raydiumObservation({ volume24hUsd: Number.NaN }),
      raydiumObservation({ volume24hUsd: 0 }),
      raydiumObservation({ feeAprPct: Number.NaN }),
      raydiumObservation({ feeAprPct: 49 }),
      raydiumObservation({ poolAgeHours: Number.NaN }),
      raydiumObservation({ poolAgeHours: 23 }),
    ]) {
      expect(await admitted(broken)).toBe(false);
    }
  });

  it("builds valid price bands and spacing-aligned tick ranges (tick geometry)", async () => {
    const band = priceBandAround(100, 0.15);
    expect(band).not.toBeNull();
    expect(band?.lowerPrice).toBeCloseTo(85, 10);
    expect(band?.upperPrice).toBeCloseTo(115, 10);
    expect(priceBandAround(100, 0)).toBeNull();
    expect(priceBandAround(100, 1)).toBeNull();
    expect(priceBandAround(Number.NaN, 0.15)).toBeNull();
    expect(priceBandAround(-5, 0.15)).toBeNull();

    const solUsdc = alignedTickRangeForPriceBand({
      lowerPrice: 850,
      upperPrice: 1150,
      tickSpacing: 4,
      decimalsX: 9,
      decimalsY: 6,
    });
    expect(solUsdc).toEqual({ lowerTick: -1628, upperTick: 1400 });
    const equalDecimals = alignedTickRangeForPriceBand({
      lowerPrice: 85,
      upperPrice: 115,
      tickSpacing: 4,
      decimalsX: 6,
      decimalsY: 6,
    });
    expect(equalDecimals).toEqual({ lowerTick: 44428, upperTick: 47452 });
    expect(
      alignedTickRangeForPriceBand({
        lowerPrice: 85,
        upperPrice: 115,
        tickSpacing: 0,
        decimalsX: 6,
        decimalsY: 6,
      }),
    ).toBeNull();
    expect(
      alignedTickRangeForPriceBand({
        lowerPrice: 85,
        upperPrice: 115,
        tickSpacing: 4,
        decimalsX: null,
        decimalsY: 6,
      }),
    ).toBeNull();

    // Property: aligned bounds are spacing multiples and enclose the raw ticks.
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1_000_000, noNaN: true }),
        fc.double({ min: 0.01, max: 0.9, noNaN: true }),
        fc.integer({ min: 1, max: 64 }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        (price, halfWidth, tickSpacing, decimalsX, decimalsY) => {
          const band = priceBandAround(price, halfWidth);
          expect(band).not.toBeNull();
          if (band === null) return;
          const aligned = alignedTickRangeForPriceBand({
            ...band,
            tickSpacing,
            decimalsX,
            decimalsY,
          });
          expect(aligned).not.toBeNull();
          if (aligned === null) return;
          expect(Math.abs(aligned.lowerTick % tickSpacing)).toBe(0);
          expect(Math.abs(aligned.upperTick % tickSpacing)).toBe(0);
          expect(aligned.upperTick).toBeGreaterThan(aligned.lowerTick);
          const atomicScale = 10 ** (decimalsX - decimalsY);
          const rawLower = tickFromPrice(band.lowerPrice / atomicScale);
          const rawUpper = tickFromPrice(band.upperPrice / atomicScale);
          expect(rawLower).not.toBeNull();
          expect(rawUpper).not.toBeNull();
          if (rawLower === null || rawUpper === null) return;
          expect(aligned.lowerTick).toBeLessThanOrEqual(rawLower);
          expect(aligned.upperTick).toBeGreaterThanOrEqual(rawUpper);
        },
      ),
      { numRuns: 150, seed: 301 },
    );
  });

  it("checks inclusive price-in-range boundaries", async () => {
    expect(isClmmPriceInRange(100, 85, 115)).toBe(true);
    expect(isClmmPriceInRange(85, 85, 115)).toBe(true);
    expect(isClmmPriceInRange(115, 85, 115)).toBe(true);
    expect(isClmmPriceInRange(84.99, 85, 115)).toBe(false);
    expect(isClmmPriceInRange(115.01, 85, 115)).toBe(false);
    expect(isClmmPriceInRange(Number.NaN, 85, 115)).toBe(false);
    expect(isClmmPriceInRange(100, 115, 85)).toBe(false);
  });

  it("conserves entry mark, IL monotonicity, and quote-USD scaling", async () => {
    const base = { depositedUsd: 100, entryPrice: 100, lowerPrice: 85, upperPrice: 115 };
    expect(computeClmmLpValueUsd({ ...base, currentPrice: 100 })).toBeCloseTo(100, 10);
    const up = computeClmmLpValueUsd({ ...base, currentPrice: 110 });
    expect(up).toBeGreaterThan(100);
    expect(up).toBeLessThan(110);
    const down = computeClmmLpValueUsd({ ...base, currentPrice: 90 });
    expect(down).toBeLessThan(100);
    expect(down).toBeGreaterThan(90);
    expect(
      computeClmmLpValueUsd({
        ...base,
        currentPrice: 100,
        entryQuotePriceUsd: 150,
        currentQuotePriceUsd: 300,
      }),
    ).toBeCloseTo(200, 10);
    // Invalid inputs must never produce NaN/negative.
    for (const invalid of [
      { ...base, currentPrice: Number.NaN },
      { ...base, currentPrice: Number.POSITIVE_INFINITY },
      { ...base, lowerPrice: 110, upperPrice: 90, currentPrice: 100 },
      { ...base, depositedUsd: -10, currentPrice: 100 },
    ]) {
      const value = computeClmmLpValueUsd(invalid);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1_000_000, noNaN: true }),
        fc.double({ min: 0.01, max: 0.9, noNaN: true }),
        fc.double({ min: 0.001, max: 10, noNaN: true }),
        (deposited, halfWidth, priceMove) => {
          const lower = 100 * (1 - halfWidth);
          const upper = 100 * (1 + halfWidth);
          const atEntry = computeClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: 100,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: 100,
          });
          expect(atEntry).toBeCloseTo(deposited, 6);
          const v1 = computeClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: 100,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: 50,
          });
          const v2 = computeClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice: 100,
            lowerPrice: lower,
            upperPrice: upper,
            currentPrice: 50 * (1 + priceMove),
          });
          expect(Number.isFinite(v1)).toBe(true);
          expect(Number.isFinite(v2)).toBe(true);
          expect(v2).toBeGreaterThanOrEqual(v1 - 1e-6);
        },
      ),
      { numRuns: 200, seed: 302 },
    );
  });

  it("bounds fee share and accrues only in range with the 2x elapsed cap", async () => {
    const narrow = computeClmmFeeShare({
      positionSizeUsd: 100,
      poolTvlUsd: 20_000,
      entryPrice: 100,
      lowerPrice: 99,
      upperPrice: 101,
    });
    expect(narrow).toBeCloseTo((100 / 20_000) * 5, 10);
    expect(
      computeClmmFeeShare({
        positionSizeUsd: 100_000,
        poolTvlUsd: 1_000,
        entryPrice: 100,
        lowerPrice: 99,
        upperPrice: 101,
      }),
    ).toBe(1);
    expect(
      computeClmmFeeShare({
        positionSizeUsd: 100,
        poolTvlUsd: 0,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
      }),
    ).toBe(0);

    const accrualBase = {
      fees24hUsd: 500,
      poolTvlUsd: 20_000,
      positionSizeUsd: 100,
      entryPrice: 100,
      lowerPrice: 85,
      upperPrice: 115,
      refreshIntervalMs: 60_000,
    };
    expect(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 60_000 }),
    ).toBeGreaterThan(0);
    expect(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 116, elapsedMs: 60_000 }),
    ).toBe(0);
    expect(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 84, elapsedMs: 60_000 }),
    ).toBe(0);
    expect(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 600_000 }),
    ).toBeCloseTo(
      computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 120_000 }),
      12,
    );
    expect(computeClmmPaperFeeAccrual({ ...accrualBase, currentPrice: 100, elapsedMs: 0 })).toBe(0);
    await fc.assert(
      fc.property(
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -10, max: 10, noNaN: true }),
        (fees, tvl, size, elapsed) => {
          const accrual = computeClmmPaperFeeAccrual({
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
      { numRuns: 200, seed: 303 },
    );
  });

  it("preserves exit precedence and realistic realized-PnL conservation", async () => {
    const now = 2_000_000;
    const hold = { ...BASE_CONFIG, maxHoldMs: 10_000_000 };
    const pos = raydiumPosition({ openedAt: 1_000_000, lastAccruedAt: 1_000_000 });
    expect(evaluateClmmPaperExit(pos, now, hold)).toBeNull();
    expect(evaluateClmmPaperExit({ ...pos, currentValueUsd: 80 }, now, hold)?.reason).toBe(
      "stop-loss",
    );
    expect(evaluateClmmPaperExit({ ...pos, currentValueUsd: 112 }, now, hold)?.reason).toBe(
      "take-profit",
    );
    const timed = evaluateClmmPaperExit(pos, now, { ...BASE_CONFIG, maxHoldMs: 500_000 });
    expect(timed?.reason).toBe("timebox");
    expect(timed).not.toBeNull();
    if (timed === null) return;
    expect(timed.realizedPnlUsd).toBeCloseTo(0 - timed.closeCostsUsd, 10);

    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 100_000, noNaN: true }),
        fc.double({ min: 0, max: 1_000_000, noNaN: true }),
        fc.double({ min: 0, max: 100_000, noNaN: true }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.double({ min: 1, max: 50_000_000, noNaN: true }),
        (deposited, value, fees, tp, sl, holdMs) => {
          const position = orcaPosition({
            depositedUsd: deposited,
            currentValueUsd: value,
            cumulativeFeesUsd: fees,
            openedAt: 1_000_000,
          });
          const decision = evaluateClmmPaperExit(position, 2_000_000, {
            ...BASE_CONFIG,
            takeProfitPct: tp,
            stopLossPct: sl,
            maxHoldMs: holdMs,
          });
          if (decision === null) return;
          const net = Math.max(0, value) + Math.max(0, fees) - deposited;
          expect(decision.realizedPnlUsd).toBeCloseTo(net - decision.closeCostsUsd, 8);
          expect(decision.closeCostsUsd).toBeGreaterThanOrEqual(0);
          expect(CLMM_PAPER_CLOSE_COST_MODEL.txCostUsd).toBeGreaterThan(0);
        },
      ),
      { numRuns: 100, seed: 304 },
    );
  });

  it("resolves config defaults and fails closed on non-finite values", async () => {
    const resolved = resolveClmmPaperConfig({ refreshIntervalMs: 60_000 });
    expect(resolved).toEqual(BASE_CONFIG);
    expect(finitePositive(Number.NaN)).toBe(false);
    expect(
      computeClmmLpValueUsd({
        depositedUsd: Number.NaN,
        entryPrice: 100,
        lowerPrice: 85,
        upperPrice: 115,
        currentPrice: 100,
      }),
    ).toBe(0);
  });
});

describe("Raydium CLMM and Orca Whirlpool paper-lane parity", () => {
  it("produces identical pure mark/fee/exit outputs on identical normalized inputs", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 100_000, noNaN: true }),
        fc.double({ min: 0.01, max: 0.9, noNaN: true }),
        fc.double({ min: 0.05, max: 5, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: 0, max: 1_000_000, noNaN: true }),
        fc.double({ min: 1, max: 1_000_000, noNaN: true }),
        fc.double({ min: 1, max: 600_000, noNaN: true }),
        (deposited, halfWidth, ratio, quoteMove, fees24h, tvl, elapsed) => {
          const entryPrice = 100;
          const lowerPrice = entryPrice * (1 - halfWidth);
          const upperPrice = entryPrice * (1 + halfWidth);
          const currentPrice = entryPrice * ratio;

          const rayMark = computeRaydiumClmmLpValueUsd({
            depositedUsd: deposited,
            entryPrice,
            lowerPrice,
            upperPrice,
            currentPrice,
            entryQuotePriceUsd: 10,
            currentQuotePriceUsd: 10 * quoteMove,
          });
          const orcaMark = computeOrcaWhirlpoolLpValueUsd({
            depositedUsd: deposited,
            entryPrice,
            lowerPrice,
            upperPrice,
            currentPrice,
            entryQuotePriceUsd: 10,
            currentQuotePriceUsd: 10 * quoteMove,
          });
          expect(orcaMark).toBe(rayMark);

          const rayShare = computeRaydiumClmmFeeShare({
            positionSizeUsd: deposited,
            poolTvlUsd: tvl,
            entryPrice,
            lowerPrice,
            upperPrice,
          });
          const orcaShare = computeOrcaWhirlpoolFeeShare({
            positionSizeUsd: deposited,
            poolTvlUsd: tvl,
            entryPrice,
            lowerPrice,
            upperPrice,
          });
          expect(orcaShare).toBe(rayShare);

          const accrualParams = {
            fees24hUsd: fees24h,
            poolTvlUsd: tvl,
            positionSizeUsd: deposited,
            entryPrice,
            lowerPrice,
            upperPrice,
            currentPrice,
            elapsedMs: elapsed,
            refreshIntervalMs: 60_000,
          };
          expect(computeOrcaPaperFeeAccrual(accrualParams)).toBe(
            computeRaydiumPaperFeeAccrual(accrualParams),
          );
        },
      ),
      { numRuns: 200, seed: 305 },
    );

    const now = OBSERVED_AT + 60_000;
    for (const currentValueUsd of [80, 100, 112]) {
      const ray = evaluateRaydiumPaperExit(
        raydiumPosition({ currentValueUsd, openedAt: OBSERVED_AT }),
        now,
        BASE_CONFIG,
      );
      const orca = evaluateOrcaPaperExit(
        orcaPosition({ currentValueUsd, openedAt: OBSERVED_AT }),
        now,
        BASE_CONFIG,
      );
      expect(orca).toEqual(ray);
    }
  });

  it("matches marks, accruals, exits, and new entries on identical observations", async () => {
    const now = OBSERVED_AT + 60_000;
    const rayPosition = raydiumPosition({
      openedAt: OBSERVED_AT,
      lastAccruedAt: OBSERVED_AT,
    });
    const orcaPos = orcaPosition({ openedAt: OBSERVED_AT, lastAccruedAt: OBSERVED_AT });
    const rayAdmitted =
      (
        await evaluateRaydiumPaperLane({
          now: OBSERVED_AT,
          config: BASE_CONFIG,
          positions: [],
          observations: [
            raydiumObservation({
              priceNative: 105,
              fees24hUsd: 750,
              tvlUsd: 250_000,
              feeAprPct: 900,
              tokenBPriceUsd: 200,
            }),
          ],
        })
      ).openedPositions.length === 1;
    const orcaAdmitted =
      (
        await evaluateOrcaPaperLane({
          now: OBSERVED_AT,
          config: BASE_CONFIG,
          positions: [],
          observations: [
            orcaObservation({
              priceNative: 105,
              fees24hUsd: 750,
              tvlUsd: 250_000,
              feeAprPct: 900,
              tokenYPriceUsd: 200,
            }),
          ],
        })
      ).openedPositions.length === 1;
    expect(rayAdmitted).toBe(orcaAdmitted);

    const rayChanges = await evaluateRaydiumPaperLane({
      now,
      config: BASE_CONFIG,
      positions: [rayPosition],
      observations: [
        raydiumObservation({
          priceNative: 105,
          fees24hUsd: 750,
          tvlUsd: 250_000,
          feeAprPct: 900,
          tokenBPriceUsd: 200,
        }),
        raydiumObservation({ poolAddress: "PoolB", pairName: "AAA/USDC", feeAprPct: 950 }),
      ],
    });
    const orcaChanges = await evaluateOrcaPaperLane({
      now,
      config: BASE_CONFIG,
      positions: [orcaPos],
      observations: [
        orcaObservation({
          priceNative: 105,
          fees24hUsd: 750,
          tvlUsd: 250_000,
          feeAprPct: 900,
          tokenYPriceUsd: 200,
        }),
        orcaObservation({ poolAddress: "PoolB", pairName: "AAA/USDC", feeAprPct: 950 }),
      ],
    });

    expect(rayChanges.activeUpdates).toHaveLength(1);
    expect(orcaChanges.activeUpdates).toHaveLength(1);
    const rayActive = rayChanges.activeUpdates[0]!;
    const orcaActive = orcaChanges.activeUpdates[0]!;
    expect(orcaActive.currentValueUsd).toBeCloseTo(rayActive.currentValueUsd, 10);
    expect(orcaActive.cumulativeFeesUsd).toBeCloseTo(rayActive.cumulativeFeesUsd, 10);
    expect(orcaActive.lastAccruedAt).toBe(rayActive.lastAccruedAt);
    expect(orcaActive.currentValueUsd).toBeGreaterThan(100);
    expect(orcaActive.cumulativeFeesUsd).toBeGreaterThan(0);

    expect(orcaChanges.openedPositions.map((p) => p.poolAddress)).toEqual(
      rayChanges.openedPositions.map((p) => p.poolAddress),
    );
    expect(rayChanges.openedPositions).toHaveLength(1);
    const rayOpened = rayChanges.openedPositions[0]!;
    const orcaOpened = orcaChanges.openedPositions[0]!;
    expect(orcaOpened.poolAddress).toBe(rayOpened.poolAddress);
    expect(orcaOpened.lowerPrice).toBeCloseTo(rayOpened.lowerPrice, 10);
    expect(orcaOpened.upperPrice).toBeCloseTo(rayOpened.upperPrice, 10);
    expect(orcaOpened.entryPriceNative).toBe(rayOpened.entryPriceNative);
    expect(orcaOpened.entryQuotePriceUsd).toBe(rayOpened.entryQuotePriceUsd);
    expect(orcaOpened.depositedUsd).toBe(rayOpened.depositedUsd);
  });

  it("matches close outcomes for take-profit, stop-loss, and stale timebox", async () => {
    const cases = [
      { label: "take-profit", price: 130, observations: true },
      { label: "stop-loss", price: 70, observations: true },
      { label: "stale-timebox", price: 100, observations: false },
    ] as const;
    for (const testCase of cases) {
      const openedAt = OBSERVED_AT - 13 * 3_600_000;
      const now = OBSERVED_AT;
      const config = { ...BASE_CONFIG, takeProfitPct: 0.02 };
      const rayPosition = raydiumPosition({
        openedAt,
        lastAccruedAt: OBSERVED_AT - 60_000,
      });
      const orcaPos = orcaPosition({
        openedAt,
        lastAccruedAt: OBSERVED_AT - 60_000,
      });
      const rayChanges = await evaluateRaydiumPaperLane({
        now,
        config,
        positions: [rayPosition],
        observations: testCase.observations
          ? [raydiumObservation({ priceNative: testCase.price, feeAprPct: 900 })]
          : [],
      });
      const orcaChanges = await evaluateOrcaPaperLane({
        now,
        config,
        positions: [orcaPos],
        observations: testCase.observations
          ? [orcaObservation({ priceNative: testCase.price, feeAprPct: 900 })]
          : [],
      });
      expect(orcaChanges.closed).toHaveLength(1);
      expect(rayChanges.closed).toHaveLength(1);
      expect(orcaChanges.closed[0]!.reason).toBe(rayChanges.closed[0]!.reason);
      expect(orcaChanges.closed[0]!.reason).toBe(
        testCase.label === "stale-timebox" ? "timebox" : testCase.label,
      );
      expect(orcaChanges.closed[0]!.realizedPnlUsd).toBeCloseTo(
        rayChanges.closed[0]!.realizedPnlUsd,
        10,
      );
      expect(orcaChanges.closed[0]!.closeCostsUsd).toBeCloseTo(
        rayChanges.closed[0]!.closeCostsUsd,
        10,
      );
      expect(orcaChanges.openedPositions).toHaveLength(0);
      expect(rayChanges.openedPositions).toHaveLength(0);
    }
  });

  it("matches virtual-cash capacity, no same-cycle reentry, and book summaries", async () => {
    const config = {
      ...BASE_CONFIG,
      portfolioUsd: 250,
      entrySizeUsd: 100,
      maxOpenPositions: 3,
      takeProfitPct: 0.02,
    };
    const openAt = OBSERVED_AT - 60_000;
    const observations = [
      { poolAddress: "PoolA", pairName: "A/USDC", feeAprPct: 900 },
      { poolAddress: "PoolB", pairName: "B/USDC", feeAprPct: 800 },
      { poolAddress: "PoolC", pairName: "C/USDC", feeAprPct: 700 },
    ].map((obs) => ({ ...obs, priceNative: 130 }));
    const ray = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config,
      positions: [
        raydiumPosition({
          poolAddress: PARITY_POOL,
          openedAt: openAt,
          lastAccruedAt: openAt,
        }),
      ],
      observations: [
        raydiumObservation({ poolAddress: PARITY_POOL, priceNative: 130, feeAprPct: 950 }),
        ...observations.map((obs) => raydiumObservation(obs)),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    const orca = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config,
      positions: [
        orcaPosition({
          poolAddress: PARITY_POOL,
          openedAt: openAt,
          lastAccruedAt: openAt,
        }),
      ],
      observations: [
        orcaObservation({ poolAddress: PARITY_POOL, priceNative: 130, feeAprPct: 950 }),
        ...observations.map((obs) => orcaObservation(obs)),
      ],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(orca.closed).toHaveLength(ray.closed.length);
    // Closed pool cannot re-enter; $250 virtual cash funds two $100 entries.
    expect(orca.openedPositions.map((p) => p.poolAddress)).toEqual(
      ray.openedPositions.map((p) => p.poolAddress),
    );
    expect(orca.openedPositions).toHaveLength(2);
    expect(ray.openedPositions).toHaveLength(2);
    expect(orca.openedPositions.map((p) => p.poolAddress)).not.toContain(PARITY_POOL);

    const raySummary = summarizeRaydiumPaperBook([
      raydiumPosition({ currentValueUsd: 105, cumulativeFeesUsd: 2 }),
      raydiumPosition({
        positionId: "closed",
        closedAt: OBSERVED_AT,
        closeReason: "take-profit",
        realizedPnlUsd: 1.5,
      }),
    ]);
    const orcaSummary = summarizeOrcaPaperBook([
      orcaPosition({ currentValueUsd: 105, cumulativeFeesUsd: 2 }),
      orcaPosition({
        positionId: "closed",
        closedAt: OBSERVED_AT,
        closeReason: "take-profit",
        realizedPnlUsd: 1.5,
      }),
    ]);
    expect(orcaSummary).toEqual(raySummary);
  });
});
