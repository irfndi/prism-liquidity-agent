/** Market-scan gate unit tests: ranking, IL-safety pre-filter, cadence. */
import { describe, it, expect } from "vitest";
import {
  countUniversePageRequests,
  effectiveMarketMinFeeApr,
  gateAndRankMarketPools,
  isMajorPair,
  isStableStablePair,
  marketLegPasses,
  mintAuthorityRejectReason,
  isMintAuthorityRunnerExemptLeg,
  resolveMarketScanConfig,
  resolveUniversePageSize,
  type MarketGateConfig,
} from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";

/** Baseline market-gate thresholds for tests that vary one knob: mirrors the
 *  config parser's operator defaults, so a partial caller is explicit. */
const GATE_BASE = {
  marketScanMinTvlUsd: 50_000,
  marketScanMinTurnover: 0.02,
  marketScanMaxTurnover: 50,
  marketScanMinFeeApr: 100,
  marketScanMajorMinFeeApr: 200,
  marketScanMinHolders: 1000,
  marketScanMinPoolAgeHours: 24,
  marketScanMinBinStep: 2,
  marketScanMaxBinStep: 200,
  marketScanMaxPoolsPerPair: 2,
} as const;

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function makePool(overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool {
  const { address, ...rest } = overrides;
  return {
    address,
    tvlUsd: 1_000_000,
    volume24hUsd: 500_000,
    fees24hUsd: 1_500,
    apr: 0.55,
    binStep: 20,
    tokenX: SOL,
    tokenY: USDC,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 3_000_000,
    tokenYHolders: 2_000_000,
    ...rest,
  };
}

const config: MarketGateConfig = {
  minTvlUsd: 250_000,
  minFeeApr: 25,
  minVolumeTurnover: 0.02,
  maxVolumeTurnover: 50,
  minHolders: 1000,
  minPoolAgeHours: 0,
  minBinStep: 2,
  maxBinStep: 200,
  stablecoinMints: new Set([USDC, USDT]),
};

describe("isStableStablePair + MARKET_SCAN_EXCLUDE_STABLE_PAIRS", () => {
  it("detects only pairs where both legs are allowlisted stablecoins", () => {
    const stables = new Set([USDC, USDT]);
    expect(isStableStablePair(USDC, USDT, stables)).toBe(true);
    expect(isStableStablePair(USDC, SOL, stables)).toBe(false);
    expect(isStableStablePair(SOL, USDT, stables)).toBe(false);
    // Unknown tokens are not stables even if one leg is stable.
    expect(isStableStablePair(USDC, "Meme111111111111111111111111111111111111111", stables)).toBe(
      false,
    );
  });

  it("excludes stable-stable pairs only when opted in", () => {
    const stablePool = makePool({
      address: "stable-stable",
      tokenX: USDC,
      tokenY: USDT,
      tokenXSymbol: "USDC",
      tokenYSymbol: "USDT",
    });
    const solMeme = makePool({
      address: "sol-meme",
      tokenX: SOL,
      tokenY: "Meme111111111111111111111111111111111111111",
      tokenXSymbol: "SOL",
      tokenYSymbol: "MEME",
    });
    const defaultResult = gateAndRankMarketPools([stablePool, solMeme], config);
    expect(defaultResult.ranked.map((r) => r.pool.address)).toEqual(
      expect.arrayContaining(["stable-stable", "sol-meme"]),
    );
    const excluded = gateAndRankMarketPools([stablePool, solMeme], {
      ...config,
      excludeStablePairs: true,
    });
    expect(excluded.ranked.map((r) => r.pool.address)).toEqual(["sol-meme"]);
    expect(
      excluded.rejected.some(
        (r) => r.address === "stable-stable" && r.reason.includes("stable-stable"),
      ),
    ).toBe(true);
  });
});

describe("gateAndRankMarketPools", () => {
  it("admits a liquid fee-dense verified pool and ranks by fee APR", () => {
    // 1500*365/1M*100 = 54.75% APR
    const result = gateAndRankMarketPools([makePool({ address: "p1" })], config);
    expect(result.ranked).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
    expect(result.ranked[0]!.feeAprPct).toBeCloseTo(54.75, 2);
    expect(result.ranked[0]!.score).toBeGreaterThan(0);
  });

  it("ranks higher-fee-APR pools first", () => {
    const low = makePool({ address: "low", fees24hUsd: 1_000 }); // 36.5% APR
    // Distinct binStep: same pair + binStep would now exact-dedup (AX-S).
    const high = makePool({ address: "high", fees24hUsd: 3_000, binStep: 25 }); // 109.5% APR
    const result = gateAndRankMarketPools([low, high], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["high", "low"]);
  });

  it("ranks on stable fees: a dying pool's lagging 24h spike no longer outranks a steady earner", () => {
    const loose = { ...config, minTvlUsd: 50_000 };
    const meme = "Meme111111111111111111111111111111111111111";
    // TVL halved $200k→$100k while trailing fees still read $2,000/day
    // (730% raw APR) — but every window confirms only 0.24%/day min.
    const dying = makePool({
      address: "dying",
      tokenY: meme,
      tvlUsd: 100_000,
      fees24hUsd: 2_000,
      feeYieldWindows: { "1h": 0.01, "12h": 0.3, "24h": 0.6 },
    });
    // Steady $200k pool printing $1,000/day across all windows (182% APR).
    // Distinct binStep from `dying` (same pair): exact-dedup would collapse them.
    const steady = makePool({
      address: "steady",
      tokenY: meme,
      binStep: 25,
      tvlUsd: 200_000,
      fees24hUsd: 1_000,
      feeYieldWindows: { "1h": 0.021, "12h": 0.25, "24h": 0.5 },
    });
    const result = gateAndRankMarketPools([dying, steady], loose);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["steady", "dying"]);
    // Raw feeAprPct field stays the trailing-24h figure for consumers.
    expect(result.ranked[1]!.feeAprPct).toBeCloseTo(730, 0);
  });

  it("gives no depth bonus above $1M TVL (liquidity factor capped at 1.0)", () => {
    const loose = { ...config, minTvlUsd: 50_000 };
    const at1m = makePool({ address: "at1m", tvlUsd: 1_000_000, fees24hUsd: 5_000 });
    const at10m = makePool({
      address: "at10m",
      // Distinct binStep from `at1m` (same pair): exact-dedup would collapse them.
      binStep: 25,
      tvlUsd: 10_000_000,
      fees24hUsd: 50_000, // same raw APR as at1m
      volume24hUsd: 5_000_000,
    });
    const result = gateAndRankMarketPools([at1m, at10m], loose);
    const byAddr = new Map(result.ranked.map((r) => [r.pool.address, r.score]));
    expect(byAddr.get("at10m")).toBeCloseTo(byAddr.get("at1m")!, 6);
  });

  it("halves rank credit when fee windows are unassessable", () => {
    const withWindows = makePool({
      address: "windowed",
      // Windows consistent with the default $1,500/day on $1M TVL (0.15%/day).
      feeYieldWindows: { "1h": 0.00625, "12h": 0.075, "24h": 0.15 },
    });
    // Distinct binStep from `withWindows` (same pair): exact-dedup would collapse them.
    const bare = makePool({ address: "bare", binStep: 25 }); // same TVL/fees, no windows
    const result = gateAndRankMarketPools([bare, withWindows], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["windowed", "bare"]);
  });

  it("ranks a rising pool above an equal-APR steady pool (pre-hot momentum)", () => {
    // Same TVL/fees (same 24h APR): the pool whose 1h window prints hotter
    // than its 24h baseline outranks the steady one — enter before the crowd.
    const steady = makePool({
      address: "steady",
      feeYieldWindows: { "1h": 0.125, "24h": 3 },
    });
    const rising = makePool({
      address: "rising",
      // Distinct binStep from `steady` (same pair): exact-dedup would collapse them.
      binStep: 25,
      feeYieldWindows: { "1h": 0.2, "24h": 2 },
    });
    const result = gateAndRankMarketPools([steady, rising], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["rising", "steady"]);
    expect(result.ranked[0]!.notes.join(" ")).toMatch(/momentum 1\.80x/);
  });

  it("rejects below-TVL, fee-less, low-turnover, and wash-turnover pools", () => {
    const cases = [
      makePool({ address: "tiny", tvlUsd: 100_000 }),
      makePool({ address: "nofees", fees24hUsd: 0 }),
      makePool({ address: "slow", volume24hUsd: 1_000 }), // turnover 0.001 < 0.02
      makePool({ address: "wash", volume24hUsd: 100_000_000 }), // turnover 100 > 50
    ];
    const result = gateAndRankMarketPools(cases, config);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected.map((r) => r.address).sort()).toEqual(
      ["nofees", "slow", "tiny", "wash"].sort(),
    );
  });

  it("rejects pools above the optional max TVL (diluted fee share) only when set", () => {
    const big = makePool({ address: "deep", tvlUsd: 900_000, fees24hUsd: 4_000 });
    const capped = gateAndRankMarketPools([big], { ...config, maxTvlUsd: 500_000 });
    expect(capped.ranked).toHaveLength(0);
    expect(capped.rejected[0]!.reason).toContain("diluted fee share");
    // Uncapped (absent) and explicitly-zero caps both admit.
    expect(gateAndRankMarketPools([big], config).ranked).toHaveLength(1);
    expect(gateAndRankMarketPools([big], { ...config, maxTvlUsd: 0 }).ranked).toHaveLength(1);
    // resolveMarketScanConfig threads the cap through from AppConfig.
    expect(
      gateAndRankMarketPools([big], {
        ...config,
        maxTvlUsd: resolveMarketScanConfig({ ...GATE_BASE, marketScanMaxTvlUsd: 500_000 })
          .maxTvlUsd,
      }).ranked,
    ).toHaveLength(0);
  });

  it("rejects ultra-fine and ultra-wide bin steps (churn / dilution)", () => {
    const result = gateAndRankMarketPools(
      [makePool({ address: "fine", binStep: 1 }), makePool({ address: "wide", binStep: 250 })],
      config,
    );
    expect(result.ranked).toHaveLength(0);
  });

  it("rejects an unverified low-holder leg (rug/IL pre-filter)", () => {
    const bad = makePool({
      address: "bad",
      tokenX: "SomeMemecoin11111111111111111111111111111111",
      tokenXSymbol: "MEME",
      tokenXVerified: false,
      tokenXHolders: 50,
      tokenXFreezeDisabled: true,
    });
    const result = gateAndRankMarketPools([bad], config);
    expect(result.ranked).toHaveLength(0);
    // Now caught by the verification-blind hard holder floor (fires earlier
    // than the token-safety pre-filter) — still a valid rug/IL rejection.
    expect(result.rejected[0]!.reason).toMatch(/holders|token safety/);
  });

  it("rejects a freeze-enabled unverified leg", () => {
    const bad = makePool({
      address: "freeze",
      tokenX: "SomeFreezeToken111111111111111111111111111111",
      tokenXSymbol: "FRZ",
      tokenXVerified: false,
      tokenXFreezeDisabled: false,
      tokenXHolders: 50_000,
    });
    const result = gateAndRankMarketPools([bad], config);
    expect(result.ranked).toHaveLength(0);
  });

  it("admits a verified freeze-enabled leg with a real holder base (trust decision)", () => {
    const ok = makePool({
      address: "vfreeze",
      tokenX: "VerifiedFreezeToken111111111111111111111111111",
      tokenXSymbol: "VFRZ",
      tokenXVerified: true,
      tokenXFreezeDisabled: false,
      tokenXHolders: 500_000,
    });
    const result = gateAndRankMarketPools([ok], config);
    expect(result.ranked).toHaveLength(1);
  });

  it("passes stablecoin and SOL legs regardless of metadata", () => {
    expect(
      marketLegPasses(
        { isStableOrSol: true, verified: false, freezeDisabled: false, holders: 0 },
        config.minHolders,
      ),
    ).toBe(true);
    expect(
      marketLegPasses(
        { isStableOrSol: false, verified: true, freezeDisabled: true, holders: 10 },
        config.minHolders,
      ),
    ).toBe(true);
  });

  it("fails open when token metadata is absent (per-pool screen still gates)", () => {
    // Metadata-less pool (legacy mapping) with NON-stable legs so the
    // holder/freeze checks are actually exercised: absent verified /
    // freezeDisabled / holders must be treated as unknown and pass, never
    // coerced to holders=0 and rejected — the per-pool screen still gates
    // ENTER.
    const bare: DiscoveredPool = {
      address: "bare",
      tvlUsd: 1_000_000,
      volume24hUsd: 500_000,
      fees24hUsd: 1_500,
      apr: 0.55,
      binStep: 20,
      tokenX: "BareTokenX1111111111111111111111111111111111",
      tokenY: "BareTokenY1111111111111111111111111111111111",
    };
    const result = gateAndRankMarketPools([bare], config);
    expect(result.ranked).toHaveLength(1);
  });

  it("fails open on an absent holder count (undefined is unknown, not 0)", () => {
    expect(
      marketLegPasses(
        { isStableOrSol: false, verified: false, freezeDisabled: true, holders: undefined },
        config.minHolders,
      ),
    ).toBe(true);
    expect(
      marketLegPasses(
        { isStableOrSol: false, verified: true, freezeDisabled: false, holders: undefined },
        config.minHolders,
      ),
    ).toBe(true);
    // A KNOWN low holder count still fails closed.
    expect(
      marketLegPasses(
        { isStableOrSol: false, verified: false, freezeDisabled: true, holders: 50 },
        config.minHolders,
      ),
    ).toBe(false);
  });
});

