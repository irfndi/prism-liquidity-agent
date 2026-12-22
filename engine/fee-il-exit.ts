/**
 * The ONE fee/IL EXIT predicate, shared by every lane that can fire it:
 * replay (`engine/cycle/evaluate-pool.ts`), live
 * (`engine/cycle/live-exit-evaluation.ts`) and the launch lifecycle
 * (`engine/launch-position.ts`).
 *
 * The body is the Lean kernel `fee_exit_fires`
 * (`native/lean/PrismFormal/Kernels.lean`, ratio scaled ×100 there, so the
 * kernel's `ratio < 50` is this floor of 0.5) plus the two TS-only guards the
 * kernel cannot express:
 *
 * - `feesMeasured`: the ratio is only trustworthy when the Data API measured
 *   the fees. The modeled secondary-source ratio (DexScreener/GeckoTerminal —
 *   a binStep base rate applied to real volume) and the fabricated heuristic
 *   ratio are EXCLUDED rather than trusted in either direction: the model can
 *   overstate a pool's real base fee, so a made-up-low ratio must never force
 *   a capital exit (Lean law `modeled_never_forces_exit`).
 * - `binUtilizationKnown`: with the bin reserves unknown the IL concentration
 *   multiplier falls back to its 1× minimum, which inflates the ratio and
 *   suppresses the exit anyway — so an untrustworthy ratio must not vote at
 *   all. Skipping is also what keeps a ratio computed from unknown bins from
 *   reading as healthy.
 *
 * Never re-derive this rule at a call site: `bench/fee-il-exit.test.ts` scans
 * the tree and fails on a bare fee/IL floor comparison outside this file.
 */

/** Fee/IL ratio below which the capital-protection EXIT fires (exclusive). */
export const FEE_IL_EXIT_FLOOR = 0.5;

export interface FeeIlExitInput {
  /** Fee/IL ratio from metrics; null when it could not be computed. */
  readonly feeIlRatio: number | null;
  /** Fees measured by the Data API (`hasMeasuredFees`) — never modeled. */
  readonly feesMeasured: boolean;
  /** Position has matured enough for an economic exit to be meaningful. */
  readonly mature: boolean;
  /** Bin reserves known, so the ratio's IL term is trustworthy. */
  readonly binUtilizationKnown: boolean;
}

export function feeIlExitFires(input: FeeIlExitInput): boolean {
  if (!input.feesMeasured || !input.mature || !input.binUtilizationKnown) return false;
  if (input.feeIlRatio === null || !Number.isFinite(input.feeIlRatio)) return false;
  return input.feeIlRatio < FEE_IL_EXIT_FLOOR;
}
