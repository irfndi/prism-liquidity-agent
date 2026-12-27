/**
 * Positive-PnL-floored trailing take-profit (opt-in).
 *
 * The generic trailing stop protects a peak from BELOW cost basis too: once a
 * position has run up, a 10-20% retracement exits even when the retracement
 * lands at a loss versus the deposit (the "protect a profit that was never
 * locked" failure). This gate arms only after the peak reaches an activation
 * threshold and refuses to fire unless the CURRENT equity is still profitably
 * above the cost basis.
 *
 * Equity stock is the same one the trailing stop and the launch take-profit
 * read (`trailingEquityUsd`): principal mark + banked fees/rewards net of
 * recompounded amounts. `peakEquityUsd` is the persisted `highestValueUsd`,
 * which only a verified mark may advance (see `advanceEquityPeak`), so the
 * peak survives cycles and restarts without an unverified observation ever
 * raising it.
 */

/**
 * Hard floor above the cost basis: the trailing take-profit never fires at or
 * below break-even, even after a gap-down through the trail trigger. Losses
 * are owned by the stop-loss / loss-cap exits, so the trailing TP can never
 * mislabel a loss as a take-profit.
 */
export const TRAILING_TP_MIN_PROFIT_FLOOR_PCT = 0.001;

export interface TrailingTakeProfitInput {
  /** Cost basis (deposited USD). Unknown/non-positive disables the gate. */
  readonly depositedUsd: number;
  /** Current equity (mark + banked fees/rewards), only from a verified mark. */
  readonly currentEquityUsd: number;
  /** Persisted equity peak (highestValueUsd). */
  readonly peakEquityUsd: number;
  /** Fraction above basis at which the trail arms (e.g. 0.05 = +5%). 0 = off. */
  readonly activationPct: number;
  /** Fraction below the peak PnL at which the trail fires (0 < drop < activation). */
  readonly dropPct: number;
  /** Optional net-USD profit floor (e.g. TAKE_PROFIT_MIN_NET_USD; 0 = off). */
  readonly minNetUsd?: number | undefined;
}

export interface TrailingTakeProfitVerdict {
  readonly exit: boolean;
  readonly armed: boolean;
  readonly currentPnlPct: number | null;
  readonly peakPnlPct: number | null;
  readonly trailTriggerPnlPct: number | null;
  readonly reasoning: string | null;
}

const INACTIVE_TRAILING_TP: TrailingTakeProfitVerdict = {
  exit: false,
  armed: false,
  currentPnlPct: null,
  peakPnlPct: null,
  trailTriggerPnlPct: null,
  reasoning: null,
};

function usableUsd(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function usableBasis(input: TrailingTakeProfitInput): boolean {
  return (
    usableUsd(input.depositedUsd) &&
    usableUsd(input.currentEquityUsd) &&
    usableUsd(input.peakEquityUsd)
  );
}

/**
 * The trail only exists with a positive activation and a drop strictly inside
 * `(0, activationPct)`: a 0 (off), a negative, a non-finite, a drop equal to
 * the activation, or a drop that never retraces all leave the gate inert
 * instead of arming a degenerate trail.
 */
function validTrailBand(activationPct: number, dropPct: number): boolean {
  if (!Number.isFinite(activationPct) || activationPct <= 0) return false;
  return Number.isFinite(dropPct) && dropPct > 0 && dropPct < activationPct;
}

/**
 * Pure verdict for the trailing take-profit. Every unusable input fails open
 * (`exit: false`) instead of fabricating a profit: an unknown basis, equity or
 * peak, a disabled activation, or an invalid trail band leaves the gate inert.
 */
export function evaluateTrailingTakeProfit(
  input: TrailingTakeProfitInput,
): TrailingTakeProfitVerdict {
  if (!usableBasis(input)) return INACTIVE_TRAILING_TP;
  if (!validTrailBand(input.activationPct, input.dropPct)) return INACTIVE_TRAILING_TP;
  const minNetUsd = input.minNetUsd ?? 0;
  if (!Number.isFinite(minNetUsd)) return INACTIVE_TRAILING_TP;

  const { depositedUsd, currentEquityUsd } = input;
  const currentPnlPct = (currentEquityUsd - depositedUsd) / depositedUsd;
  // The peak always counts the current observation: a position that gaps UP
  // past the stored peak still arms from this verified mark.
  const peakPnlPct = Math.max(currentPnlPct, (input.peakEquityUsd - depositedUsd) / depositedUsd);
  const armed = peakPnlPct >= input.activationPct;
  const trailTriggerPnlPct = Math.max(TRAILING_TP_MIN_PROFIT_FLOOR_PCT, peakPnlPct - input.dropPct);
  const netPnlUsd = currentEquityUsd - depositedUsd;
  const atProfitFloor = currentPnlPct >= TRAILING_TP_MIN_PROFIT_FLOOR_PCT;
  const exit =
    armed && currentPnlPct <= trailTriggerPnlPct && atProfitFloor && netPnlUsd >= minNetUsd;
  const reasoning = exit
    ? `[trailing-tp] PnL ${(currentPnlPct * 100).toFixed(2)}% fell to the trail trigger ${(trailTriggerPnlPct * 100).toFixed(2)}% (peak ${(peakPnlPct * 100).toFixed(2)}%, trail ${(input.dropPct * 100).toFixed(2)}pp) at net $${netPnlUsd.toFixed(2)} — take profit (hard floor +${(TRAILING_TP_MIN_PROFIT_FLOOR_PCT * 100).toFixed(1)}%)`
    : null;
  return {
    exit,
    armed,
    currentPnlPct,
    peakPnlPct,
    trailTriggerPnlPct,
    reasoning,
  };
}
