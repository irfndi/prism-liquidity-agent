/**
 * A provider switch must never read as a real TVL move.
 *
 * `statsSource: "geckoterminal"` is a TRUST CLASS shared by two producers that
 * measure TVL differently — DexScreener's `liquidity.usd` and GeckoTerminal's
 * `reserve_in_usd`. A cycle where DexScreener answers followed by one where it
 * fails and GeckoTerminal answers therefore produced two snapshots tagged
 * identically but measured differently, and `computeTvlVelocity` banked the
 * measurement gap as a real liquidity move into the capital-protection EXIT
 * (`tvlVelocity < -TVL_DROP_EXIT_PCT`, default 30%) and the W15 drain detector.
 *
 * The producer is now carried beside the tag (`statsProvider`) through the
 * snapshot row (schema v53), and `hasCompatibleMeasuredStatsSource` requires
 * both to agree. These cases are the review's catch test: today the first one
 * returns a nonzero velocity.
 */
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { describe, expect, it } from "vitest";
import { detectDepegAndLiquidityDrain } from "../engine/depeg-liquidity-detector.js";
import { enrichPoolFromDexscreener } from "../engine/dexscreener-service.js";
import { enrichPoolFromGecko } from "../engine/gecko-terminal-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { evaluateStatsSourceComparableKernel } from "../engine/blood-provenance-kernels.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import {
  type BinArray,
  type MeasuredStatsProvenance,
  type PoolSnapshot,
  type PoolState,
} from "../engine/types.js";

const BINS: BinArray = {
  lowerBinId: 90,
  upperBinId: 110,
  activeBinId: 100,
  binStep: 10,
  bins: [],
};

/** Same on-chain pool, no stats overlay: the two enrich paths differ only in
 *  HOW they measured TVL/volume. */
function basePool(): PoolState {
  return {
    address: "pool-provider-switch",
    tokenX: SOL_MINT,
    tokenY: USDC_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 50_000,
    volume24hUsd: 1_000,
    fees24hUsd: 10,
    apr: 7,
    activeBinId: 100,
    binStep: 10,
    currentPrice: 150,
    timestamp: 1_000,
    statsSource: "heuristic",
  };
}

/** The same pool measured by the two providers: DexScreener reads TVL $50k /
 *  volume 1k, GeckoTerminal reads $90k / 4k — a ~44% TVL and ~75% volume gap,
 *  comfortably past the 30% TVL-drop EXIT floor. That is what makes the miss
 *  comparable to the bug: pre-fix the gap IS banked. */
const DEX_VIA_DEXSCREENER = enrichPoolFromDexscreener(basePool(), {
  tvlUsd: 50_000,
  volume24hUsd: 1_000,
  fees24hUsd: 5,
  basePriceUsd: 150,
  quotePriceUsd: 1,
});
const SAME_VIA_GECKO = enrichPoolFromGecko(basePool(), {
  tvlUsd: 90_000,
  volume24hUsd: 4_000,
  fees24hUsd: 5,
  basePriceUsd: 150,
  quotePriceUsd: 1,
});

async function tvlVelocity(pool: PoolState, reference: PoolState): Promise<number> {
  const comparable = await evaluateStatsSourceComparableKernel(
    { source: pool.statsSource, provider: pool.statsProvider },
    { source: reference.statsSource, provider: reference.statsProvider },
  );
  return DLMMStrategy.computeMetrics(
    pool,
    BINS,
    reference.tvlUsd,
    undefined,
    comparable,
    replayVolumeAuthFeeBandForPool(pool),
  ).tvlVelocity;
}