describe("resolveUniversePageSize", () => {
  it("keeps positive fractional overrides from flooring to the adapter default", () => {
    expect(resolveUniversePageSize(30, 0.5)).toBe(1);
  });
});

describe("volume+fees absolute floors", () => {
  it("rejects a pool below the absolute fee floor despite high APR", () => {
    // fees24h $400 on $1M TVL = 14.6% APR... too low for the APR gate; use
    // $2k APR-73% pool with fees under a $5k floor: spectacular ratio,
    // dollars below the absolute bar.
    const micro = makePool({ address: "micro", fees24hUsd: 2_000 });
    const result = gateAndRankMarketPools([micro], { ...config, minFees24hUsd: 5_000 });
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("absolute floor");
  });

  it("admits a pool clearing both floors", () => {
    const solid = makePool({ address: "solid" }); // $1.5k fees, $500k volume
    const result = gateAndRankMarketPools([solid], {
      ...config,
      minFees24hUsd: 500,
      minVolume24hUsd: 250_000,
    });
    expect(result.ranked).toHaveLength(1);
  });

  it("rejects a pool below the absolute volume floor", () => {
    // Volume $300k passes turnover (0.3) but fails the $500k absolute floor.
    const quietish = makePool({ address: "quietish", volume24hUsd: 300_000 });
    const result = gateAndRankMarketPools([quietish], { ...config, minVolume24hUsd: 500_000 });
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("absolute floor");
  });

  it("floors default to disabled (backward compatible)", () => {
    const result = gateAndRankMarketPools([makePool({ address: "p1" })], config);
    expect(result.ranked).toHaveLength(1);
  });

  it("does not fabricate rejections when the metric is non-finite", () => {
    const nanVol = makePool({ address: "nanvol", volume24hUsd: Number.NaN });
    const result = gateAndRankMarketPools([nanVol], { ...config, minVolume24hUsd: 100 });
    expect(result.rejected[0]?.reason).not.toContain("absolute floor");
  });
});

