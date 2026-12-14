/**
 * Direct tests for the pure launch/runner helpers extracted from program.ts
 * into engine/cycle/launch-helpers.ts. Failure modes: unmeasured (non-datapi)
 * fee sources must yield null/zero, floors must be strict, peaks monotonic.
 */
import { describe, it, expect } from "vitest";
import {
  consecutiveAboveFloorObservations,
  runnerObservationMaxGapMs,
} from "../engine/market-runner.js";
import {
  buildHotEnterReasoning,
  buildHotWindowVolumeSpike,
  computeTrailingDrawdown,
  computeUnrealizedPnlPct,
  describeLaunchDrawdownExit,
  describeLaunchTimeboxExit,
  describeLaunchVolumeDecayExit,
  isHotBurstEntry,
  isIlDominant,
  isNetBleedCandidate,
  launchEquityTakeProfitTriggered,
  measureCurrentLaunchFees1h,
  resolveHotWindowSizeBand,
  resolveLaunchDrawdownPct,
  resolveRunnerAprOutlier,
  resolveRunnerHalfWidth,
  resolveScaleInSolCost,
  resolveScaleInTrigger,
  resolveRunnerSizeUsd,
  trackLaunchFeePeak,
  trailingEquityUsd,
} from "../engine/cycle/launch-helpers.js";

describe("measureCurrentLaunchFees1h", () => {
  it("prices measured datapi fees over positive TVL", () => {
    expect(measureCurrentLaunchFees1h("datapi", 2, 10_000)).toBe(200);
  });
  it("is null for modeled/heuristic/unknown sources even with a ratio", () => {
    expect(measureCurrentLaunchFees1h("geckoterminal", 2, 10_000)).toBeNull();
    expect(measureCurrentLaunchFees1h("heuristic", 2, 10_000)).toBeNull();
    expect(measureCurrentLaunchFees1h(undefined, 2, 10_000)).toBeNull();
  });
  it("is null without a ratio or with non-positive TVL", () => {
    expect(measureCurrentLaunchFees1h("datapi", null, 10_000)).toBeNull();
    expect(measureCurrentLaunchFees1h("datapi", 2, 0)).toBeNull();
    expect(measureCurrentLaunchFees1h("datapi", Number.NaN, 10_000)).toBeNull();
  });
});

describe("trackLaunchFeePeak", () => {
  it("only ever moves up, and returns the stored peak", () => {
    const peaks = new Map<string, number>();
    expect(trackLaunchFeePeak(peaks, "p", 10)).toBe(10);
    expect(trackLaunchFeePeak(peaks, "p", 5)).toBe(10);
    expect(trackLaunchFeePeak(peaks, "p", null)).toBe(10);
    expect(trackLaunchFeePeak(peaks, "p", 12)).toBe(12);
    expect(trackLaunchFeePeak(peaks, "other", null)).toBeNull();
  });
});

describe("isIlDominant", () => {
  it("requires IL above both the fee multiple and the USD floor (strict)", () => {
    expect(isIlDominant(21, 10, 2, 5)).toBe(true);
    expect(isIlDominant(20, 10, 2, 5)).toBe(false);
    expect(isIlDominant(6, 0, 2, 5)).toBe(true);
    expect(isIlDominant(5, 0, 2, 5)).toBe(false);
    expect(isIlDominant(0, 0, 2, 5)).toBe(false);
  });
  it("uses operator defaults (2x fees, $5 floor)", () => {
    expect(isIlDominant(11, 5, undefined, undefined)).toBe(true);
    expect(isIlDominant(9, 5, undefined, undefined)).toBe(false);
  });
});

describe("isNetBleedCandidate", () => {
  it("passes only when every conjunct holds", () => {
    expect(isNetBleedCandidate(true, "launch", true, true, 100, 100)).toBe(true);
    expect(isNetBleedCandidate(false, "launch", true, true, 100, 100)).toBe(false);
    expect(isNetBleedCandidate(true, "fallen-angel", true, true, 100, 100)).toBe(false);
    expect(isNetBleedCandidate(true, "launch", false, true, 100, 100)).toBe(false);
    expect(isNetBleedCandidate(true, "launch", true, false, 100, 100)).toBe(false);
    expect(isNetBleedCandidate(true, "launch", true, true, 0, 0)).toBe(false);
  });
});

