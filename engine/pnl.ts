import { setBoundedMap } from "./bounded-collections.js";
import { positivePriceOrNull } from "./types.js";
import { liveCloseCostsUsd, paperCloseCostsUsd } from "./fee-capture.js";

// ─── Per-position PnL accounting (pure functions) ────────────────────────────
//
// Data model (Wave 4):
// - `depositedUsd` is the position cost basis. Auto-compounded fees become new
//   cost basis when they are redeposited (see applyCompoundToCostBasis), which
//   keeps total-PnL and trailing-stop math continuous across a compound.
// - `entryPriceUsd` is the pool's `currentPrice` at ENTER (price of token X
//   denominated in token Y, as served by the DLMM SDK / Meteora Data API).
// - `entryAmountXUsd` / `entryAmountYUsd` are the USD values of each leg at
//   entry. When available, valuation uses those actual funded legs; older
//   callers without them retain the documented 50/50 model.
// - Positions opened before this accounting existed have NULL entry fields;
//   analytics degrade gracefully (no HODL benchmark, PnL from cost basis).

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export interface PositionAnalyticsInput {
  /** Cost basis: initial deposit plus any compounded fees. */
  readonly depositedUsd: number;
  /** Latest estimated position value (per-cycle mark). */
  readonly currentValueUsd: number;
  /** Total fees claimed over the position lifecycle, in USD. */
  readonly cumulativeFeesClaimedUsd: number;
  /**
   * Total LM farm rewards claimed over the lifecycle, in USD (only the
   * USD-priced portion). Defaults to 0 — W4 math is unchanged for callers
   * that predate reward tracking. Counted in total PnL but never in fee APR.
   */
  readonly cumulativeRewardsClaimedUsd?: number | undefined;
  /** Pool price at entry; null for pre-migration rows. */
  readonly entryPriceUsd: number | null;
  /** USD value of the token-X leg at entry; null for pre-migration rows. */
  readonly entryAmountXUsd: number | null;
  /** USD value of the token-Y leg at entry; null for pre-migration rows. */
  readonly entryAmountYUsd: number | null;
  /** Position open timestamp (ms). */
  readonly openedAtMs: number;
  /** Start of the current out-of-range stint (ms); null when in range. */
  readonly outOfRangeSinceMs: number | null;
  /**
   * Realized lifetime in-range milliseconds from position metadata (updated
   * by trackPositionRange, reset on range-establishing rebalance). Null/absent
   * on legacy rows -> legacy OOR-stint approximation.
   */
  readonly inRangeMs?: number | null | undefined;
  /** Realized lifetime tracked milliseconds alongside `inRangeMs`. */
  readonly trackedRangeMs?: number | null | undefined;
  /**
   * Cost model for the estimated close cost (live vs paper). Absent = no
   * modeled close cost (estimatedCloseCostUsd 0, netIfClosed = unrealized).
   * Flat optional cost fields below are accepted as an alternative shape.
   */
  readonly closeCosts?: PositionCloseCostInput | undefined;
  readonly paperTrading?: boolean | undefined;
  readonly swapCostPct?: number | undefined;
  readonly harvestCostUsd?: number | undefined;
  readonly conversionCostPct?: number | undefined;
  readonly txCostUsd?: number | undefined;
}

function resolveAnalyticsCloseCosts(
  input: PositionAnalyticsInput,
): PositionCloseCostInput | undefined {
  if (input.closeCosts !== undefined) return input.closeCosts;
  if (input.paperTrading === undefined) return undefined;
  return {
    paperTrading: input.paperTrading,
    swapCostPct: input.swapCostPct ?? 0.005,
    harvestCostUsd: input.harvestCostUsd ?? 0.01,
    conversionCostPct: input.conversionCostPct ?? 0.05,
    txCostUsd: input.txCostUsd ?? 0.001,
  };
}

/** Inputs for modeling the cost a position would pay if closed right now. */
export interface PositionCloseCostInput {
  readonly paperTrading: boolean;
  /** Exit-swap cost fraction (paper round-trip uses it twice; live once). */
  readonly swapCostPct: number;
  /** Per-claim harvest cost (USD); accrues with position age. */
  readonly harvestCostUsd: number;
  /** Paper conversion haircut on gross fees (fraction). Live ignores it. */
  readonly conversionCostPct?: number | undefined;
  /** Per-transaction gas cost (USD). */
  readonly txCostUsd: number;
}

interface PositionAnalytics {
  readonly costBasisUsd: number;
  /** currentValue + cumulativeFees − costBasis. */
  readonly unrealizedPnlUsd: number;
  /** unrealizedPnlUsd / costBasis × 100 (0 when basis is 0). */
  readonly unrealizedPnlPct: number;
  readonly feesClaimedUsd: number;
  /** LM farm rewards claimed (USD-priced portion); 0 for pre-W8 callers. */
  readonly rewardsClaimedUsd: number;
  /** HODL benchmark value; null when entry data or current price is missing. */
  readonly hodlValueUsd: number | null;
  /** currentValue − hodlValue (negative = worse than holding); null as above. */
  readonly ilVsHodlUsd: number | null;
  /**
   * Lifetime time in range (0–100). Uses realized lifetime counters
   * (`inRangeMs / trackedRangeMs`) when present; legacy rows fall back to
   * the current-OOR-stint approximation (documented overestimate).
   */
  readonly timeInRangePct: number | null;
  /** Fees / cost basis annualized by position age; null when age or basis is 0. */
  readonly feeAprPct: number | null;
  readonly ageMs: number;
  /** Modeled cost of closing now (live/paper close-cost model); 0 when no model. */
  readonly estimatedCloseCostUsd: number;
  /** unrealizedPnlUsd − estimatedCloseCostUsd (true net-if-closed economics). */
  readonly netIfClosedPnlUsd: number;
}

/**
 * HODL benchmark: what the entry capital would be worth if it had never been
 * deposited. The X leg moves with the price ratio, the Y leg (numeraire) is
 * constant. Returns null when the entry price is not positive.
 */
export function computeHodlValueUsd(
  entryAmountXUsd: number,
  entryAmountYUsd: number,
  entryPriceUsd: number,
  currentPriceUsd: number,
): number | null {
  if (!(entryPriceUsd > 0)) return null;
  return entryAmountXUsd * (currentPriceUsd / entryPriceUsd) + entryAmountYUsd;
}

/** Fees earned annualized against cost basis. Null when age or basis is 0. */
export function computeFeeAprPct(
  feesClaimedUsd: number,
  costBasisUsd: number,
  ageMs: number,
): number | null {
  if (costBasisUsd <= 0 || ageMs <= 0) return null;
  return (feesClaimedUsd / costBasisUsd) * (YEAR_MS / ageMs) * 100;
}

/**
 * Time-in-range approximation (see PositionAnalytics.timeInRangePct).
 * Null when the position age is zero.
 */
export function computeTimeInRangePct(
  ageMs: number,
  outOfRangeSinceMs: number | null,
  nowMs: number,
): number | null {
  if (ageMs <= 0) return null;
  const oorMs = outOfRangeSinceMs != null ? Math.max(0, nowMs - outOfRangeSinceMs) : 0;
  const ratio = Math.max(0, 1 - oorMs / ageMs);
  return ratio * 100;
}

