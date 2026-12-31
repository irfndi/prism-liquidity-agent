/** @file Pure integer bps/ms projection of the wave-riding exit state machine.
 *
 * Mirrors the integer kernel `wave_riding_step` in
 * `native/lean/PrismFormal/Kernels.lean` 1:1: a four-stage TP ladder (0..3)
 * with a ratcheting trailing floor, a hard stop cap, a stagnant time stop, and
 * a safety-sovereign post-entry security breach that exits unconditionally
 * (even on an invalid config). It models the integer ladder / hard-stop /
 * security-sovereignty / stagnant-time-stop kernel and deliberately omits the
 * float flow/volume `EXIT:wave-exhaustion` branch, using `hold` on invalid
 * config.
 *
 * Zero IO and deterministic: every input is an explicit integer (safe integer
 * in JS) and config/state validity is checked fail-closed (invalid config holds
 * with `invalid-config` and the prior state unchanged). On the preserved
 * (security-breach / invalid-config) paths, Lean `Main.lean`'s `parseNat`
 * rejects negative `prevStage` because `prevStage : Nat`, so TS normalizes a
 * negative or non-integer `prevStage` to `0` and a non-safe-integer
 * `prevPeakBps`/`prevFloorBps` to `0` rather than leaking `NaN`; a valid
 * non-negative integer stage (including out-of-range `4`, which fails closed
 * as invalid state) is preserved verbatim.
 *
 * Additive Lean parity oracle — `stepWaveRidingExit` in
 * `engine/wave-riding-exit.ts` stays the float source of truth for callers.
 */

/** Semantic action of one wave-riding step. */
export type WaveRidingIntegerAction = "hold" | "exit";

/** Machine-readable reason paired with the action. */
export type WaveRidingIntegerReason =
  | "none"
  | "security-breach"
  | "hard-stop"
  | "wave-trailing-stop"
  | "stagnant-time-stop"
  | "invalid-config";

/** TP ladder stage returned by the promotion ladder: 0 unarmed, 1 TP1, 2 TP2, 3 TP3. */
type WaveRidingIntegerStage = 0 | 1 | 2 | 3;

export interface WaveRidingIntegerInput {
  readonly securityBreach: boolean;
  readonly pnlBps: number;
  readonly prevPeakBps: number;
  /** Persisted ladder stage (Nat 0..3; out-of-range fails closed). */
  readonly prevStage: number;
  readonly prevFloorBps: number;
  readonly prevArmed: boolean;
  readonly holdMs: number;
  /** Positive loss-cap magnitude in bps (1..10_000). */
  readonly hardStopLossBps: number;
  /** Ladder TP thresholds: `tp1Bps <= tp2Bps <= tp3Bps`. */
  readonly tp1Bps: number;
  readonly tp2Bps: number;
  readonly tp3Bps: number;
  /** Givebacks: `tightGivebackBps <= softGivebackBps`, both `>= 1`; tight at/above tp3. */
  readonly softGivebackBps: number;
  readonly tightGivebackBps: number;
  readonly stagnantMs: number;
  readonly stagnantMinPnlBps: number;
}

interface WaveRidingIntegerStateFields {
  readonly nextPeakBps: number;
  /** Next ladder stage (matches Lean `Nat`; preserved verbatim on hold branches). */
  readonly nextStage: number;
  readonly nextFloorBps: number;
  readonly nextArmed: boolean;
}

/**
 * Discriminated wave-riding step result — illegal action/reason pairings are
 * unrepresentable at compile time. Lowercase literals mirror the Lean
 * `wave_riding_step` kernel vocabulary; `*Code` fields are wire-only probe
 * tags for `prism-kernels` parity.
 */