describe("computeTrailingDrawdown / computeUnrealizedPnlPct", () => {
  it("falls back to the deposit when no peak was stored", () => {
    expect(computeTrailingDrawdown(80, null, 100)).toEqual({ highest: 100, drawdown: 0.2 });
    expect(computeTrailingDrawdown(50, 0, 0)).toEqual({ highest: 0, drawdown: 0 });
  });
  it("is 0 when the deposit is unknown", () => {
    expect(computeUnrealizedPnlPct(0, 50)).toBe(0);
    expect(computeUnrealizedPnlPct(100, 110)).toBeCloseTo(0.1, 12);
  });
});

describe("trailingEquityUsd (equity stock for the trailing stop)", () => {
  const base = {
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    depositedUsd: 100,
    entryAmountXUsd: 50,
    entryAmountYUsd: 50,
  };

  it("no banked fees: equity is the mark", () => {
    expect(trailingEquityUsd(base)).toBe(100);
  });

  it("banked fees/rewards add to the mark (fee-positive dip is not a drawdown)", () => {
    // Mark dipped 11% but $15 of fees are banked: equity drawdown vs a
    // $100 deposit peak is ~0 — the old mark-only stop exited here.
    const dipped = trailingEquityUsd({
      ...base,
      currentValueUsd: 89,
      cumulativeFeesClaimedUsd: 15,
    });
    expect(dipped).toBe(104);
    // Negative drawdown (equity above the seed peak) never breaches.
    expect(computeTrailingDrawdown(dipped, 100, 100).drawdown).toBeCloseTo(-0.04, 12);
  });

  it("recompounded fees are netted out (no double count after compound)", () => {
    // Claimed $10, compounded it back: mark and basis both +$10, banked
    // contribution must stay $0 beyond the mark itself.
    const afterCompound = trailingEquityUsd({
      currentValueUsd: 110,
      cumulativeFeesClaimedUsd: 10,
      cumulativeRewardsClaimedUsd: 0,
      depositedUsd: 110,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
    });
    expect(afterCompound).toBe(110);
  });

  it("legacy rows without entry legs count banked fees in full", () => {
    expect(
      trailingEquityUsd({
        ...base,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
        cumulativeFeesClaimedUsd: 7,
        cumulativeRewardsClaimedUsd: 3,
      }),
    ).toBe(110);
  });

  it("banked contribution floors at 0", () => {
    expect(trailingEquityUsd({ ...base, depositedUsd: 500, cumulativeFeesClaimedUsd: 1 })).toBe(
      100,
    );
  });
});

describe("resolveRunnerHalfWidth", () => {
  it("keeps a finite positive position width, else falls back", () => {
    expect(resolveRunnerHalfWidth(7, 20)).toBe(7);
    expect(resolveRunnerHalfWidth(0, 20)).toBe(20);
    expect(resolveRunnerHalfWidth(Number.NaN, 20)).toBe(20);
    expect(resolveRunnerHalfWidth(-3, 20)).toBe(20);
  });
});

describe("resolveRunnerAprOutlier", () => {
  it("is false when disabled, a spike only when enabled and extreme", () => {
    expect(resolveRunnerAprOutlier(undefined, [1, 1, 1, 1], 10, undefined)).toBe(false);
    expect(resolveRunnerAprOutlier(true, [1, 1, 1, 1], 10, undefined)).toBe(true);
    expect(resolveRunnerAprOutlier(true, [1, 1, 1, 1], 1.5, undefined)).toBe(false);
    expect(resolveRunnerAprOutlier(true, [1, 2], 10, undefined)).toBe(false);
  });
});

