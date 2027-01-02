import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { applyConfigTomlLayer } from "../engine/config-toml.js";
import { reloadConfigSnapshotStrict } from "../engine/config-service.js";
import {
  DEAD_CAT_BOUNCE_1H_MIN_BPS,
  DEAD_CAT_CHANGE24H_MAX_BPS,
  DOWNTREND_GUARD_ALLOW,
  DOWNTREND_GUARD_DEAD_CAT_BOUNCE,
  DOWNTREND_GUARD_MACRO_DOWNTREND,
  DOWNTREND_GUARD_MCAP_FLOOR,
  MACRO_DOWNTREND_CHANGE24H_MAX_BPS,
  MACRO_DOWNTREND_DRAWDOWN_MIN_BPS,
  fractionToBps,
} from "../engine/downtrend-entry-guard.js";
import {
  downtrendGuardVerdictBps,
  evaluateDowntrendAndMcapGuard,
  mcapFloorVerdictMicro,
} from "../scripts/blood/oracle-downtrend-guard.js";
import { resolveMarketScanConfig, type MarketGateConfig } from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CHEESE = "CheeseMint111111111111111111111111111111111";
const SAPLING = "SaplingMint11111111111111111111111111111111";

const GATE_CONFIG: MarketGateConfig = {
  minTvlUsd: 50_000,
  minFeeApr: 100,
  minVolumeTurnover: 0.02,
  maxVolumeTurnover: 50,
  minHolders: 1_000,
  minPoolAgeHours: 0,
  minBinStep: 2,
  maxBinStep: 200,
  stablecoinMints: new Set([USDC]),
};

const RESOLVER_BASE = {
  marketScanMinTvlUsd: 50_000,
  marketScanMinFeeApr: 100,
  marketScanMajorMinFeeApr: 200,
  marketScanMinHolders: 1_000,
  marketScanMinPoolAgeHours: 24,
  marketScanMinBinStep: 2,
  marketScanMaxBinStep: 200,
  marketScanMinTurnover: 0.02,
  marketScanMaxTurnover: 50,
  marketScanMaxPoolsPerPair: 2,
} as const;