/**
 * Time-in-range percent (0–100) for analytics: realized lifetime counters
 * win when present and observed (`trackedRangeMs > 0`); legacy rows fall
 * back to the current-OOR-stint approximation.
 */
function resolvePositionTimeInRangePct(
  input: Pick<PositionAnalyticsInput, "inRangeMs" | "trackedRangeMs" | "outOfRangeSinceMs">,
  ageMs: number,
  nowMs: number,
): number | null {
  const inRangeMs = input.inRangeMs;
  const trackedRangeMs = input.trackedRangeMs;
  if (
    inRangeMs != null &&
    trackedRangeMs != null &&
    Number.isFinite(inRangeMs) &&
    Number.isFinite(trackedRangeMs) &&
    trackedRangeMs > 0 &&
    inRangeMs >= 0
  ) {
    return Math.min(100, Math.max(0, (inRangeMs / trackedRangeMs) * 100));
  }
  return computeTimeInRangePct(ageMs, input.outOfRangeSinceMs, nowMs);
}

/** Modeled cost to close one position now, using the live or paper model. */
function estimatePositionCloseCostUsd(input: {
  readonly depositedUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly ageMs: number;
  readonly closeCosts: PositionCloseCostInput;
}): number {
  const ageDays = Math.max(0, input.ageMs) / 86_400_000;
  if (input.closeCosts.paperTrading) {
    return paperCloseCostsUsd({
      positionSizeUsd: input.depositedUsd,
      ageDays,
      cumulativeGrossFeesUsd: Math.max(0, input.cumulativeFeesClaimedUsd),
      swapCostPct: input.closeCosts.swapCostPct,
      harvestCostUsd: input.closeCosts.harvestCostUsd,
      conversionCostPct: input.closeCosts.conversionCostPct ?? 0,
      txCostUsd: input.closeCosts.txCostUsd,
    });
  }
  return liveCloseCostsUsd({
    positionSizeUsd: input.depositedUsd,
    ageDays,
    swapCostPct: input.closeCosts.swapCostPct,
    harvestCostUsd: input.closeCosts.harvestCostUsd,
    txCostUsd: input.closeCosts.txCostUsd,
  });
}

/** Computes the display analytics for one open or closed position. */
export function computePositionAnalytics(
  input: PositionAnalyticsInput,
  currentPriceUsd: number | null,
  nowMs: number,
): PositionAnalytics {
  const ageMs = Math.max(0, nowMs - input.openedAtMs);
  const rewardsUsd = input.cumulativeRewardsClaimedUsd ?? 0;
  const unrealizedPnlUsd =
    input.currentValueUsd + input.cumulativeFeesClaimedUsd + rewardsUsd - input.depositedUsd;
  const unrealizedPnlPct =
    input.depositedUsd > 0 ? (unrealizedPnlUsd / input.depositedUsd) * 100 : 0;

  const hasEntryLegs =
    input.entryPriceUsd != null && input.entryAmountXUsd != null && input.entryAmountYUsd != null;
  const hodlValueUsd =
    hasEntryLegs && currentPriceUsd != null
      ? computeHodlValueUsd(
          input.entryAmountXUsd!,
          input.entryAmountYUsd!,
          input.entryPriceUsd!,
          currentPriceUsd,
        )
      : null;
  const closeCosts = resolveAnalyticsCloseCosts(input);
  const estimatedCloseCostUsd =
    closeCosts !== undefined
      ? estimatePositionCloseCostUsd({
          depositedUsd: input.depositedUsd,
          cumulativeFeesClaimedUsd: input.cumulativeFeesClaimedUsd,
          ageMs,
          closeCosts,
        })
      : 0;
  const netIfClosedPnlUsd = unrealizedPnlUsd - estimatedCloseCostUsd;

  return {
    costBasisUsd: input.depositedUsd,
    unrealizedPnlUsd,
    unrealizedPnlPct,
    feesClaimedUsd: input.cumulativeFeesClaimedUsd,
    rewardsClaimedUsd: rewardsUsd,
    hodlValueUsd,
    ilVsHodlUsd: hodlValueUsd != null ? input.currentValueUsd - hodlValueUsd : null,
    timeInRangePct: resolvePositionTimeInRangePct(input, ageMs, nowMs),
    feeAprPct: computeFeeAprPct(input.cumulativeFeesClaimedUsd, input.depositedUsd, ageMs),
    ageMs,
    estimatedCloseCostUsd,
    netIfClosedPnlUsd,
  };
}

/** Realized PnL at close: final value + cumulative fees + rewards − cost basis. */
export function computeRealizedPnlUsd(
  finalValueUsd: number,
  cumulativeFeesClaimedUsd: number,
  costBasisUsd: number,
  cumulativeRewardsClaimedUsd = 0,
): number {
  return finalValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd - costBasisUsd;
}

export interface NetRealizedPnlInput {
  readonly finalValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly costBasisUsd: number;
  readonly settlementCostUsd: number;
  readonly executionCostUsd: number;
}

/**
 * SOL-denominated realized PnL inputs. `proceedsUsd` and `basisUsd` are the
 * SAME components the caller's USD realized identity uses (final value +
 * prior fees + rewards − close costs, and the cost basis in that identity),
 * converted at the SOL prices observed at entry and exit — so SOL beta
 * between entry and exit never masquerades as strategy alpha. When a caller
 * supplies exact per-flow SOL components for prior claimed fees/rewards
 * (`priorFeesSol` / `priorRewardsSol` alongside their USD legs), those exact
 * event-time SOL amounts replace the exit-price conversion of the fee/reward
 * legs. Legacy rows without per-flow SOL values keep the explicit fallback
 * (prior fees/rewards converted at the EXIT SOL price, documented
 * approximation — never fabricated). Live basis note: the adapter's
 * `withdrawnUsd` is already net of `entryOverheadUsd` (`netWithdrawnUsd`),
 * so live callers pass `basisUsd = depositedUsd` only — adding the overhead
 * again would double-subtract it.
 */
interface RealizedPnlSolInput {
  /** Final value + prior fees + rewards − close costs (USD); null = unpriced. */
  readonly proceedsUsd: number | null;
  /** Cost basis in the same identity as the USD realized figure (USD). */
  readonly basisUsd: number;
  /** SOL price (USD/SOL) captured at ENTER; null/non-positive = unknown. */
  readonly entrySolPriceUsd: number | null | undefined;
  /** SOL price (USD/SOL) at close; null/non-positive = unknown. */
  readonly exitSolPriceUsd: number | null | undefined;
  /**
   * Prior claimed fee/reward legs inside `proceedsUsd` (USD). Supplying BOTH
   * USD legs lets the exact per-flow SOL legs below be substituted for the
   * exit-price conversion; without them the legacy whole-proceeds fallback
   * runs unchanged.
   */
  readonly priorFeesUsd?: number | undefined;
  readonly priorRewardsUsd?: number | undefined;
  /** Exact event-time SOL totals for the prior fee/reward legs; null = unknown. */
  readonly priorFeesSol?: number | null | undefined;
  readonly priorRewardsSol?: number | null | undefined;
}

/** A usable SOL price is finite and positive; anything else is unknown (null). */
export function solPriceOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Realized PnL denominated in SOL: proceeds at the exit SOL price minus
 * basis at the entry SOL price. Exact per-flow SOL fee/reward legs replace
 * their exit-price conversion component-by-component when present; missing
 * legs fall back to the explicit legacy formula (both converted at exit).
 * Null whenever any component is unavailable (unpriced withdrawal,
 * missing/non-positive SOL price, non-finite amounts) — never fabricates a
 * SOL figure from a USD-only close.
 */
