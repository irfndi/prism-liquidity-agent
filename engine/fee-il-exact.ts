/**
 * Integer-exact decision kernel for the fee/IL ratio (money-float audit row F1).
 *
 * The production path (`engine/strategy-service.ts`) still computes the ratio in
 * IEEE-754 doubles and stays the source of truth. This module is the second,
 * integer-only oracle for the three gates that read that ratio:
 *
 * - the capital-protection EXIT (`feeIlExitFires`, 0.5 floor),
 * - the `[fee-il-gate]` ENTER floor (`minFeeIlRatio`),
 * - the ×1.5 candidate requirement (`evaluateCandidateGates`).
 *
 * Fixed-point model (all inputs are integers; no float appears below):
 *
 * - fees24hUsd / tvlUsd: nano-USD (`×1e9`, nearest rounding) — `feesNano`, `tvlNano`.
 * - price drift ratio r = clamp(current/previous, 0.5, 2): pico-units (`×1e12`) —
 *   `ratioPpt`. Fallback (no price history): `1 + binStep/1000` exactly.
 * - sqrt(r) is not stored as a number: IL is computed from
 *   `t = r − 1` and `s = floor(sqrt(r) × 1e9)` via the cancellation-free identity
 *   `IL = t² / ((1+r)(1+√r)²)`, scaled to femto units (`×1e15`). For |r − 1| ≥ 1e-3
 *   `t` is re-quantized to ppb before squaring (the required precision shrinks with |t|).
 * - concentration multiplier: ppb (`×1e9`) — `concPpb` (quantized from the bin scan
 *   through `feeIlExactConcentrationPpb`, clamped [1, 10]).
 * - cycles per day: micro (`×1e6`), `roundDiv(86_400_000 × 1e6, elapsedMs)`; the
 *   fallback has no cycles factor (1.0).
 * - thresholds: ppb (`×1e9`) — `500_000_000` for the 0.5 EXIT floor.
 *
 * The comparison itself is exact integer cross-multiplication over the scaled
 * values (no division at the decision edge): `fee/tvl × 1e12` against
 * `threshold × dailyIL × 1e12`. The residual projection is the input
 * quantization at the ingestion edge — a decision can only differ from the float
 * oracle when the float ratio sits inside that band of a threshold (measured
 * ≤ ~1e-7 relative for normal pool inputs; see docs/money-float-audit.md).
 *
 * Measured-fee exclusion is part of the predicate, not the number: modeled
 * secondary-source/heuristic ratios (`feesMeasured = false`) never vote in
 * either direction — the same law as the Lean twin `fee_exit_fires`.
 */

const PPM = 1_000_000n;
const PPB = 1_000_000_000n;
const PPT = 1_000_000_000_000n;
const FEMTO = 1_000_000_000_000_000n;
const RATIO_SCALE = 1_000_000_000_000n;
const DAILY_IL_CAP_FEMTO = 1_000_000_000_000_000_000n;
const MAX_FEE_IL_RATIO_PPB = 20n * PPB;
const FINE_T_LIMIT_PPT = 1_000_000_000n;
const MS_PER_DAY = 86_400_000n;

/** Fee/IL ratio below which the capital-protection EXIT fires, in ppb. */
const FEE_IL_EXIT_FLOOR_PPB = PPB / 2n;

/** Integer inputs of the fee/IL model, all non-negative u64-domain values. */
export interface FeeIlExactInput {
  readonly feesNano: bigint;
  readonly tvlNano: bigint;
  readonly ratioPpt: bigint;
  readonly elapsedMs: bigint;
  readonly concPpb: bigint;
  readonly hasDrift: boolean;
  readonly binStep: bigint;
}

export interface FeeIlQuantizeInput {
  readonly fees24hUsd: number;
  readonly tvlUsd: number;
  readonly priceRatio: number;
  readonly elapsedMs: number;
  readonly concentration: number;
  readonly hasDrift: boolean;
  readonly binStep: number;
}

function roundHalfUpDiv(n: bigint, d: bigint): bigint {
  return (n + d / 2n) / d;
}

