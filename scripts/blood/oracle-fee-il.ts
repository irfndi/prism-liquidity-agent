// Frozen oracle for the `fee-il` Blood kernel family (integer-exact fee/IL
// model and the three gate predicates). Retired from production when the
// family became Blood primary in Phase 4; this copy backs the fixture
// generator, the parity gate and the test-only serve shim. The committed
// fixture (`native/blood/fixtures/fee-il-cases.json`) is the contract.
//
// Fixed-point model (all inputs integers, no float below):
// - fees24hUsd / tvlUsd: micro-USD (×1e6, the F8 `engine/fixed-usd.ts` contract)
//   — feesMicroUsd, tvlMicroUsd. Micro keeps the model inside the JSON-safe
//   integer grid up to $9,007,199,254.74 (the former nano-USD scale cut off
//   near $9.007M).
// - price drift ratio r = clamp(current/previous, 0.5, 2): pico-units — ratioPpt.
//   Fallback (no price history): 1 + binStep/1000 exactly.
// - concentration multiplier: ppb — concPpb.
// - cycles per day: micro; thresholds: ppb.

const PPM = 1_000_000n;
const PPB = 1_000_000_000n;
const PPT = 1_000_000_000_000n;
const FEMTO = 1_000_000_000_000_000n;
const DAILY_IL_CAP_FEMTO = 1_000_000_000_000_000_000n;
const MAX_FEE_IL_RATIO_PPB = 20n * PPB;
const FINE_T_LIMIT_PPT = 1_000_000_000n;
const MS_PER_DAY = 86_400_000n;

/** Fee/IL ratio below which the capital-protection EXIT fires, in ppb. */
const FEE_IL_EXIT_FLOOR_PPB = PPB / 2n;

export interface FeeIlExactInput {
  readonly feesMicroUsd: bigint;
  readonly tvlMicroUsd: bigint;
  readonly ratioPpt: bigint;
  readonly elapsedMs: bigint;
  readonly concPpb: bigint;
  readonly hasDrift: boolean;
  readonly binStep: bigint;
}

export interface FeeIlExactExitFlags {
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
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

export interface FeeIlQuantizeInput {
  readonly fees24hUsd: number;
  readonly tvlUsd: number;
  readonly priceRatio: number;
  readonly elapsedMs: number;
  readonly concentration: number;
  readonly hasDrift: boolean;
  readonly binStep: number;
}

function quantizeScaled(value: number, scale: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.round(value * scale));
}

/** Quantize float engine inputs into the integer model (fixture authoring). */
export function feeIlExactQuantize(input: FeeIlQuantizeInput): FeeIlExactInput {
  const clampedRatio = Math.min(Math.max(input.priceRatio, 0.5), 2);
  return {
    feesMicroUsd: quantizeScaled(input.fees24hUsd, 1e6),
    tvlMicroUsd: quantizeScaled(input.tvlUsd, 1e6),
    ratioPpt: BigInt(Math.round(clampedRatio * 1e12)),
    elapsedMs: BigInt(Math.max(0, Math.round(input.elapsedMs))),
    concPpb: BigInt(Math.max(1, Math.round(input.concentration * 1e9))),
    hasDrift: input.hasDrift,
    binStep: BigInt(Math.max(0, Math.round(input.binStep))),
  };
}

/** The concentration multiplier as an integer ppb value over the exact integer
 *  bin weight sum and distance sum: `clamp(20 × weightSum / max(distanceSum, weightSum), 1, 10)`. */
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

/** Compare the model's (capped at 20) fee/IL ratio against a threshold in ppb:
 *  -1 below, 0 equal, 1 above. */
export function feeIlExactCompare(input: FeeIlExactInput, thresholdPpb: bigint): -1 | 0 | 1 {
  if (input.tvlMicroUsd === 0n) return thresholdPpb === 0n ? 0 : -1;
  const dailyIlFemto = feeIlExactDailyIlFemto(input);
  if (dailyIlFemto === 0n) {
    const ratioPpb = input.feesMicroUsd > 0n ? MAX_FEE_IL_RATIO_PPB : 0n;
    return sign(ratioPpb - thresholdPpb);
  }
  const feeTvlScaled = mulDivFloor(input.feesMicroUsd, PPT, input.tvlMicroUsd);
  const thresholdScaled = mulDivFloor(thresholdPpb, dailyIlFemto, PPT);
  if (thresholdPpb < MAX_FEE_IL_RATIO_PPB) {
    return sign(feeTvlScaled - thresholdScaled);
  }
  if (thresholdPpb > MAX_FEE_IL_RATIO_PPB) return -1;
  const capScaled = mulDivFloor(MAX_FEE_IL_RATIO_PPB, dailyIlFemto, PPT);
  return feeTvlScaled >= capScaled ? 0 : -1;
}

export function feeIlExactExitFires(input: FeeIlExactInput, flags: FeeIlExactExitFlags): boolean {
  if (!flags.feesMeasured || !flags.mature || !flags.binUtilizationKnown) return false;
  return feeIlExactCompare(input, FEE_IL_EXIT_FLOOR_PPB) < 0;
}

export function feeIlExactEnterBlocked(
  input: FeeIlExactInput,
  ilProtectionEnabled: boolean,
  feeIlRatioKnown: boolean,
  minFeeIlRatioPpb: bigint,
): boolean {
  if (!ilProtectionEnabled || !feeIlRatioKnown) return false;
  return feeIlExactCompare(input, minFeeIlRatioPpb) < 0;
}

export function feeIlExactCandidateFeeLegPasses(
  input: FeeIlExactInput,
  feeIlRatioKnown: boolean,
  candidateThresholdPpb: bigint,
): boolean {
  if (!feeIlRatioKnown) return true;
  return feeIlExactCompare(input, candidateThresholdPpb) > 0;
}

/** Float-ratio EXIT predicate kept ONLY for the Lean kernel parity sweep
 *  (`bench/lean-parity.test.ts`): compares the Lean `fee_exit_fires` kernel
 *  against the documented float floor semantics over the flag matrix. */
export const FEE_IL_EXIT_FLOOR = 0.5;

export interface FeeIlExitInput {
  readonly feeIlRatio: number | null;
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
}

export function feeIlExitFires(input: FeeIlExitInput): boolean {
  if (!input.feesMeasured || !input.mature || !input.binUtilizationKnown) return false;
  if (input.feeIlRatio === null || !Number.isFinite(input.feeIlRatio)) return false;
  return input.feeIlRatio < FEE_IL_EXIT_FLOOR;
}

/** Re-export the ppb scaling constant for fixtures/tests. */
export const FEE_IL_PPB = PPB;