export function computeRealizedPnlSol(input: RealizedPnlSolInput): number | null {
  if (input.proceedsUsd === null || !Number.isFinite(input.proceedsUsd)) return null;
  if (!Number.isFinite(input.basisUsd)) return null;
  const entrySolPriceUsd = solPriceOrNull(input.entrySolPriceUsd);
  const exitSolPriceUsd = solPriceOrNull(input.exitSolPriceUsd);
  if (entrySolPriceUsd === null || exitSolPriceUsd === null) return null;
  const decomposition = exactSolDecomposition(input, input.proceedsUsd);
  const result =
    decomposition.exitFlowUsd / exitSolPriceUsd +
    decomposition.exactFlowSol -
    input.basisUsd / entrySolPriceUsd;
  return Number.isFinite(result) ? result : null;
}

interface ExactSolDecomposition {
  /** Proceeds with exact-SOL legs removed (converted at exit SOL). */
  readonly exitFlowUsd: number;
  /** Sum of the exact event-time SOL fee/reward legs. */
  readonly exactFlowSol: number;
}

/**
 * Split exact per-flow SOL legs out of the USD proceeds identity. Only a
 * finite non-negative exact leg with a finite USD counterpart replaces its
 * exit-price conversion; null/absent legs leave the USD amount inside
 * `exitFlowUsd` (explicit legacy fallback).
 */
function exactSolDecomposition(
  input: RealizedPnlSolInput,
  proceedsUsd: number,
): ExactSolDecomposition {
  const fees = exactSolLeg(input.priorFeesUsd, input.priorFeesSol);
  const rewards = exactSolLeg(input.priorRewardsUsd, input.priorRewardsSol);
  return {
    exitFlowUsd: proceedsUsd - (fees?.usd ?? 0) - (rewards?.usd ?? 0),
    exactFlowSol: (fees?.sol ?? 0) + (rewards?.sol ?? 0),
  };
}

function exactSolLeg(
  usd: number | undefined,
  sol: number | null | undefined,
): { readonly usd: number; readonly sol: number } | null {
  if (usd === undefined || !Number.isFinite(usd)) return null;
  if (sol == null || !Number.isFinite(sol) || sol < 0) return null;
  return { usd, sol };
}

/**
 * True when a stored entry overhead counts as MEASURED. A funded live entry
 * always pays rent + tx fee, so exactly 0 on a live row is an unmeasured
 * overhead wearing a measured value's clothes: `computeEntryOverheadUsd`
 * returns null (never 0) for a positive deposit whose snapshot gap failed to
 * measure, but rows written before that fix stored 0 — and every close path
 * that read `=== null` booked the rent refund inside the gross withdrawal as
 * profit on those rows (field-verified 2026-12-12: ~$2.95 of phantom gain per
 * close). Null, undefined, non-finite, negative and zero are all unknown.
 */
export function hasMeasuredEntryOverhead(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value > 0;
}

/** Computes realized PnL after settlement and execution costs are deducted. */
export function computeNetRealizedPnlUsd(input: NetRealizedPnlInput): number {
  return (
    computeRealizedPnlUsd(
      input.finalValueUsd,
      input.cumulativeFeesClaimedUsd,
      input.costBasisUsd,
      input.cumulativeRewardsClaimedUsd,
    ) -
    input.settlementCostUsd -
    input.executionCostUsd
  );
}

/**
 * Cost-basis bookkeeping for an auto-compound of already-claimed fees.
 *
 * The fees were counted once in `cumulativeFeesClaimedUsd` when claimed.
 * Redepositing them injects new capital into the position, so the cost basis
 * rises by the same amount — the two cancel in total-PnL math, keeping it
 * continuous. `currentValueUsd` rises by the compounded amount and
 * `highestValueUsd` tracks the new peak, fixing the W2 reviewer finding where
 * `depositedUsd` was inflated without adjusting the value columns (which
 * distorted PnL and the trailing stop).
 */
interface CompoundCostBasisResult {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly highestValueUsd: number;
}

export function applyCompoundToCostBasis(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null;
  readonly compoundedFeesUsd: number;
}): CompoundCostBasisResult {
  const depositedUsd = input.depositedUsd + input.compoundedFeesUsd;
  const currentValueUsd = input.currentValueUsd + input.compoundedFeesUsd;
  const highest = Math.max(input.highestValueUsd ?? input.depositedUsd, currentValueUsd);
  return { depositedUsd, currentValueUsd, highestValueUsd: highest };
}

/**
 * Hard ceiling on one scan step's trailing-equity peak advance, relative to
 * `max(priorPeak, depositedUsd)`. A 70-bin DLMM position barely moves its LP
 * equity 2–3× across a full-range moon inside one scan cycle, so a single-step
 * jump beyond 5× is a data glitch, not value. Field basis (2026-12-26): stale
 * bin reserves versus the position's liquidity shares produced a 1,489×
 * HELP/SOL mark ($52.87 → $78,750.28) that latched as the peak and made the
 * trailing stop exit on the next verified mark. The guard only refuses the
 * ratchet — a verified 5× step still advances, and the next cycles can keep
 * ratcheting, so legitimate appreciation is delayed at worst, never lost.
 */
const EQUITY_PEAK_MAX_SINGLE_STEP_MULTIPLIER = 5;

/**
 * ABSOLUTE ceiling that can never corroborate, however many fresh reads agree.
 *
 * The 5× single-step guard is deliberately bypassable by a time-separated
 * second read (legitimate overnight moonshots), but a broken valuation feed
 * repeats its error on every read — so corroboration alone let a 1,000×
 * post-rebalance decimal glitch latch as a "verified" peak (live TAPP/SOL
 * 2026-12-27: $47 position read $26,444.77 then $21,747.13 >61 s apart and
 * `[trailing-tp]` closed it at 46,170%). An LP position cannot legitimately
 * gain 50× (5,000%) in one scan step even across a full-range memecoin
 * moonshot, so any observed equity at or above this multiple of
 * `max(priorPeak, depositedUsd)` is permanently rejected — it must never
 * become a corroborated peak, a current mark, or a gate input.
 */
const EQUITY_PEAK_HARD_CORROBORATION_CEILING_MULT = 50;

/**
 * One peak advance the guard refuses as a data glitch. `priorPeakUsd` is the
 * effective baseline (`max(highestValueUsd ?? depositedUsd, depositedUsd)`).
 */
export interface EquityPeakSpike {
  readonly priorPeakUsd: number;
  readonly observedEquityUsd: number;
  readonly ceilingUsd: number;
}

/**
 * Detect a single-step equity peak advance beyond the plausibility ceiling.
 * Returns null when there is nothing to reject: an unknown mark, a
 * non-finite/non-positive observation, no new high, or no positive cost basis
 * (the multiplier has no anchor). Shared by `advanceEquityPeak` and the live
 * valuation caller that logs the rejection.
 */
