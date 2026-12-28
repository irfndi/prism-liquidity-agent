import { describe, expect, it } from "vitest";
import { toDiscoveredPool } from "../engine/adapter/discovery.js";
import {
  computePoolScore,
  poolScoreInputFromDiscoveredPool,
  triagePoolCandidates,
  type PoolScoreInput,
} from "../engine/pool-score.js";

function scoreDiscovered(pool: DiscoveredPool, nowMs: number) {
  return computePoolScore(poolScoreInputFromDiscoveredPool(pool, { nowMs }));
}
import type { DiscoveredPool } from "../engine/contracts/adapter-types.js";

const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

/** Healthy certified-Data-API pool: $1M TVL, 100% daily turnover, 0.5%/day gross fees. */
function healthyInput(overrides: Partial<PoolScoreInput> = {}): PoolScoreInput {
  return {
    poolAddress: "Healthy1111111111111111111111111111111111",
    tvlUsd: 1_000_000,
    volume24hUsd: 1_000_000,
    fees24hUsd: 5_000,
    statsSource: "datapi",
    volumeWindowsUsd: { "24h": 1_000_000, "1h": 50_000 },
    feeYieldWindowsPct: { "24h": 0.5, "12h": 0.25, "1h": 0.5 / 24 },
    feeWindowsUsd: { "24h": 5_000, "12h": 2_500, "1h": 5_000 / 24 },
    protocolFeeWindowsUsd: { "24h": 500, "12h": 250, "1h": 500 / 24 },
    baseFeePct: 0.2,
    dynamicFeePct: 0,
    createdAtMs: NOW_MS - 7 * DAY_MS,
    nowMs: NOW_MS,
    ...overrides,
  };
}

describe("computePoolScore — healthy certified pool", () => {
  it("scores every supplied component and renormalizes the unknown LP-activity component out", async () => {
    const result = await computePoolScore(healthyInput());
    expect(result.modelVersion).toBe("prism-pool-score-v1");
    expect(result.official).toBe(false);
    expect(result.status).toBe("provisional"); // lpActivity unknown (no snapshots)
    expect(result.known.lpActivity).toBe(false);
    expect(result.components.lpActivity).toBeNull();
    expect(result.knownWeight).toBeCloseTo(0.8, 10);
    expect(result.penalties).toEqual([]);
    expect(result.penaltyBps).toBe(10_000);
    // Liquidity: log10($1M) saturates the depth curve.
    expect(result.components.liquidity).toBe(100);
    // LP fees: 0.5%/day gross, 10% protocol => 0.45%/day LP, stable across windows.
    expect(result.known.lpFees).toBe(true);
    expect(result.known.protocolFees).toBe(true);
    expect(result.metrics.lpFeesSource).toBe("fees-minus-protocol");
    expect(result.metrics.lpFeeDailyPctStable).toBeCloseTo(0.45, 3);
    expect(result.components.lpFees).toBeCloseTo(100 * (1 - Math.exp(-0.45 / 0.5)), 1);
    // Trading: turnover 1.0/day, recent 1h annualized turnover 1.2/day.
    expect(result.metrics.turnover24h).toBeCloseTo(1, 10);
    expect(result.metrics.turnoverAcceleration).toBeCloseTo(1.2, 6);
    expect(result.components.tradingActivity).not.toBeNull();
    // Final = renormalized weighted average (penalty none).
    const components = result.components;
    const weighted =
      (0.3 * (components.tradingActivity ?? 0) +
        0.3 * (components.lpFees ?? 0) +
        0.2 * (components.liquidity ?? 0)) /
      0.8;
    expect(result.score).toBeCloseTo(weighted, 1);
  });

  it("is ready only when all four components are known", async () => {
    const result = await computePoolScore(
      healthyInput({
        snapshots: [
          { timestampMs: NOW_MS - 2 * 60 * 60 * 1000, tvlUsd: 1_000_000 },
          { timestampMs: NOW_MS - 60 * 60 * 1000, tvlUsd: 1_050_000 },
        ],
      }),
    );
    expect(result.status).toBe("ready");
    expect(result.knownWeight).toBe(1);
    expect(result.components.lpActivity).not.toBeNull();
  });

  it("is deterministic and snapshot-order invariant", async () => {
    const snapshots = [
      { timestampMs: NOW_MS - 3 * 60 * 60 * 1000, tvlUsd: 900_000 },
      { timestampMs: NOW_MS - 2 * 60 * 60 * 1000, tvlUsd: 950_000 },
      { timestampMs: NOW_MS - 60 * 60 * 1000, tvlUsd: 1_000_000 },
    ];
    const forward = await computePoolScore(healthyInput({ snapshots }));
    const reversed = await computePoolScore(healthyInput({ snapshots: [...snapshots].reverse() }));
    expect(reversed).toEqual(forward);
    expect(await computePoolScore(healthyInput({ snapshots }))).toEqual(forward);
  });
});

