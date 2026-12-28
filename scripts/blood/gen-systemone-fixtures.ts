// Generates the Blood parity fixture table for the System One promotion gate
// kernels (`native/blood/systemone_kernels.blood`).
//
// Frozen oracle: both promotion-gate kernels are Blood primary and their
// TypeScript twins were retired (Phase 4 batch 15); the fixture is the frozen
// contract and the committed `systemone-cases.json` is the oracle.
//
// Regenerate with: bun run scripts/blood/gen-systemone-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Frozen fixture-authoring copy of the retired System One cohort floor. */
function frozenSystemOneCohortFloor(minSamples: number): number {
  return Math.max(10, Math.ceil(minSamples / 2));
}

/** Frozen fixture-authoring copy of the retired System One promotion conjunction. */
function frozenSystemOnePromotionReady(input: {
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
  const floor = frozenSystemOneCohortFloor(input.minSamples);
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

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/systemone-cases.json",
);

const floor = [0, 1, 2, 3, 4, 19, 20, 21, 30, 31, 100].map((minSamples) => ({
  name: `min_samples_${minSamples}`,
  min_samples: minSamples,
  expected_floor: frozenSystemOneCohortFloor(minSamples),
}));

const allTrue = {
  avgPnlLift: true,
  positiveHighAvgPnl: true,
  winRateNonNegative: true,
  profitFactorLift: true,
  calibrationAvailable: true,
  brierBeatsBaseRate: true,
  singleProviderModel: true,
};

const promotionInputs = [
  { total: 20, high: 10, low: 10, minSamples: 20, checks: allTrue },
  { total: 30, high: 1, low: 29, minSamples: 30, checks: allTrue },
  { total: 30, high: 15, low: 15, minSamples: 30, checks: allTrue },
  { total: 19, high: 10, low: 9, minSamples: 20, checks: allTrue },
  { total: 20, high: 10, low: 9, minSamples: 20, checks: allTrue },
  { total: 20, high: 10, low: 10, minSamples: 20, checks: { ...allTrue, avgPnlLift: false } },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, positiveHighAvgPnl: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, winRateNonNegative: false },
  },
  { total: 20, high: 10, low: 10, minSamples: 20, checks: { ...allTrue, profitFactorLift: false } },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, calibrationAvailable: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, brierBeatsBaseRate: false },
  },
  {
    total: 20,
    high: 10,
    low: 10,
    minSamples: 20,
    checks: { ...allTrue, singleProviderModel: false },
  },
] as const;

const promotion = promotionInputs.map((v, index) => ({
  name: `case_${index}_total_${v.total}_high_${v.high}_low_${v.low}_min_${v.minSamples}`,
  total: v.total,
  high: v.high,
  low: v.low,
  min_samples: v.minSamples,
  avg_lift: v.checks.avgPnlLift,
  high_avg_pos: v.checks.positiveHighAvgPnl,
  win_rate_nonneg: v.checks.winRateNonNegative,
  pf_lift: v.checks.profitFactorLift,
  calibration: v.checks.calibrationAvailable,
  brier_beats: v.checks.brierBeatsBaseRate,
  single_provider: v.checks.singleProviderModel,
  expected_ready: frozenSystemOnePromotionReady({
    total: v.total,
    high: v.high,
    low: v.low,
    minSamples: v.minSamples,
    ...v.checks,
  }),
}));

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ floor, promotion }, null, 2)}\n`);
console.log(`systemone fixtures: ${floor.length} floor, ${promotion.length} promotion rows`);