export type WaveRidingIntegerResult =
  | (WaveRidingIntegerStateFields & {
      readonly action: "hold";
      readonly actionCode: 0;
      readonly reason: "none";
      readonly reasonCode: 0;
    })
  | (WaveRidingIntegerStateFields & {
      readonly action: "hold";
      readonly actionCode: 0;
      readonly reason: "invalid-config";
      readonly reasonCode: 5;
    })
  | (WaveRidingIntegerStateFields & {
      readonly action: "exit";
      readonly actionCode: 1;
      readonly reason: "security-breach";
      readonly reasonCode: 1;
    })
  | (WaveRidingIntegerStateFields & {
      readonly action: "exit";
      readonly actionCode: 1;
      readonly reason: "hard-stop";
      readonly reasonCode: 2;
    })
  | (WaveRidingIntegerStateFields & {
      readonly action: "exit";
      readonly actionCode: 1;
      readonly reason: "wave-trailing-stop";
      readonly reasonCode: 3;
    })
  | (WaveRidingIntegerStateFields & {
      readonly action: "exit";
      readonly actionCode: 1;
      readonly reason: "stagnant-time-stop";
      readonly reasonCode: 4;
    });

interface WaveRidingAdvance {
  readonly peakBps: number;
  readonly stage: number;
  readonly floorBps: number;
  readonly armed: boolean;
}

function isSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value);
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function holdResult(
  reason: "none" | "invalid-config",
  nextPeakBps: number,
  nextStage: number,
  nextFloorBps: number,
  nextArmed: boolean,
): WaveRidingIntegerResult {
  if (reason === "none") {
    return Object.freeze({
      action: "hold" as const,
      actionCode: 0 as const,
      reason: "none" as const,
      reasonCode: 0 as const,
      nextPeakBps,
      nextStage,
      nextFloorBps,
      nextArmed,
    });
  }
  return Object.freeze({
    action: "hold" as const,
    actionCode: 0 as const,
    reason: "invalid-config" as const,
    reasonCode: 5 as const,
    nextPeakBps,
    nextStage,
    nextFloorBps,
    nextArmed,
  });
}

function exitResult(
  reason: "security-breach" | "hard-stop" | "wave-trailing-stop" | "stagnant-time-stop",
  nextPeakBps: number,
  nextStage: number,
  nextFloorBps: number,
  nextArmed: boolean,
): WaveRidingIntegerResult {
  const base = {
    action: "exit" as const,
    actionCode: 1 as const,
    nextPeakBps,
    nextStage,
    nextFloorBps,
    nextArmed,
  };
  switch (reason) {
    case "security-breach":
      return Object.freeze({ ...base, reason, reasonCode: 1 as const });
    case "hard-stop":
      return Object.freeze({ ...base, reason, reasonCode: 2 as const });
    case "wave-trailing-stop":
      return Object.freeze({ ...base, reason, reasonCode: 3 as const });
    case "stagnant-time-stop":
      return Object.freeze({ ...base, reason, reasonCode: 4 as const });
  }
}

function isValidLossCap(input: WaveRidingIntegerInput): boolean {
  return (
    isNonNegativeSafeInteger(input.hardStopLossBps) &&
    input.hardStopLossBps >= 1 &&
    input.hardStopLossBps <= 10_000
  );
}

function isValidThresholds(input: WaveRidingIntegerInput): boolean {
  return (
    isNonNegativeSafeInteger(input.tp1Bps) &&
    isNonNegativeSafeInteger(input.tp2Bps) &&
    isNonNegativeSafeInteger(input.tp3Bps) &&
    input.tp1Bps <= input.tp2Bps &&
    input.tp2Bps <= input.tp3Bps
  );
}

function isValidGivebacks(input: WaveRidingIntegerInput): boolean {
  return (
    isNonNegativeSafeInteger(input.softGivebackBps) &&
    isNonNegativeSafeInteger(input.tightGivebackBps) &&
    input.tightGivebackBps >= 1 &&
    input.tightGivebackBps <= input.softGivebackBps
  );
}

function hasIntegerInputs(input: WaveRidingIntegerInput): boolean {
  return (
    isNonNegativeSafeInteger(input.holdMs) &&
    isNonNegativeSafeInteger(input.stagnantMs) &&
    isSafeInteger(input.pnlBps) &&
    isSafeInteger(input.prevPeakBps) &&
    isSafeInteger(input.prevFloorBps) &&
    isSafeInteger(input.stagnantMinPnlBps)
  );
}