describe("rug-prevention: pool age floor", () => {
  it("rejects a brand-new pool younger than the age floor", () => {
    const fresh = makePool({ address: "fresh", createdAtMs: Date.now() - 2 * 3_600_000 });
    const result = gateAndRankMarketPools([fresh], { ...config, minPoolAgeHours: 24 });
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]!.reason).toContain("2.0h < 24h");
  });

  it("admits a pool older than the age floor", () => {
    const mature = makePool({ address: "mature", createdAtMs: Date.now() - 48 * 3_600_000 });
    const result = gateAndRankMarketPools([mature], { ...config, minPoolAgeHours: 24 });
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["mature"]);
  });

  it("fails open on an unknown age (createdAtMs absent)", () => {
    const unknown = makePool({ address: "unknown" });
    const result = gateAndRankMarketPools([unknown], { ...config, minPoolAgeHours: 24 });
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["unknown"]);
  });
});

describe("rug-prevention: hard holder floor (verification-blind)", () => {
  it("rejects a VERIFIED token with dust holders — the single-cluster rug setup", () => {
    const thin = makePool({
      address: "thin",
      tokenX: "VerifiedThin1111111111111111111111111111111111",
      tokenXSymbol: "VTHIN",
      tokenXVerified: true, // verification does not exempt a dust holder base
      tokenXFreezeDisabled: true,
      tokenXHolders: 50,
    });
    const result = gateAndRankMarketPools([thin], config);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]!.reason).toContain("below 1000 holders");
  });

  it("passes a stablecoin/SOL leg even with a low holder count", () => {
    const stable = makePool({ address: "stable", tokenXHolders: 10, tokenYHolders: 10 });
    const result = gateAndRankMarketPools([stable], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["stable"]);
  });

  it("fails open on an unknown holder count for the hard floor", () => {
    const bare: DiscoveredPool = {
      address: "bare",
      tvlUsd: 1_000_000,
      volume24hUsd: 500_000,
      fees24hUsd: 1_500,
      apr: 0.55,
      binStep: 20,
      tokenX: "BareTokenX1111111111111111111111111111111111",
      tokenY: "BareTokenY1111111111111111111111111111111111",
    };
    const result = gateAndRankMarketPools([bare], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["bare"]);
  });
});

