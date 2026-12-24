/** Heavy-loss pool cooldown (HEAVY_LOSS_COOLDOWN_MS / HEAVY_LOSS_COOLDOWN_PCT). */
import { describe, expect, it } from "vitest";
import { heavyLossCooldownMsFor, mergePoolCooldown } from "../engine/cooldown.js";
import { positionLossFraction } from "../engine/position-loss-cap.js";
import type { PoolCooldown } from "../engine/types.js";

const HOUR = 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

function arm(until: number, reason: string): PoolCooldown {
  return { poolAddress: "pool-1", cooldownUntil: until, reason, consecutiveOorExits: 0 };
}

describe("positionLossFraction", () => {
  it("reports a mark loss as a positive fraction of the deposit", () => {
    // $40 deposit, $36 mark, $1 fees, $0 rewards → −$3 → 7.5% loss
    expect(
      positionLossFraction({
        depositedUsd: 40,
        currentValueUsd: 36,
        cumulativeFeesClaimedUsd: 1,
        cumulativeRewardsClaimedUsd: 0,
      }),
    ).toBeCloseTo(0.075, 6);
  });

  it("is negative (a gain) when fees lift the mark above the deposit", () => {
    const fraction = positionLossFraction({
      depositedUsd: 40,
      currentValueUsd: 41,
      cumulativeFeesClaimedUsd: 2,
      cumulativeRewardsClaimedUsd: 0,
    });
    expect(fraction).toBeCloseTo(-0.075, 6);
  });

  it("is null when the deposit is missing or the inputs are not finite", () => {
    expect(
      positionLossFraction({
        depositedUsd: 0,
        currentValueUsd: 5,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
      }),
    ).toBeNull();
    expect(
      positionLossFraction({
        depositedUsd: 40,
        currentValueUsd: Number.NaN,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
      }),
    ).toBeNull();
  });
});

describe("heavyLossCooldownMsFor", () => {
  const cfg = { heavyLossCooldownMs: 48 * HOUR, heavyLossCooldownPct: 0.03 };

  it("returns the configured horizon at or beyond the threshold", () => {
    expect(heavyLossCooldownMsFor(0.03, cfg)).toBe(48 * HOUR);
    expect(heavyLossCooldownMsFor(0.25, cfg)).toBe(48 * HOUR);
  });

  it("returns 0 below the threshold and for a null/unpriceable loss", () => {
    expect(heavyLossCooldownMsFor(0.0299, cfg)).toBe(0);
    expect(heavyLossCooldownMsFor(0, cfg)).toBe(0);
    expect(heavyLossCooldownMsFor(-0.05, cfg)).toBe(0);
    expect(heavyLossCooldownMsFor(null, cfg)).toBe(0);
  });

  it("is off unless both the horizon and the threshold are positive", () => {
    expect(
      heavyLossCooldownMsFor(0.5, { heavyLossCooldownMs: 0, heavyLossCooldownPct: 0.03 }),
    ).toBe(0);
    expect(
      heavyLossCooldownMsFor(0.5, { heavyLossCooldownMs: 48 * HOUR, heavyLossCooldownPct: 0 }),
    ).toBe(0);
    expect(heavyLossCooldownMsFor(0.5, {})).toBe(0);
  });
});

describe("heavy-loss arm merges with the trigger arm by max horizon", () => {
  it("keeps the longer horizon when the trigger arm is shorter", () => {
    const triggerArm = arm(NOW + 2 * HOUR, "OOR exit (#1)");
    const merged = mergePoolCooldown(triggerArm, {
      ...arm(NOW + 48 * HOUR, "Heavy-loss exit"),
    });
    expect(merged.cooldownUntil).toBe(NOW + 48 * HOUR);
    expect(merged.reason).toBe("Heavy-loss exit");
  });

  it("keeps the longer trigger horizon when the heavy-loss horizon is shorter", () => {
    const triggerArm = arm(NOW + 12 * HOUR, "Loss-cap exit");
    const merged = mergePoolCooldown(triggerArm, {
      ...arm(NOW + 6 * HOUR, "Heavy-loss exit"),
    });
    // candidate shorter than the trigger arm: the trigger horizon wins (by max)
    expect(merged.cooldownUntil).toBe(NOW + 12 * HOUR);
    expect(merged.reason).toBe("Loss-cap exit");
  });

  it("applies the heavy-loss horizon from a zero persisted state", () => {
    const merged = mergePoolCooldown(null, arm(NOW + 48 * HOUR, "Heavy-loss exit"));
    expect(merged.cooldownUntil).toBe(NOW + 48 * HOUR);
    expect(merged.consecutiveOorExits).toBe(0);
  });
});