describe("stats provenance — the producer is part of the comparability", () => {
  it("stamps the two secondary producers distinctly under the shared tag", async () => {
    expect(DEX_VIA_DEXSCREENER.statsSource).toBe("geckoterminal");
    expect(SAME_VIA_GECKO.statsSource).toBe("geckoterminal");
    expect(DEX_VIA_DEXSCREENER.statsProvider).toBe("dexscreener");
    expect(SAME_VIA_GECKO.statsProvider).toBe("geckoterminal");
  });

  it("computes NO TVL velocity across a DexScreener -> GeckoTerminal switch", async () => {
    expect(await tvlVelocity(SAME_VIA_GECKO, DEX_VIA_DEXSCREENER)).toBe(0);
    // ...and the reverse direction too.
    expect(await tvlVelocity(DEX_VIA_DEXSCREENER, SAME_VIA_GECKO)).toBe(0);
  });

  it("still measures a real move within one provider", async () => {
    const later = enrichPoolFromGecko(basePool(), {
      tvlUsd: 45_000,
      volume24hUsd: 1_000,
      fees24hUsd: 5,
      basePriceUsd: 150,
      quotePriceUsd: 1,
    });
    // 90k -> 45k through the SAME producer is exactly the -50% drain the exit
    // exists for; it must keep working.
    expect(await tvlVelocity(later, SAME_VIA_GECKO)).toBeCloseTo(-0.5, 10);
  });

  it("keeps comparing legacy observations that record no producer", async () => {
    const legacyPool: PoolState = { ...basePool(), tvlUsd: 100, statsSource: "datapi" };
    // Pre-v53 rows carry no producer on either side: the tag comparison is the
    // most we can honestly do, so replay of old snapshots is unchanged.
    expect(
      await tvlVelocity(legacyPool, { ...basePool(), tvlUsd: 200, statsSource: "datapi" }),
    ).toBe(-0.5);
  });

  it("rejects every unmeasured or mismatched pairing", async () => {
    const dex = { source: "geckoterminal" as const, provider: "dexscreener" as const };
    const gecko = { source: "geckoterminal" as const, provider: "geckoterminal" as const };
    const datapi = { source: "datapi" as const, provider: undefined };
    const heuristic = { source: "heuristic" as const, provider: undefined };
    const legacyGecko = { source: "geckoterminal" as const, provider: undefined };
    const comparable = (left: MeasuredStatsProvenance, right: MeasuredStatsProvenance) =>
      evaluateStatsSourceComparableKernel(left, right);
    expect(await comparable(dex, dex)).toBe(true);
    expect(await comparable(dex, gecko)).toBe(false);
    expect(await comparable(datapi, datapi)).toBe(true);
    expect(await comparable(datapi, gecko)).toBe(false);
    expect(await comparable(heuristic, heuristic)).toBe(false);
    expect(await comparable(legacyGecko, legacyGecko)).toBe(true);
    expect(await comparable(legacyGecko, gecko)).toBe(true);
    expect(
      await evaluateStatsSourceComparableKernel({ source: undefined, provider: undefined }, datapi),
    ).toBe(false);
  });
});

describe("W15 drain detector — a provider switch is not a drain", () => {
  const config = {
    stablecoinMints: new Set([USDC_MINT]),
    depegAbsoluteUsd: 0.02,
    depegRelativePct: 0.02,
    liquidityDrainPct: 0.3,
    liquidityDrainLookbackSnapshots: 2,
  };

  function snapshotOf(pool: PoolState, timestamp: number): PoolSnapshot {
    return {
      poolAddress: pool.address,
      timestamp,
      activeBinId: pool.activeBinId,
      tvlUsd: pool.tvlUsd,
      volume24hUsd: pool.volume24hUsd,
      fees24hUsd: pool.fees24hUsd,
      apr: pool.apr,
      currentPrice: pool.currentPrice,
      binStep: pool.binStep,
      tokenXSymbol: pool.tokenXSymbol,
      tokenYSymbol: pool.tokenYSymbol,
      statsSource: pool.statsSource,
      statsProvider: pool.statsProvider,
      binArray: BINS,
    };
  }

  it("reports no drain when the reference rows came from the other provider", async () => {
    // Both TVL (-44%) and volume (-75%) fall past the threshold, so the ONLY
    // thing that can suppress the signal is the producer mismatch.
    const current: PoolState = { ...DEX_VIA_DEXSCREENER, currentPrice: 1, timestamp: 3_000 };
    const history = [snapshotOf(SAME_VIA_GECKO, 1_000), snapshotOf(SAME_VIA_GECKO, 2_000)];
    const result = await detectDepegAndLiquidityDrain(current, history, config);
    expect(result.liquidityDrain).toBeNull();
  });

  it("still reports the same numbers as a drain when one provider measured both", async () => {
    const drained: PoolState = {
      ...SAME_VIA_GECKO,
      tvlUsd: 50_000,
      volume24hUsd: 1_000,
      currentPrice: 1,
      timestamp: 3_000,
    };
    const history = [snapshotOf(SAME_VIA_GECKO, 1_000), snapshotOf(SAME_VIA_GECKO, 2_000)];
    const result = await detectDepegAndLiquidityDrain(drained, history, config);
    expect(result.liquidityDrain).not.toBeNull();
  });
});
