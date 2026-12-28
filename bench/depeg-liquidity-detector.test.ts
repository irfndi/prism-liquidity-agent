import { describe, expect, it } from "vitest";
import {
  detectDepegAndLiquidityDrain,
  EURC_MINT,
  stablecoinPegCurrency,
} from "../engine/depeg-liquidity-detector.js";
import type { PoolSnapshot, PoolState } from "../engine/types.js";

const config = {
  stablecoinMints: new Set(["USDC", "USDT"]),
  depegAbsoluteUsd: 0.02,
  depegRelativePct: 0.02,
  liquidityDrainPct: 0.5,
  liquidityDrainLookbackSnapshots: 2,
};
const pool: PoolState = {
  address: "pool",
  tokenX: "USDC",
  tokenY: "USDT",
  tokenXSymbol: "USDC",
  tokenYSymbol: "USDT",
  tvlUsd: 400,
  volume24hUsd: 400,
  fees24hUsd: 1,
  apr: 1,
  activeBinId: 1,
  binStep: 10,
  currentPrice: 0.97,
  timestamp: 3,
  statsSource: "datapi",
};
const snapshot = (tvlUsd: number, volume24hUsd: number): PoolSnapshot => ({
  poolAddress: "pool",
  timestamp: 1,
  activeBinId: 1,
  tvlUsd,
  volume24hUsd,
  fees24hUsd: 1,
  apr: 1,
  currentPrice: 1,
  binStep: 10,
  tokenXSymbol: "USDC",
  tokenYSymbol: "USDT",
  statsSource: "datapi",
  binArray: { lowerBinId: 0, upperBinId: 1, bins: [], activeBinId: 1 },
});

describe("W15 depeg and liquidity signals", () => {
  it("detects an allowlisted stablecoin depeg at the configured boundary", async () => {
    const result = await detectDepegAndLiquidityDrain(pool, [], config);
    expect(result.depeg?.tokenMint).toBe("USDC");
  });

  it("does not classify an unallowlisted token or missing history", async () => {
    const result = await detectDepegAndLiquidityDrain({ ...pool, tokenX: "UNKNOWN" }, [], config);
    expect(result.depeg).toBeNull();
    expect(result.liquidityDrain).toBeNull();
  });

  it("counts a measured zero current volume as a full drain", async () => {
    const result = await detectDepegAndLiquidityDrain(
      { ...pool, currentPrice: 1, tvlUsd: 800, volume24hUsd: 0 },
      [snapshot(1000, 1000), snapshot(1000, 1000)],
      { ...config, liquidityDrainPct: 0.1, liquidityDrainLookbackSnapshots: 2 },
    );
    expect(result.liquidityDrain).not.toBeNull();
    expect(result.liquidityDrain?.volumePct).toBe(-1);
  });

  it("detects a drain only with sufficient TVL and volume history", async () => {
    const result = await detectDepegAndLiquidityDrain(
      { ...pool, currentPrice: 1 },
      [snapshot(1000, 1000), snapshot(900, 900)],
      { ...config, liquidityDrainPct: 0.1, liquidityDrainLookbackSnapshots: 2 },
    );
    expect(result.liquidityDrain).toEqual({ tvlPct: -0.6, volumePct: -0.6 });
  });

  it("does not false-alarm on EURC/USDC normal EUR/USD FX rates (~1.05-1.15)", async () => {
    const eurcConfig = {
      ...config,
      stablecoinMints: new Set([EURC_MINT, "USDC", "USDT"]),
    };
    const eurcPool: PoolState = {
      ...pool,
      tokenX: EURC_MINT,
      tokenY: "USDC",
      tokenXSymbol: "EURC",
      tokenYSymbol: "USDC",
    };
    for (const rate of [1.05, 1.08, 1.12, 1.15]) {
      const result = await detectDepegAndLiquidityDrain(
        { ...eurcPool, currentPrice: rate },
        [],
        eurcConfig,
      );
      expect(result.depeg).toBeNull();
    }
    // Reverse leg ordering is symmetric.
    const reverse = await detectDepegAndLiquidityDrain(
      { ...eurcPool, tokenX: "USDC", tokenY: EURC_MINT, currentPrice: 1 / 1.08 },
      [],
      eurcConfig,
    );
    expect(reverse.depeg).toBeNull();
  });

  it("adjudicates EURC against a supplied EUR/USD reference and tags peg currency", async () => {
    expect(stablecoinPegCurrency(EURC_MINT)).toBe("EUR");
    const eurcConfig = {
      ...config,
      stablecoinMints: new Set([EURC_MINT, "USDC"]),
      fxRatesUsd: { EUR: 1.08 },
    };
    const eurcPool: PoolState = {
      ...pool,
      tokenX: EURC_MINT,
      tokenY: "USDC",
      tokenXSymbol: "EURC",
      tokenYSymbol: "USDC",
    };
    expect(
      (await detectDepegAndLiquidityDrain({ ...eurcPool, currentPrice: 1.08 }, [], eurcConfig))
        .depeg,
    ).toBeNull();
    const depeg = (
      await detectDepegAndLiquidityDrain({ ...eurcPool, currentPrice: 1.0 }, [], eurcConfig)
    ).depeg;
    expect(depeg?.tokenMint).toBe(EURC_MINT);
    expect(depeg?.pegCurrency).toBe("EUR");
    expect(depeg?.deviationUsd).toBeCloseTo(0.08, 6);
  });

  it("still detects a same-peg EURC/EURC deviation from 1.00", async () => {
    const eurcConfig = {
      ...config,
      stablecoinMints: new Set([EURC_MINT]),
    };
    const result = await detectDepegAndLiquidityDrain(
      {
        ...pool,
        tokenX: EURC_MINT,
        tokenY: EURC_MINT,
        tokenXSymbol: "EURC",
        tokenYSymbol: "EURC",
        currentPrice: 0.97,
      },
      [],
      eurcConfig,
    );
    expect(result.depeg?.tokenMint).toBe(EURC_MINT);
    expect(result.depeg?.pegCurrency).toBe("EUR");
  });
});
