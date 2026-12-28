/**
 * Pool cooldown + consecutive-loss breaker for REPLAY (offline backtest only).
 *
 * The live engine arms a persisted pool cooldown after an exit and blocks
 * re-entry on that pool until it expires (`engine/cycle/live-pool-signals.ts` →
 * `engine/cooldown.ts`). The replay kernel had no such model at all, so a
 * cooldown or breaker change could not be measured before shipping — that is
 * why `LOSS_CAP_COOLDOWN_MS` (irfndi/prism-liquidity-agent#809) had to be
 * justified from the closed-row ledger instead of a replay.
 *
 * This module is pure and replay-only: the simulator calls `arm` on each exit
 * and `blocks` before an ENTER, and nothing here is imported by live decision
 * code. Durations come from the SAME `computeCooldownForExit` the engine uses,
 * so the two cannot drift apart.
 */
import {
  computeCooldownForExit,
  type ExitCooldownConfig,
  type ExitCooldownTrigger,
} from "../../engine/cooldown.js";
import { applyMinReentryFloor } from "../../scripts/blood/oracle-policy-guards.js";

export interface ReplayCooldownConfig extends ExitCooldownConfig {
  /** Floors every exit cooldown (live `MIN_REENTRY_COOLDOWN_MS`). */
  readonly minReentryCooldownMs: number;
  /** Consecutive priced losing closes that trip the breaker. 0 = off. */
  readonly maxConsecLosses: number;
  /** Cooldown armed by the breaker (live `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`). */
  readonly consecLossCooldownMs: number;
}

export interface ReplayCooldownState {
  /** Arm the cooldown an exit deserves; `realizedPnlUsd` feeds the breaker. */
  readonly arm: (exitTag: string, atMs: number, realizedPnlUsd: number) => void;
  /** True while the pool is on cooldown (ENTER must be skipped). */
  readonly blocks: (atMs: number) => boolean;
  /** Reason of the currently active block, or null. */
  readonly reason: (atMs: number) => string | null;
  readonly blockedUntil: () => number;
  readonly breakerTrips: () => number;
}

/**
 * Map a replay exit tag (`engine/exit-reason.ts`) to the engine's cooldown
 * trigger class. Mirrors `classifyExitCooldownTrigger` for the tags the replay
 * produces (a loss-cap exit is checked first there too; IL-dominance is an
 * out-of-range EXIT and shares the OOR trigger).
 */
export function replayCooldownTrigger(exitTag: string): ExitCooldownTrigger | null {
  if (exitTag === "position-loss-cap") return "loss-cap";
  if (exitTag === "volatility" || exitTag === "il-dominance") return "oor";
  if (exitTag === "fee-il" || exitTag === "volume-authenticity" || exitTag === "fee-decay") {
    return "low-yield";
  }
  return null;
}

/** The optional cooldown knobs a replay config may carry (all default 0). */
export interface ReplayCooldownSource {
  readonly oorCooldownMs?: number | undefined;
  readonly repeatOorCooldownMs?: number | undefined;
  readonly maxOorCooldownExits?: number | undefined;
  readonly lossCapCooldownMs?: number | undefined;
  readonly minReentryCooldownMs?: number | undefined;
  readonly consecutiveLossLimit?: number | undefined;
  readonly consecutiveLossCooldownMs?: number | undefined;
}

/**
 * Resolve the replay cooldown config from optional knobs. Every duration
 * defaults to 0 (no block) so an unconfigured replay keeps its historical
 * behaviour; fee-density scaling stays off because replay has no measured
 * fee-density series to interpolate against.
 */
export function resolveReplayCooldownConfig(cfg: ReplayCooldownSource): ReplayCooldownConfig {
  const oorCooldownMs = cfg.oorCooldownMs ?? 0;
  return {
    oorCooldownMs,
    repeatOorCooldownMs: cfg.repeatOorCooldownMs ?? oorCooldownMs,
    maxOorCooldownExits: cfg.maxOorCooldownExits ?? 3,
    feeDensityCooldowns: false,
    feeDensityCooldownMinMs: 0,
    feeDensityHighPct: 0,
    feeDensityLowPct: 0,
    lossCapCooldownMs: cfg.lossCapCooldownMs ?? 0,
    minReentryCooldownMs: cfg.minReentryCooldownMs ?? 0,
    maxConsecLosses: cfg.consecutiveLossLimit ?? 0,
    consecLossCooldownMs: cfg.consecutiveLossCooldownMs ?? 0,
  };
}

export function createReplayCooldowns(cfg: ReplayCooldownConfig): ReplayCooldownState {
  let blockedUntilMs = 0;
  let blockedReason: string | null = null;
  let consecutiveOorExits = 0;
  let consecutiveLosses = 0;
  let breakerTrips = 0;

  function armFor(durationMs: number, atMs: number, reason: string): void {
    const until = atMs + durationMs;
    // Merge by max horizon, exactly like the live `mergePoolCooldown`: a
    // shorter arm never shortens an active block.
    if (until <= blockedUntilMs) return;
    blockedUntilMs = until;
    blockedReason = reason;
  }

  function arm(exitTag: string, atMs: number, realizedPnlUsd: number): void {
    const trigger = replayCooldownTrigger(exitTag);
    const oorExitsBefore = consecutiveOorExits;
    if (trigger === "oor") consecutiveOorExits += 1;
    const triggerMs =
      trigger === null
        ? 0
        : computeCooldownForExit({
            trigger,
            consecutiveOorExits: oorExitsBefore,
            config: cfg,
            feeDensityPpmPerDay: null,
          });
    const durationMs = applyMinReentryFloor(triggerMs, cfg.minReentryCooldownMs);
    if (durationMs > 0) armFor(durationMs, atMs, trigger === null ? "re-entry buffer" : trigger);

    // Per-pool consecutive-loss breaker (live AX-X). NULL realized is not a
    // thing in replay (every close is priced), so every close counts.
    if (cfg.maxConsecLosses > 0) {
      consecutiveLosses = realizedPnlUsd < 0 ? consecutiveLosses + 1 : 0;
      if (consecutiveLosses >= cfg.maxConsecLosses) {
        breakerTrips += 1;
        armFor(cfg.consecLossCooldownMs, atMs, "consecutive-loss breaker");
      }
    }
  }

  return {
    arm,
    blocks: (atMs) => atMs < blockedUntilMs,
    reason: (atMs) => (atMs < blockedUntilMs ? blockedReason : null),
    blockedUntil: () => blockedUntilMs,
    breakerTrips: () => breakerTrips,
  };
}
