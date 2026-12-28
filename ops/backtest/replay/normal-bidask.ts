/**
 * Frozen synchronous replay oracle for the `normal-bidask` kernel family.
 *
 * The live path dispatches the Blood `normal-bidask` kernels through the
 * shared primary batch path and carries no TypeScript twin
 * (`engine/blood-normal-bidask-kernels.ts`). The fixture generator, the
 * parity gate, the deterministic tear simulation and the pure unit tests keep
 * this frozen copy. The committed fixture table and the `normal-bidask`
 * parity entry pin it against Blood.
 */
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../../../engine/entry-range-guard.js";
import { dipOffsetBinsForPct } from "../../../engine/strategy-service.js";
import type { BelowSpotBidAskPlan } from "../../../engine/types.js";

const DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS = 60;

export interface ReplayNormalBelowSpotBidAskInput {
  readonly activeBinId: number;
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly dipOffsetPct: number;
  readonly maxBins: number;
  readonly minBandBins?: number | undefined;
  readonly isMajor: boolean;
  readonly enabled: boolean;
}

function isFiniteInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isDipFraction(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value < 1;
}

function validGeometryInput(input: ReplayNormalBelowSpotBidAskInput): boolean {
  if (!isFiniteInteger(input.activeBinId)) return false;
  if (!isPositiveFinite(input.binStep)) return false;
  if (!isPositiveFinite(input.halfWidthBins)) return false;
  if (!isFiniteInteger(input.maxBins)) return false;
  if (input.maxBins < 2) return false;
  if (input.minBandBins !== undefined) {
    if (!Number.isFinite(input.minBandBins) || input.minBandBins < 1) return false;
  }
  return true;
}

function validPlanInput(input: ReplayNormalBelowSpotBidAskInput): boolean {
  if (!input.enabled) return false;
  if (input.isMajor) return false;
  if (!validGeometryInput(input)) return false;
  return isDipFraction(input.dipOffsetPct);
}

/** Frozen normal-lane below-spot BidAsk plan resolver. */
export function replayResolveNormalBelowSpotBidAskPlan(
  input: ReplayNormalBelowSpotBidAskInput,
): BelowSpotBidAskPlan | null {
  if (!validPlanInput(input)) return null;
  const halfWidthBins = Math.floor(input.halfWidthBins);
  if (halfWidthBins < 1) return null;
  const maxBandBins = input.maxBins - 1;
  const minBandBins = Math.min(
    Math.max(1, Math.floor(input.minBandBins ?? DEFAULT_NORMAL_BIDASK_MIN_BAND_BINS)),
    maxBandBins,
  );
  const rawDipBins = Math.abs(dipOffsetBinsForPct(input.binStep, input.dipOffsetPct));
  const dipOffsetBins = Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
  const fullSpan = 2 * halfWidthBins + 1;
  const bandBins = Math.min(
    Math.max(fullSpan - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins, minBandBins),
    maxBandBins,
  );
  const upperBinId = input.activeBinId - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins;
  const lowerBinId = upperBinId - bandBins + 1;
  return {
    strategySpec: "bidask",
    forceSingleSided: "y",
    lowerBinId,
    upperBinId,
    dipOffsetBins,
    dipOffsetPct: input.dipOffsetPct,
    bandBins,
  };
}
