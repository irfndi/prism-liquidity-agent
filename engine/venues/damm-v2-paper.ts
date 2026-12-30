/**
 * Pure, deterministic Meteora DAMM v2 (`cp-amm`) paper position simulator and
 * cohort evaluation harness.
 *
 * Zero IO: this module never touches a wallet, DB, filesystem, clock or
 * network. Callers feed recorded pool snapshots (e.g. from `ops/damm-recorder.ts`
 * via `ops/damm-v2-eval.ts`) and receive deterministic simulated positions and
 * a cohort report.
 *
 * Fail-closed rules:
 * - non-finite, non-positive or missing price/TVL inputs are unknown, never
 *   interpolated or defaulted;
 * - fee accrual requires recorded/measured pool fees (`fees24hUsd`) and is
 *   strictly capped by the pool's measured fee flow — never fabricated from
 *   turnover or a heuristic fee rate; a bounded position that is out of range
 *   accrues zero fees;
 * - LP marks use ONE unhedged USD mark-to-market basis for both full-range
 *   (`depositedUsd * sqrt(priceRatio)`) and bounded ranges
 *   (`depositedUsd * V(P) / V(P0)`); IL-vs-HODL is exposed separately by
 *   `constantProductIlVsHodlPct` and never conflated with the USD mark;
 * - open positions are marked separately from closed positions and never enter
 *   closed-trade metrics or the promotion-readiness gate.
 */
export interface DammV2PaperConfig {
  readonly portfolioUsd: number;
  readonly entrySizeUsd: number;
  readonly maxOpenPositions: number;
  readonly refreshIntervalMs: number;
  readonly minTvlUsd: number;
  readonly minVolume24hUsd: number;
  readonly minFeeAprPct: number;
  readonly minPoolAgeHours: number;
  readonly maxPoolAgeHours: number;
  readonly takeProfitPct: number;
  readonly stopLossPct: number;
  readonly maxHoldMs: number;
  readonly feeDecayExitRatio: number;
  readonly feeDecayMinHoldMs: number;
  readonly entrySwapCostPct: number;
  readonly exitSwapCostPct: number;
  readonly txCostUsd: number;
  readonly rangeHalfWidthPct: number | null;
  readonly rangeConcentrationCap: number;
}

export interface DammV2PoolSnapshot {
  readonly tsSec: number;
  readonly priceUsd?: number | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  readonly volume24hUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
  readonly poolCreatedAtMs?: number | null | undefined;
}

export interface DammV2PoolSeries {
  readonly poolAddress: string;
  readonly snapshots: ReadonlyArray<DammV2PoolSnapshot>;
}

interface DammV2FeeAccrualParams {
  readonly positionSizeUsd: number;
  readonly poolTvlUsd: number;
  readonly fees24hUsd: number;
  readonly elapsedMs: number;
  readonly refreshIntervalMs: number;
  readonly rangeHalfWidthPct?: number | null | undefined;
  readonly rangeConcentrationCap?: number | undefined;
}

interface DammV2FeeAccrual {
  readonly share: number;
  readonly intervalPoolFeesUsd: number;
  readonly accrualUsd: number;
}

export interface DammV2LpValueParams {
  readonly depositedUsd: number;
  readonly entryPriceUsd: number;
  readonly currentPriceUsd: number;
  readonly lowerPriceUsd: number | null;
  readonly upperPriceUsd: number | null;
}

export type DammV2ExitReason = "stop-loss" | "take-profit" | "fee-decay" | "max-hold";

interface DammV2PaperExitInput {
  readonly depositedUsd: number;
  readonly entryCostUsd: number;
  readonly currentValueUsd: number;
  readonly accruedFeesUsd: number;
  readonly openedAtMs: number;
  readonly entryFeeAprPct: number;
  readonly currentFeeAprPct: number | null;
}

interface DammV2PaperExitDecision {
  readonly reason: DammV2ExitReason;
  readonly exitCostUsd: number;
  readonly realizedPnlUsd: number;
}

export type DammV2GateRejectionReason =
  | "price-unknown"
  | "tvl-unknown"
  | "tvl-below-min"
  | "volume-unknown"
  | "volume-below-min"
  | "fees-unknown"
  | "fee-apr-below-min"
  | "pool-age-unknown"
  | "pool-age-below-min"
  | "pool-age-above-max"
  | "range-invalid"
  | "capacity";

export interface DammV2GateRejectionCount {
  readonly reason: DammV2GateRejectionReason;
  readonly count: number;
}

interface DammV2PaperPositionCommon {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  readonly lastMarkedAtMs: number;
  readonly entryPriceUsd: number;
  readonly entryFeeAprPct: number;
  readonly lowerPriceUsd: number | null;
  readonly upperPriceUsd: number | null;
  readonly depositedUsd: number;
  readonly entryCostUsd: number;
  readonly currentValueUsd: number;
  readonly accruedFeesUsd: number;
}

export interface DammV2OpenPaperPosition extends DammV2PaperPositionCommon {
  readonly status: "open";
  readonly closedAtMs: null;
  readonly exitReason: null;
  readonly exitCostUsd: 0;
  readonly realizedPnlUsd: null;
  readonly unrealizedPnlUsd: number;
}

export interface DammV2ClosedPaperPosition extends DammV2PaperPositionCommon {
  readonly status: "closed";
  readonly closedAtMs: number;
  readonly exitReason: DammV2ExitReason;
  readonly exitCostUsd: number;
  readonly realizedPnlUsd: number;
  readonly unrealizedPnlUsd: null;
}

export type DammV2PaperPosition = DammV2OpenPaperPosition | DammV2ClosedPaperPosition;

interface DammV2PaperReplayResult {
  readonly config: DammV2PaperConfig;
  readonly positions: ReadonlyArray<DammV2PaperPosition>;
  readonly gateRejections: ReadonlyArray<DammV2GateRejectionCount>;
  readonly snapshotsProcessed: number;
  readonly invalidSnapshotsSkipped: number;
  readonly duplicateSnapshotsSkipped: number;
  readonly unpricedSkipped: number;
}

export interface DammV2PromotionThresholds {
  readonly minClosedCount: number;
  readonly minProfitFactor: number;
  readonly minNetPnlUsd: number;
  readonly maxDrawdownPct: number;
  readonly maxUnpricedSkipped: number;
}

export type DammV2PromotionCriterionName =
  | "closedCount"
  | "netPnlUsd"
  | "profitFactor"
  | "maxDrawdownPct"
  | "unpricedSkipped";

export interface DammV2PromotionCriterion {
  readonly name: DammV2PromotionCriterionName;
  readonly pass: boolean;
  readonly actual: string;
  readonly required: string;
}

export interface DammV2PromotionReadiness {
  readonly ready: boolean;
  readonly thresholds: DammV2PromotionThresholds;
  readonly criteria: ReadonlyArray<DammV2PromotionCriterion>;
  readonly unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName>;
}

export type DammV2ProfitFactor =
  | { readonly kind: "none" }
  | { readonly kind: "unbounded" }
  | { readonly kind: "ratio"; readonly value: number };

