/**
 * Failure modes first: unknown HODL must not fabricate a crystallization
 * debit; factor 0 must reproduce the legacy fee-vs-gas benefit exactly;
 * directional "up" must refuse negative deltas but allow zero/up; reshape
 * must stay quiet when disabled (trigger 0), out of range, or unanchored.
 */
import { describe, it, expect } from "vitest";
import {
  adjustedRebalanceBenefitUsd,
  crystallizedIlUsd,
  phase2RebalanceVerdict,
  planRedistribution,
  redistributionDue,
} from "../engine/rebalance-policy.js";
import { rebalanceDirectionOkKernel } from "../engine/blood-policy-kernels.js";

describe("phase2RebalanceVerdict force-threshold off switch", () => {
  const base = {
    adjustedNetBenefitUsd: 5,
    effectiveMinNetBenefitUsd: 10,
    recoveryProb: 0,
  };
  it("threshold 0 never forces even at recoveryProb 0", () => {
    expect(phase2RebalanceVerdict({ ...base, forceThreshold: 0 })).toBe("none");
    // Disabling force does not disable ordinary benefit rebalances.
    expect(phase2RebalanceVerdict({ ...base, adjustedNetBenefitUsd: 11, forceThreshold: 0 })).toBe(
      "benefit",
    );
  });
  it("negative and non-finite thresholds never force", () => {
    expect(phase2RebalanceVerdict({ ...base, forceThreshold: -1 })).toBe("none");
    expect(
      phase2RebalanceVerdict({ ...base, adjustedNetBenefitUsd: 1, forceThreshold: -0.1 }),
    ).toBe("none");
    expect(
      phase2RebalanceVerdict({
        ...base,
        adjustedNetBenefitUsd: 1,
        forceThreshold: Number.NEGATIVE_INFINITY,
      }),
    ).toBe("none");
  });
  it("a positive threshold still force-bypasses the min floor on positive carry", () => {
    expect(
      phase2RebalanceVerdict({
        adjustedNetBenefitUsd: 1,
        effectiveMinNetBenefitUsd: 10,
        recoveryProb: 0,
        forceThreshold: 0.2,
      }),
    ).toBe("force");
  });
});

describe("crystallizedIlUsd", () => {
  it("is HODL minus mark when positive", () => {
    expect(crystallizedIlUsd(120, 100)).toBe(20);
  });
  it("floors at zero when the mark beats HODL", () => {
    expect(crystallizedIlUsd(90, 100)).toBe(0);
  });
  it("is zero for unknown HODL (legacy rows: no debit, no fabrication)", () => {
    expect(crystallizedIlUsd(null, 100)).toBe(0);
  });
  it("is zero for non-finite inputs", () => {
    expect(crystallizedIlUsd(Number.NaN, 100)).toBe(0);
    expect(crystallizedIlUsd(120, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("adjustedRebalanceBenefitUsd", () => {
  it("factor 0 reproduces the legacy benefit", () => {
    expect(adjustedRebalanceBenefitUsd(15, 999, 0)).toBe(15);
  });
  it("factor 1 debits the full crystallized IL", () => {
    expect(adjustedRebalanceBenefitUsd(15, 20, 1)).toBe(-5);
  });
  it("factor 0.5 debits half", () => {
    expect(adjustedRebalanceBenefitUsd(15, 20, 0.5)).toBe(5);
  });
  it("negative crystallized input never inflates the benefit", () => {
    expect(adjustedRebalanceBenefitUsd(15, -50, 1)).toBe(15);
  });
  it("non-finite factor behaves as 0 (no debit)", () => {
    expect(adjustedRebalanceBenefitUsd(15, 20, Number.NaN)).toBe(15);
  });
});

describe("rebalanceDirectionOk (Blood primary)", () => {
  it("both allows every delta", async () => {
    expect(await rebalanceDirectionOkKernel("both", -100)).toBe(true);
    expect(await rebalanceDirectionOkKernel("both", 0)).toBe(true);
    expect(await rebalanceDirectionOkKernel("both", 100)).toBe(true);
  });
  it("up refuses downside chases, allows zero and up", async () => {
    expect(await rebalanceDirectionOkKernel("up", -1)).toBe(false);
    expect(await rebalanceDirectionOkKernel("up", 0)).toBe(true);
    expect(await rebalanceDirectionOkKernel("up", 5)).toBe(true);
  });
  it("down refuses upside chases, allows zero and down", async () => {
    expect(await rebalanceDirectionOkKernel("down", 1)).toBe(false);
    expect(await rebalanceDirectionOkKernel("down", 0)).toBe(true);
    expect(await rebalanceDirectionOkKernel("down", -5)).toBe(true);
  });
  it("projects a half-bin delta to its sign", async () => {
    expect(await rebalanceDirectionOkKernel("up", -0.5)).toBe(false);
    expect(await rebalanceDirectionOkKernel("up", 0.5)).toBe(true);
    expect(await rebalanceDirectionOkKernel("down", 0.5)).toBe(false);
  });
});

describe("redistributionDue", () => {
  const base = { lowerBinId: 100, upperBinId: 168, anchorBinId: 134, triggerBins: 10 };
  it("fires in range at/above the trigger", () => {
    expect(redistributionDue({ ...base, activeBinId: 144 })).toBe(true);
    expect(redistributionDue({ ...base, activeBinId: 124 })).toBe(true);
  });
  it("stays quiet below the trigger", () => {
    expect(redistributionDue({ ...base, activeBinId: 143 })).toBe(false);
  });
  it("never fires when disabled (trigger 0)", () => {
    expect(redistributionDue({ ...base, activeBinId: 168, triggerBins: 0 })).toBe(false);
  });
  it("never fires out of range even past the trigger", () => {
    expect(redistributionDue({ ...base, activeBinId: 200 })).toBe(false);
    expect(redistributionDue({ ...base, activeBinId: 90 })).toBe(false);
  });
  it("never fires without an anchor", () => {
    expect(redistributionDue({ ...base, activeBinId: 160, anchorBinId: null })).toBe(false);
  });
});

describe("planRedistribution", () => {
  const base = {
    activeBinId: 160,
    anchorBinId: 134,
    lowerBinId: 100,
    upperBinId: 168,
    triggerBins: 10,
    intervalSatisfied: true,
    flipBufferBins: 0,
  };
  it("plans a redistribution with drift when due", () => {
    const plan = planRedistribution(base);
    expect(plan).not.toBeNull();
    expect(plan!.driftBins).toBe(26);
    expect(plan!.flipped).toBe(false);
    expect(plan!.distribution).toBeUndefined();
  });
  it("flips to bidask within the edge buffer", () => {
    // Active bin 166 is 2 bins from the upper edge (168) — inside a 5-bin buffer.
    const plan = planRedistribution({ ...base, activeBinId: 166, flipBufferBins: 5 });
    expect(plan!.flipped).toBe(true);
    expect(plan!.distribution).toBe("bidask");
  });
  it("does not flip when the buffer is 0 (off) even at the edge", () => {
    const plan = planRedistribution({ ...base, activeBinId: 168 });
    expect(plan!.flipped).toBe(false);
  });
  it("returns null when the interval is unmet", () => {
    expect(planRedistribution({ ...base, intervalSatisfied: false })).toBeNull();
  });
});
