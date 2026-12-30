/**
 * Pure Net-EV entry scorer (Wave 5).
 *
 * Field evidence (2026-12-30, live 30d proof, 156 trades): entry overhead
 * averaged $1.29/trade against $0.715/trade gross fees on small tickets —
 * a position has to clear its round-trip cost AND its expected IL before the
 * fee stream is actually profit. Existing gates each price one leg of that
 * equation (fees in `[expected-profit]`, LVR in `[lvr-gate]`, exit slippage
 * in `[exit-impact]`); this scorer prices all three in the SAME currency and
 * unit of time so the ENTER decision sees one number:
 *
 *   netEvUsd = expectedFeeCaptureUsd
 *            − expectedIlUsd
 *            − measuredRoundTripCostUsd
 *
 *   expectedFeeCaptureUsd    = measuredStableDailyFeesUsd × rangeShare × holdDays
 *   expectedIlUsd            = ticketSizeUsd × lvrRate(priceVolBps, binStepBps, rangeWidthBins) × holdDays
 *   measuredRoundTripCostUsd = ticketSizeUsd × roundTripCostBps / 10000
 *
 * Every input is passed explicitly (no config imports, no IO). Fail-closed:
 * unmeasured fees, volatility, range geometry or costs yield `unknown-ev`
 * (never a fabricated $0.00, never an implicit pass). The gate is opt-in
 * (`NET_EV_ENTRY_GATE_ENABLED`, default false) for paper A/B first.
 */

const BPS_PER_UNIT = 10_000;
/** Hours per day; the fee/IL rates are quoted daily and scaled to the hold. */
const HOURS_PER_DAY = 24;
/** Full-range constant-product LVR coefficient (`σ² / 8` per day). */
const LVR_VARIANCE_COEFFICIENT = 8;

export interface NetEvBreakdown {
  /** `expectedFeesUsd − expectedIlUsd − roundTripCostUsd`; null when unknown. */
  readonly netEvUsd: number | null;
  readonly expectedFeesUsd: number | null;
  readonly expectedIlUsd: number | null;
  readonly roundTripCostUsd: number | null;
  /** `expectedFeesUsd / roundTripCostUsd`; null when either is unknown. */
  readonly feeToCostRatio: number | null;
  readonly holdHours: number | null;
}

export type NetEvVerdict =
  | { readonly outcome: "allow"; readonly breakdown: NetEvBreakdown }
  | { readonly outcome: "reject"; readonly reason: string; readonly breakdown: NetEvBreakdown }
  | {
      readonly outcome: "unknown-ev";
      readonly reason: string;
      readonly breakdown: NetEvBreakdown;
    };

