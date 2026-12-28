/** Launch-position policy unit tests (Slice A): every exit trigger at its
 * boundary, non-fires below thresholds, unknown-value null handling, and
 * entry-sizing caps. */
import { describe, it, expect } from "vitest";
import {
  applyMintAuthorityRunnerCap,
  isLaunchRunnerPosition,
  launchEntrySizeUsd,
  scaleInTopUpUsd,
  shouldScaleInRunner,
  shouldScaleInWinner,
} from "../engine/launch-position.js";
import {
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
  type LaunchPositionExitInput,
} from "../engine/blood-launch-exit-kernels.js";
import {
  frozenScaleInBandLeg as scaleInBandLeg,
  frozenScaleInTopUpLegUsd as scaleInTopUpLegUsd,
} from "../scripts/blood/oracle-runner-guards.js";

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
    feeIlExitFires: false,
    staleExitMinutes: 20,
    outOfRangeSinceMs: null,
    feesMeasuredFresh: true,
    ...overrides,
  };
}

describe("launchPositionExit — timebox", () => {
  it("fires at exactly timeboxHours", async () => {
    const r = await launchPositionExit(
      baseInput({ createdAtMs: NOW - 6 * HOUR_MS, currentFees1hUsd: 50 }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("fires past the timebox", async () => {
    const r = await launchPositionExit(
      baseInput({ createdAtMs: NOW - 7 * HOUR_MS, currentFees1hUsd: 50 }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("does not fire just below the timebox", async () => {
    const r = await launchPositionExit(baseInput({ createdAtMs: NOW - 6 * HOUR_MS + 1 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire timebox for a young position (decay may still fire)", async () => {
    // Age-based exit requires the timebox to elapse; a young position whose
    // fees collapsed still exits via volume-decay, not timebox.
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 0 }));
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });
});

describe("launchPositionExit — volume decay", () => {
  it("fires when current 1h fees fall below 10% of peak", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 9.99 }));
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });

  it("does not fire at exactly 10% of peak (strict <)", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 10 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire above the 10% floor", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 50 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak fees are unknown", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 1, peakFees1hUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when current fees are unknown", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak fees are zero", async () => {
    const r = await launchPositionExit(baseInput({ currentFees1hUsd: 0, peakFees1hUsd: 0 }));
    expect(r.exit).toBe(false);
  });
});

describe("launchPositionExit — drawdown", () => {
  it("fires at exactly 25% drawdown", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 75 }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("fires deeper than 25% drawdown", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 50 }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("does not fire just above the 25% line", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 75.01 }));
    expect(r.exit).toBe(false);
  });

  it("does not fire when peak value is unknown", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 10, peakValueUsd: null }));
    expect(r.exit).toBe(false);
  });

  it("is disabled when drawdownPct is 0 (0 = off convention)", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 10, drawdownPct: 0 }));
    expect(r.exit).toBe(false);
  });
});

