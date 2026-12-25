/** @file Net fee-capture model (Robinhood rule 3): rank pools by expected NET
 * fee velocity per deployed dollar, not raw APR.
 *
 * Pure + unit-testable + deterministic. No config imports, no IO, no
 * dependencies — the caller (market runner / screener) passes every value
 * explicitly; config-service fields arrive here as plain numbers.
 *
 * The pipeline:
 *
 * - activeShareEstimate: what fraction of the pool's fee flow a position
 *   captures, from rank-time inputs only (size, TVL, range width).
 * - netFeeVelocityUsd: that share, de-risked by time-in-range, minus one
 *   daily harvest cost, net of swap/conversion cost, per deployed dollar.
 * - runnerNetAprPct: the same floored math annualized, for runner decisions.
 *
 * Every function fails closed: non-positive or non-finite required inputs
 * produce 0 — a degenerate pool never ranks above a healthy one.
 */

import type { PoolState } from "./types.js";

interface ActiveShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  /** Half-width of the position's bin range, in bins (DLMM bin units). */
  readonly rangeHalfWidthBins: number;
  /** DLMM bin step in basis points (e.g. 20, 40, 80, 100, 200). */
  readonly binStep: number;
}

interface NetFeeVelocityParams {
  /** Gross pool fees over the trailing 24h, USD. */
  readonly fees24hUsd: number;
  /** Fraction of pool fees the position captures, in [0, 1] (activeShareEstimate). */
  readonly shareEstimate: number;
  /** Cost of one harvest (claim + convert) transaction, USD. */
  readonly harvestCostUsd: number;
  /** Conversion/swap cost as a fraction, in [0, 1] (0.05 = 5%). */
  readonly conversionCostPct: number;
  /** Deployed position size, USD. */
  readonly positionSizeUsd: number;
  /** Expected fraction of time the price spends in range, in [0, 1] (0.9 = 90%). */
  readonly timeInRangePct: number;
}

interface RunnerNetAprParams {
  /** Measured pool fees / TVL, annualized percent (e.g. 120 = 120% APR). */
  readonly grossAprPct: number;
  readonly poolTvlUsd: number;
  readonly shareEstimate: number;
  readonly harvestCostUsd: number;
  readonly conversionCostPct: number;
  readonly positionSizeUsd: number;
  readonly timeInRangePct: number;
}

/**
 * The "full-range" price span used as the concentration reference: ±100%,
 * i.e. price from half to double the current price. A position spanning
 * exactly this range has concentration 1 (its share = size / TVL); a tighter
 * range concentrates proportionally more.
 */
export const FEE_CAPTURE_REFERENCE_SPAN_PCT = 2;

// ─── Modeled base-fee rate resolution (single source) ────────────────────────
// Secondary-source (DexScreener/GeckoTerminal) and heuristic fee estimates
// price volume at a base-fee rate. Resolution is dynamic, precedence order:
//   1. Data API `baseFeePct` (the pool's measured configured base fee, %);
//   2. on-chain base fee (`PoolState.baseFeeRate`, resolved zero-RPC from
//      the DLMM client's getFeeInfo / calculateFeeInfo — see adapter
//      resolveDlmmBaseFeeRate);
//   3. the generic binStep model `0.0025 + binStep/1e4` — a MODELED rate.
// Every tier is still a model: fees are MEASURED only from Data API fee
// data (`hasMeasuredFees` stays datapi-only), so consumers must keep the
// unmeasured flags/provenance and never let these rates vote in ENTER/EXIT
// fee gates. Dynamic fee pct is a separate signal (dynamic-fee-regime);
// it is deliberately NOT folded into this base rate.

export type ModeledBaseFeeSource = "datapi-base-fee-pct" | "onchain-base-fee" | "binstep-model";

export interface ModeledBaseFeeRate {
  readonly rate: number;
  readonly source: ModeledBaseFeeSource;
}

/** Generic binStep base-fee model (fraction); null on invalid binStep. */
function modeledBinStepBaseFeeRate(binStep: number | null | undefined): number | null {
  if (binStep == null || !Number.isFinite(binStep) || binStep <= 0) return null;
  return 0.0025 + binStep / 10_000;
}

/**
 * Resolve the modeled base-fee rate a secondary/heuristic consumer should
 * price volume at, with its provenance. Null when no tier is usable —
 * unknown, never a fabricated default rate.
 */
export function resolveModeledBaseFeeRate(input: {
  readonly baseFeePct?: number | null | undefined;
  readonly baseFeeRate?: number | null | undefined;
  readonly binStep?: number | null | undefined;
}): ModeledBaseFeeRate | null {
  const pct = input.baseFeePct;
  if (pct != null && Number.isFinite(pct) && pct > 0 && pct < 100) {
    return { rate: pct / 100, source: "datapi-base-fee-pct" };
  }
  const onchain = input.baseFeeRate;
  if (onchain != null && Number.isFinite(onchain) && onchain > 0) {
    return { rate: onchain, source: "onchain-base-fee" };
  }
  const modeled = modeledBinStepBaseFeeRate(input.binStep);
  return modeled === null ? null : { rate: modeled, source: "binstep-model" };
}

/** DLMM binStep is expressed in basis points; convert to a price fraction. */
const BIN_STEP_BPS_TO_PCT = 0.0001;

function finitePositive(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}
function allFinite(values: ReadonlyArray<number | undefined>): boolean {
  return values.every((value) => value === undefined || Number.isFinite(value));
}

function clamp01(n: number): number {
  return Math.min(Math.max(n, 0), 1);
}

/**
 * Expected share of pool fees captured by a position, from rank-time inputs
 * only.
 *
 * Model: share = clamp(positionSizeUsd / poolTvlUsd * concentration, 0, 1),
 * where
 *
 *   spanPct = 2 * rangeHalfWidthBins * binStep * 0.0001   (range width, pct)
 *   concentration = max(FEE_CAPTURE_REFERENCE_SPAN_PCT / spanPct, 1)
 *
 * A narrower range → smaller spanPct → higher concentration → larger share of
 * pool fees per deployed dollar while in range (concentrated liquidity sits
 * in the traded bins); a range wider than the ±100% reference has
 * concentration 1 and captures exactly its proportional TVL slice. Time in
 * range is the de-risker downstream (narrow churns OOR more often) — share
 * must not pre-discount it, or wide positions win twice.
 *
 * // ponytail: uniform-liquidity model — share is linear in size and width,
 * // and TVL is treated as uniformly distributed across bins. Real per-bin
 * // liquidity is not available at rank time. Paper fee ACCRUAL no longer
 * // uses this model when per-bin reserves can be valued (issue #324 —
 * // see measuredActiveShare below); this estimate remains for rank-time
 * // consumers (runner/rotation gates) and the legacy accrual fallback.
 *
 * Fail-closed: non-positive or non-finite tvl / size / bins / binStep → 0.
 */
function activeShareEstimate(params: ActiveShareParams): number {
  const { positionSizeUsd, poolTvlUsd, rangeHalfWidthBins, binStep } = params;
  if (
    !finitePositive(positionSizeUsd) ||
    !finitePositive(poolTvlUsd) ||
    !finitePositive(rangeHalfWidthBins) ||
    !finitePositive(binStep)
  ) {
    return 0;
  }
  const spanPct = 2 * rangeHalfWidthBins * binStep * BIN_STEP_BPS_TO_PCT;
  const concentration = Math.max(FEE_CAPTURE_REFERENCE_SPAN_PCT / spanPct, 1);
  return Math.min((positionSizeUsd / poolTvlUsd) * concentration, 1);
}

// ─── Paper fee accrual share (issue #324) ────────────────────────────────────
// The legacy accrual booked `fees24h × activeShareEstimate`, whose uncapped
// concentration (max(2/spanPct, 1) — 25× for a ±20-bin/binStep-20 range, 50×
// for ±5 bins at binStep 40) overstated a paper position's fee income ~5–15×
// against what the same liquidity earns on-chain: fees accrue only at the
// ACTIVE bin, and there the position competes with the pool's actual reserves
// in that bin, not with a uniform slice of total TVL. The resolution chain:
//
//   1. "measured" — valued per-bin reserves are available: share from the
//      position's per-bin liquidity vs the pool's per-bin liquidity at the
//      active bin (measuredActiveShare), base = trailing-24h fees.
//   2. "stable-capped" — bins unavailable/unpriceable but the multi-window
//      stable daily fee estimate exists: share = proportional slice ×
//      concentration CAPPED at PAPER_ACCRUAL_MAX_CONCENTRATION, base = stable.
//   3. "legacy" — neither available: the pre-#324 path unchanged (uncapped
//      concentration × trailing-24h fees), kept only so a total data outage
//      keeps accruing on the old basis instead of fabricating a new one.

/**
 * Concentration cap for the stable-fee accrual fallback. The uncapped legacy
 * model credits 25–50× for typical narrow ranges; the IL-side stress cap is
 * 10 (`MAX_CONCENTRATION_MULTIPLIER`, strategy-service) and accrual books
 * income rather than stress, so the fallback credits at most 5× — a position
 * treated as if its liquidity sat in the most concentrated fifth of the
 * reference span. On the stable (minimum-across-windows) fee base this stays
 * within measured-share magnitudes; anything tighter needs real bins.
 */
export const PAPER_ACCRUAL_MAX_CONCENTRATION = 5;