function makeMemePool(overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool {
  const { address, ...rest } = overrides;
  return {
    address,
    tvlUsd: 400_000,
    volume24hUsd: 200_000,
    fees24hUsd: 5_000,
    apr: 4.56,
    binStep: 20,
    tokenX: CHEESE,
    tokenY: SOL,
    tokenXSymbol: "CHEESE",
    tokenYSymbol: "SOL",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 5_000,
    tokenYHolders: 3_000_000,
    ...rest,
  };
}

function makeMajorPool(overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool {
  const { address, ...rest } = overrides;
  return {
    address,
    tvlUsd: 1_000_000,
    volume24hUsd: 500_000,
    fees24hUsd: 5_000,
    apr: 1.825,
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

describe("evaluateDowntrendAndMcapGuard", () => {
  it("rejects the CHEESE-SOL micro-cap scenario with [mcap-floor] naming actual vs required", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "CHEESE",
      tokenMint: CHEESE,
      tokenMcapUsd: 400_000,
      drawdownFrom24hHighPct: 0.45,
      priceChange24hPct: -0.18,
      priceChange1hPct: 0.16,
      minTokenMcapUsd: 1_000_000,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.verdict).toBe(DOWNTREND_GUARD_MCAP_FLOOR);
    expect(verdict.tag).toBe("[mcap-floor]");
    expect(verdict.reason).toContain("[mcap-floor]");
    expect(verdict.reason).toContain("400000");
    expect(verdict.reason).toContain("1000000");
    expect(verdict.reason).toContain("market cap");
  });

  it("rejects the CHEESE-SOL macro-downtrend pattern when the mcap floor is off", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "CHEESE",
      tokenMcapUsd: 400_000,
      drawdownFrom24hHighPct: 0.45,
      priceChange24hPct: -0.18,
      priceChange1hPct: 0.16,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.verdict).toBe(DOWNTREND_GUARD_MACRO_DOWNTREND);
    expect(verdict.tag).toBe("[macro-downtrend]");
    expect(verdict.reason).toContain("[macro-downtrend]");
  });

  it("rejects the SAPLING-SOL dead-cat bounce into a red 24h trend", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "SAPLING",
      tokenMint: SAPLING,
      tokenMcapUsd: 900_000,
      priceChange24hPct: -0.15,
      priceChange1hPct: 0.15,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.verdict).toBe(DOWNTREND_GUARD_DEAD_CAT_BOUNCE);
    expect(verdict.tag).toBe("[dead-cat-bounce]");
    expect(verdict.reason).toContain("[dead-cat-bounce]");
  });

  it("allows a healthy runner near its 24h high with a green 24h trend", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "RUNNER",
      tokenMcapUsd: 5_000_000,
      drawdownFrom24hHighPct: 0.05,
      priceChange24hPct: 0.25,
      priceChange1hPct: 0.08,
      minTokenMcapUsd: 1_000_000,
    });
    expect(verdict).toEqual({
      allowed: true,
      verdict: DOWNTREND_GUARD_ALLOW,
      tag: null,
      reason: null,
    });
  });

  it("always exempts major pairs/legs even with terrible chart and mcap values", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: true,
      tokenSymbol: "SOL",
      tokenMcapUsd: 1,
      drawdownFrom24hHighPct: 0.9,
      priceChange24hPct: -0.9,
      priceChange1hPct: 0.9,
      minTokenMcapUsd: 10_000_000,
    });
    expect(verdict.allowed).toBe(true);
    expect(verdict.tag).toBeNull();
    expect(verdict.reason).toBeNull();
  });

  it("fails open on absent, NaN, and non-finite metadata", () => {
    const missing = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "UNKNOWN",
      minTokenMcapUsd: 1_000_000,
    });
    expect(missing.allowed).toBe(true);
    expect(missing.tag).toBeNull();

    const nan = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "NAN",
      tokenMcapUsd: Number.NaN,
      drawdownFrom24hHighPct: Number.NaN,
      priceChange24hPct: Number.POSITIVE_INFINITY,
      priceChange1hPct: Number.NEGATIVE_INFINITY,
      minTokenMcapUsd: 1_000_000,
    });
    expect(nan.allowed).toBe(true);
    expect(nan.tag).toBeNull();

    // Zero/negative mcap is unknown, not a fabricated micro-cap rejection.
    const zero = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenMcapUsd: 0,
      minTokenMcapUsd: 1_000_000,
    });
    expect(zero.allowed).toBe(true);
  });

  it("honors the deadCatBounceGuardEnabled switch while keeping the mcap floor", () => {
    const disabledChart = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "CHEESE",
      tokenMcapUsd: 5_000_000,
      drawdownFrom24hHighPct: 0.45,
      priceChange24hPct: -0.18,
      priceChange1hPct: 0.16,
      deadCatBounceGuardEnabled: false,
    });
    expect(disabledChart.allowed).toBe(true);

    const disabledButMicroCap = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "CHEESE",
      tokenMcapUsd: 400_000,
      minTokenMcapUsd: 1_000_000,
      deadCatBounceGuardEnabled: false,
    });
    expect(disabledButMicroCap.allowed).toBe(false);
    expect(disabledButMicroCap.tag).toBe("[mcap-floor]");
  });

  it("uses FDV as the known-cap fallback when market cap is unknown", () => {
    const verdict = evaluateDowntrendAndMcapGuard({
      isMajor: false,
      tokenSymbol: "FDVONLY",
      tokenFdvUsd: 500_000,
      minTokenMcapUsd: 1_000_000,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.tag).toBe("[mcap-floor]");
  });
});