export function equityPeakSpike(input: {
  readonly highestValueUsd: number | null;
  readonly depositedUsd: number;
  readonly equityValueUsd: number;
  readonly valueMarkKnown: boolean;
}): EquityPeakSpike | null {
  if (!input.valueMarkKnown) return null;
  const observed = input.equityValueUsd;
  if (!Number.isFinite(observed) || observed <= 0) return null;
  if (!Number.isFinite(input.depositedUsd) || !(input.depositedUsd > 0)) return null;
  const priorPeakUsd = Math.max(input.highestValueUsd ?? input.depositedUsd, input.depositedUsd);
  if (!Number.isFinite(priorPeakUsd) || !(observed > priorPeakUsd)) return null;
  const ceilingUsd = priorPeakUsd * EQUITY_PEAK_MAX_SINGLE_STEP_MULTIPLIER;
  if (!(observed > ceilingUsd)) return null;
  return { priorPeakUsd, observedEquityUsd: observed, ceilingUsd };
}

/**
 * True when an observation is at or above the absolute corroboration ceiling
 * (`EQUITY_PEAK_HARD_CORROBORATION_CEILING_MULT`) relative to an anchor.
 * Shared by the corroborator and the peak ratchet so no caller can bypass it.
 */
function equityPeakHardCeilingRefuses(observedUsd: number, baselineUsd: number): boolean {
  if (!Number.isFinite(observedUsd) || !Number.isFinite(baselineUsd) || !(baselineUsd > 0)) {
    return false;
  }
  return observedUsd >= baselineUsd * EQUITY_PEAK_HARD_CORROBORATION_CEILING_MULT;
}

/**
 * Trailing-stop equity peak. ONLY a verified mark may raise the peak: an
 * unknown mark (a failed live read, or a paper mark priced from cached pool
 * inputs) is not evidence of value, and raising the peak from it would make
 * later fresh marks look like drawdown breaches. A verified mark still must
 * clear the single-step plausibility ceiling (see `equityPeakSpike`): one
 * glitched reserve snapshot can no longer poison `highestValueUsd` forever.
 * `allowSpike` is reserved for an observation a time-separated fresh read has
 * already corroborated (`EquityPeakSpikeCorroborator`); every other caller
 * keeps the guard. Non-finite/non-positive observations never advance the peak.
 */
export function advanceEquityPeak(input: {
  readonly highestValueUsd: number | null;
  readonly depositedUsd: number;
  readonly equityValueUsd: number;
  readonly valueMarkKnown: boolean;
  readonly allowSpike?: boolean | undefined;
}): number | null {
  if (!input.valueMarkKnown) return input.highestValueUsd;
  const observed = input.equityValueUsd;
  if (!Number.isFinite(observed) || observed <= 0) return input.highestValueUsd;
  // No usable anchor (null peak + unknown/non-positive deposit): any finite
  // positive observation is value, so it seeds the peak.
  const depositBaseline = Number.isFinite(input.depositedUsd) ? input.depositedUsd : 0;
  const storedBaseline = input.highestValueUsd ?? depositBaseline;
  const highest = Number.isFinite(storedBaseline) ? storedBaseline : depositBaseline;
  if (!(observed > highest)) return input.highestValueUsd;
  // The absolute ceiling binds even a corroborated spike. A caller can never
  // ratchet an impossible ≥50× observation onto the peak, no matter what its
  // corroborator decided.
  if (equityPeakHardCeilingRefuses(observed, Math.max(highest, depositBaseline))) {
    return input.highestValueUsd;
  }
  return advancePeakThroughPlausibility(input, observed);
}

/** Peak-advance verdict for an observation inside the absolute ceiling. */
function advancePeakThroughPlausibility(
  input: {
    readonly highestValueUsd: number | null;
    readonly depositedUsd: number;
    readonly equityValueUsd: number;
    readonly valueMarkKnown: boolean;
    readonly allowSpike?: boolean | undefined;
  },
  observed: number,
): number | null {
  if (input.allowSpike === true) return observed;
  return equityPeakSpike(input) === null ? observed : input.highestValueUsd;
}

/**
 * Minimum wall-clock gap between two independent observations of the same
 * `getPositionValueUsd` mark. The adapter caches the mark for 60 s
 * (`POSITION_VALUE_CACHE_TTL_MS` in
 * `engine/adapter/live/wallet-and-positions.ts`), so a shorter gap can replay
 * the exact same cached value: it can neither corroborate an implausible
 * equity peak (`EquityPeakSpikeCorroborator`) nor count as a second loss-cap
 * breach observation (`confirmLossCapBreach`). A read at or beyond this gap is
 * guaranteed to have bypassed that cache.
 */
export const MARK_FRESH_OBSERVATION_GAP_MS = 61_000;
/** Bound for the in-process pending-spike candidate map (closed rows prune). */
const MAX_PENDING_EQUITY_PEAK_SPIKES = 500;
/** Two independent observations must agree within this ratio band. */
const EQUITY_PEAK_CORROBORATION_MIN_RATIO = 0.5;
const EQUITY_PEAK_CORROBORATION_MAX_RATIO = 2;

/** First observation of an implausible peak, awaiting a fresh confirmation. */
export interface EquityPeakSpikeCandidate {
  readonly equityValueUsd: number;
  readonly firstSeenAtMs: number;
}

export interface EquityPeakSpikeObservation {
  readonly highestValueUsd: number | null;
  readonly depositedUsd: number;
  readonly equityValueUsd: number;
  readonly valueMarkKnown: boolean;
}

/**
 * - `none`: the observation is not a spike (nothing to corroborate).
 * - `pending`: the observation is a spike that is not yet corroborated; the
 *   caller must reject it (keep the prior accepted mark and peak).
 * - `corroborated`: the spike persisted across a genuinely fresh read; the
 *   caller may accept it.
 */
type EquityPeakSpikeVerdict = "none" | "pending" | "corroborated";

export interface EquityPeakSpikeCorroboration {
  readonly verdict: EquityPeakSpikeVerdict;
  readonly spike: EquityPeakSpike | null;
  readonly candidate: EquityPeakSpikeCandidate | null;
}

/**
 * Time-separated corroboration for implausible equity peaks.
 *
 * Field basis (2026-12-26 HELP/SOL): one glitched mark ($52.87 → $78,750.28)
 * poisoned the trailing peak and exited on the next verified mark. The
 * plausibility ceiling (`equityPeakSpike`) alone cannot distinguish that from
 * legitimate appreciation while the process was stopped overnight, so a
 * spike is admitted only after a SECOND, genuinely fresh read (>= 61 s,
 * beyond the adapter's 60 s mark cache) agrees with the first within 0.5×–2×.
 * A cached repeat inside that window can never corroborate itself; a normal
 * read clears the candidate immediately, so an isolated glitch followed by a
 * normal tick poisons nothing.
 *
 * Corroboration is still bounded by the ABSOLUTE ceiling
 * (`EQUITY_PEAK_HARD_CORROBORATION_CEILING_MULT`): a broken feed repeats its
 * error on every fresh read (live TAPP/SOL 2026-12-27: $26,444.77 then
 * $21,747.13 86 s apart on a $47 position), so agreement alone is not proof.
 * Any value at or above 50× the accepted baseline is permanently pending —
 * realistic 5×–10× overnight moves still corroborate, impossible ≥50× jumps
 * never do.
 */
export class EquityPeakSpikeCorroborator {
  private readonly pending = new Map<string, EquityPeakSpikeCandidate>();