describe("computePoolScore — unknown data is never fabricated", () => {
  it("returns insufficient_data with no score when nothing is known", async () => {
    const result = await computePoolScore({ statsSource: "datapi" });
    expect(result.score).toBeNull();
    expect(result.status).toBe("insufficient_data");
    expect(result.components).toEqual({
      tradingActivity: null,
      lpActivity: null,
      lpFees: null,
      liquidity: null,
    });
    expect(result.knownWeight).toBe(0);
    // Unknown depth is not "thin": no thin/wash tier fires on absent data.
    expect(result.penalties).not.toContain("thin-tvl");
    expect(result.penalties).not.toContain("low-tvl-high-volume");
  });

  it("treats non-finite and negative inputs as unknown, not zero", async () => {
    const result = await computePoolScore({
      tvlUsd: Number.NaN,
      volume24hUsd: -5,
      fees24hUsd: Number.POSITIVE_INFINITY,
      statsSource: "datapi",
      binUtilization: 2,
    });
    expect(result.score).toBeNull();
    expect(result.known.binUtilization).toBe(false);
  });

  it("never scores modeled (non-datapi) fees, but still scores measured trading/liquidity", async () => {
    const result = await computePoolScore(
      healthyInput({ statsSource: "geckoterminal", feesMeasured: undefined }),
    );
    expect(result.components.lpFees).toBeNull();
    expect(result.known.lpFees).toBe(false);
    expect(result.metrics.lpFeesSource).toBeNull();
    expect(result.metrics.feeRateBps).toBeNull();
    expect(result.penalties).not.toContain("fee-rate-outlier");
    expect(result.components.tradingActivity).not.toBeNull();
    expect(result.components.liquidity).not.toBeNull();
    expect(result.knownWeight).toBeCloseTo(0.5, 10);
  });

  it("labels gross-fee fallback honestly when protocol fees are not plumbed", async () => {
    const result = await computePoolScore(healthyInput({ protocolFeeWindowsUsd: undefined }));
    expect(result.known.lpFees).toBe(true);
    expect(result.known.protocolFees).toBe(false);
    expect(result.metrics.lpFeesSource).toBe("gross-fees-protocol-unknown");
    // Gross 0.5%/day (not the 0.45 net figure).
    expect(result.metrics.lpFeeDailyPctStable).toBeCloseTo(0.5, 3);
  });

  it("marks tx counts unknown unless the caller supplies them, and never fetches", async () => {
    const withoutTx = await computePoolScore(healthyInput());
    expect(withoutTx.known.txCounts).toBe(false);
    const withTx = await computePoolScore(
      healthyInput({ recentTxCount: 2_000, recentUniqueTraders: 400 }),
    );
    expect(withTx.known.txCounts).toBe(true);
    expect(withTx.components.tradingActivity ?? 0).toBeGreaterThan(
      withoutTx.components.tradingActivity ?? 0,
    );
  });
});