function mulDivFloor(a: bigint, b: bigint, c: bigint): bigint {
  return (a * b) / c;
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

function clampBig(v: bigint, lo: bigint, hi: bigint): bigint {
  return v < lo ? lo : v > hi ? hi : v;
}

function sign(diff: bigint): -1 | 0 | 1 {
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function quantizeScaled(value: number, scale: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.round(value * scale));
}

/**
 * Quantize float engine inputs into the integer model. This is the ONLY float
 * boundary in the module: provider USD values round to nano-USD, the clamped
 * price ratio to pico-units, the concentration multiplier to ppb.
 */
export function feeIlExactQuantize(input: FeeIlQuantizeInput): FeeIlExactInput {
  const clampedRatio = Math.min(Math.max(input.priceRatio, 0.5), 2);
  return {
    feesNano: quantizeScaled(input.fees24hUsd, 1e9),
    tvlNano: quantizeScaled(input.tvlUsd, 1e9),
    ratioPpt: BigInt(Math.round(clampedRatio * 1e12)),
    elapsedMs: BigInt(Math.max(0, Math.round(input.elapsedMs))),
    concPpb: BigInt(Math.max(1, Math.round(input.concentration * 1e9))),
    hasDrift: input.hasDrift,
    binStep: BigInt(Math.max(0, Math.round(input.binStep))),
  };
}

/**
 * The concentration multiplier as an integer ppb value over the exact integer
 * bin weight sum and distance sum:
 * `clamp(20 × weightSum / max(distanceSum, weightSum), 1, 10)`.
 */
export function feeIlExactConcentrationPpb(weightSum: bigint, distanceSum: bigint): bigint {
  if (weightSum <= 0n) return PPB;
  const denom = distanceSum > weightSum ? distanceSum : weightSum;
  const scaled = roundHalfUpDiv(20n * PPB * weightSum, denom);
  return clampBig(scaled, PPB, 10n * PPB);
}

/** Estimated daily IL fraction in femto units (1e-15). */
export function feeIlExactDailyIlFemto(input: FeeIlExactInput): bigint {
  const rPpt = input.hasDrift
    ? clampBig(input.ratioPpt, PPT / 2n, 2n * PPT)
    : PPT + input.binStep * PPB;
  const rPpb = roundHalfUpDiv(rPpt, 1000n);
  const sqrtPpb = isqrt(rPpb * PPB);
  const onePlusR = PPB + rPpb;
  const onePlusS2 = (PPB + sqrtPpb) * (PPB + sqrtPpb);
  const tPpt = rPpt - PPT;
  const mag = tPpt < 0n ? -tPpt : tPpt;
  let ilFemto: bigint;
  if (mag <= FINE_T_LIMIT_PPT) {
    ilFemto = mulDivFloor(mulDivFloor(mag * mag, PPB, onePlusR), PPB, onePlusS2);
  } else {
    const tPpb = roundHalfUpDiv(mag, 1000n);
    ilFemto = mulDivFloor(mulDivFloor(tPpb * tPpb, PPB, onePlusR), FEMTO, onePlusS2);
  }
  const ilConcFemto = mulDivFloor(ilFemto, input.concPpb, PPB);
  if (!input.hasDrift) return ilConcFemto;
  if (input.elapsedMs <= 0n) return DAILY_IL_CAP_FEMTO;
  const cyclesMicro = mulDivFloor(MS_PER_DAY, PPM, input.elapsedMs);
  const dailyFemto = mulDivFloor(ilConcFemto, cyclesMicro, PPM);
  return dailyFemto > DAILY_IL_CAP_FEMTO ? DAILY_IL_CAP_FEMTO : dailyFemto;
}

/**
 * Compare the model's (capped at 20) fee/IL ratio against a threshold in ppb.
 * Returns -1 when the ratio is below, 0 on exact equality, 1 above.
 */
export function feeIlExactCompare(input: FeeIlExactInput, thresholdPpb: bigint): -1 | 0 | 1 {
  if (input.tvlNano === 0n) return thresholdPpb === 0n ? 0 : -1;
  const dailyIlFemto = feeIlExactDailyIlFemto(input);
  if (dailyIlFemto === 0n) {
    const ratioPpb = input.feesNano > 0n ? MAX_FEE_IL_RATIO_PPB : 0n;
    return sign(ratioPpb - thresholdPpb);
  }
  const feeTvlScaled = mulDivFloor(input.feesNano, RATIO_SCALE, input.tvlNano);
  const thresholdScaled = mulDivFloor(thresholdPpb, dailyIlFemto, PPT);
  if (thresholdPpb < MAX_FEE_IL_RATIO_PPB) {
    return sign(feeTvlScaled - thresholdScaled);
  }
  if (thresholdPpb > MAX_FEE_IL_RATIO_PPB) return -1;
  const capScaled = mulDivFloor(MAX_FEE_IL_RATIO_PPB, dailyIlFemto, PPT);
  return feeTvlScaled >= capScaled ? 0 : -1;
}

export interface FeeIlExactExitFlags {
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
}

/**
 * Integer twin of `feeIlExitFires` (`engine/fee-il-exit.ts`). Measured-fee
 * provenance, maturity and known bins are predicate inputs — the Lean law
 * `modeled_never_forces_exit` / `fee_exit_requires_bin_known` replayed exactly.
 */
export function feeIlExactExitFires(input: FeeIlExactInput, flags: FeeIlExactExitFlags): boolean {
  if (!flags.feesMeasured || !flags.mature || !flags.binUtilizationKnown) return false;
  return feeIlExactCompare(input, FEE_IL_EXIT_FLOOR_PPB) < 0;
}

/** Integer twin of the `[fee-il-gate]` hard ENTER floor. */
export function feeIlExactEnterBlocked(
  input: FeeIlExactInput,
  ilProtectionEnabled: boolean,
  feeIlRatioKnown: boolean,
  minFeeIlRatioPpb: bigint,
): boolean {
  if (!ilProtectionEnabled || !feeIlRatioKnown) return false;
  return feeIlExactCompare(input, minFeeIlRatioPpb) < 0;
}

/** Integer twin of the fee/IL leg of `evaluateCandidateGates` (×1.5 floor, strict). */
export function feeIlExactCandidateFeeLegPasses(
  input: FeeIlExactInput,
  feeIlRatioKnown: boolean,
  candidateThresholdPpb: bigint,
): boolean {
  if (!feeIlRatioKnown) return true;
  return feeIlExactCompare(input, candidateThresholdPpb) > 0;
}
