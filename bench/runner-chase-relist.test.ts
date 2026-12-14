import { describe, expect, it } from "vitest";
import {
  evaluateRunnerRelist,
  isProvablyUnfilledSingleSidedY,
  paperFillProvenByFees,
  planChaseUpRange,
  planRelistRange,
  planRunnerChaseUp,
  planRunnerRelistForFacts,
  resolveRelistLeg,
  type UnfilledSingleSidedFacts,
} from "../engine/runner-chase-relist.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MEME_MINT = "MemeToken111111111111111111111111111111111111";
const STABLES: ReadonlySet<string> = new Set([USDC_MINT]);

function paperFacts(overrides: Partial<UnfilledSingleSidedFacts> = {}): UnfilledSingleSidedFacts {
  return {
    entryAmountXUsd: 0,
    entryAmountYUsd: 1_000,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    activeBinId: 5_000,
    upperBinId: 4_882,
    paperTrading: true,
    paperNeverInRange: true,
    ...overrides,
  };
}

describe("isProvablyUnfilledSingleSidedY (chase-up fill proof)", () => {
  it("accepts a clean paper quote-funded dip position wholly below market", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts())).toBe(true);
  });

  it("fails closed on any booked fees or rewards (a fill trades, trading books fees)", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ cumulativeFeesClaimedUsd: 0.01 }))).toBe(
      false,
    );
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ cumulativeRewardsClaimedUsd: 1 }))).toBe(
      false,
    );
  });

  it("fails closed in paper without never-in-range evidence (zero fees on an unmeasured source prove nothing)", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ paperNeverInRange: false }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ paperNeverInRange: undefined }))).toBe(
      false,
    );
  });

  it("fails closed when the position is in range or below it (not the chase-up side)", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ activeBinId: 4_882 }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ activeBinId: 4_800 }))).toBe(false);
  });

  it("fails closed on two-sided, X-funded, or unknown entry legs", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ entryAmountXUsd: 500 }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ entryAmountYUsd: 0 }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ entryAmountXUsd: null }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ entryAmountYUsd: null }))).toBe(false);
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ entryAmountYUsd: 0 }))).toBe(false);
  });

  it("fails closed on NaN bookings", () => {
    expect(isProvablyUnfilledSingleSidedY(paperFacts({ cumulativeFeesClaimedUsd: NaN }))).toBe(
      false,
    );
  });

  it("live: requires on-chain Y-only holdings — a fill converts Y to X", () => {
    const live = (overrides: Partial<UnfilledSingleSidedFacts>) =>
      paperFacts({ paperTrading: false, ...overrides });
    expect(
      isProvablyUnfilledSingleSidedY(live({ liveAmountXAtomic: 0n, liveAmountYAtomic: 100n })),
    ).toBe(true);
    expect(
      isProvablyUnfilledSingleSidedY(live({ liveAmountXAtomic: 10n, liveAmountYAtomic: 90n })),
    ).toBe(false);
    expect(
      isProvablyUnfilledSingleSidedY(live({ liveAmountXAtomic: null, liveAmountYAtomic: null })),
    ).toBe(false);
    expect(
      isProvablyUnfilledSingleSidedY(
        live({ liveAmountXAtomic: undefined, liveAmountYAtomic: undefined }),
      ),
    ).toBe(false);
    expect(
      isProvablyUnfilledSingleSidedY(live({ liveAmountXAtomic: 0n, liveAmountYAtomic: 0n })),
    ).toBe(false);
  });
});