describe("hot-window resolvers", () => {
  it("resolveHotWindowSizeBand pins operator defaults", () => {
    expect(resolveHotWindowSizeBand(undefined, undefined, undefined, undefined)).toEqual({
      entrySizeUsd: 30,
      maxPoolTvlUsd: 25_000,
      minPoolTvlUsd: 500,
      printingRatio1h: 1,
    });
    expect(resolveHotWindowSizeBand(50, 10_000, 100, 2)).toEqual({
      entrySizeUsd: 50,
      maxPoolTvlUsd: 10_000,
      minPoolTvlUsd: 100,
      printingRatio1h: 2,
    });
  });

  it("buildHotWindowVolumeSpike is undefined when off and pins defaults when on", () => {
    expect(buildHotWindowVolumeSpike(false, undefined, undefined, undefined)).toBeUndefined();
    expect(buildHotWindowVolumeSpike(undefined, undefined, undefined, undefined)).toBeUndefined();
    expect(buildHotWindowVolumeSpike(true, undefined, undefined, undefined)).toEqual({
      baselineWindow: 8,
      spikeRatio: 2.5,
      minPoints: 5,
      minVolumeUsd: 10_000,
    });
  });

  it("isHotBurstEntry requires a spike verdict below the printing floor", () => {
    expect(isHotBurstEntry({ isSpike: true, ratio: 3 }, 0.5, 1)).toBe(true);
    expect(isHotBurstEntry({ isSpike: true, ratio: 3 }, 2, 1)).toBe(false);
    expect(isHotBurstEntry({ isSpike: false, ratio: 0 }, 0.5, 1)).toBe(false);
    expect(isHotBurstEntry(null, 0.5, 1)).toBe(false);
    expect(isHotBurstEntry({ isSpike: true, ratio: 3 }, null, 1)).toBe(true);
  });

  it("buildHotEnterReasoning distinguishes burst and printing triggers", () => {
    expect(buildHotEnterReasoning(true, 3.25, null, 12_345, 30, 2, 5)).toContain("burst");
    expect(buildHotEnterReasoning(true, 3.25, null, 12_345, 30, 2, 5)).toContain("trips 2/5");
    expect(buildHotEnterReasoning(false, null, 0.42, 12_345, 30, 0, 5)).toContain("printing");
  });
});

describe("scale-in and launch resolvers", () => {
  it("resolveScaleInSolCost is 0n outside SOL-funded mode and positive inside it", () => {
    expect(resolveScaleInSolCost(false, 100, 150, true)).toBe(0n);
    expect(resolveScaleInSolCost(true, 100, 150, true)).toBeGreaterThan(0n);
  });

  it("reserves more lamports at the effective live price ($58) than at the stale config price ($150)", () => {
    // Scale-in wiring passes effectiveSolPriceUsd(cycle, config) =
    // min(config, live) = $58 here; the same $100 top-up must reserve
    // strictly more lamports than at the $150 config price.
    const atEffective = resolveScaleInSolCost(true, 100, 58, true);
    const atConfig = resolveScaleInSolCost(true, 100, 150, true);
    expect(atEffective).toBeGreaterThan(atConfig);
  });

  it("resolveScaleInTrigger pins defaults", () => {
    expect(resolveScaleInTrigger(null, 42, undefined, null, undefined)).toEqual({
      anchorPrice: 0,
      currentPrice: 42,
      stepPct: 0.05,
      steps: 0,
      maxSteps: 3,
    });
  });

  it("resolveLaunchDrawdownPct prefers the runner band only for runners", () => {
    expect(resolveLaunchDrawdownPct(true, 0.4, 0.25)).toBe(0.4);
    expect(resolveLaunchDrawdownPct(false, 0.4, 0.25)).toBe(0.25);
    expect(resolveLaunchDrawdownPct(true, undefined, undefined)).toBe(0.25);
    expect(resolveLaunchDrawdownPct(null, undefined, 0.3)).toBe(0.3);
  });

  it("resolveRunnerSizeUsd returns the current value", () => {
    expect(resolveRunnerSizeUsd(50, 100)).toBe(50);
    expect(resolveRunnerSizeUsd(0, 100)).toBe(0);
  });

  it("exit-reason describers format their legs", () => {
    expect(describeLaunchTimeboxExit(Date.now() - 3.6e6, undefined)).toContain(">= 6h");
    expect(describeLaunchVolumeDecayExit(1, undefined, 100)).toContain("< 10%");
    expect(describeLaunchVolumeDecayExit(null, 0.2, null)).toContain("$0.00");
    expect(describeLaunchDrawdownExit(80, 0.25, 100)).toContain("<= 75%");
  });
});

