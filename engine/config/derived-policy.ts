/**
 * Tier 1 derived policy helpers (`docs/config-layers.md` §3).
 *
 * Each helper is a pure, integer-exact formula over Tier 0 switches with a
 * static fallback. Callers apply it only when no explicit layer set the key,
 * so an operator override always wins.
 */

/** Provenance rule id for T1-2 (derived min-ticket percentage floor). */
export const MIN_TICKET_PCT_RULE = "T1-2";

/** Provenance formula string for T1-2. */
export const MIN_TICKET_PCT_FORMULA =
  "max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity * 0.001); default MIN_ENTRY_SIZE_PCT = 0.001";

/**
 * Derived equity-share floor for `MIN_ENTRY_SIZE_PCT` when Tier 0 is active
 * (`prism.toml` present) and the operator did not pin the key. The loader's
 * legacy default stays 0 (off) so profiles without Tier 0 are byte-identical.
 */
const DERIVED_MIN_ENTRY_SIZE_PCT = 0.001;

/**
 * `MIN_ENTRY_SIZE_PCT` for an unset operator value: 0.001 of equity when Tier 0
 * is active, else the loader's 0 (off) static fallback.
 */
export function deriveMinEntrySizePct(tier0Active: boolean): number {
  return tier0Active ? DERIVED_MIN_ENTRY_SIZE_PCT : 0;
}

/** Provenance rule id for T1-7 (two-venue sizing and ladder topology). */
export const LADDER_SLOTS_RULE = "T1-7";

/** Provenance formula string for T1-7. */
export const LADDER_SLOTS_FORMULA = "max(operator_value, lanes.ladder ? 2 : 1)";

/**
 * `MAX_POSITIONS_PER_POOL` for an unset operator value: two ladder legs when
 * `lanes.ladder` is on, else the loader's one-slot static fallback.
 */
export function deriveLadderSlots(ladderEnabled: boolean): number {
  return ladderEnabled ? 2 : 1;
}

/**
 * Effective per-pool slot cap shared by the gate owners: an explicit config
 * value wins, otherwise the T1-7 fallback applies (2 with the ladder on, the
 * loader's 1-slot default with it off).
 */
export function effectiveMaxPositionsPerPool(
  configured: number | undefined,
  ladderEnabled: boolean,
): number {
  return configured ?? deriveLadderSlots(ladderEnabled);
}

/** Provenance rule id for T1-6 (round-trip-cost thresholds). */
export const ROUND_TRIP_THRESHOLDS_RULE = "T1-6";

/** Provenance formula string for T1-6. */
export const ROUND_TRIP_THRESHOLDS_FORMULA =
  "roundTripCostPct = roundTripCostUsd / positionSizeUsd; minFeeAprPct = max(roundTripCostPct * 365 / horizonDays * overhead_multiple, static_floor); minNetBenefitUsd = max(roundTripCostUsd * overhead_multiple, dust_floor)";

const DEFAULT_THRESHOLD_HORIZON_DAYS = 30;
const DEFAULT_OVERHEAD_MULTIPLE = 2.5;

/** One modeled round trip (entry swap + exit swap + harvest + tx fees), in USD. */
function deriveRoundTripCostUsd(input: {
  readonly positionSizeUsd: number;
  readonly swapCostPct: number;
  readonly txCostUsd: number;
  readonly harvestCostUsd: number;
}): number {
  const size = Math.max(0, input.positionSizeUsd);
  const swap = Math.max(0, input.swapCostPct);
  const tx = Math.max(0, input.txCostUsd);
  const harvest = Math.max(0, input.harvestCostUsd);
  return 2 * swap * size + 2 * tx + harvest;
}

/** Estimated position size for load-time threshold derivation (paper equity estimate). */
export function derivePositionSizeEstimateUsd(input: {
  readonly paperPortfolioUsd: number;
  readonly capitalPerPositionPct: number;
  readonly maxEntrySizePct: number;
  readonly minEntrySizeUsd: number;
}): number {
  const sharePct =
    input.capitalPerPositionPct > 0 ? input.capitalPerPositionPct : input.maxEntrySizePct;
  const sized = input.paperPortfolioUsd * Math.max(0, sharePct);
  return Math.max(input.minEntrySizeUsd, sized);
}