describe("planChaseUpRange / planRunnerChaseUp", () => {
  it("re-anchors the dip band below the new active bin", () => {
    expect(planChaseUpRange({ activeBinId: 5_000, dipOffsetBins: -13, halfWidthBins: 5 })).toEqual({
      newLowerBinId: 4_982,
      newUpperBinId: 4_992,
    });
  });

  it("fails closed when the band would touch the active bin", () => {
    expect(
      planChaseUpRange({ activeBinId: 5_000, dipOffsetBins: -5, halfWidthBins: 5 }),
    ).toBeNull();
    expect(planChaseUpRange({ activeBinId: 5_000, dipOffsetBins: 0, halfWidthBins: 5 })).toBeNull();
    expect(
      planChaseUpRange({ activeBinId: 5_000.5, dipOffsetBins: -13, halfWidthBins: 5 }),
    ).toBeNull();
  });

  it("fires only on UP-drift at/above the threshold (down-drift is scale-in's lane)", () => {
    const base = { dipOffsetBins: -13, halfWidthBins: 5, everyBins: 5 };
    expect(planRunnerChaseUp({ ...base, anchorBinId: 4_900, activeBinId: 5_000 })).toEqual({
      newLowerBinId: 4_982,
      newUpperBinId: 4_992,
      driftBins: 100,
    });
    expect(planRunnerChaseUp({ ...base, anchorBinId: 4_996, activeBinId: 5_000 })).toBeNull();
    expect(planRunnerChaseUp({ ...base, anchorBinId: 5_100, activeBinId: 5_000 })).toBeNull();
  });
});

describe("paperFillProvenByFees (relist fill proof)", () => {
  it("booked fees prove the paper quote-funded dip position traded in range", () => {
    expect(
      paperFillProvenByFees({
        entryAmountXUsd: 0,
        entryAmountYUsd: 1_000,
        cumulativeFeesClaimedUsd: 0.5,
      }),
    ).toBe(true);
    expect(
      paperFillProvenByFees({
        entryAmountXUsd: 0,
        entryAmountYUsd: 1_000,
        cumulativeFeesClaimedUsd: 0,
      }),
    ).toBe(false);
    expect(
      paperFillProvenByFees({
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        cumulativeFeesClaimedUsd: 0.5,
      }),
    ).toBe(false);
    expect(
      paperFillProvenByFees({
        entryAmountXUsd: 0,
        entryAmountYUsd: null,
        cumulativeFeesClaimedUsd: 0.5,
      }),
    ).toBe(false);
    expect(
      paperFillProvenByFees({
        entryAmountXUsd: 1_000,
        entryAmountYUsd: 0,
        cumulativeFeesClaimedUsd: 0.5,
      }),
    ).toBe(false);
  });
});

describe("resolveRelistLeg (leg orientation)", () => {
  it("single-sided-X fill acquires Y and is forceable live", () => {
    expect(
      resolveRelistLeg({
        tokenXMint: SOL_MINT,
        tokenYMint: MEME_MINT,
        depositedLeg: "x",
        solMint: SOL_MINT,
        stableMints: STABLES,
      }),
    ).toEqual({
      acquiredLeg: "y",
      acquiredMint: MEME_MINT,
      quoteLike: false,
      forceableLive: true,
    });
  });

  it("single-sided-Y (below-market dip) fill acquires X (base token)", () => {
    expect(
      resolveRelistLeg({
        tokenXMint: MEME_MINT,
        tokenYMint: SOL_MINT,
        depositedLeg: "y",
        solMint: SOL_MINT,
        stableMints: STABLES,
      }),
    ).toEqual({
      acquiredLeg: "x",
      acquiredMint: MEME_MINT,
      quoteLike: false,
      forceableLive: true,
    });
  });

  it("quote-like acquired legs are flagged (SOL / stablecoin)", () => {
    const solAcquired = resolveRelistLeg({
      tokenXMint: MEME_MINT,
      tokenYMint: SOL_MINT,
      depositedLeg: "x",
      solMint: SOL_MINT,
      stableMints: STABLES,
    });
    expect(solAcquired?.quoteLike).toBe(true);
    const stableAcquired = resolveRelistLeg({
      tokenXMint: USDC_MINT,
      tokenYMint: MEME_MINT,
      depositedLeg: "y",
      solMint: SOL_MINT,
      stableMints: STABLES,
    });
    expect(stableAcquired).toEqual({
      acquiredLeg: "x",
      acquiredMint: USDC_MINT,
      quoteLike: true,
      forceableLive: true,
    });
  });

  it("rejects unusable mint inputs", () => {
    expect(
      resolveRelistLeg({
        tokenXMint: MEME_MINT,
        tokenYMint: MEME_MINT,
        depositedLeg: "x",
        solMint: SOL_MINT,
        stableMints: STABLES,
      }),
    ).toBeNull();
    expect(
      resolveRelistLeg({
        tokenXMint: "",
        tokenYMint: MEME_MINT,
        depositedLeg: "x",
        solMint: SOL_MINT,
        stableMints: STABLES,
      }),
    ).toBeNull();
  });
});

