/**
 * Parity-grade tests for the USD quantization contract and the integer-exact
 * TVL threshold compares (F8, docs/money-float-audit.md): the contract's
 * rounding semantics, a seeded integer-vs-float sweep across the plausible
 * TVL range (1e-3 .. 1e9 USD) at every F8 boundary, provider-float quirks,
 * and the documented half-micro-USD rounding band where the two can differ.
 */
import { describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import {
  compareUsdMicroTimes,
  usdAboveScaledThreshold,
  usdAboveUsdThreshold,
  usdBelowUsdThreshold,
  usdToMicroUsd,
  usdToMicroUsdField,
} from "../engine/fixed-usd.js";
import { evaluateCandidateGates, preFilterFailures } from "../engine/strategy-service.js";
import {
  evaluateHotWindowEnter,
  hotWindowEmptyDepthBandReason,
  type HotWindowConfig,
} from "../engine/hot-window.js";
import type { MarketGateConfig } from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";

/** Deterministic seeded generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Log-uniform USD sample in [lo, hi]. */
function logUniform(rand: () => number, lo: number, hi: number): number {
  const log = Math.log10(lo) + rand() * (Math.log10(hi) - Math.log10(lo));
  return 10 ** log;
}

const MICRO_USD = 1e-6;

describe("usdToMicroUsd contract", () => {
  it("quantizes the shortest round-trip decimal into integer micro-USD", () => {
    expect(usdToMicroUsd(12345.67)).toBe(12_345_670_000n);
    expect(usdToMicroUsd(1e-3)).toBe(1_000n);
    expect(usdToMicroUsd(50_000)).toBe(50_000_000_000n);
    expect(usdToMicroUsd(1e9)).toBe(1_000_000_000_000_000n);
    expect(usdToMicroUsd(JSON.parse("12345.6789"))).toBe(12_345_678_900n);
    expect(usdToMicroUsd(1.23e-4)).toBe(123n);
    expect(usdToMicroUsd(1e-7)).toBe(0n);
  });

  it("rounds once, half away from zero, and keeps the sign", () => {
    expect(usdToMicroUsd(0.0000005)).toBe(1n);
    expect(usdToMicroUsd(0.0000004)).toBe(0n);
    expect(usdToMicroUsd(0.0000015)).toBe(2n);
    expect(usdToMicroUsd(0.0000025)).toBe(3n);
    expect(usdToMicroUsd(-0.0000005)).toBe(-1n);
    expect(usdToMicroUsd(-1.5)).toBe(-1_500_000n);
    expect(usdToMicroUsd(0)).toBe(0n);
  });

  it("returns null for non-finite or absent input (unknown stays unknown)", () => {
    expect(usdToMicroUsd(Number.NaN)).toBeNull();
    expect(usdToMicroUsd(Number.POSITIVE_INFINITY)).toBeNull();
    expect(usdToMicroUsd(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(usdToMicroUsd(undefined)).toBeNull();
    expect(usdToMicroUsd(null)).toBeNull();
  });

  it("resolves IEEE-754 addition drift toward the decimal intent", () => {
    // 0.1 + 0.2 is 0.30000000000000004 as a double; its shortest decimal
    // rounds to the same micro-USD as 0.3, so the integer compare is equal
    // where the raw float compare says "above".
    expect(0.1 + 0.2 > 0.3).toBe(true);
    expect(usdToMicroUsd(0.1 + 0.2)).toBe(usdToMicroUsd(0.3));
    expect(usdBelowUsdThreshold(0.1 + 0.2, undefined, 0.3)).toBe(false);
    expect(usdAboveUsdThreshold(0.1 + 0.2, undefined, 0.3)).toBe(false);
  });

  it("keeps cross-multiplied share compares exact", () => {
    const entry = usdToMicroUsd(30)!;
    expect(compareUsdMicroTimes(usdToMicroUsd(600)!, 0.05, entry)).toBe(0);
    expect(compareUsdMicroTimes(usdToMicroUsd(600.000001)!, 0.05, entry)).toBe(1);
    expect(compareUsdMicroTimes(usdToMicroUsd(599.999999)!, 0.05, entry)).toBe(-1);
    // Non-binary-grid decimal share (0.07) still compares exactly.
    expect(compareUsdMicroTimes(usdToMicroUsd(428.571429)!, 0.07, entry)).toBe(1);
    expect(compareUsdMicroTimes(usdToMicroUsd(428.571428)!, 0.07, entry)).toBe(-1);
    expect(compareUsdMicroTimes(entry, Number.NaN, entry)).toBeNull();
  });

  it("scores the candidate 2x floor over the exact decimal product", () => {
    expect(usdAboveScaledThreshold(100_000, undefined, 50_000, 2)).toBe(false);
    expect(usdAboveScaledThreshold(100_000.000001, undefined, 50_000, 2)).toBe(true);
    expect(usdAboveScaledThreshold(99_999.999999, undefined, 50_000, 2)).toBe(false);
    // The exact product is rounded once: 0.0000005 * 2 = 1 micro-USD, so a
    // TVL that quantizes to the same 1 micro-USD is not strictly above.
    expect(usdAboveScaledThreshold(0.000001, undefined, 0.0000005, 2)).toBe(false);
    expect(usdAboveScaledThreshold(0.0000015, undefined, 0.0000005, 2)).toBe(true);
  });

  it("keeps threshold compares exact across memo eviction", () => {
    for (let i = 0; i < 9000; i += 1) usdToMicroUsd(50_000 + i / 1000);
    expect(usdAboveUsdThreshold(50_000.000001, undefined, 50_000)).toBe(true);
    expect(usdAboveUsdThreshold(50_000, undefined, 50_000)).toBe(false);
    expect(usdBelowUsdThreshold(49_999.999999, undefined, 50_000)).toBe(true);
    expect(usdBelowUsdThreshold(50_000, undefined, 50_000)).toBe(false);
  });
});

describe("pre-filter floor sweep", () => {
  const floats = [0, 0.001, 0.01, 1, 100, 500, 5000, 50_000, 12_345.6789, 2_000_000, 1e9];

  function floatBelow(tvl: number, floor: number): boolean {
    return !(tvl > 0) || tvl < floor;
  }

  function intBelow(tvl: number, floor: number): boolean {
    if (!(tvl > 0)) return true;
    return usdBelowUsdThreshold(tvl, usdToMicroUsdField(tvl), floor);
  }

  it("agrees with the float floor everywhere outside the half-micro band", () => {
    const rand = seeded(0xf8a1);
    let comparisons = 0;
    let mismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const tvl = logUniform(rand, 1e-3, 1e9);
      const floor = floats[Math.floor(rand() * floats.length)] ?? 0;
      const floatDecision = floatBelow(tvl, floor);
      const intDecision = intBelow(tvl, floor);
      comparisons += 1;
      if (floatDecision !== intDecision) {
        mismatches += 1;
        // Legitimate only inside the quantization band: tvl within half a
        // micro-USD of the floor (plus the floor's own half micro).
        expect(Math.abs(tvl - floor)).toBeLessThanOrEqual(2 * MICRO_USD);
      }
    }
    expect(comparisons).toBe(20_000);
    expect(mismatches).toBeLessThan(5);
  });

  it("pins exact boundaries and the documented half-micro band", () => {
    const floor = 50_000;
    expect(preFilterFailures(tvlInput(floor, 0.9, 0.9)).some((r) => r.startsWith("tvl-usd"))).toBe(
      false,
    );
    expect(
      preFilterFailures(tvlInput(floor - MICRO_USD, 0.9, 0.9)).some((r) => r.startsWith("tvl-usd")),
    ).toBe(true);
    // 0.4 micro below the floor quantizes up to the floor itself: the integer
    // compare reads equal (not below) while the float compare reads below.
    // That half-micro-USD band is the documented quantization difference.
    const insideBand = floor - 0.4 * MICRO_USD;
    expect(insideBand < floor).toBe(true);
    expect(usdBelowUsdThreshold(insideBand, undefined, floor)).toBe(false);
    // 1.5 micro below is outside the band: both reject.
    expect(usdBelowUsdThreshold(floor - 1.5 * MICRO_USD, undefined, floor)).toBe(true);
    // Positive sub-micro TVL is still "measurable" (float positivity kept).
    const tiny = preFilterFailures(tvlInput(1e-7, 0.9, 0.9, 0));
    expect(tiny.some((r) => r.includes("not measurable"))).toBe(false);
  });
});

describe("candidate 2x floor sweep", () => {
  function floatPass(tvl: number, floor: number): boolean {
    return tvl > floor * 2;
  }

  function intPass(tvl: number, floor: number): boolean {
    return usdAboveScaledThreshold(tvl, usdToMicroUsdField(tvl), floor, 2);
  }

  it("agrees with the float 2x floor outside the half-micro band", () => {
    const rand = seeded(0xf8a2);
    const floors = [0, 1, 500, 50_000, 12_345.6789, 2_000_000, 5e8];
    let comparisons = 0;
    let mismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const floor = floors[Math.floor(rand() * floors.length)] ?? 0;
      const tvl = logUniform(rand, 1e-3, 1e9);
      const floatDecision = floatPass(tvl, floor);
      const intDecision = intPass(tvl, floor);
      comparisons += 1;
      if (floatDecision !== intDecision) {
        mismatches += 1;
        expect(Math.abs(tvl - floor * 2)).toBeLessThanOrEqual(2 * MICRO_USD);
      }
    }
    expect(comparisons).toBe(20_000);
    expect(mismatches).toBeLessThan(5);
  });

  it("drives evaluateCandidateGates identically at the boundary", () => {
    const verdict = (tvl: number) =>
      evaluateCandidateGates(
        true,
        2,
        1,
        true,
        0.9,
        0.85,
        true,
        0.6,
        tvl,
        50_000,
        900,
        60,
        100,
        usdToMicroUsdField(tvl),
      );
    expect(verdict(100_000).passed).toBe(false);
    expect(verdict(100_000).failures.some((f) => f.leg === "tvlUsd")).toBe(true);
    expect(verdict(100_000.000001).passed).toBe(true);
    // A stored micro value drives the decision even when the float drifts.
    const stored = evaluateCandidateGates(
      true,
      2,
      1,
      true,
      0.9,
      0.85,
      true,
      0.6,
      100_000.0000001,
      50_000,
      900,
      60,
      100,
      usdToMicroUsdField(100_000),
    );
    expect(stored.passed).toBe(false);
  });
});

describe("hot-window depth band sweep", () => {
  const cfg: HotWindowConfig = {
    enabled: true,
    entrySizeUsd: 30,
    maxPoolTvlUsd: 25_000,
    minPoolTvlUsd: 500,
    printingRatio1h: 1,
    minSharePct: 0.005,
    maxSharePct: 0.05,
    holdMaxMs: 1_800_000,
    maxTripsPerDay: 30,
    dailyLossHaltUsd: 3,
    maxOpen: 2,
  };

  function floatQualifies(config: HotWindowConfig, tvl: number): boolean {
    if (!(Number.isFinite(tvl) && tvl > 0)) return false;
    const minShareTvl = config.entrySizeUsd / config.maxSharePct;
    const maxShareTvl = config.entrySizeUsd / config.minSharePct;
    const depthCap = Math.min(config.maxPoolTvlUsd, maxShareTvl);
    if (tvl < config.minPoolTvlUsd) return false;
    if (tvl > depthCap) return false;
    if (tvl < minShareTvl) return false;
    return true;
  }

  function intQualifies(config: HotWindowConfig, tvl: number): boolean {
    return evaluateHotWindowEnter({
      config,
      feeTvlRatio1h: 2,
      tvlUsd: tvl,
      tvlUsdMicro: usdToMicroUsdField(tvl),
    }).qualify;
  }

  it("agrees with the float band across the plausible TVL range", () => {
    const rand = seeded(0xf8a3);
    const configs: HotWindowConfig[] = [
      cfg,
      { ...cfg, minSharePct: 0.001, maxSharePct: 0.5 },
      { ...cfg, entrySizeUsd: 123.45, minSharePct: 0.003333, maxSharePct: 0.0777 },
    ];
    let comparisons = 0;
    let mismatches = 0;
    for (let i = 0; i < 12_000; i += 1) {
      const config = configs[i % configs.length]!;
      // Sample around the three boundaries as well as the full range.
      const roll = rand();
      let tvl: number;
      if (roll < 0.5) {
        tvl = logUniform(rand, 1e-3, 1e9);
      } else {
        const boundaries = [
          config.minPoolTvlUsd,
          config.maxPoolTvlUsd,
          config.entrySizeUsd / config.minSharePct,
          config.entrySizeUsd / config.maxSharePct,
        ];
        const boundary = boundaries[Math.floor(rand() * boundaries.length)] ?? 0;
        tvl = boundary * (1 + (rand() - 0.5) * 1e-6);
      }
      const floatDecision = floatQualifies(config, tvl);
      const intDecision = intQualifies(config, tvl);
      comparisons += 1;
      if (floatDecision !== intDecision) {
        mismatches += 1;
        const boundaries = [
          config.minPoolTvlUsd,
          Math.min(config.maxPoolTvlUsd, config.entrySizeUsd / config.minSharePct),
          config.entrySizeUsd / config.maxSharePct,
        ];
        const nearest = Math.min(...boundaries.map((b) => Math.abs(tvl - b)));
        // Band widens by 1/share on the share boundaries (tvl half-micro error).
        expect(nearest).toBeLessThanOrEqual((2 * MICRO_USD) / Math.min(config.minSharePct, 0.01));
      }
    }
    expect(comparisons).toBe(12_000);
    expect(mismatches).toBeLessThan(10);
  });

  it("pins the exact depth-band edges", () => {
    // minShareTvl = 600, maxShareTvl = 6000.
    expect(intQualifies(cfg, 600)).toBe(true);
    expect(intQualifies(cfg, 600 - MICRO_USD)).toBe(false);
    expect(intQualifies(cfg, 6000)).toBe(true);
    expect(intQualifies(cfg, 6000 + MICRO_USD)).toBe(false);
    // Floor edge and ceiling edge with the share band out of the way.
    const floorCfg: HotWindowConfig = { ...cfg, minPoolTvlUsd: 1000, maxSharePct: 0.5 };
    expect(intQualifies(floorCfg, 1000)).toBe(true);
    expect(intQualifies(floorCfg, 1000 - MICRO_USD)).toBe(false);
    // With minSharePct at the 0.001 floor the ceiling is maxPoolTvlUsd (25000).
    const capCfg: HotWindowConfig = { ...cfg, minSharePct: 0.001 };
    expect(intQualifies(capCfg, 25_000)).toBe(true);
    expect(intQualifies(capCfg, 25_000 + MICRO_USD)).toBe(false);
  });

  it("keeps the empty-depth-band check identical on and off the share grid", () => {
    const cases = [
      { entrySizeUsd: 30, minPoolTvlUsd: 500, minSharePct: 0.005, maxPoolTvlUsd: 25_000 },
      { entrySizeUsd: 30, minPoolTvlUsd: 6000, minSharePct: 0.005, maxPoolTvlUsd: 25_000 },
      { entrySizeUsd: 1, minPoolTvlUsd: 3.333334, minSharePct: 0.3, maxPoolTvlUsd: 25_000 },
      { entrySizeUsd: 1, minPoolTvlUsd: 3.333333, minSharePct: 0.3, maxPoolTvlUsd: 25_000 },
      { entrySizeUsd: 30, minPoolTvlUsd: 500, minSharePct: 0.005, maxPoolTvlUsd: 400 },
    ];
    for (const c of cases) {
      const floatEmpty =
        c.entrySizeUsd / c.minSharePct < c.minPoolTvlUsd ||
        (c.maxPoolTvlUsd !== undefined && c.maxPoolTvlUsd < c.minPoolTvlUsd);
      expect(hotWindowEmptyDepthBandReason(c) !== null).toBe(floatEmpty);
    }
  });
});

describe("market-gate TVL floor/ceiling sweep", () => {
  const SOL = "So11111111111111111111111111111111111111112";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

  const config: MarketGateConfig = {
    minTvlUsd: 50_000,
    maxTvlUsd: 5_000_000,
    minFeeApr: 0,
    minVolumeTurnover: 0,
    maxVolumeTurnover: 100,
    minHolders: 1000,
    minPoolAgeHours: 0,
    minBinStep: 2,
    maxBinStep: 200,
    stablecoinMints: new Set([USDC]),
  };

  function discoveredPool(tvlUsd: number): DiscoveredPool {
    return {
      address: "pool-a",
      tvlUsd,
      tvlUsdMicro: usdToMicroUsdField(tvlUsd),
      volume24hUsd: tvlUsd,
      fees24hUsd: tvlUsd,
      apr: 0,
      binStep: 20,
      tokenX: SOL,
      tokenY: USDC,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
      tokenXHolders: 5000,
      tokenYHolders: 5000,
    };
  }

  function admitted(tvlUsd: number): boolean {
    return gateAndRankMarketPoolsOracle([discoveredPool(tvlUsd)], config).ranked.length === 1;
  }

  it("agrees with the float floor and ceiling across the range", () => {
    const rand = seeded(0xf8a4);
    let comparisons = 0;
    let mismatches = 0;
    for (let i = 0; i < 4000; i += 1) {
      const tvl = logUniform(rand, 1e-3, 1e9);
      const floatAdmitted = tvl >= config.minTvlUsd && tvl <= 5_000_000;
      const intAdmitted = admitted(tvl);
      comparisons += 1;
      if (floatAdmitted !== intAdmitted) {
        mismatches += 1;
        const nearest = Math.min(Math.abs(tvl - config.minTvlUsd), Math.abs(tvl - 5_000_000));
        expect(nearest).toBeLessThanOrEqual(2 * MICRO_USD);
      }
    }
    expect(comparisons).toBe(4000);
    expect(mismatches).toBeLessThan(5);
  });

  it("pins the exact floor and ceiling boundaries", () => {
    expect(admitted(50_000)).toBe(true);
    expect(admitted(50_000 - MICRO_USD)).toBe(false);
    expect(admitted(5_000_000)).toBe(true);
    expect(admitted(5_000_000 + MICRO_USD)).toBe(false);
    // Non-finite TVL still fails the floor closed (no admissible record).
    expect(admitted(Number.NaN)).toBe(false);
  });
});

/** Minimal pre-filter input with a passing auth/bin-util score. */
function tvlInput(tvlUsd: number, auth: number, binUtil: number, minTvl = 50_000) {
  return {
    tvlUsd,
    tvlUsdMicro: usdToMicroUsdField(tvlUsd),
    authScore: auth,
    binUtilization: binUtil,
    minTvlUsd: minTvl,
    minAuthScore: 0.5,
    minBinUtilization: 0.3,
    authKnown: true,
    binUtilizationKnown: true,
    authMilli: Math.round(auth * 1000),
    binUtilizationActive: 60,
    binUtilizationTotal: 100,
  };
}
