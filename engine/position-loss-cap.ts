/**
 * Left-tail hard stop (ledger-driven): age-free EXIT when mark PnL
 * (current + claimed fees + rewards − deposited) falls to or below
 * -(deposited × maxLossPct). Capital protection — independent of trailing
 * stop (peak-based) and of economic-exit maturity.
 */

import { entryDepositModeFromLegs } from "./entry-range-guard.js";
import { MARK_FRESH_OBSERVATION_GAP_MS } from "./pnl.js";

const DEFAULT_MAX_POSITION_LOSS_PCT = 0.35;

export interface MaxPositionLossPctConfig {
  readonly maxPositionLossPct?: number | undefined;
  readonly singleSidedMaxPositionLossPct?: number | undefined;
}

/**
 * The ENTRY-state fields classification may read. `activeBinId` on a persisted
 * position is the ENTER / REBALANCE active bin (the per-cycle mark refresh
 * never mutates it), NOT the live drifting bin — see `updatePositionCycleState`
 * in `engine/db/positions.ts`. Range bounds are the recorded entry range.
 */
interface EntrySidednessPosition {
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly valuationAnchorBinId?: number | null | undefined;
  readonly activeBinId: number;
}

type EntrySidedness = "single-sided-x" | "single-sided-y" | null;

function knownLegAmount(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function finiteInt(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && Number.isInteger(value);
}

/** Leg-based classification; "unknown" means legacy rows without entry legs. */
function singleSidednessFromLegs(pos: EntrySidednessPosition): EntrySidedness | "unknown" {
  if (!knownLegAmount(pos.entryAmountXUsd) || !knownLegAmount(pos.entryAmountYUsd)) {
    return "unknown";
  }
  const mode = entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd);
  return mode === "two-sided" ? null : mode;
}

/**
 * Legacy fallback: the entry/rebalance anchor vs the recorded funded range.
 * An anchor INSIDE the range cannot prove a single-sided deposit, so
 * unknown-shape rows keep the tighter base cap.
 */
function singleSidednessFromAnchor(pos: EntrySidednessPosition): EntrySidedness {
  const anchor = pos.valuationAnchorBinId ?? pos.activeBinId;
  if (!finiteInt(anchor) || !finiteInt(pos.lowerBinId) || !finiteInt(pos.upperBinId)) return null;
  if (pos.lowerBinId > pos.upperBinId) return null;
  if (pos.upperBinId < anchor) return "single-sided-y";
  if (pos.lowerBinId > anchor) return "single-sided-x";
  return null;
}

/**
 * Classify a position as single-sided from its ENTRY state ONLY. A two-sided
 * range contains its entry/rebalance anchor by construction, so a range wholly
 * below the anchor is a single-sided Y (quote/bid) entry and one wholly above
 * it is single-sided X (base/ask). Live `activeBinId` drift can never flip a
 * two-sided entry that moved out of range.
 */
function entrySingleSidedness(pos: EntrySidednessPosition): EntrySidedness {
  const fromLegs = singleSidednessFromLegs(pos);
  return fromLegs === "unknown" ? singleSidednessFromAnchor(pos) : fromLegs;
}

/**
 * Resolve the loss cap that applies to ONE position.
 *
 * - `singleSidedMaxPositionLossPct` unset/≤0/non-finite → `maxPositionLossPct`
 *   (default 0.35) unchanged: byte-identical default behavior.
 * - Dedicated cap > 0 AND the position entered single-sided → the dedicated
 *   cap. It still applies when `maxPositionLossPct` is 0: each cap is its own
 *   switch, and an operator who sets only the single-sided floor expects it to
 *   enforce on single-sided bids.
 * - Two-sided or unknown shape → `maxPositionLossPct` (0 = disabled).
 */
export function resolveEffectiveMaxPositionLossPct(
  config: MaxPositionLossPctConfig,
  pos: EntrySidednessPosition,
): number {
  const base = config.maxPositionLossPct ?? DEFAULT_MAX_POSITION_LOSS_PCT;
  const dedicated = config.singleSidedMaxPositionLossPct;
  if (dedicated === undefined || !Number.isFinite(dedicated) || dedicated <= 0) return base;
  return entrySingleSidedness(pos) === null ? base : dedicated;
}