describe("computePoolScore — LP activity proxy", () => {
  it("scores a price-deflated TVL trend blended with bin utilization", async () => {
    const result = await computePoolScore(
      healthyInput({
        snapshots: [
          {
            timestampMs: NOW_MS - 2 * 60 * 60 * 1000,
            tvlUsd: 1_000_000,
            currentPriceUsd: 2,
            binUtilization: 0.5,
          },
          {
            timestampMs: NOW_MS - 60 * 60 * 1000,
            tvlUsd: 1_100_000,
            currentPriceUsd: 2,
            binUtilization: 0.8,
          },
        ],
      }),
    );
    expect(result.known.lpActivity).toBe(true);
    expect(result.metrics.snapshotPriceAdjusted).toBe(true);
    expect(result.metrics.snapshotTvlChangePct).toBeCloseTo(10, 6);
    // trend +10% => 60; binUtil 0.8 => 80; blend 0.6/0.4 => 68.
    expect(result.components.lpActivity).toBeCloseTo(68, 6);
  });

  it("nets price moves out: TVL doubling with price doubling is flat LP activity", async () => {
    const result = await computePoolScore(
      healthyInput({
        snapshots: [
          { timestampMs: NOW_MS - 2 * 60 * 60 * 1000, tvlUsd: 1_000_000, currentPriceUsd: 2 },
          { timestampMs: NOW_MS - 60 * 60 * 1000, tvlUsd: 2_000_000, currentPriceUsd: 4 },
        ],
      }),
    );
    expect(result.metrics.snapshotTvlChangePct).toBeCloseTo(0, 6);
    expect(result.components.lpActivity).toBeCloseTo(50, 6);
  });

  it("is unknown below two snapshots or a 15m span, with a history penalty only when history was supplied", async () => {
    const one = await computePoolScore(
      healthyInput({ snapshots: [{ timestampMs: NOW_MS - 60_000, tvlUsd: 1_000_000 }] }),
    );
    expect(one.known.lpActivity).toBe(false);
    expect(one.penalties).toContain("insufficient-snapshot-history");
    expect(one.penaltyBps).toBe(9000);

    const shortSpan = await computePoolScore(
      healthyInput({
        snapshots: [
          { timestampMs: NOW_MS - 5 * 60_000, tvlUsd: 1_000_000 },
          { timestampMs: NOW_MS, tvlUsd: 1_100_000 },
        ],
      }),
    );
    expect(shortSpan.known.lpActivity).toBe(false);

    const absent = await computePoolScore(healthyInput({ snapshots: undefined }));
    expect(absent.known.lpActivity).toBe(false);
    expect(absent.penalties).not.toContain("insufficient-snapshot-history");
  });
});

describe("computePoolScore — LP fee stability and anti-outlier (#710 alignment)", () => {
  it("damps a one-window fee spike via min/harmonic stability instead of crowning it", async () => {
    const result = await computePoolScore({
      tvlUsd: 1_000_000,
      volume24hUsd: 500_000,
      fees24hUsd: 1_000,
      statsSource: "datapi",
      // 24h daily fee 0.1%/day, 1h daily fee 5%/day (a spike print).
      feeYieldWindowsPct: { "24h": 0.1, "1h": 5 / 24 },
    });
    expect(result.metrics.lpFeeDailyPctMin).toBeCloseTo(0.1, 6);
    expect(result.metrics.lpFeeDailyPctStable ?? 99).toBeLessThan(0.2);
    expect(result.components.lpFees ?? 100).toBeLessThan(35);
  });

  it("does not penalize a SOLC/SOL-style high-fee pool inside its configured fee band", async () => {
    const result = await computePoolScore({
      tvlUsd: 2_000_000,
      volume24hUsd: 100_000,
      fees24hUsd: 3_190, // 319 bps fee rate
      statsSource: "datapi",
      baseFeePct: 2, // binStep-100 base fee
      dynamicFeePct: 1.69,
      createdAtMs: NOW_MS - 30 * DAY_MS,
      nowMs: NOW_MS,
    });
    expect(result.metrics.feeRateBps).toBe(319);
    expect(result.metrics.feeRateCeilingBps).toBe(469); // max(200, 200+169+100)
    expect(result.penalties).not.toContain("fee-rate-outlier");
    expect(result.penaltyBps).toBe(10_000);
  });

  it("penalizes a fee rate above the configured ceiling (6000 bps tier)", async () => {
    const result = await computePoolScore({
      tvlUsd: 2_000_000,
      volume24hUsd: 100_000,
      fees24hUsd: 4_700, // 470 bps > 469 bps ceiling
      statsSource: "datapi",
      baseFeePct: 2,
      dynamicFeePct: 1.69,
      createdAtMs: NOW_MS - 30 * DAY_MS,
      nowMs: NOW_MS,
    });
    expect(result.metrics.feeRateBps).toBe(470);
    expect(result.penalties).toContain("fee-rate-outlier");
    expect(result.penaltyBps).toBe(6000);
  });

  it("falls back to the legacy 2% ceiling when fee config is unknown", async () => {
    const result = await computePoolScore({
      tvlUsd: 1_000_000,
      volume24hUsd: 10_000,
      fees24hUsd: 250, // 250 bps
      statsSource: "datapi",
    });
    expect(result.metrics.feeRateCeilingBps).toBe(200);
    expect(result.penalties).toContain("fee-rate-outlier");
  });
});

