// Frozen parity/test oracle for the `runner-guards` Blood kernel family.
//
// The runner-guard decisions are Blood primary since Phase 4 batch 3; this
// copy freezes the fixture-authoring predicates used by
// `scripts/blood/gen-runner-guard-fixtures.ts` and
// `scripts/blood/parity-runner-guards.ts` so the committed fixture table and
// the parity gate do not depend on the live TypeScript helpers.

export type FrozenScaleInBandLeg = "x" | "y" | "both";

export function frozenScaleInBandLeg(input: {
  readonly activeBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
}): FrozenScaleInBandLeg {
  if (input.newUpperBinId <= input.activeBinId) return "y";
  if (input.newLowerBinId > input.activeBinId) return "x";
  return "both";
}

export function frozenScaleInTopUpLegUsd(leg: FrozenScaleInBandLeg, topUpUsd: number) {
  if (leg === "x") return { xUsd: topUpUsd, yUsd: 0 };
  if (leg === "y") return { xUsd: 0, yUsd: topUpUsd };
  return { xUsd: topUpUsd / 2, yUsd: topUpUsd / 2 };
}

export function frozenIsNetBleedInRange(
  activeBinId: number,
  lowerBinId: number,
  upperBinId: number,
): boolean {
  return (
    Number.isFinite(activeBinId) &&
    Number.isFinite(lowerBinId) &&
    Number.isFinite(upperBinId) &&
    lowerBinId <= activeBinId &&
    activeBinId <= upperBinId
  );
}

export const FROZEN_FALLING_KNIFE_DROP_PCT = 0.25;

export function frozenIsKnownFallingKnife(args: {
  readonly driftKnown: boolean;
  readonly changePct: number | null;
  readonly hasNonMajorLeg: boolean;
  readonly dropFloorPct?: number | undefined;
}): boolean {
  if (args.driftKnown || !args.hasNonMajorLeg || args.changePct === null) return false;
  const floor = args.dropFloorPct ?? FROZEN_FALLING_KNIFE_DROP_PCT;
  return Number.isFinite(args.changePct) && args.changePct < -floor;
}
