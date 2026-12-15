import { describe, expect, it } from "vitest";
import { venueById } from "../engine/venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
} from "../engine/venue-model.js";
import { buildVenueTriageReport } from "../engine/venue-triage.js";

const completeSafety: VenuePoolSafety = {
  blacklisted: false,
  verifiedX: true,
  verifiedY: true,
  freezeDisabledX: true,
  freezeDisabledY: true,
  hasWarning: false,
};

const nullSafety: VenuePoolSafety = {
  blacklisted: null,
  verifiedX: null,
  verifiedY: null,
  freezeDisabledX: null,
  freezeDisabledY: null,
  hasWarning: null,
};

function snapshot(
  overrides: Partial<VenuePoolSnapshot> & { readonly liquidity: VenueLiquidityState },
): VenuePoolSnapshot {
  const venue = overrides.venue ?? "meteora-dlmm";
  return {
    venue,
    poolAddress: "Pool1111111111111111111111111111111111111111",
    programId: venueById(venue).programId,
    tokenX: { mint: "MintX", symbol: "X", decimals: 9, priceUsd: 1 },
    tokenY: { mint: "MintY", symbol: "Y", decimals: 6, priceUsd: 1 },
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    aprPct: 100,
    feeRatePpm: 3000,
    statsSource: "meteora-datapi",
    safety: completeSafety,
    warnings: [],
    observedAt: 1_700_000_000_000,
    source: "test",
    ...overrides,
  };
}

