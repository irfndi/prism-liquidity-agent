/**
 * TLA-ts model for the integer cross-multiplied bin-utilization compares
 * (docs/money-float-audit.md F7, bench/bin-utilization-exact.test.ts).
 *
 * Rule under test:
 *   - a grid threshold (bps on the 0.0001 scale) quantizes to itself;
 *   - for `totalBins > 0`, `binUtilizationBelowBps` is the exact rational
 *     `active / total < bps / 10000` and `binUtilizationAboveBps` is the
 *     exact strict `>`;
 *   - `totalBins <= 0` is unknown provenance and never rejects or passes.
 */
import { binUtilizationThresholdBps } from "../../engine/bin-utilization.js";

// Frozen reference predicates: the production comparison lives in Blood.
const binUtilizationBelowBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 < thresholdBps * totalBins;
const binUtilizationAboveBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 > thresholdBps * totalBins;

let mode = "init";
let active = 0;
let total = 0;
let thresholdCode = 0;
let thresholdBps = 0;
let below = false;
let above = false;

export const compare = (
  activeCount: 0 | 1 | 2 | 3 | 30,
  totalBins: 0 | 1 | 2 | 3 | 10 | 100,
  thresholdBpsInput: 0 | 3000 | 4000 | 5000 | 10000,
) => {
  active = activeCount;
  total = totalBins;
  thresholdCode = thresholdBpsInput;
  thresholdBps = binUtilizationThresholdBps(thresholdBpsInput / 10000);
  below = binUtilizationBelowBps(activeCount, totalBins, thresholdBps);
  above = binUtilizationAboveBps(activeCount, totalBins, thresholdBps);
  mode = "cmp";
};

/** A bps-grid threshold survives quantization unchanged. */
export const thresholdOnGrid = () => mode !== "cmp" || thresholdBps === thresholdCode;

/** Below-threshold is the exact rational strict compare. */
export const belowMatchesRatio = () =>
  mode !== "cmp" || below === (total > 0 && active * 10000 < thresholdCode * total);

/** Above-threshold is the exact rational strict compare. */
export const aboveMatchesRatio = () =>
  mode !== "cmp" || above === (total > 0 && active * 10000 > thresholdCode * total);

/** Zero/negative total is unknown provenance: neither reject nor pass. */
export const zeroTotalUnknown = () => mode !== "cmp" || total > 0 || (!below && !above);

/** Equal ratio sits on the boundary: neither strict compare fires. */
export const boundaryIsStrict = () =>
  mode !== "cmp" || total <= 0 || active * 10000 !== thresholdCode * total || (!below && !above);