interface PositionLossCapInput {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /** Fraction of deposited USD. ≤0 disables. Clamped to [0, 1] when active. */
  readonly maxLossPct: number;
}

function finiteNonNeg(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

/** Unrealized total PnL including claimed fees/rewards (same shape as engine PnL). */
function positionMarkPnlUsd(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  const { depositedUsd, currentValueUsd, cumulativeFeesClaimedUsd, cumulativeRewardsClaimedUsd } =
    input;
  if (
    !finiteNonNeg(depositedUsd) ||
    depositedUsd <= 0 ||
    !Number.isFinite(currentValueUsd) ||
    !finiteNonNeg(cumulativeFeesClaimedUsd) ||
    !finiteNonNeg(cumulativeRewardsClaimedUsd)
  ) {
    return null;
  }
  return currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd - depositedUsd;
}

/**
 * Mark loss as a FRACTION of the deposit (positive = loss, e.g. 0.05 = −5%),
 * over the same identity as the loss cap (current value + claimed fees +
 * claimed rewards − deposited). Null when the basis is unpriceable.
 */
export function positionLossFraction(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  if (!(input.depositedUsd > 0)) return null;
  const pnl = positionMarkPnlUsd(input);
  return pnl === null ? null : -pnl / input.depositedUsd;
}

/** True when mark PnL ≤ -(deposited × maxLossPct). */
export function isPositionLossCapBreached(input: PositionLossCapInput): boolean {
  const pct = input.maxLossPct;
  if (!Number.isFinite(pct) || pct <= 0) return false;
  const floorPct = Math.min(pct, 1);
  const pnl = positionMarkPnlUsd(input);
  if (pnl === null) return false;
  return pnl <= -(input.depositedUsd * floorPct);
}

/**
 * Extreme-crash bypass multiple for the fresh-observation confirmation
 * (`POSITION_LOSS_CAP_CONFIRM_POLLS`). A drawdown at or beyond this multiple of
 * the effective cap is a real collapse, not a single-tick wick, so it exits on
 * the FIRST poll instead of waiting for confirmation — a rug never waits an
 * extra poll. The threshold is clamped to a full loss (1.0) so a very wide cap
 * (e.g. 0.9) still treats a total write-off as severe.
 */
const SEVERE_LOSS_CAP_BYPASS_MULT = 1.5;

/**
 * True when the mark loss sits at or beyond `1.5 × maxLossPct` of the deposit
 * (e.g. −15% on a −10% cap). Uses the same mark identity as the loss cap, so an
 * unpriceable basis is never severe.
 */
export function isSeverePositionLossCapBreach(input: PositionLossCapInput): boolean {
  const pct = input.maxLossPct;
  if (!Number.isFinite(pct) || pct <= 0) return false;
  const floorPct = Math.min(pct, 1);
  const lossFraction = positionLossFraction(input);
  if (lossFraction === null) return false;
  // Tolerance absorbs binary-float drift at the exact 1.5× boundary
  // (0.1 × 1.5 = 0.15000000000000002): −15% on a −10% cap must qualify.
  const severeThreshold = Math.min(1, floorPct * SEVERE_LOSS_CAP_BYPASS_MULT);
  return lossFraction >= severeThreshold - 1e-9;
}

interface RiskRewardPayoffInput {
  /** Modeled net over the intended holding period (the expected-profit point estimate). */
  readonly expectedNetUsd: number;
  /** Finalized ticket the gate prices (pre or post depth cap, whichever is evaluated). */
  readonly positionSizeUsd: number;
  /** Effective stop fraction for this entry shape (0 disables). */
  readonly effectiveLossCapPct: number;
  /** Required expected-net multiple of the stop risk (0 disables). */
  readonly minRiskRewardRatio: number;
}

type RiskRewardPayoffVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly stopRiskUsd: number; readonly requiredNetUsd: number };