/** USD value of one bin's reserves, already priced by the caller. */
export interface ValuedBinUsd {
  readonly binId: number;
  readonly usd: number;
}

/** Atomic bin reserves as fetched on-chain (BinData shape). */
interface BinReservesForValuation {
  readonly binId: number;
  readonly reserveX: bigint;
  readonly reserveY: bigint;
}

/**
 * Value bin reserves to USD bin-by-bin: `reserveX/10^decX × priceX +
 * reserveY/10^decY × priceY`. Null when either price is unknown/invalid or
 * either decimals value is missing/invalid — an unpriceable bin set must
 * fall back, never value at a fabricated price. One non-finite bin nulls the
 * whole valuation (partial sums would silently understate pool liquidity).
 */
/** Finite positive value guard for optional price inputs. */
function finitePositiveValue(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

/** Valid token-decimals guard for optional decimals inputs. */
function validDecimalsValue(value: number | null | undefined): value is number {
  return value != null && Number.isInteger(value) && value >= 0;
}

export function valueBinsUsd(params: {
  readonly bins: ReadonlyArray<BinReservesForValuation>;
  readonly tokenXPriceUsd: number | null | undefined;
  readonly tokenYPriceUsd: number | null | undefined;
  readonly tokenXDecimals: number | null | undefined;
  readonly tokenYDecimals: number | null | undefined;
}): ReadonlyArray<ValuedBinUsd> | null {
  const priceX = params.tokenXPriceUsd;
  const priceY = params.tokenYPriceUsd;
  const decX = params.tokenXDecimals;
  const decY = params.tokenYDecimals;
  if (!finitePositiveValue(priceX) || !finitePositiveValue(priceY)) return null;
  if (!validDecimalsValue(decX) || !validDecimalsValue(decY)) return null;
  const scaleX = 10 ** decX;
  const scaleY = 10 ** decY;
  const out: ValuedBinUsd[] = [];
  for (const b of params.bins) {
    const usd = (Number(b.reserveX) / scaleX) * priceX + (Number(b.reserveY) / scaleY) * priceY;
    if (!Number.isFinite(usd) || usd < 0) return null;
    out.push({ binId: b.binId, usd });
  }
  return out;
}

function validDepthRange(lowerBinId: number, upperBinId: number): boolean {
  return Number.isFinite(lowerBinId) && Number.isFinite(upperBinId) && upperBinId >= lowerBinId;
}

function validValuedBin(bin: ValuedBinUsd): boolean {
  return Number.isFinite(bin.binId) && Number.isFinite(bin.usd) && bin.usd >= 0;
}

/** Sum of USD reserves in `[lowerBinId, upperBinId]` plus matched bin count. */
function sumValuedBinsInRange(
  valuedBins: ReadonlyArray<ValuedBinUsd>,
  lowerBinId: number,
  upperBinId: number,
): { readonly sum: number; readonly count: number } | null {
  if (!validDepthRange(lowerBinId, upperBinId)) return null;
  let sum = 0;
  let count = 0;
  for (const b of valuedBins) {
    if (b.binId < lowerBinId || b.binId > upperBinId) continue;
    if (!validValuedBin(b)) return null;
    sum += b.usd;
    count++;
  }
  return Number.isFinite(sum) ? { sum, count } : null;
}

/**
 * Sum USD reserves of the fetched bins inside `[lowerBinId, upperBinId]`.
 * Null when inputs are invalid, any matching reserve is non-finite/negative,
 * or NO fetched bin falls in the band — unmeasured, never a fabricated 0.
 */
export function valuedRangeDepthUsd(
  valuedBins: ReadonlyArray<ValuedBinUsd>,
  lowerBinId: number,
  upperBinId: number,
): number | null {
  const totals = sumValuedBinsInRange(valuedBins, lowerBinId, upperBinId);
  if (totals === null || totals.count === 0) return null;
  return totals.sum;
}

/**
 * Measured USD depth in the active band around `activeBinId`
 * (`activeBinId ± floor(halfWidthBins)`): the reserves a symmetric entry
 * competes against and exits through. Reuses the same per-bin valuation as
 * `measuredActiveShare`; null when no band bin is valued.
 */
export function activeBandDepthUsd(params: {
  readonly valuedBins: ReadonlyArray<ValuedBinUsd>;
  readonly activeBinId: number;
  readonly halfWidthBins: number;
}): number | null {
  if (!Number.isFinite(params.activeBinId)) return null;
  const half =
    Number.isFinite(params.halfWidthBins) && params.halfWidthBins > 0
      ? Math.floor(params.halfWidthBins)
      : 0;
  return valuedRangeDepthUsd(
    params.valuedBins,
    params.activeBinId - half,
    params.activeBinId + half,
  );
}

interface MeasuredActiveShare {
  /** Fraction of the pool's active-bin fee flow the position captures, [0, 1]. */
  readonly share: number;
  /** Pool USD liquidity per bin the share competed against. */
  readonly poolPerBinUsd: number;
  /** Position USD liquidity per bin (size spread uniformly over its range). */
  readonly positionPerBinUsd: number;
  /** Σ USD reserves of fetched bins inside [lowerBinId, upperBinId]. */
  readonly rangeBinsUsd: number;
  /** "active-bin": the active bin's own reserves; "range-mean": mean over range bins. */
  readonly poolPerBinSource: "active-bin" | "range-mean";
}

/**
 * Measured share of active-bin fees for a uniform (spot) position:
 *
 *   positionPerBin = positionSizeUsd / (upperBinId − lowerBinId + 1)
 *   share = positionPerBin / (positionPerBin + poolPerBin)
 *
 * where poolPerBin is the USD reserves of the ACTIVE bin when fetched (fees
 * accrue only there — this is the number the legacy model approximated with
 * TVL × span), else the mean per-bin reserves over fetched bins inside the
 * position range. An active bin holding exactly the position's per-bin
 * liquidity yields share 0.5; a $10 leg in $10k bins yields ~0.1%. A fetched
 * active bin with zero reserves means the position is alone at the active
 * bin → share 1. Null when no bin in range was fetched or inputs are invalid
 * — the caller falls back (stable-capped, then legacy), never fabricates.
 */
function validMeasuredShareInputs(params: {
  readonly positionSizeUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly valuedBins: ReadonlyArray<ValuedBinUsd>;
}): boolean {
  return (
    finitePositive(params.positionSizeUsd) &&
    params.valuedBins.length > 0 &&
    Number.isFinite(params.lowerBinId) &&
    Number.isFinite(params.upperBinId) &&
    Number.isFinite(params.activeBinId)
  );
}

function poolLiquidityPerBin(
  valuedBins: ReadonlyArray<ValuedBinUsd>,
  activeBinId: number,
  inRangeBins: ReadonlyArray<ValuedBinUsd>,
  rangeBinsUsd: number,
): { poolPerBinUsd: number; poolPerBinSource: MeasuredActiveShare["poolPerBinSource"] } | null {
  const active = valuedBins.find((b) => b.binId === activeBinId);
  if (active !== undefined) return { poolPerBinUsd: active.usd, poolPerBinSource: "active-bin" };
  if (inRangeBins.length === 0) return null;
  return { poolPerBinUsd: rangeBinsUsd / inRangeBins.length, poolPerBinSource: "range-mean" };
}

/**
 * Share of the position's liquidity sitting at the active bin for a deposit
 * distribution. `spot` (and unknown distributions) spread uniformly; `curve`
 * concentrates near the active bin; `bidask` weights the range edges (the
 * below-market dip ladder) so the active-bin weight is lower. Returns the
 * fraction of total position value at the active bin (weight sums to 1 over
 * the range). Fail-closed uniform on invalid inputs.
 */
function distributionActiveBinWeight(params: {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly entryDistribution?: string | null | undefined;
}): number {
  const rangeBins = params.upperBinId - params.lowerBinId + 1;
  if (!(rangeBins >= 1) || !Number.isFinite(params.activeBinId)) return 0;
  if (params.activeBinId < params.lowerBinId || params.activeBinId > params.upperBinId) {
    return 0;
  }
  const centroid = (params.lowerBinId + params.upperBinId) / 2;
  const halfSpan = Math.max((params.upperBinId - params.lowerBinId) / 2, 1);
  const distribution = params.entryDistribution?.toLowerCase();
  const rawWeight = (binId: number): number => {
    if (distribution === "curve") {
      const dist = Math.abs(binId - centroid) / Math.max(halfSpan / 2, 1);
      return 1 / (1 + dist * dist * 4);
    }
    if (distribution === "bidask") {
      const edge = Math.abs(binId - centroid) / halfSpan;
      return 0.25 + edge * edge * 2.5;
    }
    return 1;
  };
  let total = 0;
  for (let binId = params.lowerBinId; binId <= params.upperBinId; binId++) {
    total += rawWeight(binId);
  }
  if (!(total > 0) || !Number.isFinite(total)) return 1 / rangeBins;
  return rawWeight(params.activeBinId) / total;
}

export function measuredActiveShare(params: {
  readonly positionSizeUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly valuedBins: ReadonlyArray<ValuedBinUsd>;
  readonly entryDistribution?: string | null | undefined;
}): MeasuredActiveShare | null {
  if (!validMeasuredShareInputs(params)) return null;
  const { positionSizeUsd, lowerBinId, upperBinId, activeBinId, valuedBins } = params;
  const rangeBins = upperBinId - lowerBinId + 1;
  if (!(rangeBins >= 1)) return null;
  const activeWeight = distributionActiveBinWeight({
    lowerBinId,
    upperBinId,
    activeBinId,
    entryDistribution: params.entryDistribution,
  });
  const positionPerBinUsd = positionSizeUsd * activeWeight;
  const inRangeBins = valuedBins.filter((b) => b.binId >= lowerBinId && b.binId <= upperBinId);
  const rangeTotals = sumValuedBinsInRange(valuedBins, lowerBinId, upperBinId);
  if (rangeTotals === null) return null;
  const rangeBinsUsd = rangeTotals.sum;
  const pool = poolLiquidityPerBin(valuedBins, activeBinId, inRangeBins, rangeBinsUsd);
  if (pool === null) return null;
  const { poolPerBinUsd, poolPerBinSource } = pool;
  if (!Number.isFinite(poolPerBinUsd) || poolPerBinUsd < 0) return null;
  const share =
    poolPerBinUsd > 0 ? clamp01(positionPerBinUsd / (positionPerBinUsd + poolPerBinUsd)) : 1;
  return { share, poolPerBinUsd, positionPerBinUsd, rangeBinsUsd, poolPerBinSource };
}

/** Uncapped reference-span concentration for a range (0 on invalid inputs). */
function rangeConcentration(rangeHalfWidthBins: number, binStep: number): number {
  if (!finitePositive(rangeHalfWidthBins) || !finitePositive(binStep)) return 0;
  const spanPct = 2 * rangeHalfWidthBins * binStep * BIN_STEP_BPS_TO_PCT;
  return spanPct > 0 ? Math.max(FEE_CAPTURE_REFERENCE_SPAN_PCT / spanPct, 1) : 0;
}

/**
 * Proportional TVL slice × concentration capped at
 * PAPER_ACCRUAL_MAX_CONCENTRATION (the stable-fee fallback share). Fail-closed
 * 0 on the same degenerate inputs as activeShareEstimate.
 */
export function cappedConcentrationShare(params: ActiveShareParams): number {
  const { positionSizeUsd, poolTvlUsd, rangeHalfWidthBins, binStep } = params;
  if (
    !finitePositive(positionSizeUsd) ||
    !finitePositive(poolTvlUsd) ||
    !finitePositive(rangeHalfWidthBins) ||
    !finitePositive(binStep)
  ) {
    return 0;
  }
  const concentration = Math.min(
    rangeConcentration(rangeHalfWidthBins, binStep),
    PAPER_ACCRUAL_MAX_CONCENTRATION,
  );
  return Math.min((positionSizeUsd / poolTvlUsd) * concentration, 1);
}

interface RangeActiveShareParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly binStep: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  readonly entryDistribution?: string | null | undefined;
}

