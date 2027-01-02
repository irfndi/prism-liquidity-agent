// Shared oracle for the `risk-budget-kelly` Blood family: projects fixture JSON
// rows onto the integer LP sizing oracle (`computeRiskBudgetKellyInteger`) so
// the Lean twin and the Blood wire output can be compared field for field.
import {
  computeRiskBudgetKellyInteger,
  type LpSizingIntegerInput,
  type LpSizingIntegerResult,
} from "../../engine/lp-sizing-integer.js";

export interface RiskBudgetKellyFixtureRow {
  readonly name: string;
  readonly equity_micro: number;
  readonly static_ceiling_micro: number;
  readonly risk_budget_bps: number;
  readonly stop_loss_bps: number;
  readonly round_trip_cost_bps: number;
  readonly fixed_overhead_micro: number;
  readonly win_rate_bps: number;
  readonly avg_win_bps: number;
  readonly avg_loss_bps: number;
  readonly kelly_fraction_bps: number;
  readonly sample_count: number;
  readonly min_samples: number;
  readonly min_scale_bps: number;
  readonly max_scale_bps: number;
  readonly expected_risk_budget_size_micro_usd: number;
  readonly expected_kelly_multiplier_bps: number;
  readonly expected_final_size_micro_usd: number;
}

export interface RiskBudgetKellyExpected {
  readonly riskBudgetSizeMicroUsd: number;
  readonly kellyMultiplierBps: number;
  readonly finalSizeMicroUsd: number;
}

export interface RiskBudgetKellyOracleRow {
  readonly name: string;
  readonly risk_budget_size_micro_usd: number;
  readonly kelly_multiplier_bps: number;
  readonly final_size_micro_usd: number;
}

function safeNumber(value: bigint, label: string): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`${label} exceeds the JSON safe-integer range: ${value.toString()}`);
  }
  return numeric;
}

export function integerInputOf(row: RiskBudgetKellyFixtureRow): LpSizingIntegerInput {
  return {
    equityMicro: BigInt(row.equity_micro),
    staticCeilingMicro: BigInt(row.static_ceiling_micro),
    riskBudgetBps: BigInt(row.risk_budget_bps),
    stopLossBps: BigInt(row.stop_loss_bps),
    roundTripCostBps: BigInt(row.round_trip_cost_bps),
    fixedOverheadMicro: BigInt(row.fixed_overhead_micro),
    winRateBps: BigInt(row.win_rate_bps),
    avgWinBps: BigInt(row.avg_win_bps),
    avgLossBps: BigInt(row.avg_loss_bps),
    kellyFractionBps: BigInt(row.kelly_fraction_bps),
    sampleCount: BigInt(row.sample_count),
    minSamples: BigInt(row.min_samples),
    minScaleBps: BigInt(row.min_scale_bps),
    maxScaleBps: BigInt(row.max_scale_bps),
  };
}

export function expectedOf(result: LpSizingIntegerResult): RiskBudgetKellyExpected {
  return {
    riskBudgetSizeMicroUsd: safeNumber(result.riskBudgetSizeMicroUsd, "riskBudgetSizeMicroUsd"),
    kellyMultiplierBps: safeNumber(result.kellyMultiplierBps, "kellyMultiplierBps"),
    finalSizeMicroUsd: safeNumber(result.finalSizeMicroUsd, "finalSizeMicroUsd"),
  };
}

export function expectedOfRow(row: RiskBudgetKellyFixtureRow): RiskBudgetKellyExpected {
  return expectedOf(computeRiskBudgetKellyInteger(integerInputOf(row)));
}

export function expectedOfOracleRow(row: RiskBudgetKellyOracleRow): RiskBudgetKellyExpected {
  return {
    riskBudgetSizeMicroUsd: row.risk_budget_size_micro_usd,
    kellyMultiplierBps: row.kelly_multiplier_bps,
    finalSizeMicroUsd: row.final_size_micro_usd,
  };
}

/** Lean probe arguments, in the `risk_budget_kelly` kernel's parameter order. */
export function leanCallArgs(row: RiskBudgetKellyFixtureRow): string[] {
  return [
    `${row.equity_micro}`,
    `${row.static_ceiling_micro}`,
    `${row.risk_budget_bps}`,
    `${row.stop_loss_bps}`,
    `${row.round_trip_cost_bps}`,
    `${row.fixed_overhead_micro}`,
    `${row.win_rate_bps}`,
    `${row.avg_win_bps}`,
    `${row.avg_loss_bps}`,
    `${row.kelly_fraction_bps}`,
    `${row.sample_count}`,
    `${row.min_samples}`,
    `${row.min_scale_bps}`,
    `${row.max_scale_bps}`,
  ];
}