describe("launchPositionExit — fee/IL verdict", () => {
  it("fires when the Blood fee-il kernel verdict is true", async () => {
    const r = await launchPositionExit(baseInput({ feeIlExitFires: true }));
    expect(r).toEqual({ exit: true, reason: "fee-il" });
  });

  it("does not fire when the kernel verdict is false", async () => {
    const r = await launchPositionExit(baseInput({ feeIlExitFires: false }));
    expect(r.exit).toBe(false);
  });

  it("honours the caller's fail-safe verdict (kernel unavailable / stale)", async () => {
    // The live caller dispatches the Blood fee-il kernel with
    // fees_measured = fresh datapi measured; a stale or unmeasured state
    // yields false and this custom pool rule must stay quiet.
    const r = await launchPositionExit(
      baseInput({ feeIlExitFires: false, feesMeasuredFresh: false }),
    );
    expect(r.exit).toBe(false);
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

  it("fires at exactly the threshold with fresh measured zero fees", async () => {
    expect(await launchPositionExit(staleInput())).toEqual({ exit: true, reason: "stale-no-fee" });
  });

  it("does not fire just under the out-of-range threshold", async () => {
    const r = await launchPositionExit(staleInput({ outOfRangeSinceMs: NOW - 20 * MINUTE_MS + 1 }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("fires past the out-of-range threshold", async () => {
    const r = await launchPositionExit(staleInput({ outOfRangeSinceMs: NOW - 45 * MINUTE_MS }));
    expect(r).toEqual({ exit: true, reason: "stale-no-fee" });
  });

  it("is disabled when staleExitMinutes is 0", async () => {
    const r = await launchPositionExit(staleInput({ staleExitMinutes: 0 }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("never fires when in range (outOfRangeSinceMs null)", async () => {
    const r = await launchPositionExit(staleInput({ outOfRangeSinceMs: null }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("does not fire when current fees are unknown (null)", async () => {
    const r = await launchPositionExit(staleInput({ currentFees1hUsd: null }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("does not fire when fees are not fresh/measured (fail closed)", async () => {
    const r = await launchPositionExit(staleInput({ feesMeasuredFresh: false }));
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("fires at the dust floor boundary and never above it", async () => {
    expect(
      await launchPositionExit(
        staleInput({ currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD }),
      ),
    ).toEqual({ exit: true, reason: "stale-no-fee" });
    expect(
      await launchPositionExit(
        staleInput({ currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD + 0.0001 }),
      ),
    ).toEqual({ exit: false, reason: null });
    expect(await launchPositionExit(staleInput({ currentFees1hUsd: 1 }))).toEqual({
      exit: false,
      reason: null,
    });
  });

  it("treats negative/NaN fees as unknown (fail closed)", async () => {
    expect(await launchPositionExit(staleInput({ currentFees1hUsd: -0.01 }))).toEqual({
      exit: false,
      reason: null,
    });
    expect(await launchPositionExit(staleInput({ currentFees1hUsd: Number.NaN }))).toEqual({
      exit: false,
      reason: null,
    });
  });

  it("keeps existing rule priority: timebox > decay > drawdown > fee-il > stale-no-fee", async () => {
    expect(
      await launchPositionExit(
        staleInput({
          createdAtMs: NOW - 10 * HOUR_MS,
        }),
      ),
    ).toEqual({ exit: true, reason: "timebox" });
    expect(
      await launchPositionExit(
        staleInput({
          peakFees1hUsd: 10,
          currentFees1hUsd: 0,
        }),
      ),
    ).toEqual({ exit: true, reason: "volume-decay" });
    expect(await launchPositionExit(staleInput({ currentValueUsd: 50 }))).toEqual({
      exit: true,
      reason: "drawdown",
    });
    expect(await launchPositionExit(staleInput({ feeIlExitFires: true }))).toEqual({
      exit: true,
      reason: "fee-il",
    });
  });
});

describe("launchPositionExit — rule priority & healthy hold", () => {
  it("timebox wins when several rules fire at once", async () => {
    const r = await launchPositionExit(
      baseInput({
        createdAtMs: NOW - 10 * HOUR_MS, // timebox
        currentFees1hUsd: 1, // decay
        currentValueUsd: 10, // drawdown
        feeIlExitFires: true, // fee-il
      }),
    );
    expect(r).toEqual({ exit: true, reason: "timebox" });
  });

  it("decay wins over drawdown/fee-il when timebox has not elapsed", async () => {
    const r = await launchPositionExit(
      baseInput({
        currentFees1hUsd: 5, // decay
        currentValueUsd: 10, // drawdown
        feeIlExitFires: true, // fee-il
      }),
    );
    expect(r).toEqual({ exit: true, reason: "volume-decay" });
  });

  it("drawdown wins over fee-il when both are below their lines", async () => {
    const r = await launchPositionExit(baseInput({ currentValueUsd: 60, feeIlExitFires: true }));
    expect(r).toEqual({ exit: true, reason: "drawdown" });
  });

  it("holds when everything is healthy and nulls are absent", async () => {
    const r = await launchPositionExit(baseInput());
    expect(r).toEqual({ exit: false, reason: null });
  });

  it("holds with all optional signals unknown (timebox backstops later)", async () => {
    const r = await launchPositionExit(
      baseInput({
        currentFees1hUsd: null,
        peakFees1hUsd: null,
        peakValueUsd: null,
        feeIlExitFires: false,
      }),
    );
    expect(r).toEqual({ exit: false, reason: null });
  });
});

describe("launchEntrySizeUsd", () => {
  it("caps at maxSizeUsd when it is the smallest term", async () => {
    expect(launchEntrySizeUsd({ walletUsd: 1_000, poolTvlUsd: 100_000, maxSizeUsd: 100 })).toBe(
      100,
    );
  });

  it("caps at 0.005 x pool TVL when that is the smallest term", async () => {
    expect(
      launchEntrySizeUsd({ walletUsd: 1_000_000, poolTvlUsd: 10_000, maxSizeUsd: 1_000 }),
    ).toBe(50);
  });

  it("caps at 0.5 x wallet when that is the smallest term", async () => {
    expect(launchEntrySizeUsd({ walletUsd: 100, poolTvlUsd: 10_000_000, maxSizeUsd: 1_000 })).toBe(
      50,
    );
  });

  it("floors at 0 for a negative wallet", async () => {
    expect(launchEntrySizeUsd({ walletUsd: -100, poolTvlUsd: 10_000_000, maxSizeUsd: 1_000 })).toBe(
      0,
    );
  });

  it("floors at 0 for a negative TVL", async () => {
    expect(launchEntrySizeUsd({ walletUsd: 1_000, poolTvlUsd: -1, maxSizeUsd: 100 })).toBe(0);
  });
});

describe("applyMintAuthorityRunnerCap (AX-R)", () => {
  it("clamps an exempt entry to the cap", async () => {
    expect(applyMintAuthorityRunnerCap(100, true, 25)).toEqual({
      sizeUsd: 25,
      clamped: true,
      rejected: false,
    });
  });

  it("leaves an exempt entry below the cap untouched", async () => {
    expect(applyMintAuthorityRunnerCap(10, true, 25)).toEqual({
      sizeUsd: 10,
      clamped: false,
      rejected: false,
    });
  });

  it("rejects (never clamps to zero) an exempt entry when the cap is 0 or non-finite", async () => {
    expect(applyMintAuthorityRunnerCap(100, true, 0)).toEqual({
      sizeUsd: 0,
      clamped: false,
      rejected: true,
    });
    expect(applyMintAuthorityRunnerCap(100, true, Number.NaN).rejected).toBe(true);
  });

  it("never touches a non-exempt pool at the same size (normal pool unaffected)", async () => {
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

  it("scales when the price fell a full step below the anchor", async () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 94 }); // -6% >= 5%
    expect(d.scale).toBe(true);
    expect(d.reason).toContain("step 1/3");
  });

  it("does not scale before the step threshold", async () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 97 }); // -3% < 5%
    expect(d.scale).toBe(false);
  });

  it("stops at max steps", async () => {
    const d = shouldScaleInRunner({ ...base, currentPrice: 90, steps: 3, maxSteps: 3 });
    expect(d.scale).toBe(false);
    expect(d.reason).toContain("max steps");
  });

  it("never scales without a known anchor or price", async () => {
    expect(shouldScaleInRunner({ ...base, anchorPrice: 0 }).scale).toBe(false);
    expect(shouldScaleInRunner({ ...base, currentPrice: 0 }).scale).toBe(false);
  });

  it("re-anchors at the new price on the next step (band tracks the dip)", async () => {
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

  it("scales when price rose a full step above anchor with positive equity", async () => {
    const d = shouldScaleInWinner({ ...base, currentPrice: 106 }); // +6% >= 5%
    expect(d.scale).toBe(true);
    expect(d.reason).toContain("sizing up winner");
  });

  it("does not scale without positive equity even on a rise", async () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 110, equityPositive: false }).scale).toBe(
      false,
    );
  });

  it("does not scale on a dip (dip trigger's territory)", async () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 94 }).scale).toBe(false);
  });

  it("stops at max steps and never scales without anchor/price", async () => {
    expect(shouldScaleInWinner({ ...base, currentPrice: 120, steps: 3 }).scale).toBe(false);
    expect(shouldScaleInWinner({ ...base, anchorPrice: 0, currentPrice: 120 }).scale).toBe(false);
    expect(shouldScaleInWinner({ ...base, currentPrice: 0 }).scale).toBe(false);
  });
});

describe("scaleInTopUpUsd", () => {
  it("sizes min(sizePct x wallet, pool headroom, hard ceiling)", async () => {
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

  it("floors at 0 — no headroom means no top-up", async () => {
    expect(
      scaleInTopUpUsd({ walletUsd: 100, sizePct: 0.25, poolCapUsd: 0, maxTopUpUsd: 100 }),
    ).toBe(0);
    expect(
      scaleInTopUpUsd({ walletUsd: -50, sizePct: 0.25, poolCapUsd: 100, maxTopUpUsd: 100 }),
    ).toBe(0);
  });
});

describe("scale-in band leg (SDK depositOnlyY/depositOnlyX, favorX=false)", () => {
  it("funds a wholly below-market dip band in Y only (upper == active included)", async () => {
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 4867, newUpperBinId: 4877 })).toBe(
      "y",
    );
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 4990, newUpperBinId: 5000 })).toBe(
      "y",
    );
    expect(scaleInTopUpLegUsd("y", 100)).toEqual({ xUsd: 0, yUsd: 100 });
  });

  it("funds a wholly above-market band in X only", async () => {
    expect(scaleInBandLeg({ activeBinId: 5000, newLowerBinId: 5001, newUpperBinId: 5010 })).toBe(
      "x",
    );
    expect(scaleInTopUpLegUsd("x", 100)).toEqual({ xUsd: 100, yUsd: 0 });
  });

  it("splits a centered (winner) band evenly across both legs", async () => {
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
  it("requires flag AND launch mode — a dip-entry flag alone is not provenance", async () => {
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: "launch" })).toBe(true);
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: null })).toBe(false);
    expect(isLaunchRunnerPosition({ launchRunner: true, positionMode: "normal" })).toBe(false);
    expect(isLaunchRunnerPosition({ launchRunner: null, positionMode: "launch" })).toBe(false);
    expect(isLaunchRunnerPosition({})).toBe(false);
  });
});
