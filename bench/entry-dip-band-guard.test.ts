/**
 * Regression: a forced single-sided dip band must keep ONE EMPTY BIN between
 * itself and the active bin.
 *
 * `resolveEntryRangeSupport` (enforced at live dispatch) requires
 * `active - upper - 1 >= 1` for a forced single-sided-Y band, and the mirror
 * for X. Three planners clamped their near edge to `active - 1` — "wholly
 * below the active bin" by the letter, but with zero empty bins — so the
 * entry they planned was refused by the guard that decides whether the entry
 * may broadcast at all. Paper lanes never run the guard, so the shapes looked
 * healthy in simulation.
 *
 * Field-shaped reproducer: binStep 250 / halfWidth 15 is a coarse memecoin
 * pool, and `dipPct` 0.03 is the shipped `TP_REARM_DIP_PCT` default.
 */
import { describe, expect, it } from "vitest";
import {
  clampRunnerHalfWidth,
  resolveRunnerBandGeometry,
  resolveRunnerDipOffset,
} from "../engine/cycle/entry-geometry.js";
import { planRunnerSellLadder } from "../engine/cycle/runner-sell-ladder.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import { planChaseUpRange } from "../engine/runner-chase-relist.js";
import { type TaSignal, resolveTaEntryDip } from "../engine/ta-signals.js";
import { planTpRearm } from "../engine/tp-rearm.js";

const ACTIVE_BIN = 5_000;

function guardFor(
  lowerBinId: number,
  upperBinId: number,
  side: "x" | "y",
): ReturnType<typeof resolveEntryRangeSupport> {
  return resolveEntryRangeSupport({
    activeBinId: ACTIVE_BIN,
    lowerBinId,
    upperBinId,
    depositXAtomic: side === "x" ? 1_000_000n : 0n,
    depositYAtomic: side === "y" ? 1_000_000n : 0n,
    forcedSide: side,
  });
}

function bandFor(halfWidthBins: number, dipOffsetBins: number) {
  return {
    lowerBinId: ACTIVE_BIN - halfWidthBins + dipOffsetBins,
    upperBinId: ACTIVE_BIN + halfWidthBins + dipOffsetBins,
  };
}

const POOL_GEOMETRIES = [
  { binStep: 250, halfWidthBins: 15, dipPct: 0.03 },
  { binStep: 100, halfWidthBins: 15, dipPct: 0.03 },
  { binStep: 200, halfWidthBins: 15, dipPct: 0.02 },
  { binStep: 25, halfWidthBins: 20, dipPct: 0.01 },
  { binStep: 10, halfWidthBins: 25, dipPct: 0.03 },
  { binStep: 4, halfWidthBins: 25, dipPct: 0.05 },
  { binStep: 1, halfWidthBins: 25, dipPct: 0.02 },
] as const;

const TA_SIGNAL: TaSignal = {
  percentB: 0.2,
  supertrendDirection: "up",
  supportPrice: 148,
  brokenSupport: false,
  atSupport: true,
  athProximity: 0.94,
  extendedTop: false,
};

