import { describe, expect, it } from "vitest";
import { formatVenueInspection } from "../cli/venue.js";
import { venueById } from "../engine/venue.js";
import type { VenuePoolSnapshot } from "../engine/venue-model.js";
import { buildVenueTriageReport } from "../engine/venue-triage.js";

function snapshot(): VenuePoolSnapshot {
  return {
    venue: "orca-whirlpool",
    poolAddress: "Pool1111111111111111111111111111111111111111",
    programId: venueById("orca-whirlpool").programId,
    tokenX: { mint: "MintA", symbol: "A", decimals: 9, priceUsd: null },
    tokenY: { mint: "MintB", symbol: null, decimals: null, priceUsd: null },
    tvlUsd: 1234.5,
    volume24hUsd: null,
    fees24hUsd: 10,
    aprPct: null,
    feeRatePpm: 3000,
    statsSource: "orca-api-v2",
    safety: {
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    },
    liquidity: {
      kind: "ticks",
      currentTick: 10,
      tickSpacing: 64,
      sqrtPriceX64: "18446744073709551616",
      activeLiquidity: "100",
      feeTierPpm: 3000,
      adaptiveFee: false,
    },
    warnings: ["source latency high"],
    observedAt: 1_700_000_000_000,
    source: "https://api.orca.so/v2/solana/pools",
  };
}

describe("venue inspect CLI formatter", () => {
  it("formats a found snapshot with mechanics, unknown values, and warnings", () => {
    const snap = snapshot();
    const text = formatVenueInspection({
      found: true,
      snapshot: snap,
      triage: buildVenueTriageReport(snap),
    });
    expect(text).toContain("Orca Whirlpool — Pool1111111111111111111111111111111111111111");
    expect(text).toContain(
      "mechanics: pricing=concentrated-ticks position=position-nft fees=claimable-fees",
    );
    expect(text).toContain("volume24h=unknown");
    expect(text).toContain("apr=unknown");
    expect(text).toContain("Y=unknown(MintB)");
    expect(text).toContain("safety metadata complete: no");
    expect(text).toContain("source latency high");
    expect(text).toContain("triage warnings:");
  });

  it("formats not-found results including blank address and DLMM pointer", () => {
    expect(
      formatVenueInspection({
        found: false,
        poolAddress: "",
        attempted: ["orca-whirlpool"],
      }),
    ).toContain("attempted venues: orca-whirlpool");
    const dlmm = formatVenueInspection({ found: false, poolAddress: "PoolX", attempted: [] });
    expect(dlmm).toContain("attempted venues: none");
    expect(dlmm).toContain("prism pool");
  });
});