  observe(
    positionId: string,
    observation: EquityPeakSpikeObservation,
    nowMs: number,
    minGapMs: number = MARK_FRESH_OBSERVATION_GAP_MS,
  ): EquityPeakSpikeCorroboration {
    const spike = equityPeakSpike(observation);
    if (spike === null) return this.closeEpisodeOnNonSpike(positionId, observation.valueMarkKnown);
    const candidate = this.pending.get(positionId);
    // The absolute ceiling binds BEFORE corroboration: a repeated 1,000×-class
    // decimal/price error must never become a "verified" peak. An intervening
    // extreme read is also a different episode: drop the prior candidate so a
    // pre-divergence observation can never confirm a post-divergence read
    // once the feed recovers. The hard read becomes the fresh anchor (its age
    // is reported for diagnostics) and every read at this scale stays
    // pending because the ceiling is re-checked each time.
    if (equityPeakHardCeilingRefuses(spike.observedEquityUsd, spike.priorPeakUsd)) {
      this.pending.delete(positionId);
      return this.pendingCorroboration(positionId, spike, nowMs);
    }
    if (candidate === undefined) {
      return this.pendingCorroboration(positionId, spike, nowMs);
    }
    const gapMs = nowMs - candidate.firstSeenAtMs;
    if (!Number.isFinite(gapMs) || gapMs < minGapMs) {
      // Inside the mark-cache window (or a clock anomaly): a repeated read may
      // replay the SAME cached value, so it cannot corroborate itself. Keep
      // the ORIGINAL first-seen anchor so its age keeps growing.
      return { verdict: "pending", spike, candidate };
    }
    const ratio = spike.observedEquityUsd / candidate.equityValueUsd;
    if (
      !Number.isFinite(ratio) ||
      ratio < EQUITY_PEAK_CORROBORATION_MIN_RATIO ||
      ratio > EQUITY_PEAK_CORROBORATION_MAX_RATIO
    ) {
      // A genuinely fresh read that disagrees wildly is a different episode:
      // replace the candidate so the old anchor can never admit this value.
      return this.pendingCorroboration(positionId, spike, nowMs);
    }
    this.pending.delete(positionId);
    return { verdict: "corroborated", spike, candidate };
  }

  /**
   * A verified non-spike read ends any pending episode. A failed/unknown read
   * is no evidence either way, so it keeps the candidate pending.
   */
  private closeEpisodeOnNonSpike(
    positionId: string,
    valueMarkKnown: boolean,
  ): EquityPeakSpikeCorroboration {
    if (valueMarkKnown) this.pending.delete(positionId);
    return { verdict: "none", spike: null, candidate: null };
  }

  private pendingCorroboration(
    positionId: string,
    spike: EquityPeakSpike,
    nowMs: number,
    candidate?: EquityPeakSpikeCandidate,
  ): EquityPeakSpikeCorroboration {
    return {
      verdict: "pending",
      spike,
      candidate: candidate ?? this.remember(positionId, spike.observedEquityUsd, nowMs),
    };
  }

  clear(positionId: string): void {
    this.pending.delete(positionId);
  }

  /** Drop candidates for positions no longer tracked (closed positions). */
  prune(activePositionIds: ReadonlySet<string>): void {
    for (const positionId of this.pending.keys()) {
      if (!activePositionIds.has(positionId)) this.pending.delete(positionId);
    }
  }

  private remember(
    positionId: string,
    equityValueUsd: number,
    nowMs: number,
  ): EquityPeakSpikeCandidate {
    const candidate: EquityPeakSpikeCandidate = { equityValueUsd, firstSeenAtMs: nowMs };
    setBoundedMap(this.pending, positionId, candidate, MAX_PENDING_EQUITY_PEAK_SPIKES);
    return candidate;
  }
}

/**
 * Lazily attach the corroborator to a runtime-shaped holder. Production boots
 * it in `startupLiveRuntime`; harnesses that omit the field get one on first
 * use so no mark path can crash on an incomplete fixture.
 */
export function equityPeakCorroboratorFor(holder: {
  equityPeakSpikeCorroborator?: EquityPeakSpikeCorroborator | undefined;
}): EquityPeakSpikeCorroborator {
  return (holder.equityPeakSpikeCorroborator ??= new EquityPeakSpikeCorroborator());
}

// ─── Portfolio equity (issue #149) ───────────────────────────────────────────
//
// The wallet's liquid balance (SOL + SPL across Token Program and Token-2022)
// is real operator equity that the per-position rows do not hold. Reporting
// positions-only equity understates the portfolio by the full liquid balance,
// which trips phantom drawdown pauses and misleads the operator/Telegram.
// One canonical function: equity = liquid wallet + open-position value. The
// equity-based unrealized P&L is (equity + claimed fees + claimed rewards −
// total deposits) — the same shape as the per-position model, extended to the
// whole wallet.

interface PortfolioEquityInput {
  /** Liquid wallet balance (native SOL + SPL), or null when unreadable. */
  readonly walletBalanceUsd: number | null;
  readonly positions: ReadonlyArray<{
    readonly currentValueUsd: number;
    readonly depositedUsd: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd?: number | undefined;
  }>;
}

interface PortfolioEquity {
  /** Current value of all positions. */
  readonly positionsValueUsd: number;
  /** Liquid wallet balance (same as input; 0 when unknown). */
  readonly walletBalanceUsd: number;
  /** True equity = positions + wallet. */
  readonly totalEquityUsd: number;
  /** Sum of position cost bases. */
  readonly totalDepositedUsd: number;
  /** Sum of claimed swap fees across positions. */
  readonly totalFeesClaimedUsd: number;
  /** Sum of claimed farm rewards across positions. */
  readonly totalRewardsClaimedUsd: number;
  /**
   * Equity-based unrealized P&L: (equity + fees + rewards − deposits).
   * When the wallet balance is unknown (null input), this falls back to the
   * positions-only figure exactly as before — never fabricates a wallet.
   */
  readonly unrealizedPnlUsd: number;
  /** unrealizedPnlUsd / totalDepositedUsd (0 when no deposits). */
  readonly unrealizedPnlPct: number;
  /** False when the wallet balance could not be read (equity is positions-only). */
  readonly walletKnown: boolean;
}

export function computePortfolioEquity(input: PortfolioEquityInput): PortfolioEquity {
  const positionsValueUsd = input.positions.reduce(
    (sum, pos) => (Number.isFinite(pos.currentValueUsd) ? sum + pos.currentValueUsd : sum),
    0,
  );
  const totalDepositedUsd = input.positions.reduce(
    (sum, pos) => (Number.isFinite(pos.depositedUsd) ? sum + pos.depositedUsd : sum),
    0,
  );
  const totalFeesClaimedUsd = input.positions.reduce(
    (sum, pos) =>
      Number.isFinite(pos.cumulativeFeesClaimedUsd) ? sum + pos.cumulativeFeesClaimedUsd : sum,
    0,
  );
  const totalRewardsClaimedUsd = input.positions.reduce(
    (sum, pos) =>
      Number.isFinite(pos.cumulativeRewardsClaimedUsd ?? 0)
        ? sum + (pos.cumulativeRewardsClaimedUsd ?? 0)
        : sum,
    0,
  );

  const walletBalanceUsd =
    input.walletBalanceUsd !== null && Number.isFinite(input.walletBalanceUsd)
      ? input.walletBalanceUsd
      : 0;
  const walletKnown = input.walletBalanceUsd !== null && Number.isFinite(input.walletBalanceUsd);
  const totalEquityUsd = positionsValueUsd + walletBalanceUsd;
  // Unrealized P&L is POSITIONS-ONLY: equity minus deposits would count the
  // idle wallet balance (e.g. residual SOL/USDC that was never deposited) as
  // "gain", which produced the misleading "+127%" status on live wallets
  // (issue #151 follow-up). The wallet is its own line (totalEquityUsd /
  // walletBalanceUsd); it is not P&L.
  const unrealizedPnlUsd =
    positionsValueUsd + totalFeesClaimedUsd + totalRewardsClaimedUsd - totalDepositedUsd;
  const unrealizedPnlPct = totalDepositedUsd > 0 ? (unrealizedPnlUsd / totalDepositedUsd) * 100 : 0;

  return {
    positionsValueUsd,
    walletBalanceUsd,
    totalEquityUsd,
    totalDepositedUsd,
    totalFeesClaimedUsd,
    totalRewardsClaimedUsd,
    unrealizedPnlUsd,
    unrealizedPnlPct,
    walletKnown,
  };
}

