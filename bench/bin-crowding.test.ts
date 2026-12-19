/**
 * bin-crowding: near-active density and per-bin pro-rata crowding.
 *
 * Failure modes covered: a window that silently includes far bins; a dead pool
 * whose TVL sits outside the active window; equal weighting that ignores visit
 * decay; a verdict that blocks on unknown metrics or (by contract) touches EXIT.
 */
import { describe, expect, it } from "vitest";
import {
  BIN_CROWDING_SHARE_THRESHOLD,
  binCrowdingVerdict,
  computeActiveBinDensity,
  computeBinCrowding,
  type BinCrowdingMetrics,
} from "../engine/bin-crowding.js";

describe("computeActiveBinDensity", () => {
  it("sums only bins inside the binStep-normalized price window", () => {
    const bins = [
      { binId: -2, usd: 30 },
      { binId: -1, usd: 10 },
      { binId: 0, usd: 20 },
      { binId: 1, usd: 10 },
      { binId: 2, usd: 30 },
    ];
    // ±2% around a 1% step includes exactly bins -1..+1 (40 of 100 USD).
    expect(computeActiveBinDensity(bins, 0, 100, 100, 2)).toBeCloseTo(0.4, 9);
    // A wider window captures the tails too.
    expect(computeActiveBinDensity(bins, 0, 100, 100, 3)).toBeCloseTo(1, 9);
  });

  it("returns 0 for a dead/degenerate pool instead of fabricating depth", () => {
    expect(computeActiveBinDensity([], 0, 100, 100, 2)).toBe(0);
    expect(computeActiveBinDensity([{ binId: 0, usd: 50 }], 0, 0, 100, 2)).toBe(0);
    expect(computeActiveBinDensity([{ binId: 0, usd: 50 }], 0, 100, 0, 2)).toBe(0);
    expect(computeActiveBinDensity([{ binId: 0, usd: 50 }], 0, 100, 100, 0)).toBe(0);
    expect(computeActiveBinDensity([{ binId: 0, usd: Number.NaN }], 0, 100, 100, 2)).toBe(0);
  });

  it("ignores bins parked far from the active bin", () => {
    const far = [
      { binId: 0, usd: 1 },
      { binId: 500, usd: 99 },
    ];
    expect(computeActiveBinDensity(far, 0, 100, 100, 1)).toBeCloseTo(0.01, 9);
  });
});

describe("computeBinCrowding", () => {
  it("treats an empty range as fully owned per bin", () => {
    const metrics = computeBinCrowding([], 0, { lowerBinId: 0, upperBinId: 2 }, 100, 10);
    expect(metrics.perBinPositionUsd).toBeCloseTo(100 / 3, 9);
    expect(metrics.weightedProRataShare).toBeCloseTo(1, 9);
    expect(metrics.worstBinShare).toBe(1);
    expect(metrics.contestedBinCount).toBe(0);
    expect(metrics.rangeBinCount).toBe(3);
  });

  it("computes pro-rata share against existing bin liquidity", () => {
    const bins = [
      { binId: 0, usd: 100 },
      { binId: 1, usd: 100 },
      { binId: 2, usd: 100 },
    ];
    const metrics = computeBinCrowding(bins, 1, { lowerBinId: 0, upperBinId: 2 }, 100, 10);
    // 33.33 / (33.33 + 100) = 0.25 in every bin.
    expect(metrics.weightedProRataShare).toBeCloseTo(0.25, 9);
    expect(metrics.worstBinShare).toBeCloseTo(0.25, 9);
    expect(metrics.contestedBinCount).toBe(3);
  });

  it("aggregates duplicate bin entries before computing share", () => {
    const split = [
      { binId: 0, usd: 50 },
      { binId: 0, usd: 50 },
    ];
    const together = computeBinCrowding(split, 0, { lowerBinId: 0, upperBinId: 0 }, 100, 10);
    const whole = computeBinCrowding(
      [{ binId: 0, usd: 100 }],
      0,
      { lowerBinId: 0, upperBinId: 0 },
      100,
      10,
    );
    expect(together.worstBinShare).toBeCloseTo(whole.worstBinShare, 12);
    expect(together.weightedProRataShare).toBeCloseTo(whole.weightedProRataShare, 12);
  });

  it("weights contested near-active bins above empty far bins", () => {
    const bins = [
      { binId: 0, usd: 100_000 },
      ...Array.from({ length: 10 }, (_, index) => ({ binId: index + 1, usd: 0 })),
    ];
    const metrics = computeBinCrowding(bins, 0, { lowerBinId: 0, upperBinId: 10 }, 100, 1);
    // Bin 0 is ~0.009% owned (deep incumbent); bins 1..10 are 100% owned, but
    // visit decay makes the weighted average much closer to the contested
    // active bin than to 1.
    expect(metrics.worstBinShare).toBeLessThan(0.01);
    expect(metrics.contestedBinCount).toBe(1);
    expect(metrics.weightedProRataShare).toBeGreaterThan(0.3);
    expect(metrics.weightedProRataShare).toBeLessThan(0.5);
  });

  it("returns empty metrics for invalid ranges/inputs", () => {
    const empty = {
      weightedProRataShare: 0,
      worstBinShare: 0,
      contestedBinCount: 0,
      rangeBinCount: 0,
      perBinPositionUsd: 0,
    };
    expect(computeBinCrowding([], 0, { lowerBinId: 5, upperBinId: 1 }, 100, 10)).toEqual(empty);
    expect(computeBinCrowding([], 0, { lowerBinId: 0, upperBinId: 1 }, 0, 10)).toEqual(empty);
    expect(computeBinCrowding([], 0, { lowerBinId: 0, upperBinId: 1 }, 100, 0)).toEqual(empty);
    expect(computeBinCrowding([], 0.5, { lowerBinId: 0, upperBinId: 1 }, 100, 10)).toEqual(empty);
  });

  it("keeps relative weights for a range far from the active bin (no exp underflow)", () => {
    const metrics = computeBinCrowding(
      [{ binId: 1_000, usd: 100 }],
      0,
      { lowerBinId: 1_000, upperBinId: 1_000 },
      100,
      1,
    );
    // share = 100/(100+100) = 0.5; exp(-1000) would wrongly report 0.
    expect(metrics.weightedProRataShare).toBeCloseTo(0.5, 9);
    expect(metrics.worstBinShare).toBe(0.5);
  });

  it("uses a fractional horizon as-is", () => {
    const metrics = computeBinCrowding(
      [
        { binId: 0, usd: 21 },
        { binId: 1, usd: 1 },
      ],
      0,
      { lowerBinId: 0, upperBinId: 1 },
      18,
      0.5,
    );
    // per-bin 9; shares 0.3 and 0.9; weights 1 and exp(-2).
    const near = 1;
    const far = Math.exp(-2);
    expect(metrics.weightedProRataShare).toBeCloseTo((0.3 * near + 0.9 * far) / (near + far), 9);
    expect(metrics.worstBinShare).toBeCloseTo(0.3, 9);
  });

  it("normalizes an interior active bin without overflowing the weights", () => {
    const bins = [
      { binId: -1, usd: 100 },
      { binId: 0, usd: 100 },
      { binId: 1, usd: 100 },
    ];
    const metrics = computeBinCrowding(bins, 0, { lowerBinId: -1, upperBinId: 1 }, 300, 0.001);
    // Every share is 0.5 and every normalized distance is 0, so the weights are
    // all 1 — an endpoint-only nearest distance would make bin 0's distance -1
    // and exp(1000) = Infinity, collapsing the mean to NaN.
    expect(metrics.weightedProRataShare).toBeCloseTo(0.5, 9);
    expect(metrics.worstBinShare).toBeCloseTo(0.5, 9);
    // Exactly half is not BELOW the contested threshold.
    expect(metrics.contestedBinCount).toBe(0);
    const verdict = binCrowdingVerdict(metrics, { enabled: true });
    expect(verdict.reason).not.toBe("unknown crowding metrics");
    expect(verdict.blockEnter).toBe(true);
  });
});