export interface RoundTripThresholdFloors {
  readonly minFeeIlRatio: number;
  readonly marketScanMinFeeApr: number;
  readonly marketScanMajorMinFeeApr: number;
  readonly marketScanRunnerMinFeeApr: number;
  readonly discoveryMinFeeRatio: number;
  readonly feeDecayExitPct: number;
  readonly yieldRegressionExitPct: number;
  readonly feeDeathRatioFloor: number;
  readonly minRebalanceNetBenefitPct: number;
  readonly minRebalanceNetBenefitUsd: number;
  readonly expectedProfitMinNetUsd: number;
  readonly harvestMinNetUsd: number;
  readonly minCompoundFeesUsd: number;
  readonly gasAwareMinDaysOfFeesPaidAhead: number;
}

export interface RoundTripThresholdDerivation extends RoundTripThresholdFloors {
  readonly positionSizeUsd: number;
  readonly roundTripCostUsd: number;
  readonly roundTripCostPct: number;
  readonly horizonDays: number;
  readonly overheadMultiple: number;
}

/**
 * T1-6: derive fee/profit thresholds from the modeled round-trip cost, each
 * floored at its existing static constant (`docs/config-layers.md` §3). Static
 * floors always win unless the modeled cost is higher, so an explicit override
 * and the fallback constants stay unchanged.
 */
export function deriveRoundTripThresholds(
  floors: RoundTripThresholdFloors,
  input: {
    readonly positionSizeUsd: number;
    readonly swapCostPct: number;
    readonly txCostUsd: number;
    readonly harvestCostUsd: number;
    readonly horizonDays?: number;
    readonly overheadMultiple?: number;
  },
): RoundTripThresholdDerivation {
  const horizonDays = Math.max(1, input.horizonDays ?? DEFAULT_THRESHOLD_HORIZON_DAYS);
  const overheadMultiple = input.overheadMultiple ?? DEFAULT_OVERHEAD_MULTIPLE;
  const positionSizeUsd = Math.max(1, input.positionSizeUsd);
  const roundTripCostUsd = deriveRoundTripCostUsd(input);
  const roundTripCostPct = roundTripCostUsd / positionSizeUsd;
  const minFeeApr = roundTripCostPct * (365 / horizonDays) * overheadMultiple * 100;
  const expectedHoldFeePct =
    (Math.max(minFeeApr, floors.marketScanMinFeeApr) / 100) * (horizonDays / 365);
  const minNetBenefitUsd = roundTripCostUsd * overheadMultiple;
  const dailyFeeYield =
    (positionSizeUsd * Math.max(minFeeApr, floors.marketScanMinFeeApr)) / 100 / 365;
  const daysOfFees =
    dailyFeeYield > 0
      ? Math.ceil(roundTripCostUsd / dailyFeeYield)
      : floors.gasAwareMinDaysOfFeesPaidAhead;
  return {
    positionSizeUsd,
    roundTripCostUsd,
    roundTripCostPct,
    horizonDays,
    overheadMultiple,
    minFeeIlRatio: Math.max(
      floors.minFeeIlRatio,
      1 + (expectedHoldFeePct > 0 ? roundTripCostPct / expectedHoldFeePct : 0),
    ),
    marketScanMinFeeApr: Math.max(floors.marketScanMinFeeApr, minFeeApr),
    marketScanMajorMinFeeApr: Math.max(floors.marketScanMajorMinFeeApr, minFeeApr),
    marketScanRunnerMinFeeApr: Math.max(floors.marketScanRunnerMinFeeApr, minFeeApr),
    discoveryMinFeeRatio: Math.max(floors.discoveryMinFeeRatio, 1 + roundTripCostPct),
    feeDecayExitPct: Math.max(floors.feeDecayExitPct, roundTripCostPct),
    yieldRegressionExitPct: Math.max(floors.yieldRegressionExitPct, roundTripCostPct),
    feeDeathRatioFloor: Math.max(floors.feeDeathRatioFloor, roundTripCostPct),
    minRebalanceNetBenefitPct: Math.max(floors.minRebalanceNetBenefitPct, roundTripCostPct),
    minRebalanceNetBenefitUsd: Math.max(floors.minRebalanceNetBenefitUsd, minNetBenefitUsd),
    expectedProfitMinNetUsd: Math.max(floors.expectedProfitMinNetUsd, roundTripCostUsd),
    harvestMinNetUsd: Math.max(floors.harvestMinNetUsd, roundTripCostUsd),
    minCompoundFeesUsd: Math.max(floors.minCompoundFeesUsd, minNetBenefitUsd),
    gasAwareMinDaysOfFeesPaidAhead: Math.max(floors.gasAwareMinDaysOfFeesPaidAhead, daysOfFees),
  };
}

