import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  frozenSolBidObservationIsFilled as solBidObservationIsFilled,
  frozenSolBidWidthFeasible,
} from "../scripts/blood/oracle-sol-bid.js";
import { ConfigLive, ConfigService, clearConfigWarnings } from "../engine/config-service.js";
import {
  SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
  isSolBidOnchainFeasible,
  resolveSolBidBand,
  solBidFillAnchorKey,
  solBidFillMarkerMatches,
  solBidFillMetadataKey,
  solBidPaperCloseCostsUsd,
  solBidResearchActive,
} from "../engine/sol-bid-research.js";
async function loadConfig() {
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

describe("resolveSolBidBand (deep flat SOL bid geometry)", () => {
  it("places a 71% depth band wholly below market at binStep 200", () => {
    const band = resolveSolBidBand({ binStep: 200, depthPct: 0.71 }, frozenSolBidWidthFeasible);
    expect(band.feasible).toBe(true);
    if (!band.feasible) return;
    // ln(0.29)/ln(1.02)=62.18 -> ceil 63 (already odd).
    expect(band.requiredBinCount).toBe(63);
    expect(band.binCount).toBe(63);
    expect(band.binCount % 2).toBe(1);
    expect(band.halfWidthBins).toBe(31);
    expect(band.dipOffsetBins).toBe(-32);
    expect(band.dipOffsetBins + band.halfWidthBins).toBe(-1); // upper = active-1
    expect(band.dipOffsetBins - band.halfWidthBins).toBe(-63); // lower = active-63
    const drop = 1 - Math.pow(1 + 200 / 10_000, -band.binCount);
    expect(drop).toBeGreaterThanOrEqual(0.71);
    expect(band.coveredDropPct).toBeCloseTo(drop, 12);
    expect(band.onchainFeasible).toBe(true);
  });

  it("allows the paper risk-cap width but records live single-position infeasibility", () => {
    const band = resolveSolBidBand(
      { binStep: 100, depthPct: 0.71, maxWidthBins: 201 },
      frozenSolBidWidthFeasible,
    );
    expect(band.feasible).toBe(true);
    if (!band.feasible) return;
    expect(band.binCount).toBe(125);
    expect(band.onchainFeasible).toBe(false);
    expect(isSolBidOnchainFeasible(band.binCount)).toBe(false);
    const drop = 1 - Math.pow(1 + 100 / 10_000, -band.binCount);
    expect(drop).toBeGreaterThanOrEqual(0.71);
  });

  it("rejects widths beyond the configured cap instead of shrinking silently", () => {
    const band = resolveSolBidBand(
      { binStep: 50, depthPct: 0.71, maxWidthBins: 201 },
      frozenSolBidWidthFeasible,
    );
    expect(band.feasible).toBe(false);
    if (band.feasible) return;
    expect(band.reason).toBe("width-exceeded");
    expect(band.requiredBinCount).toBeGreaterThan(201);
    // The default cap is the on-chain single-position width (70 -> max odd 69).
    const defaultCap = resolveSolBidBand(
      { binStep: 100, depthPct: 0.71 },
      frozenSolBidWidthFeasible,
    );
    expect(defaultCap.feasible).toBe(false);
  });

  it("rejects malformed inputs and enforces the 3-bin minimum", () => {
    for (const input of [
      { binStep: 0, depthPct: 0.5 },
      { binStep: Number.NaN, depthPct: 0.5 },
      { binStep: 100, depthPct: 0 },
      { binStep: 100, depthPct: 1 },
      { binStep: 100, depthPct: 0.5, maxWidthBins: 2 },
    ]) {
      const result = resolveSolBidBand(input, frozenSolBidWidthFeasible);
      expect(result.feasible).toBe(false);
      if (!result.feasible) expect(result.reason).toBe("invalid-input");
    }
    // Tiny depth at a coarse binStep still yields at least a 3-bin range.
    const tiny = resolveSolBidBand({ binStep: 100, depthPct: 0.0001 }, frozenSolBidWidthFeasible);
    expect(tiny.feasible).toBe(true);
    if (tiny.feasible) expect(tiny.binCount).toBe(3);
  });

  it("fuzzes random binStep/depth inputs and preserves band invariants", () => {
    let seed = 0x51b1d;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 500; i++) {
      const binStep = 1 + Math.floor(rand() * 2000);
      const depthPct = 0.01 + rand() * 0.97;
      const maxWidthBins = 3 + Math.floor(rand() * 199);
      const result = resolveSolBidBand(
        { binStep, depthPct, maxWidthBins },
        frozenSolBidWidthFeasible,
      );
      if (!result.feasible) {
        expect(["invalid-input", "width-exceeded"]).toContain(result.reason);
        continue;
      }
      expect(result.binCount % 2).toBe(1);
      expect(result.binCount).toBeGreaterThanOrEqual(3);
      expect(result.binCount).toBeLessThanOrEqual(maxWidthBins);
      expect(result.halfWidthBins).toBe((result.binCount - 1) / 2);
      expect(result.dipOffsetBins).toBe(-(result.halfWidthBins + 1));
      expect(result.dipOffsetBins + result.halfWidthBins).toBe(-1);
      expect(result.dipOffsetBins - result.halfWidthBins).toBe(-result.binCount);
      expect(result.coveredDropPct).toBeGreaterThanOrEqual(depthPct - 1e-12);
      expect(result.onchainFeasible).toBe(result.binCount <= 70);
    }
  });
});