describe("bear lane: established-coin market-cap floor", () => {
  const mcapConfig: MarketGateConfig = { ...config, minTokenMarketCapUsd: 10_000_000 };
  const MEME = "SomeMemecoin11111111111111111111111111111111";
  function memePool(overrides: Partial<DiscoveredPool>): DiscoveredPool {
    return makePool({
      address: "meme",
      tokenX: MEME,
      tokenXSymbol: "MEME",
      tokenXVerified: true,
      tokenXFreezeDisabled: true,
      tokenXHolders: 5_000_000,
      ...overrides,
    });
  }

  it("rejects a known micro-cap leg below the floor (round-trip risk)", () => {
    const result = gateAndRankMarketPools([memePool({ tokenXMarketCapUsd: 500_000 })], mcapConfig);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]!.reason).toContain("market cap");
  });

  it("admits a known established-cap leg at/above the floor", () => {
    const result = gateAndRankMarketPools(
      [memePool({ tokenXMarketCapUsd: 50_000_000 })],
      mcapConfig,
    );
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["meme"]);
  });

  it("fails open on unknown mcap (absent field or zero)", () => {
    const absent = gateAndRankMarketPools([memePool({})], mcapConfig);
    expect(absent.ranked.map((r) => r.pool.address)).toEqual(["meme"]);
    const zero = gateAndRankMarketPools([memePool({ tokenXMarketCapUsd: 0 })], mcapConfig);
    expect(zero.ranked.map((r) => r.pool.address)).toEqual(["meme"]);
  });

  it("exempts stable/SOL legs — the floor binds only the traded leg", () => {
    const result = gateAndRankMarketPools(
      [makePool({ address: "majors", tokenXMarketCapUsd: 1, tokenYMarketCapUsd: 1 })],
      mcapConfig,
    );
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["majors"]);
  });

  it("stays disabled at floor 0 (legacy configs unchanged)", () => {
    const result = gateAndRankMarketPools([memePool({ tokenXMarketCapUsd: 500_000 })], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["meme"]);
  });
});