describe("binCrowdingVerdict (ENTER-only, opt-in)", () => {
  const crowded: BinCrowdingMetrics = {
    weightedProRataShare: 0.1,
    worstBinShare: 0.02,
    contestedBinCount: 6,
    rangeBinCount: 8,
    perBinPositionUsd: 12.5,
  };
  const calm: BinCrowdingMetrics = {
    weightedProRataShare: 0.6,
    worstBinShare: 0.8,
    contestedBinCount: 0,
    rangeBinCount: 8,
    perBinPositionUsd: 12.5,
  };

  it("is inert when disabled", () => {
    expect(binCrowdingVerdict(crowded, { enabled: false })).toEqual({
      blockEnter: false,
      reason: "disabled",
      blockers: [],
    });
  });

  it("blocks every threshold independently", () => {
    const weighted = binCrowdingVerdict(crowded, {
      enabled: true,
      minWeightedProRataShare: 0.4,
      minWorstBinShare: 0,
      maxContestedBinCount: 99,
    });
    expect(weighted.blockEnter).toBe(true);
    expect(weighted.blockers.join(" ")).toContain("weighted pro-rata");

    const worst = binCrowdingVerdict(crowded, {
      enabled: true,
      minWeightedProRataShare: 0,
      minWorstBinShare: 0.5,
      maxContestedBinCount: 99,
    });
    expect(worst.blockers.join(" ")).toContain("worst bin");

    const count = binCrowdingVerdict(crowded, {
      enabled: true,
      minWeightedProRataShare: 0,
      minWorstBinShare: 0,
      maxContestedBinCount: 5,
    });
    expect(count.blockers.join(" ")).toContain("6 contested bins");

    expect(BIN_CROWDING_SHARE_THRESHOLD).toBe(0.5);
  });

  it("allows a calm pool and fails open on unknown metrics", () => {
    expect(binCrowdingVerdict(calm, { enabled: true }).blockEnter).toBe(false);
    // Unusable input (no bins evaluated) stays fail-open even with defaults,
    // because a zero share is impossible for a real positive entry.
    const invalid: BinCrowdingMetrics = {
      weightedProRataShare: 0,
      worstBinShare: 0,
      contestedBinCount: 0,
      rangeBinCount: 0,
      perBinPositionUsd: 0,
    };
    expect(binCrowdingVerdict(invalid, { enabled: true }).reason).toBe("unknown crowding metrics");
    const unknown: BinCrowdingMetrics = { ...calm, weightedProRataShare: Number.NaN };
    const verdict = binCrowdingVerdict(unknown, { enabled: true });
    expect(verdict.blockEnter).toBe(false);
    expect(verdict.reason).toBe("unknown crowding metrics");
  });
});