/**
 * Active-bin share for a concrete range: measured from valued per-bin
 * reserves when available (`measuredActiveShare`), else the capped
 * concentration fallback (≤ 5×) — never the uncapped reference-span model.
 * Out-of-range (active bin outside `[lowerBinId, upperBinId]`) or degenerate
 * inputs return 0.
 */
export function rangeActiveShare(params: RangeActiveShareParams): number {
  const { activeBinId, lowerBinId, upperBinId } = params;
  if (
    !Number.isFinite(activeBinId) ||
    !Number.isFinite(lowerBinId) ||
    !Number.isFinite(upperBinId) ||
    upperBinId < lowerBinId ||
    activeBinId < lowerBinId ||
    activeBinId > upperBinId
  ) {
    return 0;
  }
  if (params.valuedBins != null && params.valuedBins.length > 0) {
    const measured = measuredActiveShare({
      positionSizeUsd: params.positionSizeUsd,
      lowerBinId,
      upperBinId,
      activeBinId,
      valuedBins: params.valuedBins,
      entryDistribution: params.entryDistribution,
    });
    if (measured !== null) return measured.share;
  }
  return cappedConcentrationShare({
    positionSizeUsd: params.positionSizeUsd,
    poolTvlUsd: params.poolTvlUsd,
    rangeHalfWidthBins: (upperBinId - lowerBinId) / 2,
    binStep: params.binStep,
  });
}

interface ForwardRangeCaptureParams extends RangeActiveShareParams {
  /** Daily pool fees USD (conservative measured base). */
  readonly dailyFeesUsd: number;
  /** Holding horizon in days. */
  readonly holdingDays: number;
}

/**
 * Forward fee capture of a position in a concrete range over `holdingDays`:
 * `dailyFeesUsd × rangeActiveShare × holdingDays`. Measured active-bin share
 * wins when valued bins are supplied; otherwise capped concentration. Zero on
 * invalid inputs or when the active bin is outside the range (no fees accrue
 * out of range).
 */
export function forwardRangeCaptureUsd(params: ForwardRangeCaptureParams): number {
  if (!Number.isFinite(params.dailyFeesUsd) || params.dailyFeesUsd < 0) return 0;
  if (!finitePositive(params.holdingDays)) return 0;
  const share = rangeActiveShare(params);
  const capture = params.dailyFeesUsd * share * params.holdingDays;
  return Number.isFinite(capture) && capture > 0 ? capture : 0;
}

export interface ForwardRebalanceBenefitParams {
  readonly dailyFeesUsd: number;
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly binStep: number;
  readonly activeBinId: number;
  readonly currentLowerBinId: number;
  readonly currentUpperBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
  readonly holdingDays: number;
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  readonly entryDistribution?: string | null | undefined;
  /** Rent for any new bin arrays/bitmap extension, USD. */
  readonly rentCostUsd: number;
  /** Rebalance transaction gas, USD. Defaults to 0. */
  readonly gasCostUsd?: number | undefined;
  /** Reversible IL the range move crystallizes, USD. Defaults to 0. */
  readonly crystallizedIlUsd?: number | undefined;
  /** Crystallization debit factor (0-2); defaults to 1 (full debit). */
  readonly crystallizationFactor?: number | undefined;
}

export interface ForwardRebalanceBenefit {
  readonly currentCaptureUsd: number;
  readonly newCaptureUsd: number;
  readonly incrementalFeesUsd: number;
  readonly estimatedCostUsd: number;
  readonly crystallizedIlDebitUsd: number;
  readonly netBenefitUsd: number;
}

/**
 * Forward incremental rebalance economics:
 *
 *   forwardCapture(newRange) − forwardCapture(currentRange)
 *     − rent − gas − crystallizedIlCost
 *
 * Past uncollected/pending fees are deliberately NOT an input: they are
 * harvested regardless of whether the range moves, so they are telemetry, not
 * a rebalance benefit. Measured active-bin liquidity wins when supplied; the
 * fallback is the capped concentration share (≤ 5×).
 */
export function forwardRebalanceBenefitUsd(
  params: ForwardRebalanceBenefitParams,
): ForwardRebalanceBenefit {
  const common = {
    dailyFeesUsd: params.dailyFeesUsd,
    positionSizeUsd: params.positionSizeUsd,
    poolTvlUsd: params.poolTvlUsd,
    binStep: params.binStep,
    activeBinId: params.activeBinId,
    holdingDays: params.holdingDays,
    valuedBins: params.valuedBins,
    entryDistribution: params.entryDistribution,
  };
  const currentCaptureUsd = forwardRangeCaptureUsd({
    ...common,
    lowerBinId: params.currentLowerBinId,
    upperBinId: params.currentUpperBinId,
  });
  const newCaptureUsd = forwardRangeCaptureUsd({
    ...common,
    lowerBinId: params.newLowerBinId,
    upperBinId: params.newUpperBinId,
  });
  const incrementalFeesUsd = newCaptureUsd - currentCaptureUsd;
  const rent =
    Number.isFinite(params.rentCostUsd) && params.rentCostUsd > 0 ? params.rentCostUsd : 0;
  const gas =
    params.gasCostUsd != null && Number.isFinite(params.gasCostUsd) && params.gasCostUsd > 0
      ? params.gasCostUsd
      : 0;
  const estimatedCostUsd = rent + gas;
  const crystallized =
    params.crystallizedIlUsd != null && Number.isFinite(params.crystallizedIlUsd)
      ? Math.max(0, params.crystallizedIlUsd)
      : 0;
  const factor =
    params.crystallizationFactor != null && Number.isFinite(params.crystallizationFactor)
      ? Math.max(0, params.crystallizationFactor)
      : 1;
  const crystallizedIlDebitUsd = factor * crystallized;
  const netBenefitUsd = incrementalFeesUsd - estimatedCostUsd - crystallizedIlDebitUsd;
  return {
    currentCaptureUsd,
    newCaptureUsd,
    incrementalFeesUsd,
    estimatedCostUsd,
    crystallizedIlDebitUsd,
    netBenefitUsd,
  };
}

type PaperAccrualSource = "measured" | "stable-capped" | "legacy";

export interface PaperAccrualResolution {
  readonly share: number;
  /** Daily fee base the accrual multiplies the share against. */
  readonly baseFeesUsd: number;
  readonly source: PaperAccrualSource;
  /** Pool per-bin USD liquidity (measured tier only, else null). */
  readonly poolPerBinUsd: number | null;
  /** Σ USD reserves in fetched range bins (measured tier only, else null). */
  readonly rangeBinsUsd: number | null;
  readonly positionPerBinUsd: number;
  /** Uncapped legacy concentration when a range model produced the share. */
  readonly concentration: number | null;
}

