// Frozen parity/test oracle for the `sol-bid` Blood kernel family.
//
// The SOL deep-bid paper-lane guards are Blood primary since Phase 4 batch 3;
// this copy freezes the fixture-authoring predicates used by
// `scripts/blood/gen-sol-bid-fixtures.ts` and `scripts/blood/parity-sol-bid.ts`
// so the fixture table and parity gate do not depend on the live TypeScript
// helpers (which stay in production for non-kernel call sites).

export function frozenSolBidResearchActive(
  enabled: boolean | undefined,
  paperTrading: boolean,
): boolean {
  return enabled === true && paperTrading === true;
}

export function frozenSolBidWidthFeasible(requiredBinCount: number, maxWidthBins: number): boolean {
  return (
    Number.isInteger(requiredBinCount) && requiredBinCount > 0 && maxWidthBins >= requiredBinCount
  );
}

export interface FrozenSolBidFillFacts {
  readonly activeBinId: number | null | undefined;
  readonly upperBinId: number | null | undefined;
  readonly cumulativeFeesClaimedUsd: number | null | undefined;
  readonly inRangeObservedSinceAnchor: boolean;
}

export function frozenSolBidObservationIsFilled(facts: FrozenSolBidFillFacts): boolean {
  if (facts.inRangeObservedSinceAnchor === true) return true;
  const fees = facts.cumulativeFeesClaimedUsd;
  if (fees != null && Number.isFinite(fees) && fees > 0) return true;
  const active = facts.activeBinId;
  const upper = facts.upperBinId;
  if (active == null || upper == null) return false;
  if (!Number.isFinite(active) || !Number.isFinite(upper)) return false;
  return active <= upper;
}
