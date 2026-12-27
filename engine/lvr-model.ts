/**
 * Concentrated-liquidity LVR (loss-versus-rebalancing) and inventory-skew
 * model for the ENTER economic hurdle.
 *
 * Milionis, Moallemi, Roughgarden & Zhang (`arXiv:2208.06046`) show that a
 * full-range constant-product pool bleeds `σ²/8` of its value per unit time to
 * continuous arbitrage ("LVR"): the arbitrageur's profit is the LP's
 * adverse-selection cost even when price ends the window unchanged. A
 * concentrated DLMM band `[P_a, P_b]` holds the same liquidity over a narrower
 * price band, so its value function `V(P) = L(2√P − √P_a − P/√P_b)` is more
 * curved: with `LVR = (σ²/2)·P²·|V''(P)|`, the value-relative rate at the band's
 * geometric centre is `σ²/8 · 1/(1 − 1/√(P_b/P_a))`. That bracket is the
 * concentration factor — halving the band width roughly doubles LVR, so a
 * tight range on a violent pool can bleed faster than it earns fees.
 *
 * Avellaneda & Stoikov (`arXiv:1105.3115`) price inventory risk into a
 * market maker's reservation price: `γ·σ²·(T−t)·q` for risk aversion `γ`,
 * variance `σ²`, horizon `T` and dimensionless inventory imbalance
 * `q = tokenXShare − targetShare` in `[-1, 1]`. For an LP it quantifies the
 * urgency to widen or unwind when the position is loaded with volatile token X.
 *
 * Every helper is pure and fail-open: an unusable input returns `null`, and
 * `null` never rejects. Callers must pass MEASURED (datapi) fee APR and a
 * MEASURED volatility series — modeled or fabricated fees never reach here.
 */

/** Milliseconds per day; the volatility horizon the model is quoted in. */
const DAY_MS = 86_400_000;
/** DLMM bin step is quoted in basis points (1 bp = 0.01 %). */
const BPS_PER_UNIT = 10_000;
/** Full-range constant-product LVR coefficient (`σ² / 8` per day). */
const LVR_VARIANCE_COEFFICIENT = 8;
/** Calendar days per year used to annualize a daily fee yield. */
const DAYS_PER_YEAR = 365;
/**
 * Avellaneda–Stoikov risk-aversion prior for the inventory-skew DIAGNOSTIC.
 * `γ = 1` is the neutral unit prior; the metric is informational (`[lvr-gate]`
 * never rejects on inventory), so no calibrated operator knob exists yet.
 */
export const DEFAULT_LVR_RISK_AVERSION_GAMMA = 1;

function positiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function nonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export interface ConcentratedLvrMetrics {
  /** `1 / (1 − 1/√(P_b/P_a))` — `1` is full range, larger is tighter. */
  readonly concentrationFactor: number;
  /** Continuous LVR per day as a fraction of position value (0.02 = 2 %/day). */
  readonly lvrDailyPct: number;
  /** Measured fee yield per day as a fraction of TVL (0.02 = 2 %/day). */
  readonly feeDailyPct: number;
  /** `feeDailyPct / lvrDailyPct` — 1.0 is the mathematical break-even line. */
  readonly feeToLvrRatio: number;
  /** `feeDailyPct − lvrDailyPct` — positive means fees outrun LVR. */
  readonly netFeeOverLvrDailyPct: number;
}

export interface ConcentratedLvrInput {
  /** Realized daily volatility of the pool price as a fraction (0.02 = 2 %). */
  readonly realizedDailyVol: number;
  /** DLMM bin step in basis points (e.g. 100 for 1 %). */
  readonly binStep: number;
  /** Full band width in bin steps (`upperBinId − lowerBinId`). */
  readonly rangeWidthBins: number;
  /** Measured (datapi) annualized fee APR in percent (100 = 100 %/yr). */
  readonly feeAprPct: number;
}

