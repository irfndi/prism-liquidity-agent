export interface TvlDropCorroborationInput {
  readonly previousTvlUsd: number | null;
  readonly onChainTvlUsd: number | null;
  readonly dropThresholdPct: number;
}

/**
 * True when a Data API TVL-drop exit candidate is contradicted by the
 * on-chain reserve TVL read: the pool did not actually lose at least the
 * configured fraction of its previous TVL on-chain. A missing or non-positive
 * on-chain read returns false so the caller fails open to the existing exit.
 */
export function isTvlDropContradictedByOnChain(input: TvlDropCorroborationInput): boolean {
  const previous = input.previousTvlUsd;
  const onChain = input.onChainTvlUsd;
  if (previous === null || !Number.isFinite(previous) || previous <= 0) return false;
  if (onChain === null || !Number.isFinite(onChain) || onChain <= 0) return false;
  const onChainVelocity = (onChain - previous) / previous;
  return !(onChainVelocity < -input.dropThresholdPct);
}