/** Provenance rule id for T1-8 (per-lane TVL floors inherit Tier 0 floor). */
export const LANE_TVL_FLOOR_RULE = "T1-8";

/** Provenance formula string for T1-8. */
export const LANE_TVL_FLOOR_FORMULA =
  "laneMinTvlUsd = max(risk.min_pool_tvl_usd, laneSpecificAbsoluteMinimum)";

/**
 * T1-8: lane TVL floors never trade below the Tier 0 `risk.min_pool_tvl_usd`
 * safety floor; the lane's own absolute minimum still applies when higher.
 */
export function deriveLaneMinTvlUsd(
  tier0MinPoolTvlUsd: number,
  laneSpecificAbsoluteMinimum: number,
): number {
  return Math.max(0, tier0MinPoolTvlUsd, laneSpecificAbsoluteMinimum);
}

/** Provenance rule id for T1-11 (loss-stop envelope derivation). */
export const LOSS_ENVELOPE_RULE = "T1-11";

/** Provenance formula string for T1-11. */
export const LOSS_ENVELOPE_FORMULA =
  "stop_loss = max_loss_pct; trailing_stop = max_loss_pct * 2/3; max_position_loss = min(1, max_loss_pct * 7/3); rug_exit_loss = min(1, max_loss_pct * 10/3)";

/** The four loss-stop percentages derived from one operator envelope. */
export interface LossStopDerivation {
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
  readonly maxPositionLossPct: number;
  readonly rugExitLossPct: number;
}

const LOSS_STOP_PRECISION = 1e6;

function clampLossPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function roundLossPct(value: number): number {
  return Math.round(value * LOSS_STOP_PRECISION) / LOSS_STOP_PRECISION;
}

/**
 * T1-11: derive the four overlapping loss-stop thresholds from the one
 * operator envelope `risk.max_loss_pct` (`docs/config-layers.md` §3).
 *
 * The ratios are fixed so the legacy defaults (stop 0.15, trailing 0.10,
 * max-position-loss 0.35, rug 0.50) come back exactly at the envelope default
 * `0.15`, and the ordering `trailing <= stop <= max_position_loss <= rug` holds
 * for every envelope value. Explicit per-knob overrides always win upstream.
 */
export function deriveLossStops(maxLossPct: number): LossStopDerivation {
  const envelope = clampLossPct(maxLossPct);
  const third = envelope / 3;
  return {
    stopLossPct: roundLossPct(envelope),
    trailingStopPct: roundLossPct(third * 2),
    maxPositionLossPct: clampLossPct(roundLossPct(third * 7)),
    rugExitLossPct: clampLossPct(roundLossPct(third * 10)),
  };
}

/** The raw loader values and the operator envelope for T1-11 resolution. */
export interface LossStopSelectionInput {
  readonly envelopePct: number | null;
  readonly raw: LossStopDerivation;
  readonly explicit: {
    readonly stopLossPct: boolean;
    readonly trailingStopPct: boolean;
    readonly maxPositionLossPct: boolean;
    readonly rugExitLossPct: boolean;
  };
}

/**
 * Resolve the effective loss stops: no envelope keeps every loaded raw value
 * (legacy configs are untouched); an envelope derives each knob whose legacy
 * key was not explicitly pinned.
 */
export function resolveLossStops(input: LossStopSelectionInput): LossStopDerivation {
  if (input.envelopePct === null) return input.raw;
  const derived = deriveLossStops(input.envelopePct);
  return {
    stopLossPct: input.explicit.stopLossPct ? input.raw.stopLossPct : derived.stopLossPct,
    trailingStopPct: input.explicit.trailingStopPct
      ? input.raw.trailingStopPct
      : derived.trailingStopPct,
    maxPositionLossPct: input.explicit.maxPositionLossPct
      ? input.raw.maxPositionLossPct
      : derived.maxPositionLossPct,
    rugExitLossPct: input.explicit.rugExitLossPct
      ? input.raw.rugExitLossPct
      : derived.rugExitLossPct,
  };
}

/** Provenance rule id for T1-9 (scan topology derived from the cap). */
export const SCAN_TOPOLOGY_RULE = "T1-9";

