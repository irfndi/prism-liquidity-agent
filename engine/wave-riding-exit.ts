/**
 * Issue #554 Slice 1 — pure, deterministic wave-riding exit state machine.
 *
 * Zero IO: the caller feeds a pre-fetched `WaveRidingObservation` and the
 * persisted immutable `WaveRidingState`; the step returns the next action,
 * exit reason, machine-readable detail code, and immutable next state.
 *
 * State invariants:
 *   - `peakPnlBps` never decreases;
 *   - `waveArmed` latches true once `pnlBps >= armProfitBps`;
 *   - `floorBps` ratchets monotonically ONLY once `peakPnlBps > 0` or
 *     `waveArmed` (a losing tick before the wave arms leaves the floor at
 *     `-hardLossCapBps`): `floorBps = max(prevFloorBps, peakPnlBps -
 *     trailGivebackBps)`, with `trailGivebackBps` tightening from
 *     `softGivebackBps` to `tightGivebackBps` once `peakPnlBps >=
 *     surgeProfitBps`.
 *
 * Hard-exit sovereignty (fixed priority order):
 *   1. `EXIT:hard-loss-cap`     pnlBps <= -hardLossCapBps (never overridden)
 *   2. `EXIT:wave-exhaustion`   armed or stalling, after minHoldMs, flowRatio
 *                               below floor OR volume decay at/above breach
 *   3. `EXIT:wave-trailing-floor` armed and pnlBps <= ratcheted floorBps
 *   4. `EXIT:max-hold`          holdMs >= maxHoldMs
 *   5. `HOLD`                   with the updated immutable state
 *
 * Fail-closed contract: a non-finite / non-positive price, invalid deposit,
 * non-finite PnL or timestamp, malformed state, or invalid config returns
 * `status: "hold-unknown"` with the PRIOR state unchanged and an explicit
 * `detailCode` naming the refusal — `peakPnlBps` is never corrupted and
 * `floorBps` is never lowered.
 *
 * Production wiring lives in `engine/cycle/wave-riding-exit-gate.ts`, behind
 * the opt-in `WAVE_RIDING_EXIT_ENABLED` flag; per-position state persistence
 * and metadata cleanup on close live there.
 */

export type WaveRidingAction = "HOLD" | "EXIT";

export type WaveRidingExitReason =
  | "EXIT:hard-loss-cap"
  | "EXIT:wave-exhaustion"
  | "EXIT:wave-trailing-floor"
  | "EXIT:max-hold";

export type WaveRidingStepStatus = "ok" | "hold-unknown";

export type WaveRidingDetailCode =
  | "ok"
  | "hard-loss-cap"
  | "wave-exhaustion"
  | "wave-trailing-floor"
  | "max-hold"
  | "invalid-config"
  | "invalid-state"
  | "invalid-observation"
  | "invalid-price"
  | "invalid-deposit"
  | "invalid-pnl"
  | "invalid-timestamp"
  | "time-before-open";

export interface WaveRidingConfig {
  /** Positive loss-cap magnitude in bps (1..10_000; 1200 = -12%). */
  readonly hardLossCapBps: number;
  /** Profit bps at which the wave arms (1500 = +15%). */
  readonly armProfitBps: number;
  /** Peak profit bps at which the trailing giveback tightens (3000 = +30%). */
  readonly surgeProfitBps: number;
  /** Giveback bps before the surge threshold (1000 = 10 percentage points). */
  readonly softGivebackBps: number;
  /** Giveback bps at/after the surge threshold (500 = 5 percentage points). */
  readonly tightGivebackBps: number;
  /** Buy/sell flow ratio floor for the wave-exhaustion exit. */
  readonly minFlowRatio: number;
  /** Volume-decay breach in bps (0..10_000; 7000 = 70% decay from peak). */
  readonly exhaustionVolumeDecayBps: number;
  /** Minimum hold (ms) before wave-exhaustion can fire. */
  readonly minHoldMs: number;
  /** Maximum hold timeout (ms). */
  readonly maxHoldMs: number;
}

