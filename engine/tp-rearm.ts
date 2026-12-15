/**
 * TP re-arm ("repo bawah") policy (pure).
 *
 * After a take-profit exit the manual playbook immediately re-places a
 * below-market bid-ask ladder ("repo bawah"). The engine normally arms a
 * pool re-entry cooldown after every exit; with TP_REARM_ENABLED a TP exit
 * instead stamps a short-lived re-arm window and the next normal ENTER on
 * that pool is shifted below market as a single-sided quote (Y) bid ladder.
 */

export interface TpRearmPlan {
  /** Signed bin offset from the active bin (negative = below market). */
  readonly dipOffsetBins: number;
  /** Below-market bands must be funded single-sided in quote Y. */
  readonly singleSidedSide: "y";
}

/** Signed bins for a price drop fraction (0 < f < 1). */
function binsForPriceDrop(binStep: number, fraction: number): number {
  const step = 1 + binStep / 10_000;
  return Math.round(Math.log(1 - fraction) / Math.log(step));
}

function stampActive(rearmAtMs: number | null, nowMs: number, windowMs: number): boolean {
  if (rearmAtMs === null || !Number.isFinite(rearmAtMs) || !Number.isFinite(nowMs)) return false;
  if (!(windowMs > 0)) return false;
  const age = nowMs - rearmAtMs;
  return age >= 0 && age <= windowMs;
}

function dipInputsValid(binStep: number, dipPct: number, halfWidthBins: number): boolean {
  if (!Number.isFinite(binStep) || binStep <= 0) return false;
  if (!(dipPct > 0 && dipPct < 1)) return false;
  const halfWidth = Math.floor(halfWidthBins);
  return Number.isFinite(halfWidth) && halfWidth >= 1;
}

/**
 * Resolve the re-arm dip plan from the persisted stamp. Null when re-arm is
 * not active (missing/stale stamp, unusable inputs, zero offset).
 */
export function planTpRearm(input: {
  readonly rearmAtMs: number | null;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly binStep: number;
  readonly dipPct: number;
  readonly halfWidthBins: number;
}): TpRearmPlan | null {
  if (!stampActive(input.rearmAtMs, input.nowMs, input.windowMs)) return null;
  if (!dipInputsValid(input.binStep, input.dipPct, input.halfWidthBins)) return null;
  const halfWidth = Math.floor(input.halfWidthBins);
  const rawDropBins = binsForPriceDrop(input.binStep, input.dipPct);
  // Wholly below the active bin: upper edge must stay under the active bin,
  // otherwise a single-sided-Y deposit allocates zero liquidity on-chain.
  const dipOffsetBins = Math.min(rawDropBins, -(halfWidth + 1));
  if (!(dipOffsetBins < 0)) return null;
  return { dipOffsetBins, singleSidedSide: "y" };
}
