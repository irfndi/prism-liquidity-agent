/**
 * Exit cooldown duration math (pure — no Effect, no DB, no side effects).
 *
 * OOR exits keep the legacy escalation: the first few exits cool the pool for
 * `oorCooldownMs`; once `consecutiveOorExits + 1` reaches
 * `maxOorCooldownExits`, every subsequent exit uses `repeatOorCooldownMs`.
 *
 * Low-yield exits (fee/IL ratio or volume authenticity) are scaled by the
 * pool's measured fee density (`fees24hUsd / tvlUsd`, datapi only — see
 * program.ts), quantized once at the derive point to integer ppm
 * (`feeDensityPpmPerDay`, 1 ppm = 1e-6 fee/TVL per day): a high-fee-density
 * pool re-enters sooner (down to `feeDensityCooldownMinMs`), a thin pool
 * stays cooled down for the full static `oorCooldownMs`. Density at/above
 * `feeDensityHighPct` → the floor; at/below `feeDensityLowPct` → the static
 * duration; between → linear interpolation in integer arithmetic (BigInt
 * cross-multiplication, floor — the Lean `cooldown_low_yield_ms` kernel),
 * clamped to the two durations. The band thresholds share the ppm unit
 * (rounded at the boundary). When the feature is off or the density is
 * unavailable (null), the static legacy duration is returned.
 *
 * The floor must sit strictly below the static duration. When it does not
 * (an inverted relationship the config loader also clamps at load time),
 * every density returns the static duration: normalizing the two values
 * (swapping min/max) would INVERT their meanings — high-density exits would
 * get the static duration and thin pools the larger "minimum".
 *
 * Every trigger-derived duration is then floored at the generic same-pool
 * re-entry churn throttle (`MIN_REENTRY_COOLDOWN_MS`) by
 * `applyMinReentryFloor`, shared by the live arm site
 * (`engine/cycle/live-pool-signals.ts`) and the replay model
 * (`ops/backtest/cooldowns.ts`): an exited pool is never re-admitted sooner
 * than that throttle, while a longer trigger duration (OOR escalation,
 * low-yield density band, loss-cap) still governs.
 *
 * Win-aware re-entry cooldown (`resolveReentryCooldownMs`): a VERIFIED
 * profitable win on a win-eligible exit tag (`ta-exhaustion`, `tp-target`,
 * `trailing-stop`, `ta-profit-lock`, `volatility`) uses
 * `WIN_REENTRY_COOLDOWN_MS` instead of the blanket `MIN_REENTRY_COOLDOWN_MS`
 * churn throttle, capped at `min(minReentryCooldownMs, winReentryCooldownMs)`
 * so a shorter generic throttle is never lengthened. Unknown/non-finite/losing
 * PnL ALWAYS falls back to the full `minReentryCooldownMs` (fail-closed), and
 * loss-cap / OOR / low-yield / heavy-loss trigger cooldowns are never
 * shortened (they merge by max horizon).
 */

import { exitReasonTag } from "./exit-reason.js";
import type { PoolCooldown } from "./types.js";

export type ExitCooldownTrigger = "oor" | "low-yield" | "loss-cap";

/** Default cooldown for a verified profitable win (`WIN_REENTRY_COOLDOWN_MS`). */
export const DEFAULT_WIN_REENTRY_COOLDOWN_MS = 5 * 60 * 1000;
/** Default realized net-PnL floor for win-aware re-entry (`WIN_REENTRY_MIN_NET_USD`). */
export const DEFAULT_WIN_REENTRY_MIN_NET_USD = 0.05;

/** Exit tags whose verified profitable close may use the win-aware cooldown. */
const WIN_REENTRY_ELIGIBLE_EXIT_TAGS: ReadonlySet<string> = new Set([
  "ta-exhaustion",
  "tp-target",
  "trailing-stop",
  "ta-profit-lock",
  "volatility",
]);

export interface ReentryCooldownRequest {
  readonly exitReason: string | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly winReentryCooldownMs: number;
  readonly winReentryMinNetUsd: number;
  readonly minReentryCooldownMs: number;
}