export interface DammV2PaperCohortReport {
  readonly venue: "meteora-damm-v2";
  readonly config: DammV2PaperConfig;
  readonly warnings: ReadonlyArray<string>;
  readonly closedCount: number;
  readonly openCount: number;
  readonly wins: number;
  readonly losses: number;
  readonly flatCount: number;
  readonly winRatePct: number | null;
  /** Finite closed-trade profit factor when `profitFactorState.kind === "ratio"`, else null. */
  readonly profitFactor: number | null;
  /** True exactly when `profitFactorState.kind === "unbounded"`. */
  readonly profitFactorUnbounded: boolean;
  /**
   * Explicit profit-factor state for closed trades: `"none"` when no trades
   * closed, `"unbounded"` when gross wins are positive with zero gross losses,
   * and `"ratio"` with a finite `value` otherwise (including 0 when there are
   * no wins). Invariant: `profitFactor === null` iff
   * `profitFactorState.kind !== "ratio"`.
   */
  readonly profitFactorState: DammV2ProfitFactor;
  readonly netPnlUsd: number;
  readonly grossFeesUsd: number;
  readonly totalCostsUsd: number;
  readonly feeRetentionPct: number | null;
  readonly maxDrawdownUsd: number | null;
  readonly maxDrawdownPct: number | null;
  readonly unpricedSkipped: number;
  readonly gateRejections: ReadonlyArray<DammV2GateRejectionCount>;
  readonly openDepositedUsd: number;
  readonly openValueUsd: number;
  readonly openFeesUsd: number;
  readonly openUnrealizedPnlUsd: number;
  readonly snapshotsProcessed: number;
  readonly invalidSnapshotsSkipped: number;
  readonly duplicateSnapshotsSkipped: number;
  readonly promotionReadiness: DammV2PromotionReadiness;
  readonly positions: ReadonlyArray<DammV2PaperPosition>;
}