export interface NetEvScorerInput {
  /** Measured (datapi) stable daily fee stream of the pool, USD. */
  readonly measuredStableDailyFeesUsd: number | null | undefined;
  /** Fraction of pool fees this position's range captures, in (0, 1]. */
  readonly rangeShare: number | null | undefined;
  /** Hold hours priced (1..4). */
  readonly holdHours: number | null | undefined;
  /** Measured daily price volatility of the pool, in basis points. */
  readonly priceVolBps: number | null | undefined;
  /** DLMM bin step in basis points (e.g. 100 for 1%). */
  readonly binStepBps: number | null | undefined;
  /** Full band width in bins (`upperBinId − lowerBinId`). */
  readonly rangeWidthBins: number | null | undefined;
  /** Finalized entry ticket, USD. */
  readonly ticketSizeUsd: number | null | undefined;
  /** Measured round-trip cost in basis points of the ticket. */
  readonly roundTripCostBps: number | null | undefined;
  /** Reject when `netEvUsd < minNetUsd`. */
  readonly minNetUsd: number;
  /** Reject when the fee/cost ratio is below this (<= 0 disables the leg). */
  readonly minFeeToCostRatio: number;
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function usd(value: number | null): string {
  return value === null ? "unknown" : `$${value.toFixed(4)}`;
}

/**
 * Measured round-trip cost in USD for a ticket, from the measured cost in
 * basis points of the ticket. A measured zero cost is preserved (never
 * converted to unknown). Null when either input is unusable.
 */
function measuredRoundTripCostUsd(
  ticketSizeUsd: number | null | undefined,
  roundTripCostBps: number | null | undefined,
): number | null {
  if (!isPositiveFinite(ticketSizeUsd)) return null;
  if (!isNonNegativeFinite(roundTripCostBps)) return null;
  const cost = (ticketSizeUsd * roundTripCostBps) / BPS_PER_UNIT;
  return Number.isFinite(cost) ? cost : null;
}

/**
 * Expected fee capture in USD over `holdHours` from the measured stable daily
 * fee stream and the position's share of it. Null on unusable inputs.
 */
function expectedFeeCaptureUsd(input: {
  readonly measuredStableDailyFeesUsd: number | null | undefined;
  readonly rangeShare: number | null | undefined;
  readonly holdHours: number | null | undefined;
}): number | null {
  const { measuredStableDailyFeesUsd, rangeShare, holdHours } = input;
  if (!isNonNegativeFinite(measuredStableDailyFeesUsd)) return null;
  if (!isPositiveFinite(rangeShare) || rangeShare > 1) return null;
  if (!isPositiveFinite(holdHours)) return null;
  const value = measuredStableDailyFeesUsd * rangeShare * (holdHours / HOURS_PER_DAY);
  return Number.isFinite(value) ? value : null;
}

/**
 * Concentrated-liquidity expected IL over the hold, as a fraction of the
 * position value. Same closed form as `engine/lvr-model.ts`: continuous LVR
 * rate `(σ_daily² / 8) × 1/(1 − 1/√(P_b/P_a))` on the geometric DLMM band
 * `P_b/P_a = (1 + binStep/10000)^rangeWidthBins`, scaled by
 * `holdHours / 24`. Returns 0 for a measured flat (zero-volatility) series;
 * null on unusable geometry.
 */
function expectedIlFraction(input: {
  readonly priceVolBps: number | null | undefined;
  readonly binStepBps: number | null | undefined;
  readonly rangeWidthBins: number | null | undefined;
  readonly holdHours: number | null | undefined;
}): number | null {
  const { priceVolBps, binStepBps, rangeWidthBins, holdHours } = input;
  if (!isNonNegativeFinite(priceVolBps)) return null;
  if (!isPositiveFinite(binStepBps) || !isPositiveFinite(rangeWidthBins)) return null;
  if (!isPositiveFinite(holdHours)) return null;
  const priceRatio = Math.pow(1 + binStepBps / BPS_PER_UNIT, rangeWidthBins);
  if (!(Number.isFinite(priceRatio) && priceRatio > 1)) return null;
  const concentrationFactor = 1 / (1 - 1 / Math.sqrt(priceRatio));
  if (!isPositiveFinite(concentrationFactor)) return null;
  const dailyVol = priceVolBps / BPS_PER_UNIT;
  const dailyLvrRate = ((dailyVol * dailyVol) / LVR_VARIANCE_COEFFICIENT) * concentrationFactor;
  const fraction = dailyLvrRate * (holdHours / HOURS_PER_DAY);
  return Number.isFinite(fraction) ? fraction : null;
}

/**
 * Expected IL in USD over the hold for the ticket. Null when volatility,
 * range geometry, hold or ticket size is unknown/unusable.
 */
function expectedIlUsd(input: {
  readonly ticketSizeUsd: number | null | undefined;
  readonly priceVolBps: number | null | undefined;
  readonly binStepBps: number | null | undefined;
  readonly rangeWidthBins: number | null | undefined;
  readonly holdHours: number | null | undefined;
}): number | null {
  if (!isPositiveFinite(input.ticketSizeUsd)) return null;
  const fraction = expectedIlFraction({
    priceVolBps: input.priceVolBps,
    binStepBps: input.binStepBps,
    rangeWidthBins: input.rangeWidthBins,
    holdHours: input.holdHours,
  });
  if (fraction === null) return null;
  const value = input.ticketSizeUsd * fraction;
  return Number.isFinite(value) ? value : null;
}

function resolveHoldHours(holdHours: number | null | undefined): number | null {
  if (!isPositiveFinite(holdHours)) return null;
  return holdHours >= 1 && holdHours <= 4 ? holdHours : null;
}

function resolveMeasuredCost(
  ticketSizeUsd: number | null | undefined,
  roundTripCostBps: number | null | undefined,
): number | null {
  if (!isNonNegativeFinite(roundTripCostBps)) return null;
  return measuredRoundTripCostUsd(ticketSizeUsd, roundTripCostBps);
}

function breakdownLine(breakdown: NetEvBreakdown): string {
  return (
    `netEvUsd=${usd(breakdown.netEvUsd)} expectedFeesUsd=${usd(breakdown.expectedFeesUsd)} ` +
    `expectedIlUsd=${usd(breakdown.expectedIlUsd)} roundTripCostUsd=${usd(breakdown.roundTripCostUsd)}`
  );
}

function minNetRejection(breakdown: NetEvBreakdown, minNetUsd: number): NetEvVerdict | null {
  if (breakdown.netEvUsd === null || breakdown.netEvUsd >= minNetUsd) return null;
  const reason =
    `[net-ev] netEvUsd=${usd(breakdown.netEvUsd)} < NET_EV_MIN_USD ${usd(minNetUsd)} ` +
    `(${breakdownLine(breakdown)} holdHours=${breakdown.holdHours}) — ENTER refused`;
  return { outcome: "reject", reason, breakdown };
}

function feeToCostRejection(
  breakdown: NetEvBreakdown,
  minFeeToCostRatio: number,
): NetEvVerdict | null {
  const ratio = breakdown.feeToCostRatio;
  if (!(minFeeToCostRatio > 0) || ratio === null || ratio >= minFeeToCostRatio) return null;
  const reason =
    `[net-ev] expectedFeesUsd/roundTripCostUsd ratio ${ratio.toFixed(2)} < ` +
    `NET_EV_MIN_FEE_TO_COST_RATIO ${minFeeToCostRatio.toFixed(2)} ` +
    `(${breakdownLine(breakdown)}) — ENTER refused`;
  return { outcome: "reject", reason, breakdown };
}

/**
 * Build the breakdown from the three component USD figures. A zero measured
 * cost yields an infinite fee/cost ratio when fees are positive (the ratio
 * leg passes; the net-EV floor still governs) and 0 when fees are also zero.
 */
function buildBreakdown(
  fees: number | null,
  il: number | null,
  cost: number | null,
  holdHours: number | null,
): NetEvBreakdown {
  let netEvUsd: number | null = null;
  if (fees !== null && il !== null && cost !== null) netEvUsd = fees - il - cost;
  let feeToCostRatio: number | null = null;
  if (fees !== null && cost !== null)
    feeToCostRatio = cost > 0 ? fees / cost : fees > 0 ? Infinity : 0;
  return {
    netEvUsd,
    expectedFeesUsd: fees,
    expectedIlUsd: il,
    roundTripCostUsd: cost,
    feeToCostRatio,
    holdHours,
  };
}

function missingInputs(fees: number | null, il: number | null, cost: number | null): string[] {
  const missing: string[] = [];
  if (fees === null) missing.push("measured stable fees/range share");
  if (il === null) missing.push("measured volatility/range geometry");
  if (cost === null) missing.push("measured round-trip cost");
  return missing;
}

/**
 * Score one ENTER candidate. Fails closed (`unknown-ev`) when the measured
 * fee stream, range share, volatility, range geometry, ticket size or
 * measured round-trip cost is unavailable; otherwise rejects when the net EV
 * is under `minNetUsd` or the fee/cost ratio is under `minFeeToCostRatio`.
 */
export function scoreNetEvEntry(input: NetEvScorerInput): NetEvVerdict {
  const holdHours = resolveHoldHours(input.holdHours);
  const fees = expectedFeeCaptureUsd({
    measuredStableDailyFeesUsd: input.measuredStableDailyFeesUsd,
    rangeShare: input.rangeShare,
    holdHours,
  });
  const il = expectedIlUsd({
    ticketSizeUsd: input.ticketSizeUsd,
    priceVolBps: input.priceVolBps,
    binStepBps: input.binStepBps,
    rangeWidthBins: input.rangeWidthBins,
    holdHours,
  });
  const cost = resolveMeasuredCost(input.ticketSizeUsd, input.roundTripCostBps);
  const breakdown = buildBreakdown(fees, il, cost, holdHours);
  const unknownParts = missingInputs(fees, il, cost);
  if (unknownParts.length > 0 || breakdown.netEvUsd === null) {
    const reason =
      `[net-ev] unknown-ev: ${unknownParts.join(", ")} unavailable — ENTER refused fail-closed ` +
      `(${breakdownLine(breakdown)})`;
    return { outcome: "unknown-ev", reason, breakdown };
  }
  const minNetUsd = Number.isFinite(input.minNetUsd) ? input.minNetUsd : 0;
  const minRatio = Number.isFinite(input.minFeeToCostRatio) ? input.minFeeToCostRatio : 0;
  return (
    minNetRejection(breakdown, minNetUsd) ??
    feeToCostRejection(breakdown, minRatio) ?? { outcome: "allow", breakdown }
  );
}