describe("rug-prevention: mint-authority-renounced gate", () => {
  const STABLES = new Set([USDC, USDT]);
  const MEME = "SomeMemecoin11111111111111111111111111111111";

  it("rejects a non-stable leg with a live (un-renounced) mint authority", () => {
    const reason = mintAuthorityRejectReason(
      [{ symbol: "MEME", mint: MEME, mintAuthority: "dev-pubkey" }],
      STABLES,
      true,
      undefined,
      undefined,
    );
    expect(reason).not.toBeNull();
    expect(reason).toContain("live mint authority");
  });

  it("passes a non-stable leg whose mint authority is renounced (null/undefined)", () => {
    expect(
      mintAuthorityRejectReason(
        [{ symbol: "MEME", mint: MEME, mintAuthority: null }],
        STABLES,
        true,
        undefined,
        undefined,
      ),
    ).toBeNull();
    expect(
      mintAuthorityRejectReason(
        [{ symbol: "MEME", mint: MEME, mintAuthority: undefined }],
        STABLES,
        true,
        undefined,
        undefined,
      ),
    ).toBeNull();
  });

  it("exempts stablecoin and SOL legs even with a mint authority", () => {
    const reason = mintAuthorityRejectReason(
      [
        { symbol: "SOL", mint: SOL, mintAuthority: "sol-authority" },
        { symbol: "USDC", mint: USDC, mintAuthority: "usdc-authority" },
      ],
      STABLES,
      true,
      undefined,
      undefined,
    );
    expect(reason).toBeNull();
  });

  it("disables when requireRenounced is false", () => {
    expect(
      mintAuthorityRejectReason(
        [{ symbol: "MEME", mint: MEME, mintAuthority: "x" }],
        STABLES,
        false,
        undefined,
        undefined,
      ),
    ).toBeNull();
  });

  it("exempts a verified leg when the pool clears the scale floor", () => {
    const reason = mintAuthorityRejectReason(
      [{ symbol: "MU", mint: MEME, mintAuthority: "issuer", verified: true }],
      STABLES,
      true,
      100_000,
      4_069_238,
    );
    expect(reason).toBeNull();
  });

  it("rejects a verified leg below the scale floor", () => {
    const reason = mintAuthorityRejectReason(
      [{ symbol: "MU", mint: MEME, mintAuthority: "issuer", verified: true }],
      STABLES,
      true,
      100_000,
      50_000,
    );
    expect(reason).not.toBeNull();
    expect(reason).toContain("live mint authority");
  });

  it("rejects an unverified leg at scale", () => {
    const reason = mintAuthorityRejectReason(
      [{ symbol: "MEME", mint: MEME, mintAuthority: "dev" }],
      STABLES,
      true,
      100_000,
      4_069_238,
    );
    expect(reason).not.toBeNull();
  });

  it("restores the strict binary when the scale floor is absent or 0", () => {
    const leg = [{ symbol: "MU", mint: MEME, mintAuthority: "issuer", verified: true }];
    expect(mintAuthorityRejectReason(leg, STABLES, true, undefined, undefined)).not.toBeNull();
    expect(mintAuthorityRejectReason(leg, STABLES, true, 0, 4_069_238)).not.toBeNull();
    expect(mintAuthorityRejectReason(leg, STABLES, true, 100_000, undefined)).not.toBeNull();
  });

  it("exempts a leg in the AX-R runner-exempt set, rejects when absent from it", () => {
    const leg = [{ symbol: "MEME", mint: MEME, mintAuthority: "dev" }];
    expect(
      mintAuthorityRejectReason(leg, STABLES, true, undefined, undefined, new Set([MEME])),
    ).toBeNull();
    expect(
      mintAuthorityRejectReason(leg, STABLES, true, undefined, undefined, new Set<string>()),
    ).not.toBeNull();
    expect(
      mintAuthorityRejectReason(leg, STABLES, true, undefined, undefined, undefined),
    ).not.toBeNull();
  });
});

