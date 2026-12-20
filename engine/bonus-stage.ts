/**
 * Bonus-stage / token-side hold policy (pure).
 *
 * Manual playbook: when a bid-ask position is out of range to the left (price
 * below the range, holding the base token as a bag) and price reaches a
 * supertrend (15m / 1h / 2h) or the nearest support, switch to a token-side
 * hold instead of flipping/cutting, and wait for a bounce. The hold is bounded
 * by a time-box and invalidated when support breaks or price falls a stop
 * below the support level.
 *
 * State (when the stage started) is persisted by the caller in DB metadata
 * keyed per position; this module is pure and returns `startNow` on the first
 * trigger so the caller can stamp it.
 */

import { computeSupertrendState } from "./ta-signals.js";

export interface BonusStageTimeframe {
  readonly label: string;
  readonly closes: readonly number[];
  readonly highs?: readonly number[] | undefined;
  readonly lows?: readonly number[] | undefined;
}

export interface BonusStageSupportInput {
  readonly timeframes: readonly BonusStageTimeframe[];
  readonly dailySupportPrice: number | null;
  readonly dailyAtSupport: boolean;
  readonly dailyBrokenSupport: boolean;
  readonly currentPrice: number;
  /** Relative tolerance around a level considered "touching" it (e.g. 0.02). */
  readonly tolerancePct: number;
}

export interface BonusStageSupport {
  readonly touched: boolean;
  readonly supportLevel: number | null;
  readonly brokenSupport: boolean;
  readonly source: string | null;
}

interface SupportCandidate {
  readonly level: number;
  readonly source: string;
}

function nearLevel(price: number, level: number, tolerancePct: number): boolean {
  const denom = Math.max(price, level);
  if (!(denom > 0)) return false;
  return Math.abs(price - level) / denom <= tolerancePct;
}

function dailySupportCandidate(input: BonusStageSupportInput): SupportCandidate | null {
  if (input.dailyBrokenSupport) return null;
  const level = input.dailySupportPrice;
  if (level === null || !Number.isFinite(level) || level <= 0) return null;
  const tolerance = Number.isFinite(input.tolerancePct) ? Math.max(0, input.tolerancePct) : 0;
  const aboveTolerance = input.currentPrice >= level && input.currentPrice / level - 1 <= tolerance;
  if (!(input.dailyAtSupport || aboveTolerance)) return null;
  return { level, source: "daily-support" };
}

function supertrendCandidates(input: BonusStageSupportInput): SupportCandidate[] {
  const tolerance = Number.isFinite(input.tolerancePct) ? Math.max(0, input.tolerancePct) : 0;
  const out: SupportCandidate[] = [];
  for (const tf of input.timeframes) {
    const state = computeSupertrendState(tf.closes, tf.highs, tf.lows);
    if (state === null || state.direction !== "up") continue;
    if (!(state.value > 0)) continue;
    if (nearLevel(input.currentPrice, state.value, tolerance)) {
      out.push({ level: state.value, source: tf.label });
    }
  }
  return out;
}

function nearestCandidate(
  candidates: readonly SupportCandidate[],
  price: number,
): SupportCandidate | null {
  let best: SupportCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null) {
      best = candidate;
      continue;
    }
    const distance = Math.abs(price - candidate.level);
    if (distance < Math.abs(price - best.level)) best = candidate;
  }
  return best;
}

/**
 * Resolve whether price is touching support: daily Fib support (within
 * tolerance above the level or flagged at-support) OR an UP-direction
 * supertrend line on any supplied timeframe. Picks the nearest touched level.
 * A broken deepest support is reported and never counts as touched.
 */
export function evaluateBonusStageSupport(input: BonusStageSupportInput): BonusStageSupport {
  const empty: BonusStageSupport = {
    touched: false,
    supportLevel: null,
    brokenSupport: input.dailyBrokenSupport,
    source: null,
  };
  if (!Number.isFinite(input.currentPrice) || input.currentPrice <= 0) return empty;
  const candidates: SupportCandidate[] = [];
  const daily = dailySupportCandidate(input);
  if (daily !== null) candidates.push(daily);
  candidates.push(...supertrendCandidates(input));
  const best = nearestCandidate(candidates, input.currentPrice);
  if (best === null) return empty;
  return {
    touched: true,
    supportLevel: best.level,
    brokenSupport: input.dailyBrokenSupport,
    source: best.source,
  };
}

