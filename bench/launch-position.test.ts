/** Launch-position policy unit tests (Slice A): every exit trigger at its
 * boundary, non-fires below thresholds, unknown-value null handling, and
 * entry-sizing caps. */
import { describe, it, expect } from "vitest";
import {
  applyMintAuthorityRunnerCap,
  isLaunchRunnerPosition,
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
  launchEntrySizeUsd,
  scaleInBandLeg,
  scaleInTopUpLegUsd,
  scaleInTopUpUsd,
  shouldScaleInRunner,
  shouldScaleInWinner,
  type LaunchPositionExitInput,
} from "../engine/launch-position.js";

const NOW = 1_800_000_000_000;
const HOUR_MS = 3.6e6;

/** Healthy base state: 1h old, fees well above the 10% floor, no drawdown,
 * healthy fee/IL ratio — nothing should fire. */
function baseInput(overrides: Partial<LaunchPositionExitInput> = {}): LaunchPositionExitInput {
  return {
    createdAtMs: NOW - HOUR_MS,
    now: NOW,
    timeboxHours: 6,
    volumeDecayExitPct: 0.1,
    drawdownPct: 0.25,
    currentFees1hUsd: 20,
    peakFees1hUsd: 100,
    currentValueUsd: 100,
    peakValueUsd: 100,
    feeIlRatio: 2,
    binUtilizationKnown: true,
    staleExitMinutes: 20,
    outOfRangeSinceMs: null,
    feesMeasuredFresh: true,
    ...overrides,
  };
}