describe("evaluateRunnerRelist verdicts", () => {
  const base = {
    filled: true,
    activeBinId: 5_000,
    lowerBinId: 4_872,
    upperBinId: 4_882,
    paperTrading: true,
    legForceableLive: false,
  };

  it("holds while unfilled or in range", () => {
    expect(evaluateRunnerRelist({ ...base, filled: false })).toEqual({ action: "hold" });
    expect(evaluateRunnerRelist({ ...base, activeBinId: 4_877 })).toEqual({ action: "hold" });
  });

  it("dumps (does not relist) when drift continues down through the range", () => {
    expect(evaluateRunnerRelist({ ...base, activeBinId: 4_800 })).toEqual({ action: "dump" });
  });

  it("relists in paper after a bounce above the range; live is blocked without a forceable leg", () => {
    expect(evaluateRunnerRelist(base)).toEqual({ action: "relist" });
    expect(evaluateRunnerRelist({ ...base, paperTrading: false })).toEqual({
      action: "blocked-live",
    });
    expect(evaluateRunnerRelist({ ...base, paperTrading: false, legForceableLive: true })).toEqual({
      action: "relist",
    });
  });
});

describe("planRunnerRelistForFacts + planRelistRange", () => {
  const facts = {
    entryAmountXUsd: 0,
    entryAmountYUsd: 1_000,
    cumulativeFeesClaimedUsd: 2.5,
    activeBinId: 5_000,
    lowerBinId: 4_872,
    upperBinId: 4_882,
    paperTrading: true,
    tokenXMint: MEME_MINT,
    tokenYMint: SOL_MINT,
    solMint: SOL_MINT,
    stableMints: STABLES,
    halfWidthBins: 5,
  };

  it("plans a wholly-above range in paper", () => {
    expect(planRunnerRelistForFacts(facts)).toEqual({
      kind: "relist",
      range: { newLowerBinId: 5_006, newUpperBinId: 5_016 },
    });
    expect(planRelistRange({ activeBinId: 5_000, halfWidthBins: 5 })).toEqual({
      newLowerBinId: 5_006,
      newUpperBinId: 5_016,
    });
  });

  it("live verdict relists the acquired X leg now that both forced sides are supported", () => {
    expect(planRunnerRelistForFacts({ ...facts, paperTrading: false })).toEqual({
      kind: "relist",
      range: { newLowerBinId: 5_006, newUpperBinId: 5_016 },
    });
  });

  it("never relists a quote-like acquired leg or an unfilled position", () => {
    expect(planRunnerRelistForFacts({ ...facts, tokenXMint: SOL_MINT })).toEqual({ kind: "none" });
    expect(planRunnerRelistForFacts({ ...facts, cumulativeFeesClaimedUsd: 0 })).toEqual({
      kind: "none",
    });
  });

  it("relist fill proof accepts observed in-range evidence when fees book zero (unmeasured source)", () => {
    expect(
      planRunnerRelistForFacts({
        ...facts,
        cumulativeFeesClaimedUsd: 0,
        paperInRangeObserved: true,
      }),
    ).toEqual({ kind: "relist", range: { newLowerBinId: 5_006, newUpperBinId: 5_016 } });
    expect(
      planRunnerRelistForFacts({
        ...facts,
        cumulativeFeesClaimedUsd: 0,
        paperInRangeObserved: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("drift-down is a dump verdict (none — existing exits own it)", () => {
    expect(planRunnerRelistForFacts({ ...facts, activeBinId: 4_800 })).toEqual({
      kind: "none",
    });
  });
});