describe("computePoolScore — anti-wash / anti-thin penalties", () => {
  it("scores a thin QUOTA-like pool ($43 TVL, huge turnover) low despite saturating ratios", async () => {
    const result = await computePoolScore({
      tvlUsd: 43,
      volume24hUsd: 200_000,
      fees24hUsd: 4_000,
      statsSource: "datapi",
      createdAtMs: NOW_MS - 30 * DAY_MS,
      nowMs: NOW_MS,
    });
    expect(result.components.liquidity).toBe(0);
    expect(result.penalties).toContain("thin-tvl");
    expect(result.penalties).toContain("volume-turnover-outlier");
    expect(result.penalties).toContain("low-tvl-high-volume");
    expect(result.penaltyBps).toBe(2500);
    expect(result.score ?? 100).toBeLessThan(25);
  });

  it("tiers turnover outliers (5-10x damped, >10x halved)", async () => {
    const elevated = await computePoolScore(
      healthyInput({
        volume24hUsd: 6_000_000,
        volumeWindowsUsd: { "24h": 6_000_000 },
        fees24hUsd: 30_000, // 50 bps fee rate: inside the band, isolating turnover
        feeYieldWindowsPct: undefined,
        feeWindowsUsd: undefined,
        protocolFeeWindowsUsd: undefined,
      }),
    );
    expect(elevated.penalties).toContain("volume-turnover-outlier");
    expect(elevated.penaltyBps).toBe(7500);

    const extreme = await computePoolScore(
      healthyInput({
        volume24hUsd: 20_000_000,
        volumeWindowsUsd: { "24h": 20_000_000 },
        fees24hUsd: 100_000,
        feeYieldWindowsPct: undefined,
        feeWindowsUsd: undefined,
        protocolFeeWindowsUsd: undefined,
      }),
    );
    expect(extreme.penaltyBps).toBe(5000);
  });

  it("penalizes young pools only when age is known", async () => {
    const young = await computePoolScore(healthyInput({ createdAtMs: NOW_MS - 30 * 60_000 }));
    expect(young.known.age).toBe(true);
    expect(young.metrics.ageHours).toBe(0);
    expect(young.penalties).toContain("young-pool");
    expect(young.penaltyBps).toBe(7000);

    const dayOld = await computePoolScore(healthyInput({ createdAtMs: NOW_MS - 12 * 60 * 60_000 }));
    expect(dayOld.penaltyBps).toBe(8500);

    const unknownAge = await computePoolScore(
      healthyInput({ createdAtMs: undefined, nowMs: undefined }),
    );
    expect(unknownAge.known.age).toBe(false);
    expect(unknownAge.penalties).not.toContain("young-pool");
  });

  it("keeps every score clamped to [0, 100] over a deterministic pseudo-random sweep", async () => {
    let seed = 0x1234_5678;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const penaltyTiers = new Set([2500, 5000, 6000, 7000, 7500, 8500, 9000, 10_000]);
    for (let i = 0; i < 250; i++) {
      const result = await computePoolScore({
        tvlUsd: next() * 2_000_000,
        volume24hUsd: next() * 5_000_000,
        fees24hUsd: next() * 20_000,
        statsSource: next() > 0.3 ? "datapi" : "geckoterminal",
        baseFeePct: next() * 3,
        dynamicFeePct: next() * 2,
        binUtilization: next(),
        createdAtMs: NOW_MS - Math.floor(next() * 40) * DAY_MS,
        nowMs: NOW_MS,
        recentTxCount: Math.floor(next() * 5_000),
      });
      if (result.score !== null) {
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
      }
      for (const component of Object.values(result.components)) {
        if (component !== null) {
          expect(component).toBeGreaterThanOrEqual(0);
          expect(component).toBeLessThanOrEqual(100);
        }
      }
      expect(penaltyTiers.has(result.penaltyBps)).toBe(true);
    }
  });
});