describe("solBidResearchActive (paper-only gate)", () => {
  it("is true only when enabled AND paper trading", () => {
    expect(solBidResearchActive(true, true)).toBe(true);
    expect(solBidResearchActive(true, false)).toBe(false);
    expect(solBidResearchActive(false, true)).toBe(false);
    expect(solBidResearchActive(undefined, true)).toBe(false);
  });
});

describe("solBidObservationIsFilled (paper fill evidence)", () => {
  const base = {
    activeBinId: 5100,
    upperBinId: 4999,
    cumulativeFeesClaimedUsd: 0,
    inRangeObservedSinceAnchor: false,
  };
  it("is unfilled above the upper edge with no evidence", () => {
    expect(solBidObservationIsFilled(base)).toBe(false);
  });
  it("proves fill when the active bin reaches or gaps below the band", () => {
    expect(solBidObservationIsFilled({ ...base, activeBinId: 4999 })).toBe(true);
    expect(solBidObservationIsFilled({ ...base, activeBinId: 4900 })).toBe(true);
  });
  it("proves prior fill via fees or an in-range snapshot after recovery", () => {
    expect(solBidObservationIsFilled({ ...base, cumulativeFeesClaimedUsd: 0.01 })).toBe(true);
    expect(solBidObservationIsFilled({ ...base, inRangeObservedSinceAnchor: true })).toBe(true);
  });
  it("fails closed on malformed numeric inputs", () => {
    expect(solBidObservationIsFilled({ ...base, activeBinId: Number.NaN })).toBe(false);
    expect(
      solBidObservationIsFilled({ ...base, cumulativeFeesClaimedUsd: Number.POSITIVE_INFINITY }),
    ).toBe(false);
  });
});

describe("solBidFillMarker helpers (anchor-scoped paper fill evidence)", () => {
  const anchor = {
    lowerBinId: 4993,
    upperBinId: 4999,
    lastRebalanceAt: 0,
    valuationAnchorBinId: 5_000,
  };
  it("keys metadata by position id", () => {
    expect(solBidFillMetadataKey("paper-1")).toBe("solbidfill:paper-1");
  });
  it("matches only a non-empty exact anchor identity", () => {
    const key = solBidFillAnchorKey(anchor);
    expect(solBidFillMarkerMatches(key, anchor)).toBe(true);
    expect(solBidFillMarkerMatches("", anchor)).toBe(false);
    expect(solBidFillMarkerMatches(null, anchor)).toBe(false);
    expect(solBidFillMarkerMatches(undefined, anchor)).toBe(false);
    expect(solBidFillMarkerMatches(key, { ...anchor, lastRebalanceAt: 123 })).toBe(false);
    expect(solBidFillMarkerMatches(key, { ...anchor, upperBinId: 5_001 })).toBe(false);
    expect(solBidFillMarkerMatches(key, { ...anchor, valuationAnchorBinId: 5_001 })).toBe(false);
  });
});

