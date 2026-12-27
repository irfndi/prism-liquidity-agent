/**
 * Repeated-tremor bounce-exit (`[tremor-exit]`).
 *
 * Live forensics (HELP-SOL, 2026-12): three −7.5%…−8% flash-dump tremors over
 * 15 minutes, a bounce to −2% (where the slow 5-minute scan logged HOLD), then
 * a −2% → −13% cliff inside 2 minutes. The slow scan only saw the bounce; the
 * tremor structure had been forgotten. This module remembers the dip sequence
 * in integer basis points with wall-clock timestamps so the same decision can
 * be ported to Lean/Blood exactly:
 *
 *   - a single prolonged dip counts as ONE tremor (`inDip` hysteresis);
 *   - a severe single dip (`≤ dropBps × 1.5`) arms immediately;
 *   - once armed, a bounce back to `bounceExitBps` (default −2.5%) exits with
 *     reason `"bounce"` — before the final cliff;
 *   - a re-break after recovery (or a third dip) exits with reason `"rebreak"`.
 *
 * Pure integer basis points (`pnlBps = Math.round(pnlPct * 10_000)`) and
 * explicit `nowMs` make this module deterministic and portable.
 */

import { setBoundedMap } from "./bounded-collections.js";

/** Default number of tremor dips required to arm (0 disables the gate). */
export const DEFAULT_TREMOR_EXIT_MIN_DROPS = 2;
/** Default drop floor that counts as a tremor: −5.0%. */
export const DEFAULT_TREMOR_EXIT_DROP_PCT = 0.05;
/** Default recovery ceiling that fires the armed bounce exit: −2.5%. */
export const DEFAULT_TREMOR_EXIT_BOUNCE_PCT = 0.025;
/** Tremor observation window: 45 minutes. */
export const TREMOR_EXIT_WINDOW_MS = 45 * 60_000;

const MAX_TRACKED_TREMOR_POSITIONS = 1024;

export interface TremorExitConfig {
  /** Number of fresh tremor crossings required to arm; 0 disables. */
  readonly minDrops: number;
  /** Drop floor as a positive fraction (e.g. 0.05 = −5.0%). */
  readonly dropPct: number;
  /** Bounce ceiling as a positive fraction (e.g. 0.025 = −2.5%). */
  readonly bouncePct: number;
}

export interface TremorPositionState {
  /** Fresh tremor-crossing timestamps (ms), pruned to the rolling window. */
  readonly tremorTimestampsMs: readonly number[];
  /** True while price sits at/below the drop floor inside one prolonged dip. */
  readonly inDip: boolean;
  /** Latest severe single-dip timestamp within the window, or null. */
  readonly severeHitAtMs: number | null;
  /** True once an armed position has recovered to `rearmBps` or better. */
  readonly hasRecoveredSinceArm: boolean;
}

type TremorExitReason = "bounce" | "rebreak";

export interface TremorExitVerdict {
  readonly exit: boolean;
  readonly reason: TremorExitReason | null;
  readonly valid: boolean;
  readonly pnlBps: number | null;
  readonly tremorCount: number;
  readonly armed: boolean;
  /** Next state to persist; unchanged when input is invalid (fail-closed). */
  readonly state: TremorPositionState;
  /** `[tremor-exit] ...` reasoning when `exit` is true, else null. */
  readonly reasoning: string | null;
}

export interface TremorStepInput {
  readonly state: TremorPositionState | null | undefined;
  readonly pnlPct: number;
  readonly nowMs: number;
  readonly config: TremorExitConfig;
}

const EMPTY_STATE: TremorPositionState = {
  tremorTimestampsMs: [],
  inDip: false,
  severeHitAtMs: null,
  hasRecoveredSinceArm: false,
};

