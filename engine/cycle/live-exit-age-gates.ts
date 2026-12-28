/**
 * Blood-primary age backstop + fee-starvation exit reasons for one position.
 * Worker-unavailable fails SAFE (null) inside each predicate wrapper.
 */
import type { PositionRecord } from "../db-service.js";
import {
  feeStarvationReasoning,
  isFeeStarved,
  isMaxPositionAgeBreached,
  maxPositionAgeReasoning,
} from "../max-position-age.js";

export interface PositionAgeConfig {
  readonly maxPositionAgeMs: number;
  readonly feeStarvationAgeMs: number;
  readonly feeStarvationMinFeesUsd?: number | undefined;
}

export async function evaluateAgeExitReason(
  pos: PositionRecord,
  config: PositionAgeConfig,
  suppressFeeStarvation: boolean,
): Promise<string | null> {
  const ageInput = {
    positionMode: pos.positionMode ?? null,
    ageMs: Date.now() - pos.timestamp,
    maxAgeMs: config.maxPositionAgeMs,
  };
  if (await isMaxPositionAgeBreached(ageInput)) return maxPositionAgeReasoning(ageInput);
  if (suppressFeeStarvation) return null;
  const starveInput = {
    ageMs: Date.now() - pos.timestamp,
    cumulativeFeesUsd: pos.cumulativeFeesClaimedUsd,
    cumulativeRewardsUsd: pos.cumulativeRewardsClaimedUsd,
    starveAgeMs: config.feeStarvationAgeMs,
    starveFeesUsd: config.feeStarvationMinFeesUsd ?? 1,
  };
  if (await isFeeStarved(starveInput)) return feeStarvationReasoning(starveInput);
  return null;
}
