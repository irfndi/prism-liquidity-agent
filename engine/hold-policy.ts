import { liveCloseCostsUsd } from "./fee-capture.js";

/**
 * Dynamic hold policy: how long a position must live before an ECONOMIC exit
 * is allowed to fire.
 *
 * A fixed maturity gate (`MIN_YIELD_EXIT_AGE_MS`, 12h) is wrong in both
 * directions:
 *
 * - A pool paying 30,000% APR covers its round trip in ~5 minutes. Holding it
 *   12h before an exit may fire means bleeding IL for 12h on a position that
 *   already paid for itself.
 * - A pool paying 40% APR needs ~11 days. Exiting at 12h realizes a loss that
 *   time would have erased — the exact churn the maturity gate was added for.
 *
 * The measured rate that matters is the one the position is ACTUALLY earning:
 * `accruedFees / age`. From that, the time needed to cover the round trip is
 *
 *     breakEvenHoldMs = roundTripCostUsd × ageMs / accruedFeesUsd
 *
 * which is the same identity as `cost% × 365 / APR%` but uses realized fees
 * instead of a modeled pool APR, so a decaying pool cannot keep a long grace
 * period it no longer earns.
 *
 * Unknown (no age, no fees yet, no cost) falls back to the configured static
 * gate — never to zero, which would remove the protection entirely.
 */

/**
 * OPTIONAL ceiling on the dynamic grace period. Not applied by default: the
 * measured break-even hold is the whole point, and capping it silently
 * re-imposes the fixed gate this module exists to remove (a 40% APR pool needs
 * ~11 days; a 24h cap would authorise its exit at 24h, which is the original
 * bug moved from 12h to 24h). Dead capital is caught by the real backstops
 * that are still wired: `MAX_POSITION_AGE_MS` (7d) and the fee-starvation
 * exit (72h).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The three knobs that price one close: the exit-swap leg (fraction of the
 *  position), the per-claim transaction and the entry/exit transaction. Same
 *  vocabulary as `LiveCloseCostsParams`, so a caller maps its config once. */
export interface CloseCostKnobs {
  readonly swapCostPct: number;
  readonly harvestCostUsd: number;
  readonly txCostUsd: number;
}

/** One modeled round trip in USD for a position of this size and age — the
 *  figure both the live close and the replay kernel must price. */
export function economicExitRoundTripCostUsd(input: {
  readonly positionSizeUsd: number;
  readonly ageMs: number;
  readonly costs: CloseCostKnobs;
}): number {
  return liveCloseCostsUsd({
    positionSizeUsd: input.positionSizeUsd,
    ageDays: Math.max(input.ageMs, 0) / DAY_MS,
    swapCostPct: input.costs.swapCostPct,
    harvestCostUsd: input.costs.harvestCostUsd,
    txCostUsd: input.costs.txCostUsd,
  });
}

/**
 * Yield-regression predicate (BR9): a measured fee APR that fell below
 * `regressionPct` of the entry-time baseline marks dead capital. All three
 * conditions mirror live checkYieldRegressionExit: a positive entry
 * baseline (recorded at ENTER, measured prints only), a positive current
 * print, and a STRICT below-threshold decay. Lean twin: `yield_regression_fires`.
 */
export function yieldRegressionFires(input: {
  readonly entryAprPct: number | null;
  readonly currentAprPct: number;
  readonly regressionPct: number;
}): boolean {
  const entry = input.entryAprPct;
  if (entry === null || !(entry > 0)) return false;
  if (!(input.currentAprPct > 0)) return false;
  return input.currentAprPct < entry * input.regressionPct;
}
