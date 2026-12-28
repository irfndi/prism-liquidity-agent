/**
 * Frozen synchronous TA-exhaustion replay oracle.
 *
 * The production live path dispatches the `exit-ta-guards` Blood kernels
 * (`engine/blood-exit-ta-guard-kernels.ts`) and carries no TypeScript twin.
 * This module keeps the retired float predicates for the synchronous offline
 * replay/backtest (`engine/cycle/decide-pool.ts`) and for the frozen
 * fixture/parity oracles; it is never imported by the live exit path.
 */
import {
  TA_EXHAUSTION_DEFAULT_POLICY,
  type TaExhaustionLabel,
  type TaExhaustionNetPnlInput,
  type TaExhaustionPolicy,
  type TaExhaustionSignals,
  taExhaustionProjectionOperands,
  taExhaustionSignals,
} from "./ta-exhaustion.js";

/** Frozen host oracle for the `ta_exhausted` confluence gate. */
export function replayIsTaExhausted(
  rsiOverbought: boolean,
  aboveBbUpper: boolean,
  macdFirstGreen: boolean,
): boolean {
  return rsiOverbought && (aboveBbUpper || macdFirstGreen);
}

/** Frozen host oracle for the `ta_known`/`ta_income`/`ta_outgo`/`ta_pnl` accounting. */
export function replayTaExhaustionNetPnlUsd(input: TaExhaustionNetPnlInput): number {
  const projection = taExhaustionProjectionOperands(input);
  if (!projection.markKnown || !projection.overheadKnown || !projection.netKnown) {
    return Number.NaN;
  }
  if (!projection.pendingKnown) return Number.NaN;
  const gross =
    projection.markUsd +
    projection.feesUsd +
    projection.rewardsUsd +
    projection.pendingFeesUsd +
    projection.pendingRewardsUsd -
    projection.depositUsd -
    projection.rebalanceUsd;
  if (!Number.isFinite(gross) || !Number.isFinite(projection.closeCostsUsd)) return Number.NaN;
  return gross - projection.closeCostsUsd;
}

/** Frozen host oracle for the `ta_label` reasoning label. */
export function replayTaExhaustionLabel(netPnlUsd: number): TaExhaustionLabel {
  if (!Number.isFinite(netPnlUsd)) return 0;
  return netPnlUsd >= 0 ? 2 : 1;
}

export interface TaExhaustionVoteInput {
  readonly closes: readonly number[];
  /** Position age in ms (drives the optional minimum-hold floor). */
  readonly ageMs: number;
  readonly policy?: TaExhaustionPolicy | undefined;
}

/**
 * Frozen host oracle for the `ta_hold_ok`/`ta_rsi_trips`/`ta_exhausted` vote:
 * enabled + mature + confluence → signals; null means no vote.
 */
export function replayTaExhaustionVote(input: TaExhaustionVoteInput): TaExhaustionSignals | null {
  const policy = input.policy ?? TA_EXHAUSTION_DEFAULT_POLICY;
  if (!policy.enabled) return null;
  const minHoldMs = Number.isFinite(policy.minHoldMs) ? Math.max(policy.minHoldMs, 0) : 0;
  if (!(input.ageMs >= minHoldMs)) return null;
  const signals = taExhaustionSignals(input.closes, policy.rsiThreshold);
  if (signals === null) return null;
  if (!replayIsTaExhausted(signals.rsiOverbought, signals.aboveBbUpper, signals.macdFirstGreen)) {
    return null;
  }
  return signals;
}
