import * as Effect from "effect/Effect";
import { ENTRY_SIZE_FLOOR_USD } from "../entry-sizing.js";
import { fitEntrySizeToSolBudget } from "../entry-sol-budget.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  estimateEntrySolLamportsKernel,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../wallet-reserve-kernels.js";

/**
 * Batch wallet-reserve SOL budget planning for LIVE entries (issue #170).
 *
 * Pure helpers extracted from `program.ts` so the decision loop and the tests
 * share one implementation: the estimate scales with the entry cap and the live
 * SOL price (a lower price prices the same USD at more lamports), and an entry
 * that cannot fit the per-cycle budget is SKIPPED — never raised or failed.
 * The exact SOL estimate and fit checks are the Blood-primary `wallet-reserve`
 * kernel; kernel unavailability fails CLOSED (null — no resize, entry skipped).
 */

/**
 * Shrink an approved ENTER to the free SOL budget. Returns null when the
 * desired size already fits (keep the plan), even the floor cannot be funded
 * (skip), or the Blood kernel is unavailable (fail closed).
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
}): Effect.Effect<{ readonly sizeUsd: number; readonly lamports: bigint } | null, never> {
  return failOpenPromise(
    "cycle.sol-budget-resize",
    async () => {
      const sizeUsd = await fitEntrySizeToSolBudget({
        ...input,
        solFunded: true,
        minSizeUsd: input.minSizeUsd ?? ENTRY_SIZE_FLOOR_USD,
      });
      // `fitEntrySizeToSolBudget` returns the desired size verbatim only when it
      // already fits; a distinct (even micro-equal) fitted size is a genuine resize.
      if (sizeUsd === null || sizeUsd === input.desiredSizeUsd) return null;
      const lamports = await estimateEntrySolLamportsKernel({
        positionSizeUsd: sizeUsd,
        solPriceUsd: input.solPriceUsd,
        poolHasSolLeg: input.poolHasSolLeg,
        solFunded: true,
        minEntryLamports: input.minEntryLamports,
        wrapBufferLamports: input.wrapBufferLamports,
      });
      if (lamports === WALLET_RESERVE_FAIL_CLOSED_LAMPORTS) return null;
      return { sizeUsd, lamports };
    },
    () => null,
  );
}
