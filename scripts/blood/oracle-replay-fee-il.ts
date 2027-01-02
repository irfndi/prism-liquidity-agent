/**
 * Frozen synchronous replay oracle for the `fee-il` Blood kernel family.
 *
 * The live paths dispatch the `fee-il` Blood kernel as the primary
 * computation (no TypeScript twin there). The offline replay core
 * (`engine/cycle/decide-pool.ts` → `decidePool` / `evaluateReplayPool`) is
 * synchronous and cannot await the worker, so it keeps this exact integer
 * copy — the same pattern as `scripts/blood/oracle-replay-capital-exit.ts`. The live path
 * never calls this module; it mirrors the fixed-point model in
 * `native/blood/fee_il_kernels.blood` and the frozen fixture
 * `native/blood/fixtures/fee-il-cases.json` is the contract.
 */
import type { FeeIlModelFacts } from "../../engine/types.js";

const PPM = 1_000_000n;
const PPB = 1_000_000_000n;
const PPT = 1_000_000_000_000n;
const FEMTO = 1_000_000_000_000_000n;
const DAILY_IL_CAP_FEMTO = 1_000_000_000_000_000_000n;
const MAX_FEE_IL_RATIO_PPB = 20n * PPB;
const FINE_T_LIMIT_PPT = 1_000_000_000n;
const MS_PER_DAY = 86_400_000n;
const FEE_IL_EXIT_FLOOR_PPB = PPB / 2n;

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

function dailyIlFemto(input: FeeIlModelFacts): bigint {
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

function compareRatio(input: FeeIlModelFacts, thresholdPpb: bigint): -1 | 0 | 1 {
  if (input.tvlMicroUsd === 0n) return thresholdPpb === 0n ? 0 : -1;
  const daily = dailyIlFemto(input);
  if (daily === 0n) {
    const ratioPpb = input.feesMicroUsd > 0n ? MAX_FEE_IL_RATIO_PPB : 0n;
    return sign(ratioPpb - thresholdPpb);
  }
  const feeTvlScaled = mulDivFloor(input.feesMicroUsd, PPT, input.tvlMicroUsd);
  const thresholdScaled = mulDivFloor(thresholdPpb, daily, PPT);
  if (thresholdPpb < MAX_FEE_IL_RATIO_PPB) {
    return sign(feeTvlScaled - thresholdScaled);
  }
  if (thresholdPpb > MAX_FEE_IL_RATIO_PPB) return -1;
  const capScaled = mulDivFloor(MAX_FEE_IL_RATIO_PPB, daily, PPT);
  return feeTvlScaled >= capScaled ? 0 : -1;
}

/** Frozen replay twin of the kernel's `exit_fires`. */
export function replayFeeIlExitFires(
  model: FeeIlModelFacts,
  flags: {
    readonly feesMeasured: boolean;
    readonly mature: boolean;
    readonly binUtilizationKnown: boolean;
  },
): boolean {
  if (!flags.feesMeasured || !flags.mature || !flags.binUtilizationKnown) return false;
  return compareRatio(model, FEE_IL_EXIT_FLOOR_PPB) < 0;
}

/** Frozen replay twin of the kernel's `enter_blocked`. */
export function replayFeeIlEnterBlocked(
  model: FeeIlModelFacts,
  flags: { readonly feesMeasured: boolean; readonly ilProtectionEnabled: boolean },
  minFeeIlRatioPpb: bigint,
): boolean {
  if (!flags.ilProtectionEnabled || !flags.feesMeasured) return false;
  return compareRatio(model, minFeeIlRatioPpb) < 0;
}

/** Frozen replay twin of the kernel's `candidate_passes` (strict ×1.5 floor). */
export function replayFeeIlCandidatePasses(
  model: FeeIlModelFacts,
  feesMeasured: boolean,
  candidateThresholdPpb: bigint,
): boolean {
  if (!feesMeasured) return true;
  return compareRatio(model, candidateThresholdPpb) > 0;
}
