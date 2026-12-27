/**
 * Pure capital-efficiency math for the live Meteora DLMM Pro lane.
 *
 * Motivated by the live `Eurce6Gk…` (`TAPP/SOL`) audit: a $25 ticket spread
 * across 3,200 ticks collected a decayed fee run-rate while the position sat
 * out-of-range ABOVE the band earning $0/hr. None of this touches I/O or
 * persistence — the cycle/hook own Effect wiring and the read-only adapter
 * owns provider parsing.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Finite fallback round-trip cost when the live SOL price is unavailable. */
const ROUND_TRIP_COST_FLOOR_USD = 0.35;
/** Lamport-scale entry overhead measured on funded DLMM Pro entries (~0.005 SOL). */
const ENTRY_OVERHEAD_SOL = 0.005;

/** Raw windowed fee prints carried by the DLMM Pro API (`fees.{1h,4h,12h,24h}`). */
export interface DlmmProWindowFeesInput {
  readonly fees1hUsd?: number | null;
  readonly fees4hUsd?: number | null;
  readonly fees12hUsd?: number | null;
  readonly fees24hUsd?: number | null;
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function finitePositive(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function annualizedDaily(
  value: number | null | undefined,
  perDayMultiplier: number,
): number | null {
  const print = finiteNonNegative(value);
  if (print === null) return null;
  const daily = print * perDayMultiplier;
  return finiteNonNegative(daily);
}

/**
 * Stable daily fee run-rate: the MIN of every available finite non-negative
 * annualized window rate (`fees1h × 24`, `fees4h × 6`, `fees12h × 2`,
 * `fees24h`). Null when no window is usable.
 *
 * A 24h burst that already decayed is rejected by the short windows instead of
 * admitting a pool on stale yield.
 */
export function computeStableDailyFeesUsd(windows: DlmmProWindowFeesInput): number | null {
  const rates: number[] = [];
  const hourly = annualizedDaily(windows.fees1hUsd, 24);
  if (hourly !== null) rates.push(hourly);
  const fourHour = annualizedDaily(windows.fees4hUsd, 6);
  if (fourHour !== null) rates.push(fourHour);
  const twelveHour = annualizedDaily(windows.fees12hUsd, 2);
  if (twelveHour !== null) rates.push(twelveHour);
  const twentyFourHour = annualizedDaily(windows.fees24hUsd, 1);
  if (twentyFourHour !== null) rates.push(twentyFourHour);
  return rates.length === 0 ? null : Math.min(...rates);
}

/** `(stableDailyFeesUsd / tvlUsd) * 365 * 100`; null when either input is unusable. */
function computeStableFeeAprPct(
  stableDailyFeesUsd: number | null | undefined,
  tvlUsd: number | null | undefined,
): number | null {
  const daily = finiteNonNegative(stableDailyFeesUsd);
  const tvl = finitePositive(tvlUsd);
  if (daily === null || tvl === null) return null;
  const apr = (daily / tvl) * 365 * 100;
  return Number.isFinite(apr) && apr >= 0 ? apr : null;
}

/** Structural subset of a live entry candidate needed to rank it by fee yield. */
interface CandidateOrderInput extends DlmmProWindowFeesInput {
  readonly poolAddress: string;
  readonly expectedFeeAprPct: number | null;
  readonly tvlUsd: number | null;
}

/**
 * ONE scalar sort key per candidate: measured stable fee APR, else the
 * 24h/scheduled expected APR, else `-1`. A single key keeps the comparator
 * transitive when only SOME candidates have measured windows — the old
 * pair-wise fallback could cycle (`B < A < C < B`) across mixed candidates.
 */
function candidateSortApr(candidate: CandidateOrderInput): number {
  return (
    computeStableFeeAprPct(computeStableDailyFeesUsd(candidate), candidate.tvlUsd) ??
    candidate.expectedFeeAprPct ??
    -1
  );
}

/**
 * Deterministic live entry order: highest sort-key APR first, then TVL, then
 * pool address as the total tie-breaker. The scalar key makes this a strict
 * weak ordering even across mixed measured + unmeasured candidates.
 */
export function candidateOrder(a: CandidateOrderInput, b: CandidateOrderInput): number {
  const apr = candidateSortApr(b) - candidateSortApr(a);
  if (apr !== 0) return apr;
  const tvl = (b.tvlUsd ?? -1) - (a.tvlUsd ?? -1);
  if (tvl !== 0) return tvl;
  return a.poolAddress.localeCompare(b.poolAddress);
}

interface OverheadPaybackGateInput {
  readonly stableDailyFeesUsd: number | null;
  readonly tvlUsd: number | null;
  readonly ticketUsd: number;
  readonly maxHoldMs: number;
  readonly estimatedRoundTripCostUsd: number;
  readonly minPaybackMultiple: number;
}

interface OverheadPaybackGateVerdict {
  readonly pass: boolean;
  readonly reason: string | null;
  readonly stableDailyFeesUsd: number | null;
  readonly stableFeeAprPct: number | null;
  readonly projectedWindowFeesUsd: number | null;
  readonly requiredFeesUsd: number | null;
  readonly paybackHours: number | null;
}

function paybackDisabled(): OverheadPaybackGateVerdict {
  return {
    pass: true,
    reason: null,
    stableDailyFeesUsd: null,
    stableFeeAprPct: null,
    projectedWindowFeesUsd: null,
    requiredFeesUsd: null,
    paybackHours: null,
  };
}

function paybackRejected(
  reason: string,
  fields: Omit<OverheadPaybackGateVerdict, "pass" | "reason">,
): OverheadPaybackGateVerdict {
  return { pass: false, reason, ...fields };
}

/**
 * Projected-fee payback against the estimated round-trip overhead.
 *
 * Disabled (pass) when `minPaybackMultiple <= 0`. With the gate armed, an
 * unmeasured window print fails CLOSED (`[overhead-payback] measured window
 * fees unavailable`) rather than silently passing a legacy/mock candidate.
 */
// oxlint-disable-next-line complexity -- ordered fail-closed validation of every payback input.
export function evaluateOverheadPaybackGate(
  input: OverheadPaybackGateInput,
): OverheadPaybackGateVerdict {
  const multiple = input.minPaybackMultiple;
  if (!Number.isFinite(multiple) || multiple <= 0) return paybackDisabled();

  const stable = finiteNonNegative(input.stableDailyFeesUsd);
  const emptyFields = {
    stableDailyFeesUsd: stable,
    stableFeeAprPct: null,
    projectedWindowFeesUsd: null,
    requiredFeesUsd: null,
    paybackHours: null,
  } as const;
  if (stable === null) {
    return paybackRejected("[overhead-payback] measured window fees unavailable", emptyFields);
  }
  const tvl = finitePositive(input.tvlUsd);
  const ticket = finitePositive(input.ticketUsd);
  const holdMs = finitePositive(input.maxHoldMs);
  const roundTripCost = finiteNonNegative(input.estimatedRoundTripCostUsd);
  if (tvl === null || ticket === null || holdMs === null || roundTripCost === null) {
    return paybackRejected(
      "[overhead-payback] inputs are unmeasured (ticket, TVL, hold window or round-trip cost)",
      emptyFields,
    );
  }

  const stableFeeAprPct = computeStableFeeAprPct(stable, tvl);
  const projectedWindowFeesUsd = stable * (ticket / tvl) * (holdMs / DAY_MS);
  const requiredFeesUsd = roundTripCost * multiple;
  const paybackHours = requiredFeesUsd > 0 ? (requiredFeesUsd / (stable * (ticket / tvl))) * 24 : 0;
  const fields = {
    stableDailyFeesUsd: stable,
    stableFeeAprPct,
    projectedWindowFeesUsd,
    requiredFeesUsd,
    paybackHours: Number.isFinite(paybackHours) ? paybackHours : null,
  } as const;
  if (!Number.isFinite(projectedWindowFeesUsd) || projectedWindowFeesUsd < requiredFeesUsd) {
    // `paybackHours` is null when stable fees are exactly zero (infinite
    // payback) — printing `0.0h` there would invert the meaning.
    const paybackLabel = fields.paybackHours === null ? "∞" : `${fields.paybackHours.toFixed(1)}h`;
    return paybackRejected(
      `[overhead-payback] projected $${projectedWindowFeesUsd.toFixed(3)} over ` +
        `${(holdMs / HOUR_MS).toFixed(1)}h < required $${requiredFeesUsd.toFixed(3)} ` +
        `(${multiple}× round trip); payback ≈ ${paybackLabel}`,
      fields,
    );
  }
  return { pass: true, reason: null, ...fields };
}

/**
 * Live range half-width: an opt-in live override > 0 wins; otherwise the
 * DLMM Pro paper setting (and its 0.15 fallback when unset) is inherited.
 */
export function resolveLiveRangeHalfWidthPct(liveOverride: number, paperValue: number): number {
  return finitePositive(liveOverride) ?? paperValue;
}

/** Live hold timebox: an opt-in live override > 0 wins; otherwise paper hours. */
export function resolveLiveMaxHoldMs(liveHours: number, paperHours: number): number {
  const hours = finitePositive(liveHours) ?? finitePositive(paperHours) ?? 12;
  return hours * HOUR_MS;
}

/**
 * Round-trip overhead estimate for a live ticket: measured entry overhead
 * (`~0.005 SOL` at the cycle SOL price) plus the modeled close swap and the
 * entry+exit transaction costs. A missing SOL price drops only the unknown SOL
 * leg: the known swap + tx costs are preserved above the finite `$0.35` floor
 * instead of collapsing a large ticket's known costs to the floor.
 */
export function estimateDlmmProRoundTripCostUsd(input: {
  readonly solPriceUsd: number | null;
  readonly ticketUsd: number;
  readonly swapCostPct: number;
  readonly txCostUsd: number;
}): number {
  const solPrice = finitePositive(input.solPriceUsd);
  const ticket = finitePositive(input.ticketUsd);
  if (ticket === null) return ROUND_TRIP_COST_FLOOR_USD;
  const swapPct = finiteNonNegative(input.swapCostPct) ?? 0;
  const txCost = finiteNonNegative(input.txCostUsd) ?? 0;
  const knownCostUsd = swapPct * ticket + txCost * 2;
  if (solPrice === null) {
    const fallback = Math.max(ROUND_TRIP_COST_FLOOR_USD, knownCostUsd);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : ROUND_TRIP_COST_FLOOR_USD;
  }
  const total = ENTRY_OVERHEAD_SOL * solPrice + knownCostUsd;
  return Number.isFinite(total) && total > 0 ? total : ROUND_TRIP_COST_FLOOR_USD;
}

/**
 * Above-range idle tracker transition. Called only when the pool's active
 * tick was read cleanly: stamp the first cycle above `upperTick`, keep the
 * original stamp while price stays above, and clear it as soon as price
 * returns inside the band. Unreadable ticks preserve the prior state.
 */
export function nextAboveRangeSinceMs(input: {
  readonly currentTick: number | null;
  readonly upperTick: number;
  readonly priorSinceMs: number | null;
  readonly nowMs: number;
}): number | null {
  const prior = finiteNonNegative(input.priorSinceMs);
  const currentTick = input.currentTick;
  if (currentTick === null || !Number.isSafeInteger(currentTick)) return prior;
  if (!Number.isSafeInteger(input.upperTick)) return prior;
  if (currentTick <= input.upperTick) return null;
  return prior ?? input.nowMs;
}

/** Take-profit target vs the estimated round-trip cost of one ticket. */
export interface TakeProfitCostHurdleVerdict {
  /** True when the TP target does not clear the modeled round-trip cost. */
  readonly belowCost: boolean;
  /** Round-trip cost as a fraction of the ticket; null when unmeasurable. */
  readonly roundTripCostPct: number | null;
}

/**
 * A take-profit target that does not clear the modeled round-trip cost
 * (`entry overhead + swap/slippage + both transactions`) cannot pay for itself:
 * the position exits at "profit" while the wallet is still net negative. Field
 * basis (2026-12-27): a 1% TP on a $25 canary against a $0.43 round trip
 * (1.72%) sold winners into losses.
 *
 * Advisory only (the EXIT itself stays correct once the target is reached):
 * a disabled target (`takeProfitPct <= 0`) or an unmeasured ticket/cost never
 * reports below-cost, so a legacy profile is not nagged with a fabricated
 * hurdle.
 */
export function takeProfitBelowRoundTripCost(input: {
  readonly takeProfitPct: number;
  readonly estimatedRoundTripCostUsd: number | null;
  readonly ticketUsd: number;
}): TakeProfitCostHurdleVerdict {
  const takeProfit = finitePositive(input.takeProfitPct);
  const ticket = finitePositive(input.ticketUsd);
  const roundTripCost = finiteNonNegative(input.estimatedRoundTripCostUsd);
  if (takeProfit === null || ticket === null || roundTripCost === null) {
    return { belowCost: false, roundTripCostPct: null };
  }
  const roundTripCostPct = roundTripCost / ticket;
  if (!Number.isFinite(roundTripCostPct)) {
    return { belowCost: false, roundTripCostPct: null };
  }
  return { belowCost: takeProfit <= roundTripCostPct, roundTripCostPct };
}
