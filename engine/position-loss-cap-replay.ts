/**
 * Frozen synchronous position-loss-cap replay oracle.
 *
 * The production live path dispatches the `exit-ta-guards`
 * `loss_magnitude_fires` kernel (`engine/blood-exit-ta-guard-kernels.ts`) and
 * carries no TypeScript twin. This module keeps the retired float predicate
 * for the frozen fixture/parity oracles and the sync ordering tests; it is
 * never imported by the live exit path.
 */
import { positionLossCapReasoning, type PositionLossCapInput } from "./position-loss-cap.js";

/**
 * Loss-cap ordering guard (PRIS-18 ledger proposal 3): when a position
 * breaches the loss cap, the cap branch must win over the drift-volatility
 * branch at the same decision point. Frozen replay copy.
 */
export interface PreVolatilityExitInput extends PositionLossCapInput {
  readonly markUsable: boolean;
}

export type PreVolatilityExit =
  | { readonly kind: "loss-cap"; readonly reasoning: string }
  | { readonly kind: "volatility" };

/** Frozen host oracle for the `loss_magnitude_fires` floor. */
export function replayIsPositionLossCapBreached(input: PositionLossCapInput): boolean {
  const pct = input.maxLossPct;
  if (!Number.isFinite(pct) || pct <= 0) return false;
  const floorPct = Math.min(pct, 1);
  if (
    !Number.isFinite(input.depositedUsd) ||
    !(input.depositedUsd > 0) ||
    !Number.isFinite(input.currentValueUsd) ||
    !Number.isFinite(input.cumulativeFeesClaimedUsd) ||
    !Number.isFinite(input.cumulativeRewardsClaimedUsd) ||
    input.cumulativeFeesClaimedUsd < 0 ||
    input.cumulativeRewardsClaimedUsd < 0
  ) {
    return false;
  }
  const pnl =
    input.currentValueUsd +
    input.cumulativeFeesClaimedUsd +
    input.cumulativeRewardsClaimedUsd -
    input.depositedUsd;
  return pnl <= -(input.depositedUsd * floorPct);
}

export function capExitBeforeVolatility(input: PreVolatilityExitInput): PreVolatilityExit {
  if (input.markUsable && replayIsPositionLossCapBreached(input)) {
    return { kind: "loss-cap", reasoning: positionLossCapReasoning(input) };
  }
  return { kind: "volatility" };
}
