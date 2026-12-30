/**
 * Normal-lane fast 1h-fee decay EXIT (issue #575) host projections.
 *
 * Launch/runner positions already carry the launch lifecycle's volume-decay
 * exit. Normal-lane positions only had fee/IL, yield-regression and
 * volume-authenticity exits, all of which either wait on economic maturity or
 * read a different pool-quality signal. The `fee-decay` Blood kernel family is
 * the live decision:
 *
 * - measure the pool's trailing 1h fees from the Data API ONLY
 *   (`feeTvlRatio1h` is percent-per-hour; `ratio / 100 × tvlUsd` is USD);
 * - track the per-position peak from the first post-entry observation
 *   (in-memory, never seeded from historical fees — no lookahead);
 * - fail closed on unmeasured/invalid inputs (null never fires and never
 *   lowers the peak);
 * - require a minimum age and a strictly positive cent peak (the start-up /
 *   dust cliff guard);
 * - fire when current 1h fees are strictly below `decayPct` of the peak;
 * - respect HOLD_BIAS_ENABLED: an in-range, non-underwater position keeps
 *   harvesting instead of churning through spread cost.
 *
 * The decision predicates mirror `fee_decay_fires` / `fee_decay_peak` in
 * native/lean/PrismFormal/Kernels.lean (money in cents, threshold in bps) and
 * dispatch through the Blood primary path (`engine/cycle/fee-decay-kernels.ts`).
 * The synchronous offline replay copy lives in `scripts/blood/oracle-replay-fee-decay.ts`.
 */
import type { PoolState } from "./types.js";

/** True for the normal lane; launch/runner and hot-window own separate exits. */
export function isFeeDecayNormalLane(positionMode: string | null | undefined): boolean {
  return positionMode !== "launch" && positionMode !== "hot-window";
}

/**
 * Measured 1h pool fees in USD: Data API (`datapi`) only, non-negative finite
 * ratio, positive finite TVL. Any other source or invalid input returns null
 * (fail closed).
 */
export function measureFeeDecayFees1h(
  statsSource: PoolState["statsSource"] | undefined,
  feeTvlRatio1h: number | null | undefined,
  tvlUsd: number,
): number | null {
  if (
    statsSource !== "datapi" ||
    feeTvlRatio1h === null ||
    feeTvlRatio1h === undefined ||
    !Number.isFinite(feeTvlRatio1h) ||
    feeTvlRatio1h < 0 ||
    !Number.isFinite(tvlUsd) ||
    tvlUsd <= 0
  ) {
    return null;
  }
  return (feeTvlRatio1h / 100) * tvlUsd;
}

/** Human-readable detail for the `[fee-decay]` EXIT reasoning. */
export function describeFeeDecayExit(args: {
  readonly currentFees1hUsd: number;
  readonly peakFees1hUsd: number;
  readonly decayPct: number;
  readonly ageMs: number;
}): string {
  return `1h fees $${args.currentFees1hUsd.toFixed(2)} < ${(args.decayPct * 100).toFixed(0)}% of peak $${args.peakFees1hUsd.toFixed(2)} (measured datapi, age ${(args.ageMs / 60_000).toFixed(0)}m)`;
}