describe("runner APR persistence cadence", () => {
  it("confirms four observations across production refresh cadence plus scan jitter", () => {
    const refreshMs = 30 * 60 * 1_000;
    const scanJitterMs = 10 * 60 * 1_000;
    const observationStepMs = refreshMs + scanJitterMs;
    const now = 3 * observationStepMs;
    const observations = [3, 2, 1, 0].map((age) => ({
      at: now - age * observationStepMs,
      apr: 500,
    }));
    const maxGapMs = runnerObservationMaxGapMs(refreshMs, scanJitterMs, 4);

    expect(maxGapMs).toBe(3 * observationStepMs);
    expect(consecutiveAboveFloorObservations(observations, 500, now, maxGapMs)).toBe(4);
  });
});

describe("launchEquityTakeProfitTriggered", () => {
  const base = {
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    depositedUsd: 100,
    thresholdPct: 0.07,
    denomination: "usd" as const,
  };
  it("fires at exactly the threshold (boundary inclusive)", () => {
    expect(launchEquityTakeProfitTriggered({ ...base, currentValueUsd: 107 })).toBe(true);
  });
  it("stays quiet below the threshold", () => {
    expect(launchEquityTakeProfitTriggered({ ...base, currentValueUsd: 106.99 })).toBe(false);
  });
  it("banked fees and rewards count toward equity", () => {
    // Mark 102 + fees 4 + rewards 1 = 107 proceeds on a 100 basis.
    expect(
      launchEquityTakeProfitTriggered({
        ...base,
        currentValueUsd: 102,
        cumulativeFeesClaimedUsd: 4,
        cumulativeRewardsClaimedUsd: 1,
      }),
    ).toBe(true);
  });
  it("threshold 0 disables the gate entirely", () => {
    expect(
      launchEquityTakeProfitTriggered({ ...base, currentValueUsd: 1_000, thresholdPct: 0 }),
    ).toBe(false);
  });
  it("never fires on a non-positive basis", () => {
    expect(
      launchEquityTakeProfitTriggered({ ...base, currentValueUsd: 100, depositedUsd: 0 }),
    ).toBe(false);
  });
  it("sol denomination strips SOL beta: USD gain that is flat in SOL does not fire", () => {
    // Basis 100 USD at entry SOL $100 = 1 SOL. Mark 110 USD at exit SOL $110
    // is still 1 SOL — zero SOL-denominated gain despite +10% USD.
    expect(
      launchEquityTakeProfitTriggered({
        ...base,
        currentValueUsd: 110,
        denomination: "sol",
        entrySolPriceUsd: 100,
        exitSolPriceUsd: 110,
      }),
    ).toBe(false);
    // Same mark at a flat SOL price is a real +10% SOL gain → fires at 7%.
    expect(
      launchEquityTakeProfitTriggered({
        ...base,
        currentValueUsd: 110,
        denomination: "sol",
        entrySolPriceUsd: 100,
        exitSolPriceUsd: 100,
      }),
    ).toBe(true);
  });
  it("sol denomination never fires with unknown SOL prices", () => {
    expect(
      launchEquityTakeProfitTriggered({
        ...base,
        currentValueUsd: 200,
        denomination: "sol",
        entrySolPriceUsd: null,
        exitSolPriceUsd: 100,
      }),
    ).toBe(false);
    expect(
      launchEquityTakeProfitTriggered({
        ...base,
        currentValueUsd: 200,
        denomination: "sol",
        entrySolPriceUsd: 100,
        exitSolPriceUsd: null,
      }),
    ).toBe(false);
  });
});
