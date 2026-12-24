import { ENTRY_SIZE_FLOOR_USD } from "../entry-sizing.js";
import { estimateEntrySolLamports, fitEntrySizeToSolBudget } from "../entry-sol-budget.js";
import { usdMicroLessThan, usdToMicroUsd } from "../fixed-usd.js";

/** Exact USD `at least` on the micro-USD grid, float fallback. */
function sizeAtLeastDesired(sizeUsd: number, desiredSizeUsd: number): boolean {
  const sizeMicro = usdToMicroUsd(sizeUsd);
  const desiredMicro = usdToMicroUsd(desiredSizeUsd);
  if (sizeMicro !== null && desiredMicro !== null) {
    return !usdMicroLessThan(sizeMicro, desiredMicro);
  }
  return sizeUsd >= desiredSizeUsd;
}

/**
 * Batch wallet-reserve SOL budget planning for LIVE entries (issue #170).
 *
 * Pure helpers extracted from `program.ts` so the decision loop and the tests
 * share one implementation: the estimate scales with the entry cap and the live
 * SOL price (a lower price prices the same USD at more lamports), and an entry
 * that cannot fit the per-cycle budget is SKIPPED — never raised or failed.
 */

/**
 * Shrink an approved ENTER to the free SOL budget. Returns null when the
 * desired size already fits (keep the plan) or even the floor cannot be funded
 * (skip).
 *
 * Capacity is the usual reason a qualifying entry is dropped: a wallet a few
 * percent short skips a pool it could have traded. Shrinking is safe because
 * smaller sizes only relax the downstream allocation/risk caps, and the exact
 * estimate is re-checked against the fitted size.
 */
export function resizeEnterToFreeSol(input: {
  readonly desiredSizeUsd: number;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  /** Floor override (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}): { readonly sizeUsd: number; readonly lamports: bigint } | null {
  const sizeUsd = fitEntrySizeToSolBudget({
    ...input,
    solFunded: true,
    minSizeUsd: input.minSizeUsd ?? ENTRY_SIZE_FLOOR_USD,
  });
  if (sizeUsd === null || sizeAtLeastDesired(sizeUsd, input.desiredSizeUsd)) return null;
  return {
    sizeUsd,
    lamports: estimateEntrySolLamports({
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: true,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    }),
  };
}
