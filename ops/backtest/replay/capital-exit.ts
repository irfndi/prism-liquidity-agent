/**
 * Synchronous replay oracle for the capital-protection exit guards.
 *
 * The live path is Blood-primary (`capital-exit` request in
 * `engine/blood-entry-kernels.ts`) and never imports this module. The pure
 * synchronous `decidePool` replay core / offline backtest and the direct
 * `evaluateRisk` callers cannot await the persistent worker, so they keep the
 * frozen integer-exact comparison copy here. The committed fixture table
 * (`native/blood/fixtures/capital-exit-cases.json`) and the `capital` parity
 * entry pin this copy against Blood.
 */
import {
  stopLossFixedLegs,
  trailingDrawdownFixedLegs,
} from "../../../engine/capital-exit-guards.js";

const BPS_SCALE = 10_000n;

/** Position stop-loss: loss `(deposited − current) / deposited` strictly
 *  exceeds `stopLossPct`, exact BigInt cross-multiplication over 1e-12 USD. */
export function replayStopLossBreached(input: {
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly stopLossPct: number;
}): boolean {
  const { depositedFixed, currentFixed, stopBps } = stopLossFixedLegs(input);
  if (depositedFixed === null || depositedFixed <= 0n) return false;
  if (currentFixed === null || stopBps === null) return false;
  return (depositedFixed - currentFixed) * BPS_SCALE > stopBps * depositedFixed;
}

/** Equity trailing drawdown: drawdown `(highest − value) / highest` strictly
 *  exceeds `trailingStopPct`, exact BigInt cross-multiplication. */
export function replayTrailingDrawdownBreached(input: {
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null | undefined;
  readonly depositedUsd: number;
  readonly trailingStopPct: number;
}): boolean {
  const { highestFixed, valueFixed, thresholdBps } = trailingDrawdownFixedLegs(input);
  if (highestFixed === null || thresholdBps === null) return false;
  if (highestFixed === 0n) return 0 > input.trailingStopPct;
  if (valueFixed === null) return false;
  return (highestFixed - valueFixed) * BPS_SCALE > thresholdBps * highestFixed;
}