describe("venue triage report", () => {
  it("reports DLMM mechanics and no warnings on a complete snapshot", () => {
    const report = buildVenueTriageReport(
      snapshot({
        liquidity: { kind: "bins", activeBinId: 10, binStep: 20, reservesKnown: true },
      }),
    );
    expect(report.venueLabel).toBe("Meteora DLMM");
    expect(report.mechanics.pricingModel).toBe("bins");
    expect(report.mechanics.positionModel).toBe("position-account");
    expect(report.mechanics.feeAccounting).toBe("claimable-fees");
    expect(report.safetyMetadataComplete).toBe(true);
    expect(report.liquidityKind).toBe("bins");
    expect(report.warnings).toEqual([
      "venue can carry locked/vesting liquidity — read the position's current lock state before relying on exit",
    ]);
  });

  it("warns on missing reserves, unknown liquidity, and unknown stats", () => {
    const binsReport = buildVenueTriageReport(
      snapshot({
        liquidity: { kind: "bins", activeBinId: 10, binStep: 20, reservesKnown: false },
      }),
    );
    expect(binsReport.warnings).toContain("bin reserves were not fetched — bin metrics unknown");

    const unknownReport = buildVenueTriageReport(
      snapshot({ liquidity: { kind: "unknown", reason: "unsupported pool layout" } }),
    );
    expect(unknownReport.liquidityKind).toBe("unknown");
    expect(unknownReport.warnings).toContain("liquidity state unknown: unsupported pool layout");

    const noStats = buildVenueTriageReport(
      snapshot({
        statsSource: "unknown",
        tvlUsd: null,
        volume24hUsd: null,
        fees24hUsd: null,
        feeRatePpm: null,
        tokenX: { mint: "MintX", symbol: null, decimals: null, priceUsd: null },
        tokenY: { mint: "MintY", symbol: null, decimals: null, priceUsd: null },
        liquidity: { kind: "bins", activeBinId: 1, binStep: 10, reservesKnown: true },
      }),
    );
    expect(noStats.warnings).toEqual(
      expect.arrayContaining([
        "stats provenance unknown — fees/TVL/volume cannot drive gates",
        "token decimals unknown — atomic-to-USD valuation unavailable",
        "token USD price missing — valuation unavailable",
        "TVL missing — liquidity gate unmeasurable",
        "24h fees missing — fee gates unmeasurable",
        "24h volume missing — volume authenticity unmeasurable",
        "fee tier missing",
      ]),
    );
  });

  it("flags non-Meteora safety gaps and stats provenance", () => {
    const report = buildVenueTriageReport(
      snapshot({
        venue: "orca-whirlpool",
        statsSource: "orca-api-v2",
        safety: nullSafety,
        liquidity: {
          kind: "ticks",
          currentTick: 100,
          tickSpacing: 64,
          sqrtPriceX64: "18446744073709551616",
          activeLiquidity: "1000",
          feeTierPpm: 3000,
          adaptiveFee: false,
        },
      }),
    );
    expect(report.venueLabel).toBe("Orca Whirlpool");
    expect(report.mechanics.pricingModel).toBe("concentrated-ticks");
    expect(report.mechanics.atomicRebalance).toBe(false);
    expect(report.safetyMetadataComplete).toBe(false);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "safety metadata incomplete for this venue — missing blacklist/verified/freeze fields; run the full on-chain + token-risk screen",
        "non-Meteora stats provenance is not the engine's measured-fee trust tag; do not treat it as datapi",
        "no atomic rebalance — close+reopen changes position identity and pays rent again",
        "venue can carry locked/vesting liquidity — read the position's current lock state before relying on exit",
      ]),
    );
  });

  it("warns on tick sqrt price missing or malformed", () => {
    const missing = buildVenueTriageReport(
      snapshot({
        venue: "raydium-clmm",
        statsSource: "raydium-api-v3",
        safety: completeSafety,
        liquidity: {
          kind: "ticks",
          currentTick: 10,
          tickSpacing: 1,
          sqrtPriceX64: null,
          activeLiquidity: null,
          feeTierPpm: 100,
          adaptiveFee: null,
        },
      }),
    );
    expect(missing.warnings).toContain("tick pool sqrt price missing — mark unavailable");

    const malformed = buildVenueTriageReport(
      snapshot({
        venue: "raydium-clmm",
        statsSource: "raydium-api-v3",
        safety: completeSafety,
        liquidity: {
          kind: "ticks",
          currentTick: 10,
          tickSpacing: 1,
          sqrtPriceX64: "not-a-number",
          activeLiquidity: null,
          feeTierPpm: 100,
          adaptiveFee: null,
        },
      }),
    );
    expect(malformed.warnings).toContain(
      "tick pool sqrt price is not a valid integer string — mark unavailable",
    );
  });

  it("flags embedded fees and constant-product liquidity gaps", () => {
    const report = buildVenueTriageReport(
      snapshot({
        venue: "raydium-cpmm",
        statsSource: "raydium-api-v3",
        safety: nullSafety,
        liquidity: {
          kind: "constant-product",
          reserveXAtomic: null,
          reserveYAtomic: "1000",
          lpSupplyAtomic: "0",
          feeBps: 25,
          status: null,
          locked: true,
        },
      }),
    );
    expect(report.mechanics.feeAccounting).toBe("embedded-in-lp");
    expect(report.mechanics.ranged).toBe(false);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "fees are embedded in LP token redemption value — do not credit separate fee claims or base accrual on top",
        "full-range venue — no range selection, out-of-range tracking, or rebalance",
        "constant-product reserves missing or malformed — mark unavailable",
        "LP supply missing or non-positive — position share unavailable",
        "pool reports locked state — verify withdrawability",
      ]),
    );
  });

  it("warns on explicit adverse safety flags even when metadata is complete", () => {
    const report = buildVenueTriageReport(
      snapshot({
        venue: "meteora-damm-v2",
        statsSource: "meteora-datapi",
        safety: {
          blacklisted: true,
          verifiedX: false,
          verifiedY: false,
          freezeDisabledX: false,
          freezeDisabledY: false,
          hasWarning: false,
        },
        liquidity: {
          kind: "constant-product",
          reserveXAtomic: "10",
          reserveYAtomic: "20",
          lpSupplyAtomic: "100",
          feeBps: 30,
          status: null,
          locked: false,
        },
      }),
    );
    expect(report.safetyMetadataComplete).toBe(true);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "venue data reports is_blacklisted=true — pool must not be admitted",
        "token X reports is_verified=false — not verified",
        "token Y reports is_verified=false — not verified",
        "token X reports freeze_authority_disabled=false — freeze authority enabled",
        "token Y reports freeze_authority_disabled=false — freeze authority enabled",
      ]),
    );
  });

  it("preserves snapshot warnings and flags API pool warnings", () => {
    const report = buildVenueTriageReport(
      snapshot({
        venue: "meteora-damm-v2",
        statsSource: "meteora-datapi",
        safety: { ...completeSafety, hasWarning: true },
        warnings: ["source latency high"],
        liquidity: {
          kind: "constant-product",
          reserveXAtomic: "10",
          reserveYAtomic: "20",
          lpSupplyAtomic: "100",
          feeBps: 30,
          status: null,
          locked: false,
        },
      }),
    );
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "source latency high",
        "venue API flags this pool with a warning",
        "venue can carry locked/vesting liquidity — read the position's current lock state before relying on exit",
      ]),
    );
  });
});