// ─── Concentrated-liquidity position valuation ───────────────────────────────
//
// A DLMM position spanning bins [lower, upper] behaves as a concentrated
// liquidity position over the price range [P_a, P_b]. Paper positions have no
// on-chain account to read, so the engine marks them with this instead of the
// HODL revaluation (which understates IL: it prices the entry legs as if they
// were never deposited). IL = hodlValueUsd − lpValueUsd. Single source of
// truth — ops/backtest.ts re-exports these rather than keeping a copy.

/** Range edges of a DLMM position expressed as bin prices. */
export interface BinRangePrices {
  readonly pa: number;
  readonly pb: number;
}

/** Mark-to-market and HODL-benchmark values of a CLMM position. */
export interface ClmmPositionValue {
  readonly lpValueUsd: number;
  readonly hodlValueUsd: number;
}

/** Range edges of a DLMM position expressed as bin prices. Bin i has price
 * P_i = P_anchor·(1+s)^(i−anchorBin), so the position's [lower, upper] bin
 * range maps to a CLMM price range [P_a, P_b]. */
export function binRangePrices(args: {
  anchorPrice: number;
  anchorBinId: number;
  lowerBinId: number;
  upperBinId: number;
  binStep: number;
}): BinRangePrices {
  const s = 1 + args.binStep / 10_000;
  const pa = args.anchorPrice * Math.pow(s, args.lowerBinId - args.anchorBinId);
  const pb = args.anchorPrice * Math.pow(s, args.upperBinId - args.anchorBinId);
  return { pa: pa > 0 ? pa : 1, pb: pb > 0 ? pb : 1 };
}

/**
 * Mark-to-market value of ONE unit of CLMM liquidity at sqrt-price s over
 * range [a, b] (a=√P_a, b=√P_b), denominated at price p1. Below range: fully
 * in X; above: fully in Y; inside: split. Returns 0 for a degenerate range.
 */
function markPerLiquidity(s: number, a: number, b: number, p1: number): number {
  if (!(b > a)) return 0;
  if (s <= a) return (1 / a - 1 / b) * p1;
  if (s >= b) return b - a;
  return (1 / s - 1 / b) * p1 + (s - a);
}

function resolveClmmFundedLegs(args: {
  readonly sizeUsd: number;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
}) {
  const xUsd = args.entryAmountXUsd;
  const yUsd = args.entryAmountYUsd;
  if (
    xUsd != null &&
    yUsd != null &&
    Number.isFinite(xUsd) &&
    Number.isFinite(yUsd) &&
    xUsd >= 0 &&
    yUsd >= 0 &&
    xUsd + yUsd > 0
  ) {
    return { xUsd, yUsd };
  }
  return { xUsd: args.sizeUsd / 2, yUsd: args.sizeUsd / 2 };
}
/**
 * Correct DLMM/CLMM position valuation (NOT the V2 full-range curve).
 *
 * Given the funded USD leg values at the anchor, returns the position's
 * mark-to-market value at P1 and the HODL benchmark value (the same capital
 * never deposited), so IL = 1 − V_LP/V_HODL. Without leg values it retains
 * the historical 50/50 fallback.
 *
 * Piecewise (a=√P_a, b=√P_b, s=√P1):
 *   P1 ≤ P_a : x = L(1/a − 1/b),           y = 0
 *   P_a<P1<P_b: x = L(1/s − 1/b),           y = L(s − a)
 *   P1 ≥ P_b : x = 0,                       y = L(b − a)
 *   V_LP = x·P1 + y
 *   V_HODL = X0·P1 + Y0   (X0, Y0 = funded entry amounts)
 *
 * Crucially this does NOT stop growing once price exits the range: when P1>P_b
 * the position is fully in token1 (V_LP flat) while V_HODL keeps appreciating,
 * so IL grows without bound — the exact behavior the V2 2√r/(1+r) curve
 * wrongly asymptotes away.
 */
interface ClmmComponents {
  readonly kind: "invalid" | "no-liquidity" | "ok";
  readonly lpValueUsd: number;
  readonly hodlValueUsd: number;
  /** Quote-token value of the X leg at the current print. */
  readonly xLegQuote: number;
  /** Quote-token value of the Y leg at the current print. */
  readonly yLegQuote: number;
}

function clmmPositionComponents(args: {
  sizeUsd: number;
  anchorPrice: number;
  anchorBinId: number;
  currentPrice: number;
  lowerBinId: number;
  upperBinId: number;
  binStep: number;
  /** Actual USD value of each funded entry leg when known. */
  entryAmountXUsd?: number | null | undefined;
  entryAmountYUsd?: number | null | undefined;
}): ClmmComponents {
  const { pa, pb } = binRangePrices(args);
  const p0 = args.anchorPrice;
  const p1 = args.currentPrice;
  if (!(p0 > 0) || !(p1 > 0) || !(pb > pa)) {
    return {
      kind: "invalid",
      lpValueUsd: args.sizeUsd,
      hodlValueUsd: args.sizeUsd,
      xLegQuote: 0,
      yLegQuote: 0,
    };
  }
  const fundedLegs = resolveClmmFundedLegs(args);
  const x0 = fundedLegs.xUsd / p0;
  const y0 = fundedLegs.yUsd;
  const a = Math.sqrt(pa);
  const b = Math.sqrt(pb);
  // Liquidity L is a CONSTANT of the position, fixed at deposit: it is
  // normalized so the mark at the anchor print equals the funded value BY
  // CONSTRUCTION (L = fundedUsd / markPerL(s0)). Deriving L from one leg
  // alone reprices off-center ranges (a $1,000 position at an unchanged
  // price reproduced $1,495 / Infinity) — money from nothing. Eval-verified
  // LP<=HODL on 284/287 sampled moves; the residual ~0.3% overshoots are
  // trimmed by the no-arbitrage clamp below.
  const s0 = Math.sqrt(p0);
  const fundedUsd = fundedLegs.xUsd + fundedLegs.yUsd;
  const anchorPerL = markPerLiquidity(s0, a, b, p0);
  const L = anchorPerL > 0 && fundedUsd > 0 ? fundedUsd / anchorPerL : 0;
  if (!(L > 0)) {
    return {
      kind: "no-liquidity",
      lpValueUsd: args.sizeUsd,
      hodlValueUsd: x0 * p1 + y0,
      xLegQuote: x0 * p1,
      yLegQuote: y0,
    };
  }
  const sp = Math.sqrt(p1);
  let x: number;
  let y: number;
  if (p1 <= pa) {
    x = L * (1 / a - 1 / b);
    y = 0;
  } else if (p1 >= pb) {
    x = 0;
    y = L * (b - a);
  } else {
    x = L * (1 / sp - 1 / b);
    y = L * (sp - a);
  }
  const xLegQuote = x * p1;
  const lpValueUsd = xLegQuote + y;
  const hodlValueUsd = x0 * p1 + y0;
  // The fee-free LP model must not mark above the value of holding the
  // funded legs. This also bounds the approximation for asymmetric/single-
  // sided deposits whose exact per-bin liquidity distribution is unavailable.
  // Scale both legs by the same clamp factor so their sum equals the
  // reported scalar mark and cannot exceed it.
  const clampedLpValueUsd = Math.max(0, Math.min(lpValueUsd, hodlValueUsd));
  const legScale = lpValueUsd > 0 ? clampedLpValueUsd / lpValueUsd : 0;
  return {
    kind: "ok",
    lpValueUsd: clampedLpValueUsd,
    hodlValueUsd,
    xLegQuote: xLegQuote * legScale,
    yLegQuote: y * legScale,
  };
}