describe("downtrendGuardVerdictBps integer kernel boundaries", () => {
  it("converts fractional inputs to integer bps and rejects non-finite as unknown", () => {
    expect(fractionToBps(0.12)).toBe(1_200);
    expect(fractionToBps(-0.15)).toBe(-1_500);
    expect(fractionToBps(0)).toBe(0);
    expect(fractionToBps(Number.NaN)).toBeNull();
    expect(fractionToBps(Number.POSITIVE_INFINITY)).toBeNull();
    expect(fractionToBps(undefined)).toBeNull();
  });

  it("pins the macro-downtrend thresholds inclusively", () => {
    expect(MACRO_DOWNTREND_DRAWDOWN_MIN_BPS).toBe(3_500);
    expect(MACRO_DOWNTREND_CHANGE24H_MAX_BPS).toBe(-1_500);
    expect(
      downtrendGuardVerdictBps(
        MACRO_DOWNTREND_DRAWDOWN_MIN_BPS,
        MACRO_DOWNTREND_CHANGE24H_MAX_BPS,
        null,
      ),
    ).toBe(DOWNTREND_GUARD_MACRO_DOWNTREND);
    expect(downtrendGuardVerdictBps(3_499, -1_500, null)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(3_500, -1_499, null)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(4_500, -1_800, null)).toBe(DOWNTREND_GUARD_MACRO_DOWNTREND);
  });

  it("pins the dead-cat-bounce thresholds inclusively", () => {
    expect(DEAD_CAT_CHANGE24H_MAX_BPS).toBe(-1_000);
    expect(DEAD_CAT_BOUNCE_1H_MIN_BPS).toBe(1_200);
    expect(
      downtrendGuardVerdictBps(null, DEAD_CAT_CHANGE24H_MAX_BPS, DEAD_CAT_BOUNCE_1H_MIN_BPS),
    ).toBe(DOWNTREND_GUARD_DEAD_CAT_BOUNCE);
    expect(downtrendGuardVerdictBps(null, -999, 1_200)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(null, -1_000, 1_199)).toBe(DOWNTREND_GUARD_ALLOW);
    // A deep drawdown with a green 24h trend is not a downtrend; a 1h bounce
    // inside a red 24h trend is the dead-cat signature.
    expect(downtrendGuardVerdictBps(4_500, 2_500, 800)).toBe(DOWNTREND_GUARD_ALLOW);
  });

  it("fails open on unknown/non-integer bps and honors guardEnabled=false", () => {
    expect(downtrendGuardVerdictBps(null, null, null)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(3_500.5, -1_500, null)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(3_500, Number.NaN, null)).toBe(DOWNTREND_GUARD_ALLOW);
    expect(downtrendGuardVerdictBps(4_500, -1_800, 1_600, false)).toBe(DOWNTREND_GUARD_ALLOW);
  });

  it("pins the micro-USD mcap floor kernel", () => {
    expect(mcapFloorVerdictMicro(400_000_000_000n, 1_000_000_000_000n)).toBe(1);
    expect(mcapFloorVerdictMicro(1_000_000_000_000n, 1_000_000_000_000n)).toBe(0);
    expect(mcapFloorVerdictMicro(1_000_000_000_001n, 1_000_000_000_000n)).toBe(0);
    expect(mcapFloorVerdictMicro(0n, 1_000_000_000_000n)).toBe(0);
    expect(mcapFloorVerdictMicro(null, 1_000_000_000_000n)).toBe(0);
    expect(mcapFloorVerdictMicro(400_000_000_000n, 0n)).toBe(0);
  });
});

