/**
 * Normal-lane fast 1h-fee decay EXIT (issue #575).
 *
 * Launch/runner positions already carry the launch lifecycle's volume-decay
 * exit. Normal-lane positions only had fee/IL, yield-regression and
 * volume-authenticity exits, all of which either wait on economic maturity or
 * read a different pool-quality signal. This pure kernel adds the missing
 * "fee flow died" exit:
 *
 * - measure the pool's trailing 1h fees from the Data API ONLY
 *   (`feeTvlRatio1h` is percent-per-hour; `ratio / 100 × tvlUsd` is USD);
 * - track the per-position peak from the first post-entry observation
 *   (in-memory, never seeded from historical fees — no lookahead);
 * - fail closed on unmeasured/invalid inputs (null never fires and never
 *   lowers the peak);
 * - require a minimum age and a strictly positive cent peak (the start-up /
 *   dust cliff guard);
 * - fire when current 1h fees are strictly below `decayPct` of the peak;
 * - respect HOLD_BIAS_ENABLED: an in-range, non-underwater position keeps
 *   harvesting instead of churning through spread cost.
 *
 * The predicate mirrors `fee_decay_fires` / `fee_decay_peak` in
 * native/lean/PrismFormal/Kernels.lean (money in cents, threshold in bps).
 */
import type { PoolState } from "./types.js";

export interface FeeDecayExitInput {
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

/** True for the normal lane; launch/runner and hot-window own separate exits. */
export function isFeeDecayNormalLane(positionMode: string | null | undefined): boolean {
  return positionMode !== "launch" && positionMode !== "hot-window";
}

/**
 * Measured 1h pool fees in USD: Data API (`datapi`) only, non-negative finite
 * ratio, positive finite TVL. Any other source or invalid input returns null
 * (fail closed).
 */
export function measureFeeDecayFees1h(
  statsSource: PoolState["statsSource"] | undefined,
  feeTvlRatio1h: number | null | undefined,
  tvlUsd: number,
): number | null {
  if (
    statsSource !== "datapi" ||
    feeTvlRatio1h === null ||
    feeTvlRatio1h === undefined ||
    !Number.isFinite(feeTvlRatio1h) ||
    feeTvlRatio1h < 0 ||
    !Number.isFinite(tvlUsd) ||
    tvlUsd <= 0
  ) {
    return null;
  }
  return (feeTvlRatio1h / 100) * tvlUsd;
}

/**
 * Next observed peak: a valid measured reading raises it monotonically;
 * unmeasured/invalid readings leave it unchanged. A null previous peak seeds
 * from the first valid observation only.
 */
export function updateFeeDecayPeak(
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

/** Per-position peak tracker (in-memory map keyed by positionId). */
export function trackFeeDecayPeak(
  peaks: Map<string, number>,
  positionId: string,
  currentFees1hUsd: number | null,
): number | null {
  const next = updateFeeDecayPeak(peaks.get(positionId), currentFees1hUsd);
  if (next !== null) peaks.set(positionId, next);
  return next;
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
 * Fee-decay EXIT predicate. Money is quantized to cents and the decay
 * threshold to basis points so the strict comparison matches the Lean kernel
 * exactly. A peak below one cent never fires (cliff guard); equality with
 * the threshold holds.
 */
export function feeDecayExitFires(input: FeeDecayExitInput): boolean {
  if (!input.enabled || !input.normalLane) return false;
  if (!feeDecayAgeOk(input.ageMs, input.minAgeMs)) return false;
  const cents = resolveFeeDecayCents(input.currentFees1hUsd, input.peakFees1hUsd, input.decayPct);
  if (cents === null) return false;
  if (input.holdBiasEnabled && input.inRange && input.nonUnderwater) return false;
  return cents.currentCents * 10_000 < cents.peakCents * cents.decayBps;
}

/** Human-readable detail for the `[fee-decay]` EXIT reasoning. */
export function describeFeeDecayExit(args: {
  readonly currentFees1hUsd: number;
  readonly peakFees1hUsd: number;
  readonly decayPct: number;
  readonly ageMs: number;
}): string {
  return `1h fees $${args.currentFees1hUsd.toFixed(2)} < ${(args.decayPct * 100).toFixed(0)}% of peak $${args.peakFees1hUsd.toFixed(2)} (measured datapi, age ${(args.ageMs / 60_000).toFixed(0)}m)`;
}