export function clmmPositionValue(args: {
  sizeUsd: number;
  anchorPrice: number;
  anchorBinId: number;
  currentPrice: number;
  lowerBinId: number;
  upperBinId: number;
  binStep: number;
  /** Actual USD value of each funded entry leg when known. */
  entryAmountXUsd?: number | null | undefined;
  entryAmountYUsd?: number | null | undefined;
}): ClmmPositionValue {
  const components = clmmPositionComponents(args);
  if (components.kind === "invalid") {
    return { lpValueUsd: args.sizeUsd, hodlValueUsd: args.sizeUsd };
  }
  if (components.kind === "no-liquidity") {
    return { lpValueUsd: args.sizeUsd, hodlValueUsd: components.hodlValueUsd };
  }
  return { lpValueUsd: components.lpValueUsd, hodlValueUsd: components.hodlValueUsd };
}

/** Current USD composition of a CLMM position's two legs. */
export interface ClmmPositionLegsUsd {
  readonly xLegUsd: number;
  readonly yLegUsd: number;
}

/** Current USD composition of a CLMM position's two legs (same model as
 *  `clmmPositionValue`), used by offline replay settlement to bill the
 *  non-major leg the position actually holds. */
export function clmmPositionLegsUsd(args: {
  sizeUsd: number;
  anchorPrice: number;
  anchorBinId: number;
  currentPrice: number;
  lowerBinId: number;
  upperBinId: number;
  binStep: number;
  entryAmountXUsd?: number | null | undefined;
  entryAmountYUsd?: number | null | undefined;
}): ClmmPositionLegsUsd {
  const components = clmmPositionComponents(args);
  return { xLegUsd: components.xLegQuote, yLegUsd: components.yLegQuote };
}

/**
 * Paper position mark: the CLMM LP value for a position whose valuation
 * anchor is known, or null when it is not (pre-v16 rows with NULL entry
 * fields, unknown binStep). Null means "keep the caller's fallback" — never
 * fabricate. Paper positions have no on-chain account, so without this their
 * mark is the HODL revaluation and out-of-range IL never appears in
 * unrealized PnL.
 * The anchor tracks the last range-establishing event: ENTER seeds it from
 * the entry print, REBALANCE re-stamps it at the live print — re-centering a
 * range without re-stamping would re-price the original deposit across new
 * bins and fabricate P&L. Rows predating the anchor fall back to the entry
 * anchor. The ENTER anchor uses the recorded funded entry legs when present,
 * with a 50/50 fallback for legacy rows; a re-anchored range normalizes to its
 * stamped value. An anchor outside [lower, upper] is a single-sided shape
 * (e.g. a dip-anchored leg) that needs its own deposit model — fail open to
 * HODL rather than price it with the wrong shape.
 */
export interface PaperClmmMarkInput {
  readonly depositedUsd: number;
  readonly entryPriceUsd: number | null;
  readonly anchorBinId: number | null;
  readonly currentPrice: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly binStep: number;
  /** USD value of the token-X leg at the original entry print, when known. */
  readonly entryAmountXUsd?: number | null | undefined;
  /** USD value of the token-Y leg at the original entry print, when known. */
  readonly entryAmountYUsd?: number | null | undefined;
  /** Last range-establishing print (ENTER, or REBALANCE); absent → entry anchor. */
  readonly valuationAnchorPriceUsd?: number | null | undefined;
  readonly valuationAnchorBinId?: number | null | undefined;
  readonly valuationAnchorValueUsd?: number | null | undefined;
  /**
   * USD price of the quote token (token Y) at the valuation-anchor print
   * (#325). Paired with `valuationAnchorPriceUsd`: only meaningful when that
   * anchor is stamped. Null/absent = unknown quote price at the anchor.
   */
  readonly valuationAnchorQuotePriceUsd?: number | null | undefined;
  /** Current USD price of the quote token (token Y); null/absent = unknown. */
  readonly currentQuotePriceUsd?: number | null | undefined;
  /**
   * Paper-only SOL deep-bid research lane: price an anchor OUTSIDE the range
   * when the recorded entry legs are decisively single-sided on the anchor
   * side (anchor above range = quote-Y-only below-market bid; anchor below
   * range = X-only upside offer). Default false preserves the historical
   * fail-open-to-HODL behavior for every other lane.
   */
  readonly allowSingleSidedOutsideAnchor?: boolean | undefined;
}

/** Paper mark split into USD legs, so exits can charge conversion costs to
 *  the token leg actually sold (quote-Y bids do not swap the SOL leg). */
interface PaperClmmMarkDetails {
  readonly totalUsd: number;
  readonly xLegUsd: number;
  readonly yLegUsd: number;
}

/**
 * Convert a value computed in quote-token units to USD (#325): the legacy
 * CLMM/HODL math treats stored USD legs as quote-denominated amounts (it
 * assumes $1 = 1 quote unit, i.e. a stablecoin quote). When both the anchor
 * and current quote USD prices are known, scaling by current/anchor reprices
 * a quote-only move (SOL doubling with the pool price in quote terms flat
 * doubles the USD mark) while a flat quote leaves the value untouched. When
 * either price is unknown the value is returned EXACTLY as-is — the legacy
 * fallback, bit-identical — never a fabricated $1 for a volatile quote.
 */
export function quoteAdjustedUsdValue(
  value: number,
  anchorQuotePriceUsd: number | null | undefined,
  currentQuotePriceUsd: number | null | undefined,
): number {
  const anchorQuote = positivePriceOrNull(anchorQuotePriceUsd);
  const currentQuote = positivePriceOrNull(currentQuotePriceUsd);
  if (anchorQuote === null || currentQuote === null) return value;
  return value * (currentQuote / anchorQuote);
}

function validEntryLegs(
  xUsd: number | null | undefined,
  yUsd: number | null | undefined,
): { readonly xUsd: number; readonly yUsd: number } | null {
  if (xUsd == null || yUsd == null) return null;
  if (!Number.isFinite(xUsd) || !Number.isFinite(yUsd) || xUsd < 0 || yUsd < 0) return null;
  const totalUsd = xUsd + yUsd;
  if (!Number.isFinite(totalUsd) || !(totalUsd > 0)) return null;
  return { xUsd, yUsd };
}