describe("AX-R: mint-authority runner exemption predicate", () => {
  const base = {
    allowMintAuthorityRunner: true,
    runnerEnabled: true,
    statsSource: "datapi",
    feeAprPct: 1_500,
    runnerMinFeeApr: 500,
    consecutiveAboveFloor: 2,
    confirmCycles: 2,
    aprOutlier: false,
    maxSizeUsd: 25,
    freezeDisabled: true,
    holders: 5_000,
    minHolders: 1_000,
  } as const;

  it("exempts only when every condition holds", () => {
    expect(isMintAuthorityRunnerExemptLeg(base)).toBe(true);
  });

  it("fails closed on each single-condition violation", () => {
    expect(isMintAuthorityRunnerExemptLeg({ ...base, allowMintAuthorityRunner: false })).toBe(
      false,
    );
    expect(isMintAuthorityRunnerExemptLeg({ ...base, allowMintAuthorityRunner: undefined })).toBe(
      false,
    );
    expect(isMintAuthorityRunnerExemptLeg({ ...base, runnerEnabled: false })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, statsSource: "geckoterminal" })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, statsSource: "heuristic" })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, feeAprPct: 499 })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, feeAprPct: 500 })).toBe(true);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, consecutiveAboveFloor: 1 })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, aprOutlier: true })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, maxSizeUsd: 0 })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, maxSizeUsd: undefined })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, freezeDisabled: false })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, holders: 999 })).toBe(false);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, holders: 1_000 })).toBe(true);
    expect(isMintAuthorityRunnerExemptLeg({ ...base, holders: undefined })).toBe(false);
  });

  it("uses the documented defaults for runner floor and confirm cycles", () => {
    expect(
      isMintAuthorityRunnerExemptLeg({ ...base, runnerMinFeeApr: undefined, feeAprPct: 400 }),
    ).toBe(false);
    expect(
      isMintAuthorityRunnerExemptLeg({
        ...base,
        confirmCycles: undefined,
        consecutiveAboveFloor: 1,
      }),
    ).toBe(false);
  });
});

describe("fee-window spike guard", () => {
  it("rejects a 24h spike unconfirmed by longer windows", () => {
    // 24h APR 54.75% clears the 25% floor, but the 12h/24h windows print thin.
    const spike = makePool({
      address: "spike",
      feeYieldWindows: { "1h": 2, "12h": 0.01, "24h": 0.02 },
    });
    const result = gateAndRankMarketPools([spike], config);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]!.reason).toMatch(/spike unconfirmed/);
  });

  it("admits sustained production across windows", () => {
    // 1h 0.2%/h → 4.8%/day, 12h 2%/12h → 4%/day, 24h 3.6%/day: min 3.6%/day
    // → 1314% APR, clears the floor.
    const hot = makePool({
      address: "hot",
      feeYieldWindows: { "1h": 0.2, "12h": 2, "24h": 3.6 },
    });
    const result = gateAndRankMarketPools([hot], config);
    expect(result.ranked).toHaveLength(1);
  });

  it("fails open when windows are absent or singular", () => {
    const noWindows = makePool({ address: "plain" });
    // Distinct binStep from `plain` (same pair): exact-dedup would collapse them.
    const single = makePool({ address: "single", binStep: 25, feeYieldWindows: { "1h": 50 } });
    const result = gateAndRankMarketPools([noWindows, single], config);
    expect(result.ranked).toHaveLength(2);
  });

  it("rejects flat major pairs below the major-pair fee-APR floor", () => {
    // SOL/USDC at ~55% APR clears minFeeApr 25 but fails majorMinFeeApr 200.
    const major = makePool({ address: "major-sol-usdc", fees24hUsd: 1_500 });
    const meme = makePool({
      address: "meme",
      tokenX: "Meme111111111111111111111111111111111111111",
      tokenY: SOL,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
      tokenXHolders: 5_000,
      tokenYHolders: 3_000_000,
      fees24hUsd: 1_500,
    });
    const withMajorFloor: MarketGateConfig = { ...config, majorMinFeeApr: 200 };
    expect(isMajorPair(major.tokenX, major.tokenY, config.stablecoinMints)).toBe(true);
    expect(isMajorPair(meme.tokenX, meme.tokenY, config.stablecoinMints)).toBe(false);
    expect(effectiveMarketMinFeeApr(major, withMajorFloor)).toBe(200);
    expect(effectiveMarketMinFeeApr(meme, withMajorFloor)).toBe(25);
    const result = gateAndRankMarketPools([major, meme], withMajorFloor);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["meme"]);
    expect(result.rejected.some((r) => r.address === "major-sol-usdc")).toBe(true);
    expect(result.rejected.find((r) => r.address === "major-sol-usdc")!.reason).toMatch(
      /major-pair floor/,
    );
  });
});