function concentratedLvrFromValidInput(
  realizedDailyVol: number,
  binStep: number,
  rangeWidthBins: number,
  feeAprPct: number,
): ConcentratedLvrMetrics | null {
  // P_b / P_a over the band: bins are geometric steps of (1 + binStep/1e4).
  const priceRatio = Math.pow(1 + binStep / BPS_PER_UNIT, rangeWidthBins);
  if (!(positiveFinite(priceRatio) && priceRatio > 1)) return null;
  const concentrationFactor = 1 / (1 - 1 / Math.sqrt(priceRatio));
  if (!positiveFinite(concentrationFactor)) return null;
  const lvrDailyPct =
    ((realizedDailyVol * realizedDailyVol) / LVR_VARIANCE_COEFFICIENT) * concentrationFactor;
  if (!positiveFinite(lvrDailyPct)) return null;
  const feeDailyPct = feeAprPct / 100 / DAYS_PER_YEAR;
  if (!nonNegativeFinite(feeDailyPct)) return null;
  const feeToLvrRatio = feeDailyPct / lvrDailyPct;
  if (!Number.isFinite(feeToLvrRatio)) return null;
  return {
    concentrationFactor,
    lvrDailyPct,
    feeDailyPct,
    feeToLvrRatio,
    netFeeOverLvrDailyPct: feeDailyPct - lvrDailyPct,
  };
}

/**
 * Closed-form LVR of a concentrated band, or `null` when any input cannot
 * support the model (non-finite/non-positive volatility, bin step or width, a
 * non-finite/negative fee APR, or an overflowed price ratio).
 */
export function computeConcentratedLvr(input: ConcentratedLvrInput): ConcentratedLvrMetrics | null {
  const { realizedDailyVol, binStep, rangeWidthBins, feeAprPct } = input;
  if (!positiveFinite(realizedDailyVol)) return null;
  if (!positiveFinite(binStep)) return null;
  if (!positiveFinite(rangeWidthBins)) return null;
  if (!nonNegativeFinite(feeAprPct)) return null;
  return concentratedLvrFromValidInput(realizedDailyVol, binStep, rangeWidthBins, feeAprPct);
}

export interface InventorySkewRisk {
  /** Clamped `tokenXShare − targetShare` in `[-1, 1]`. */
  readonly inventoryImbalance: number;
  /** Clamped `γ·σ²·T·q` — inventory pressure on the reservation price
   *  (positive = loaded with token X, negative = loaded with token Y). */
  readonly reservationSkewPct: number;
  /** `γ·σ²·T` — the inventory-independent variance cost over the horizon. */
  readonly varianceTerm: number;
}