/**
 * Asymmetric payoff gate: the modeled expected net must cover
 * `minRiskRewardRatio × (positionSizeUsd × effectiveLossCapPct)` — the dollars
 * the stop can actually lose. Opt-in and strictly inert when the ratio, the
 * loss cap, or the ticket is non-positive/non-finite, or when the expected net
 * is unmeasurable (fail-open, like every other unmeasured expected-profit
 * input). Equality passes (block only when expected net is strictly below the
 * required net).
 */
export function evaluateRiskRewardPayoff(input: RiskRewardPayoffInput): RiskRewardPayoffVerdict {
  const { expectedNetUsd, positionSizeUsd, effectiveLossCapPct, minRiskRewardRatio } = input;
  if (!(Number.isFinite(minRiskRewardRatio) && minRiskRewardRatio > 0)) return { blocked: false };
  if (!(Number.isFinite(effectiveLossCapPct) && effectiveLossCapPct > 0)) {
    return { blocked: false };
  }
  if (!(Number.isFinite(positionSizeUsd) && positionSizeUsd > 0)) return { blocked: false };
  if (!Number.isFinite(expectedNetUsd)) return { blocked: false };
  const stopRiskUsd = positionSizeUsd * Math.min(effectiveLossCapPct, 1);
  const requiredNetUsd = stopRiskUsd * minRiskRewardRatio;
  if (expectedNetUsd < requiredNetUsd) return { blocked: true, stopRiskUsd, requiredNetUsd };
  return { blocked: false };
}

/** Verdict of one loss-cap confirmation poll. */
export interface LossCapConfirmation {
  /** True when the loss-cap EXIT may fire on this poll. */
  readonly fire: boolean;
  /** Counted breach observations AFTER this poll (0 on a healthy poll). */
  readonly streak: number;
  /** True when a breach is being confirmed (no fire yet, not severe). */
  readonly pending: boolean;
}

/**
 * The counted-breach ledger for one position: how many DISTINCT observations
 * have confirmed the breach, and when the last one was counted. The timestamp
 * is what stops a cached mark replay from double-counting itself.
 */
export interface LossCapBreachState {
  readonly streak: number;
  readonly lastCountedAtMs: number;
}

export interface LossCapBreachObservation {
  readonly breached: boolean;
  /** Total counted observations required before the EXIT fires (1 = immediate). */
  readonly confirmPolls: number;
  /** Wall clock of THIS poll (injectable for tests). */
  readonly nowMs: number;
  /**
   * Minimum wall-clock gap between COUNTED breach observations. Defaults to
   * `MARK_FRESH_OBSERVATION_GAP_MS` (61 s), past the adapter's 60 s
   * `getPositionValueUsd` mark cache, so a repeated poll inside that window
   * cannot count the same cached mark twice.
   */
  readonly minConfirmIntervalMs?: number | undefined;
  /** Extreme crash at/over 1.5× the cap: fire immediately, no confirmation. */
  readonly severeBreach?: boolean | undefined;
}

/** Counted observations required before the EXIT fires (non-finite = immediate). */
function resolveRequiredPolls(confirmPolls: number): number {
  return Number.isFinite(confirmPolls) && confirmPolls > 1 ? Math.ceil(confirmPolls) : 1;
}

/**
 * A prior observation only stops being fresh once wall-clock time has moved at
 * least `minIntervalMs`. A clock anomaly (non-finite gap) is not proof of
 * freshness: keep the anchor so a cached mark cannot double-count.
 */
function isFreshObservation(
  prior: LossCapBreachState | undefined,
  nowMs: number,
  minIntervalMs: number,
): boolean {
  if (prior === undefined) return true;
  const gapMs = nowMs - prior.lastCountedAtMs;
  return Number.isFinite(gapMs) && gapMs >= minIntervalMs;
}

/** Count one breached poll into the prior state, counting only fresh reads. */
function nextBreachState(
  prior: LossCapBreachState | undefined,
  nowMs: number,
  minIntervalMs: number,
  required: number,
): LossCapBreachState {
  const fresh = isFreshObservation(prior, nowMs, minIntervalMs);
  const priorStreak = prior?.streak ?? 0;
  const streak = fresh ? Math.min(required, priorStreak + 1) : Math.max(1, priorStreak);
  return {
    streak,
    lastCountedAtMs: fresh ? nowMs : (prior?.lastCountedAtMs ?? nowMs),
  };
}