/**
 * True when an exit is a VERIFIED profitable win on a win-eligible exit tag:
 * the realized net PnL is finite and at least `winReentryMinNetUsd`, the
 * floor is a valid non-negative number, and the exit tag is one of
 * `ta-exhaustion`, `tp-target`, `trailing-stop`, `ta-profit-lock`, or
 * `volatility`. Loss-cap, OOR, il-dominance, low-yield, net-bleed, dust,
 * tvl-drop and unknown-PnL exits are never eligible.
 */
export function isWinReentryEligible(
  exitReason: string | null | undefined,
  realizedPnlUsd: number | null,
  winReentryMinNetUsd: number,
): boolean {
  if (realizedPnlUsd === null || !Number.isFinite(realizedPnlUsd)) return false;
  if (!Number.isFinite(winReentryMinNetUsd) || winReentryMinNetUsd < 0) return false;
  if (realizedPnlUsd < winReentryMinNetUsd) return false;
  return WIN_REENTRY_ELIGIBLE_EXIT_TAGS.has(exitReasonTag(exitReason));
}

/**
 * Re-entry cooldown duration (integer ms) for a generic (non-trigger) exit.
 *
 * Hard safety invariant: an unknown, non-finite, or losing `realizedPnlUsd`
 * (or an ineligible exit tag) ALWAYS falls back to the full
 * `minReentryCooldownMs` floor — fail-closed, never a shorter win cooldown.
 * A verified win returns `min(winReentryCooldownMs, minReentryCooldownMs)` so
 * a shorter generic throttle is never lengthened and a longer win setting can
 * never exceed the configured floor.
 */
export function resolveReentryCooldownMs(input: ReentryCooldownRequest): number {
  const floorMs = finiteNonNegative(input.minReentryCooldownMs);
  if (!isWinReentryEligible(input.exitReason, input.realizedPnlUsd, input.winReentryMinNetUsd)) {
    return floorMs;
  }
  if (!Number.isFinite(input.winReentryCooldownMs) || input.winReentryCooldownMs < 0) {
    return floorMs;
  }
  return Math.min(input.winReentryCooldownMs, floorMs);
}

/**
 * Default block after a POSITION LOSS-CAP exit (`[position-loss-cap]`, the
 * capital-protection stop that closes a position at its configured loss
 * fraction), 12 h. Field basis (2026-12-23): Cheese/SOL and SAPLING/SOL each
 * hit the −10% cap repeatedly and were re-admitted by the generic 2 h churn
 * throttle while the token was still falling — every re-entry rode the next
 * leg down (−$4 to −$6 per round). A loss-cap exit is a THESIS failure on that
 * pool, not an ordinary rotation, so it cools the pool far longer than the
 * generic re-entry buffer. 0 disables (the generic `minReentryCooldownMs`
 * throttle then governs, as before).
 */
export const DEFAULT_LOSS_CAP_COOLDOWN_MS = 12 * 60 * 60 * 1000;

/**
 * Heavy-loss exit cooldown duration (HEAVY_LOSS_COOLDOWN_MS), or 0 when it
 * does not apply. ANY exit — whatever its trigger class — that closed at a
 * mark loss of at least `heavyLossCooldownPct` of the deposit cools the pool
 * for the configured horizon; the arm merges with the trigger-derived
 * cooldown by max horizon, so an exit that already armed OOR / low-yield /
 * loss-cap keeps the longer of the two. 0 ms or 0 pct disables.
 */
export interface HeavyLossCooldownConfig {
  readonly heavyLossCooldownMs?: number | undefined;
  readonly heavyLossCooldownPct?: number | undefined;
}

export function heavyLossCooldownMsFor(
  lossFraction: number | null,
  config: HeavyLossCooldownConfig,
): number {
  const ms = config.heavyLossCooldownMs ?? 0;
  const pct = config.heavyLossCooldownPct ?? 0;
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  if (lossFraction === null || !Number.isFinite(lossFraction)) return 0;
  return lossFraction >= pct ? ms : 0;
}

