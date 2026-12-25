/**
 * Candidate-gate failure contract + audit formatting, split out of
 * `engine/strategy-service.ts` to keep that module under the file-size cap
 * while sharing the types between the legacy float oracle and the quantized
 * `decidePool` core.
 */

type CandidateGateLeg = "feeIlRatio" | "volumeAuthenticity" | "binUtilization" | "tvlUsd";

export interface CandidateGateFailure {
  readonly leg: CandidateGateLeg;
  /** Observed value this cycle (the unmeasured model's print when unknown). */
  readonly actual: number;
  /**
   * Floor the actual must meet: strict (`actual > required`) for the
   * multiplier legs, inclusive (`actual >= required`) for the operator-set
   * volume-authenticity floor.
   */
  readonly required: number;
}

/** Quantized operands for the exact integer candidate-gate comparisons
 *  (fee/IL ×1.5 cross-multiply and TVL micro-USD floor). */
export interface QuantizedCandidateGateOperands {
  readonly feeIlRatioPpm: number | null;
  readonly minFeeIlRatioPpm: number | null;
  readonly tvlMicro: bigint | null;
  readonly candidateTvlFloorMicro: bigint | null;
}

/** Audit-ready rendering of candidate-gate failures: strict legs render
 *  `actual <= required`, the inclusive volume floor renders `actual < required`,
 *  and an unmeasured-provenance failure names the operator's comparison. */
export function formatCandidateGateFailures(failures: ReadonlyArray<CandidateGateFailure>): string {
  return failures
    .map((failure) => {
      if (failure.leg === "tvlUsd") {
        return `tvlUsd ${failure.actual.toFixed(0)} <= ${failure.required.toFixed(0)} required`;
      }
      const actual = failure.actual.toFixed(2);
      const required = failure.required.toFixed(2);
      if (failure.leg === "volumeAuthenticity") {
        // Inclusive floor: a print AT the floor is a passing measured value,
        // so a failure there can only be unknown provenance.
        if (failure.actual >= failure.required) {
          return `volumeAuthenticity unmeasured (${actual}, required >= ${required} measured)`;
        }
        return `volumeAuthenticity ${actual} < ${required} required`;
      }
      // Strict leg: a failed print already above the floor was rejected on
      // provenance (unknown bin source), not on the number itself.
      if (failure.leg === "binUtilization" && failure.actual > failure.required) {
        return `${failure.leg} unmeasured (${actual}, required > ${required} measured)`;
      }
      return `${failure.leg} ${actual} <= ${required} required`;
    })
    .join("; ");
}