export const DEFAULT_WAVE_RIDING_CONFIG: WaveRidingConfig = Object.freeze({
  hardLossCapBps: 1_200,
  armProfitBps: 1_500,
  surgeProfitBps: 3_000,
  softGivebackBps: 1_000,
  tightGivebackBps: 500,
  minFlowRatio: 0.35,
  exhaustionVolumeDecayBps: 7_000,
  minHoldMs: 5 * 60_000,
  maxHoldMs: 4 * 60 * 60_000,
});

export interface WaveRidingState {
  /** Highest observed pnlBps (monotonic). */
  readonly peakPnlBps: number;
  /** Monotonically ratcheting trailing profit floor in bps. */
  readonly floorBps: number;
  /** Latches true once pnlBps reaches armProfitBps. */
  readonly waveArmed: boolean;
  /** Position open timestamp (ms). */
  readonly openedAtMs: number;
}

export interface WaveRidingObservation {
  /**
   * Current mark price in USD. Optional; when provided (not null/undefined)
   * it must be finite and > 0, else the step returns `invalid-price`.
   */
  readonly priceUsd?: number | null | undefined;
  /**
   * Cost basis (deposit) in USD. Optional when `pnlBps` is supplied, required
   * to derive PnL from `currentValueUsd`. When provided (not null/undefined)
   * it must be finite and > 0, else the step returns `invalid-deposit`.
   */
  readonly depositedUsd?: number | null | undefined;
  /**
   * Explicit position PnL in bps (10000 = +100%). Optional when
   * `currentValueUsd` + `depositedUsd` are supplied; when provided it must be
   * finite and rounds to a safe integer, else the step returns `invalid-pnl`.
   * Takes precedence over `currentValueUsd`.
   */
  readonly pnlBps?: number | null | undefined;
  /**
   * Current position value in USD. Optional; with `depositedUsd` derives
   * `pnlBps = Math.round(((currentValueUsd - depositedUsd) / depositedUsd) *
   * 10_000)`. `currentValueUsd === 0` with `depositedUsd > 0` yields
   * `-10_000` so a total rug still triggers `EXIT:hard-loss-cap`. When
   * provided (not null/undefined) it must be finite and >= 0, else the step
   * returns `invalid-pnl`.
   */
  readonly currentValueUsd?: number | null | undefined;
  /** Wall-clock observation timestamp (ms). */
  readonly nowMs: number | null | undefined;
  /** Optional buy/sell flow ratio; unknown values are ignored. */
  readonly flowRatio?: number | null | undefined;
  /** Optional volume decay in bps; unknown values are ignored. */
  readonly volumeDecayBps?: number | null | undefined;
}

export interface WaveRidingStepResult {
  readonly action: WaveRidingAction;
  readonly status: WaveRidingStepStatus;
  readonly exitReason: WaveRidingExitReason | null;
  readonly state: WaveRidingState;
  /** Machine-readable outcome/refusal code paired with `reasoning`. */
  readonly detailCode: WaveRidingDetailCode;
  readonly reasoning: string | null;
}

/**
 * Fresh state at position open: peak 0, unarmed, floor at the loss cap.
 * Throws a `RangeError` when `config` fails `isValidConfig` or `openedAtMs`
 * is not a finite timestamp — never silently substitutes defaults.
 */