describe("forced dip bands keep an empty bin from the active bin", () => {
  it("tp re-arm plans a band the entry-range guard accepts", () => {
    for (const { binStep, halfWidthBins, dipPct } of POOL_GEOMETRIES) {
      const plan = planTpRearm({
        rearmAtMs: 1_000_000,
        nowMs: 1_000_100,
        windowMs: 3_600_000,
        binStep,
        dipPct,
        halfWidthBins,
      });
      expect(plan, `binStep=${binStep} dipPct=${dipPct}`).not.toBeNull();
      const band = bandFor(halfWidthBins, plan!.dipOffsetBins);
      const verdict = guardFor(band.lowerBinId, band.upperBinId, plan!.singleSidedSide);
      expect(
        verdict.ok,
        `binStep=${binStep} band=${band.lowerBinId}..${band.upperBinId}: ${
          verdict.ok ? "" : verdict.reason
        }`,
      ).toBe(true);
    }
  });

  it("TA limit proxy plans a band the entry-range guard accepts", () => {
    for (const { binStep, halfWidthBins } of POOL_GEOMETRIES) {
      const dip = resolveTaEntryDip({
        signal: TA_SIGNAL,
        currentPrice: 150,
        turnover: 0.01,
        binStep,
        halfWidthBins,
        config: { limitProxyEnabled: true, limitDipPct: 0.03, maxTurnover: 0.1 },
      });
      expect(dip, `binStep=${binStep}`).not.toBeNull();
      expect(dip!.singleSided).toBe("y");
      const band = bandFor(halfWidthBins, dip!.dipOffsetBins);
      const verdict = guardFor(band.lowerBinId, band.upperBinId, "y");
      expect(
        verdict.ok,
        `binStep=${binStep} band=${band.lowerBinId}..${band.upperBinId}: ${
          verdict.ok ? "" : verdict.reason
        }`,
      ).toBe(true);
    }
  });

  it("chase-up re-anchors the TP re-arm dip band where the guard accepts it", () => {
    // A band that reaches the active bin is still refused outright.
    expect(
      planChaseUpRange({ activeBinId: ACTIVE_BIN, dipOffsetBins: -5, halfWidthBins: 5 }),
    ).toBeNull();
    for (const { binStep, halfWidthBins, dipPct } of POOL_GEOMETRIES) {
      const plan = planTpRearm({
        rearmAtMs: 1_000_000,
        nowMs: 1_000_100,
        windowMs: 3_600_000,
        binStep,
        dipPct,
        halfWidthBins,
      });
      expect(plan, `binStep=${binStep} dipPct=${dipPct}`).not.toBeNull();
      const chase = planChaseUpRange({
        activeBinId: ACTIVE_BIN,
        dipOffsetBins: plan!.dipOffsetBins,
        halfWidthBins,
      });
      expect(chase, `binStep=${binStep} dip=${plan!.dipOffsetBins}`).not.toBeNull();
      const verdict = guardFor(chase!.newLowerBinId, chase!.newUpperBinId, "y");
      expect(
        verdict.ok,
        `binStep=${binStep} band=${chase!.newLowerBinId}..${chase!.newUpperBinId}: ${
          verdict.ok ? "" : verdict.reason
        }`,
      ).toBe(true);
    }
  });

  it("runner band is either guard-accepted or fails closed", () => {
    for (const { binStep, dipPct } of POOL_GEOMETRIES) {
      const dipOffset = resolveRunnerDipOffset(binStep, dipPct);
      const halfWidth = clampRunnerHalfWidth(dipOffset, Number.POSITIVE_INFINITY, 100);
      const fits = resolveEntryRangeSupport({
        activeBinId: ACTIVE_BIN,
        lowerBinId: ACTIVE_BIN + dipOffset - halfWidth,
        upperBinId: ACTIVE_BIN + dipOffset + halfWidth,
        depositXAtomic: 0n,
        depositYAtomic: 1_000_000n,
        forcedSide: "y",
      }).ok;
      const geometry = resolveRunnerBandGeometry(
        {
          solBidResearchEnabled: false,
          paperTrading: false,
          solBidResearchDepthPct: 0.25,
          launchRunnerDipPct: dipPct,
          launchRunnerHalfWidthBins: Number.POSITIVE_INFINITY,
          maxRebalanceRangeBins: 100,
        },
        binStep,
        {
          solBidResearchActive: false,
          solBidEntryAdmitted: true,
          entryBand: { dipOffset, halfWidth, fits },
        },
      );
      if (geometry.ok === false) {
        expect(geometry.reason).toContain("[runner-band]");
        continue;
      }
      const { dipOffsetBins, halfWidthBins } = geometry;
      const band = bandFor(halfWidthBins, dipOffsetBins);
      const verdict = guardFor(band.lowerBinId, band.upperBinId, "y");
      expect(
        verdict.ok,
        `binStep=${binStep} band=${band.lowerBinId}..${band.upperBinId}: ${
          verdict.ok ? "" : verdict.reason
        }`,
      ).toBe(true);
    }
  });

  it("sell ladder stays wholly above the active bin (control)", () => {
    const plan = planRunnerSellLadder({ enabled: true, gapBins: 0, halfWidthBins: 5 }, ACTIVE_BIN);
    expect(plan.applied).toBe(true);
    const verdict = guardFor(plan.lowerBinId!, plan.upperBinId!, "x");
    expect(verdict.ok, verdict.ok ? "" : verdict.reason).toBe(true);
  });
});
