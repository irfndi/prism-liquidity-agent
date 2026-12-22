/**
 * The ONE fee/IL EXIT predicate, shared by every lane that can fire it:
 * replay (`engine/cycle/evaluate-pool.ts`), live
 * (`engine/cycle/live-exit-evaluation.ts`) and the launch lifecycle
 * (`engine/launch-position.ts`).
 *
 * This TypeScript predicate MIRRORS the Lean kernel `fee_exit_fires`
 * (`native/lean/PrismFormal/Kernels.lean`, ratio scaled ×100 there, so the
 * kernel's `ratio < 50` is this floor of 0.5); the engine does not execute the
 * kernel. The two are pinned together by the differential parity sweep in
 * `bench/lean-parity.test.ts`, which compares this function to the kernel over
 * the full flag matrix and exact hundredths around the floor. Editing the
 * kernel alone changes nothing here — it makes the parity sweep fail until this
 * function is moved with it, which is the point.
 *
 * All three gates are kernel inputs, in this order:
 *
 * - `feesMeasured` → the kernel's `known`: the ratio is only trustworthy when
 *   the Data API measured the fees. The modeled secondary-source ratio
 *   (DexScreener/GeckoTerminal — a binStep base rate applied to real volume)
 *   and the fabricated heuristic ratio are EXCLUDED rather than trusted in
 *   either direction: the model can overstate a pool's real base fee, so a
 *   made-up-low ratio must never force a capital exit (Lean law
 *   `modeled_never_forces_exit`).
 * - `mature` → the kernel's `mature`.
 * - `binUtilizationKnown` → the kernel's `bin_known`: with the bin reserves
 *   unknown the IL concentration multiplier falls back to its 1× minimum,
 *   which inflates the ratio and suppresses the exit anyway — so an
 *   untrustworthy ratio must not vote at all (Lean laws
 *   `fee_exit_requires_bin_known` and
 *   `fee_exit_launch_lane_requires_bin_known`). Skipping is also what keeps a
 *   ratio computed from unknown bins from reading as healthy.
 *
 * What stays TS-only is provenance and nullability, not policy: the host
 * decides whether the ratio was measured (that is what `feesMeasured` means)
 * and a null/non-finite ratio returns false here, since the kernel takes a
 * Nat. Those two guards — and the float comparison itself, which the kernel
 * only sees after the ×100 quantization — are outside the proof and are covered
 * by `bench/fee-il-exit.test.ts` instead. Everything the laws DO cover is which
 * flags veto the exit, stated as kernel inputs, so no lane can restate the rule
 * with a gate missing (the #774 review finding: the launch lane lacked the bin
 * veto).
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
