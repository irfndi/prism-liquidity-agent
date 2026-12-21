import { ENTRY_SIZE_FLOOR_USD } from "../entry-sizing.js";
import { estimateEntrySolLamports, fitEntrySizeToSolBudget } from "../entry-sol-budget.js";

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
  if (sizeUsd === null || sizeUsd >= input.desiredSizeUsd) return null;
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

/** Outcome of applying the batch SOL reserve to one redeploy candidate. */
export type RedeploySolGate =
  | { readonly kind: "fits"; readonly lamports: bigint }
  | { readonly kind: "resized"; readonly sizeUsd: number; readonly lamports: bigint }
  | { readonly kind: "skip"; readonly reason: string };

/**
 * Decide how a redeploy candidate meets the free-SOL budget.
 *
 * `resized` keeps the widened-size contract intact: a fitted size at or below
 * the normal entry is NOT a redeploy, so it reports `skip` (same as the
 * insufficient-budget case) rather than entering smaller than the normal lane.
 */
export function planRedeploySolGate(input: {
  readonly requestedSizeUsd: number;
  readonly normalEntrySizeUsd: number;
  readonly budgetKnown: boolean;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly minSizeUsd?: number | undefined;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}): RedeploySolGate {
  const needed = (sizeUsd: number): bigint =>
    estimateEntrySolLamports({
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: true,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    });
  const neededLamports = needed(input.requestedSizeUsd);
  if (input.budgetKnown && neededLamports <= input.freeSolLamports) {
    if (input.requestedSizeUsd > input.normalEntrySizeUsd) {
      return { kind: "fits", lamports: neededLamports };
    }
    return {
      kind: "skip",
      reason: `[idle-redeploy] skipped — size $${input.requestedSizeUsd.toFixed(2)} does not exceed normal entry $${input.normalEntrySizeUsd.toFixed(2)} (wallet-reserve gate, capacity-limited)`,
    };
  }
  const budgetHuman = input.budgetKnown
    ? (Number(input.freeSolLamports) / 1e9).toFixed(4)
    : "unknown";
  const resized = input.budgetKnown
    ? resizeEnterToFreeSol({
        desiredSizeUsd: input.requestedSizeUsd,
        freeSolLamports: input.freeSolLamports,
        solPriceUsd: input.solPriceUsd,
        poolHasSolLeg: input.poolHasSolLeg,
        minSizeUsd: input.minSizeUsd,
        minEntryLamports: input.minEntryLamports,
        wrapBufferLamports: input.wrapBufferLamports,
      })
    : null;
  if (resized !== null && resized.sizeUsd > input.normalEntrySizeUsd) {
    return { kind: "resized", sizeUsd: resized.sizeUsd, lamports: resized.lamports };
  }
  return {
    kind: "skip",
    reason:
      resized !== null
        ? `[idle-redeploy] skipped — fitted size $${resized.sizeUsd.toFixed(2)} does not exceed normal entry $${input.normalEntrySizeUsd.toFixed(2)} (wallet-reserve gate, capacity-limited)`
        : `[idle-redeploy] skipped — free SOL ${budgetHuman} < needed ${(Number(neededLamports) / 1e9).toFixed(4)} (wallet-reserve gate, capacity-limited)`,
  };
}
