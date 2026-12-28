/**
 * Failure modes first: unknown HODL must not fabricate a crystallization
 * debit; factor 0 must reproduce the legacy fee-vs-gas benefit exactly;
 * directional "up" must refuse negative deltas but allow zero/up; reshape
 * must stay quiet when disabled (trigger 0), out of range, or unanchored.
 */
import { describe, it, expect } from "vitest";
import {
  crystallizedIlUsd,
  planRedistribution,
} from "../engine/rebalance-policy.js";
import {
  adjustedRebalanceBenefitCentsKernel,
  rebalanceVerdictKernel,
} from "../engine/blood-rebalance-force-kernels.js";
import { redistributionDue } from "../scripts/blood/oracle-policy-guards.js";
import { rebalanceDirectionOkKernel } from "../engine/blood-policy-kernels.js";

describe("rebalance verdict force-threshold off switch (Blood primary)", () => {
  const base = {
    adjustedNetBenefitUsd: 5,
    effectiveMinNetBenefitUsd: 10,
    recoveryProb: 0,
  };
  it("threshold 0 never forces even at recoveryProb 0", async () => {
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: 0 })).toBe("none");
    // Disabling force does not disable ordinary benefit rebalances.
    expect(
      await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: 11, forceThreshold: 0 }),
    ).toBe("benefit");
  });
  it("negative and non-finite thresholds never force", async () => {
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: -1 })).toBe("none");
    expect(
      await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: 1, forceThreshold: -0.1 }),
    ).toBe("none");
    expect(
      await rebalanceVerdictKernel({
        ...base,
        adjustedNetBenefitUsd: 1,
        forceThreshold: Number.NEGATIVE_INFINITY,
      }),
    ).toBe("none");
  });
  it("a positive threshold still force-bypasses the min floor on positive carry", async () => {
    expect(
      await rebalanceVerdictKernel({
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

describe("adjustedRebalanceBenefitCents (Blood primary)", () => {
  it("factor 0 reproduces the legacy benefit", async () => {
    expect(
      await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: 15,
        crystallizedUsd: 999,
        crystallizationFactor: 0,
      }),
    ).toBe(1500);
  });
  it("factor 1 debits the full crystallized IL and saturates at zero carry", async () => {
    expect(
      await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: 15,
        crystallizedUsd: 20,
        crystallizationFactor: 1,
      }),
    ).toBe(0);
  });
  it("factor 0.5 debits half", async () => {
    expect(
      await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: 15,
        crystallizedUsd: 20,
        crystallizationFactor: 0.5,
      }),
    ).toBe(500);
  });
  it("negative crystallized input never inflates the benefit", async () => {
    expect(
      await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: 15,
        crystallizedUsd: -50,
        crystallizationFactor: 1,
      }),
    ).toBe(1500);
  });
  it("non-finite factor behaves as 0 (no debit)", async () => {
    expect(
      await adjustedRebalanceBenefitCentsKernel({
        netBenefitUsd: 15,
        crystallizedUsd: 20,
        crystallizationFactor: Number.NaN,
      }),
    ).toBe(1500);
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
    due: true,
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