describe("poolScoreInputFromDiscoveredPool + discovery plumbing (payload -> score -> triage)", () => {
  const discovered: DiscoveredPool = {
    address: "PoolScoreE2E11111111111111111111111111111111",
    tvlUsd: 1_000_000,
    volume24hUsd: 1_000_000,
    fees24hUsd: 5_000,
    fees1hUsd: 5_000 / 24,
    apr: 182,
    binStep: 100,
    volumeWindows: { "24h": 1_000_000, "1h": 50_000 },
    feeYieldWindows: { "24h": 0.5, "12h": 0.25 },
    feeWindowsUsd: { "24h": 5_000, "12h": 2_500 },
    protocolFeeWindowsUsd: { "24h": 500, "12h": 250 },
    baseFeePct: 2,
    dynamicFeePct: 1.69,
    tokenX: "So11111111111111111111111111111111111111112",
    tokenY: "TokenY1111111111111111111111111111111111111",
    createdAtMs: NOW_MS - 7 * DAY_MS,
  };

  it("scores a discovered universe row with protocol-subtracted LP fees", async () => {
    const result = await scoreDiscovered(discovered, NOW_MS);
    expect(result.poolAddress).toBe(discovered.address);
    expect(result.metrics.lpFeesSource).toBe("fees-minus-protocol");
    expect(result.score).not.toBeNull();
  });

  it("carries fee/protocol-fee USD windows from the raw Data API payload with no extra fetch", async () => {
    const window = (value: number, scale = 1) => ({
      "30m": value * 0.02 * scale,
      "1h": value * 0.04 * scale,
      "2h": value * 0.08 * scale,
      "4h": value * 0.16 * scale,
      "12h": value * 0.5 * scale,
      "24h": value * scale,
    });
    const payload = {
      address: discovered.address,
      name: "SOLC/SOL",
      token_x: {
        address: discovered.tokenY,
        name: "SOLC",
        symbol: "SOLC",
        decimals: 9,
        is_verified: true,
        holders: 5_000,
        freeze_authority_disabled: true,
        total_supply: 1_000_000,
        price: 1,
        market_cap: 1_000_000,
      },
      token_y: {
        address: discovered.tokenX,
        name: "Wrapped SOL",
        symbol: "SOL",
        decimals: 9,
        is_verified: true,
        holders: 900_000,
        freeze_authority_disabled: true,
        total_supply: 600_000_000,
        price: 150,
        market_cap: 90_000_000_000,
      },
      reserve_x: "reserveX",
      reserve_y: "reserveY",
      token_x_amount: 1,
      token_y_amount: 1,
      created_at: NOW_MS - 7 * DAY_MS,
      reward_mint_x: "11111111111111111111111111111111",
      reward_mint_y: "11111111111111111111111111111111",
      pool_config: {
        bin_step: 100,
        base_fee_pct: 2,
        max_fee_pct: 0,
        protocol_fee_pct: 5,
        collect_fee_mode: 0,
      },
      dynamic_fee_pct: 1.69,
      tvl: 1_000_000,
      current_price: 150,
      apr: 182,
      apy: 182,
      has_farm: false,
      farm_apr: 0,
      farm_apy: 0,
      volume: window(1_000_000),
      fees: window(5_000),
      protocol_fees: window(500),
      fee_tvl_ratio: {
        "30m": 0.5 / 48,
        "1h": 0.5 / 24,
        "2h": 0.5 / 12,
        "4h": 0.5 / 6,
        "12h": 0.25,
        "24h": 0.5,
      },
      cumulative_metrics: { volume: 10_000_000, fees: 50_000 },
      is_blacklisted: false,
      tags: [],
      launchpad: "",
    };
    const mapped = toDiscoveredPool(payload);
    expect(mapped.feeWindowsUsd?.["24h"]).toBe(5_000);
    expect(mapped.protocolFeeWindowsUsd?.["24h"]).toBe(500);
    const scored = await scoreDiscovered(mapped, NOW_MS);
    expect(scored.metrics.lpFeesSource).toBe("fees-minus-protocol");
    expect(scored.metrics.lpFeeDailyPctStable).toBeCloseTo(0.45, 2);
  });
});

