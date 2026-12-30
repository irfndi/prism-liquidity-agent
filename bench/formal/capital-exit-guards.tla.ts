/**
 * TLA-ts model for the integer-exact capital-protection exit guards
 * (docs/money-float-audit.md F2 stop-loss, F3 trailing drawdown).
 *
 * Rule under test (from docs/money-float-audit.md and bench/capital-exit-guards.test.ts):
 *   - stop-loss fires iff `deposited > 0` and
 *     `(deposited - current) / deposited > stopLossPct` (strict).
 *   - trailing drawdown fires iff `highest > 0` and
 *     `(highest - current) / highest > trailingStopPct` (strict), with an
 *     absent peak falling back to the deposit and a non-positive peak
 *     reading drawdown 0.
 *
 * All inputs are integer cents / basis points, so the rule is stated in
 * exact rational arithmetic with no float in the model.
 */
import {
  replayStopLossBreached as stopLossBreached,
  replayTrailingDrawdownBreached as trailingDrawdownBreached,
} from "../../scripts/blood/oracle-replay-capital-exit.js";

type Mode = "init" | "stop" | "trail";

let mode: Mode = "init";
let depositedCents = 100;
let highestCents = 100;
let currentCents = 100;
let thresholdBps = 0;
let peakAbsent = false;
let breached = false;

export const stopLoss = (
  deposited: 0 | 100 | 200,
  current: 0 | 85 | 100 | 115,
  stopPctBps: 0 | 1500 | 5000 | 10000,
) => {
  depositedCents = deposited;
  currentCents = current;
  thresholdBps = stopPctBps;
  breached = stopLossBreached({
    depositedUsd: deposited / 100,
    currentValueUsd: current / 100,
    stopLossPct: stopPctBps / 10000,
  });
  highestCents = 0;
  peakAbsent = false;
  mode = "stop";
};

export const trailing = (
  deposited: 0 | 100 | 200,
  highest: 0 | 50 | 100 | 150,
  current: 0 | 50 | 85 | 100 | 150,
  stopPctBps: 0 | 1500 | 10000,
  absent: boolean,
) => {
  depositedCents = deposited;
  highestCents = highest;
  currentCents = current;
  thresholdBps = stopPctBps;
  peakAbsent = absent;
  breached = trailingDrawdownBreached({
    depositedUsd: deposited / 100,
    currentValueUsd: current / 100,
    highestValueUsd: absent ? null : highest / 100,
    trailingStopPct: stopPctBps / 10000,
  });
  mode = "trail";
};

/** Stop-loss: strict threshold rule over a positive deposit; blind otherwise. */
export const stopLossRule = () =>
  mode !== "stop" ||
  breached ===
    (depositedCents > 0 && (depositedCents - currentCents) * 10000 > thresholdBps * depositedCents);

/** Trailing drawdown: strict threshold rule with absent-peak fallback. */
export const trailingRule = () => {
  if (mode !== "trail") return true;
  const peak = peakAbsent ? depositedCents : highestCents;
  const expected = peak > 0 && (peak - currentCents) * 10000 > thresholdBps * peak;
  return breached === expected;
};

/** The stop-loss guard is blind unless a positive deposit is supplied. */
export const stopLossBlindOnZeroDeposit = () => mode !== "stop" || depositedCents > 0 || !breached;
