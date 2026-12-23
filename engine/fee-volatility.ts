/**
 * Fee-vs-realised-volatility ENTER screen (rank-2, measurement-first).
 *
 * `feeIlRatio` prices fees against IL from the recent price DRIFT, so a pool
 * that is violently volatile while ending the window flat — or whose drift
 * happened to be small in the sampled window — reads as cheap risk. This
 * module prices the same ticket against the pool's OBSERVED volatility
 * instead: the per-cycle active-bin series gives a per-step return σ, that σ
 * is scaled to the expected hold (random-walk √t), and the resulting
 * one-sigma adverse move is fed through the engine's own IL fraction plus its
 * bin-concentration multiplier.
 *
 * Every helper here is pure and fail-open: an unusable input returns `null`,
 * and `null` never rejects. Measured datapi fees are the caller's contract —
 * a modeled or fabricated fee yield must not reach this module.
 */

import { impermanentLossFraction } from "./strategy-service.js";

export interface FeeVolatilityInput {
  /** Active bin ids, oldest → newest (one entry per scan cycle). */
  readonly binIds: ReadonlyArray<number>;
  /** Pool bin step in basis points (e.g. 10 for 0.1 %). */
  readonly binStep: number;
  /** Scan cadence in ms — one step of the bin series. */
  readonly stepMs: number;
  /** Expected hold in ms. */
  readonly holdMs: number;
  /** MEASURED (datapi) fee yield per day as a fraction of TVL. */
  readonly feeYieldPerDay: number;
  /** Bin-concentration multiplier from the engine's IL model (≥ 1). */
  readonly concentration: number;
  /** Reject when the fee-to-IL ratio falls below this. Must be > 0. */
  readonly minRatio: number;
}

export interface FeeVolatilityVerdict {
  readonly eligible: boolean;
  /** Fees over the hold divided by the expected IL there; null when unusable. */
  readonly ratio: number | null;
  /** One-sigma adverse move over the hold, as a fraction. */
  readonly sigmaHold: number | null;
  /** Why the measurement was unusable (null when it is). */
  readonly unknownReason: string | null;
  readonly rejects: boolean;
}

const UNKNOWN: FeeVolatilityVerdict = {
  eligible: false,
  ratio: null,
  sigmaHold: null,
  unknownReason: null,
  rejects: false,
};

function usable(value: number, min: number): boolean {
  return Number.isFinite(value) && value >= min;
}

/** Fractional return of one step of `deltaBins` at `binStep` bps. */
function stepReturn(deltaBins: number, binStep: number): number {
  return Math.pow(1 + binStep / 10_000, deltaBins) - 1;
}

/** Per-step return series from the active-bin series (one sample per step). */
function stepReturns(binIds: ReadonlyArray<number>, binStep: number): ReadonlyArray<number> {
  const returns: number[] = [];
  for (let index = 1; index < binIds.length; index += 1) {
    const previous = binIds[index - 1];
    const current = binIds[index];
    if (previous === undefined || current === undefined) continue;
    if (!Number.isFinite(previous) || !Number.isFinite(current)) continue;
    returns.push(stepReturn(current - previous, binStep));
  }
  return returns;
}

/** Population σ of a return series. */
function returnSigma(returns: ReadonlyArray<number>): number | null {
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}

/**
 * Scale a per-step σ to the expected hold with random-walk √t scaling. Steps
 * are the scan cadence; a hold shorter than one step still reads as one step
 * (never zero risk).
 */
function sigmaForHold(sigmaPerStep: number | null, stepMs: number, holdMs: number): number | null {
  if (sigmaPerStep === null || !usable(sigmaPerStep, 0)) return null;
  if (!usable(stepMs, 1) || !usable(holdMs, 1)) return null;
  return sigmaPerStep * Math.sqrt(Math.max(1, holdMs / stepMs));
}

/**
 * Evaluate the screen. `concentration` comes from the engine IL model, and the
 * IL fraction for a one-sigma move is `IL(1 + σ) × concentration` — the same
 * shape `estimateDailyIlUsd` uses, with observed volatility in the drift slot.
 */
export function feeVolatilityVerdict(input: FeeVolatilityInput): FeeVolatilityVerdict {
  if (!inputsUsable(input)) return UNKNOWN;
  const returns = stepReturns(input.binIds, input.binStep);
  if (returns.length < 2) {
    return { ...UNKNOWN, eligible: true, unknownReason: "bin history too short" };
  }
  const sigmaHold = sigmaForHold(returnSigma(returns), input.stepMs, input.holdMs);
  if (sigmaHold === null) {
    return { ...UNKNOWN, eligible: true, unknownReason: "volatility unmeasurable" };
  }
  const expectedIlYield = impermanentLossFraction(1 + Math.min(sigmaHold, 1)) * input.concentration;
  if (!usable(expectedIlYield, Number.MIN_VALUE)) {
    // Zero IL (a perfectly static pool) cannot reject on a ratio.
    return { eligible: true, ratio: null, sigmaHold, unknownReason: "no IL risk", rejects: false };
  }
  const expectedFeeYield = input.feeYieldPerDay * (input.holdMs / 86_400_000);
  const ratio = expectedFeeYield / expectedIlYield;
  return {
    eligible: true,
    ratio,
    sigmaHold,
    unknownReason: null,
    rejects: Number.isFinite(ratio) && ratio < input.minRatio,
  };
}

/** Every numeric input the ratio needs; a false answer means "cannot measure". */
function inputsUsable(input: FeeVolatilityInput): boolean {
  return (
    usable(input.binStep, 0) &&
    usable(input.minRatio, Number.MIN_VALUE) &&
    usable(input.feeYieldPerDay, 0) &&
    usable(input.concentration, 1) &&
    usable(input.stepMs, 1) &&
    usable(input.holdMs, 1)
  );
}
