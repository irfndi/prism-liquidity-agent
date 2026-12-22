import { describe, expect } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { feeMomentumFactor, stableDailyFeesUsd } from "../engine/fee-capture.js";

/**
 * Market admission's spike guard and rank basis is `stableDailyFeesUsd`: the
 * MINIMUM daily fee production across the Data API's fee/TVL windows. The
 * whole point is that a single hot window cannot buy admission, so the contract
 * checked here is "the stable figure never exceeds ANY usable window", plus
 * null (unassessable) exactly when no window is usable, and independence from
 * unknown labels and ordering.
 */
const LABELS = ["30m", "1h", "2h", "4h", "12h", "24h"] as const;

type Ratio = number | undefined;
type Windows = Record<string, Ratio>;

const ratioGen = gen.int({ min: 0, max: 2000 }).map((n) => n / 100);
const windowsGen = gen.record({
  "30m": gen.option(ratioGen, { nil: undefined }),
  "1h": gen.option(ratioGen, { nil: undefined }),
  "2h": gen.option(ratioGen, { nil: undefined }),
  "4h": gen.option(ratioGen, { nil: undefined }),
  "12h": gen.option(ratioGen, { nil: undefined }),
  "24h": gen.option(ratioGen, { nil: undefined }),
});
const tvlGen = gen.int({ min: 1, max: 1_000_000 });

function singleWindowDaily(windows: Windows, label: string, tvlUsd: number): number | null {
  return stableDailyFeesUsd({ [label]: windows[label] }, tvlUsd);
}

describe("stable fee APR across windows", () => {
  propTest(
    "stable daily fees equals the minimum usable window",
    property(windowsGen, tvlGen, (windows, tvlUsd) => {
      const perWindow = LABELS.map((label) => singleWindowDaily(windows, label, tvlUsd)).filter(
        (value): value is number => value !== null,
      );
      const stable = stableDailyFeesUsd(windows, tvlUsd);
      if (perWindow.length === 0) {
        expect(stable).toBeNull();
        return;
      }
      const expected = Math.min(...perWindow);
      expect(stable).not.toBeNull();
      expect(stable!).toBeCloseTo(expected, 9);
      expect(Number.isFinite(stable!)).toBe(true);
      expect(stable!).toBeGreaterThanOrEqual(0);
    }),
  );

  propTest(
    "no single window can outrank the stable figure",
    property(windowsGen, tvlGen, (windows, tvlUsd) => {
      const stable = stableDailyFeesUsd(windows, tvlUsd);
      if (stable === null) return;
      for (const label of LABELS) {
        const daily = singleWindowDaily(windows, label, tvlUsd);
        if (daily === null) continue;
        // The admission/rank figure is at most the quietest window: a spiking
        // window (or any single outlier) can therefore never raise it.
        expect(stable).toBeLessThanOrEqual(daily + 1e-9);
      }
    }),
  );

  propTest(
    "unknown window labels neither raise nor lower the stable figure",
    property(windowsGen, tvlGen, (windows, tvlUsd) => {
      const base = stableDailyFeesUsd(windows, tvlUsd);
      const noisy = { ...windows, "7d": 1_000_000, "??": 0, junk: undefined };
      expect(stableDailyFeesUsd(noisy, tvlUsd)).toEqual(base);
    }),
  );

  propTest(
    "an unfunded or unpriceable pool is unassessable, never zero-free",
    property(windowsGen, (windows) => {
      expect(stableDailyFeesUsd(windows, 0)).toBeNull();
      expect(stableDailyFeesUsd(windows, -1)).toBeNull();
      expect(stableDailyFeesUsd(null, 1000)).toBeNull();
      expect(stableDailyFeesUsd(undefined, 1000)).toBeNull();
    }),
  );

  propTest(
    "the momentum tiebreak stays inside its documented band",
    property(windowsGen, (windows) => {
      const factor = feeMomentumFactor(windows);
      expect(Number.isFinite(factor)).toBe(true);
      expect(factor).toBeGreaterThanOrEqual(0.6);
      expect(factor).toBeLessThanOrEqual(1.8);
    }),
  );
});