describe("market-gate downtrend + mcap wiring", () => {
  beforeEach(() => {
    delete process.env.DEAD_CAT_BOUNCE_GUARD_ENABLED;
    delete process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD;
  });

  afterEach(() => {
    delete process.env.DEAD_CAT_BOUNCE_GUARD_ENABLED;
    delete process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD;
  });

  it("rejects CHEESE-SOL at the market gate with [mcap-floor] when the floor is set", () => {
    const pool = makeMemePool({
      address: "cheese-pool",
      tokenX: CHEESE,
      tokenXSymbol: "CHEESE",
      tokenXMarketCapUsd: 400_000,
      tokenXDrawdownFrom24hHighPct: 0.45,
      tokenXPriceChange24hPct: -0.18,
      tokenXPriceChange1hPct: 0.16,
    });
    const result = gateAndRankMarketPoolsOracle([pool], {
      ...GATE_CONFIG,
      minTokenMarketCapUsd: 1_000_000,
    });
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("[mcap-floor]");
    expect(result.rejected[0]?.reason).toContain("400000");
    expect(result.rejected[0]?.reason).toContain("1000000");
  });

  it("rejects CHEESE-SOL with [macro-downtrend] when the mcap floor is off", () => {
    const pool = makeMemePool({
      address: "cheese-pool",
      tokenX: CHEESE,
      tokenXSymbol: "CHEESE",
      tokenXMarketCapUsd: 400_000,
      tokenXDrawdownFrom24hHighPct: 0.45,
      tokenXPriceChange24hPct: -0.18,
      tokenXPriceChange1hPct: 0.16,
    });
    const result = gateAndRankMarketPoolsOracle([pool], GATE_CONFIG);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("[macro-downtrend]");
  });

  it("derives drawdown from a known 24h high and current leg price", () => {
    const pool = makeMemePool({
      address: "cheese-high",
      tokenX: CHEESE,
      tokenXSymbol: "CHEESE",
      tokenXPriceUsd: 0.55,
      tokenXHigh24hUsd: 1.0,
      tokenXPriceChange24hPct: -0.18,
    });
    const result = gateAndRankMarketPoolsOracle([pool], GATE_CONFIG);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("[macro-downtrend]");
  });

  it("rejects SAPLING-SOL at the market gate with [dead-cat-bounce]", () => {
    const pool = makeMemePool({
      address: "sapling-pool",
      tokenX: SAPLING,
      tokenXSymbol: "SAPLING",
      tokenXMarketCapUsd: 900_000,
      tokenXPriceChange24hPct: -0.15,
      tokenXPriceChange1hPct: 0.15,
    });
    const result = gateAndRankMarketPoolsOracle([pool], GATE_CONFIG);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("[dead-cat-bounce]");
  });

  it("admits a healthy runner near its 24h high", () => {
    const pool = makeMemePool({
      address: "runner-pool",
      tokenX: CHEESE,
      tokenXSymbol: "RUNNER",
      tokenXMarketCapUsd: 5_000_000,
      tokenXDrawdownFrom24hHighPct: 0.05,
      tokenXPriceChange24hPct: 0.25,
      tokenXPriceChange1hPct: 0.08,
    });
    const result = gateAndRankMarketPoolsOracle([pool], {
      ...GATE_CONFIG,
      minTokenMarketCapUsd: 1_000_000,
    });
    expect(result.ranked.map((entry) => entry.pool.address)).toEqual(["runner-pool"]);
    expect(result.rejected).toHaveLength(0);
  });

  it("always exempts major pairs from the chart/mcap guard", () => {
    const pool = makeMajorPool({
      address: "major-pool",
      tokenXMarketCapUsd: 1,
      tokenYMarketCapUsd: 1,
      tokenXDrawdownFrom24hHighPct: 0.9,
      tokenXPriceChange24hPct: -0.9,
      tokenXPriceChange1hPct: 0.9,
    });
    const result = gateAndRankMarketPoolsOracle([pool], {
      ...GATE_CONFIG,
      minTokenMarketCapUsd: 10_000_000,
    });
    expect(result.ranked.map((entry) => entry.pool.address)).toEqual(["major-pool"]);
    expect(result.rejected).toHaveLength(0);
  });

  it("fails open when chart metadata is absent or NaN", () => {
    const absent = makeMemePool({
      address: "absent-pool",
      tokenX: CHEESE,
      tokenXSymbol: "ABSENT",
      tokenXMarketCapUsd: 5_000_000,
    });
    const nan = makeMemePool({
      address: "nan-pool",
      tokenX: "NanMint111111111111111111111111111111111111",
      tokenXSymbol: "NAN",
      tokenXMarketCapUsd: Number.NaN,
      tokenXDrawdownFrom24hHighPct: Number.NaN,
      tokenXPriceChange24hPct: Number.NaN,
      tokenXPriceChange1hPct: Number.NaN,
    });
    const result = gateAndRankMarketPoolsOracle([absent, nan], {
      ...GATE_CONFIG,
      minTokenMarketCapUsd: 1_000_000,
    });
    expect(result.ranked.map((entry) => entry.pool.address).sort()).toEqual([
      "absent-pool",
      "nan-pool",
    ]);
  });

  it("honors deadCatBounceGuardEnabled=false while keeping the mcap floor", () => {
    const chartOnly = makeMemePool({
      address: "chart-pool",
      tokenXMarketCapUsd: 5_000_000,
      tokenXDrawdownFrom24hHighPct: 0.45,
      tokenXPriceChange24hPct: -0.18,
      tokenXPriceChange1hPct: 0.16,
    });
    const microCap = makeMemePool({
      address: "micro-pool",
      tokenXMarketCapUsd: 400_000,
    });
    const result = gateAndRankMarketPoolsOracle([chartOnly, microCap], {
      ...GATE_CONFIG,
      minTokenMarketCapUsd: 1_000_000,
      deadCatBounceGuardEnabled: false,
    });
    expect(result.ranked.map((entry) => entry.pool.address)).toEqual(["chart-pool"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({
        address: "micro-pool",
        reason: expect.stringContaining("[mcap-floor]"),
      }),
    ]);
  });

  it("resolves the layered DEAD_CAT_BOUNCE_GUARD_ENABLED (default true) and the canonical mcap floor", () => {
    // Layered AppConfig field: absent means enabled, an explicit false disables.
    expect(resolveMarketScanConfig(RESOLVER_BASE).deadCatBounceGuardEnabled).toBe(true);
    expect(
      resolveMarketScanConfig({ ...RESOLVER_BASE, deadCatBounceGuardEnabled: true })
        .deadCatBounceGuardEnabled,
    ).toBe(true);
    expect(
      resolveMarketScanConfig({ ...RESOLVER_BASE, deadCatBounceGuardEnabled: false })
        .deadCatBounceGuardEnabled,
    ).toBe(false);

    // A raw process.env pin no longer overrides the layered value: the loader
    // owns env precedence now, so a stray env read here could silently flip an
    // operator's config.toml `false` back to true.
    process.env.DEAD_CAT_BOUNCE_GUARD_ENABLED = "true";
    expect(
      resolveMarketScanConfig({ ...RESOLVER_BASE, deadCatBounceGuardEnabled: false })
        .deadCatBounceGuardEnabled,
    ).toBe(false);
    delete process.env.DEAD_CAT_BOUNCE_GUARD_ENABLED;

    process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD = "1000000";
    // The retired positive-value alias is ignored: only the layered canonical
    // field feeds the gate.
    expect(resolveMarketScanConfig(RESOLVER_BASE).minTokenMarketCapUsd).toBeUndefined();

    process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD = "0";
    expect(resolveMarketScanConfig(RESOLVER_BASE).minTokenMarketCapUsd).toBeUndefined();

    const withCanonical = { ...RESOLVER_BASE, marketScanMinTokenMarketCapUsd: 750_000 };
    expect(resolveMarketScanConfig(withCanonical).minTokenMarketCapUsd).toBe(750_000);
    process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD = "2000000";
    expect(resolveMarketScanConfig(withCanonical).minTokenMarketCapUsd).toBe(750_000);
  });

  it("honors DEAD_CAT_BOUNCE_GUARD_ENABLED = false from a config.toml layer", async () => {
    // Regression (CodeRabbit): while the key was env-only, an operator's
    // `DEAD_CAT_BOUNCE_GUARD_ENABLED = false` in config.toml was dropped by the
    // loader and the gate silently fell back to enabled.
    const dir = mkdtempSync(join(tmpdir(), "prism-dead-cat-toml-"));
    try {
      const tomlPath = join(dir, "config.toml");
      writeFileSync(tomlPath, "# prism-config-version: 3\nDEAD_CAT_BOUNCE_GUARD_ENABLED = false\n");
      const env: Record<string, string | undefined> = {};
      applyConfigTomlLayer(dir, env);
      expect(env.DEAD_CAT_BOUNCE_GUARD_ENABLED).toBe("false");

      const cfg = await Effect.runPromise(
        reloadConfigSnapshotStrict(env).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
          ),
        ),
      );
      expect(cfg.deadCatBounceGuardEnabled).toBe(false);
      // The layered value reaches the market gate, which is what the guard reads.
      expect(resolveMarketScanConfig(cfg).deadCatBounceGuardEnabled).toBe(false);

      // Default stays enabled when the key is absent.
      const defaults = await Effect.runPromise(
        reloadConfigSnapshotStrict({}).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({}, { preserveEmptyStrings: true }),
          ),
        ),
      );
      expect(defaults.deadCatBounceGuardEnabled).toBe(true);
      expect(resolveMarketScanConfig(defaults).deadCatBounceGuardEnabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