export function createWaveRidingState(
  openedAtMs: number,
  config: WaveRidingConfig = DEFAULT_WAVE_RIDING_CONFIG,
): WaveRidingState {
  if (!isValidConfig(config)) {
    throw new RangeError(
      `[wave-riding] invalid config: ${validateConfig(config) ?? "unknown error"}`,
    );
  }
  if (!Number.isFinite(openedAtMs)) {
    throw new RangeError(
      `[wave-riding] invalid openedAtMs: ${String(openedAtMs)} (must be a finite timestamp in ms)`,
    );
  }
  return {
    peakPnlBps: 0,
    floorBps: -config.hardLossCapBps,
    waveArmed: false,
    openedAtMs,
  };
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function isNonNegativeFinite(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

function isSafeIntegerAtLeast(value: number, min: number): boolean {
  return Number.isSafeInteger(value) && value >= min;
}

function isSafeIntegerInRange(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

interface ValidatedWaveRidingObservation {
  readonly nowMs: number;
  readonly pnlBps: number;
}

type ObservationValidation =
  | { readonly ok: true; readonly value: ValidatedWaveRidingObservation }
  | { readonly ok: false; readonly detailCode: WaveRidingDetailCode };

type PnlResolution =
  | { readonly ok: true; readonly pnlBps: number }
  | { readonly ok: false; readonly detailCode: WaveRidingDetailCode };

function invalidObservation(detailCode: WaveRidingDetailCode): ObservationValidation {
  return { ok: false, detailCode };
}

function validateProfitBpsConfig(config: WaveRidingConfig): string | null {
  if (!isSafeIntegerInRange(config.hardLossCapBps, 1, 10_000)) {
    return `hardLossCapBps must be a safe integer in 1..10000 (got ${String(config.hardLossCapBps)})`;
  }
  if (!isSafeIntegerAtLeast(config.armProfitBps, 0)) {
    return `armProfitBps must be a non-negative safe integer (got ${String(config.armProfitBps)})`;
  }
  if (!isSafeIntegerAtLeast(config.surgeProfitBps, config.armProfitBps)) {
    return `surgeProfitBps must be a safe integer >= armProfitBps (got ${String(config.surgeProfitBps)})`;
  }
  if (!isSafeIntegerAtLeast(config.softGivebackBps, 1)) {
    return `softGivebackBps must be a positive safe integer (got ${String(config.softGivebackBps)})`;
  }
  if (!isSafeIntegerAtLeast(config.tightGivebackBps, 1)) {
    return `tightGivebackBps must be a positive safe integer (got ${String(config.tightGivebackBps)})`;
  }
  if (config.tightGivebackBps > config.softGivebackBps) {
    return `tightGivebackBps (${config.tightGivebackBps}) must be <= softGivebackBps (${config.softGivebackBps})`;
  }
  return null;
}

function validateFlowConfig(config: WaveRidingConfig): string | null {
  if (!isNonNegativeFinite(config.minFlowRatio)) {
    return `minFlowRatio must be a finite non-negative number (got ${String(config.minFlowRatio)})`;
  }
  if (!isSafeIntegerInRange(config.exhaustionVolumeDecayBps, 0, 10_000)) {
    return `exhaustionVolumeDecayBps must be a safe integer in 0..10000 (got ${String(config.exhaustionVolumeDecayBps)})`;
  }
  return null;
}

function validateTimingConfig(config: WaveRidingConfig): string | null {
  if (!isSafeIntegerAtLeast(config.minHoldMs, 0)) {
    return `minHoldMs must be a non-negative safe integer (got ${String(config.minHoldMs)})`;
  }
  if (!isSafeIntegerAtLeast(config.maxHoldMs, config.minHoldMs)) {
    return `maxHoldMs must be a safe integer >= minHoldMs (got ${String(config.maxHoldMs)})`;
  }
  return null;
}

/** Returns a descriptive error for the first invalid config field, else null. */
function validateConfig(config: WaveRidingConfig): string | null {
  return (
    validateProfitBpsConfig(config) ?? validateFlowConfig(config) ?? validateTimingConfig(config)
  );
}

function isValidConfig(config: WaveRidingConfig): boolean {
  return validateConfig(config) === null;
}

function isValidState(state: WaveRidingState): boolean {
  return (
    Number.isFinite(state.peakPnlBps) &&
    Number.isFinite(state.floorBps) &&
    Number.isFinite(state.openedAtMs) &&
    state.floorBps <= state.peakPnlBps
  );
}

function validateProvidedObservationValues(
  observation: WaveRidingObservation,
): WaveRidingDetailCode | null {
  if (isPresent(observation.priceUsd) && !isPositiveFinite(observation.priceUsd)) {
    return "invalid-price";
  }
  if (isPresent(observation.depositedUsd) && !isPositiveFinite(observation.depositedUsd)) {
    return "invalid-deposit";
  }
  if (isPresent(observation.currentValueUsd) && !isNonNegativeFinite(observation.currentValueUsd)) {
    return "invalid-pnl";
  }
  return null;
}

function resolvePnlBps(observation: WaveRidingObservation): PnlResolution {
  if (isPresent(observation.pnlBps)) {
    if (!isFiniteNumber(observation.pnlBps)) return { ok: false, detailCode: "invalid-pnl" };
    return { ok: true, pnlBps: Math.round(observation.pnlBps) };
  }
  if (!isPresent(observation.currentValueUsd)) {
    return { ok: false, detailCode: "invalid-observation" };
  }
  if (!isPresent(observation.depositedUsd)) {
    return { ok: false, detailCode: "invalid-deposit" };
  }
  const currentValueUsd = observation.currentValueUsd;
  const depositedUsd = observation.depositedUsd;
  if (currentValueUsd === 0) return { ok: true, pnlBps: -10_000 };
  const rawPnlBps = ((currentValueUsd - depositedUsd) / depositedUsd) * 10_000;
  return { ok: true, pnlBps: Math.round(rawPnlBps) };
}

function validateObservation(
  observation: WaveRidingObservation,
  openedAtMs: number,
): ObservationValidation {
  if (!isFiniteNumber(observation.nowMs)) return invalidObservation("invalid-timestamp");
  const valueError = validateProvidedObservationValues(observation);
  if (valueError !== null) return invalidObservation(valueError);
  const pnl = resolvePnlBps(observation);
  if (!pnl.ok) return invalidObservation(pnl.detailCode);
  if (!Number.isSafeInteger(pnl.pnlBps)) return invalidObservation("invalid-pnl");
  if (observation.nowMs < openedAtMs) return invalidObservation("time-before-open");
  return { ok: true, value: { nowMs: observation.nowMs, pnlBps: pnl.pnlBps } };
}

function observationFailureDetail(detailCode: WaveRidingDetailCode): string {
  switch (detailCode) {
    case "invalid-price":
      return "invalid observation — priceUsd must be finite and > 0";
    case "invalid-deposit":
      return "invalid observation — depositedUsd must be finite and > 0";
    case "invalid-pnl":
      return "invalid observation — pnl must resolve to a safe integer";
    case "invalid-timestamp":
      return "invalid observation — nowMs must be finite";
    case "time-before-open":
      return "invalid observation — nowMs precedes openedAtMs";
    case "invalid-observation":
      return "invalid observation — missing pnlBps or currentValueUsd+depositedUsd";
    default:
      return "invalid observation";
  }
}

function holdUnknown(
  state: WaveRidingState,
  detailCode: WaveRidingDetailCode,
  detail: string,
): WaveRidingStepResult {
  return {
    action: "HOLD",
    status: "hold-unknown",
    exitReason: null,
    state,
    detailCode,
    reasoning: `[wave-riding] hold-unknown — ${detail}`,
  };
}

function trailGivebackBps(peakPnlBps: number, config: WaveRidingConfig): number {
  return peakPnlBps >= config.surgeProfitBps ? config.tightGivebackBps : config.softGivebackBps;
}

function advanceState(
  state: WaveRidingState,
  pnlBps: number,
  config: WaveRidingConfig,
): WaveRidingState {
  const peakPnlBps = Math.max(state.peakPnlBps, pnlBps);
  const waveArmed = state.waveArmed || pnlBps >= config.armProfitBps;
  const shouldRatchetFloor = waveArmed || peakPnlBps > 0;
  const candidateFloor = peakPnlBps - trailGivebackBps(peakPnlBps, config);
  const floorBps = shouldRatchetFloor ? Math.max(state.floorBps, candidateFloor) : state.floorBps;
  return { peakPnlBps, floorBps, waveArmed, openedAtMs: state.openedAtMs };
}

function isFlowBreach(flowRatio: number | null | undefined, config: WaveRidingConfig): boolean {
  return isFiniteNumber(flowRatio) && flowRatio >= 0 && flowRatio < config.minFlowRatio;
}

function isVolumeDecayBreach(
  volumeDecayBps: number | null | undefined,
  config: WaveRidingConfig,
): boolean {
  return (
    isFiniteNumber(volumeDecayBps) &&
    volumeDecayBps >= 0 &&
    volumeDecayBps >= config.exhaustionVolumeDecayBps
  );
}

function isExhausted(
  observation: WaveRidingObservation,
  holdMs: number,
  armedOrStalling: boolean,
  config: WaveRidingConfig,
): boolean {
  if (!armedOrStalling) return false;
  if (holdMs < config.minHoldMs) return false;
  return (
    isFlowBreach(observation.flowRatio, config) ||
    isVolumeDecayBreach(observation.volumeDecayBps, config)
  );
}

const EXIT_DETAIL_CODES: Record<WaveRidingExitReason, WaveRidingDetailCode> = {
  "EXIT:hard-loss-cap": "hard-loss-cap",
  "EXIT:wave-exhaustion": "wave-exhaustion",
  "EXIT:wave-trailing-floor": "wave-trailing-floor",
  "EXIT:max-hold": "max-hold",
};

function exitResult(
  exitReason: WaveRidingExitReason,
  state: WaveRidingState,
  detail: string,
): WaveRidingStepResult {
  return {
    action: "EXIT",
    status: "ok",
    exitReason,
    state,
    detailCode: EXIT_DETAIL_CODES[exitReason],
    reasoning: `[wave-riding] ${exitReason} — ${detail}`,
  };
}

function exhaustionDetail(
  observation: WaveRidingObservation,
  holdMs: number,
  config: WaveRidingConfig,
): string {
  const parts: string[] = [];
  const flowRatio = observation.flowRatio;
  if (isFlowBreach(flowRatio, config) && isFiniteNumber(flowRatio)) {
    parts.push(`flow ${flowRatio.toFixed(2)} < ${config.minFlowRatio}`);
  }
  const volumeDecayBps = observation.volumeDecayBps;
  if (isVolumeDecayBreach(volumeDecayBps, config) && isFiniteNumber(volumeDecayBps)) {
    parts.push(`volume decay ${volumeDecayBps}bps >= ${config.exhaustionVolumeDecayBps}bps`);
  }
  parts.push(`hold ${Math.floor(holdMs / 60_000)}m >= ${Math.floor(config.minHoldMs / 60_000)}m`);
  return parts.join(", ");
}

function exitVerdict(
  nextState: WaveRidingState,
  observation: WaveRidingObservation,
  validated: ValidatedWaveRidingObservation,
  config: WaveRidingConfig,
): WaveRidingStepResult | null {
  const { pnlBps, nowMs } = validated;
  const holdMs = nowMs - nextState.openedAtMs;

  if (pnlBps <= -config.hardLossCapBps) {
    return exitResult(
      "EXIT:hard-loss-cap",
      nextState,
      `pnl ${pnlBps}bps <= -${config.hardLossCapBps}bps hard loss cap`,
    );
  }
  if (isExhausted(observation, holdMs, nextState.waveArmed || pnlBps <= 0, config)) {
    return exitResult(
      "EXIT:wave-exhaustion",
      nextState,
      exhaustionDetail(observation, holdMs, config),
    );
  }
  if (nextState.waveArmed && pnlBps <= nextState.floorBps) {
    return exitResult(
      "EXIT:wave-trailing-floor",
      nextState,
      `pnl ${pnlBps}bps <= ratcheted floor ${nextState.floorBps}bps (peak ${nextState.peakPnlBps}bps)`,
    );
  }
  if (holdMs >= config.maxHoldMs) {
    return exitResult(
      "EXIT:max-hold",
      nextState,
      `hold ${Math.floor(holdMs / 60_000)}m >= max hold ${Math.floor(config.maxHoldMs / 60_000)}m`,
    );
  }
  return null;
}

/**
 * One deterministic wave-riding step. Pure and fail-closed: invalid config,
 * state, or observation returns `hold-unknown` with the prior state unchanged
 * and a machine-readable `detailCode`.
 */
export function stepWaveRidingExit(
  state: WaveRidingState,
  observation: WaveRidingObservation,
  config: WaveRidingConfig = DEFAULT_WAVE_RIDING_CONFIG,
): WaveRidingStepResult {
  if (!isValidConfig(config)) {
    return holdUnknown(
      state,
      "invalid-config",
      `invalid config — ${validateConfig(config) ?? "unknown error"}`,
    );
  }
  if (!isValidState(state)) return holdUnknown(state, "invalid-state", "invalid state");
  const validated = validateObservation(observation, state.openedAtMs);
  if (!validated.ok) {
    return holdUnknown(state, validated.detailCode, observationFailureDetail(validated.detailCode));
  }

  const nextState = advanceState(state, validated.value.pnlBps, config);
  const exit = exitVerdict(nextState, observation, validated.value, config);
  if (exit !== null) return exit;

  return {
    action: "HOLD",
    status: "ok",
    exitReason: null,
    state: nextState,
    detailCode: "ok",
    reasoning: null,
  };
}