function isValidConfig(input: WaveRidingIntegerInput): boolean {
  return (
    isValidLossCap(input) &&
    isValidThresholds(input) &&
    isValidGivebacks(input) &&
    hasIntegerInputs(input)
  );
}

function isValidState(input: WaveRidingIntegerInput): boolean {
  return (
    input.prevFloorBps <= input.prevPeakBps &&
    isNonNegativeSafeInteger(input.prevStage) &&
    input.prevStage <= 3
  );
}

function reachedStage(
  pnlBps: number,
  tp1Bps: number,
  tp2Bps: number,
  tp3Bps: number,
): WaveRidingIntegerStage {
  if (pnlBps >= tp3Bps) return 3;
  if (pnlBps >= tp2Bps) return 2;
  if (pnlBps >= tp1Bps) return 1;
  return 0;
}

function maxStage(a: number, b: number): number {
  return a >= b ? a : b;
}

function advanceState(input: WaveRidingIntegerInput, prevArmed: boolean): WaveRidingAdvance {
  const reached = reachedStage(input.pnlBps, input.tp1Bps, input.tp2Bps, input.tp3Bps);
  const prevStage =
    isNonNegativeSafeInteger(input.prevStage) && input.prevStage <= 3 ? input.prevStage : 0;
  const stage = maxStage(prevStage, reached);
  const peakBps = Math.max(input.prevPeakBps, input.pnlBps);
  const armed = prevArmed || stage >= 1;
  const shouldRatchet = armed || peakBps > 0;
  const giveback = peakBps >= input.tp3Bps ? input.tightGivebackBps : input.softGivebackBps;
  const candidateFloor = peakBps - giveback;
  const floorBps = shouldRatchet
    ? Math.max(input.prevFloorBps, candidateFloor)
    : input.prevFloorBps;
  return { peakBps, stage, floorBps, armed };
}

function exitReasonFor(
  input: WaveRidingIntegerInput,
  state: WaveRidingAdvance,
): "none" | "hard-stop" | "wave-trailing-stop" | "stagnant-time-stop" {
  if (input.pnlBps <= -input.hardStopLossBps) return "hard-stop";
  if (state.armed && input.pnlBps <= state.floorBps) return "wave-trailing-stop";
  if (input.holdMs >= input.stagnantMs && input.pnlBps < input.stagnantMinPnlBps) {
    return "stagnant-time-stop";
  }
  return "none";
}

/** Preserve an integer on hold branches; normalize non-integer/non-finite to 0. */
function preservedInt(value: number): number {
  return Number.isSafeInteger(value) ? value : 0;
}

/** Preserve a persisted stage (Lean `Nat`); negative/non-integer normalizes to 0. */
function preservedStage(input: WaveRidingIntegerInput): number {
  return isNonNegativeSafeInteger(input.prevStage) ? input.prevStage : 0;
}

/**
 * One deterministic integer wave-riding exit step.
 *
 * Precedence: security breach (always exits) → invalid config/state (hold with
 * prior state unchanged) → hard stop → wave trailing floor → stagnant time stop
 * → hold.
 */
export function stepWaveRidingExitInteger(input: WaveRidingIntegerInput): WaveRidingIntegerResult {
  const securityBreach = input.securityBreach === true;
  const prevArmed = input.prevArmed === true;
  if (securityBreach) {
    return exitResult(
      "security-breach",
      preservedInt(input.prevPeakBps),
      preservedStage(input),
      preservedInt(input.prevFloorBps),
      prevArmed,
    );
  }
  if (!isValidConfig(input) || !isValidState(input)) {
    return holdResult(
      "invalid-config",
      preservedInt(input.prevPeakBps),
      preservedStage(input),
      preservedInt(input.prevFloorBps),
      prevArmed,
    );
  }
  const state = advanceState(input, prevArmed);
  const reason = exitReasonFor(input, state);
  if (reason === "none") {
    return holdResult("none", state.peakBps, state.stage, state.floorBps, state.armed);
  }
  return exitResult(reason, state.peakBps, state.stage, state.floorBps, state.armed);
}