interface EntryLegsForMark {
  readonly entryAmountXUsd?: number;
  readonly entryAmountYUsd?: number;
}

export function scaleEntryLegsToAnchor(
  legs: { readonly xUsd: number; readonly yUsd: number },
  anchorValueUsd: number,
): EntryLegsForMark {
  if (!Number.isFinite(anchorValueUsd) || !(anchorValueUsd > 0)) return {};
  const totalUsd = legs.xUsd + legs.yUsd;
  const tolerance = Math.max(1e-9, Math.abs(anchorValueUsd) * 1e-9);
  if (Math.abs(totalUsd - anchorValueUsd) <= tolerance) {
    return { entryAmountXUsd: legs.xUsd, entryAmountYUsd: legs.yUsd };
  }
  const scale = anchorValueUsd / totalUsd;
  const scaledX = legs.xUsd * scale;
  const scaledY = legs.yUsd * scale;
  if (!Number.isFinite(scaledX) || !Number.isFinite(scaledY)) return {};
  return {
    entryAmountXUsd: scaledX === 0 ? 0 : scaledX,
    entryAmountYUsd: scaledY === 0 ? 0 : scaledY,
  };
}

function originalEntryLegsForMark(args: PaperClmmMarkInput, anchorValueUsd: number) {
  const legs = validEntryLegs(args.entryAmountXUsd, args.entryAmountYUsd);
  return legs === null ? {} : scaleEntryLegsToAnchor(legs, anchorValueUsd);
}
/**
 * Quote-USD conversion for a legacy CLMM mark (#325): only when the valuation
 * anchor itself is stamped — its quote price is meaningless paired with the
 * legacy entry-anchor fallback. Unknown quote price (either side) → the
 * legacy mark exactly (see quoteAdjustedUsdValue).
 */
function quoteConvertedMarkUsd(lpValueUsd: number, args: PaperClmmMarkInput): number {
  if (positivePriceOrNull(args.valuationAnchorPriceUsd) === null) return lpValueUsd;
  return quoteAdjustedUsdValue(
    lpValueUsd,
    args.valuationAnchorQuotePriceUsd,
    args.currentQuotePriceUsd,
  );
}

function isPositiveFinitePrice(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value > 0;
}

/** Single-sided leg proof for an anchor outside the range, or null (fail closed). */
function outsideSingleSidedSide(args: PaperClmmMarkInput, anchorBinId: number): "x" | "y" | null {
  if (anchorBinId > args.upperBinId) {
    // Band below market: anchor above the range holds quote Y; entry legs
    // must prove a quote-only bid (X leg exactly zero, positive Y leg).
    return args.entryAmountXUsd === 0 && isPositiveFinitePrice(args.entryAmountYUsd) ? "y" : null;
  }
  if (anchorBinId < args.lowerBinId) {
    // Band above market: anchor below the range holds base X; entry legs
    // must prove a base-only offer (Y leg exactly zero, positive X leg).
    return args.entryAmountYUsd === 0 && isPositiveFinitePrice(args.entryAmountXUsd) ? "x" : null;
  }
  return null;
}

interface ResolvedPaperMarkAnchor {
  readonly anchorPriceUsd: number;
  readonly anchorBinId: number;
  readonly anchorValueUsd: number;
}

function resolvePaperMarkAnchor(args: PaperClmmMarkInput): ResolvedPaperMarkAnchor | null {
  const anchorPriceUsd = args.valuationAnchorPriceUsd ?? args.entryPriceUsd;
  const anchorBinId = args.valuationAnchorBinId ?? args.anchorBinId;
  const anchorValueUsd = args.valuationAnchorValueUsd ?? args.depositedUsd;
  if (anchorPriceUsd == null || anchorBinId == null) return null;
  if (!isClmmMarketPriced({ ...args, depositedUsd: anchorValueUsd })) return null;
  if (!isPositiveFinitePrice(anchorPriceUsd) || !Number.isFinite(anchorBinId)) return null;
  return { anchorPriceUsd, anchorBinId, anchorValueUsd };
}

function resolvePaperMarkEntryLegs(
  args: PaperClmmMarkInput,
  anchor: ResolvedPaperMarkAnchor,
  anchorInRange: boolean,
): { entryAmountXUsd?: number; entryAmountYUsd?: number } | null {
  if (anchorInRange) return originalEntryLegsForMark(args, anchor.anchorValueUsd);
  if (args.allowSingleSidedOutsideAnchor !== true) return null;
  const side = outsideSingleSidedSide(args, anchor.anchorBinId);
  if (side === null) return null;
  // Normalize the outside anchor to an all-Y (band below market) or all-X
  // (band above market) position at the stamped anchor value; the CLMM
  // normalization then converts/revalues the full position across the band
  // without relying on the legacy 50/50 fallback.
  return side === "y"
    ? { entryAmountXUsd: 0, entryAmountYUsd: anchor.anchorValueUsd }
    : { entryAmountXUsd: anchor.anchorValueUsd, entryAmountYUsd: 0 };
}

export function paperClmmMarkDetailsUsd(args: PaperClmmMarkInput): PaperClmmMarkDetails | null {
  const anchor = resolvePaperMarkAnchor(args);
  if (anchor === null) return null;
  const anchorInRange =
    anchor.anchorBinId >= args.lowerBinId && anchor.anchorBinId <= args.upperBinId;
  const entryLegs = resolvePaperMarkEntryLegs(args, anchor, anchorInRange);
  if (entryLegs === null) return null;
  const components = clmmPositionComponents({
    sizeUsd: anchor.anchorValueUsd,
    anchorPrice: anchor.anchorPriceUsd,
    anchorBinId: anchor.anchorBinId,
    lowerBinId: args.lowerBinId,
    upperBinId: args.upperBinId,
    currentPrice: args.currentPrice,
    ...entryLegs,
    binStep: args.binStep,
  });
  if (components.kind === "invalid") return null;
  const lpValueUsd = components.lpValueUsd;
  if (!(Number.isFinite(lpValueUsd) && lpValueUsd >= 0)) return null;
  // The CLMM value above is denominated in quote units (stored legs/anchor
  // value were USD at the anchor print, so dividing them by the anchor quote
  // price gives quote amounts, and the homogeneous CLMM math scales
  // identically) — convert it to USD at the current quote price.
  return {
    totalUsd: quoteConvertedMarkUsd(lpValueUsd, args),
    xLegUsd: quoteConvertedMarkUsd(components.xLegQuote, args),
    yLegUsd: quoteConvertedMarkUsd(components.yLegQuote, args),
  };
}

export function paperClmmMarkUsd(args: PaperClmmMarkInput): number | null {
  return paperClmmMarkDetailsUsd(args)?.totalUsd ?? null;
}

/** Live market inputs usable for CLMM pricing (positive size/price/step, ordered range). */
function isClmmMarketPriced(args: {
  readonly depositedUsd: number;
  readonly currentPrice: number;
  readonly binStep: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
}): boolean {
  if (!(args.depositedUsd > 0) || !(args.currentPrice > 0)) return false;
  if (!Number.isFinite(args.currentPrice) || !(args.binStep > 0)) return false;
  return args.upperBinId > args.lowerBinId;
}