describe("pair deduplication (AX-S: exact-dup collapse + per-pair cap)", () => {
  const loose = { ...config, minTvlUsd: 50_000 };
  const MEME = "Meme111111111111111111111111111111111111111";

  it("collapses exact duplicates (same unordered pair + binStep) keeping the highest stable APR, not raw 24h", () => {
    // Same pair+binStep; `dying` has the higher RAW 24h APR (730%) but the
    // lower stable-window APR — the steady earner must be the survivor.
    // `dying` also swaps X/Y mint order to prove the pair key is unordered.
    const dying = makePool({
      address: "dying",
      tokenX: MEME,
      tokenY: SOL,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXHolders: 5_000,
      tvlUsd: 100_000,
      fees24hUsd: 2_000,
      feeYieldWindows: { "1h": 0.01, "12h": 0.3, "24h": 0.6 },
    });
    const steady = makePool({
      address: "steady",
      tokenY: MEME,
      tokenYSymbol: "MEME",
      tokenYVerified: true,
      tokenYHolders: 5_000,
      tvlUsd: 200_000,
      fees24hUsd: 1_000,
      feeYieldWindows: { "1h": 0.021, "12h": 0.25, "24h": 0.5 },
    });
    const result = gateAndRankMarketPools([dying, steady], loose);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["steady"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({
        address: "dying",
        reason: expect.stringMatching(/exact duplicate of steady/),
      }),
    ]);
  });

  it("breaks an exact-duplicate stable-APR tie by higher TVL", () => {
    const small = makePool({
      address: "small",
      tvlUsd: 1_000_000,
      fees24hUsd: 1_500,
      volume24hUsd: 500_000,
    });
    const big = makePool({
      address: "big",
      tvlUsd: 2_000_000,
      fees24hUsd: 3_000, // same APR as small
      volume24hUsd: 1_000_000,
    });
    const result = gateAndRankMarketPools([small, big], config);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["big"]);
    expect(result.rejected.map((r) => r.address)).toEqual(["small"]);
  });

  // Five same-pair pools at DISTINCT bin steps (survive exact-dup) ranked by
  // descending fees, plus one distinct-pair pool ranked last.
  function pairCluster(): DiscoveredPool[] {
    const fees = [5_000, 4_000, 3_000, 2_000, 1_500];
    const binSteps = [10, 20, 25, 50, 100];
    const cluster = fees.map((fees24hUsd, i) => {
      // Pool 4 swaps mint order: still the same unordered pair.
      const swapped = i === 4;
      return makePool({
        address: `pair-${i}`,
        binStep: binSteps[i]!,
        fees24hUsd,
        tokenX: swapped ? USDC : SOL,
        tokenY: swapped ? SOL : USDC,
        tokenXSymbol: swapped ? "USDC" : "SOL",
        tokenYSymbol: swapped ? "SOL" : "USDC",
      });
    });
    const distinct = makePool({
      address: "distinct",
      tokenY: USDT,
      tokenYSymbol: "USDT",
      fees24hUsd: 900, // clears the 25% APR floor, ranks below the cluster
    });
    return [...cluster, distinct];
  }

  it("caps at 2 pools per pair and backfills the next distinct pair into TOP_K", () => {
    const result = gateAndRankMarketPools(pairCluster(), { ...config, maxPoolsPerPair: 2 });
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["pair-0", "pair-1", "distinct"]);
    // Simulated TOP_K slice: the distinct-pair pool backfills slot 3 instead of a
    // third same-pair variant consuming it.
    expect(result.ranked.slice(0, 3).map((r) => r.pool.address)).toEqual([
      "pair-0",
      "pair-1",
      "distinct",
    ]);
    const capped = result.rejected.filter((r) => r.address.startsWith("pair-"));
    expect(capped.map((r) => r.address).sort()).toEqual(["pair-2", "pair-3", "pair-4"]);
    expect(capped[0]!.reason).toMatch(/pair cap 2/);
  });

  it("disables the per-pair cap at 0 (all variants kept)", () => {
    const result = gateAndRankMarketPools(pairCluster(), { ...config, maxPoolsPerPair: 0 });
    expect(result.ranked.map((r) => r.pool.address)).toEqual([
      "pair-0",
      "pair-1",
      "pair-2",
      "pair-3",
      "pair-4",
      "distinct",
    ]);
  });

  it("defaults to cap 2 through resolveMarketScanConfig (production default)", () => {
    // marketScanMajorMinFeeApr: 0 — the resolved 200 major floor would reject
    // these SOL/USDC fixtures on APR before pair-cap could be observed.
    const resolved = resolveMarketScanConfig({
      ...GATE_BASE,
      // These fixtures are low-APR pairs: the gate's resolved fee floors are
      // not the subject here, the pair cap is.
      marketScanMinFeeApr: 25,
      marketScanMajorMinFeeApr: 0,
      stablecoinMints: new Set([USDC, USDT]),
    });
    expect(resolved.maxPoolsPerPair).toBe(2);
    const result = gateAndRankMarketPools(pairCluster(), resolved);
    // The resolved $50k TVL floor passes these $1M fixtures and the age floor fails
    // open (no createdAtMs).
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["pair-0", "pair-1", "distinct"]);
  });

  it("threads an explicit 0 (unlimited) through resolveMarketScanConfig", () => {
    const resolved = resolveMarketScanConfig({
      ...GATE_BASE,
      marketScanMaxPoolsPerPair: 0,
      marketScanMinFeeApr: 25,
      marketScanMajorMinFeeApr: 0,
      stablecoinMints: new Set([USDC, USDT]),
    });
    expect(resolved.maxPoolsPerPair).toBe(0);
    const result = gateAndRankMarketPools(pairCluster(), resolved);
    expect(result.ranked).toHaveLength(6);
  });
});

