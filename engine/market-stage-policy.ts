/**
 * Market-stage ENTER posture policy (Issue #574 Slice 3).
 *
 * Deterministic, zero-IO mapping from the pure classifier's stage
 * (`engine/market-stage.ts`) to an ENTER-only posture:
 *
 *   - policy disabled            -> no opinion (default OFF, current behavior)
 *   - crash                      -> block new ENTERs (entry-only, like herding)
 *   - thin                       -> throttle: raise the market fee-APR floor and
 *                                   scale ENTER size down (never blocks EXIT)
 *   - growth / reversal / unknown -> no opinion (fail-open; unknown never blocks)
 *
 * Nothing here ever touches EXIT, REBALANCE, cooldowns, or risk gates. Since
 * Phase 4 batch 22 the posture decision is Blood primary
 * (`resolveMarketStageEntryPolicyKernel` in `engine/blood-market-stage-kernels.ts`)
 * over the integer `market-stage` kernel family; this module keeps the shared
 * policy types/constants and the float ENTER-size scaling.
 */

import type { MarketStage } from "./market-stage.js";

export const DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 2;
export const DEFAULT_MARKET_STAGE_THIN_SIZE_MULT = 0.5;
export const MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 1;
export const MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT = 10;
export const MIN_MARKET_STAGE_THIN_SIZE_MULT = 0.05;
export const MAX_MARKET_STAGE_THIN_SIZE_MULT = 1;

/** Action codes shared with the Lean kernel (0 allow, 1 throttle, 2 block). */
type MarketStageEntryAction = "none" | "throttle" | "block";

export interface MarketStagePolicyDecision {
  readonly action: MarketStageEntryAction;
  readonly blockEnter: boolean;
  /** Multiplier applied to the market entry fee-APR floor (1 = unchanged). */
  readonly feeFloorMult: number;
  /** Multiplier applied to ENTER size (1 = unchanged, never > 1). */
  readonly sizeMult: number;
}

export interface MarketStagePolicyInput {
  readonly enabled: boolean;
  readonly stage: MarketStage;
  readonly feeFloorMult?: number | undefined;
  readonly sizeMult?: number | undefined;
}

/** Apply the thin-stage size multiplier to an ENTER size (never increases it). */
export function applyMarketStageSizeMult(sizeUsd: number, sizeMult: number): number {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) return 0;
  if (!Number.isFinite(sizeMult) || sizeMult >= 1) return sizeUsd;
  const clamped = Math.max(0, sizeMult);
  const scaled = sizeUsd * clamped;
  return Number.isFinite(scaled) ? scaled : 0;
}

/**
 * Paper-first A/B market-stage posture (`MARKET_STAGE_POSTURE_ENABLED`, default
 * OFF). Maps the existing stage verdict onto an explicit regime posture:
 *
 *   - crash   -> `enter-halt`  new ENTERs blocked (EXIT stays sovereign)
 *   - thin    -> `tighten`     tighter measured fee-APR floor + halved ticket
 *   - growth  -> `full`        full configured sizing + win-churn eligible
 *   - reversal/unknown -> `neutral` (no opinion, fail-open)
 *   - disabled -> `neutral` (byte-identical legacy behavior)
 */
type MarketStagePosture = "enter-halt" | "tighten" | "full" | "neutral";

export interface MarketStagePostureInput {
  readonly enabled: boolean;
  readonly stage: MarketStage;
  readonly thinFeeFloorMult?: number | undefined;
  readonly thinSizeMult?: number | undefined;
}

export interface MarketStagePostureDecision {
  readonly enabled: boolean;
  readonly stage: MarketStage;
  readonly posture: MarketStagePosture;
  readonly blockEnter: boolean;
  readonly feeFloorMult: number;
  readonly sizeMult: number;
  readonly winChurnEligible: boolean;
  readonly detail: string;
}

function clampThinFeeFloorMult(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT;
  }
  return Math.min(
    MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
    Math.max(MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT, value),
  );
}

function clampThinSizeMult(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MARKET_STAGE_THIN_SIZE_MULT;
  }
  return Math.min(
    MAX_MARKET_STAGE_THIN_SIZE_MULT,
    Math.max(MIN_MARKET_STAGE_THIN_SIZE_MULT, value),
  );
}

export function resolveMarketStagePosture(
  input: MarketStagePostureInput,
): MarketStagePostureDecision {
  if (!input.enabled) {
    return {
      enabled: false,
      stage: input.stage,
      posture: "neutral",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
      winChurnEligible: false,
      detail: `stage=${input.stage} posture=off`,
    };
  }
  if (input.stage === "crash") {
    return {
      enabled: true,
      stage: "crash",
      posture: "enter-halt",
      blockEnter: true,
      feeFloorMult: 1,
      sizeMult: 1,
      winChurnEligible: false,
      detail: "stage=crash posture=enter-halt (EXIT sovereign)",
    };
  }
  if (input.stage === "thin") {
    const feeFloorMult = clampThinFeeFloorMult(input.thinFeeFloorMult);
    const sizeMult = clampThinSizeMult(input.thinSizeMult);
    return {
      enabled: true,
      stage: "thin",
      posture: "tighten",
      blockEnter: false,
      feeFloorMult,
      sizeMult,
      winChurnEligible: false,
      detail: `stage=thin posture=tighten fee-floor×${feeFloorMult} size×${sizeMult}`,
    };
  }
  if (input.stage === "growth") {
    return {
      enabled: true,
      stage: "growth",
      posture: "full",
      blockEnter: false,
      feeFloorMult: 1,
      sizeMult: 1,
      winChurnEligible: true,
      detail: "stage=growth posture=full sizing=configured win-churn=eligible",
    };
  }
  return {
    enabled: true,
    stage: input.stage,
    posture: "neutral",
    blockEnter: false,
    feeFloorMult: 1,
    sizeMult: 1,
    winChurnEligible: false,
    detail: `stage=${input.stage} posture=neutral`,
  };
}