/**
 * Resolve one paper accrual's share + fee base down the #324 fallback chain
 * (see the section header). Out-of-range always yields share 0. `valuedBins`
 * must be null when reserves were not fetched or could not be valued — the
 * caller owns that adjudication (decimals/prices) and records the reason.
 */
interface PaperAccrualShareInput {
  /** Trailing-24h pool fees, USD (measured tier + legacy base). */
  readonly fees24hUsd?: number | null | undefined;
  /** Stable daily fee estimate (stableDailyFeesUsd); null = unavailable. */
  readonly stableDailyFeesUsd?: number | null | undefined;
  readonly tvlUsd: number;
  readonly positionSizeUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly rangeHalfWidthBins?: number | undefined;
  readonly binStep?: number | undefined;
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  /** Entry distribution shape ("spot" | "curve" | "bidask") for active-bin weighting. */
  readonly entryDistribution?: string | null | undefined;
}

interface AccrualTierContext {
  readonly positionPerBinUsd: number;
  readonly inRange: boolean;
  readonly rangeHalfWidthBins: number | null;
  readonly binStep: number | null;
  readonly concentration: number | null;
  readonly flatShare: number;
}

/** Validated range pair, or null when either input is absent/invalid. */
function validAccrualRange(
  halfWidth: number | undefined,
  binStep: number | undefined,
): { rangeHalfWidthBins: number; binStep: number } | null {
  if (halfWidth == null || binStep == null) return null;
  if (!finitePositive(halfWidth) || !finitePositive(binStep)) return null;
  return { rangeHalfWidthBins: halfWidth, binStep };
}

function flatTvlShare(positionSizeUsd: number, tvlUsd: number): number {
  if (!finitePositive(positionSizeUsd) || !finitePositive(tvlUsd)) return 0;
  return Math.min(positionSizeUsd / tvlUsd, 1);
}

function accrualTierContext(input: PaperAccrualShareInput): AccrualTierContext {
  const rangeBins = input.upperBinId - input.lowerBinId + 1;
  const range = validAccrualRange(input.rangeHalfWidthBins, input.binStep);
  return {
    positionPerBinUsd:
      finitePositive(input.positionSizeUsd) && rangeBins >= 1
        ? input.positionSizeUsd / rangeBins
        : 0,
    inRange: input.activeBinId >= input.lowerBinId && input.activeBinId <= input.upperBinId,
    rangeHalfWidthBins: range?.rangeHalfWidthBins ?? null,
    binStep: range?.binStep ?? null,
    concentration:
      range === null ? null : rangeConcentration(range.rangeHalfWidthBins, range.binStep),
    flatShare: flatTvlShare(input.positionSizeUsd, input.tvlUsd),
  };
}