export interface BonusStageFacts {
  readonly enabled: boolean;
  readonly entryDistribution: string | null | undefined;
  readonly positionMode: string | null | undefined;
  readonly launchRunner: boolean | null | undefined;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly currentPrice: number;
  readonly outOfRangeSinceMs: number | null;
  /** Persisted stage start timestamp (null = not started yet). */
  readonly stageStartedAtMs: number | null;
  /** Support level persisted when the stage started (null = not recorded). */
  readonly stageSupportLevel: number | null;
  readonly nowMs: number;
  readonly maxHoldMs: number;
  /** Invalidate when price is below support × (1 − pct). */
  readonly invalidationStopPct: number;
  readonly support: BonusStageSupport;
}

export interface BonusStageVerdict {
  readonly active: boolean;
  /** True only on the cycle the stage first triggers (caller stamps state). */
  readonly startNow: boolean;
  readonly invalidated: boolean;
  readonly expired: boolean;
  /** True when persisted state should be cleared (in-range / invalidated / expired). */
  readonly clearStage: boolean;
  readonly reason: string;
}

function inactive(clearStage: boolean, reason: string): BonusStageVerdict {
  return {
    active: false,
    startNow: false,
    invalidated: false,
    expired: false,
    clearStage,
    reason,
  };
}

function bonusEligible(facts: BonusStageFacts): boolean {
  if (!facts.enabled) return false;
  if (facts.entryDistribution !== "bidask") return false;
  // Launch lane owns its positions (proper runners are launch-mode by
  // provenance). The launchRunner flag ALONE must not suppress the normal
  // lane: legacy rows stored it for any dip-offset entry.
  if (facts.positionMode === "launch") return false;
  if (!Number.isFinite(facts.activeBinId)) return false;
  if (!(facts.activeBinId < facts.lowerBinId && facts.activeBinId <= facts.upperBinId)) {
    return false;
  }
  if (facts.outOfRangeSinceMs === null) return false;
  return Number.isFinite(facts.currentPrice) && facts.currentPrice > 0;
}

function supportInvalidated(facts: BonusStageFacts): boolean {
  if (facts.support.brokenSupport) return true;
  const level = facts.stageSupportLevel ?? facts.support.supportLevel;
  if (level === null || !Number.isFinite(level) || level <= 0) return false;
  const stopPct = Number.isFinite(facts.invalidationStopPct)
    ? Math.max(0, facts.invalidationStopPct)
    : 0;
  return facts.currentPrice < level * (1 - stopPct);
}

function activeStageVerdict(facts: BonusStageFacts, stageStartedAtMs: number): BonusStageVerdict {
  if (supportInvalidated(facts)) {
    return {
      active: false,
      startNow: false,
      invalidated: true,
      expired: false,
      clearStage: true,
      reason: `[bonus-stage] invalidated — support broken or price fell below the invalidation stop`,
    };
  }
  const maxHoldMs = Math.max(0, facts.maxHoldMs);
  if (facts.nowMs - stageStartedAtMs >= maxHoldMs) {
    return {
      active: false,
      startNow: false,
      invalidated: false,
      expired: true,
      clearStage: true,
      reason: `[bonus-stage:timebox] token-side hold exceeded ${(facts.maxHoldMs / 3_600_000).toFixed(1)}h`,
    };
  }
  const level = facts.support.supportLevel;
  return {
    active: true,
    startNow: false,
    invalidated: false,
    expired: false,
    clearStage: false,
    reason: `[bonus-stage] holding token side — support ${level === null ? "n/a" : level.toFixed(6)}`,
  };
}

function freshStageVerdict(facts: BonusStageFacts): BonusStageVerdict {
  const level = facts.support.supportLevel;
  if (!facts.support.touched || level === null || !(level > 0)) {
    return inactive(false, "support not touched");
  }
  if (supportInvalidated(facts)) return inactive(false, "support not valid");
  return {
    active: true,
    startNow: true,
    invalidated: false,
    expired: false,
    clearStage: false,
    reason: `[bonus-stage] OOR below range touched ${facts.support.source ?? "support"} at ${level.toFixed(6)} — switching to token-side hold`,
  };
}

/**
 * Evaluate the bonus-stage lifecycle for one position. Active means the
 * caller should suppress fee/trend exits, trailing stop and repositioning and
 * hold the token side. Invalidated/expired mean the caller should EXIT.
 */
export function evaluateBonusStage(facts: BonusStageFacts): BonusStageVerdict {
  if (!bonusEligible(facts)) {
    const reason = facts.enabled ? "not eligible for bonus stage" : "bonus stage disabled";
    return inactive(facts.stageStartedAtMs !== null, reason);
  }
  if (facts.stageStartedAtMs !== null) {
    return activeStageVerdict(facts, facts.stageStartedAtMs);
  }
  return freshStageVerdict(facts);
}
