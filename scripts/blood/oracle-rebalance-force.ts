// Frozen fixture-authoring copy of the rebalance crystallization-debit and
// recovery-force policy (`adjustedRebalanceBenefitUsd`,
// `phase2RebalanceVerdict`).
//
// Those TypeScript helpers were retired from `engine/rebalance-policy.ts`
// when the `rebalance-force` family became Blood primary (Phase 4 batch 19).
// The committed fixture table (`native/blood/fixtures/rebalance-force-cases.json`)
// is the contract; this module keeps the parity gate, fixture generator and
// test serve shim independent of the live Blood path and the deleted mirrors.

export type Phase2RebalanceVerdict = "none" | "force" | "benefit";

export interface Phase2RebalanceVerdictInput {
  readonly adjustedNetBenefitUsd: number;
  readonly effectiveMinNetBenefitUsd: number;
  readonly recoveryProb: number;
  readonly forceThreshold: number;
}

function forcePathEnabled(forceThreshold: number): boolean {
  return Number.isFinite(forceThreshold) && forceThreshold > 0;
}

/** Frozen copy of the retired float `adjustedRebalanceBenefitUsd`. */
export function adjustedRebalanceBenefitUsdOracle(
  netBenefitUsd: number,
  crystallizedUsd: number,
  factor: number,
): number {
  if (!Number.isFinite(netBenefitUsd)) return netBenefitUsd;
  const debit = Number.isFinite(crystallizedUsd) ? Math.max(0, crystallizedUsd) : 0;
  const f = Number.isFinite(factor) ? Math.max(0, factor) : 0;
  return netBenefitUsd - f * debit;
}

/** Frozen copy of the retired float `phase2RebalanceVerdict`. */
export function phase2RebalanceVerdictOracle(
  args: Phase2RebalanceVerdictInput,
): Phase2RebalanceVerdict {
  if (forcePathEnabled(args.forceThreshold) && args.recoveryProb <= args.forceThreshold) {
    return args.adjustedNetBenefitUsd > 0 ? "force" : "none";
  }
  return args.adjustedNetBenefitUsd > args.effectiveMinNetBenefitUsd ? "benefit" : "none";
}

/** Frozen integer kernel copy matching `rebalance_force_kernels.blood`. */
export function adjustedBenefitCentsOracle(
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
): number {
  const net = clampNonNegative(netCents);
  const factor = Math.min(20_000, clampNonNegative(factorBps));
  const crystallized = clampNonNegative(crystallizedCents);
  const debit = Math.floor((factor * crystallized) / 10_000);
  return net > debit ? net - debit : 0;
}

export function rebalanceBenefitOkOracle(
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
  minBenefitCents: number,
): boolean {
  return (
    clampNonNegative(minBenefitCents) <
    adjustedBenefitCentsOracle(netCents, factorBps, crystallizedCents)
  );
}

export function rebalanceForceOkOracle(netBenefitCents: number, forceEligible: boolean): boolean {
  return forceEligible && clampNonNegative(netBenefitCents) > 0;
}

function clampNonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}
