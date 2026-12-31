/**
 * Fee-included net-PnL floor for the discretionary `[oor-above-profit-lock]`
 * exit (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`, default 0 = off).
 *
 * Field basis: live's `[oor-above-profit-lock]` clipped single-sided positions
 * at `+$0.34`, `-$0.17`, `-$0.34` after paying `$1.30` entry overhead + exit
 * cost (`~$1.68` round trip) because it had no minimum fee-included net-profit
 * floor (unlike `TAKE_PROFIT_MIN_NET_USD`). When enabled, the profit lock
 * suppresses the premature clip until the position's fee-included net clears
 * the configured floor, letting it keep harvesting fees or hand off to a
 * sovereign exit.
 *
 * Accounting (double-claim-free, per `engine/pnl.ts`):
 *   net = currentValueUsd
 *       + cumulativeFeesClaimedUsd
 *       + cumulativeRewardsClaimedUsd
 *       + (unclaimedFeesIncludedInCurrentValue ? 0 : (unclaimedFeesUsd ?? 0))
 *       - depositedUsd
 *       - entryOverheadUsd
 *
 * Claimed fees/rewards are separate from position `currentValueUsd`. If the
 * caller reports that `currentValueUsd` already embeds unclaimed fees, the
 * optional `unclaimedFeesUsd` is NEVER added (explicit double-claim guard);
 * otherwise a supplied measured `unclaimedFeesUsd` is included exactly once.
 *
 * Fail-safe invariant: unknown valuation/overhead (null, undefined, NaN,
 * non-positive deposit, unusable unclaimed figure) ALLOWS the exit. A
 * profit-lock floor must never trap a position when its P&L cannot be priced.
 *
 * Scope: this predicate gates ONLY the discretionary `[oor-above-profit-lock]`
 * exit. Sovereign exits (`[post-entry-security]`, `[position-loss-cap]`,
 * `[trailing-stop]`, `[tvl-drop]`, `[normal-bidask-runaway]`,
 * `[normal-bidask-timebox]`, …) never consult it.
 */

interface OorAboveMinNetFloorInput {
  readonly minNetUsd: number;
  readonly depositedUsd: number | null | undefined;
  readonly currentValueUsd: number | null | undefined;
  readonly cumulativeFeesClaimedUsd: number | null | undefined;
  readonly cumulativeRewardsClaimedUsd: number | null | undefined;
  readonly entryOverheadUsd: number | null | undefined;
  readonly unclaimedFeesIncludedInCurrentValue: boolean;
  readonly unclaimedFeesUsd?: number | null | undefined;
}

interface OorAboveMinNetFloorVerdict {
  readonly allowed: boolean;
  readonly feeIncludedNetUsd: number | null;
  readonly reason: string;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/** Optional unclaimed-fee addend, counted at most once; null = unusable input. */
function unclaimedFeesAddend(
  input: Pick<OorAboveMinNetFloorInput, "unclaimedFeesIncludedInCurrentValue" | "unclaimedFeesUsd">,
): number | null {
  if (input.unclaimedFeesIncludedInCurrentValue) return 0;
  const unclaimed = input.unclaimedFeesUsd;
  if (unclaimed === null || unclaimed === undefined) return 0;
  if (!Number.isFinite(unclaimed) || unclaimed < 0) return null;
  return unclaimed;
}

function unknownPnlAllowExit(): OorAboveMinNetFloorVerdict {
  return { allowed: true, feeIncludedNetUsd: null, reason: "unknown-pnl-allow-exit" };
}

function requiredEconomicInputsUsable(
  input: OorAboveMinNetFloorInput,
): input is OorAboveMinNetFloorInput & {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly entryOverheadUsd: number;
} {
  return (
    isFiniteNumber(input.depositedUsd) &&
    input.depositedUsd > 0 &&
    isFiniteNumber(input.currentValueUsd) &&
    isFiniteNumber(input.cumulativeFeesClaimedUsd) &&
    isFiniteNumber(input.cumulativeRewardsClaimedUsd) &&
    isFiniteNumber(input.entryOverheadUsd) &&
    input.entryOverheadUsd >= 0
  );
}

/**
 * Evaluate the fee-included net-PnL floor for `[oor-above-profit-lock]`.
 * Floor disabled (`minNetUsd <= 0` or non-finite) is byte-identical allow.
 */
export function evaluateOorAboveMinNetFloor(
  input: OorAboveMinNetFloorInput,
): OorAboveMinNetFloorVerdict {
  if (!Number.isFinite(input.minNetUsd) || input.minNetUsd <= 0) {
    return { allowed: true, feeIncludedNetUsd: null, reason: "floor-disabled" };
  }
  if (!requiredEconomicInputsUsable(input)) return unknownPnlAllowExit();
  const unclaimedAdd = unclaimedFeesAddend(input);
  if (unclaimedAdd === null) return unknownPnlAllowExit();
  const feeIncludedNetUsd =
    input.currentValueUsd +
    input.cumulativeFeesClaimedUsd +
    input.cumulativeRewardsClaimedUsd +
    unclaimedAdd -
    input.depositedUsd -
    input.entryOverheadUsd;
  if (!Number.isFinite(feeIncludedNetUsd)) return unknownPnlAllowExit();
  return feeIncludedNetUsd >= input.minNetUsd
    ? { allowed: true, feeIncludedNetUsd, reason: "clears-floor" }
    : { allowed: false, feeIncludedNetUsd, reason: "below-min-net-floor" };
}