/**
 * Fresh-observation confirmation for the loss-cap breach (opt-in
 * `POSITION_LOSS_CAP_CONFIRM_POLLS`, default 1 = immediate exit).
 *
 * The 30 s watchdog used to exit on the FIRST poll whose mark crossed the
 * loss-cap floor; live forensics (Dec 1–27, 205 closed trades) showed 62% of
 * those cap exits rebounded +5.6% within 1h and 75% were higher after 4h —
 * single-tick wicks were being sold at local bottoms. With
 * `confirmPolls >= 2`, a breach only fires after that many FRESH breached
 * observations, while any healthy poll resets the streak. `severeBreach`
 * bypasses confirmation entirely (see `isSeverePositionLossCapBreach`).
 *
 * A "poll" is only counted when it is a FRESH observation: the adapter caches
 * `getPositionValueUsd` for 60 s, so two polls 30 s apart can read the exact
 * same cached mark and would otherwise confirm a breach the newer price never
 * held. A breached poll inside `minConfirmIntervalMs` of the last counted one
 * keeps the streak unchanged (the cached mark is not a second observation); one
 * at or beyond the gap counts. So `confirmPolls: 2` means two breach
 * observations at least 61 s apart, not two 30 s ticks.
 *
 * `confirmPolls <= 1` (and a non-finite value) is exactly today's behavior:
 * a breach fires on the first poll and a healthy poll clears the streak.
 * Mutates `streaks` in place; the caller owns pruning/clearing on close.
 */
export function confirmLossCapBreach(
  streaks: Map<string, LossCapBreachState>,
  positionId: string,
  observation: LossCapBreachObservation,
): LossCapConfirmation {
  const { breached, confirmPolls, nowMs, severeBreach = false } = observation;
  const required = resolveRequiredPolls(confirmPolls);
  if (!breached && !severeBreach) {
    streaks.delete(positionId);
    return { fire: false, streak: 0, pending: false };
  }
  const minIntervalMs = observation.minConfirmIntervalMs ?? MARK_FRESH_OBSERVATION_GAP_MS;
  const state = nextBreachState(streaks.get(positionId), nowMs, minIntervalMs, required);
  streaks.set(positionId, state);
  const fire = severeBreach || required <= 1 || state.streak >= required;
  return { fire, streak: state.streak, pending: !fire };
}

/** Bracket-tagged EXIT reasoning for ledger slicing. */
export function positionLossCapReasoning(input: PositionLossCapInput): string {
  const pnl = positionMarkPnlUsd(input) ?? 0;
  const pct = Math.min(Math.max(input.maxLossPct, 0), 1);
  const lossPct = input.depositedUsd > 0 ? (-pnl / input.depositedUsd) * 100 : 0;
  return `[position-loss-cap] mark PnL $${pnl.toFixed(2)} (${lossPct.toFixed(1)}% of deposit) ≤ -${(pct * 100).toFixed(0)}% floor`;
}

/**
 * Loss-cap ordering guard (PRIS-18 ledger proposal 3): when a position
 * breaches the loss cap, the cap branch must win over the drift-volatility
 * branch at the same decision point. Phase 1 already checks the cap before
 * Phase 2's volatility exit, but a skipped/unfresh Phase 1 mark left the
 * volatility branch able to emit a confidence-0.8 exit on a position the cap
 * owned (the -$13.04 SOL/HYPE volatility close realized -69% of deposit).
 * A blind/unpriceable mark keeps the volatility verdict (never fabricate a
 * cap breach from a stale mark).
 */
export interface PreVolatilityExitInput extends PositionLossCapInput {
  readonly markUsable: boolean;
}

export type PreVolatilityExit =
  | { readonly kind: "loss-cap"; readonly reasoning: string }
  | { readonly kind: "volatility" };

export function capExitBeforeVolatility(input: PreVolatilityExitInput): PreVolatilityExit {
  if (input.markUsable && isPositionLossCapBreached(input)) {
    return { kind: "loss-cap", reasoning: positionLossCapReasoning(input) };
  }
  return { kind: "volatility" };
}