export interface DammV2PaperCohortInput {
  readonly pools: ReadonlyArray<DammV2PoolSeries>;
  readonly config?: Partial<DammV2PaperConfig> | undefined;
  readonly promotion?: Partial<DammV2PromotionThresholds> | undefined;
  /** Static evaluator caveats carried verbatim into the report (e.g. recorder look-ahead bias). */
  readonly warnings?: ReadonlyArray<string> | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAYS_PER_YEAR = 365;
const RANGE_REFERENCE_SPAN_PCT = 2;
const DEFAULT_RANGE_CONCENTRATION_CAP = 5;
const GATE_REASON_ORDER: ReadonlyArray<DammV2GateRejectionReason> = [
  "price-unknown",
  "tvl-unknown",
  "tvl-below-min",
  "volume-unknown",
  "volume-below-min",
  "fees-unknown",
  "fee-apr-below-min",
  "pool-age-unknown",
  "pool-age-below-min",
  "pool-age-above-max",
  "range-invalid",
  "capacity",
];

const DEFAULT_DAMM_V2_PAPER_CONFIG: DammV2PaperConfig = {
  portfolioUsd: 1_000,
  entrySizeUsd: 100,
  maxOpenPositions: 3,
  refreshIntervalMs: HOUR_MS,
  minTvlUsd: 20_000,
  minVolume24hUsd: 5_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 1,
  maxPoolAgeHours: 24 * 30,
  takeProfitPct: 0.1,
  stopLossPct: 0.25,
  maxHoldMs: 24 * HOUR_MS,
  feeDecayExitRatio: 0.5,
  feeDecayMinHoldMs: 2 * HOUR_MS,
  entrySwapCostPct: 0.005,
  exitSwapCostPct: 0.005,
  txCostUsd: 0.001,
  rangeHalfWidthPct: null,
  rangeConcentrationCap: DEFAULT_RANGE_CONCENTRATION_CAP,
};

const DEFAULT_DAMM_V2_PROMOTION_THRESHOLDS: DammV2PromotionThresholds = {
  minClosedCount: 20,
  minProfitFactor: 1.1,
  minNetPnlUsd: 0,
  maxDrawdownPct: 20,
  maxUnpricedSkipped: 0,
};

function finitePositiveOrNull(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isPositiveFinite(value: number): boolean {
  return value > 0;
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function resolveConfigNumber(
  field: keyof DammV2PaperConfig,
  value: number | undefined,
  fallback: number,
  requirement: string,
  isValid: (candidate: number) => boolean,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || !isValid(value)) {
    throw new RangeError(
      `DammV2 paper config.${field} must be ${requirement}; received ${String(value)}`,
    );
  }
  return value;
}

function resolveRangeHalfWidthPct(value: number | null | undefined): number | null {
  if (value === undefined) return DEFAULT_DAMM_V2_PAPER_CONFIG.rangeHalfWidthPct;
  if (value === null) return null;
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new RangeError(
      `DammV2 paper config.rangeHalfWidthPct must be null or a finite number in (0, 1); received ${String(value)}`,
    );
  }
  return value;
}

/** Merge partial overrides over the deterministic default configuration, failing loudly on invalid input. */
function resolveDammV2PaperConfig(overrides: Partial<DammV2PaperConfig> = {}): DammV2PaperConfig {
  const defaults = DEFAULT_DAMM_V2_PAPER_CONFIG;
  const portfolioUsd = resolveConfigNumber(
    "portfolioUsd",
    overrides.portfolioUsd,
    defaults.portfolioUsd,
    "a finite number > 0",
    isPositiveFinite,
  );
  const entrySizeUsd = resolveConfigNumber(
    "entrySizeUsd",
    overrides.entrySizeUsd,
    defaults.entrySizeUsd,
    "a finite number > 0",
    isPositiveFinite,
  );
  const maxOpenPositions = resolveConfigNumber(
    "maxOpenPositions",
    overrides.maxOpenPositions,
    defaults.maxOpenPositions,
    "an integer >= 1",
    isPositiveInteger,
  );
  const refreshIntervalMs = resolveConfigNumber(
    "refreshIntervalMs",
    overrides.refreshIntervalMs,
    defaults.refreshIntervalMs,
    "a finite number > 0",
    isPositiveFinite,
  );
  const minTvlUsd = resolveConfigNumber(
    "minTvlUsd",
    overrides.minTvlUsd,
    defaults.minTvlUsd,
    "a finite number >= 0",
    isNonNegativeFinite,
  );
  const minVolume24hUsd = resolveConfigNumber(
    "minVolume24hUsd",
    overrides.minVolume24hUsd,
    defaults.minVolume24hUsd,
    "a finite number >= 0",
    isNonNegativeFinite,
  );
  const minFeeAprPct = resolveConfigNumber(
    "minFeeAprPct",
    overrides.minFeeAprPct,
    defaults.minFeeAprPct,
    "a finite number >= 0",
    isNonNegativeFinite,
  );
  const minPoolAgeHours = resolveConfigNumber(
    "minPoolAgeHours",
    overrides.minPoolAgeHours,
    defaults.minPoolAgeHours,
    "a finite number >= 0",
    isNonNegativeFinite,
  );
  const maxPoolAgeHours = resolveConfigNumber(
    "maxPoolAgeHours",
    overrides.maxPoolAgeHours,
    defaults.maxPoolAgeHours,
    "a finite number > 0",
    isPositiveFinite,
  );
  if (minPoolAgeHours > maxPoolAgeHours) {
    throw new RangeError(
      `DammV2 paper config.minPoolAgeHours (${String(minPoolAgeHours)}) must be <= config.maxPoolAgeHours (${String(maxPoolAgeHours)})`,
    );
  }
  return {
    portfolioUsd,
    entrySizeUsd,
    maxOpenPositions,
    refreshIntervalMs,
    minTvlUsd,
    minVolume24hUsd,
    minFeeAprPct,
    minPoolAgeHours,
    maxPoolAgeHours,
    takeProfitPct: resolveConfigNumber(
      "takeProfitPct",
      overrides.takeProfitPct,
      defaults.takeProfitPct,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    stopLossPct: resolveConfigNumber(
      "stopLossPct",
      overrides.stopLossPct,
      defaults.stopLossPct,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    maxHoldMs: resolveConfigNumber(
      "maxHoldMs",
      overrides.maxHoldMs,
      defaults.maxHoldMs,
      "a finite number > 0",
      isPositiveFinite,
    ),
    feeDecayExitRatio: resolveConfigNumber(
      "feeDecayExitRatio",
      overrides.feeDecayExitRatio,
      defaults.feeDecayExitRatio,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    feeDecayMinHoldMs: resolveConfigNumber(
      "feeDecayMinHoldMs",
      overrides.feeDecayMinHoldMs,
      defaults.feeDecayMinHoldMs,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    entrySwapCostPct: resolveConfigNumber(
      "entrySwapCostPct",
      overrides.entrySwapCostPct,
      defaults.entrySwapCostPct,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    exitSwapCostPct: resolveConfigNumber(
      "exitSwapCostPct",
      overrides.exitSwapCostPct,
      defaults.exitSwapCostPct,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    txCostUsd: resolveConfigNumber(
      "txCostUsd",
      overrides.txCostUsd,
      defaults.txCostUsd,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    rangeHalfWidthPct: resolveRangeHalfWidthPct(overrides.rangeHalfWidthPct),
    rangeConcentrationCap: resolveConfigNumber(
      "rangeConcentrationCap",
      overrides.rangeConcentrationCap,
      defaults.rangeConcentrationCap,
      "a finite number >= 1",
      (candidate) => candidate >= 1,
    ),
  };
}

function resolvePromotionNumber(
  field: keyof DammV2PromotionThresholds,
  value: number | undefined,
  fallback: number,
  requirement: string,
  isValid: (candidate: number) => boolean,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || !isValid(value)) {
    throw new RangeError(
      `DammV2 promotion threshold.${field} must be ${requirement}; received ${String(value)}`,
    );
  }
  return value;
}

function resolvePromotionThresholds(
  overrides: Partial<DammV2PromotionThresholds>,
): DammV2PromotionThresholds {
  const defaults = DEFAULT_DAMM_V2_PROMOTION_THRESHOLDS;
  return {
    minClosedCount: resolvePromotionNumber(
      "minClosedCount",
      overrides.minClosedCount,
      defaults.minClosedCount,
      "an integer >= 0",
      isNonNegativeInteger,
    ),
    minProfitFactor: resolvePromotionNumber(
      "minProfitFactor",
      overrides.minProfitFactor,
      defaults.minProfitFactor,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    minNetPnlUsd: resolvePromotionNumber(
      "minNetPnlUsd",
      overrides.minNetPnlUsd,
      defaults.minNetPnlUsd,
      "a finite number",
      () => true,
    ),
    maxDrawdownPct: resolvePromotionNumber(
      "maxDrawdownPct",
      overrides.maxDrawdownPct,
      defaults.maxDrawdownPct,
      "a finite number >= 0",
      isNonNegativeFinite,
    ),
    maxUnpricedSkipped: resolvePromotionNumber(
      "maxUnpricedSkipped",
      overrides.maxUnpricedSkipped,
      defaults.maxUnpricedSkipped,
      "an integer >= 0",
      isNonNegativeInteger,
    ),
  };
}

/**
 * Constant-product IL-vs-HODL ratio for a price multiplier
 * `priceRatio = currentPrice / entryPrice`: `2 * sqrt(r) / (1 + r) - 1`.
 * Symmetric for r and 1/r, zero at r = 1, `-5.71909584179365%` at r = 2 or
 * 0.5. This is NOT the LP USD mark — it compares the LP value against holding
 * the entry basket. Returns null for non-finite or non-positive ratios.
 */
function constantProductIlRatio(priceRatio: number): number | null {
  if (!finitePositive(priceRatio)) return null;
  const ratio = (2 * Math.sqrt(priceRatio)) / (1 + priceRatio) - 1;
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * Constant-product IL-vs-HODL percentage for a price multiplier
 * `priceRatio = currentPrice / entryPrice`:
 * `(2 * sqrt(r) / (1 + r) - 1) * 100`. At r = 2 (2x up) or r = 0.5 (0.5x
 * down) this is `-5.71909584179365`. Returns null for invalid ratios.
 *
 * This is the IL-vs-HODL diagnostic only — never the LP USD mark. Use
 * `computeDammV2LpValueUsd` for the unhedged USD mark-to-market of a position.
 */
export function constantProductIlVsHodlPct(priceRatio: number): number | null {
  const ratio = constantProductIlRatio(priceRatio);
  return ratio === null ? null : ratio * 100;
}

function concentratedValuePerLiquidity(
  price: number,
  lowerPrice: number,
  upperPrice: number,
): number {
  const sqrtLower = Math.sqrt(lowerPrice);
  const sqrtUpper = Math.sqrt(upperPrice);
  if (sqrtUpper <= sqrtLower) return Number.NaN;
  if (price <= lowerPrice) return (1 / sqrtLower - 1 / sqrtUpper) * price;
  if (price >= upperPrice) return sqrtUpper - sqrtLower;
  const sqrtPrice = Math.sqrt(price);
  return (1 / sqrtPrice - 1 / sqrtUpper) * price + (sqrtPrice - sqrtLower);
}

function isValidConcentratedBound(
  entryPriceUsd: number,
  lowerPriceUsd: number | null,
  upperPriceUsd: number | null,
): lowerPriceUsd is number {
  return (
    lowerPriceUsd !== null &&
    upperPriceUsd !== null &&
    lowerPriceUsd > 0 &&
    upperPriceUsd > lowerPriceUsd &&
    entryPriceUsd >= lowerPriceUsd &&
    entryPriceUsd <= upperPriceUsd
  );
}

/**
 * Unhedged USD mark-to-market of a bounded concentrated-liquidity position:
 * `depositedUsd * V(P, Pa, Pb) / V(P0, Pa, Pb)` where `V` is the constant-
 * product liquidity value in quote currency. As `[Pa, Pb] -> [0, ∞]` this
 * converges monotonically to the full-range unhedged mark
 * `depositedUsd * sqrt(currentPrice / entryPrice)`. Invalid inputs return null.
 * Module-private: callers use `computeDammV2LpValueUsd` so full-range null
 * bounds are never confused with invalid inputs.
 */
function concentratedLpValueUsd(params: DammV2LpValueParams): number | null {
  const { depositedUsd, entryPriceUsd, currentPriceUsd, lowerPriceUsd, upperPriceUsd } = params;
  if (!finitePositive(depositedUsd) || !finitePositive(currentPriceUsd)) return null;
  if (!isValidConcentratedBound(entryPriceUsd, lowerPriceUsd, upperPriceUsd)) return null;
  if (upperPriceUsd === null) return null;
  const entryValue = concentratedValuePerLiquidity(entryPriceUsd, lowerPriceUsd, upperPriceUsd);
  const currentValue = concentratedValuePerLiquidity(currentPriceUsd, lowerPriceUsd, upperPriceUsd);
  if (!finitePositive(entryValue) || !finitePositive(currentValue)) return null;
  const value = depositedUsd * (currentValue / entryValue);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The single public LP USD valuation boundary for DAMM v2 paper positions.
 *
 * A null bounded range (`lowerPriceUsd === null && upperPriceUsd === null`) is
 * the full-range constant-product model (`depositedUsd * sqrt(currentPrice /
 * entryPrice)`, the exact USD value of a 50/50 USD-quoted pool); a bounded
 * range uses the exact concentrated-liquidity value curve normalized at entry
 * (`depositedUsd * V(P) / V(P0)`). Both share the same unhedged USD basis and
 * converge as the range widens. IL-vs-HODL is a separate diagnostic
 * (`constantProductIlVsHodlPct`), never the USD mark. Invalid inputs return
 * null (never a fabricated mark); valid full-range inputs always return a
 * finite USD value.
 */
export function computeDammV2LpValueUsd(params: DammV2LpValueParams): number | null {
  if (
    !finitePositive(params.depositedUsd) ||
    !finitePositive(params.entryPriceUsd) ||
    !finitePositive(params.currentPriceUsd)
  ) {
    return null;
  }
  const fullRange = params.lowerPriceUsd === null && params.upperPriceUsd === null;
  if (fullRange) {
    const priceRatio = params.currentPriceUsd / params.entryPriceUsd;
    if (!finitePositive(priceRatio)) return null;
    const value = params.depositedUsd * Math.sqrt(priceRatio);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  return concentratedLpValueUsd(params);
}

function concentrationForRange(
  rangeHalfWidthPct: number | null | undefined,
  rangeConcentrationCap: number | undefined,
): number | null {
  if (rangeHalfWidthPct === null || rangeHalfWidthPct === undefined) return 1;
  if (!Number.isFinite(rangeHalfWidthPct) || rangeHalfWidthPct <= 0 || rangeHalfWidthPct >= 1) {
    return null;
  }
  const cap =
    rangeConcentrationCap !== undefined &&
    Number.isFinite(rangeConcentrationCap) &&
    rangeConcentrationCap >= 1
      ? rangeConcentrationCap
      : DEFAULT_RANGE_CONCENTRATION_CAP;
  const spanPct = 2 * rangeHalfWidthPct;
  const raw = RANGE_REFERENCE_SPAN_PCT / spanPct;
  return Math.min(Math.max(raw, 1), cap);
}

function feeShareFraction(
  positionSizeUsd: number,
  poolTvlUsd: number,
  rangeHalfWidthPct: number | null | undefined,
  rangeConcentrationCap: number | undefined,
): number | null {
  const concentration = concentrationForRange(rangeHalfWidthPct, rangeConcentrationCap);
  if (concentration === null) return null;
  const share = Math.min((positionSizeUsd / poolTvlUsd) * concentration, 1);
  return Number.isFinite(share) && share > 0 ? share : null;
}

/**
 * One-interval paper fee accrual from recorded/measured pool fees:
 * `positionShare * intervalPoolFeesUsd`, where `intervalPoolFeesUsd` is the
 * measured trailing-24h fee flow prorated over a window capped at 2× the
 * refresh interval. The share is proportional to TVL (full-range cp-amm) and
 * scaled by the bounded-range concentration factor when a range is set,
 * capped at 100%. Accrual can never exceed the measured pool interval fees.
 * Returns null on missing/non-finite inputs (fail-closed, never fabricates).
 */
function isValidAccrualInput(params: DammV2FeeAccrualParams): boolean {
  const fees24hUsd = finiteNonNegativeOrNull(params.fees24hUsd);
  return (
    fees24hUsd !== null &&
    finitePositive(params.positionSizeUsd) &&
    finitePositive(params.poolTvlUsd) &&
    finitePositive(params.elapsedMs) &&
    finitePositive(params.refreshIntervalMs)
  );
}

function computeDammV2FeeAccrual(params: DammV2FeeAccrualParams): DammV2FeeAccrual | null {
  if (!isValidAccrualInput(params)) return null;
  const fees24hUsd = finiteNonNegativeOrNull(params.fees24hUsd) ?? 0;
  const share = feeShareFraction(
    params.positionSizeUsd,
    params.poolTvlUsd,
    params.rangeHalfWidthPct,
    params.rangeConcentrationCap,
  );
  if (share === null) return null;
  const windowMs = Math.min(params.elapsedMs, 2 * params.refreshIntervalMs);
  const intervalPoolFeesUsd = fees24hUsd * (windowMs / DAY_MS);
  if (!Number.isFinite(intervalPoolFeesUsd) || intervalPoolFeesUsd < 0) return null;
  const capped = Math.min(share * intervalPoolFeesUsd, intervalPoolFeesUsd);
  return {
    share,
    intervalPoolFeesUsd,
    accrualUsd: Number.isFinite(capped) && capped > 0 ? capped : 0,
  };
}

function finiteNonNegative(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function exitReasonFor(
  params: DammV2PaperExitInput,
  nowMs: number,
  config: Pick<
    DammV2PaperConfig,
    "takeProfitPct" | "stopLossPct" | "maxHoldMs" | "feeDecayExitRatio" | "feeDecayMinHoldMs"
  >,
): DammV2ExitReason | null {
  const equityUsd = params.currentValueUsd + params.accruedFeesUsd - params.entryCostUsd;
  const depositedUsd = params.depositedUsd;
  const ageMs = Math.max(nowMs - params.openedAtMs, 0);
  const toleranceUsd =
    Number.EPSILON * 8 * Math.max(1, Math.abs(depositedUsd), Math.abs(equityUsd));
  const stopLossThreshold = depositedUsd * (1 - config.stopLossPct);
  const takeProfitThreshold = depositedUsd * (1 + config.takeProfitPct);
  if (equityUsd <= stopLossThreshold + toleranceUsd) return "stop-loss";
  if (equityUsd >= takeProfitThreshold - toleranceUsd) return "take-profit";
  const feeDecayed =
    ageMs >= config.feeDecayMinHoldMs &&
    finitePositive(params.entryFeeAprPct) &&
    params.currentFeeAprPct !== null &&
    Number.isFinite(params.currentFeeAprPct) &&
    params.currentFeeAprPct >= 0 &&
    params.currentFeeAprPct < params.entryFeeAprPct * config.feeDecayExitRatio;
  if (feeDecayed) return "fee-decay";
  return ageMs >= config.maxHoldMs ? "max-hold" : null;
}

/**
 * Exit decision for an open DAMM v2 paper position using its current mark and
 * fees. Precedence: stop-loss → take-profit → fee-decay → max-hold. Realized
 * PnL subtracts modeled entry + exit swap and tx costs. Unknown current fee APR
 * never triggers fee-decay (fail-closed; max-hold still applies).
 */
function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isValidExitInput(params: DammV2PaperExitInput, nowMs: number): boolean {
  return (
    finitePositive(params.depositedUsd) &&
    Number.isFinite(nowMs) &&
    Number.isFinite(params.openedAtMs) &&
    isNonNegativeFinite(params.currentValueUsd) &&
    isNonNegativeFinite(params.accruedFeesUsd) &&
    isNonNegativeFinite(params.entryCostUsd)
  );
}

function evaluateDammV2PaperExit(
  params: DammV2PaperExitInput,
  nowMs: number,
  config: Pick<
    DammV2PaperConfig,
    | "takeProfitPct"
    | "stopLossPct"
    | "maxHoldMs"
    | "feeDecayExitRatio"
    | "feeDecayMinHoldMs"
    | "exitSwapCostPct"
    | "txCostUsd"
  >,
): DammV2PaperExitDecision | null {
  if (!isValidExitInput(params, nowMs)) return null;
  const reason = exitReasonFor(params, nowMs, config);
  if (reason === null) return null;
  const exitSwapCostPct = finiteNonNegative(config.exitSwapCostPct, 0);
  const txCostUsd = finiteNonNegative(config.txCostUsd, 0);
  const exitCostUsd = params.currentValueUsd * exitSwapCostPct + txCostUsd;
  const realizedPnlUsd =
    params.currentValueUsd +
    params.accruedFeesUsd -
    exitCostUsd -
    params.depositedUsd -
    params.entryCostUsd;
  return { reason, exitCostUsd, realizedPnlUsd };
}

interface SanitizedSnapshot {
  readonly priceUsd: number | null;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly feeAprPct: number | null;
  readonly poolAgeHours: number | null;
}

function feeAprPctFrom24h(fees24hUsd: number | null, tvlUsd: number | null): number | null {
  if (fees24hUsd === null || tvlUsd === null || tvlUsd <= 0) return null;
  const apr = (fees24hUsd * DAYS_PER_YEAR * 100) / tvlUsd;
  return Number.isFinite(apr) ? apr : null;
}

function poolAgeHoursAt(tsMs: number, createdAtMs: number | null): number | null {
  if (createdAtMs === null || createdAtMs <= 0) return null;
  const ageHours = (tsMs - createdAtMs) / HOUR_MS;
  return Number.isFinite(ageHours) && ageHours >= 0 ? ageHours : null;
}

function sanitizeSnapshot(snapshot: DammV2PoolSnapshot, tsMs: number): SanitizedSnapshot {
  const priceUsd = finitePositiveOrNull(snapshot.priceUsd);
  const tvlUsd = finitePositiveOrNull(snapshot.tvlUsd);
  const volume24hUsd = finiteNonNegativeOrNull(snapshot.volume24hUsd);
  const fees24hUsd = finiteNonNegativeOrNull(snapshot.fees24hUsd);
  const createdAtMs = finitePositiveOrNull(snapshot.poolCreatedAtMs);
  return {
    priceUsd,
    tvlUsd,
    volume24hUsd,
    fees24hUsd,
    feeAprPct: feeAprPctFrom24h(fees24hUsd, tvlUsd),
    poolAgeHours: poolAgeHoursAt(tsMs, createdAtMs),
  };
}

interface RangeBounds {
  readonly lowerPriceUsd: number | null;
  readonly upperPriceUsd: number | null;
}

function resolveRangeBounds(
  entryPriceUsd: number,
  halfWidthPct: number | null,
): RangeBounds | null {
  if (halfWidthPct === null) return { lowerPriceUsd: null, upperPriceUsd: null };
  if (!Number.isFinite(halfWidthPct) || halfWidthPct <= 0 || halfWidthPct >= 1) return null;
  const lowerPriceUsd = entryPriceUsd * (1 - halfWidthPct);
  const upperPriceUsd = entryPriceUsd * (1 + halfWidthPct);
  if (!(lowerPriceUsd > 0) || !(upperPriceUsd > lowerPriceUsd) || !Number.isFinite(upperPriceUsd)) {
    return null;
  }
  return { lowerPriceUsd, upperPriceUsd };
}

function minimumRejection(
  value: number | null,
  minimum: number,
  unknownReason: DammV2GateRejectionReason,
  belowReason: DammV2GateRejectionReason,
): DammV2GateRejectionReason | null {
  if (value === null) return unknownReason;
  return value < minimum ? belowReason : null;
}

type AdmissionEvaluation =
  | { readonly kind: "rejected"; readonly reason: DammV2GateRejectionReason }
  | {
      readonly kind: "admitted";
      readonly feeAprPct: number;
      readonly bounds: RangeBounds;
    };

function evaluateAdmission(
  sanitized: SanitizedSnapshot,
  entryPriceUsd: number,
  config: DammV2PaperConfig,
): AdmissionEvaluation {
  const tvlReason = minimumRejection(
    sanitized.tvlUsd,
    config.minTvlUsd,
    "tvl-unknown",
    "tvl-below-min",
  );
  if (tvlReason !== null) return { kind: "rejected", reason: tvlReason };
  const volumeReason = minimumRejection(
    sanitized.volume24hUsd,
    config.minVolume24hUsd,
    "volume-unknown",
    "volume-below-min",
  );
  if (volumeReason !== null) return { kind: "rejected", reason: volumeReason };
  const feeAprPct = sanitized.feeAprPct;
  if (feeAprPct === null) return { kind: "rejected", reason: "fees-unknown" };
  if (feeAprPct < config.minFeeAprPct) return { kind: "rejected", reason: "fee-apr-below-min" };
  const ageReason = poolAgeRejection(sanitized.poolAgeHours, config);
  if (ageReason !== null) return { kind: "rejected", reason: ageReason };
  const bounds = resolveRangeBounds(entryPriceUsd, config.rangeHalfWidthPct);
  if (bounds === null) return { kind: "rejected", reason: "range-invalid" };
  return { kind: "admitted", feeAprPct, bounds };
}

function poolAgeRejection(
  poolAgeHours: number | null,
  config: Pick<DammV2PaperConfig, "minPoolAgeHours" | "maxPoolAgeHours">,
): DammV2GateRejectionReason | null {
  if (poolAgeHours === null) return "pool-age-unknown";
  if (poolAgeHours < config.minPoolAgeHours) return "pool-age-below-min";
  if (poolAgeHours > config.maxPoolAgeHours) return "pool-age-above-max";
  return null;
}

interface OpenPositionState {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  lastAccruedAtMs: number;
  lastMarkedAtMs: number;
  readonly entryPriceUsd: number;
  readonly entryFeeAprPct: number;
  readonly lowerPriceUsd: number | null;
  readonly upperPriceUsd: number | null;
  readonly depositedUsd: number;
  readonly entryCostUsd: number;
  currentValueUsd: number;
  accruedFeesUsd: number;
}

interface ReplayState {
  readonly config: DammV2PaperConfig;
  readonly openByPool: Map<string, OpenPositionState>;
  readonly closed: DammV2ClosedPaperPosition[];
  readonly gateCounts: Map<DammV2GateRejectionReason, number>;
  closedNetPnlUsd: number;
  unpricedSkipped: number;
  snapshotsProcessed: number;
}

interface ReplayEvent {
  readonly poolAddress: string;
  readonly tsSec: number;
  readonly tsMs: number;
  readonly snapshot: DammV2PoolSnapshot;
}

interface EventCollection {
  readonly events: ReadonlyArray<ReplayEvent>;
  readonly invalidSnapshotsSkipped: number;
  readonly duplicateSnapshotsSkipped: number;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function collectEvents(pools: ReadonlyArray<DammV2PoolSeries>): EventCollection {
  const events: ReplayEvent[] = [];
  const seen = new Set<string>();
  let invalidSnapshotsSkipped = 0;
  let duplicateSnapshotsSkipped = 0;
  for (const pool of pools) {
    const sorted = [...pool.snapshots].sort((left, right) => left.tsSec - right.tsSec);
    for (const snapshot of sorted) {
      if (!Number.isFinite(snapshot.tsSec) || snapshot.tsSec <= 0) {
        invalidSnapshotsSkipped += 1;
        continue;
      }
      const tsMs = snapshot.tsSec * 1000;
      if (!Number.isFinite(tsMs)) {
        invalidSnapshotsSkipped += 1;
        continue;
      }
      const key = `${pool.poolAddress}\u0000${String(snapshot.tsSec)}`;
      if (seen.has(key)) {
        duplicateSnapshotsSkipped += 1;
        continue;
      }
      seen.add(key);
      events.push({
        poolAddress: pool.poolAddress,
        tsSec: snapshot.tsSec,
        tsMs,
        snapshot,
      });
    }
  }
  events.sort(
    (left, right) => left.tsMs - right.tsMs || compareStrings(left.poolAddress, right.poolAddress),
  );
  return { events, invalidSnapshotsSkipped, duplicateSnapshotsSkipped };
}

function incrementGate(state: ReplayState, reason: DammV2GateRejectionReason): void {
  state.gateCounts.set(reason, (state.gateCounts.get(reason) ?? 0) + 1);
}

function sumOpenCommittedUsd(state: ReplayState): number {
  let total = 0;
  for (const position of state.openByPool.values()) {
    total += position.depositedUsd + position.entryCostUsd;
  }
  return total;
}

function entryCostFor(config: DammV2PaperConfig): number {
  return config.entrySizeUsd * config.entrySwapCostPct + config.txCostUsd;
}

function exceedsCapacity(state: ReplayState): boolean {
  if (state.openByPool.size >= state.config.maxOpenPositions) return true;
  const committedUsd = sumOpenCommittedUsd(state);
  const availableCashUsd = state.config.portfolioUsd + state.closedNetPnlUsd - committedUsd;
  return availableCashUsd < state.config.entrySizeUsd + entryCostFor(state.config);
}

function accrualForSnapshot(
  depositedUsd: number,
  sanitized: SanitizedSnapshot,
  elapsedMs: number,
  config: DammV2PaperConfig,
  currentPriceUsd: number,
  lowerPriceUsd: number | null,
  upperPriceUsd: number | null,
): number {
  if (
    sanitized.fees24hUsd === null ||
    sanitized.tvlUsd === null ||
    !(elapsedMs > 0) ||
    !finitePositive(currentPriceUsd)
  ) {
    return 0;
  }
  if (
    lowerPriceUsd !== null &&
    upperPriceUsd !== null &&
    (currentPriceUsd <= lowerPriceUsd || currentPriceUsd >= upperPriceUsd)
  ) {
    return 0;
  }
  const accrual = computeDammV2FeeAccrual({
    positionSizeUsd: depositedUsd,
    poolTvlUsd: sanitized.tvlUsd,
    fees24hUsd: sanitized.fees24hUsd,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
    rangeHalfWidthPct: config.rangeHalfWidthPct,
    rangeConcentrationCap: config.rangeConcentrationCap,
  });
  return accrual === null ? 0 : accrual.accrualUsd;
}

function closePosition(
  state: ReplayState,
  position: OpenPositionState,
  closedAtMs: number,
  decision: DammV2PaperExitDecision,
): void {
  const row: DammV2ClosedPaperPosition = {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    status: "closed",
    openedAtMs: position.openedAtMs,
    lastMarkedAtMs: position.lastMarkedAtMs,
    closedAtMs,
    exitReason: decision.reason,
    entryPriceUsd: position.entryPriceUsd,
    entryFeeAprPct: position.entryFeeAprPct,
    lowerPriceUsd: position.lowerPriceUsd,
    upperPriceUsd: position.upperPriceUsd,
    depositedUsd: position.depositedUsd,
    entryCostUsd: position.entryCostUsd,
    exitCostUsd: decision.exitCostUsd,
    currentValueUsd: position.currentValueUsd,
    accruedFeesUsd: position.accruedFeesUsd,
    realizedPnlUsd: decision.realizedPnlUsd,
    unrealizedPnlUsd: null,
  };
  state.closed.push(row);
  state.closedNetPnlUsd += decision.realizedPnlUsd;
  state.openByPool.delete(position.poolAddress);
}

function advanceOpenPosition(
  state: ReplayState,
  position: OpenPositionState,
  sanitized: SanitizedSnapshot,
  tsMs: number,
): void {
  const currentPriceUsd = sanitized.priceUsd;
  if (currentPriceUsd === null) {
    state.unpricedSkipped += 1;
    return;
  }
  const currentValueUsd = computeDammV2LpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPriceUsd: position.entryPriceUsd,
    currentPriceUsd,
    lowerPriceUsd: position.lowerPriceUsd,
    upperPriceUsd: position.upperPriceUsd,
  });
  if (currentValueUsd === null) {
    state.unpricedSkipped += 1;
    return;
  }
  const elapsedMs = Math.max(tsMs - position.lastAccruedAtMs, 0);
  const accrualUsd = accrualForSnapshot(
    position.depositedUsd,
    sanitized,
    elapsedMs,
    state.config,
    currentPriceUsd,
    position.lowerPriceUsd,
    position.upperPriceUsd,
  );
  position.currentValueUsd = currentValueUsd;
  position.lastMarkedAtMs = tsMs;
  position.lastAccruedAtMs = tsMs;
  position.accruedFeesUsd += accrualUsd;
  const decision = evaluateDammV2PaperExit(
    {
      depositedUsd: position.depositedUsd,
      entryCostUsd: position.entryCostUsd,
      currentValueUsd: position.currentValueUsd,
      accruedFeesUsd: position.accruedFeesUsd,
      openedAtMs: position.openedAtMs,
      entryFeeAprPct: position.entryFeeAprPct,
      currentFeeAprPct: sanitized.feeAprPct,
    },
    tsMs,
    state.config,
  );
  if (decision !== null) closePosition(state, position, tsMs, decision);
}

function admitCandidate(
  state: ReplayState,
  event: ReplayEvent,
  sanitized: SanitizedSnapshot,
): void {
  if (sanitized.priceUsd === null) {
    incrementGate(state, "price-unknown");
    return;
  }
  const admission = evaluateAdmission(sanitized, sanitized.priceUsd, state.config);
  if (admission.kind === "rejected") {
    incrementGate(state, admission.reason);
    return;
  }
  if (exceedsCapacity(state)) {
    incrementGate(state, "capacity");
    return;
  }
  const entryCostUsd = entryCostFor(state.config);
  const position: OpenPositionState = {
    positionId: `damm-v2-paper-${event.poolAddress}-${String(event.tsSec)}`,
    poolAddress: event.poolAddress,
    openedAtMs: event.tsMs,
    lastAccruedAtMs: event.tsMs,
    lastMarkedAtMs: event.tsMs,
    entryPriceUsd: sanitized.priceUsd,
    entryFeeAprPct: admission.feeAprPct,
    lowerPriceUsd: admission.bounds.lowerPriceUsd,
    upperPriceUsd: admission.bounds.upperPriceUsd,
    depositedUsd: state.config.entrySizeUsd,
    entryCostUsd,
    currentValueUsd: state.config.entrySizeUsd,
    accruedFeesUsd: 0,
  };
  state.openByPool.set(event.poolAddress, position);
}

function processEvent(state: ReplayState, event: ReplayEvent): void {
  state.snapshotsProcessed += 1;
  const sanitized = sanitizeSnapshot(event.snapshot, event.tsMs);
  const open = state.openByPool.get(event.poolAddress);
  if (open !== undefined) {
    advanceOpenPosition(state, open, sanitized, event.tsMs);
    return;
  }
  admitCandidate(state, event, sanitized);
}

function openPositionRow(position: OpenPositionState): DammV2OpenPaperPosition {
  const unrealizedPnlUsd =
    position.currentValueUsd +
    position.accruedFeesUsd -
    position.depositedUsd -
    position.entryCostUsd;
  return {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    status: "open",
    openedAtMs: position.openedAtMs,
    lastMarkedAtMs: position.lastMarkedAtMs,
    closedAtMs: null,
    exitReason: null,
    entryPriceUsd: position.entryPriceUsd,
    entryFeeAprPct: position.entryFeeAprPct,
    lowerPriceUsd: position.lowerPriceUsd,
    upperPriceUsd: position.upperPriceUsd,
    depositedUsd: position.depositedUsd,
    entryCostUsd: position.entryCostUsd,
    exitCostUsd: 0,
    currentValueUsd: position.currentValueUsd,
    accruedFeesUsd: position.accruedFeesUsd,
    realizedPnlUsd: null,
    unrealizedPnlUsd,
  };
}

function finalizedPositions(state: ReplayState): DammV2PaperPosition[] {
  const rows = [...state.closed, ...[...state.openByPool.values()].map(openPositionRow)];
  rows.sort(
    (left, right) =>
      left.openedAtMs - right.openedAtMs ||
      compareStrings(left.poolAddress, right.poolAddress) ||
      compareStrings(left.positionId, right.positionId),
  );
  return rows;
}

function gateRejectionSummary(state: ReplayState): DammV2GateRejectionCount[] {
  const summary: DammV2GateRejectionCount[] = [];
  for (const reason of GATE_REASON_ORDER) {
    const count = state.gateCounts.get(reason) ?? 0;
    if (count > 0) summary.push({ reason, count });
  }
  return summary;
}

/**
 * Replay a recorded snapshot series across all pools in deterministic
 * chronological order. Pure and fail-closed: open positions are one per pool,
 * entries never reuse a snapshot that just closed a position, and unknown
 * prices/TVL/fees never fabricate a mark or accrual.
 */
function replayDammV2PaperSeries(
  pools: ReadonlyArray<DammV2PoolSeries>,
  overrides: Partial<DammV2PaperConfig> = {},
): DammV2PaperReplayResult {
  const config = resolveDammV2PaperConfig(overrides);
  const collection = collectEvents(pools);
  const state: ReplayState = {
    config,
    openByPool: new Map<string, OpenPositionState>(),
    closed: [],
    gateCounts: new Map<DammV2GateRejectionReason, number>(),
    closedNetPnlUsd: 0,
    unpricedSkipped: 0,
    snapshotsProcessed: 0,
  };
  for (const event of collection.events) processEvent(state, event);
  return {
    config,
    positions: finalizedPositions(state),
    gateRejections: gateRejectionSummary(state),
    snapshotsProcessed: state.snapshotsProcessed,
    invalidSnapshotsSkipped: collection.invalidSnapshotsSkipped,
    duplicateSnapshotsSkipped: collection.duplicateSnapshotsSkipped,
    unpricedSkipped: state.unpricedSkipped,
  };
}

interface ClosedMetrics {
  readonly wins: number;
  readonly losses: number;
  readonly flatCount: number;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
  readonly netPnlUsd: number;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly profitFactorState: DammV2ProfitFactor;
  readonly grossFeesUsd: number;
  readonly totalCostsUsd: number;
  readonly feeRetentionPct: number | null;
}

function closedPnlOf(position: DammV2ClosedPaperPosition): number {
  return position.realizedPnlUsd;
}

interface ProfitFactorSummary {
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly profitFactorState: DammV2ProfitFactor;
}

function profitFactorOf(
  closedCount: number,
  grossWinsUsd: number,
  grossLossesUsd: number,
): ProfitFactorSummary {
  if (closedCount === 0) {
    return {
      profitFactor: null,
      profitFactorUnbounded: false,
      profitFactorState: { kind: "none" },
    };
  }
  if (grossLossesUsd > 0) {
    const value = grossWinsUsd / grossLossesUsd;
    return {
      profitFactor: value,
      profitFactorUnbounded: false,
      profitFactorState: { kind: "ratio", value },
    };
  }
  if (grossWinsUsd > 0) {
    return {
      profitFactor: null,
      profitFactorUnbounded: true,
      profitFactorState: { kind: "unbounded" },
    };
  }
  return {
    profitFactor: 0,
    profitFactorUnbounded: false,
    profitFactorState: { kind: "ratio", value: 0 },
  };
}

function closedMetricsOf(closed: ReadonlyArray<DammV2ClosedPaperPosition>): ClosedMetrics {
  let wins = 0;
  let losses = 0;
  let flatCount = 0;
  let grossWinsUsd = 0;
  let grossLossesUsd = 0;
  let netPnlUsd = 0;
  let grossFeesUsd = 0;
  let totalCostsUsd = 0;
  for (const position of closed) {
    const pnl = closedPnlOf(position);
    netPnlUsd += pnl;
    if (pnl > 0) {
      wins += 1;
      grossWinsUsd += pnl;
    } else if (pnl < 0) {
      losses += 1;
      grossLossesUsd += Math.abs(pnl);
    } else {
      flatCount += 1;
    }
    grossFeesUsd += position.accruedFeesUsd;
    totalCostsUsd += position.entryCostUsd + position.exitCostUsd;
  }
  const { profitFactor, profitFactorUnbounded, profitFactorState } = profitFactorOf(
    closed.length,
    grossWinsUsd,
    grossLossesUsd,
  );
  const feeRetentionPct =
    grossFeesUsd > 0 ? ((grossFeesUsd - totalCostsUsd) / grossFeesUsd) * 100 : null;
  return {
    wins,
    losses,
    flatCount,
    grossWinsUsd,
    grossLossesUsd,
    netPnlUsd,
    profitFactor,
    profitFactorUnbounded,
    profitFactorState,
    grossFeesUsd,
    totalCostsUsd,
    feeRetentionPct,
  };
}

interface DrawdownSummary {
  readonly maxDrawdownUsd: number | null;
  readonly maxDrawdownPct: number | null;
}

function drawdownOf(
  closed: ReadonlyArray<DammV2ClosedPaperPosition>,
  portfolioUsd: number,
): DrawdownSummary {
  if (closed.length === 0) return { maxDrawdownUsd: null, maxDrawdownPct: null };
  const chronological = [...closed].sort(
    (left, right) =>
      left.closedAtMs - right.closedAtMs || compareStrings(left.positionId, right.positionId),
  );
  let cumulativeRealizedPnlUsd = 0;
  let peakEquity = portfolioUsd;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  for (const position of chronological) {
    cumulativeRealizedPnlUsd += closedPnlOf(position);
    const equity = portfolioUsd + cumulativeRealizedPnlUsd;
    if (equity > peakEquity) peakEquity = equity;
    const drawdownUsd = peakEquity - equity;
    maxDrawdownUsd = Math.max(maxDrawdownUsd, drawdownUsd);
    if (peakEquity > 0) {
      maxDrawdownPct = Math.max(maxDrawdownPct, (drawdownUsd / peakEquity) * 100);
    }
  }
  return { maxDrawdownUsd, maxDrawdownPct };
}

function formatFixed(value: number, digits = 2): string {
  return value.toFixed(digits);
}

function profitFactorPass(
  metrics: Pick<DammV2PaperCohortReport, "profitFactorState">,
  thresholds: DammV2PromotionThresholds,
  closedCount: number,
): boolean {
  if (closedCount === 0) return false;
  if (metrics.profitFactorState.kind === "unbounded") return true;
  return (
    metrics.profitFactorState.kind === "ratio" &&
    metrics.profitFactorState.value > thresholds.minProfitFactor
  );
}

function profitFactorActual(metrics: Pick<DammV2PaperCohortReport, "profitFactorState">): string {
  if (metrics.profitFactorState.kind === "unbounded") return "unbounded";
  return metrics.profitFactorState.kind === "ratio"
    ? formatFixed(metrics.profitFactorState.value, 4)
    : "unknown";
}

function buildPromotionReadiness(
  report: Pick<
    DammV2PaperCohortReport,
    "closedCount" | "netPnlUsd" | "profitFactorState" | "maxDrawdownPct" | "unpricedSkipped"
  >,
  thresholds: DammV2PromotionThresholds,
): DammV2PromotionReadiness {
  const criteria: DammV2PromotionCriterion[] = [
    {
      name: "closedCount",
      pass: report.closedCount >= thresholds.minClosedCount,
      actual: String(report.closedCount),
      required: `>= ${String(thresholds.minClosedCount)}`,
    },
    {
      name: "netPnlUsd",
      pass: report.netPnlUsd > thresholds.minNetPnlUsd,
      actual: formatFixed(report.netPnlUsd, 4),
      required: `> ${formatFixed(thresholds.minNetPnlUsd, 4)}`,
    },
    {
      name: "profitFactor",
      pass: profitFactorPass(report, thresholds, report.closedCount),
      actual: profitFactorActual(report),
      required: `> ${formatFixed(thresholds.minProfitFactor, 4)}`,
    },
    {
      name: "maxDrawdownPct",
      pass: report.maxDrawdownPct !== null && report.maxDrawdownPct <= thresholds.maxDrawdownPct,
      actual: report.maxDrawdownPct === null ? "unknown" : `${formatFixed(report.maxDrawdownPct)}%`,
      required: `<= ${formatFixed(thresholds.maxDrawdownPct)}%`,
    },
    {
      name: "unpricedSkipped",
      pass: report.unpricedSkipped <= thresholds.maxUnpricedSkipped,
      actual: String(report.unpricedSkipped),
      required: `<= ${String(thresholds.maxUnpricedSkipped)}`,
    },
  ];
  const unmetCriteria = criteria
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.name);
  return {
    ready: unmetCriteria.length === 0,
    thresholds,
    criteria,
    unmetCriteria,
  };
}

interface OpenMetrics {
  readonly depositedUsd: number;
  readonly valueUsd: number;
  readonly feesUsd: number;
  readonly unrealizedPnlUsd: number;
}

function openMetricsOf(open: ReadonlyArray<DammV2OpenPaperPosition>): OpenMetrics {
  let depositedUsd = 0;
  let valueUsd = 0;
  let feesUsd = 0;
  let unrealizedPnlUsd = 0;
  for (const position of open) {
    depositedUsd += position.depositedUsd;
    valueUsd += position.currentValueUsd;
    feesUsd += position.accruedFeesUsd;
    unrealizedPnlUsd += position.unrealizedPnlUsd;
  }
  return { depositedUsd, valueUsd, feesUsd, unrealizedPnlUsd };
}

/**
 * Evaluate a recorded DAMM v2 snapshot cohort into closed/open separated
 * metrics and an explicit promotion-readiness verdict. Closed-trade metrics
 * never include open positions; missing/unknown inputs fail closed.
 */
export function evaluateDammV2PaperCohort(input: DammV2PaperCohortInput): DammV2PaperCohortReport {
  const replay = replayDammV2PaperSeries(input.pools, input.config);
  const closed = replay.positions.filter(
    (position): position is DammV2ClosedPaperPosition => position.status === "closed",
  );
  const open = replay.positions.filter(
    (position): position is DammV2OpenPaperPosition => position.status === "open",
  );
  const metrics = closedMetricsOf(closed);
  const drawdown = drawdownOf(closed, replay.config.portfolioUsd);
  const openMetrics = openMetricsOf(open);
  const thresholds = resolvePromotionThresholds(input.promotion ?? {});
  const winRatePct = closed.length > 0 ? (metrics.wins / closed.length) * 100 : null;
  const base = {
    venue: "meteora-damm-v2" as const,
    config: replay.config,
    warnings: [...(input.warnings ?? [])],
    closedCount: closed.length,
    openCount: open.length,
    wins: metrics.wins,
    losses: metrics.losses,
    flatCount: metrics.flatCount,
    winRatePct,
    profitFactor: metrics.profitFactor,
    profitFactorUnbounded: metrics.profitFactorUnbounded,
    profitFactorState: metrics.profitFactorState,
    netPnlUsd: metrics.netPnlUsd,
    grossFeesUsd: metrics.grossFeesUsd,
    totalCostsUsd: metrics.totalCostsUsd,
    feeRetentionPct: metrics.feeRetentionPct,
    maxDrawdownUsd: drawdown.maxDrawdownUsd,
    maxDrawdownPct: drawdown.maxDrawdownPct,
    unpricedSkipped: replay.unpricedSkipped,
    gateRejections: replay.gateRejections,
    openDepositedUsd: openMetrics.depositedUsd,
    openValueUsd: openMetrics.valueUsd,
    openFeesUsd: openMetrics.feesUsd,
    openUnrealizedPnlUsd: openMetrics.unrealizedPnlUsd,
    snapshotsProcessed: replay.snapshotsProcessed,
    invalidSnapshotsSkipped: replay.invalidSnapshotsSkipped,
    duplicateSnapshotsSkipped: replay.duplicateSnapshotsSkipped,
  };
  const promotionReadiness = buildPromotionReadiness(base, thresholds);
  return {
    ...base,
    promotionReadiness,
    positions: replay.positions,
  };
}

function renderCriterion(criterion: DammV2PromotionCriterion): string {
  const marker = criterion.pass ? "[PASS]" : "[FAIL]";
  return `  ${marker} ${criterion.name}: actual ${criterion.actual}; required ${criterion.required}`;
}

function renderGateRejection(row: DammV2GateRejectionCount): string {
  return `  ${row.reason}: ${String(row.count)}`;
}

/**
 * Render a cohort report as concise deterministic text alongside the JSON
 * report object.
 */
export function renderDammV2CohortReport(report: DammV2PaperCohortReport): string {
  const lines: string[] = [
    "Meteora DAMM v2 (cp-amm) paper cohort",
    `closed=${String(report.closedCount)} open=${String(report.openCount)} wins=${String(report.wins)} losses=${String(report.losses)} flat=${String(report.flatCount)} winRate=${report.winRatePct === null ? "n/a" : `${formatFixed(report.winRatePct)}%`}`,
    `netPnlUsd=${formatFixed(report.netPnlUsd, 4)} grossFeesUsd=${formatFixed(report.grossFeesUsd, 4)} totalCostsUsd=${formatFixed(report.totalCostsUsd, 4)} feeRetention=${report.feeRetentionPct === null ? "n/a" : `${formatFixed(report.feeRetentionPct)}%`}`,
    `profitFactor=${report.profitFactorUnbounded ? "unbounded" : report.profitFactor === null ? "n/a" : formatFixed(report.profitFactor, 4)} maxDrawdown=${report.maxDrawdownPct === null ? "n/a" : `${formatFixed(report.maxDrawdownPct)}%`} unpricedSkipped=${String(report.unpricedSkipped)}`,
    `openDepositedUsd=${formatFixed(report.openDepositedUsd, 4)} openValueUsd=${formatFixed(report.openValueUsd, 4)} openFeesUsd=${formatFixed(report.openFeesUsd, 4)} openUnrealizedPnlUsd=${formatFixed(report.openUnrealizedPnlUsd, 4)}`,
    `promotionReadiness=${report.promotionReadiness.ready ? "READY" : "NOT READY"}`,
    ...report.promotionReadiness.criteria.map(renderCriterion),
    "warnings:",
    ...(report.warnings.length === 0
      ? ["  (none)"]
      : report.warnings.map((warning) => `  - ${warning}`)),
    "gateRejections:",
    ...(report.gateRejections.length === 0
      ? ["  (none)"]
      : report.gateRejections.map(renderGateRejection)),
  ];
  return lines.join("\n");
}