/** Provenance formula string for T1-9. */
export const SCAN_TOPOLOGY_FORMULA =
  "marketScanTopK = clamp(max_open_positions * 6, 10, 30); universePageSize = clamp(topK * 3, 150, 1000) / expectedRequests; scanCycleBudgetMs = 0 unless overruns observed (<= 0.8 * SCAN_INTERVAL_MS)";

/** T1-9: `MARKET_SCAN_TOP_K` from Tier 0 `risk.max_open_positions`. */
export function deriveMarketScanTopK(maxOpenPositions: number): number {
  return Math.min(30, Math.max(10, Math.floor(maxOpenPositions) * 6));
}

/** T1-9: `MARKET_SCAN_UNIVERSE_PAGE_SIZE` from the derived top-K and refresh axes. */
export function deriveUniversePageSize(input: {
  readonly topK: number;
  readonly pages: number;
  readonly axes: number;
  readonly createdAxis: boolean;
}): number {
  const expectedRequests = Math.max(1, input.pages * input.axes + (input.createdAxis ? 1 : 0));
  const width = Math.min(1000, Math.max(150, input.topK * 3));
  return Math.max(1, Math.ceil(width / expectedRequests));
}

/**
 * T1-9: `SCAN_CYCLE_BUDGET_MS` stays 0 (off) unless a cycle overrun is
 * observed, and when set is capped at 0.8 × `SCAN_INTERVAL_MS`.
 */
export function deriveScanCycleBudgetMs(input: {
  readonly scanIntervalMs: number;
  readonly observedOverrunMs?: number;
}): number {
  const overrun = input.observedOverrunMs ?? 0;
  if (overrun <= 0) return 0;
  return Math.min(Math.floor(overrun), Math.floor(input.scanIntervalMs * 0.8));
}

/** Binding of a measured Tier 1 derivation: measured (`derived`), the
 *  documented static constant (`static-fallback`), or an explicit operator pin
 *  (`explicit` — always wins, nothing derived). */
type Tier1Binding = "derived" | "static-fallback" | "explicit";

/** One Tier 1 derivation result with its provenance (`docs/config-layers.md` §3). */
interface Tier1Derivation<T = number> {
  readonly value: T;
  readonly binding: Tier1Binding;
  readonly rule: string;
  readonly detail: string;
}

function finitePositiveOr(value: number | null | undefined, fallback: number): number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function finiteOrDefault(value: number | null | undefined, fallback: number): number {
  if (value === null || value === undefined) return fallback;
  return Number.isFinite(value) ? value : fallback;
}

function medianOfPositiveSorted(samples: readonly number[]): number | null {
  const usable = samples.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (usable.length === 0) return null;
  const mid = Math.floor(usable.length / 2);
  return usable.length % 2 === 0 ? (usable[mid - 1]! + usable[mid]!) / 2 : usable[mid]!;
}

