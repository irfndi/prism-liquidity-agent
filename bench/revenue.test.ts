import { describe, it, expect } from "vitest";
import { TIERS } from "../engine/revenue.js";

describe("TIERS constants", () => {
  it("has expected tier structure", () => {
    expect(TIERS.free!.platformFeeRate).toBe(0);
    expect(TIERS.pro!.platformFeeRate).toBe(0.05);
    expect(TIERS.fund!.platformFeeRate).toBe(0.1);
  });

  it("free tier has zero fees", () => {
    expect(TIERS.free!.managementFeeRate).toBe(0);
    expect(TIERS.free!.performanceFeeRate).toBe(0);
    expect(TIERS.free!.maxFreeSol).toBe(0);
  });
});
