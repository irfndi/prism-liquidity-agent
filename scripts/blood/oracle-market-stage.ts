// Frozen fixture-authoring oracle for the `market-stage` ENTER posture kernels.
//
// This copy is frozen: the production TypeScript twin (`resolveMarketStageEntryPolicy`
// in `engine/market-stage-policy.ts`) was retired when the family became Blood
// primary (Phase 4 batch 22). It exists only so the fixture generator and parity
// script can reproduce/verify the committed `market-stage-cases.json` contract
// without importing a deleted live implementation.
import type { MarketStage } from "../../engine/market-stage.js";

export type MarketStagePolicyAction = "none" | "throttle" | "block";

export interface MarketStagePolicyOracleDecision {
  readonly action: MarketStagePolicyAction;
  readonly blockEnter: boolean;
  readonly feeFloorMult: number;
  readonly sizeMult: number;
}

export interface MarketStagePolicyOracleInput {
  readonly enabled: boolean;
  readonly stage: MarketStage;
  readonly feeFloorMult?: number | undefined;
  readonly sizeMult?: number | undefined;
}

export const DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 2;
export const DEFAULT_MARKET_STAGE_THIN_SIZE_MULT = 0.5;
export const MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 1;
export const MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 10;
export const MIN_MARKET_STAGE_THIN_SIZE_MULT = 0.05;
export const MAX_MARKET_STAGE_THIN_SIZE_MULT = 1;

const NO_OPINION: MarketStagePolicyOracleDecision = {
  action: "none",
  blockEnter: false,
  feeFloorMult: 1,
  sizeMult: 1,
};

function clampFeeFloorMult(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT;
  }
  return Math.max(
    MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
    Math.min(MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT, value),
  );
}

function clampSizeMult(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MARKET_STAGE_THIN_SIZE_MULT;
  }
  return Math.max(
    MIN_MARKET_STAGE_THIN_SIZE_MULT,
    Math.min(MAX_MARKET_STAGE_THIN_SIZE_MULT, value),
  );
}

export function resolveMarketStageEntryPolicyOracle(
  input: MarketStagePolicyOracleInput,
): MarketStagePolicyOracleDecision {
  if (!input.enabled) return NO_OPINION;
  if (input.stage === "crash") {
    return { action: "block", blockEnter: true, feeFloorMult: 1, sizeMult: 1 };
  }
  if (input.stage === "thin") {
    return {
      action: "throttle",
      blockEnter: false,
      feeFloorMult: clampFeeFloorMult(input.feeFloorMult),
      sizeMult: clampSizeMult(input.sizeMult),
    };
  }
  return NO_OPINION;
}