/** The subset of AppConfig the cooldown math reads. */
export interface ExitCooldownConfig {
  readonly oorCooldownMs: number;
  readonly repeatOorCooldownMs: number;
  readonly maxOorCooldownExits: number;
  readonly feeDensityCooldowns: boolean;
  readonly feeDensityCooldownMinMs: number;
  readonly feeDensityHighPct: number;
  readonly feeDensityLowPct: number;
  /**
   * Pool cooldown after a loss-cap exit (`LOSS_CAP_COOLDOWN_MS`). Undefined
   * falls back to `DEFAULT_LOSS_CAP_COOLDOWN_MS`; 0 disables the trigger so the
   * generic re-entry buffer governs.
   */
  readonly lossCapCooldownMs?: number | undefined;
}

/** Fixed-point scale for measured fee density: 1 ppm = 1e-6 fee/TVL per day. */
const FEE_DENSITY_PPM_PER_DAY = 1_000_000;

/**
 * Quantize measured fee density (`fees24hUsd / tvlUsd`, per day) to integer
 * ppm (nearest, half-up via `Math.round`). Returns null when the measurement
 * is absent or degenerate (zero/negative/non-finite TVL, negative or
 * non-finite fees) — the same fail-closed shape as the datapi density
 * resolver, so an unmeasured or fabricated density never reaches the band.
 */
export function feeDensityPpmPerDay(fees24hUsd: number, tvlUsd: number): number | null {
  if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) return null;
  if (!Number.isFinite(fees24hUsd) || fees24hUsd < 0) return null;
  return Math.round((fees24hUsd / tvlUsd) * FEE_DENSITY_PPM_PER_DAY);
}

interface ExitCooldownRequest {
  readonly trigger: ExitCooldownTrigger;
  /** Consecutive OOR exits already recorded for the pool (pre-increment). */
  readonly consecutiveOorExits: number;
  readonly config: ExitCooldownConfig;
  /**
   * Measured fee density per day in integer ppm (`feeDensityPpmPerDay`). Null
   * when the density is not gate-eligible (non-datapi stats, missing TVL/fees)
   * — low-yield exits then fall back to the static duration.
   */
  readonly feeDensityPpmPerDay: number | null;
}

interface LowYieldBand {
  readonly staticMs: number;
  readonly minMs: number;
  readonly lowPpm: number;
  readonly highPpm: number;
}

function resolveLowYieldBand(config: ExitCooldownConfig): LowYieldBand | null {
  const staticMs = config.oorCooldownMs;
  const highPct = config.feeDensityHighPct;
  const lowPct = config.feeDensityLowPct;
  if (!Number.isFinite(highPct) || !Number.isFinite(lowPct)) return null;
  const highPpm = Math.round(highPct * FEE_DENSITY_PPM_PER_DAY);
  const lowPpm = Math.round(lowPct * FEE_DENSITY_PPM_PER_DAY);
  if (!(highPpm > lowPpm)) return null;
  const minMs = config.feeDensityCooldownMinMs;
  // The floor must sit strictly below the static duration. An inverted
  // relationship (min >= static) is rejected rather than normalized: swapping
  // min/max would hand high-density exits the static duration and thin pools
  // the larger "minimum". Guard instead — every density gets the static
  // duration (the config loader also clamps this relationship at load time;
  // `!(minMs < staticMs)` keeps a NaN floor safe too). The integer
  // interpolation is defined over integer millisecond durations.
  if (!(minMs < staticMs)) return null;
  if (!Number.isSafeInteger(staticMs) || !Number.isSafeInteger(minMs)) return null;
  return { staticMs, minMs, lowPpm, highPpm };
}

function computeLowYieldCooldownMs(
  config: ExitCooldownConfig,
  feeDensityPpmPerDay: number | null,
): number {
  const staticMs = config.oorCooldownMs;
  if (!config.feeDensityCooldowns || feeDensityPpmPerDay === null) return staticMs;
  // The caller validates finite non-negative density and the config loader
  // guarantees a non-inverted band; the pure module guards both anyway so it
  // never returns NaN for any input (fail-safe to the static duration).
  if (!Number.isFinite(feeDensityPpmPerDay)) return staticMs;
  const band = resolveLowYieldBand(config);
  if (band === null) return staticMs;

  const densityPpm = Math.round(feeDensityPpmPerDay);
  if (densityPpm >= band.highPpm) return band.minMs;
  if (densityPpm <= band.lowPpm) return band.staticMs;

  // ceiling - floor((density - low) * (ceiling - floor) / (high - low)),
  // cross-multiplied in BigInt so the rational is exact. Matches the Lean
  // `cooldown_low_yield_ms`/Blood kernel; the cooldown rounds up to the next
  // millisecond of the linear interpolation, never below the floor.
  const reduction =
    (BigInt(densityPpm - band.lowPpm) * BigInt(band.staticMs - band.minMs)) /
    BigInt(band.highPpm - band.lowPpm);
  return band.staticMs - Number(reduction);
}

