import { describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { runnerPresetReject } from "../engine/market-gate.js";
import {
  assessRunnerPool,
  RUNNER_PRESET_DEFAULTS,
  type RunnerPoolFacts,
} from "../engine/runner-preset.js";

function facts(overrides: Partial<RunnerPoolFacts> = {}): RunnerPoolFacts {
  return {
    feeTvlRatio30mPct: 0.9,
    binStep: 100,
    tvlUsd: 200_000,
    fees24hUsd: 600,
    volume24hUsd: 60_000,
    ...overrides,
  };
}

describe("runner preset — scanner", () => {
  it("rejects a pool with no liquidity denominator", () => {
    expect(assessRunnerPool(facts({ tvlUsd: 0 })).reasons).toContain("tvl-unavailable");
    expect(assessRunnerPool(facts({ tvlUsd: -1 })).qualifies).toBe(false);
  });

  it("qualifies a pool printing >= 0.6% fee/TVL over 30m on a coarse bin step", () => {
    expect(assessRunnerPool(facts())).toEqual({ qualifies: true, reasons: [] });
    // Exactly at both floors is a pass: the thresholds are floors, not limits.
    expect(assessRunnerPool(facts({ feeTvlRatio30mPct: 0.6, binStep: 80 })).qualifies).toBe(true);
  });

  it("rejects a pool below the 30m fee floor", () => {
    expect(assessRunnerPool(facts({ feeTvlRatio30mPct: 0.59 }))).toEqual({
      qualifies: false,
      reasons: ["fee-tvl-30m-below-floor"],
    });
  });

  it("rejects an unknown 30m window rather than guessing", () => {
    // The whole strategy keys on this window; an undescribed pool is not a
    // candidate, so this is a reject and not a fail-open.
    expect(assessRunnerPool(facts({ feeTvlRatio30mPct: null }))).toEqual({
      qualifies: false,
      reasons: ["fee-tvl-30m-unknown"],
    });
    expect(assessRunnerPool(facts({ feeTvlRatio30mPct: Number.NaN })).reasons).toEqual([
      "fee-tvl-30m-unknown",
    ]);
  });

  it("rejects a fine bin step", () => {
    expect(assessRunnerPool(facts({ binStep: 20 })).reasons).toEqual(["bin-step-below-floor"]);
  });

  it("rejects a pool whose booked fees are not explainable by its volume", () => {
    // 8,000 fees on 60,000 volume = 13% effective rate: wash, not demand.
    const wash = facts({ fees24hUsd: 8_000, volume24hUsd: 60_000 });
    expect(assessRunnerPool(wash).reasons).toEqual(["fee-turnover-inflated"]);

    // A real pool books a plausible fee rate (~1% here).
    const honest = facts({ fees24hUsd: 600, volume24hUsd: 60_000 });
    expect(assessRunnerPool(honest).qualifies).toBe(true);
  });

  it("rejects a dead pool with no volume turnover", () => {
    // A dead pool's booked fees are also unexplained by its volume, so both
    // guards fire; the order is the evaluation order.
    expect(assessRunnerPool(facts({ volume24hUsd: 100, tvlUsd: 200_000 })).reasons).toEqual([
      "volume-turnover-too-low",
      "fee-turnover-inflated",
    ]);
  });

  it("reports every failing condition, in evaluation order", () => {
    const bad = facts({
      feeTvlRatio30mPct: 0.1,
      binStep: 5,
      volume24hUsd: 0,
    });
    expect(assessRunnerPool(bad).reasons).toEqual([
      "fee-tvl-30m-below-floor",
      "bin-step-below-floor",
      "volume-turnover-too-low",
    ]);
  });

  it("honours a custom config", () => {
    const strict = { ...RUNNER_PRESET_DEFAULTS, minFeeTvl30mPct: 2 };
    expect(assessRunnerPool(facts({ feeTvlRatio30mPct: 1 }), strict).qualifies).toBe(false);
  });
});

describe("runner preset — market gate wiring", () => {
  const preset = {
    minFeeTvl30mPct: 0.6,
    minBinStep: 80,
    maxEffectiveFeeRate: 0.05,
    minTurnover: 0.02,
  };

  type Discovered = Parameters<typeof runnerPresetReject>[0];

  interface DiscoveredOverrides {
    readonly binStep?: number;
    readonly window30m?: number;
    /** Simulate a payload that carries no 30m window at all. */
    readonly missingWindow?: boolean;
  }

  function discovered(overrides: DiscoveredOverrides = {}): Discovered {
    const base: Discovered = {
      address: "PoolRunner1111111111111111111111111111111111",
      tvlUsd: 200_000,
      volume24hUsd: 60_000,
      fees24hUsd: 600,
      apr: 100,
      binStep: overrides.binStep ?? 100,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "RunnerToken11111111111111111111111111111111",
      feeYieldWindows: overrides.missingWindow ? {} : { "30m": overrides.window30m ?? 0.9 },
    };
    return base;
  }

  it("is a no-op when the preset is not configured", () => {
    expect(runnerPresetReject(discovered({ binStep: 5 }), undefined)).toBeNull();
  });

  it("admits a pool that clears the 30m window and bin step", () => {
    expect(runnerPresetReject(discovered(), preset)).toBeNull();
  });

  it("rejects a pool with no 30m window in the payload", () => {
    expect(runnerPresetReject(discovered({ missingWindow: true }), preset)).toBe(
      "[runner-preset] fee-tvl-30m-unknown",
    );
  });

  it("rejects a pool below the 30m floor or the bin-step floor", () => {
    expect(runnerPresetReject(discovered({ window30m: 0.2 }), preset)).toContain(
      "fee-tvl-30m-below-floor",
    );
    expect(runnerPresetReject(discovered({ binStep: 20 }), preset)).toContain(
      "bin-step-below-floor",
    );
  });

  it("leaves ranking untouched until the preset is enabled", () => {
    const strict = discovered({ binStep: 20 });
    const base = {
      minTvlUsd: 0,
      minFeeApr: 0,
      minVolumeTurnover: 0,
      maxVolumeTurnover: 100,
      minHolders: 0,
      minPoolAgeHours: 0,
      minBinStep: 1,
      maxBinStep: 500,
      stablecoinMints: new Set<string>(),
    };
    // Without the preset the pool is admitted; with it, it is rejected.
    expect(gateAndRankMarketPoolsOracle([strict], base).ranked).toHaveLength(1);
    const gated = gateAndRankMarketPoolsOracle([strict], { ...base, runnerPreset: preset });
    expect(gated.ranked).toHaveLength(0);
    expect(gated.rejected[0]?.reason).toContain("bin-step-below-floor");
  });
});