describe("launchPositionExit — timebox", () => {
  it("fires at exactly timeboxHours", () => {
    const r = launchPositionExit(
      baseInput({ createdAtMs: NOW - 6 * HOUR_MS, currentFees1hUsd: 50 }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("fires past the timebox", () => {
    const r = launchPositionExit(
      baseInput({ createdAtMs: NOW - 7 * HOUR_MS, currentFees1hUsd: 50 }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("does not fire just below the timebox", () => {
    const r = launchPositionExit(baseInput({ createdAtMs: NOW - 6 * HOUR_MS + 1 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire timebox for a young position (decay may still fire)", () => {
    // Age-based exit requires the timebox to elapse; a young position whose
    // fees collapsed still exits via volume-decay, not timebox.
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 0 }));
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });
});

describe("launchPositionExit — volume decay", () => {
  it("fires when current 1h fees fall below 10% of peak", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 9.99 }));
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });

  it("does not fire at exactly 10% of peak (strict <)", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 10 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire above the 10% floor", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 50 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak fees are unknown", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 1, peakFees1hUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when current fees are unknown", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak fees are zero", () => {
    const r = launchPositionExit(baseInput({ currentFees1hUsd: 0, peakFees1hUsd: 0 }));
    expect(r.exit).toBe(false);
  });
});

describe("launchPositionExit — drawdown", () => {
  it("fires at exactly 25% drawdown", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 75 }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("fires deeper than 25% drawdown", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 50 }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("does not fire just above the 25% line", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 75.01 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak value is unknown", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 10, peakValueUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("is disabled when drawdownPct is 0 (0 = off convention)", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 10, drawdownPct: 0 }));
    expect(r.exit).toBe(false);
  });
});

describe("launchPositionExit — fee/IL floor", () => {
  it("fires below the 0.5 floor", () => {
    const r = launchPositionExit(baseInput({ feeIlRatio: 0.4999 }));
    expect(r).toEqual({ exit: true, reason: "fee-il" });
  });

  it("does not fire at exactly 0.5 (floor is exclusive)", () => {
    const r = launchPositionExit(baseInput({ feeIlRatio: 0.5 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire above the floor", () => {
    const r = launchPositionExit(baseInput({ feeIlRatio: 1.2 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when the ratio is unknown", () => {
    const r = launchPositionExit(baseInput({ feeIlRatio: null }));
    expect(r.exit).toBe(false);
  });

  // The launch lane used to skip the shared predicate's bin-utilization veto:
  // with the bin reserves unknown the IL concentration multiplier falls back
  // to its 1× minimum, which inflates the ratio — a ratio the engine calls
  // untrustworthy must not force this exit on any lane.
  it("does not fire below the floor when the bin reserves are unknown", () => {
    const r = launchPositionExit(
      baseInput({ feeIlRatio: 0.1, binUtilizationKnown: false }),
    );
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("does not fire when the fees were not measured from a fresh datapi state", () => {
    const r = launchPositionExit(
      baseInput({ feeIlRatio: 0.1, feesMeasuredFresh: false }),
    );
    expect(r).toEqual({ exit: false, reason: null });
  });
});

describe("launchPositionExit — stale out-of-range no-fee", () => {
  const MINUTE_MS = 60_000;

  function staleInput(overrides: Partial<LaunchPositionExitInput> = {}): LaunchPositionExitInput {
    // Out-of-range for exactly 20 minutes, fresh measured zero 1h fees, and
    // no observed fee peak so volume-decay cannot preempt stale-no-fee.
    return baseInput({
      currentFees1hUsd: 0,
      peakFees1hUsd: null,
      outOfRangeSinceMs: NOW - 20 * MINUTE_MS,
      staleExitMinutes: 20,
      feesMeasuredFresh: true,
      ...overrides,
    });
  }

  it("fires at exactly the threshold with fresh measured zero fees", () => {
    expect(launchPositionExit(staleInput())).toEqual({ exit: true, reason: "stale-no-fee" });
    expect(LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD).toBe(0.01);
  });

  it("does not fire just under the out-of-range threshold", () => {
    const r = launchPositionExit(staleInput({ outOfRangeSinceMs: NOW - 20 * MINUTE_MS + 1 }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("fires past the out-of-range threshold", () => {
    const r = launchPositionExit(staleInput({ outOfRangeSinceMs: NOW - 45 * MINUTE_MS }));
    expect(r).toEqual({ exit: true, reason: "stale-no-fee" });
  });

  it("is disabled when staleExitMinutes is 0", () => {
    const r = launchPositionExit(staleInput({ staleExitMinutes: 0 }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("never fires when in range (outOfRangeSinceMs null)", () => {
    const r = launchPositionExit(staleInput({ outOfRangeSinceMs: null }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("does not fire when current fees are unknown (null)", () => {
    const r = launchPositionExit(staleInput({ currentFees1hUsd: null }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("does not fire when fees are not fresh/measured (fail closed)", () => {
    const r = launchPositionExit(staleInput({ feesMeasuredFresh: false }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("fires at the dust floor boundary and never above it", () => {
    expect(
      launchPositionExit(staleInput({ currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD })),
    ).toEqual({ exit: true, reason: "stale-no-fee" });
    expect(
      launchPositionExit(
        staleInput({ currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD + 0.0001 }),
      ),
    ).toEqual({ exit: false, reason: null });
    expect(launchPositionExit(staleInput({ currentFees1hUsd: 1 }))).toEqual({
      exit: false,
      reason: null,
    });
  });

  it("treats negative/NaN fees as unknown (fail closed)", () => {
    expect(launchPositionExit(staleInput({ currentFees1hUsd: -0.01 }))).toEqual({
      exit: false,
      reason: null,
    });
    expect(launchPositionExit(staleInput({ currentFees1hUsd: Number.NaN }))).toEqual({
      exit: false,
      reason: null,
    });
  });

  it("keeps existing rule priority: timebox > decay > drawdown > fee-il > stale-no-fee", () => {
    expect(
      launchPositionExit(
        staleInput({
          createdAtMs: NOW - 10 * HOUR_MS,
        }),
      ),
    ).toEqual({ exit: true, reason: "timebox" });
    expect(
      launchPositionExit(
        staleInput({
          peakFees1hUsd: 10,
          currentFees1hUsd: 0,
        }),
      ),
    ).toEqual({ exit: true, reason: "volume-decay" });
    expect(launchPositionExit(staleInput({ currentValueUsd: 50 }))).toEqual({
      exit: true,
      reason: "drawdown",
    });
    expect(launchPositionExit(staleInput({ feeIlRatio: 0.1 }))).toEqual({
      exit: true,
      reason: "fee-il",
    });
  });
});

describe("launchPositionExit — rule priority & healthy hold", () => {
  it("timebox wins when several rules fire at once", () => {
    const r = launchPositionExit(
      baseInput({
        createdAtMs: NOW - 10 * HOUR_MS, // timebox
        currentFees1hUsd: 1, // decay
        currentValueUsd: 10, // drawdown
        feeIlRatio: 0.1, // fee-il
      }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("decay wins over drawdown/fee-il when timebox has not elapsed", () => {
    const r = launchPositionExit(
      baseInput({
        currentFees1hUsd: 5, // decay
        currentValueUsd: 10, // drawdown
        feeIlRatio: 0.1, // fee-il
      }),
    );
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });

  it("drawdown wins over fee-il when both are below their lines", () => {
    const r = launchPositionExit(baseInput({ currentValueUsd: 60, feeIlRatio: 0.1 }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("holds when everything is healthy and nulls are absent", () => {
    const r = launchPositionExit(baseInput());
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("holds with all optional signals unknown (timebox backstops later)", () => {
    const r = launchPositionExit(
      baseInput({
        currentFees1hUsd: null,
        peakFees1hUsd: null,
        peakValueUsd: null,
        feeIlRatio: null,
      }),
    );
    expect(r).toEqual({ exit: false, reason: null });
  });
});

describe("launchEntrySizeUsd", () => {
  it("caps at maxSizeUsd when it is the smallest term", () => {
    expect(launchEntrySizeUsd({ walletUsd: 1_000, poolTvlUsd: 100_000, maxSizeUsd: 100 })).toBe(
      100,
    );
  });

  it("caps at 0.005 x pool TVL when that is the smallest term", () => {
    expect(
      launchEntrySizeUsd({ walletUsd: 1_000_000, poolTvlUsd: 10_000, maxSizeUsd: 1_000 }),
    ).toBe(50);
  });

  it("caps at 0.5 x wallet when that is the smallest term", () => {
    expect(launchEntrySizeUsd({ walletUsd: 100, poolTvlUsd: 10_000_000, maxSizeUsd: 1_000 })).toBe(
      50,
    );
  });

  it("floors at 0 for a negative wallet", () => {
    expect(launchEntrySizeUsd({ walletUsd: -100, poolTvlUsd: 10_000_000, maxSizeUsd: 1_000 })).toBe(
      0,
    );
  });

  it("floors at 0 for a negative TVL", () => {
    expect(launchEntrySizeUsd({ walletUsd: 1_000, poolTvlUsd: -1, maxSizeUsd: 100 })).toBe(0);
  });
});

describe("applyMintAuthorityRunnerCap (AX-R)", () => {
  it("clamps an exempt entry to the cap", () => {
    expect(applyMintAuthorityRunnerCap(100, true, 25)).toEqual({
      sizeUsd: 25,
      clamped: true,
      rejected: false,
    });
  });

  it("leaves an exempt entry below the cap untouched", () => {
    expect(applyMintAuthorityRunnerCap(10, true, 25)).toEqual({
      sizeUsd: 10,
      clamped: false,
      rejected: false,
    });
  });

  it("rejects (never clamps to zero) an exempt entry when the cap is 0 or non-finite", () => {
    expect(applyMintAuthorityRunnerCap(100, true, 0)).toEqual({
      sizeUsd: 0,
      clamped: false,
      rejected: true,
    });
    expect(applyMintAuthorityRunnerCap(100, true, Number.NaN).rejected).toBe(true);
  });

  it("never touches a non-exempt pool at the same size (normal pool unaffected)", () => {
    expect(applyMintAuthorityRunnerCap(100, false, 25)).toEqual({
      sizeUsd: 100,
      clamped: false,
      rejected: false,
    });
    expect(applyMintAuthorityRunnerCap(100, false, 0)).toEqual({
      sizeUsd: 100,
      clamped: false,
      rejected: false,
    });
  });
});

describe("shouldScaleInRunner (Heart Attack step 2)", () => {
  const base = { anchorPrice: 100, currentPrice: 100, stepPct: 0.05, steps: 0, maxSteps: 3 };

  it("scales when the price fell a full step below the anchor", () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 94 }); // -6% >= 5%
    expect(d.scale).toBe(true);
    expect(d.reason).toContain("step 1/3");
  });

  it("does not scale before the step threshold", () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 97 }); // -3% < 5%
    expect(d.scale).toBe(false);
  });

  it("stops at max steps", () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 90, steps: 3, maxSteps: 3 });
    expect(d.scale).toBe(false);
    expect(d.reason).toContain("max steps");
  });

  it("never scales without a known anchor or price", () => {
    expect(shouldScaleInRunner({ ...base, anchorPrice: 0 }).scale).toBe(false);
    expect(shouldScaleInRunner({ ...base, currentPrice: 0 }).scale).toBe(false);
  });

  it("re-anchors at the new price on the next step (band tracks the dip)", () => {
    // Step 1 fired at 94 -> anchor becomes 94; step 2 fires at <= 89.3.
    expect(shouldScaleInRunner({ ...base, currentPrice: 94 }).scale).toBe(true);
    expect(
      shouldScaleInRunner({ ...base, anchorPrice: 94, currentPrice: 89, steps: 1 }).scale,
    ).toBe(true);
    expect(
      shouldScaleInRunner({ ...base, anchorPrice: 94, currentPrice: 92, steps: 1 }).scale,
    ).toBe(false);
  });
});

describe("shouldScaleInWinner (AX-X size-up-winners)", () => {
  const base = {
    anchorPrice: 100,
    currentPrice: 100,
    stepPct: 0.05,
    steps: 0,
    maxSteps: 3,
    equityPositive: true,
  };

  it("scales when price rose a full step above anchor with positive equity", () => {
    const d = shouldScaleInWinner({ ...base, currentPrice: 106 }); // +6% >= 5%
    expect(d.scale).toBe(true);
    expect(d.reason).toContain("sizing up winner");
  });

  it("does not scale without positive equity even on a rise", () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 110, equityPositive: false }).scale).toBe(
      false,
    );
  });

  it("does not scale on a dip (dip trigger's territory)", () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 94 }).scale).toBe(false);
  });

  it("stops at max steps and never scales without anchor/price", () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 120, steps: 3 }).scale).toBe(false);
    expect(shouldScaleInWinner({ ...base, anchorPrice: 0, currentPrice: 120 }).scale).toBe(false);
    expect(shouldScaleInWinner({ ...base, currentPrice: 0 }).scale).toBe(false);
  });
});

describe("scaleInTopUpUsd", () => {
  it("sizes min(sizePct x wallet, pool headroom, hard ceiling)", () => {
    expect(
      scaleInTopUpUsd({ walletUsd: 100, sizePct: 0.25, poolCapUsd: 50, maxTopUpUsd: 100 }),
    ).toBe(25);
    expect(
      scaleInTopUpUsd({ walletUsd: 100, sizePct: 0.25, poolCapUsd: 10, maxTopUpUsd: 100 }),
    ).toBe(10);
    expect(
      scaleInTopUpUsd({ walletUsd: 1000, sizePct: 0.25, poolCapUsd: 1000, maxTopUpUsd: 100 }),
    ).toBe(100);
  });

  it("floors at 0 — no headroom means no top-up", () => {
    expect(
      scaleInTopUpUsd({ walletUsd: 100, sizePct: 0.25, poolCapUsd: 0, maxTopUpUsd: 100 }),
    ).toBe(0);
    expect(
      scaleInTopUpUsd({ walletUsd: -50, sizePct: 0.25, poolCapUsd: 100, maxTopUpUsd: 100 }),
    ).toBe(0);
  });
});

describe("scale-in band leg (SDK depositOnlyY/depositOnlyX, favorX=false)", () => {
  it("funds a wholly below-market dip band in Y only (upper == active included)", () => {
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 4867, newUpperBinId: 4877 })).toBe(
      "y",
    );
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 4990, newUpperBinId: 5000 })).toBe(
      "y",
    );
    expect(scaleInTopUpLegUsd("y", 100)).toEqual({ xUsd: 0, yUsd: 100 });
  });

  it("funds a wholly above-market band in X only", () => {
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 5001, newUpperBinId: 5010 })).toBe(
      "x",
    );
    expect(scaleInTopUpLegUsd("x", 100)).toEqual({ xUsd: 100, yUsd: 0 });
  });

  it("splits a centered (winner) band evenly across both legs", () => {
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 4999, newUpperBinId: 5001 })).toBe(
      "both",
    );
    // Lower edge exactly at the active bin is still two-sided (favorX=false).
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 5000, newUpperBinId: 5001 })).toBe(
      "both",
    );
    expect(scaleInTopUpLegUsd("both", 100)).toEqual({ xUsd: 50, yUsd: 50 });
  });
});

describe("isLaunchRunnerPosition (proper runner identity)", () => {
  it("requires flag AND launch mode — a dip-entry flag alone is not provenance", () => {
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: "launch" })).toBe(true);
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: null })).toBe(false);
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: "normal" })).toBe(false);
    expect(isLaunchRunnerPosition({ launchRunner: null, positionMode: "launch" })).toBe(false);
    expect(isLaunchRunnerPosition({})).toBe(false);
  });
});
