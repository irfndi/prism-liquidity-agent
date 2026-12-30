/**
 * Synchronous replay oracle for the normal-lane 1h fee-decay EXIT (#575).
 *
 * The live path is Blood-primary (`evaluateFeeDecayKernel` in
 * `engine/cycle/fee-decay-kernels.ts` dispatches the `fee-decay` family with
 * no TypeScript twin) and never imports this module. The pure synchronous
 * `decidePool` replay core and the offline backtest cannot await the
 * persistent worker, so they keep the frozen integer-exact predicate and
 * peak-update copies here. The committed fixture table
 * (`native/blood/fixtures/fee-decay-cases.json`) and the `fee-decay` parity
 * entry pin this copy against Blood and the Lean twins.
 */
interface FeeDecayExitInput {
  readonly enabled: boolean;
  /** Normal lane only; launch and hot-window lanes own their own lifecycles. */
  readonly normalLane: boolean;
  readonly ageMs: number;
  readonly minAgeMs: number;
  /** Fraction of the peak below which the exit fires (0.25 = 25%). */
  readonly decayPct: number;
  /** Measured trailing 1h pool fees in USD; null when unmeasured. */
  readonly currentFees1hUsd: number | null;
  /** Per-position observed peak 1h fees in USD; null before first measurement. */
  readonly peakFees1hUsd: number | null;
  readonly holdBiasEnabled: boolean;
  readonly inRange: boolean;
  /** `currentValueUsd >= depositedUsd * 0.9` — unknown/NaN is NOT non-underwater. */
  readonly nonUnderwater: boolean;
}

/**
 * Next observed peak: a valid measured reading raises it monotonically;
 * unmeasured/invalid readings leave it unchanged. A null previous peak seeds
 * from the first valid observation only.
 */
export function replayUpdateFeeDecayPeak(
  previousPeakFees1hUsd: number | null | undefined,
  currentFees1hUsd: number | null,
): number | null {
  const previous =
    previousPeakFees1hUsd !== null &&
    previousPeakFees1hUsd !== undefined &&
    Number.isFinite(previousPeakFees1hUsd) &&
    previousPeakFees1hUsd >= 0
      ? previousPeakFees1hUsd
      : null;
  if (currentFees1hUsd === null || !Number.isFinite(currentFees1hUsd) || currentFees1hUsd < 0) {
    return previous;
  }
  return previous === null ? currentFees1hUsd : Math.max(previous, currentFees1hUsd);
}

function finiteNonNegative(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

function feeDecayAgeOk(ageMs: number, minAgeMs: number): boolean {
  return Number.isFinite(ageMs) && Number.isFinite(minAgeMs) && minAgeMs >= 0 && ageMs >= minAgeMs;
}

interface FeeDecayCents {
  readonly peakCents: number;
  readonly currentCents: number;
  readonly decayBps: number;
}

function resolveFeeDecayCents(
  currentFees1hUsd: number | null,
  peakFees1hUsd: number | null,
  decayPct: number,
): FeeDecayCents | null {
  if (!finiteNonNegative(currentFees1hUsd) || !finiteNonNegative(peakFees1hUsd)) return null;
  if (!Number.isFinite(decayPct) || decayPct <= 0) return null;
  const peakCents = Math.round(peakFees1hUsd * 100);
  const currentCents = Math.round(currentFees1hUsd * 100);
  const decayBps = Math.round(decayPct * 10_000);
  if (peakCents <= 0 || decayBps <= 0) return null;
  return { peakCents, currentCents, decayBps };
}

/**
 * Frozen fee-decay EXIT predicate for the synchronous replay core. Money is
 * quantized to cents and the decay threshold to basis points so the strict
 * comparison matches the Blood/Lean kernel exactly. A peak below one cent
 * never fires (cliff guard); equality with the threshold holds.
 */
export function replayFeeDecayFires(input: FeeDecayExitInput): boolean {
  if (!input.enabled || !input.normalLane) return false;
  if (!feeDecayAgeOk(input.ageMs, input.minAgeMs)) return false;
  const cents = resolveFeeDecayCents(input.currentFees1hUsd, input.peakFees1hUsd, input.decayPct);
  if (cents === null) return false;
  if (input.holdBiasEnabled && input.inRange && input.nonUnderwater) return false;
  return cents.currentCents * 10_000 < cents.peakCents * cents.decayBps;
}
