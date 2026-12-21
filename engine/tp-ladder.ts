/**
 * Spot TP-ladder + invalidation-stop lifecycle for fallen-angel positions
 * (Wave 19) — pure module.
 *
 * A fallen-angel position is a mean-reversion bet on a distressed-but-clean
 * token. It exits NOT by range-harvesting rebalance but by a ladder of
 * take-profit targets above entry plus a hard invalidation stop below it:
 *
 *   - TP ladder: `rungs` at ascending price targets (fractions ABOVE entry,
 *     e.g. +15% / +30% / +50%), each scaling out a `fraction` of the position.
 *   - Invalidation stop: when price falls to `entry × (1 − stopPct)`, the
 *     thesis is broken — EXIT at confidence 1 (capital protection).
 *
 * EXECUTION MODEL (locked user decision #3): the adapter's `exitPosition` is
 * full-close-only (no bps partial withdraw) and W14 on-chain limit orders are
 * blocked, so ANY reached rung is realized as a FULL EXIT of the whole
 * position at confidence 1 with a `[fa-tp-ladder]` reason. The rung
 * `fraction` / `scaleOutFraction` is NOMINAL metadata only — it never sizes
 * the close (a first rung at 0.4 still closes 100%), no rung index is
 * persisted, and there is NO automatic remainder re-open: a later fallen-angel
 * ENTER, if the pool re-qualifies through discovery/gate/risk in a subsequent
 * cycle, is a fresh position at the then-current price and configured size
 * with a fresh ladder, not the unexited remainder of this one.
 *
 * All functions are pure and side-effect free; the caller persists state.
 */

export interface TpRung {
  /** Take-profit price target (absolute, in the pool's quote-asset price). */
  readonly targetPrice: number;
  /** Fraction of the position scaled out at this rung (0..1). */
  readonly fraction: number;
}

export interface TpLadder {
  readonly rungs: ReadonlyArray<TpRung>;
  /** Total fraction scaled out by the ladder (≤ 1). */
  readonly totalFraction: number;
}

export interface TpLadderConfig {
  /** TP rung targets as fractions ABOVE entry (e.g. [0.15, 0.30, 0.50]). */
  readonly rungs: ReadonlyArray<number>;
  /** Fraction to scale out per rung (e.g. [0.4, 0.3, 0.3]); renormalized to sum ≤ 1. */
  readonly fractions: ReadonlyArray<number>;
  /** Invalidation stop: EXIT when price ≤ entry × (1 − pct). */
  readonly invalidationStopPct: number;
}

