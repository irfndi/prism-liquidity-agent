/** @file Pure integer bps/ms projection of the wave-riding exit state machine.
 *
 * Mirrors `wave_riding_step` in `native/lean/PrismFormal/Kernels.lean` 1:1:
 * a four-stage TP ladder (0..3) with a ratcheting trailing floor, a hard stop
 * cap, a stagnant time stop, and a safety-sovereign post-entry security breach
 * that exits unconditionally (even on an invalid config).
 *
 * Zero IO and deterministic: every input is an explicit integer (safe integer
 * in JS) and config/state validity is checked fail-closed (invalid config holds
 * with `invalid-config` and the prior state unchanged).
 *
 * Additive Lean/Blood parity oracle — `stepWaveRidingExit` in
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

/** TP ladder stage: 0 unarmed, 1 TP1, 2 TP2, 3 TP3. */
export type WaveRidingIntegerStage = 0 | 1 | 2 | 3;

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

export interface WaveRidingIntegerResult {
  readonly action: WaveRidingIntegerAction;
  readonly actionCode: 0 | 1;
  readonly reason: WaveRidingIntegerReason;
  readonly reasonCode: 0 | 1 | 2 | 3 | 4 | 5;
  readonly nextPeakBps: number;
  readonly nextStage: WaveRidingIntegerStage;
  readonly nextFloorBps: number;
  readonly nextArmed: boolean;
}

const ACTION_CODES: Record<WaveRidingIntegerAction, 0 | 1> = {
  hold: 0,
  exit: 1,
};

const REASON_CODES: Record<WaveRidingIntegerReason, 0 | 1 | 2 | 3 | 4 | 5> = {
  none: 0,
  "security-breach": 1,
  "hard-stop": 2,
  "wave-trailing-stop": 3,
  "stagnant-time-stop": 4,
  "invalid-config": 5,
};

interface WaveRidingAdvance {
  readonly peakBps: number;
  readonly stage: WaveRidingIntegerStage;
  readonly floorBps: number;
  readonly armed: boolean;
}

function isSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value);
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function result(
  action: WaveRidingIntegerAction,
  reason: WaveRidingIntegerReason,
  nextPeakBps: number,
  nextStage: WaveRidingIntegerStage,
  nextFloorBps: number,
  nextArmed: boolean,
): WaveRidingIntegerResult {
  return Object.freeze<WaveRidingIntegerResult>({
    action,
    actionCode: ACTION_CODES[action],
    reason,
    reasonCode: REASON_CODES[reason],
    nextPeakBps,
    nextStage,
    nextFloorBps,
    nextArmed,
  });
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

function maxStage(a: WaveRidingIntegerStage, b: WaveRidingIntegerStage): WaveRidingIntegerStage {
  return a >= b ? a : b;
}

function advanceState(input: WaveRidingIntegerInput): WaveRidingAdvance {
  const reached = reachedStage(input.pnlBps, input.tp1Bps, input.tp2Bps, input.tp3Bps);
  const prevStage =
    isNonNegativeSafeInteger(input.prevStage) && input.prevStage <= 3 ? input.prevStage : 0;
  // SAFETY: the guard above narrows the persisted integer to the 0..3 ladder stage.
  const stage = maxStage(prevStage as WaveRidingIntegerStage, reached);
  const peakBps = Math.max(input.prevPeakBps, input.pnlBps);
  const armed = input.prevArmed || stage >= 1;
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
): WaveRidingIntegerReason {
  if (input.pnlBps <= -input.hardStopLossBps) return "hard-stop";
  if (state.armed && input.pnlBps <= state.floorBps) return "wave-trailing-stop";
  if (input.holdMs >= input.stagnantMs && input.pnlBps < input.stagnantMinPnlBps) {
    return "stagnant-time-stop";
  }
  return "none";
}

function preservedStage(input: WaveRidingIntegerInput): WaveRidingIntegerStage {
  // SAFETY: callers type prevStage as the persisted Stage union; the
  // security/invalid branches preserve it verbatim to match `wave_riding_step`.
  return input.prevStage as WaveRidingIntegerStage;
}

/**
 * One deterministic integer wave-riding exit step.
 *
 * Precedence: security breach (always exits) → invalid config/state (hold with
 * prior state unchanged) → hard stop → wave trailing floor → stagnant time stop
 * → hold.
 */
export function stepWaveRidingExitInteger(input: WaveRidingIntegerInput): WaveRidingIntegerResult {
  if (input.securityBreach === true) {
    return result(
      "exit",
      "security-breach",
      input.prevPeakBps,
      preservedStage(input),
      input.prevFloorBps,
      input.prevArmed,
    );
  }
  if (!isValidConfig(input) || !isValidState(input)) {
    return result(
      "hold",
      "invalid-config",
      input.prevPeakBps,
      preservedStage(input),
      input.prevFloorBps,
      input.prevArmed,
    );
  }
  const state = advanceState(input);
  const reason = exitReasonFor(input, state);
  const action: WaveRidingIntegerAction = reason === "none" ? "hold" : "exit";
  return result(action, reason, state.peakBps, state.stage, state.floorBps, state.armed);
}