export function computeCooldownForExit(request: ExitCooldownRequest): number {
  const { trigger, consecutiveOorExits, config, feeDensityPpmPerDay } = request;
  switch (trigger) {
    case "oor":
      return consecutiveOorExits + 1 >= config.maxOorCooldownExits
        ? config.repeatOorCooldownMs
        : config.oorCooldownMs;
    case "low-yield":
      return computeLowYieldCooldownMs(config, feeDensityPpmPerDay);
    case "loss-cap": {
      const configured = config.lossCapCooldownMs ?? DEFAULT_LOSS_CAP_COOLDOWN_MS;
      return Number.isFinite(configured) && configured > 0 ? configured : 0;
    }
  }
}

/**
 * Floor a trigger-derived exit cooldown at the generic same-pool re-entry
 * churn throttle (`MIN_REENTRY_COOLDOWN_MS`). The throttle applies on EVERY
 * exit: an exited pool is never re-admitted sooner than
 * `minReentryCooldownMs`, while a longer trigger duration (OOR escalation,
 * low-yield fee-density band, loss-cap) still governs. Live
 * (`engine/cycle/live-pool-signals.ts`) and replay (`ops/backtest/cooldowns.ts`)
 * both call this so the two cannot drift.
 */
export function applyMinReentryFloor(
  triggerDurationMs: number,
  minReentryCooldownMs: number,
): number {
  return Math.max(triggerDurationMs, minReentryCooldownMs);
}

/**
 * The `consecutive_oor_exits` value an exit must PERSIST.
 *
 * Only an OOR exit advances the escalation counter. Every other exit carries
 * the existing value through: `setPoolCooldown` is an INSERT OR REPLACE, so a
 * writer that passes 0 silently wipes the pool's OOR history and demotes it
 * from `repeatOorCooldownMs` back to the base duration.
 */
export function nextOorExitCount(trigger: ExitCooldownTrigger, existing: number): number {
  return trigger === "oor" ? existing + 1 : existing;
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Merge a freshly computed pool-cooldown write with the existing persisted row.
 *
 * `setPoolCooldown` is an INSERT OR REPLACE, so a writer that returns a shorter
 * horizon silently shortens an active cooldown (two positions on one pool: an
 * OOR exit arms 4h, then a trailing/low-yield exit with a 2h churn throttle
 * overwrites it to 2h). Every cooldown writer merges by max horizon — the
 * longer horizon and its reason win, and the OOR escalation counter is
 * monotonic by max as well. A TIE keeps the persisted reason: two writers can
 * land on the same duration (a low-yield exit with no fee density falls back
 * to `oorCooldownMs`), and relabelling an active OOR cooldown as low-yield
 * would erase the escalation history this merge exists to protect. Non-finite
 * persisted values fall back to the candidate instead of poisoning the merge.
 */
export function mergePoolCooldown(
  existing: PoolCooldown | null,
  candidate: PoolCooldown,
): PoolCooldown {
  const candidateUntil = finiteNonNegative(candidate.cooldownUntil);
  const candidateCount = finiteNonNegative(candidate.consecutiveOorExits);
  if (existing === null) {
    return {
      ...candidate,
      cooldownUntil: candidateUntil,
      consecutiveOorExits: candidateCount,
    };
  }
  const existingUntil = finiteNonNegative(existing.cooldownUntil);
  const existingCount = finiteNonNegative(existing.consecutiveOorExits);
  const keepExistingHorizon = existingUntil >= candidateUntil;
  return {
    poolAddress: candidate.poolAddress,
    cooldownUntil: Math.max(existingUntil, candidateUntil),
    reason: keepExistingHorizon ? existing.reason : candidate.reason,
    consecutiveOorExits: Math.max(existingCount, candidateCount),
  };
}