interface RawRung {
  readonly targetPrice: number;
  readonly fraction: number;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidInvalidationStopPct(pct: number): boolean {
  // Accepted config boundaries: 0 (stop at entry) and 1 (no positive-price
  // invalidation) are valid — normal-lane TP must survive TRAILING_STOP_PCT
  // 0/1. Negative or >1 percentages would put the stop above entry / below 0.
  return Number.isFinite(pct) && pct >= 0 && pct <= 1;
}

function normalizeRungs(rawRungs: ReadonlyArray<RawRung>): TpLadder | null {
  const sorted = [...rawRungs].sort((a, b) => a.targetPrice - b.targetPrice);
  const total = sorted.reduce((sum, rung) => sum + rung.fraction, 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  // Renormalize so the ladder never scales out more than the whole position.
  const scale = total > 1 ? 1 / total : 1;
  const rungs: TpRung[] = sorted.map((rung) => ({
    targetPrice: rung.targetPrice,
    fraction: rung.fraction * scale,
  }));
  const totalFraction = rungs.reduce((sum, rung) => sum + rung.fraction, 0);
  return { rungs, totalFraction };
}

function buildRung(entryPrice: number, pct: number, fraction: number): RawRung | null {
  if (!isPositiveFinite(pct) || !isPositiveFinite(fraction)) return null;
  const targetPrice = entryPrice * (1 + pct);
  return isPositiveFinite(targetPrice) ? { targetPrice, fraction } : null;
}

/**
 * Build a TP ladder + invalidation price for a fallen-angel entry.
 * - rungs are entry × (1 + rungPct), in ascending order.
 * - fractions are capped at the number of rungs and renormalized so the total
 *   never exceeds 1 (excess is trimmed, not silently dropped from the middle).
 * - invalidationPrice = entry × (1 − invalidationStopPct).
 * Returns null when the config is empty (no rungs) or entry is non-positive.
 * Malformed rungs/fractions/invalidation inputs return null fail-closed
 * instead of fabricating a below-entry target or negative scale-out.
 */
export function buildTpLadder(
  entryPrice: number,
  config: TpLadderConfig,
): { readonly ladder: TpLadder; readonly invalidationPrice: number } | null {
  if (!isPositiveFinite(entryPrice)) return null;
  if (!isValidInvalidationStopPct(config.invalidationStopPct)) return null;
  const rungCount = Math.min(config.rungs.length, config.fractions.length);
  if (rungCount === 0) return null;

  // Pair each rung pct with its fraction BEFORE sorting, so an unsorted
  // input keeps each fraction attached to the target it belongs to.
  const rawRungs: RawRung[] = [];
  for (let i = 0; i < rungCount; i++) {
    const rung = buildRung(entryPrice, config.rungs[i]!, config.fractions[i]!);
    if (rung === null) return null;
    rawRungs.push(rung);
  }
  const ladder = normalizeRungs(rawRungs);
  if (ladder === null) return null;
  const invalidationPrice = entryPrice * (1 - config.invalidationStopPct);
  return { ladder, invalidationPrice };
}

export type TpLadderActionStatus = "none" | "tp" | "invalidation";

export interface TpLadderEvaluation {
  readonly status: TpLadderActionStatus;
  /** The reached rung (status === "tp"), else undefined. */
  readonly rungReached?: TpRung;
  /**
   * The reached rung's nominal fraction. Informational only: execution is a
   * full close (see the module header), never a partial `fraction` exit.
   */
  readonly scaleOutFraction?: number;
  /** True when the reached rung is the last one (informational; any rung full-exits). */
  readonly ladderComplete?: boolean;
  /** Invalidation price (status === "invalidation"), else undefined. */
  readonly invalidationPrice?: number;
}

/**
 * Evaluate the ladder against the current price.
 * - invalidation fires first (capital protection): price ≤ invalidationPrice.
 * - otherwise the FIRST rung whose targetPrice ≤ price fires (a rung is
 *   "reached" once price rises to it; we take the lowest reached, since the
 *   position is scaled out monotonically).
 * - "none" when no rung is reached and the invalidation is not hit.
 */
export function evaluateTpLadder(
  currentPrice: number,
  ladder: TpLadder,
  invalidationPrice: number,
): TpLadderEvaluation {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
    return { status: "none" };
  }
  if (currentPrice <= invalidationPrice) {
    return { status: "invalidation", invalidationPrice };
  }
  const reachedIndex = ladder.rungs.findIndex((rung) => currentPrice >= rung.targetPrice);
  if (reachedIndex === -1) return { status: "none" };
  const rungReached = ladder.rungs[reachedIndex]!;
  return {
    status: "tp",
    rungReached,
    scaleOutFraction: rungReached.fraction,
    ladderComplete: reachedIndex === ladder.rungs.length - 1,
  };
}

/**
 * Serialize a ladder to a compact JSON string for persistence (or null when
 * the ladder is undefined/empty).
 */
export function serializeTpLadder(ladder: TpLadder | undefined): string | null {
  if (ladder === undefined || ladder.rungs.length === 0) return null;
  return JSON.stringify(ladder);
}

function readFinitePositiveNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The toString guard establishes a primitive number; finite/positive check follows.
  const num = value as number;
  return isPositiveFinite(num) ? num : null;
}

function readPersistedRung<T>(value: T): RawRung | null {
  if (Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: The toString guard confirms a plain record; its fields are validated below.
  const record = value as { targetPrice?: unknown; fraction?: unknown };
  const targetPrice = readFinitePositiveNumber(record.targetPrice);
  if (targetPrice === null) return null;
  const fraction = readFinitePositiveNumber(record.fraction);
  if (fraction === null) return null;
  return { targetPrice, fraction };
}

/** Parse a persisted ladder JSON string back into a TpLadder (or null). */
export function parseTpLadder(raw: string | null | undefined): TpLadder | null {
  if (!raw) return null;
  try {
    // SAFETY: JSON.parse output is narrowed to an object shape; rungs are validated by readPersistedRung.
    const parsed = JSON.parse(raw) as { rungs?: unknown };
    if (!Array.isArray(parsed.rungs)) return null;
    const rungs: RawRung[] = [];
    for (const rung of parsed.rungs) {
      const read = readPersistedRung(rung);
      if (read !== null) rungs.push(read);
    }
    return rungs.length === 0 ? null : normalizeRungs(rungs);
  } catch {
    return null;
  }
}
