/**
 * System One promotion gate: per-cohort sample floor and the promotion
 * conjunction (Lean twin `systemone_promotion_ready` in
 * `native/lean/PrismFormal/Kernels.lean`).
 */

/** Per-cohort floor for promotion: `max(10, ceil(minSamples/2))`. */
export function systemOneCohortFloor(minSamples: number): number {
  return Math.max(10, Math.ceil(minSamples / 2));
}

/**
 * Promotion conjunction: total and per-cohort sample floors plus every
 * boolean check must hold. `avgPnlDelta > 0` must be a real per-sample lift
 * (a positive cohort SUM alone never promotes).
 */
export function systemOnePromotionReady(input: {
  readonly total: number;
  readonly high: number;
  readonly low: number;
  readonly minSamples: number;
  readonly avgPnlLift: boolean;
  readonly positiveHighAvgPnl: boolean;
  readonly winRateNonNegative: boolean;
  readonly profitFactorLift: boolean;
  readonly calibrationAvailable: boolean;
  readonly brierBeatsBaseRate: boolean;
  readonly singleProviderModel: boolean;
}): boolean {
  const floor = systemOneCohortFloor(input.minSamples);
  return (
    input.total >= input.minSamples &&
    input.high >= floor &&
    input.low >= floor &&
    input.avgPnlLift &&
    input.positiveHighAvgPnl &&
    input.winRateNonNegative &&
    input.profitFactorLift &&
    input.calibrationAvailable &&
    input.brierBeatsBaseRate &&
    input.singleProviderModel
  );
}
