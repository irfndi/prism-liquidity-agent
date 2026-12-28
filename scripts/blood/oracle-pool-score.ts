// Frozen fixture-authoring oracle for the `pool-score` integer kernels
// (`pool_score_penalty_bps`, `pool_score_final` in
// `native/blood/pool_score_kernels.blood`).
//
// This copy is frozen: the production TypeScript twins (`poolScorePenaltyBps`
// and `poolScoreFinalCenti` in `engine/pool-score.ts`) were retired when the
// family became Blood primary (Phase 4 batch 22). The fixture generator,
// parity gate and worker tests consume this copy so the committed
// `pool-score-cases.json` table stays the contract.

export interface PoolScorePenaltyInput {
  /** Null = depth unknown: no thin/wash tier fires (unknown is not thin). */
  readonly depthUsd: number | null;
  readonly turnoverMilli: number;
  readonly volume24hUsd: number;
  readonly feeRateBps: number | null;
  readonly feeRateCeilingBps: number;
  readonly ageHours: number | null;
  readonly snapshotsProvided: boolean;
  readonly validSnapshotCount: number;
}

export interface PoolScorePenaltyOracleResult {
  readonly bps: number;
  readonly flags: ReadonlyArray<string>;
}

interface PenaltyTier {
  readonly bps: number;
  readonly flag: string;
}

const PENALTY_NONE_BPS = 10_000;

function thinTier(depthUsd: number | null): PenaltyTier | null {
  if (depthUsd === null) return null;
  if (depthUsd < 1000) return { bps: 2500, flag: "thin-tvl" };
  if (depthUsd < 5000) return { bps: 7500, flag: "thin-tvl" };
  return null;
}

function turnoverTier(turnoverMilli: number): PenaltyTier | null {
  if (turnoverMilli > 10_000) return { bps: 5000, flag: "volume-turnover-outlier" };
  if (turnoverMilli > 5_000) return { bps: 7500, flag: "volume-turnover-outlier" };
  return null;
}

function feeRateTier(feeRateBps: number | null, ceilingBps: number): PenaltyTier | null {
  if (feeRateBps === null) return null;
  return feeRateBps < 2 || feeRateBps > ceilingBps ? { bps: 6000, flag: "fee-rate-outlier" } : null;
}

function washTier(depthUsd: number | null, volume24hUsd: number): PenaltyTier | null {
  if (depthUsd === null) return null;
  return depthUsd < 5000 && volume24hUsd > 100_000
    ? { bps: 5000, flag: "low-tvl-high-volume" }
    : null;
}

function youngTier(ageHours: number | null): PenaltyTier | null {
  if (ageHours === null) return null;
  if (ageHours < 1) return { bps: 7000, flag: "young-pool" };
  if (ageHours < 24) return { bps: 8500, flag: "young-pool" };
  return null;
}

function historyTier(provided: boolean, validCount: number): PenaltyTier | null {
  return provided && validCount < 2 ? { bps: 9000, flag: "insufficient-snapshot-history" } : null;
}

export function poolScorePenaltyBpsOracle(
  params: PoolScorePenaltyInput,
): PoolScorePenaltyOracleResult {
  const candidates = [
    thinTier(params.depthUsd),
    turnoverTier(params.turnoverMilli),
    feeRateTier(params.feeRateBps, params.feeRateCeilingBps),
    washTier(params.depthUsd, params.volume24hUsd),
    youngTier(params.ageHours),
    historyTier(params.snapshotsProvided, params.validSnapshotCount),
  ];
  const tiers = candidates.filter((tier): tier is PenaltyTier => tier !== null);
  const bps = tiers.reduce((worst, tier) => Math.min(worst, tier.bps), PENALTY_NONE_BPS);
  const flags = [...new Set(tiers.map((tier) => tier.flag))];
  return { bps, flags };
}

export function poolScoreFinalCentiOracle(weightedCenti: number, penaltyBps: number): number {
  return Math.min(10_000, Math.floor((weightedCenti * penaltyBps) / 10_000));
}
