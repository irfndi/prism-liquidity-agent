import type { CapitalDeploymentPlan } from "./capital-deployment.js";

/** Capital-utilization metrics for the status surface. Pure; null means
 * unknown (wallet unreadable / non-positive equity) rather than zero. */
export interface CapitalEfficiencyPosition {
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
}

export interface CapitalEfficiencyInput {
  readonly positions: ReadonlyArray<CapitalEfficiencyPosition>;
  readonly totalEquityUsd: number;
  readonly walletBalanceUsd: number | null;
  readonly walletKnown: boolean;
  readonly slotsMax: number;
}

export interface CapitalEfficiency {
  readonly deployedUsd: number;
  readonly idleCashUsd: number | null;
  readonly totalEquityUsd: number;
  /** Deployed / total equity, percent. Null when wallet/equity is unknown. */
  readonly deploymentPct: number | null;
  readonly slotsUsed: number;
  readonly slotsMax: number;
  /** slotsUsed / slotsMax, percent. Null when slotsMax is non-positive. */
  readonly slotUtilizationPct: number | null;
  /** Largest single position's share of total equity, percent. */
  readonly largestPositionSharePct: number | null;
  /**
   * Additive structural deployment ceiling (PR-3 diagnostic): how much the
   * configured caps × slots could deploy at full slots, and which cap binds.
   * Attached by harness surfaces that know the sizing config; absent on the
   * bare efficiency projection. Never feeds a risk gate.
   */
  readonly deploymentPlan?: CapitalDeploymentPlan | undefined;
}

function positiveOrZero(value: number | null | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function finiteOrNull(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return value;
}

export function computeCapitalEfficiency(input: CapitalEfficiencyInput): CapitalEfficiency {
  const positionValuesUsd = input.positions.map((position) =>
    positiveOrZero(position.currentValueUsd),
  );
  const deployedUsd = positionValuesUsd.reduce((sum, value) => sum + value, 0);
  const totalEquityUsd = positiveOrZero(input.totalEquityUsd);
  const slotsMax = Math.floor(positiveOrZero(input.slotsMax));
  const slotsUsed = input.positions.length;
  const largestPositionValueUsd = positionValuesUsd.reduce((max, value) => Math.max(max, value), 0);
  const knownEquity = input.walletKnown && totalEquityUsd > 0;
  const walletBalanceUsd = finiteOrNull(input.walletBalanceUsd);
  return {
    deployedUsd,
    idleCashUsd:
      input.walletKnown && walletBalanceUsd !== null ? Math.max(walletBalanceUsd, 0) : null,
    totalEquityUsd,
    deploymentPct: knownEquity ? (deployedUsd / totalEquityUsd) * 100 : null,
    slotsUsed,
    slotsMax,
    slotUtilizationPct: slotsMax > 0 ? (slotsUsed / slotsMax) * 100 : null,
    largestPositionSharePct: knownEquity ? (largestPositionValueUsd / totalEquityUsd) * 100 : null,
  };
}