/** Usable stable daily fee base (finite, non-negative), else unknown. */
function usableStableBase(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function measuredTierResolution(
  input: PaperAccrualShareInput,
  ctx: AccrualTierContext,
): PaperAccrualResolution | null {
  if (!ctx.inRange || input.valuedBins == null || input.valuedBins.length === 0) return null;
  const valuedBins = input.valuedBins;
  const measured = measuredActiveShare({
    positionSizeUsd: input.positionSizeUsd,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    activeBinId: input.activeBinId,
    valuedBins,
    entryDistribution: input.entryDistribution,
  });
  if (measured === null) return null;
  // P2 fidelity: a single 24h print can be spike-inflated. When the
  // multi-window stable estimate is available, book the conservative
  // min(raw24h, stable) basis; fall back to the raw 24h print only when the
  // stable windows are unavailable/unusable. A measured zero stays zero.
  const raw =
    input.fees24hUsd != null && Number.isFinite(input.fees24hUsd) && input.fees24hUsd >= 0
      ? input.fees24hUsd
      : Number.POSITIVE_INFINITY;
  const stable = usableStableBase(input.stableDailyFeesUsd)
    ? input.stableDailyFeesUsd
    : Number.POSITIVE_INFINITY;
  const baseFeesUsd = Math.min(raw, stable);
  if (!Number.isFinite(baseFeesUsd)) return null;
  return {
    share: measured.share,
    baseFeesUsd,
    source: "measured",
    poolPerBinUsd: measured.poolPerBinUsd,
    rangeBinsUsd: measured.rangeBinsUsd,
    positionPerBinUsd: measured.positionPerBinUsd,
    concentration: null,
  };
}

function stableTierResolution(
  input: PaperAccrualShareInput,
  ctx: AccrualTierContext,
): PaperAccrualResolution | null {
  const stable = input.stableDailyFeesUsd;
  if (!usableStableBase(stable)) return null;
  const halfWidth = ctx.rangeHalfWidthBins;
  const binStep = ctx.binStep;
  const share =
    halfWidth != null && binStep != null
      ? cappedConcentrationShare({
          positionSizeUsd: input.positionSizeUsd,
          poolTvlUsd: input.tvlUsd,
          rangeHalfWidthBins: halfWidth,
          binStep,
        })
      : ctx.flatShare;
  return {
    share: ctx.inRange ? share : 0,
    baseFeesUsd: stable,
    source: "stable-capped",
    poolPerBinUsd: null,
    rangeBinsUsd: null,
    positionPerBinUsd: ctx.positionPerBinUsd,
    concentration: ctx.concentration,
  };
}

function legacyTierResolution(
  input: PaperAccrualShareInput,
  ctx: AccrualTierContext,
): PaperAccrualResolution {
  const halfWidth = ctx.rangeHalfWidthBins;
  const binStep = ctx.binStep;
  const share =
    halfWidth != null && binStep != null
      ? activeShareEstimate({
          positionSizeUsd: input.positionSizeUsd,
          poolTvlUsd: input.tvlUsd,
          rangeHalfWidthBins: halfWidth,
          binStep,
        })
      : ctx.flatShare;
  return {
    share: ctx.inRange ? share : 0,
    baseFeesUsd:
      input.fees24hUsd != null && Number.isFinite(input.fees24hUsd) && input.fees24hUsd >= 0
        ? input.fees24hUsd
        : 0,
    source: "legacy",
    poolPerBinUsd: null,
    rangeBinsUsd: null,
    positionPerBinUsd: ctx.positionPerBinUsd,
    concentration: ctx.concentration,
  };
}

export function resolvePaperAccrualShare(input: PaperAccrualShareInput): PaperAccrualResolution {
  const ctx = accrualTierContext(input);
  return (
    measuredTierResolution(input, ctx) ??
    stableTierResolution(input, ctx) ??
    legacyTierResolution(input, ctx)
  );
}

/**
 * Optional paper farm-reward accrual, kept strictly separate from swap-fee
 * accrual (never mixed into fee base/share). Annualized `farmAprPct` applied
 * to the current position value while in range. Fail-closed 0 when no
 * farm/APR/value/elapsed.
 */
export function paperFarmRewardsAccrualUsd(input: {
  readonly farmAprPct: number | null | undefined;
  readonly positionValueUsd: number;
  readonly inRange: boolean;
  readonly elapsedMs: number;
}): number {
  if (input.inRange !== true) return 0;
  const apr = input.farmAprPct;
  if (apr == null || !Number.isFinite(apr) || apr <= 0) return 0;
  if (!finitePositive(input.positionValueUsd)) return 0;
  if (!(Number.isFinite(input.elapsedMs) && input.elapsedMs > 0)) return 0;
  const yearMs = 365 * 24 * 60 * 60 * 1000;
  return (input.positionValueUsd * (apr / 100) * input.elapsedMs) / yearMs;
}

/**
 * Net expected daily fee USD per deployed dollar.
 *
 * Model:
 *
 *   gross  = fees24hUsd * shareEstimate * timeInRangePct
 *   net    = gross * (1 - conversionCostPct) - harvestCostUsd
 *   result = net / positionSizeUsd
 *
 * Conversion is charged on captured fees only; harvest is a separate fixed
 * USD cost. This is the same order used by the cost-aware runner model and
 * paper close settlement.
 * Floored at 0: a harvest cost exceeding the converted gross capture yields 0,
 * never a negative rank signal. timeInRangePct and conversionCostPct are
 * fractions in [0, 1] and are clamped defensively (values outside are treated
 * as their nearest valid bound, so 1.5 time-in-range behaves as 100%).
 *
 * // ponytail: exactly one harvest per day is assumed. A harvest cadence
 * // shorter/longer than daily would scale harvestCostUsd's amortization;
 * // fold a frequency factor in when the runner models cadence.
 *
 * Fail-closed: non-positive or non-finite fees / size / timeInRange → 0;
 * non-finite share, harvest cost, or conversion → 0.
 */
export function netFeeVelocityUsd(params: NetFeeVelocityParams): number {
  const {
    fees24hUsd,
    shareEstimate,
    harvestCostUsd,
    conversionCostPct,
    positionSizeUsd,
    timeInRangePct,
  } = params;
  if (
    !finitePositive(fees24hUsd) ||
    !finitePositive(positionSizeUsd) ||
    !finitePositive(timeInRangePct)
  ) {
    return 0;
  }
  if (
    !Number.isFinite(shareEstimate) ||
    !Number.isFinite(harvestCostUsd) ||
    !Number.isFinite(conversionCostPct)
  ) {
    return 0;
  }
  const gross = fees24hUsd * clamp01(shareEstimate) * clamp01(timeInRangePct);
  const capturedAfterConversion = gross * (1 - clamp01(conversionCostPct));
  const net = capturedAfterConversion - Math.max(harvestCostUsd, 0);
  return Math.max(net / positionSizeUsd, 0);
}

/**
 * Annualized net APR for a runner decision: netFeeVelocityUsd × 365 × 100
 * with the identical floored math.
 *
 * The runner's params carry no fees24hUsd, so the gross source is the
 * annualized grossAprPct, converted back to the daily USD equivalent
 * (poolTvlUsd * grossAprPct / 100 / 365) and fed through the same
 * share / harvest / conversion / time-in-range haircuts.
 *
 * Apply the pool-fee share exactly once. Using position size to reconstruct
 * pool fees would discount by size / TVL twice and spuriously favor shallow
 * pools. For proportional liquidity and zero costs, position APR equals
 * pool APR regardless of pool depth; fixed harvest costs still penalize
 * small positions. This remains an estimate, not a per-bin fee quote.
 *
 * // ponytail: 365-day annualization, no compounding. Add daily compounding
 * // (or a 365.25 anchor) when the APR feeds a TVM calculation.
 *
 * Fail-closed: inherits netFeeVelocityUsd's guards (grossAprPct ≤ 0 → daily
 * gross 0 → net 0; non-positive size / timeInRange → 0).
 */
export function runnerNetAprPct(params: RunnerNetAprParams): number {
  if (!finitePositive(params.poolTvlUsd)) return 0;
  const { shareEstimate, harvestCostUsd, conversionCostPct, positionSizeUsd, timeInRangePct } =
    params;
  const dailyGrossUsd = (params.poolTvlUsd * (params.grossAprPct / 100)) / 365;
  return (
    netFeeVelocityUsd({
      fees24hUsd: dailyGrossUsd,
      shareEstimate,
      harvestCostUsd,
      conversionCostPct,
      positionSizeUsd,
      timeInRangePct,
    }) *
    365 *
    100
  );
}

// ─── Position-scale churn / IL / swap cost model ─────────────────────────────
// The runner's ENTER gate and the rotation model above discount a pool by
// capture SHARE (concentration) but assume a single daily harvest and price
// IL — they price neither the OOR-exit frequency nor the swap cost of every
// re-anchor. On a hot volatile pool (big measured fee rate, narrow active-bin
// range, violent whipsaw) that omission is exactly the bleed: narrow bins
// concentrate fee capture, but they also churn OOR constantly, and each exit
// + re-enter pays round-trip swap cost and realizes step IL. If the churn
// cost exceeds the net capture, the runner is net-negative no matter how big
// the headline APR is.
//
// This block adds that cost side, fail-closed (every required input invalid →
// 0 cost / 0 net, never a fabricated edge). Callers pass a maxExitsPerDay
// bound from the scan cadence so the model respects engine cycle limits.

/** Floor on the churn model's expected exits/day (a flat pool still re-enters). */
const OOR_EXITS_MIN = 0.5;

/**
 * Width of the position's bin range as a price fraction (2 × half-width bins
 * × binStep). 0 on non-positive / non-finite inputs.
 */
export function bandWidthPctFromBins(rangeHalfWidthBins: number, binStep: number): number {
  if (!finitePositive(rangeHalfWidthBins) || !finitePositive(binStep)) return 0;
  return 2 * rangeHalfWidthBins * binStep * BIN_STEP_BPS_TO_PCT;
}

interface OorExitsParams {
  /** Half-width of the position's bin range, in bins. */
  readonly rangeHalfWidthBins: number;
  /** DLMM bin step in basis points. */
  readonly binStep: number;
  /** Realized daily volatility in DLMM bin units (active-bin stddev). */
  readonly volatilityStddev: number;
  /** Upper bound on exits/day, from the scan cadence (ms-per-day / scanIntervalMs). */
  readonly maxExitsPerDay: number;
}

/**
 * Expected number of out-of-range exits per day from range width and realized
 * volatility. Band crossings of a random walk scale with (vol/band)², capped
 * by the scan cadence (the engine can decide an OOR exit at most once per
 * cycle). Narrower band or higher volatility → more churn.
 */
export function expectedOorExitsPerDay(params: OorExitsParams): number {
  const band = bandWidthPctFromBins(params.rangeHalfWidthBins, params.binStep);
  if (
    band <= 0 ||
    !Number.isFinite(params.volatilityStddev) ||
    params.volatilityStddev <= 0 ||
    !Number.isFinite(params.maxExitsPerDay) ||
    params.maxExitsPerDay <= 0
  ) {
    return 0;
  }
  // bin-step converted to price-fraction stddev; crossings scale as (vol/band)².
  const volPct = params.volatilityStddev * (params.binStep * BIN_STEP_BPS_TO_PCT);
  const density = (volPct / band) * (volPct / band);
  return Math.min(Math.max(density, OOR_EXITS_MIN), params.maxExitsPerDay);
}

/**
 * Expected IL realized when an out-of-range position is exited and re-anchored,
 * as USD. The characteristic re-anchor move is one band-width edge, so the
 * realized equal-weight LP IL is that of a move of `bandWidthPct / 2`.
 * Fail-closed: 0 on non-positive size or an invalid band.
 */
export function expectedIlCapturedPerExitUsd(
  positionSizeUsd: number,
  rangeHalfWidthBins: number,
  binStep: number,
): number {
  const band = bandWidthPctFromBins(rangeHalfWidthBins, binStep);
  if (!finitePositive(positionSizeUsd) || band <= 0) return 0;
  const move = band / 2; // one-sided band edge, as a price fraction
  const r = 1 + move;
  const ilPct = 1 - (2 * Math.sqrt(r)) / (1 + r);
  return Math.max(ilPct, 0) * positionSizeUsd;
}

interface ChurnCostParams {
  readonly positionSizeUsd: number;
  readonly rangeHalfWidthBins: number;
  readonly binStep: number;
  readonly volatilityStddev: number;
  /** Swap/conversion cost per swap, as a fraction (0.005 = 0.5%). In [0,1]. */
  readonly swapCostPct: number;
  readonly maxExitsPerDay: number;
}

/**
 * Expected daily USD cost of the runner's churn: one round trip (two swaps)
 * plus the realized step IL per OOR exit, scaled by the expected exits/day.
 */
function churnCostDailyUsd(params: ChurnCostParams): number {
  const exits = expectedOorExitsPerDay(params);
  if (exits <= 0 || !finitePositive(params.positionSizeUsd)) return 0;
  const swapPerExit = 2 * clamp01(params.swapCostPct) * params.positionSizeUsd;
  const ilPerExit = expectedIlCapturedPerExitUsd(
    params.positionSizeUsd,
    params.rangeHalfWidthBins,
    params.binStep,
  );
  return exits * (swapPerExit + ilPerExit);
}

interface NetFeeWithCostsParams {
  /** Pool gross fees over trailing 24h, USD (measured — datapi only for fees). */
  readonly fees24hUsd: number;
  readonly poolTvlUsd: number;
  readonly positionSizeUsd: number;
  readonly rangeHalfWidthBins: number;
  readonly binStep: number;
  readonly volatilityStddev: number;
  readonly swapCostPct: number;
  readonly harvestCostUsd: number;
  /** Conversion haircut on captured fees, in [0, 1]. Defaults to 0. */
  readonly conversionCostPct?: number | undefined;
  readonly timeInRangePct: number;
  readonly maxExitsPerDay: number;
  /**
   * Pre-resolved active-bin share in [0, 1] (measured from valued
   * frame.cycleBinArray when available, else the capped-concentration
   * fallback). When absent/invalid the model falls back to the capped
   * concentration share (≤ 5×) — never the uncapped reference-span estimate.
   */
  readonly activeBinShare?: number | null | undefined;
  /**
   * Measured pool active-bin liquidity USD. Used to derive a uniform (spot)
   * measured share when activeBinShare is absent: range bins = 2 ×
   * floor(rangeHalfWidthBins) + 1, share = positionPerBin / (positionPerBin +
   * activeBinLiquidity). Zero liquidity means the position is alone at the
   * active bin (share 1).
   */
  readonly measuredActiveBinLiquidityUsd?: number | null | undefined;
}

function nonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function validSignedNetInputs(params: NetFeeWithCostsParams): boolean {
  const positive = [
    params.poolTvlUsd,
    params.positionSizeUsd,
    params.rangeHalfWidthBins,
    params.binStep,
    params.timeInRangePct,
  ];
  const nonNegative = [
    params.fees24hUsd,
    params.volatilityStddev,
    params.swapCostPct,
    params.harvestCostUsd,
    params.conversionCostPct ?? 0,
    params.maxExitsPerDay,
  ];
  const optionalNonNegative = [params.activeBinShare, params.measuredActiveBinLiquidityUsd];
  return (
    positive.every(finitePositive) &&
    nonNegative.every(nonNegativeFinite) &&
    optionalNonNegative.every(
      (value) => value === null || value === undefined || nonNegativeFinite(value),
    )
  );
}

/**
 * Share used by the signed net-velocity model. Precedence: pre-resolved
 * active-bin share → measured active-bin liquidity (uniform spot range) →
 * capped-concentration fallback (≤ 5×). The uncapped reference-span estimate
 * is never used here.
 */
function signedNetActiveShare(params: NetFeeWithCostsParams): number {
  if (params.activeBinShare != null && Number.isFinite(params.activeBinShare)) {
    return clamp01(params.activeBinShare);
  }
  if (
    params.measuredActiveBinLiquidityUsd != null &&
    Number.isFinite(params.measuredActiveBinLiquidityUsd) &&
    params.measuredActiveBinLiquidityUsd >= 0
  ) {
    const rangeBins = 2 * Math.floor(params.rangeHalfWidthBins) + 1;
    const positionPerBinUsd = params.positionSizeUsd / Math.max(rangeBins, 1);
    const poolPerBinUsd = params.measuredActiveBinLiquidityUsd;
    return poolPerBinUsd > 0 ? clamp01(positionPerBinUsd / (positionPerBinUsd + poolPerBinUsd)) : 1;
  }
  return cappedConcentrationShare({
    positionSizeUsd: params.positionSizeUsd,
    poolTvlUsd: params.poolTvlUsd,
    rangeHalfWidthBins: params.rangeHalfWidthBins,
    binStep: params.binStep,
  });
}

/**
 * Raw (unfloored) signed net daily fee velocity per deployed dollar, after
 * every cost the churn model can name: capture share (concentration) → gross,
 * conversion haircut, minus daily harvest and churn costs (swap + IL per OOR
 * exit). Positive is net-positive carry; negative is true net bleed (costs
 * exceed gross capture — including a measured `fees24hUsd === 0`, which is
 * valid input and prices negative once costs are charged).
 *
 * Returns null when any required input is non-finite or invalid (non-positive
 * TVL / size / half-width / binStep / timeInRangePct, or negative/non-finite
 * fees or costs) — unknown, never zero masquerading as breakeven.
 */
export function runnerSignedNetVelocityUsd(params: NetFeeWithCostsParams): number | null {
  if (!validSignedNetInputs(params)) return null;
  const conversionCost = params.conversionCostPct ?? 0;
  const share = signedNetActiveShare(params);
  const gross = params.fees24hUsd * share * clamp01(params.timeInRangePct);
  const capturedAfterConversion = gross * (1 - clamp01(conversionCost));
  const harvest = params.harvestCostUsd;
  const churn = churnCostDailyUsd({
    positionSizeUsd: params.positionSizeUsd,
    rangeHalfWidthBins: params.rangeHalfWidthBins,
    binStep: params.binStep,
    volatilityStddev: params.volatilityStddev,
    swapCostPct: params.swapCostPct,
    maxExitsPerDay: params.maxExitsPerDay,
  });
  const net = capturedAfterConversion - harvest - churn;
  return Number.isFinite(net) ? net / params.positionSizeUsd : null;
}

/**
 * Net expected daily fee velocity per deployed dollar, clipped at 0 (ENTER /
 * rotation callers keep the pre-signed-model floor behavior: unknown and
 * negative both read 0). The signed underlying lives in
 * `runnerSignedNetVelocityUsd`; the `[net-bleed]` EXIT guard reads it directly
 * so true negative carry is visible instead of clamped to breakeven.
 */
export function netFeeVelocityUsdWithCosts(params: NetFeeWithCostsParams): number {
  const signed = runnerSignedNetVelocityUsd(params);
  return signed === null ? 0 : Math.max(signed, 0);
}

/**
 * The floored net velocity, expressed as a daily percent of the position
 * (netFeeVelocityUsdWithCosts × 100). This is the signal the runner ENTER gate
 * and rotation model compare against a floor.
 */
export function runnerNetDailyPctAfterCosts(params: NetFeeWithCostsParams): number {
  return netFeeVelocityUsdWithCosts(params) * 100;
}

// ─── Fee-window stability + holding-period profit (normal-lane ENTER) ─────────
// A 24h fee print alone chases spikes: a pool printing hot for one hour looks
// identical to one producing all day. The Data API ships fee/TVL windows
// (fee_tvl_ratio per window, percent-per-window) — the conservative daily
// estimate is the MINIMUM across usable windows, so a lone 1h spike can never
// admit a pool its 12h/24h windows would reject. An ENTER must then cover a
// full round trip (entry + exit swaps and txs) over the intended holding
// period out of that stable estimate, after the same churn/IL/harvest costs
// the runner lane already charges.

/** Fee/TVL ratio windows (percent-per-window) the stability estimate reads. */
type FeeWindowLabel = "30m" | "1h" | "2h" | "4h" | "12h" | "24h";

/** Annualization of one window's percent-per-window ratio to daily fee dollars. */
const FEE_WINDOW_DAY_FACTORS = {
  "30m": 48,
  "1h": 24,
  "2h": 12,
  "4h": 6,
  "12h": 2,
  "24h": 1,
} satisfies Record<FeeWindowLabel, number>;

const FEE_WINDOW_LABELS = [
  "30m",
  "1h",
  "2h",
  "4h",
  "12h",
  "24h",
] as const satisfies ReadonlyArray<FeeWindowLabel>;

/**
 * Conservative daily fee USD: the minimum across usable windows, each
 * normalized to daily dollars (ratioPct/100 × tvl × windowFactor). Null when
 * no window is usable (absent/non-finite/negative ratio or non-positive TVL)
 * — callers fail open to their legacy source rather than fabricate.
 */
export function stableDailyFeesUsd(
  windows: Readonly<Record<string, number | null | undefined>> | null | undefined,
  tvlUsd: number,
): number | null {
  if (windows == null || !(tvlUsd > 0)) return null;
  let stable: number | null = null;
  for (const label of FEE_WINDOW_LABELS) {
    const ratio = windows[label];
    if (ratio == null || !Number.isFinite(ratio) || ratio < 0) continue;
    const daily = (ratio / 100) * tvlUsd * FEE_WINDOW_DAY_FACTORS[label];
    if (!Number.isFinite(daily)) continue;
    stable = stable == null ? daily : Math.min(stable, daily);
  }
  return stable;
}

/**
 * Pre-hot momentum factor for ranking: recent fee production (1h window,
 * 30m fallback) normalized to daily, over the 24h baseline (12h fallback),
 * clamped to [0.6, 1.8]. A pool printing hotter in the last hour than its
 * daily average is RISING — entering then captures fees before TVL crowds
 * in; a pool cooling from yesterday's spike is penalized, never rewarded
 * for stale heat. 1 when windows are absent/unusable (legacy payloads rank
 * exactly as before). Admission gates are unchanged — this only reorders
 * pools that already cleared them.
 */
export function feeMomentumFactor(
  windows: Readonly<Record<string, number | null | undefined>> | null | undefined,
): number {
  if (windows == null) return 1;
  const daily = (label: FeeWindowLabel): number | null => {
    const ratio = windows[label];
    if (ratio == null || !Number.isFinite(ratio) || ratio < 0) return null;
    const value = ratio * FEE_WINDOW_DAY_FACTORS[label];
    return Number.isFinite(value) ? value : null;
  };
  const recent = daily("1h") ?? daily("30m");
  const baseline = daily("24h") ?? daily("12h");
  if (recent === null || baseline === null || baseline <= 0) return 1;
  const ratio = recent / baseline;
  if (!Number.isFinite(ratio)) return 1;
  return Math.min(1.8, Math.max(0.6, ratio));
}

interface ExpectedProfitParams {
  /** Conservative daily pool fees, USD (stableDailyFeesUsd output). */
  readonly dailyFeesUsd: number;
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly rangeHalfWidthBins: number;
  readonly binStep: number;
  readonly volatilityStddev: number;
  /** Per-swap cost as a fraction (0.005 = 0.5%). */
  readonly swapCostPct: number;
  /** Daily harvest (claim) cost, USD. */
  readonly harvestCostUsd: number;
  /** Conversion haircut as a fraction (0.05 = 5%) — matches settlement. */
  readonly conversionCostPct: number;
  /** Intended holding period, in days. */
  readonly holdingDays: number;
  /** Per-transaction gas cost, USD (entry + exit = 2 txs). */
  readonly txCostUsd: number;
  /**
   * Expected fraction of time in range, in [0, 1]. REQUIRED: the old
   * `?? 1` default priced out-of-range time as full fee accrual and
   * overstated OOR-heavy ranges. Production callers supply an empirical
   * estimate or the conservative cold-start prior.
   */
  readonly timeInRangePct: number;
  /** Upper bound on exits/day, from the scan cadence. */
  readonly maxExitsPerDay?: number;
  /** Pre-resolved active-bin share (measured or capped fallback), [0,1]. */
  readonly activeBinShare?: number | null | undefined;
  /** Measured pool active-bin liquidity USD (uniform spot share fallback). */
  readonly measuredActiveBinLiquidityUsd?: number | null | undefined;
}

function validExpectedProfitInputs(params: ExpectedProfitParams): boolean {
  if (params.timeInRangePct === undefined || !Number.isFinite(params.timeInRangePct)) return false;
  if (!nonNegativeFinite(params.dailyFeesUsd)) return false;
  if (!finitePositive(params.positionSizeUsd) || !finitePositive(params.holdingDays)) return false;
  if (
    !allFinite([
      params.swapCostPct,
      params.txCostUsd,
      params.harvestCostUsd,
      params.conversionCostPct,
      params.maxExitsPerDay,
    ])
  ) {
    return false;
  }
  const optional = [params.activeBinShare, params.measuredActiveBinLiquidityUsd];
  return optional.every((value) => value == null || nonNegativeFinite(value));
}

/**
 * Expected net USD over the intended holding period: concentrated gross fees
 * after the conversion haircut, minus daily harvest cost and the IL component
 * of OOR churn, minus one full round trip (two swaps on the full size + two
 * txs). The daily churn velocity is computed with swapCostPct = 0 on purpose:
 * a flat pool's churn floor already charges swaps per OOR exit, and charging
 * them again alongside the explicit round trip double-counted the entry/exit
 * swap cost. Null on invalid inputs (missing/non-finite/negative fees,
 * non-positive size/holding, non-finite costs) — unknown, never zero
 * masquerading as breakeven. A MEASURED zero fee print is valid input: with no
 * income the round trip cannot be covered, so it prices negative and rejects
 * the ENTER.
 */
export function expectedNetProfitUsd(params: ExpectedProfitParams): number | null {
  if (!validExpectedProfitInputs(params)) return null;
  const { dailyFeesUsd, positionSizeUsd, holdingDays, swapCostPct, txCostUsd } = params;
  const velocity = netFeeVelocityUsdWithCosts({
    fees24hUsd: dailyFeesUsd,
    poolTvlUsd: params.poolTvlUsd,
    positionSizeUsd,
    rangeHalfWidthBins: params.rangeHalfWidthBins,
    binStep: params.binStep,
    volatilityStddev: params.volatilityStddev,
    // Swap cost is charged once below in roundTrip (entry + exit swaps).
    swapCostPct: 0,
    harvestCostUsd: params.harvestCostUsd,
    conversionCostPct: params.conversionCostPct,
    timeInRangePct: params.timeInRangePct,
    maxExitsPerDay: params.maxExitsPerDay ?? 86_400_000 / 600_000,
    activeBinShare: params.activeBinShare,
    measuredActiveBinLiquidityUsd: params.measuredActiveBinLiquidityUsd,
  });
  const roundTrip = 2 * clamp01(swapCostPct) * positionSizeUsd + 2 * Math.max(txCostUsd, 0);
  return velocity * positionSizeUsd * holdingDays - roundTrip;
}
/**
 * Conservative daily pool fees for the ENTER expected-profit gate (BR10,
 * moved from program.ts so live and replay share one composition):
 * stable-window minimum across all six Data API fee/TVL windows when usable,
 * else the measured 24h print for datapi pools, else null (unmeasurable →
 * gate fails open).
 */
export function resolveEnterDailyFeesUsd(
  feeWindows:
    | {
        readonly feeTvlRatio30m?: number | null | undefined;
        readonly feeTvlRatio1h?: number | null | undefined;
        readonly feeTvlRatio2h?: number | null | undefined;
        readonly feeTvlRatio4h?: number | null | undefined;
        readonly feeTvlRatio12h?: number | null | undefined;
        readonly feeTvlRatio24h?: number | null | undefined;
      }
    | null
    | undefined,
  poolTvlUsd: number,
  statsSource: PoolState["statsSource"],
  fees24hUsd: number,
): number | null {
  const windows = feeWindows ?? null;
  const stable = stableDailyFeesUsd(
    windows === null
      ? null
      : {
          "30m": windows.feeTvlRatio30m,
          "1h": windows.feeTvlRatio1h,
          "2h": windows.feeTvlRatio2h,
          "4h": windows.feeTvlRatio4h,
          "12h": windows.feeTvlRatio12h,
          "24h": windows.feeTvlRatio24h,
        },
    poolTvlUsd,
  );
  if (stable != null) return stable;
  return statsSource === "datapi" ? fees24hUsd : null;
}

/**
 * Expected net USD for a normal-lane ENTER over its holding period
 * (null = unmeasurable → fail open). Operator cost options fall back to
 * the runner lane's defaults so an unset knob never fabricates a pass.
 */
export function expectedEnterProfitUsd(input: {
  readonly dailyFeesUsd: number;
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly rangeHalfWidthBins: number;
  readonly binStep: number;
  readonly volatilityStddev: number;
  readonly holdingDays: number;
  readonly swapCostPct: number | undefined;
  readonly harvestCostUsd: number | undefined;
  readonly conversionCostPct: number | undefined;
  readonly txCostUsd: number | undefined;
  /** Explicit fraction of time in range in [0, 1] (empirical or cold-start prior). */
  readonly timeInRangePct: number;
  /** Pre-resolved active-bin share (measured or capped fallback), [0,1]. */
  readonly activeBinShare?: number | null | undefined;
  /** Measured pool active-bin liquidity USD (uniform spot share fallback). */
  readonly measuredActiveBinLiquidityUsd?: number | null | undefined;
}): number | null {
  return expectedNetProfitUsd({
    dailyFeesUsd: input.dailyFeesUsd,
    positionSizeUsd: input.positionSizeUsd,
    poolTvlUsd: input.poolTvlUsd,
    rangeHalfWidthBins: input.rangeHalfWidthBins,
    binStep: input.binStep,
    volatilityStddev: input.volatilityStddev,
    holdingDays: input.holdingDays,
    swapCostPct: input.swapCostPct ?? 0.005,
    harvestCostUsd: input.harvestCostUsd ?? 0.01,
    conversionCostPct: input.conversionCostPct ?? 0.05,
    txCostUsd: input.txCostUsd ?? 0.001,
    timeInRangePct: input.timeInRangePct,
    activeBinShare: input.activeBinShare,
    measuredActiveBinLiquidityUsd: input.measuredActiveBinLiquidityUsd,
  });
}

/** Absolute USD floor for the percentage-scaled rebalance benefit threshold. */
const MIN_REBALANCE_NET_BENEFIT_FLOOR_USD = 0.5;

/**
 * Effective rebalance net-benefit threshold. With `MIN_REBALANCE_NET_BENEFIT_PCT`
 * off (0/absent) the configured USD threshold is unchanged. When enabled, small
 * tickets scale down toward `max($0.50, ticketUsd × pct)` while larger tickets
 * keep the configured USD threshold: `min(configuredUsd, max(0.5, ticket * pct))`.
 */
export function effectiveMinRebalanceNetBenefitUsd(input: {
  readonly configuredUsd: number;
  readonly pct: number | null | undefined;
  readonly ticketUsd: number;
}): number {
  const configured =
    Number.isFinite(input.configuredUsd) && input.configuredUsd >= 0 ? input.configuredUsd : 0;
  const pct =
    input.pct !== null && input.pct !== undefined && Number.isFinite(input.pct) && input.pct > 0
      ? input.pct
      : 0;
  if (pct <= 0) return configured;
  const ticket = Number.isFinite(input.ticketUsd) && input.ticketUsd > 0 ? input.ticketUsd : 0;
  const scaled = Math.max(MIN_REBALANCE_NET_BENEFIT_FLOOR_USD, ticket * pct);
  return Math.min(configured, scaled);
}

interface PaperCloseCostsParams {
  /** Deployed position size, USD (round-trip swaps scale with it). */
  readonly positionSizeUsd: number;
  /** Position age, in days (harvest cost accrues with time held). */
  readonly ageDays: number;
  /** Lifetime gross fees accrued (conversion cost scales with it). */
  readonly cumulativeGrossFeesUsd: number;
  /** Per-swap cost as a fraction (0.005 = 0.5%). */
  readonly swapCostPct: number;
  /** Daily harvest (claim) cost, USD. */
  readonly harvestCostUsd: number;
  /** Conversion haircut as a fraction (0.05 = 5%). */
  readonly conversionCostPct: number;
  /** Per-transaction gas cost, USD (entry + exit = 2 txs). */
  readonly txCostUsd: number;
}

/**
 * Modeled lifetime costs debited from paper realized PnL at close: one full
 * round trip (two swaps on the full size + two txs) plus harvest cost over
 * the holding period plus conversion on gross fees. Unlike the per-cycle
 * accrual floor, nothing disappears here — costs that exceeded fee income
 * still debit, so thin positions can realize below their gross. Floored at
 * 0; 0 on non-positive size (unmeasurable, never negative costs).
 */
export function paperCloseCostsUsd(params: PaperCloseCostsParams): number {
  if (!finitePositive(params.positionSizeUsd)) return 0;
  const swap = Number.isFinite(params.swapCostPct) ? clamp01(params.swapCostPct) : 0;
  const tx = Number.isFinite(params.txCostUsd) ? Math.max(params.txCostUsd, 0) : 0;
  const harvestRate = Number.isFinite(params.harvestCostUsd)
    ? Math.max(params.harvestCostUsd, 0)
    : 0;
  const conversion = Number.isFinite(params.conversionCostPct)
    ? clamp01(params.conversionCostPct)
    : 0;
  const ageDays = Number.isFinite(params.ageDays) ? Math.max(params.ageDays, 0) : 0;
  const grossFees = Number.isFinite(params.cumulativeGrossFeesUsd)
    ? Math.max(params.cumulativeGrossFeesUsd, 0)
    : 0;
  const roundTrip = 2 * swap * params.positionSizeUsd + 2 * tx;
  return Math.max(roundTrip + harvestRate * ageDays + conversion * grossFees, 0);
}

/**
 * LIVE close costs. This is the paper model minus the parts that are already
 * settled in live accounting, and it is the reason the live ledger was
 * optimistic: `withdrawnUsd` is a mint-priced valuation of the tokens pulled
 * out of the pool, so the exit swap back to quote, the entry/exit transactions
 * and the periodic claim transactions were never debited anywhere.
 *
 * One swap leg only (the exit): entry slippage is already visible as a
 * smaller position than the cash spent, so charging the entry leg again would
 * double-count it. No conversion haircut: live fees are redeposited under
 * `FEE_DESTINATION=compound` (never converted), and an accumulated conversion
 * is physically reflected in the tokens the wallet holds. Floored at 0; 0 on
 * non-positive size (unmeasurable, never negative costs).
 *
 * Callers pass `swapCostPct: 0` when the exit leg's cost is already measured
 * in a post-swap proceeds figure (the settlement path), leaving only the gas
 * and claim costs, which no measured figure includes.
 */
export interface LiveCloseCostsParams {
  /** Deployed cost basis, USD (the exit swap scales with it). */
  readonly positionSizeUsd: number;
  /** Position age, in days (claim transactions accrue with time held). */
  readonly ageDays: number;
  /** Exit-swap cost as a fraction (0.005 = 0.5%); 0 when already measured. */
  readonly swapCostPct: number;
  /**
   * ACTUAL exit-swap cost in USD, from a settlement/swap receipt, when one
   * exists for this close. Replaces the modeled `swapCostPct × size` leg;
   * null/undefined/non-finite/negative falls back to the model. PRE-SWAP
   * valuation paths only: a caller whose figure is already post-swap
   * proceeds passes `swapCostPct: 0` and NO actual (passing both would
   * debit the same slippage twice). The non-autonomous live close withdraws
   * tokens without swapping them back, so no receipt exists at booking time
   * there and the modeled leg stays — see `liveCloseSwapComponentUsd`.
   */
  readonly actualSwapCostUsd?: number | null | undefined;
  /** Per-claim transaction cost, USD. */
  readonly harvestCostUsd: number;
  /** Per-transaction gas cost, USD (entry + exit = 2 txs). */
  readonly txCostUsd: number;
}

interface LiveCloseSwapComponent {
  readonly swapCostUsd: number;
  readonly source: "actual" | "modeled";
}

/**
 * The exit-swap leg of {@link liveCloseCostsUsd}, resolved actual-over-model:
 * a finite, non-negative receipt cost wins; anything else (absent, null,
 * NaN, negative) is the modeled `swapCostPct × positionSizeUsd`. The source
 * tag lets callers record which leg was actually debited instead of silently
 * presenting an estimate as a measurement.
 */
export function liveCloseSwapComponentUsd(params: LiveCloseCostsParams): LiveCloseSwapComponent {
  if (!finitePositive(params.positionSizeUsd)) return { swapCostUsd: 0, source: "modeled" };
  const actual = params.actualSwapCostUsd;
  if (actual !== null && actual !== undefined && Number.isFinite(actual) && actual >= 0) {
    return { swapCostUsd: actual, source: "actual" };
  }
  const swap = Number.isFinite(params.swapCostPct) ? clamp01(params.swapCostPct) : 0;
  return { swapCostUsd: swap * params.positionSizeUsd, source: "modeled" };
}

export function liveCloseCostsUsd(params: LiveCloseCostsParams): number {
  if (!finitePositive(params.positionSizeUsd)) return 0;
  const swap = liveCloseSwapComponentUsd(params).swapCostUsd;
  const tx = Number.isFinite(params.txCostUsd) ? Math.max(params.txCostUsd, 0) : 0;
  const harvestRate = Number.isFinite(params.harvestCostUsd)
    ? Math.max(params.harvestCostUsd, 0)
    : 0;
  const ageDays = Number.isFinite(params.ageDays) ? Math.max(params.ageDays, 0) : 0;
  return Math.max(swap + 2 * tx + harvestRate * ageDays, 0);
}

/**
 * Remaining per-pool allocation headroom for a fee-compound top-up. Fails
 * closed (0) on non-finite inputs so an unreadable portfolio value can never
 * let compounding breach the configured per-pool allocation cap.
 */
export function compoundAllocationHeadroomUsd(input: {
  readonly portfolioValueUsd: number;
  readonly maxPerPoolAllocationPct: number;
  readonly poolExposureUsd: number;
}): number {
  if (
    !Number.isFinite(input.portfolioValueUsd) ||
    !Number.isFinite(input.maxPerPoolAllocationPct) ||
    !Number.isFinite(input.poolExposureUsd) ||
    input.portfolioValueUsd <= 0 ||
    input.maxPerPoolAllocationPct <= 0
  ) {
    return 0;
  }
  const capUsd = input.portfolioValueUsd * input.maxPerPoolAllocationPct;
  return Math.max(capUsd - Math.max(input.poolExposureUsd, 0), 0);
}

/**
 * Compound top-up target: the smaller of the claimed fees and the remaining
 * per-pool headroom. Non-finite or non-positive inputs produce 0.
 */
export function resolveCompoundTargetUsd(input: {
  readonly netFeesUsd: number;
  readonly headroomUsd: number;
}): number {
  if (!Number.isFinite(input.netFeesUsd) || input.netFeesUsd <= 0) return 0;
  if (!Number.isFinite(input.headroomUsd) || input.headroomUsd <= 0) return 0;
  return Math.min(input.netFeesUsd, input.headroomUsd);
}

/** One claimed-fee leg's conversion outcome, as booked by the adapter. */
export interface FeeConversionLegBook {
  /**
   * `unresolved` = the leg swap was broadcast but its landing could not be
   * established, so its value belongs to neither side of the shortfall identity.
   */
  readonly status: "converted" | "skipped" | "failed" | "unresolved";
  /**
   * Pre-swap USD value of this leg's claimed amount, priced on the SAME basis
   * (immediately before the legs convert) for every leg. Absent/null when the
   * leg could not be priced — the shortfall then stays unbooked rather than
   * treating an unknown leg as zero.
   */
  readonly inputUsd?: number | null | undefined;
  /**
   * The leg was already in the destination mint (no swap). Excluded from both
   * sides of the shortfall identity — see `conversionBookUsd`.
   */
  readonly passthrough?: boolean | undefined;
}

export interface FeeConversionShortfallParams {
  /** Post-swap USD value of everything that actually converted. */
  readonly outputUsd: number | null | undefined;
  /**
   * Claim-time USD booked for EVERY leg (already credited to cumulative fees).
   * Used only when the caller reports no per-leg detail.
   */
  readonly bookedNetFeesUsd: number;
  /** Per-leg conversion outcomes; failed legs do not contribute to `outputUsd`. */
  readonly legs: ReadonlyArray<FeeConversionLegBook>;
}

/**
 * USD actually lost to a fee-leg conversion (slippage + swap fees + price
 * drift on the converted legs), for debit against `cumulativeFeesClaimedUsd`.
 *
 * `outputUsd` values only the legs that converted, so the book side must be the
 * SAME legs **on the SAME basis**: a failed leg's claimed tokens are still in
 * the wallet (they were swept into it by the claim), and subtracting its value
 * would book retained proceeds as a loss. Every non-failed leg is therefore
 * booked at its per-leg pre-swap USD (`inputUsd`, priced immediately before the
 * legs convert) in EVERY path — all-legs-converted and partial-failure alike.
 * Switching to the claim-time TOTAL only when a sibling failed made the same
 * converted proceeds receive different debits based on the sibling's status;
 * the consistent conversion-time basis also means the debit includes the price
 * move between claim and conversion (real forgone value on converted legs).
 * If any non-failed leg is unpriceable the shortfall is left at 0 — never
 * overstated. With no per-leg detail the claim-time total is the only book.
 */
export function feeConversionShortfallUsd(params: FeeConversionShortfallParams): number {
  const output = params.outputUsd;
  if (output === null || output === undefined || !Number.isFinite(output) || output < 0) return 0;
  if (!Number.isFinite(params.bookedNetFeesUsd) || params.bookedNetFeesUsd <= 0) return 0;
  const bookUsd = conversionBookUsd(params);
  if (bookUsd === null) return 0;
  return Math.max(0, bookUsd - output);
}

function conversionBookUsd(params: FeeConversionShortfallParams): number | null {
  // No per-leg detail: the claim-time total describes exactly what was
  // credited, and every leg is presumed converted.
  if (params.legs.length === 0) return params.bookedNetFeesUsd;
  let bookUsd = 0;
  for (const leg of params.legs) {
    // `unresolved` is treated like `failed` here: the swap may have landed, so
    // neither side of the shortfall identity can count its value.
    if (leg.status === "failed" || leg.status === "unresolved") continue;
    // A passthrough leg never swapped: the claimed tokens are already held in
    // the destination mint, so it is absent from the swap output too. Counting
    // its pre-swap mark against an output that excludes it (or prices the same
    // atomics at a later mark) books price drift as conversion loss.
    if (leg.passthrough === true) continue;
    const legUsd = leg.inputUsd;
    if (legUsd === null || legUsd === undefined || !Number.isFinite(legUsd) || legUsd < 0) {
      return null;
    }
    bookUsd += legUsd;
  }
  return bookUsd;
}