describe("triagePoolCandidates — held/watchlist first, score, exploration", () => {
  const candidate = (poolAddress: string, score: number | null) => ({ poolAddress, score });

  it("never skips held or watchlist pools, even over the limit and with the worst scores", async () => {
    const result = triagePoolCandidates(
      [candidate("held", 0), candidate("watched", 1), candidate("hot", 100), candidate("warm", 90)],
      { heldPoolAddresses: ["held"], watchlistPoolAddresses: ["watched"], limit: 1 },
    );
    expect(result.selected.map((entry) => entry.poolAddress)).toEqual(["held", "watched"]);
    expect(result.selected.map((entry) => entry.tier)).toEqual(["held", "watchlist"]);
    expect(result.deferred.map((entry) => entry.poolAddress)).toEqual(["hot", "warm"]);
    expect(result.heldCount).toBe(1);
    expect(result.watchlistCount).toBe(1);
  });

  it("orders held before watchlist before scored new pools, unknown-scores last", async () => {
    const result = triagePoolCandidates(
      [
        candidate("new-low", 10),
        candidate("new-unknown", null),
        candidate("new-top", 95),
        candidate("watched", 50),
        candidate("held", 55),
      ],
      { heldPoolAddresses: ["held"], watchlistPoolAddresses: ["watched"] },
    );
    expect(result.selected.map((entry) => entry.poolAddress)).toEqual([
      "held",
      "watched",
      "new-top",
      "new-low",
      "new-unknown",
    ]);
    expect(result.deferred).toEqual([]);
  });

  it("reserves exploration slots for unknown-score pools under a limit", async () => {
    const result = triagePoolCandidates(
      [
        candidate("a", 90),
        candidate("b", 80),
        candidate("c", 70),
        candidate("d", 60),
        candidate("mystery", null),
      ],
      { limit: 3, explorationQuota: 1 },
    );
    expect(result.selected.map((entry) => entry.poolAddress)).toEqual(["a", "b", "mystery"]);
    expect(result.selected.map((entry) => entry.tier)).toEqual(["score", "score", "exploration"]);
    expect(result.explorationSelected).toBe(1);
    expect(result.deferred.map((entry) => entry.poolAddress)).toEqual(["c", "d"]);
  });

  it("without an exploration quota, unknown-score pools defer under the limit", async () => {
    const result = triagePoolCandidates(
      [candidate("a", 90), candidate("b", 80), candidate("mystery", null)],
      { limit: 2 },
    );
    expect(result.selected.map((entry) => entry.poolAddress)).toEqual(["a", "b"]);
    expect(result.deferred.map((entry) => entry.poolAddress)).toEqual(["mystery"]);
  });

  it("is permutation-invariant and deterministic on ties", async () => {
    const base = [
      candidate("p1", 50),
      candidate("p2", 50),
      candidate("p3", 50),
      candidate("p4", 90),
      candidate("p5", null),
    ];
    const options = { limit: 4, explorationQuota: 1 };
    const expected = triagePoolCandidates(base, options);
    const permutations = [
      [...base].reverse(),
      [base[2], base[4], base[0], base[3], base[1]],
      [base[4], base[3], base[2], base[1], base[0]],
    ];
    for (const permutation of permutations) {
      const shuffled = permutation.filter((entry) => entry !== undefined);
      expect(triagePoolCandidates(shuffled, options)).toEqual(expected);
    }
    // Score ties break by address ascending.
    expect(expected.selected.map((entry) => entry.poolAddress)).toContain("p1");
  });

  it("dedupes repeat addresses and ignores held/watchlist addresses not in the candidate set", async () => {
    const result = triagePoolCandidates(
      [candidate("dup", 10), candidate("dup", 99), candidate("other", 50)],
      { heldPoolAddresses: ["absent-held"], watchlistPoolAddresses: ["absent-watched"] },
    );
    expect(result.selected.map((entry) => entry.poolAddress)).toEqual(["other", "dup"]);
    expect(result.heldCount).toBe(0);
    expect(result.watchlistCount).toBe(0);
  });

  it("held wins over watchlist when a pool is in both sets", async () => {
    const result = triagePoolCandidates([candidate("both", 42)], {
      heldPoolAddresses: ["both"],
      watchlistPoolAddresses: ["both"],
    });
    expect(result.selected[0]?.tier).toBe("held");
    expect(result.heldCount).toBe(1);
    expect(result.watchlistCount).toBe(0);
  });
});
