import type { FeeConversionLegResult } from "./services.js";
import { assertValidFeeConversionOutput } from "./invariants.js";

/**
 * Claimed-fee conversion ledger primitives.
 *
 * Every helper here is PURE: the adapter owns the swaps, this module owns the
 * evidence rules that decide what the harvest may book.
 */

/** A claimed-fee leg that needs no conversion (zero amount). */
export function feeLegSkipped(mint: string, amountAtomic: string): FeeConversionLegResult {
  return {
    mint,
    amountAtomic,
    status: "skipped",
    outputAtomic: null,
    signature: null,
    error: null,
  };
}

/** A claimed-fee leg whose swap failed (its tokens stay in the wallet). */
export function feeLegFailed(
  mint: string,
  amountAtomic: string,
  error: string,
): FeeConversionLegResult {
  return { mint, amountAtomic, status: "failed", outputAtomic: null, signature: null, error };
}

/** A claimed-fee leg whose swap was broadcast but whose landing is unknown. */
export function feeLegUnresolved(
  mint: string,
  amountAtomic: string,
  signature: string,
  error: string,
): FeeConversionLegResult {
  return { mint, amountAtomic, status: "unresolved", outputAtomic: null, signature, error };
}

export interface ConvertedOutputAggregate {
  /** Every confirmed conversion's transaction signature. */
  readonly signatures: ReadonlyArray<string>;
  /**
   * Destination-mint total, or NULL when any converted non-passthrough leg's
   * receipt could not be measured. Pricing only the measured subset presents a
   * partial subtotal as the complete proceeds, and the engine then books the
   * difference between the claimed inputs and that subtotal as a conversion
   * loss — a fabricated debit for value that actually arrived.
   */
  readonly outputAtomic: bigint | null;
}

/**
 * Aggregate the CONFIRMED conversions of one harvest.
 *
 * A passthrough leg never swapped (the claimed tokens are already the target
 * mint), so it is excluded from the swap-output total by construction; its
 * amount stays visible on the leg result.
 */
export function aggregateConvertedOutput(
  legs: ReadonlyArray<FeeConversionLegResult>,
): ConvertedOutputAggregate {
  const signatures: string[] = [];
  let outputAtomic = 0n;
  let unmeasuredConvertedLeg = false;
  for (const leg of legs) {
    if (leg.status !== "converted") continue;
    // The signature belongs in the harvest report even when the received amount
    // could not be measured.
    if (leg.signature !== null) signatures.push(leg.signature);
    if (leg.passthrough === true) continue;
    if (leg.outputAtomic === null) {
      unmeasuredConvertedLeg = true;
      continue;
    }
    outputAtomic += BigInt(leg.outputAtomic);
  }
  const aggregated = unmeasuredConvertedLeg ? null : outputAtomic;
  assertValidFeeConversionOutput(aggregated, { fn: "aggregateConvertedOutput" });
  return { signatures, outputAtomic: aggregated };
}