describe("solBidPaperCloseCostsUsd (single exit swap leg on token X only)", () => {
  const base = {
    positionSizeUsd: 100,
    ageDays: 0.1,
    cumulativeGrossFeesUsd: 2,
    exitSwapCostPct: SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
    xLegValueUsd: 40,
    harvestCostUsd: 0.01,
    conversionCostPct: 0.05,
    txCostUsd: 0.001,
  };
  it("charges swap cost only on the acquired token-X leg plus tx/harvest/conversion", () => {
    const cost = solBidPaperCloseCostsUsd(base);
    // 0.03*40 + 2*0.001 + 0.01*0.1 + 0.05*2 = 1.303
    expect(cost).toBeCloseTo(1.303, 10);
  });
  it("mostly-unfilled quote-only bids pay no swap cost", () => {
    const cost = solBidPaperCloseCostsUsd({ ...base, xLegValueUsd: 0 });
    expect(cost).toBeCloseTo(0.103, 10);
  });
  it("is guarded against degenerate/negative inputs", () => {
    expect(solBidPaperCloseCostsUsd({ ...base, positionSizeUsd: 0 })).toBe(0);
    expect(solBidPaperCloseCostsUsd({ ...base, xLegValueUsd: -50 })).toBeCloseTo(0.103, 10);
    expect(
      solBidPaperCloseCostsUsd({
        ...base,
        xLegValueUsd: 100,
        exitSwapCostPct: 2,
        positionSizeUsd: Number.NaN,
      }),
    ).toBe(0);
    const clamped = solBidPaperCloseCostsUsd({
      ...base,
      xLegValueUsd: 100,
      exitSwapCostPct: 2,
      txCostUsd: 0,
      harvestCostUsd: 0,
      conversionCostPct: 0,
    });
    expect(clamped).toBeCloseTo(100, 10);
  });
});

describe("SOL deep-bid research config paper-only guard", () => {
  beforeEach(() => clearConfigWarnings());
  afterEach(() => {
    vi.unstubAllEnvs();
    clearConfigWarnings();
  });

  it("dies at config load when enabled outside paper trading", async () => {
    vi.stubEnv("SOL_BID_RESEARCH_ENABLED", "true");
    vi.stubEnv("PAPER_TRADING", "false");
    await expect(loadConfig()).rejects.toThrow("SOL_BID_RESEARCH_ENABLED");
  });

  it("loads defaults when disabled and the research knobs when enabled in paper", async () => {
    vi.stubEnv("SOL_BID_RESEARCH_ENABLED", undefined);
    vi.stubEnv("SOL_BID_RESEARCH_DEPTH_PCT", undefined);
    vi.stubEnv("SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT", undefined);
    const disabled = await loadConfig();
    expect(disabled.solBidResearchEnabled).toBe(false);
    expect(disabled.solBidResearchDepthPct).toBe(0.71);
    expect(disabled.solBidResearchExitSwapCostPct).toBe(0.03);

    vi.stubEnv("SOL_BID_RESEARCH_ENABLED", "true");
    vi.stubEnv("PAPER_TRADING", "true");
    vi.stubEnv("SOL_BID_RESEARCH_DEPTH_PCT", "0.6");
    vi.stubEnv("SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT", "0.04");
    const enabled = await loadConfig();
    expect(enabled.solBidResearchEnabled).toBe(true);
    expect(enabled.solBidResearchDepthPct).toBe(0.6);
    expect(enabled.solBidResearchExitSwapCostPct).toBe(0.04);
  });
});
