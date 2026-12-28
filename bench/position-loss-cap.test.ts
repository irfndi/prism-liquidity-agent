/** Left-tail hard stop: age-free EXIT when mark PnL ≤ -(deposited × pct). */
import { describe, expect, it } from "vitest";
import { replayIsPositionLossCapBreached as isPositionLossCapBreached } from "../engine/position-loss-cap-replay.js";

describe("position loss cap", () => {
  it("does not fire when disabled (pct <= 0) or inputs invalid", () => {
    expect(
      isPositionLossCapBreached({
        depositedUsd: 20,
        currentValueUsd: 5,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        maxLossPct: 0,
      }),
    ).toBe(false);
    expect(
      isPositionLossCapBreached({
        depositedUsd: 0,
        currentValueUsd: 0,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        maxLossPct: 0.35,
      }),
    ).toBe(false);
  });

  it("fires when unrealized PnL (incl fees/rewards) breaches the floor", () => {
    // $20 deposit, $10 mark, $0 fees → −50% ≤ −35%
    expect(
      isPositionLossCapBreached({
        depositedUsd: 20,
        currentValueUsd: 10,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        maxLossPct: 0.35,
      }),
    ).toBe(true);
  });

  it("does not fire when fees offset the mark drawdown above the floor", () => {
    // $20 deposit, $12 mark, $2 fees → −$6 / $20 = −30% > −35%
    expect(
      isPositionLossCapBreached({
        depositedUsd: 20,
        currentValueUsd: 12,
        cumulativeFeesClaimedUsd: 2,
        cumulativeRewardsClaimedUsd: 0,
        maxLossPct: 0.35,
      }),
    ).toBe(false);
  });
});
