/**
 * Pure market-stage ENTER posture policy (Issue #574 Slice 3).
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
 * Nothing here ever touches EXIT, REBALANCE, cooldowns, or risk gates. The
 * runtime ENTER-tail call sites consume this decision; the Lean kernels
 * `market_stage_entry_action` / `market_stage_*_mult_bps` mirror it.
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

const NO_OPINION: MarketStagePolicyDecision = {
  action: "none",
  blockEnter: false,
  feeFloorMult: 1,
  sizeMult: 1,
};

/**
 * Resolve the ENTER-only posture for a classified stage.
 *
 * Unknown, growth, reversal, and disabled-policy states all return the no-op
 * decision (blockEnter=false, multipliers=1), so an unknown/unmeasured stage
 * never changes an ENTER.
 */
export function resolveMarketStageEntryPolicy(
  input: MarketStagePolicyInput,
): MarketStagePolicyDecision {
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

/** Apply the thin-stage size multiplier to an ENTER size (never increases it). */
export function applyMarketStageSizeMult(sizeUsd: number, sizeMult: number): number {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) return 0;
  if (!Number.isFinite(sizeMult) || sizeMult >= 1) return sizeUsd;
  const clamped = Math.max(0, sizeMult);
  const scaled = sizeUsd * clamped;
  return Number.isFinite(scaled) ? scaled : 0;
}
