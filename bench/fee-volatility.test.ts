import { describe, expect, it } from "vitest";
import { feeVolatilityVerdict } from "../engine/fee-volatility.js";

const BASE = {
  binStep: 10,
  stepMs: 200,
  holdMs: 3_600_000,
  concentration: 1,
  minRatio: 1,
};

describe("feeVolatilityVerdict", () => {
  it("rejects when measured fees cannot cover the volatility-priced IL", () => {
    const verdict = feeVolatilityVerdict({
      ...BASE,
      binIds: [4990, 5010, 4990, 5010, 4990, 5010],
      // 0.5 %/day fee yield on a 1 %/step oscillator
      feeYieldPerDay: 0.005,
    });
    expect(verdict.eligible).toBe(true);
    expect(verdict.ratio).not.toBeNull();
    expect(verdict.rejects).toBe(true);
  });

  it("passes when the fee yield dwarfs the volatility-priced IL", () => {
    const verdict = feeVolatilityVerdict({
      ...BASE,
      binIds: [5000, 5001, 5000, 5001, 5000, 5001],
      feeYieldPerDay: 50,
    });
    expect(verdict.ratio).not.toBeNull();
    expect(verdict.rejects).toBe(false);
  });

  it("never rejects a perfectly static pool", () => {
    const verdict = feeVolatilityVerdict({
      ...BASE,
      binIds: [5000, 5000, 5000, 5000],
      feeYieldPerDay: 0.01,
    });
    expect(verdict.rejects).toBe(false);
    expect(verdict.unknownReason).toBe("no IL risk");
  });

  it("fails open on a short bin history", () => {
    const verdict = feeVolatilityVerdict({ ...BASE, binIds: [5000, 5010], feeYieldPerDay: 0 });
    expect(verdict.eligible).toBe(true);
    expect(verdict.rejects).toBe(false);
    expect(verdict.unknownReason).toBe("bin history too short");
  });

  it("treats a zero measured yield as the worst case (the caller withholds unmeasured fees)", () => {
    const verdict = feeVolatilityVerdict({
      ...BASE,
      binIds: [4990, 5010, 4990, 5010],
      feeYieldPerDay: 0,
    });
    expect(verdict.ratio).toBe(0);
    expect(verdict.rejects).toBe(true);
  });

  it("scales the ratio with the hold: a longer hold earns more fees against a √t IL", () => {
    const rows = [4990, 5010, 4990, 5010, 4990, 5010];
    const short = feeVolatilityVerdict({
      ...BASE,
      binIds: rows,
      feeYieldPerDay: 20,
      holdMs: 3_600_000,
    });
    const long = feeVolatilityVerdict({
      ...BASE,
      binIds: rows,
      feeYieldPerDay: 20,
      holdMs: 21_600_000,
    });
    expect(short.ratio).not.toBeNull();
    expect(long.ratio).not.toBeNull();
    expect(long.ratio ?? 0).toBeGreaterThan(short.ratio ?? 0);
  });
});