function finiteOrDefault(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function normalizeTremorExitConfig(config: TremorExitConfig): {
  readonly minDrops: number;
  readonly dropBps: number;
  readonly severeDropBps: number;
  readonly rearmBps: number;
  readonly bounceExitBps: number;
  readonly rebreakBps: number;
} | null {
  if (!Number.isFinite(config.minDrops) || config.minDrops <= 0) return null;
  const minDrops = Math.min(Math.floor(config.minDrops), 10);
  if (minDrops <= 0) return null;
  const dropPct = clamp(finiteOrDefault(config.dropPct, DEFAULT_TREMOR_EXIT_DROP_PCT), 0.01, 0.25);
  const bouncePct = clamp(
    finiteOrDefault(config.bouncePct, DEFAULT_TREMOR_EXIT_BOUNCE_PCT),
    0,
    0.15,
  );
  const dropBps = -Math.round(dropPct * 10_000);
  return {
    minDrops,
    dropBps,
    severeDropBps: Math.round(dropBps * 1.5),
    rearmBps: dropBps + 150,
    bounceExitBps: -Math.round(bouncePct * 10_000),
    rebreakBps: Math.round(dropBps * 1.2),
  };
}

function tremorReasoning(input: {
  readonly reason: TremorExitReason;
  readonly pnlBps: number;
  readonly tremorCount: number;
  readonly severeFresh: boolean;
  readonly dropBps: number;
  readonly bounceExitBps: number;
  readonly rebreakBps: number;
}): string {
  const pnlPct = (input.pnlBps / 100).toFixed(2);
  const detail =
    input.reason === "bounce"
      ? `recovered to ${pnlPct}% ≥ ${(input.bounceExitBps / 100).toFixed(2)}% after ${input.tremorCount} tremor(s)${input.severeFresh ? " (severe dip)" : ""} within ${TREMOR_EXIT_WINDOW_MS / 60_000}m (drop floor ${(input.dropBps / 100).toFixed(2)}%)`
      : `re-broke to ${pnlPct}% ≤ ${(input.rebreakBps / 100).toFixed(2)}% after ${input.tremorCount} tremor(s)${input.severeFresh ? " (severe dip)" : ""} within ${TREMOR_EXIT_WINDOW_MS / 60_000}m`;
  return `[tremor-exit] ${input.reason} exit — ${detail}`;
}

function pruneTremorState(prior: TremorPositionState, nowMs: number) {
  const timestamps = prior.tremorTimestampsMs.filter(
    (timestampMs) => Number.isFinite(timestampMs) && nowMs - timestampMs <= TREMOR_EXIT_WINDOW_MS,
  );
  const severeHitAtMs =
    prior.severeHitAtMs !== null &&
    Number.isFinite(prior.severeHitAtMs) &&
    nowMs - prior.severeHitAtMs <= TREMOR_EXIT_WINDOW_MS
      ? prior.severeHitAtMs
      : null;
  return { timestamps, severeHitAtMs };
}

function advanceTremorState(
  prior: TremorPositionState,
  pnlBps: number,
  nowMs: number,
  config: NonNullable<ReturnType<typeof normalizeTremorExitConfig>>,
) {
  const { timestamps, severeHitAtMs: priorSevereHitAtMs } = pruneTremorState(prior, nowMs);
  let inDip = prior.inDip;
  let severeHitAtMs = priorSevereHitAtMs;
  // A severe single dip arms immediately and refreshes the severe anchor.
  if (pnlBps <= config.severeDropBps) severeHitAtMs = nowMs;
  // Hysteresis: recovery to rearmBps clears the dip; only a fresh crossing
  // at/below dropBps counts as another tremor (a prolonged dip counts once).
  if (pnlBps >= config.rearmBps) {
    inDip = false;
  } else if (pnlBps <= config.dropBps && !inDip) {
    timestamps.push(nowMs);
    inDip = true;
  }
  const tremorCount = timestamps.length;
  const severeFresh = severeHitAtMs !== null && nowMs - severeHitAtMs <= TREMOR_EXIT_WINDOW_MS;
  const armed = tremorCount >= config.minDrops || severeFresh;
  let hasRecoveredSinceArm = prior.hasRecoveredSinceArm;
  if (!armed) hasRecoveredSinceArm = false;
  else if (pnlBps >= config.rearmBps) hasRecoveredSinceArm = true;
  return {
    state: { tremorTimestampsMs: timestamps, inDip, severeHitAtMs, hasRecoveredSinceArm },
    tremorCount,
    severeFresh,
    armed,
  };
}

function tremorExitReason(
  armed: boolean,
  pnlBps: number,
  tremorCount: number,
  hasRecoveredSinceArm: boolean,
  config: NonNullable<ReturnType<typeof normalizeTremorExitConfig>>,
): TremorExitReason | null {
  if (!armed) return null;
  if (pnlBps >= config.bounceExitBps) return "bounce";
  if (
    (hasRecoveredSinceArm && pnlBps <= config.rebreakBps) ||
    (tremorCount >= config.minDrops + 1 && pnlBps <= config.dropBps)
  ) {
    return "rebreak";
  }
  return null;
}

/**
 * Pure integer-bps tremor step. Invalid `pnlPct`/`nowMs`, or a disabled
 * (`minDrops <= 0`) config, returns `exit: false` and the prior state
 * unchanged (no state corruption).
 */
export function evaluateTremorStep(input: TremorStepInput): TremorExitVerdict {
  const prior = input.state ?? EMPTY_STATE;
  if (!Number.isFinite(input.pnlPct) || !Number.isFinite(input.nowMs)) {
    return {
      exit: false,
      reason: null,
      valid: false,
      pnlBps: null,
      tremorCount: prior.tremorTimestampsMs.length,
      armed: false,
      state: prior,
      reasoning: null,
    };
  }
  const config = normalizeTremorExitConfig(input.config);
  const pnlBps = Math.round(input.pnlPct * 10_000);
  if (config === null) {
    return {
      exit: false,
      reason: null,
      valid: false,
      pnlBps,
      tremorCount: prior.tremorTimestampsMs.length,
      armed: false,
      state: prior,
      reasoning: null,
    };
  }

  const next = advanceTremorState(prior, pnlBps, input.nowMs, config);
  const reason = tremorExitReason(
    next.armed,
    pnlBps,
    next.tremorCount,
    next.state.hasRecoveredSinceArm,
    config,
  );
  return {
    exit: reason !== null,
    reason,
    valid: true,
    pnlBps,
    tremorCount: next.tremorCount,
    armed: next.armed,
    state: next.state,
    reasoning:
      reason === null
        ? null
        : tremorReasoning({
            reason,
            pnlBps,
            tremorCount: next.tremorCount,
            severeFresh: next.severeFresh,
            dropBps: config.dropBps,
            bounceExitBps: config.bounceExitBps,
            rebreakBps: config.rebreakBps,
          }),
  };
}

/**
 * Bounded per-position tremor memory (in-process only). Mirrors
 * `FallingKnifeHysteresisTracker`: a Map capped with `setBoundedMap`.
 */
export class TremorTracker {
  private readonly states = new Map<string, TremorPositionState>();

  get(positionId: string): TremorPositionState | undefined {
    return this.states.get(positionId);
  }

  /**
   * Evaluate one observation and persist the resulting state. Invalid /
   * disabled observations never overwrite prior state (fail-closed).
   */
  evaluate(
    positionId: string,
    pnlPct: number,
    nowMs: number,
    config: TremorExitConfig,
  ): TremorExitVerdict {
    const verdict = evaluateTremorStep({
      state: this.states.get(positionId),
      pnlPct,
      nowMs,
      config,
    });
    if (verdict.valid) {
      setBoundedMap(this.states, positionId, verdict.state, MAX_TRACKED_TREMOR_POSITIONS);
    }
    return verdict;
  }

  /** Persist a verdict computed elsewhere (the Blood-wired path). */
  commit(positionId: string, verdict: TremorExitVerdict): void {
    if (verdict.valid) {
      setBoundedMap(this.states, positionId, verdict.state, MAX_TRACKED_TREMOR_POSITIONS);
    }
  }

  clear(positionId: string): void {
    this.states.delete(positionId);
  }

  /** Drop state for positions no longer tracked (closed positions). */
  prune(activePositionIds: ReadonlySet<string>): void {
    for (const positionId of this.states.keys()) {
      if (!activePositionIds.has(positionId)) this.states.delete(positionId);
    }
  }
}