describe("resolveUniversePageSize (BR1 + BR14 wire reduction)", () => {
  it("derives 150 at the default topK 30 and scales with the active set", () => {
    expect(resolveUniversePageSize(30, undefined)).toBe(150); // clamp floor
    expect(resolveUniversePageSize(30, 0)).toBe(150); // 0 = derived sentinel
    expect(resolveUniversePageSize(100, undefined)).toBe(300);
    expect(resolveUniversePageSize(200, undefined)).toBe(600);
    expect(resolveUniversePageSize(500, undefined)).toBe(1000); // clamp ceiling
  });

  it("keeps healthy per-axis page depth instead of dividing the budget across 7 requests (R7)", () => {
    // 3-page fee single-axis: budget 150 spread across 3 pages would be 50,
    // but the per-page depth floor keeps 100 rows/page (≥300 rows on the axis).
    expect(resolveUniversePageSize(40, undefined, 3)).toBe(100);
    // 3-page dual-axis + created axis = 7 requests: the old 150/7 → 25/page
    // collapsed the fetched universe to ~168 rows (dust-dominated, zero pools
    // in the $20k–$100k sweet spot). Each axis now gets ≥100 rows/page.
    expect(resolveUniversePageSize(30, undefined, 7)).toBe(100);
    expect(resolveUniversePageSize(40, undefined, 7)).toBe(100);
    expect(resolveUniversePageSize(100, undefined, 7)).toBe(100);
    expect(resolveUniversePageSize(200, undefined, 7)).toBe(100);
    // High budgets still scale above the depth floor.
    expect(resolveUniversePageSize(300, undefined, 7)).toBe(129);
    expect(resolveUniversePageSize(500, undefined, 7)).toBe(215);
  });

  it("gives every axis enough depth for the $20k–$100k sweet spot at the live profile shape", () => {
    // Live profile: topK 60, 4 pages, dual-axis + created = 9 requests.
    const pages = 4;
    const pageRequests = countUniversePageRequests(pages, "tvl", true);
    const pageSize = resolveUniversePageSize(60, undefined, pageRequests);
    expect(pageRequests).toBe(9);
    expect(pageSize).toBeGreaterThanOrEqual(100);
    // Each primary axis gets pages × rows. A $20k-$100k band slice is not
    // starved by a 25-row page size any more.
    const perAxisRows = pages * pageSize;
    expect(perAxisRows).toBeGreaterThanOrEqual(400);
    // Simulate a 600-row TVL-desc universe where rows 300-500 are the sweet
    // spot: 400 fetched rows from the TVL axis reach it; 75 old rows did not.
    const sweetSpotStartIndex = 300;
    const fetchedWithFix = perAxisRows;
    const oldPerAxisRows = 3 * 25;
    expect(fetchedWithFix).toBeGreaterThan(sweetSpotStartIndex);
    expect(oldPerAxisRows).toBeLessThan(sweetSpotStartIndex);
  });

  it("counts page requests from the same axis shape the adapter fetches", () => {
    expect(countUniversePageRequests(3, "fee", true)).toBe(3);
    expect(countUniversePageRequests(3, "tvl", false)).toBe(6);
    expect(countUniversePageRequests(3, "tvl", true)).toBe(7);
    expect(countUniversePageRequests(0, "tvl", true)).toBe(3); // clamped to >=1 page
  });

  it("rejects known non-dlmm pool kinds fail-closed (shadow-only, no venue adapter yet)", () => {
    const pro = makePool({ address: "pro-pool", poolKind: "dlmm_pro", spacingBps: 100 });
    const orca = makePool({ address: "orca-pool", poolKind: "orca_whirlpool", spacingBps: 64 });
    const dlmm = makePool({
      address: "dlmm-pool",
      poolKind: "dlmm",
      spacingBps: 25,
      binStep: 25,
    });
    const unknownKind = makePool({ address: "legacy-pool" });
    const result = gateAndRankMarketPools([pro, orca, dlmm, unknownKind], config);
    expect(result.ranked.map((r) => r.pool.address).sort()).toEqual(["dlmm-pool", "legacy-pool"]);
    expect(result.rejected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          address: "pro-pool",
          reason: expect.stringMatching(/pool-kind/),
        }),
        expect.objectContaining({
          address: "orca-pool",
          reason: expect.stringMatching(/shadow-only/),
        }),
      ]),
    );
  });

  it("honors an explicit positive override verbatim (floored, capped)", () => {
    expect(resolveUniversePageSize(30, 250)).toBe(250);
    expect(resolveUniversePageSize(30, 250.9)).toBe(250);
    expect(resolveUniversePageSize(30, 5000)).toBe(1000);
    // Explicit configured page size wins over the budget division.
    expect(resolveUniversePageSize(30, 250, 7)).toBe(250);
  });
});
