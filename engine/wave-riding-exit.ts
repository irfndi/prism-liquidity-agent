/**
 * Issue #554 Slice 1 — pure, deterministic wave-riding exit state machine.
 *
 * Zero IO: the caller feeds a pre-fetched `WaveRidingObservation` and the
 * persisted immutable `WaveRidingState`; the step returns the next action,
 * exit reason, and immutable next state.
 *
 * State invariants:
 *   - `peakPnlBps` never decreases;
 *   - `waveArmed` latches true once `pnlBps >= armProfitBps`;
 *   - `floorBps` ratchets monotonically: `floorBps = max(prevFloorBps,
 *     peakPnlBps - trailGivebackBps)`, with `trailGivebackBps` tightening from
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
 * `status: "hold-unknown"` with the PRIOR state unchanged — `peakPnlBps` is
 * never corrupted and `floorBps` is never lowered.
 *
 * This module has no production consumer yet (standalone parity/test
 * surface; see `scripts/check-unused-exports.ts` SURFACE_EXCLUSIONS).
 */

type WaveRidingAction = "HOLD" | "EXIT";

type WaveRidingExitReason =
  | "EXIT:hard-loss-cap"
  | "EXIT:wave-exhaustion"
  | "EXIT:wave-trailing-floor"
  | "EXIT:max-hold";

type WaveRidingStepStatus = "ok" | "hold-unknown";

export interface WaveRidingConfig {
  /** Positive loss-cap magnitude in bps (1200 = -12%). */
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
  /** Volume-decay breach in bps (7000 = 70% decay from peak). */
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
  /** Current mark price in USD; non-finite or <= 0 is invalid. */
  readonly priceUsd: number | null | undefined;
  /** Cost basis (deposit) in USD; non-finite or <= 0 is invalid. */
  readonly depositedUsd: number | null | undefined;
  /** Position PnL in bps (10000 = +100%); non-finite is invalid. */
  readonly pnlBps: number | null | undefined;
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
  readonly reasoning: string | null;
}

/** Fresh state at position open: peak 0, unarmed, floor at the loss cap. */
export function createWaveRidingState(
  openedAtMs: number,
  config: WaveRidingConfig = DEFAULT_WAVE_RIDING_CONFIG,
): WaveRidingState {
  const cap =
    Number.isFinite(config.hardLossCapBps) && config.hardLossCapBps > 0
      ? Math.abs(Math.round(config.hardLossCapBps))
      : Math.abs(DEFAULT_WAVE_RIDING_CONFIG.hardLossCapBps);
  return {
    peakPnlBps: 0,
    floorBps: -cap,
    waveArmed: false,
    openedAtMs,
  };
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value > 0;
}

interface ValidatedWaveRidingObservation {
  readonly nowMs: number;
  readonly pnlBps: number;
}

function isValidConfig(config: WaveRidingConfig): boolean {
  const values = [
    config.hardLossCapBps,
    config.armProfitBps,
    config.surgeProfitBps,
    config.softGivebackBps,
    config.tightGivebackBps,
    config.minFlowRatio,
    config.exhaustionVolumeDecayBps,
    config.minHoldMs,
    config.maxHoldMs,
  ];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return false;
  if (config.hardLossCapBps <= 0) return false;
  if (config.softGivebackBps <= 0 || config.tightGivebackBps <= 0) return false;
  if (config.tightGivebackBps > config.softGivebackBps) return false;
  if (config.surgeProfitBps < config.armProfitBps) return false;
  if (config.exhaustionVolumeDecayBps > 10_000) return false;
  return config.maxHoldMs >= config.minHoldMs;
}

function isValidState(state: WaveRidingState): boolean {
  return (
    Number.isFinite(state.peakPnlBps) &&
    Number.isFinite(state.floorBps) &&
    Number.isFinite(state.openedAtMs) &&
    state.floorBps <= state.peakPnlBps
  );
}

function validateObservation(
  observation: WaveRidingObservation,
  openedAtMs: number,
): ValidatedWaveRidingObservation | null {
  if (!isFiniteNumber(observation.nowMs)) return null;
  if (!isPositiveFinite(observation.priceUsd)) return null;
  if (!isPositiveFinite(observation.depositedUsd)) return null;
  if (!isFiniteNumber(observation.pnlBps)) return null;
  const pnlBps = Math.round(observation.pnlBps);
  if (!Number.isSafeInteger(pnlBps)) return null;
  if (observation.nowMs < openedAtMs) return null;
  return { nowMs: observation.nowMs, pnlBps };
}

function holdUnknown(state: WaveRidingState, detail: string): WaveRidingStepResult {
  return {
    action: "HOLD",
    status: "hold-unknown",
    exitReason: null,
    state,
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
  const candidateFloor = peakPnlBps - trailGivebackBps(peakPnlBps, config);
  const floorBps = Math.max(state.floorBps, candidateFloor);
  return { peakPnlBps, floorBps, waveArmed, openedAtMs: state.openedAtMs };
}

function isExhausted(
  observation: WaveRidingObservation,
  holdMs: number,
  armedOrStalling: boolean,
  config: WaveRidingConfig,
): boolean {
  if (!armedOrStalling) return false;
  if (holdMs < config.minHoldMs) return false;
  const flowBreach =
    isFiniteNumber(observation.flowRatio) &&
    observation.flowRatio >= 0 &&
    observation.flowRatio < config.minFlowRatio;
  const decayBreach =
    isFiniteNumber(observation.volumeDecayBps) &&
    observation.volumeDecayBps >= 0 &&
    observation.volumeDecayBps >= config.exhaustionVolumeDecayBps;
  return flowBreach || decayBreach;
}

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
    reasoning: `[wave-riding] ${exitReason} — ${detail}`,
  };
}

function exhaustionDetail(
  observation: WaveRidingObservation,
  holdMs: number,
  config: WaveRidingConfig,
): string {
  const parts: string[] = [];
  if (isFiniteNumber(observation.flowRatio)) {
    parts.push(`flow ${observation.flowRatio.toFixed(2)} < ${config.minFlowRatio}`);
  }
  if (isFiniteNumber(observation.volumeDecayBps)) {
    parts.push(
      `volume decay ${observation.volumeDecayBps}bps >= ${config.exhaustionVolumeDecayBps}bps`,
    );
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
 * state, or observation returns `hold-unknown` with the prior state unchanged.
 */
export function stepWaveRidingExit(
  state: WaveRidingState,
  observation: WaveRidingObservation,
  config: WaveRidingConfig = DEFAULT_WAVE_RIDING_CONFIG,
): WaveRidingStepResult {
  if (!isValidConfig(config)) return holdUnknown(state, "invalid config");
  if (!isValidState(state)) return holdUnknown(state, "invalid state");
  const validated = validateObservation(observation, state.openedAtMs);
  if (validated === null) return holdUnknown(state, "invalid observation");

  const nextState = advanceState(state, validated.pnlBps, config);
  const exit = exitVerdict(nextState, observation, validated, config);
  if (exit !== null) return exit;

  return {
    action: "HOLD",
    status: "ok",
    exitReason: null,
    state: nextState,
    reasoning: null,
  };
}