function sixDecimal(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Provenance rule id for T1-12 (measured receipt-shortfall swap costs). */
const RECEIPT_SWAP_COST_RULE = "T1-12";

/** Provenance formula string for T1-12. */
export const RECEIPT_SWAP_COST_FORMULA =
  "swapCostPct = clamp(median(confirmed swap shortfall fraction over recent settled receipts), minPct, maxPct); static fallback when sampleCount < minSamples";

/** Minimum confirmed receipt shortfall samples before a median may move a swap cost. */
const RECEIPT_SWAP_COST_MIN_SAMPLES = 3;

/** Recent settled receipts read for the rolling shortfall median. */
export const RECEIPT_SWAP_COST_SAMPLE_LIMIT = 50;

/** The three swap-cost assumptions T1-12 governs, with their bounded clamps. */
export const TIER1_SWAP_COST_KEYS = [
  "RUNNER_SWAP_COST_PCT",
  "CAPITAL_PREP_SLIPPAGE_PCT",
  "SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT",
] as const;

export type Tier1SwapCostKey = (typeof TIER1_SWAP_COST_KEYS)[number];

/** Static fallback + safe [min, max] clamp for each T1-12-governed key. */
export const TIER1_SWAP_COST_BOUNDS: Readonly<
  Record<
    Tier1SwapCostKey,
    { readonly staticFallbackPct: number; readonly minPct: number; readonly maxPct: number }
  >
> = {
  RUNNER_SWAP_COST_PCT: { staticFallbackPct: 0.005, minPct: 0.005, maxPct: 0.05 },
  CAPITAL_PREP_SLIPPAGE_PCT: { staticFallbackPct: 0.005, minPct: 0.005, maxPct: 0.05 },
  SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT: {
    staticFallbackPct: 0.03,
    minPct: 0.03,
    maxPct: 0.25,
  },
};

export interface ReceiptSwapCostDerivation extends Tier1Derivation<number> {
  readonly sampleCount: number;
  readonly medianShortfallPct: number | null;
  readonly minPct: number;
  readonly maxPct: number;
}

/**
 * T1-12: derive a default swap-cost assumption from the rolling median
 * confirmed swap shortfall in recent settled receipts, clamped to a safe
 * `[minPct, maxPct]`. Fewer than `minSamples` usable samples (all finite,
 * positive, ≤ 1) — or an unknown median — keeps the documented static
 * fallback, never a fabricated 0.
 */
export function deriveReceiptSwapCostPct(input: {
  readonly shortfallPctSamples: readonly number[];
  readonly staticFallbackPct: number;
  readonly minPct: number;
  readonly maxPct: number;
  readonly minSamples?: number;
}): ReceiptSwapCostDerivation {
  const minPct = Math.max(0, Number.isFinite(input.minPct) ? input.minPct : 0);
  const maxPct = Math.max(minPct, Number.isFinite(input.maxPct) ? input.maxPct : minPct);
  const fallbackRaw = Number.isFinite(input.staticFallbackPct) ? input.staticFallbackPct : minPct;
  const staticFallback = Math.min(maxPct, Math.max(minPct, fallbackRaw));
  const minSamples = Math.max(1, Math.floor(input.minSamples ?? RECEIPT_SWAP_COST_MIN_SAMPLES));
  const usable = input.shortfallPctSamples.filter((v) => Number.isFinite(v) && v > 0 && v <= 1);
  const median = medianOfPositiveSorted(usable);
  if (usable.length < minSamples || median === null) {
    return {
      value: staticFallback,
      binding: "static-fallback",
      rule: RECEIPT_SWAP_COST_RULE,
      sampleCount: usable.length,
      medianShortfallPct: median,
      minPct,
      maxPct,
      detail:
        `static fallback ${sixDecimal(staticFallback)}: ${usable.length} confirmed receipt ` +
        `shortfall sample(s) < ${minSamples} required`,
    };
  }
  const clamped = Math.min(maxPct, Math.max(minPct, median));
  const bound =
    clamped === median
      ? "median"
      : clamped === minPct
        ? `raised to min ${minPct}`
        : `capped at max ${maxPct}`;
  return {
    value: sixDecimal(clamped),
    binding: "derived",
    rule: RECEIPT_SWAP_COST_RULE,
    sampleCount: usable.length,
    medianShortfallPct: median,
    minPct,
    maxPct,
    detail:
      `median confirmed receipt swap shortfall ${sixDecimal(median)} over ` +
      `${usable.length} sample(s) (${bound})`,
  };
}

/** Provenance rule id for T1-13 (expected-fee-capture exit-impact cap). */
const EXIT_IMPACT_FEE_CAPTURE_RULE = "T1-13";

/** Bounds for the T1-13 derived exit-impact cap (fraction of spot). */
const EXIT_IMPACT_FEE_CAPTURE_FLOOR_PCT = 0.01;
const EXIT_IMPACT_FEE_CAPTURE_CEILING_PCT = 0.1;

export interface ExitImpactMaxPctDerivation extends Tier1Derivation<number> {
  readonly expectedRemainingHoldFeeCapturePct: number | null;
  readonly floorPct: number;
  readonly ceilingPct: number;
}

/**
 * T1-13: derive `EXIT_IMPACT_MAX_PCT` from the pool's measured expected
 * remaining hold fee capture, bounded to `[floorPct, ceilingPct]`. Unmeasured
 * pool fees (or an unusable capture) keep the documented static fallback.
 */
export function deriveExitImpactMaxPct(input: {
  readonly expectedRemainingHoldFeeCapturePct: number | null | undefined;
  readonly staticFallbackPct: number;
  readonly floorPct?: number;
  readonly ceilingPct?: number;
}): ExitImpactMaxPctDerivation {
  const floorPct = Math.max(0, finiteOrDefault(input.floorPct, EXIT_IMPACT_FEE_CAPTURE_FLOOR_PCT));
  const ceilingPct = Math.max(
    floorPct,
    finiteOrDefault(input.ceilingPct, EXIT_IMPACT_FEE_CAPTURE_CEILING_PCT),
  );
  // Non-finite values (the documented "gate disabled" ceiling) stay verbatim
  // instead of being clamped into a strict cap; negative values fall back.
  const staticFallback = Number.isFinite(input.staticFallbackPct)
    ? input.staticFallbackPct >= 0
      ? input.staticFallbackPct
      : floorPct
    : input.staticFallbackPct;
  const capture = input.expectedRemainingHoldFeeCapturePct;
  if (capture === null || capture === undefined || !Number.isFinite(capture) || capture < 0) {
    return {
      value: staticFallback,
      binding: "static-fallback",
      rule: EXIT_IMPACT_FEE_CAPTURE_RULE,
      expectedRemainingHoldFeeCapturePct: null,
      floorPct,
      ceilingPct,
      detail: "pool fees unmeasured — static EXIT_IMPACT_MAX_PCT fallback stands",
    };
  }
  const value = sixDecimal(Math.min(ceilingPct, Math.max(floorPct, capture)));
  return {
    value,
    binding: "derived",
    rule: EXIT_IMPACT_FEE_CAPTURE_RULE,
    expectedRemainingHoldFeeCapturePct: capture,
    floorPct,
    ceilingPct,
    detail:
      `expected remaining hold fee capture ${sixDecimal(capture)} clamped to ` +
      `[${floorPct}, ${ceilingPct}]`,
  };
}

/** Provenance rule id for T1-14 (volatility-scaled trailing stop). */
const TRAILING_STOP_VOLATILITY_RULE = "T1-14";

/** Minimum trailing-stop floor (fraction) for T1-14 scaling. */
const TRAILING_STOP_VOLATILITY_MIN_FLOOR_PCT = 0.02;

export interface TrailingStopVolatilityDerivation extends Tier1Derivation<number> {
  readonly baseTrailingStopPct: number | null;
  readonly volatilityPriceBps: number | null;
  readonly referenceVolatilityBps: number | null;
  readonly minFloorPct: number | null;
  readonly maxLossPct: number | null;
}

/**
 * T1-14 (extends T1-11): scale the envelope-derived trailing stop by measured
 * pool volatility relative to the configured `VOLATILITY_EXIT_PRICE_BPS`
 * reference, bounded to `[minFloorPct, max_loss_pct]`. Unknown volatility keeps
 * the static `2/3 × risk.max_loss_pct` fallback; an explicit `TRAILING_STOP_PCT`
 * always wins unchanged.
 */
// oxlint-disable-next-line complexity -- explicit/static/derived branches share one bounded formula.
export function deriveVolatilityScaledTrailingStopPct(input: {
  readonly maxLossPct: number | null | undefined;
  readonly staticFallbackPct: number;
  readonly explicitTrailingStopPct?: number | null | undefined;
  readonly volatilityPriceBps?: number | null | undefined;
  readonly referenceVolatilityBps?: number | null | undefined;
  readonly minFloorPct?: number | null | undefined;
}): TrailingStopVolatilityDerivation {
  const explicit = input.explicitTrailingStopPct;
  if (explicit !== null && explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return {
      value: explicit,
      binding: "explicit",
      rule: TRAILING_STOP_VOLATILITY_RULE,
      baseTrailingStopPct: null,
      volatilityPriceBps: null,
      referenceVolatilityBps: null,
      minFloorPct: null,
      maxLossPct: input.maxLossPct ?? null,
      detail: "explicit TRAILING_STOP_PCT wins",
    };
  }
  const envelope = input.maxLossPct;
  if (envelope === null || envelope === undefined || !Number.isFinite(envelope) || envelope <= 0) {
    return {
      value: input.staticFallbackPct,
      binding: "static-fallback",
      rule: TRAILING_STOP_VOLATILITY_RULE,
      baseTrailingStopPct: null,
      volatilityPriceBps: null,
      referenceVolatilityBps: null,
      minFloorPct: null,
      maxLossPct: null,
      detail: "no risk.max_loss_pct envelope — static trailing stop stands",
    };
  }
  const base = deriveLossStops(envelope).trailingStopPct;
  const reference = finitePositiveOr(input.referenceVolatilityBps, 0);
  const volatility = input.volatilityPriceBps;
  const volatilityKnown =
    volatility !== null &&
    volatility !== undefined &&
    Number.isFinite(volatility) &&
    volatility >= 0 &&
    reference > 0;
  if (!volatilityKnown) {
    return {
      value: base,
      binding: "static-fallback",
      rule: TRAILING_STOP_VOLATILITY_RULE,
      baseTrailingStopPct: base,
      volatilityPriceBps: null,
      referenceVolatilityBps: reference > 0 ? reference : null,
      minFloorPct: null,
      maxLossPct: envelope,
      detail: "pool volatility unknown — static 2/3 × max_loss_pct fallback stands",
    };
  }
  const floorRaw =
    input.minFloorPct !== null &&
    input.minFloorPct !== undefined &&
    Number.isFinite(input.minFloorPct)
      ? Math.max(0, input.minFloorPct)
      : TRAILING_STOP_VOLATILITY_MIN_FLOOR_PCT;
  const floor = Math.min(base, floorRaw);
  const scaled = base * (volatility / reference);
  const value = roundLossPct(Math.min(envelope, Math.max(floor, scaled)));
  return {
    value,
    binding: "derived",
    rule: TRAILING_STOP_VOLATILITY_RULE,
    baseTrailingStopPct: base,
    volatilityPriceBps: volatility,
    referenceVolatilityBps: reference,
    minFloorPct: floor,
    maxLossPct: envelope,
    detail:
      `2/3 × ${envelope} = ${base} scaled by volatility ${volatility} bps / ` +
      `${reference} bps, clamped to [${floor}, ${envelope}]`,
  };
}

/** Provenance rule id for T1-15 (dynamic active-band depth floor). */
const ACTIVE_BAND_DEPTH_FLOOR_RULE = "T1-15";

/** Static absolute depth floor used until a derived ticket size is known. */
const ACTIVE_BAND_DEPTH_FLOOR_STATIC_USD = 50;

export interface ActiveBandDepthFloorDerivation extends Tier1Derivation<number> {
  readonly ticketSizeUsd: number | null;
  readonly depthShareFraction: number | null;
}

/**
 * T1-15: the minimum measured active-band depth an entry needs so its ticket
 * stays within the configured share fraction (`ticketSizeUsd / fraction`). It
 * scales with the derived ticket size (equity $100 → $300 → $1,000+), floored
 * at the documented static USD minimum; unknown inputs keep the static floor.
 */
// oxlint-disable-next-line complexity -- known/fallback branch plus one derived clamp.
export function deriveActiveBandDepthFloorUsd(input: {
  readonly ticketSizeUsd: number | null | undefined;
  readonly depthShareFraction: number | null | undefined;
  readonly staticFloorUsd?: number;
}): ActiveBandDepthFloorDerivation {
  const staticFloor = finitePositiveOr(input.staticFloorUsd, ACTIVE_BAND_DEPTH_FLOOR_STATIC_USD);
  const ticket = input.ticketSizeUsd;
  const fraction = input.depthShareFraction;
  const ticketKnown =
    ticket !== null && ticket !== undefined && Number.isFinite(ticket) && ticket > 0;
  const fractionKnown =
    fraction !== null && fraction !== undefined && Number.isFinite(fraction) && fraction > 0;
  if (!ticketKnown || !fractionKnown) {
    return {
      value: staticFloor,
      binding: "static-fallback",
      rule: ACTIVE_BAND_DEPTH_FLOOR_RULE,
      ticketSizeUsd: ticketKnown ? ticket : null,
      depthShareFraction: fractionKnown ? fraction : null,
      detail: "ticket size or depth share fraction unknown — static depth floor stands",
    };
  }
  const required = Math.ceil((ticket / fraction) * 100) / 100;
  const value = Math.max(staticFloor, required);
  return {
    value,
    binding: "derived",
    rule: ACTIVE_BAND_DEPTH_FLOOR_RULE,
    ticketSizeUsd: ticket,
    depthShareFraction: fraction,
    detail: `required active-band depth $${value.toFixed(2)} for derived ticket $${ticket.toFixed(2)} at ${fraction} share`,
  };
}

/** Provenance rule id for T1-16 (derived SOL lamport reserves). */
export const SOL_RESERVES_RULE = "T1-16";

/** Provenance formula string for T1-16 (matches `deriveSolReserves`). */
export const SOL_RESERVES_FORMULA =
  "solMinEntryLamports = max(static, ceil(median(measured entry overhead lamports))); solGasReserveLamports = ceil(median(measured prep tx fee lamports)) * txCount; static fallback when no priced sample exists";