export interface InventorySkewInput {
  /** Fraction of position value held in token X at entry (0–1). */
  readonly tokenXShare: number;
  /** Balanced target share (0.5 for a two-sided entry). */
  readonly targetShare: number;
  /** Realized daily volatility of the pool price as a fraction. */
  readonly realizedDailyVol: number;
  /** Expected holding horizon in days. */
  readonly horizonDays: number;
  /** Risk aversion `γ` (0 = risk-neutral). */
  readonly riskAversionGamma: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function inventorySkewInputsUsable(input: InventorySkewInput): boolean {
  return (
    Number.isFinite(input.tokenXShare) &&
    Number.isFinite(input.targetShare) &&
    positiveFinite(input.realizedDailyVol) &&
    positiveFinite(input.horizonDays) &&
    nonNegativeFinite(input.riskAversionGamma)
  );
}

/**
 * Avellaneda–Stoikov inventory skew, or `null` when the inputs cannot support
 * it (non-finite shares, non-positive volatility/horizon, negative γ).
 * `q = 0` (balanced inventory) always yields zero skew.
 */
export function computeInventorySkewRisk(input: InventorySkewInput): InventorySkewRisk | null {
  if (!inventorySkewInputsUsable(input)) return null;
  const inventoryImbalance = clamp(
    clamp(input.tokenXShare, 0, 1) - clamp(input.targetShare, 0, 1),
    -1,
    1,
  );
  const varianceTerm =
    input.riskAversionGamma * (input.realizedDailyVol * input.realizedDailyVol) * input.horizonDays;
  if (!nonNegativeFinite(varianceTerm)) return null;
  return {
    inventoryImbalance,
    reservationSkewPct: clamp(varianceTerm * inventoryImbalance, -1, 1),
    varianceTerm,
  };
}

export interface RealizedDailyVolInput {
  /** Active bin ids, oldest → newest (one observation per scan cycle). */
  readonly binIds: ReadonlyArray<number>;
  /** DLMM bin step in basis points. */
  readonly binStep: number;
  /** Wall-clock spacing between two observations (the scan cadence). */
  readonly stepMs: number;
}

/** Per-step geometric returns of the active-bin series. */
function binStepReturns(binIds: ReadonlyArray<number>, binStep: number): number[] {
  const returns: number[] = [];
  for (let index = 1; index < binIds.length; index += 1) {
    const previous = binIds[index - 1];
    const current = binIds[index];
    if (previous === undefined || current === undefined) continue;
    if (!Number.isFinite(previous) || !Number.isFinite(current)) continue;
    returns.push(Math.pow(1 + binStep / BPS_PER_UNIT, current - previous) - 1);
  }
  return returns;
}

function populationSigma(values: ReadonlyArray<number>): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Measured daily return volatility from the active-bin series: per-step
 * geometric returns `(1 + binStep/1e4)^Δbin − 1`, population σ, then
 * random-walk √t scaling to one day. `null` without at least two returns or
 * with non-positive bin step / cadence; a genuinely flat series measures `0`.
 */
export function computeRealizedDailyVol(input: RealizedDailyVolInput): number | null {
  if (!positiveFinite(input.binStep)) return null;
  if (!positiveFinite(input.stepMs)) return null;
  const sigma = populationSigma(binStepReturns(input.binIds, input.binStep));
  if (sigma === null) return null;
  const daily = sigma * Math.sqrt(DAY_MS / input.stepMs);
  return nonNegativeFinite(daily) ? daily : null;
}

export interface LvrFeeHurdleInput extends ConcentratedLvrInput {
  /** Reject when `feeToLvrRatio` falls below this. `<= 0` disables the gate. */
  readonly minFeeToLvrRatio: number;
  /**
   * Precomputed metrics for a caller that already ran `computeConcentratedLvr`
   * (avoids a duplicate calculation); absent recomputes from the inputs.
   */
  readonly metrics?: ConcentratedLvrMetrics | null | undefined;
}

export interface LvrFeeHurdleVerdict {
  /** False only for a known, enabled floor the ratio sits below. */
  readonly allowed: boolean;
  /** `[lvr-gate]` reasoning when rejected; null otherwise. */
  readonly reasoning: string | null;
  /** Computed LVR metrics (null when the inputs are unusable). */
  readonly metrics: ConcentratedLvrMetrics | null;
}

function formatPct(fraction: number): string {
  return `${(fraction * 100).toFixed(3)}%/day`;
}

function rejectionReason(metrics: ConcentratedLvrMetrics, minFeeToLvrRatio: number): string {
  return (
    `[lvr-gate] fee/LVR ratio ${metrics.feeToLvrRatio.toFixed(3)} < floor ` +
    `${minFeeToLvrRatio} — ` +
    `measured fee yield ${formatPct(metrics.feeDailyPct)} vs concentrated LVR ` +
    `${formatPct(metrics.lvrDailyPct)} (concentration ` +
    `${metrics.concentrationFactor.toFixed(3)}×, net ${formatPct(metrics.netFeeOverLvrDailyPct)}); ` +
    `continuous arbitrage outruns the range's fee yield`
  );
}

/**
 * Evaluate the `[lvr-gate]` hurdle. A non-finite or non-positive
 * `minFeeToLvrRatio` is disabled (allowed, metrics still returned for
 * visibility); unusable model inputs fail open (allowed, metrics null); only a
 * KNOWN fee-to-LVR ratio below the floor rejects.
 */
export function evaluateLvrFeeHurdle(input: LvrFeeHurdleInput): LvrFeeHurdleVerdict {
  const metrics = input.metrics !== undefined ? input.metrics : computeConcentratedLvr(input);
  if (!positiveFinite(input.minFeeToLvrRatio)) {
    return { allowed: true, reasoning: null, metrics };
  }
  if (metrics === null) return { allowed: true, reasoning: null, metrics: null };
  if (metrics.feeToLvrRatio >= input.minFeeToLvrRatio) {
    return { allowed: true, reasoning: null, metrics };
  }
  return {
    allowed: false,
    reasoning: rejectionReason(metrics, input.minFeeToLvrRatio),
    metrics,
  };
}
